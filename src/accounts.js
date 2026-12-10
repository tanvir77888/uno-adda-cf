/*
 * UNO Adda — Accounts Durable Object (singleton, addressed as "accounts").
 *
 * Player accounts for a completely free game: a Bangladeshi mobile number
 * plus a password — no SMS, no OTP, no external service. Passwords are
 * PBKDF2-SHA256 hashes (100k iterations, per-account random salt). Session
 * tokens are 32 random bytes; only their SHA-256 hash is stored.
 *
 * The account record is the source of truth for the coin wallet and the
 * cumulative stats (matches / wins / coins won). Pot payouts are settled
 * SERVER-SIDE ONLY: the GameRoom reports the authoritative net delta per
 * seat to /internal/match-history (binding-only, unreachable from the
 * internet) and the AccountsDO applies it idempotently per match key.
 * A client-posted credit was an open mint (any logged-in account could
 * loop /api/wallet/adjust +2B per call), so /api/wallet/adjust now
 * accepts debits only. The same holds for /api/stats/match: the profile
 * counters are maintained from the room's report, never from
 * client-reported won/coinsWon. This is a friendly free game, not a
 * bank — but the mint hole had to close.
 *
 * HTTP contract (routed by the Worker):
 *   POST /api/auth/signup  {phone, password, name}      -> {token, profile}
 *   POST /api/auth/login   {phone, password}            -> {token, profile}
 *   GET  /api/auth/me      (Bearer)                     -> profile
 *   POST /api/auth/logout  (Bearer)                     -> {ok:true}
 *   POST /api/auth/name    (Bearer) {name}              -> {ok:true, profile}
 *   POST /api/auth/photo   (Bearer) {photo}             -> {ok:true, profile}
 *   POST /api/wallet/gift   (Bearer)                    -> {coins} | 409
 *   POST /api/wallet/rescue (Bearer)                    -> {coins} | 409
 *   POST /api/wallet/adjust (Bearer) {amount}           -> {coins} | 400 (DEBITS ONLY — credits rejected; pots settle server-side)
 *   POST /api/stats/match   (Bearer) {won, coinsWon}    -> {matches, wins, coinsWon, coins} (read-only: values ignored, totals come from the room's match-history report)
 *   POST /resolve           {token}  (internal, DO->DO) -> identity | 401
 *
 * Notifications / Web Push / admin control center:
 *   GET  /api/notifications            (Bearer) -> my notifications + read flags
 *   POST /api/notifications/read       (Bearer) {id} | {all:true}
 *   GET  /api/notifications/unread-count (Bearer) -> {count}
 *   POST /api/push/subscribe           (Bearer) {subscription}
 *   POST /api/push/unsubscribe         (Bearer) {endpoint}
 *   GET  /api/push/vapid-public-key    -> {publicKey}      (public)
 *   GET  /api/settings                 -> {announcement, maintenance} (public)
 *   /api/admin/*                       (Bearer + is_admin, else 403):
 *     users list/detail, adjust-coins, grant-all, reset-password, ban,
 *     delete, stats, notify, history, leaderboard, rooms, settings, audit
 *   POST /internal/room-event          (internal, DO->DO) room registry
 *   GET  /internal/settings            (internal, DO->DO) maintenance read
 *   GET  /internal/weekly-stats        (internal, DO->DO) current-week
 *                                      weekly_stats joined to accounts,
 *                                      for the board's read-time seed
 *
 * Admin bootstrap: the account whose phone equals env ADMIN_PHONE is
 * admin (flag set at signup, re-asserted at login). No other path.
 *
 * profile = {playerId, phone, name, photo, avatar, coins, matches, wins, coinsWon, isAdmin, banned}
 */
import { sendPush } from './push.js';
import { handleShopRoute, seedShop, listShopItems, upsertShopItem, deleteShopItem, equippedMap, runShopRefund, previewShopRefund, normalizePriceBasis, normalizeBundlePolicy } from './shop-api.js';

const MAINTENANCE_MSG = 'সার্ভার রক্ষণাবেক্ষণ চলছে, কিছুক্ষণ পরে আবার চেষ্টা করুন';
const BANNED_MSG = 'এই অ্যাকাউন্টটি বন্ধ করা হয়েছে';
// Seeded About text (Addition 12): stored in settings as `about_text`,
// editable from the admin panel; this constant is the seed/fallback.
const DEFAULT_ABOUT_TEXT = 'UNO Adda একটি সম্পূর্ণ ফ্রি অনলাইন কার্ড গেম — যেখানে বাংলাদেশসহ বিশ্বের যেকোনো প্রান্তের বন্ধুদের সাথে লাইভ খেলা যায়।\n\nআমাদের উদ্দেশ্য একটাই: বন্ধুদের আড্ডা যেন দূরত্বে হারিয়ে না যায়। ব্যস্ত জীবনে সবাই ছড়িয়ে-ছিটিয়ে — কিন্তু এক রাউন্ড খেলা আর ভয়েস আড্ডায় সেই পুরনো মজাটা ফিরে আসে।\n\nএখানে কোনো আসল টাকার খেলা হয় না — সব কয়েন শুধুই খেলার মজার জন্য।\n\nভালোবাসা দিয়ে বানানো — আহমেদ তানভীর, হবিগঞ্জ, বাংলাদেশ।';
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

// Room codes share the worker/matchmaker alphabet (no look-alikes).
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomRoomCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => ROOM_CODE_ALPHABET[b % ROOM_CODE_ALPHABET.length]).join('');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: hexToBytes(saltHex), iterations: 100000, hash: 'SHA-256' },
    key, 256
  );
  return bytesToHex(new Uint8Array(bits));
}

// Calendar day in Dhaka — the daily gift / rescue reset on local (BD) time,
// not on the player's device clock.
function dhakaToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

// Dhaka calendar date shifted by N days (computed off the Dhaka date
// string at noon UTC, so DST/offset edges cannot shift the result).
function dhakaDateStr(offsetDays) {
  const d = new Date(dhakaToday() + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

// Monday (YYYY-MM-DD, Dhaka) of the current Dhaka week, shifted by
// whole weeks — the Weekly Lucky Draw runs on Dhaka Mon–Sun weeks.
function dhakaWeekMonday(offsetWeeks) {
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Dhaka', weekday: 'short' }).format(new Date());
  const idx = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[wd] || 0;
  return dhakaDateStr(-idx + (offsetWeeks || 0) * 7);
}

function dayStartMs(dayStr) {
  return Date.parse(dayStr + 'T00:00:00+06:00') || 0;
}

// ------------------------------------------------------------ Build 2 data
// Rewards & Identity (Build 2): missions / spin / achievements /
// streaks / referral / lucky draw / gifting / VIP / comeback / mystery
// box / promo codes + profile identity (bio, cover, name color,
// district, title). All coins remain FREE play money.

// The 64 districts of Bangladesh (profile 📍 picker).
const DISTRICTS = ['Bagerhat', 'Bandarban', 'Barguna', 'Barishal', 'Bhola', 'Bogura', 'Brahmanbaria', 'Chandpur', 'Chattogram', 'Chuadanga', "Cox's Bazar", 'Cumilla', 'Dhaka', 'Dinajpur', 'Faridpur', 'Feni', 'Gaibandha', 'Gazipur', 'Gopalganj', 'Habiganj', 'Jamalpur', 'Jashore', 'Jhalokati', 'Jhenaidah', 'Joypurhat', 'Khagrachari', 'Khulna', 'Kishoreganj', 'Kurigram', 'Kushtia', 'Lakshmipur', 'Lalmonirhat', 'Madaripur', 'Magura', 'Manikganj', 'Meherpur', 'Moulvibazar', 'Munshiganj', 'Mymensingh', 'Naogaon', 'Narail', 'Narayanganj', 'Narsingdi', 'Natore', 'Netrokona', 'Nilphamari', 'Noakhali', 'Pabna', 'Panchagarh', 'Patuakhali', 'Pirojpur', 'Rajbari', 'Rajshahi', 'Rangamati', 'Rangpur', 'Satkhira', 'Shariatpur', 'Sherpur', 'Sirajganj', 'Sunamganj', 'Sylhet', 'Tangail', 'Thakurgaon', 'Chapainawabganj'];

// Name-color palette (8) — key -> hex + Bengali label.
const NAME_COLORS = {
  crimson: { hex: '#f87171', label: 'লাল' },
  orange: { hex: '#fb923c', label: 'কমলা' },
  gold: { hex: '#facc15', label: 'সোনালি' },
  green: { hex: '#4ade80', label: 'সবুজ' },
  sky: { hex: '#38bdf8', label: 'আকাশি' },
  violet: { hex: '#a78bfa', label: 'বেগুনি' },
  pink: { hex: '#f472b6', label: 'গোলাপি' },
  teal: { hex: '#2dd4bf', label: 'টিল' },
};
const COVER_COUNT = 6;

// Player titles, earned by stats; `need` is checked by titleUnlocked().
const TITLES = [
  { key: 'novice', label: 'নবাগত', desc: 'সবার শুরুর টাইটেল' },
  { key: 'card_master', label: 'কার্ড মাস্টার', desc: '৫০টি জয় অর্জন করুন', need: { wins: 50 } },
  { key: 'uno_raja', label: 'UNO রাজা', desc: '১৫০টি জয় অর্জন করুন', need: { wins: 150 } },
  { key: 'legend', label: 'কিংবদন্তি', desc: '৩০০টি জয় অর্জন করুন', need: { wins: 300 } },
  { key: 'rich', label: 'ধনী খেলোয়াড়', desc: 'ব্যালেন্স ১,০০,০০০+ কয়েন', need: { balance: 100000 } },
  { key: 'adda', label: 'আড্ডাবাজ', desc: '৫ জন বন্ধু বানান', need: { friends: 5 } },
];

// Daily missions: every account gets 3 per Dhaka day — a play-count
// mission (always), the quick staple (always) and one rotating mission.
const MISSION_POOL = [
  { key: 'play3', label: 'আজ ৩টা গেম খেলুন', target: 3, reward: 50000, event: 'game' },
  { key: 'play5', label: 'আজ ৫টা গেম খেলুন', target: 5, reward: 80000, event: 'game' },
  { key: 'quick1', label: 'আজ ১টা Quick Match খেলুন', target: 1, reward: 40000, event: 'quick' },
  { key: 'win2', label: 'আজ ২টা গেম জিতুন', target: 2, reward: 80000, event: 'win' },
  { key: 'draw5', label: 'আজ ৫টা +2/+4 কার্ড খেলুন', target: 5, reward: 60000, event: 'draw' },
  { key: 'invite1', label: 'একজন বন্ধুকে গেমে ইনভাইট করুন', target: 1, reward: 30000, event: 'invite' },
];
const MISSION_BY_KEY = Object.fromEntries(MISSION_POOL.map((m) => [m.key, m]));

// Spin wheel: 8 segments, index-aligned with the client wheel; the
// server picks the winning index by weight, the client animates to it.
const SPIN_SEGMENTS = [10000, 50000, 20000, 500000, 30000, 200000, 50000, 100000]; // ECONOMY (2026-11-24): x1000
const SPIN_WEIGHTS = [26, 12, 22, 1, 18, 4, 10, 7];

const STREAK_MILESTONES = [
  { days: 3, reward: 40000 },
  { days: 7, reward: 100000 },
  { days: 14, reward: 200000 },
  { days: 30, reward: 500000 },
];

const LUCKY_PRIZES = [500000, 300000, 200000]; // ECONOMY x1000
const GIFT_DAILY_CAP = 500000; // ECONOMY x1000
const COMEBACK_COINS = 150000; // ECONOMY x1000
const MYSTERY_EVERY = 5;

// Achievements (12): metric(a, c, friendCount) reads account columns,
// the counters table and the friend graph — all existing server data.
const ACHIEVEMENTS = [
  { key: 'first_win', label: 'প্রথম জয়', desc: 'প্রথম ম্যাচ জিতুন', target: 1, reward: 30000, metric: (a) => a.wins },
  { key: 'games10', label: 'খেলা শুরু', desc: '১০টি ম্যাচ খেলুন', target: 10, reward: 30000, metric: (a) => a.matches },
  { key: 'games100', label: 'নিয়মিত খেলোয়াড়', desc: '১০০টি ম্যাচ খেলুন', target: 100, reward: 100000, metric: (a) => a.matches },
  { key: 'wins10', label: 'ব্রোঞ্জ তারকা', desc: '১০টি জয় অর্জন করুন', target: 10, reward: 50000, metric: (a) => a.wins },
  { key: 'wins50', label: 'সিলভার তারকা', desc: '৫০টি জয় অর্জন করুন', target: 50, reward: 100000, metric: (a) => a.wins },
  { key: 'wins150', label: 'গোল্ড তারকা', desc: '১৫০টি জয় অর্জন করুন', target: 150, reward: 250000, metric: (a) => a.wins },
  { key: 'streak5', label: 'জয়ের ধারা', desc: 'টানা ৫টি ম্যাচ জিতুন', target: 5, reward: 120000, metric: (a, c) => c.best_win_streak || 0 },
  { key: 'quick25', label: 'বিদ্যুৎ গতি', desc: '২৫টি Quick Match জিতুন', target: 25, reward: 100000, metric: (a, c) => c.quick_wins || 0 },
  { key: 'friend20', label: 'আড্ডার প্রাণ', desc: 'বন্ধুদের সাথে ২০টি ম্যাচ খেলুন', target: 20, reward: 80000, metric: (a, c) => c.friend_games || 0 },
  { key: 'rich10k', label: 'কয়েন সংগ্রাহক', desc: 'মোট ১০,০০০ কয়েন আয় করুন', target: 10000, reward: 150000, metric: (a, c) => c.coins_earned || 0 },
  { key: 'login7', label: 'প্রতিদিনের সঙ্গী', desc: '৭ দিনের লগইন স্ট্রিক গড়ুন', target: 7, reward: 100000, metric: (a) => a.best_login_streak || 0 },
  { key: 'social1', label: 'বন্ধুত্ব', desc: 'প্রথম বন্ধু বানান', target: 1, reward: 20000, metric: (a, c, f) => f },
];
const ACH_BY_KEY = Object.fromEntries(ACHIEVEMENTS.map((x) => [x.key, x]));

const PHONE_RE = /^01[3-9]\d{8}$/;
const GIFT_COINS = 200000; // ECONOMY x1000
const RESCUE_COINS = 1000000; // ECONOMY x1000
// Leaderboard backfill (owner-approved 2026-11-25, Part A; ceiling
// raised 2026-11-25 after the re-analysis): the all-weeks
// weekly_stats SUM for player 1002 (Tanvir) is the true server_coins
// — the 100k-per-match clamp under-credited it. The correction
// targets server_coins = SUM − bot_coins (bot_coins is proven legacy
// residue — client botDelta coins are always 0 — so the DISPLAYED
// total lands exactly on the SUM). The playerId pin is deliberate:
// this endpoint can only ever correct Tanvir's row, never anyone
// else's. Guard numbers MUST match src/leaderboard.js (BACKFILL_*)
// exactly — the board binding enforces them a second time on apply.
const BACKFILL_PLAYER_ID = 1002;
const BACKFILL_FLOOR_DELTA = 2800000;
const BACKFILL_CEILING_DELTA = 6000000;
const BACKFILL_GROSS_COINS_WON = 26013200;
const MAX_PHOTO_BYTES = 40 * 1024;

// ------------------------------------------------------------ Build 3 data
// Competition & Social (Build 3): tournaments / ranked ladder / ELO /
// weekly top / head-to-head / bounty / win streaks / clans / global
// chat / DMs / blocks / reports+mutes / fair-play flags. All coins
// remain FREE play money.
const ELO_K = 24;
const ELO_START = 1000;
const ELO_FLOOR = 100;
const ELO_TIERS = [
  { key: 'bronze', label: '🥉 Bronze', min: 0 },
  { key: 'silver', label: '🥈 Silver', min: 1100 },
  { key: 'gold', label: '🥇 Gold', min: 1300 },
  { key: 'platinum', label: '💠 Platinum', min: 1500 },
  { key: 'diamond', label: '💎 Diamond', min: 1700 },
];
const RANKED_WIN_POINTS = 25; // season points for a ranked win

// ------------------------------------------------------------ Division
// eFootball-style Division ladder (separate from ranked ELO): Divisions
// 9-4 run on points, Divisions 3-1 on their own rating. Seasons last
// 15 days and roll over lazily inside the AccountsDO (single writer).
const DIVISION_SEASON_MS = 15 * 86400000;
const DIVISION_TARGETS = {
  9: { target: 5, matches: 9 },
  8: { target: 7, matches: 8 },
  7: { target: 9, matches: 8 },
  6: { target: 11, matches: 8 },
  5: { target: 13, matches: 8 },
  4: { target: 15, matches: 8 },
};
const DIVISION_RATING_START = 1300;
const DIVISION_RATING_FLOOR = 1200;
function divisionByRating(rating) {
  const r = Number(rating) || DIVISION_RATING_START;
  if (r >= 1800) return 1;
  if (r >= 1500) return 2;
  return 3;
}
function divisionPrizeForRank(rank) {
  if (!Number.isFinite(rank) || rank < 1 || rank > 100) return 0;
  const band = Math.ceil(rank / 10);
  return Math.max(25000, Math.round(1200000 / Math.pow(2, band - 1))); // ECONOMY x1000
}
const BOUNTY_MIN_STREAK = 3; // win streak that puts a bounty on a player
const BOUNTY_PER_STREAK = 10000; // coins per streak step (ECONOMY x1000)
const BOUNTY_CAP = 200000; // ECONOMY x1000
const REPORT_REASONS = ['cheating', 'abuse', 'spam', 'afk', 'other'];
const CLAN_TAG_RE = /^[A-Za-z0-9]{2,5}$/;

// ------------------------------------------------------------ Build 4 data
// Modes & Experience (Build 4): card skins + avatar frames (cosmetics
// with stat/coin unlocks) and match replays. All coins remain FREE
// play money. A cosmetic is usable when it is OWNED (bought), earned
// by the stat gate on its def, or VIP where the def allows — see
// skinUnlocked() / frameUnlocked().
const CARD_SKINS = [
  { key: 'classic', label: 'ক্লাসিক', desc: 'সবার জন্য ফ্রি', rarity: 'common' },
  { key: 'neon', label: 'নিয়ন গ্লো', desc: '২৫ জয় অথবা ৩০০ কয়েনে কিনুন', wins: 25, price: 300, rarity: 'rare' },
  { key: 'ocean', label: 'ওশান ব্লু', desc: '৫০ জয় অথবা ৫০০ কয়েনে কিনুন', wins: 50, price: 500, rarity: 'epic' },
  { key: 'gold', label: 'রয়েল গোল্ড', desc: '১৫০ জয়, VIP, অথবা ১০০০ কয়েনে কিনুন', wins: 150, price: 1000, vip: true, rarity: 'legendary' },
  // Feature-picks: time-limited skin — buyable only during its Dhaka
  // month window; once owned it stays usable forever.
  { key: 'sunset', label: 'সানসেট স্পেশাল', desc: 'শুধু এই মাসেই পাওয়া যাবে!', price: 800, rarity: 'epic', limited: true },
];
const AVATAR_FRAMES = [
  { key: 'none', label: 'নেই', desc: 'ফ্রেম ছাড়া', rarity: 'common' },
  { key: 'bronze', label: 'ব্রোঞ্জ রিং', desc: '১০ জয় অর্জন করুন', wins: 10, rarity: 'common' },
  { key: 'silver', label: 'সিলভার রিং', desc: '৫০ জয় অর্জন করুন', wins: 50, rarity: 'rare' },
  { key: 'gold', label: 'গোল্ড রিং', desc: '১৫০ জয় অর্জন করুন', wins: 150, rarity: 'epic' },
  { key: 'streak', label: 'ফায়ার রিং', desc: 'সেরা জয়ের ধারা ১০ গড়ুন', streak: 10, rarity: 'rare' },
  { key: 'vip', label: 'VIP ডায়মন্ড', desc: 'VIP খেলোয়াড়দের জন্য', vip: true, rarity: 'legendary' },
  // Feature-picks: account-anniversary frame (1+ year old accounts).
  { key: 'anniversary', label: 'বার্ষিকী ফ্রেম', desc: 'অ্যাকাউন্টের বয়স ১ বছর হলে', anniversary: true, rarity: 'epic' },
];
const SKIN_BY_KEY = Object.fromEntries(CARD_SKINS.map((s) => [s.key, s]));
const FRAME_BY_KEY = Object.fromEntries(AVATAR_FRAMES.map((f) => [f.key, f]));
const REPLAY_KEEP = 10;          // stored replays per player
const REPLAY_MAX_BYTES = 600000; // oversized replays are dropped whole

// ------------------------------------------------------------ Feature-picks data (owner form, 2026-11-23)
// Weekly missions: five big weekly goals; completing ALL five pays a
// completion bonus on top of the individual rewards.
const WEEKLY_MISSION_DEFS = [
  { key: 'w_play25', icon: '🎮', label: 'সপ্তাহে ২৫টি ম্যাচ খেলুন', target: 25, reward: 300000, event: 'game' },
  { key: 'w_win10', icon: '🏆', label: 'সপ্তাহে ১০টি জয়', target: 10, reward: 300000, event: 'win' },
  { key: 'w_quick10', icon: '⚡', label: '১০টি কুইক/লাইভ জয়', target: 10, reward: 200000, event: 'quick_win' },
  { key: 'w_friend15', icon: '👥', label: 'বন্ধুদের সাথে ১৫টি ম্যাচ', target: 15, reward: 250000, event: 'friend_game' },
  { key: 'w_draw40', icon: '🃏', label: 'মোট ৪০টি কার্ড তুলুন', target: 40, reward: 200000, event: 'draw' },
];
const WEEKLY_ALL_BONUS = 500000; // ECONOMY x1000
// Secret achievements: the condition stays hidden ('???') until the
// badge unlocks; claims ride the same reward_claims rail ('sec:' keys).
const SECRET_ACHIEVEMENTS = [
  { key: 'streak7', icon: '🔥', label: 'অগ্নিধারা', reward: 300000, metric: (a, c) => (c.best_win_streak || 0) >= 7 },
  { key: 'rich50k', icon: '💰', label: 'কয়েন সম্রাট', reward: 500000, metric: (a, c) => (c.coins_earned || 0) >= 50000 },
  { key: 'social15', icon: '🌟', label: 'সবার প্রিয়', reward: 250000, metric: (a, c, friends) => friends >= 15 },
  { key: 'nightowl', icon: '🦉', label: 'রাতের পাখি', reward: 200000, metric: (a, c) => (c.secret_night || 0) >= 1 },
];
// Ranked tier rewards (once per season, claimed from the ranked panel).
const TIER_REWARDS = { silver: 100000, gold: 250000, platinum: 500000, diamond: 1000000 }; // ECONOMY x1000
const TIER_ORDER = ['bronze', 'silver', 'gold', 'platinum', 'diamond'];
// Clan levels from clan XP (games +10, wins +15, donations feed the war).
const CLAN_LEVEL_XP = [0, 200, 500, 1000, 2000, 3500, 5500, 8000, 12000, 18000];
function clanLevelOf(xp) {
  let lvl = 1;
  for (let i = 0; i < CLAN_LEVEL_XP.length; i++) if ((xp || 0) >= CLAN_LEVEL_XP[i]) lvl = i + 1;
  return lvl;
}
// Cosmetic theme sets: owning + equipping the full set lights the table.
const COSMETIC_SETS = [
  { key: 'royal', label: 'রয়েল সেট', skin: 'gold', frame: 'gold', effect: 'golden' },
];
// Server-side user preferences (feature-picks settings section).
const PREF_DEFAULTS = {
  invite_control: 'all',      // all | friends | none
  auto_decline: 0,            // busy mode: auto-decline social invites
  busy_note: '',
  profile_privacy: 'public',  // public | friends | private
  trainer: 0,                 // volunteer as a training-room mentor
};
const RARITY_LABELS = { common: 'সাধারণ', rare: 'বিরল', epic: 'এপিক', legendary: 'লিজেন্ডারি' };

// ------------------------------------------------------------ Level system (v5.19, owner spec 2026-11-25;
// XP cost doubled after level 25 — owner order 2026-11-29)
// Levels 1-50; the cost to go from level L to L+1 is 100*L XP below
// level 25 and 200*L XP from level 25 on, so the total XP needed to
// REACH level L is 50*L*(L-1) for L <= 25 and 100*L*(L-1) - 30,000
// for L > 25 — 215,000 XP to MAX (30,000 to level 25, 35,000 to 26).
// Everyone restarts at Level 1 / 0 XP at launch (coins, wins and
// Division are untouched). Level is prestige only: no gameplay
// advantage. Milestone coin gifts: the owner's endpoints are L5:
// 10,000 and L50: 1,000,000; the steps between are my progression
// (flagged to the owner in the v5.19 report).
export const LEVEL_MAX = 50;
export const LEVEL_MAX_XP = 100 * LEVEL_MAX * (LEVEL_MAX - 1) - 30000; // 215,000
export function xpForLevel(level) {
  // Piecewise: 50*L*(L-1) up to L=25 (30,000 XP), then the doubled
  // rate 100*L*(L-1) - 30,000 — continuous at L=25, 35,000 at L=26.
  return level <= 25 ? 50 * level * (level - 1) : 100 * level * (level - 1) - 30000;
}
export function levelForXp(xp) {
  xp = Math.max(0, Math.floor(xp) || 0);
  let level = 1;
  while (level < LEVEL_MAX && xp >= xpForLevel(level + 1)) level++;
  return level;
}
export function xpProgress(xp) {
  const level = levelForXp(xp);
  return { level, into: xp - xpForLevel(level), next: level >= LEVEL_MAX ? 0 : (level >= 25 ? 200 * level : 100 * level) };
}
// Old (pre-v5.26.11) XP table, kept ONLY for the top-up grant's live
// target computation: 50*L*(L-1) XP to reach level L. The live table is
// xpForLevel/levelForXp above — never use this for display or for any
// other level decision.
export function levelForXpOld(xp) {
  xp = Math.max(0, Math.floor(xp) || 0);
  let level = 1;
  while (level < LEVEL_MAX && xp >= 50 * (level + 1) * level) level++;
  return level;
}
export const LEVEL_MILESTONE_GIFTS = { 5: 10000, 10: 25000, 15: 50000, 20: 100000, 25: 150000, 30: 250000, 35: 400000, 45: 600000, 50: 1000000 };

// XP top-up grant (owner-decision-draft B / fix-plan Option C), v5.26.11.
// Absolute SET to the NEW threshold for each player's LIVE level —
// never an increment (exact current XP is not readable without the admin
// pass). floorXp is the target for the level measured at design time
// (polo 31, Mehedi 29, band ~12:20); the live target is computed from
// the pre-grant XP with the OLD table at run time (see runXp25TopupGrant
// step 3) — both players are actively playing, and one match can push
// polo past old-L32 (49,600) or Mehedi past old-L30 (43,500). A
// hardcoded SET would DEMOTE them (32->31, 30->29); the live target
// tops them up to THEIR level instead.
export const XP25_TOPUP_TARGETS = [
  { playerId: 1006, name: 'polo ar', floorXp: 63000, floorLevel: 31 },
  { playerId: 1008, name: 'Mehedi Hasan Mahi', floorXp: 51200, floorLevel: 29 },
];
// Milestone gifts, from LEVEL_MILESTONE_GIFTS above. NOTE: no L40
// milestone exists (35 -> 45) — never seed a lvl:40 row.
export const XP25_TOPUP_MILESTONES = [5, 10, 15, 20, 25, 30, 35, 45, 50];
export const XP25_TOPUP_META_KEY = 'xp25_topup_v1';
export const XP25_TOPUP_BEFORE_KEY = 'xp25_topup_v1:before';

// Standard single-elimination seed order for a bracket of `size`
// (power of two): [1, size, ...] so seed 1 meets the weakest seed.
function seedOrder(size) {
  if (size <= 2) return [1, 2];
  const prev = seedOrder(size / 2);
  const out = [];
  for (const s of prev) { out.push(s); out.push(size + 1 - s); }
  return out;
}

// Separate admin app: default stake tiers (owner's new spec,
// 2026-11-24). Stored in settings ('stake_tiers') once the admin
// saves a change; the game reads them once its stake hook lands.
const ADMIN_APP_STAKE_DEFAULTS = [50000, 100000, 500000, 1000000, 10000000, 50000000, 100000000]; // v5.22 hotfix: mirrors the admin's live list — 50k is the lowest live tier, dead 500/1k/5k/10k tiers removed
const ADMIN_APP_SEGMENTS = ['all', 'push', 'active7', 'inactive7', 'new7', 'division'];

export class AccountsDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(
        `CREATE TABLE IF NOT EXISTS accounts (
           phone TEXT PRIMARY KEY,
           player_id INTEGER UNIQUE,
           pass_hash TEXT NOT NULL,
           salt TEXT NOT NULL,
           name TEXT NOT NULL,
           photo TEXT,
           avatar INTEGER NOT NULL DEFAULT 0,
           coins INTEGER NOT NULL DEFAULT 500,
           matches INTEGER NOT NULL DEFAULT 0,
           wins INTEGER NOT NULL DEFAULT 0,
           coins_won INTEGER NOT NULL DEFAULT 0,
           last_gift TEXT,
           last_rescue TEXT,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS sessions (
           token_hash TEXT PRIMARY KEY,
           phone TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS meta (
           key TEXT PRIMARY KEY,
           value TEXT
         )`
      );
      sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('next_player_id', '1001')`);
      // Admin flag + ban flag on existing accounts (guarded, like the
      // leaderboard photo column).
      const cols = sql.exec("SELECT name FROM pragma_table_info('accounts')").toArray().map((r) => r.name);
      if (!cols.includes('is_admin')) sql.exec('ALTER TABLE accounts ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
      if (!cols.includes('banned')) sql.exec('ALTER TABLE accounts ADD COLUMN banned INTEGER NOT NULL DEFAULT 0');
      // Notifications inbox (target_phone NULL = broadcast to everyone).
      sql.exec(
        `CREATE TABLE IF NOT EXISTS notifications (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           target_phone TEXT,
           title TEXT NOT NULL,
           body TEXT NOT NULL,
           push_attempted INTEGER NOT NULL DEFAULT 0,
           push_ok INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS notification_reads (
           phone TEXT NOT NULL,
           notification_id INTEGER NOT NULL,
           read_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, notification_id)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS push_subs (
           phone TEXT NOT NULL,
           endpoint TEXT NOT NULL UNIQUE,
           keys_json TEXT NOT NULL,
           updated_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      // Site settings (announcement, maintenance) — simple key/value.
      sql.exec(
        `CREATE TABLE IF NOT EXISTS settings (
           key TEXT PRIMARY KEY,
           value TEXT
         )`
      );
      // Every mutating admin action leaves an audit row.
      sql.exec(
        `CREATE TABLE IF NOT EXISTS admin_audit (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           admin_phone TEXT NOT NULL,
           action TEXT NOT NULL,
           target TEXT,
           detail TEXT,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      // Live room registry, fed by GameRoom lifecycle events.
      sql.exec(
        `CREATE TABLE IF NOT EXISTS rooms (
           code TEXT PRIMARY KEY,
           mode TEXT,
           host_name TEXT,
           seats INTEGER NOT NULL DEFAULT 0,
           phase TEXT,
           updated_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      // Notify-hub item K: fullscreen match invites. One row per
      // invite; the receiver picks the stake at accept time, which
      // reserves a live 'quick' room for the pair. Expiry is lazy
      // (30s TTL, swept on read) — see expireMatchInvites().
      sql.exec(
        `CREATE TABLE IF NOT EXISTS match_invites (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           from_phone TEXT NOT NULL,
           to_phone TEXT NOT NULL,
           status TEXT NOT NULL DEFAULT 'pending',
           stake INTEGER NOT NULL DEFAULT 0,
           room_code TEXT NOT NULL DEFAULT '',
           from_ticket TEXT NOT NULL DEFAULT '',
           to_ticket TEXT NOT NULL DEFAULT '',
           created_at INTEGER NOT NULL DEFAULT 0,
           expires_at INTEGER NOT NULL DEFAULT 0,
           resolved_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      // Notification kind + meta (Phase 1): kind 'notice' (default) or
      // 'invite' (meta carries the room code) so the client inbox can
      // render a Join button on game invites.
      const ncols = sql.exec("SELECT name FROM pragma_table_info('notifications')").toArray().map((r) => r.name);
      if (!ncols.includes('kind')) sql.exec("ALTER TABLE notifications ADD COLUMN kind TEXT NOT NULL DEFAULT 'notice'");
      if (!ncols.includes('meta')) sql.exec('ALTER TABLE notifications ADD COLUMN meta TEXT');
      // Friend graph (Phase 1): one directed row per side. state:
      // 'out' = I sent the request, 'in' = they sent it to me,
      // 'friends' = accepted (both rows say 'friends').
      sql.exec(
        `CREATE TABLE IF NOT EXISTS friend_links (
           phone TEXT NOT NULL,
           other_phone TEXT NOT NULL,
           state TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, other_phone)
         )`
      );
      // Presence heartbeat (Phase 1): last-seen per account; a friend
      // counts as online when the heartbeat is fresher than 90s.
      sql.exec(
        `CREATE TABLE IF NOT EXISTS presence (
           phone TEXT PRIMARY KEY,
           last_seen INTEGER NOT NULL DEFAULT 0
         )`
      );
      // Per-account match history (Phase 1): last 20 finished games,
      // written by GameRoom via /internal/match-history at match end.
      sql.exec(
        `CREATE TABLE IF NOT EXISTS match_history (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           phone TEXT NOT NULL,
           mode TEXT NOT NULL,
           won INTEGER NOT NULL DEFAULT 0,
           coins_delta INTEGER NOT NULL DEFAULT 0,
           opponents TEXT,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      // ------------------------------------------------ Build 2 schema
      // Identity + rewards columns on accounts (guarded ALTERs).
      const acols = sql.exec("SELECT name FROM pragma_table_info('accounts')").toArray().map((r) => r.name);
      const addCol = (name, def) => { if (!acols.includes(name)) sql.exec('ALTER TABLE accounts ADD COLUMN ' + name + ' ' + def); };
      addCol('bio', 'TEXT');
      addCol('cover', 'INTEGER NOT NULL DEFAULT 0');
      addCol('name_color', 'TEXT');
      addCol('district', 'TEXT');
      addCol('title_key', 'TEXT');
      addCol('referred_by', 'INTEGER');
      addCol('referral_paid', 'INTEGER NOT NULL DEFAULT 0');
      addCol('login_streak', 'INTEGER NOT NULL DEFAULT 0');
      addCol('best_login_streak', 'INTEGER NOT NULL DEFAULT 0');
      addCol('total_login_days', 'INTEGER NOT NULL DEFAULT 0');
      addCol('last_login_day', 'TEXT');
      addCol('last_seen_at', 'INTEGER NOT NULL DEFAULT 0');
      addCol('comeback_pending', 'INTEGER NOT NULL DEFAULT 0');
      addCol('xp_total', 'INTEGER NOT NULL DEFAULT 0');
      addCol('xp_level', 'INTEGER NOT NULL DEFAULT 1');
      addCol('xp_last_day', 'TEXT');
      addCol('last_xp_gain', 'INTEGER NOT NULL DEFAULT 0');
      addCol('last_xp_at', 'INTEGER NOT NULL DEFAULT 0');
      // Level system (v5.19): one row per (player, match) — the award
      // is idempotent per match key, so a retried match-history call
      // can never double-award XP.
      sql.exec(
        `CREATE TABLE IF NOT EXISTS xp_awards (
           phone TEXT NOT NULL,
           match_key TEXT NOT NULL,
           xp INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, match_key)
         )`
      );
      // WALLET-SECURITY-1: one row per (player, match) claiming the
      // server-side pot settlement for that match. The GameRoom reports
      // the authoritative net coinsDelta per seat to
      // /internal/match-history; the settlement is applied exactly once
      // per key (a retried/duplicated report is a no-op), mirroring the
      // xp_awards idempotency pattern above. A settlement row is the
      // claim: it is inserted BEFORE any wallet/counter mutation in the
      // handler, so a concurrent duplicate can never double-pay.
      sql.exec(
        `CREATE TABLE IF NOT EXISTS wallet_settlements (
           phone TEXT NOT NULL,
           match_key TEXT NOT NULL,
           coins_delta INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, match_key)
         )`
      );
      // Flexible per-account counters (server-side game stats, reward
      // cadence, lifetime coins earned…).
      sql.exec(
        `CREATE TABLE IF NOT EXISTS counters (
           phone TEXT NOT NULL,
           key TEXT NOT NULL,
           value INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, key)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS daily_missions (
           phone TEXT NOT NULL,
           day TEXT NOT NULL,
           idx INTEGER NOT NULL DEFAULT 0,
           mkey TEXT NOT NULL,
           progress INTEGER NOT NULL DEFAULT 0,
           claimed INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, day, idx)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS spin_days (
           phone TEXT NOT NULL,
           day TEXT NOT NULL,
           prize INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, day)
         )`
      );
      // One-shot reward claims (achievements, streak milestones).
      sql.exec(
        `CREATE TABLE IF NOT EXISTS reward_claims (
           phone TEXT NOT NULL,
           claim_key TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, claim_key)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS lucky_tickets (
           phone TEXT NOT NULL,
           week TEXT NOT NULL,
           tickets INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, week)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS transfers (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           from_phone TEXT NOT NULL,
           to_phone TEXT NOT NULL,
           amount INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS promo_codes (
           code TEXT PRIMARY KEY,
           amount INTEGER NOT NULL DEFAULT 0,
           max_uses INTEGER NOT NULL DEFAULT 1,
           uses INTEGER NOT NULL DEFAULT 0,
           expires_at INTEGER NOT NULL DEFAULT 0,
           created_by TEXT,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS promo_redemptions (
           code TEXT NOT NULL,
           phone TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (code, phone)
         )`
      );
      // ------------------------------------------------ Build 3 schema: Competition & Social
      addCol('elo', 'INTEGER NOT NULL DEFAULT 1000');
      addCol('muted_until', 'INTEGER NOT NULL DEFAULT 0');
      // Admin rebuild (2026-11-24): manual VIP grant from the admin
      // panel. Stat-based VIP (isVipRow) still applies on its own;
      // this flag only ADDS vip when the admin turns it on.
      addCol('vip_manual', 'INTEGER NOT NULL DEFAULT 0');
      // ------------------------------------------------ Build 4 schema: Modes & Experience
      addCol('card_skin', "TEXT NOT NULL DEFAULT 'classic'");
      addCol('avatar_frame', "TEXT NOT NULL DEFAULT 'none'");
      // Cosmetics bought with coins (stat/VIP unlocks are computed).
      sql.exec(
        `CREATE TABLE IF NOT EXISTS cosmetic_owned (
           phone TEXT NOT NULL,
           kind TEXT NOT NULL,
           item_key TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, kind, item_key)
         )`
      );
      // Match replays (Build 4): one JSON blob per finished round,
      // written by GameRoom via /internal/replay; newest 10 kept.
      sql.exec(
        `CREATE TABLE IF NOT EXISTS replays (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           phone TEXT NOT NULL,
           mode TEXT NOT NULL,
           data TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS weekly_stats (
           phone TEXT NOT NULL,
           week TEXT NOT NULL,
           wins INTEGER NOT NULL DEFAULT 0,
           coins INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, week)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS ranked_seasons (
           phone TEXT NOT NULL,
           season TEXT NOT NULL,
           points INTEGER NOT NULL DEFAULT 0,
           wins INTEGER NOT NULL DEFAULT 0,
           games INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, season)
         )`
      );
      // one row per pair, phones stored in sorted order (a < b)
      sql.exec(
        `CREATE TABLE IF NOT EXISTS h2h_records (
           phone_a TEXT NOT NULL,
           phone_b TEXT NOT NULL,
           a_wins INTEGER NOT NULL DEFAULT 0,
           b_wins INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone_a, phone_b)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS blocks (
           phone TEXT NOT NULL,
           other_phone TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, other_phone)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS dm_messages (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           from_phone TEXT NOT NULL,
           to_phone TEXT NOT NULL,
           text TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0,
           read_at INTEGER
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS global_messages (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           phone TEXT NOT NULL,
           name TEXT NOT NULL,
           text TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS chat_rate (
           phone TEXT NOT NULL,
           scope TEXT NOT NULL,
           last_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, scope)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS clans (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           name TEXT NOT NULL,
           tag TEXT NOT NULL UNIQUE,
           leader_phone TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS clan_members (
           phone TEXT PRIMARY KEY,
           clan_id INTEGER NOT NULL,
           joined_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS clan_messages (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           clan_id INTEGER NOT NULL,
           phone TEXT NOT NULL,
           name TEXT NOT NULL,
           text TEXT NOT NULL,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS reports (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           reporter_phone TEXT NOT NULL,
           target_phone TEXT NOT NULL,
           reason TEXT NOT NULL,
           detail TEXT NOT NULL DEFAULT '',
           status TEXT NOT NULL DEFAULT 'open',
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS fair_flags (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           phone TEXT NOT NULL,
           kind TEXT NOT NULL,
           detail TEXT NOT NULL DEFAULT '',
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS elo_results (
           match_key TEXT PRIMARY KEY,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS tournaments (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           name TEXT NOT NULL,
           starts_at INTEGER NOT NULL DEFAULT 0,
           max_players INTEGER NOT NULL DEFAULT 8,
           stake INTEGER NOT NULL DEFAULT 0,
           status TEXT NOT NULL DEFAULT 'open',
           pot INTEGER NOT NULL DEFAULT 0,
           champion_phone TEXT,
           created_by TEXT,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS tournament_entries (
           tid INTEGER NOT NULL,
           phone TEXT NOT NULL,
           seed INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (tid, phone)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS tournament_matches (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           tid INTEGER NOT NULL,
           round INTEGER NOT NULL DEFAULT 1,
           slot INTEGER NOT NULL DEFAULT 1,
           p1_phone TEXT,
           p2_phone TEXT,
           room_code TEXT,
           winner_phone TEXT,
           state TEXT NOT NULL DEFAULT 'pending'
         )`
      );
      // ------------------------------------------------ Division schema
      sql.exec(
        `CREATE TABLE IF NOT EXISTS division_seasons (
           season_id INTEGER PRIMARY KEY,
           starts_at INTEGER NOT NULL DEFAULT 0,
           ends_at INTEGER NOT NULL DEFAULT 0,
           status TEXT NOT NULL DEFAULT 'open'
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS division_state (
           phone TEXT PRIMARY KEY,
           season_id INTEGER NOT NULL DEFAULT 1,
           division INTEGER NOT NULL DEFAULT 9,
           points INTEGER NOT NULL DEFAULT 0,
           matches_played INTEGER NOT NULL DEFAULT 0,
           rating INTEGER,
           peak_division INTEGER NOT NULL DEFAULT 9,
           updated_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS division_history (
           phone TEXT NOT NULL,
           season_id INTEGER NOT NULL,
           final_division INTEGER NOT NULL DEFAULT 9,
           final_rank INTEGER NOT NULL DEFAULT 0,
           prize INTEGER NOT NULL DEFAULT 0,
           rating INTEGER,
           points INTEGER NOT NULL DEFAULT 0,
           matches_played INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (phone, season_id)
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS division_results (
           match_key TEXT PRIMARY KEY,
           created_at INTEGER NOT NULL DEFAULT 0
         )`
      );
      // ------------------------------------------------ Feature-picks schema (owner form, 2026-11-23)
      addCol('peak_elo', 'INTEGER NOT NULL DEFAULT 1000');
      addCol('google_sub', 'TEXT');
      addCol('is_guest', 'INTEGER NOT NULL DEFAULT 0');
      addCol('login_phone', 'TEXT');
      addCol('verified', 'INTEGER NOT NULL DEFAULT 0');
      addCol('name_changed_at', 'INTEGER NOT NULL DEFAULT 0');
      addCol('skin_mode', "TEXT NOT NULL DEFAULT 'fixed'");
      addCol('vanity_set', 'INTEGER NOT NULL DEFAULT 0');
      const ccols = sql.exec('PRAGMA table_info(clans)').toArray().map((r) => r.name);
      const addClanCol = (n, d) => { if (!ccols.includes(n)) sql.exec('ALTER TABLE clans ADD COLUMN ' + n + ' ' + d); };
      addClanCol('logo', "TEXT NOT NULL DEFAULT '🏰'");
      addClanCol('announcement', "TEXT NOT NULL DEFAULT ''");
      addClanCol('join_mode', "TEXT NOT NULL DEFAULT 'open'");
      addClanCol('district', "TEXT NOT NULL DEFAULT ''");
      addClanCol('language', "TEXT NOT NULL DEFAULT ''");
      addClanCol('invite_code', 'TEXT');
      addClanCol('last_rename_at', 'INTEGER NOT NULL DEFAULT 0');
      addClanCol('xp', 'INTEGER NOT NULL DEFAULT 0');
      const mcols = sql.exec('PRAGMA table_info(clan_members)').toArray().map((r) => r.name);
      if (!mcols.includes('role')) sql.exec("ALTER TABLE clan_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'");
      const tcols = sql.exec('PRAGMA table_info(tournaments)').toArray().map((r) => r.name);
      if (!tcols.includes('clan_id')) sql.exec('ALTER TABLE tournaments ADD COLUMN clan_id INTEGER NOT NULL DEFAULT 0');
      const rcols = sql.exec('PRAGMA table_info(replays)').toArray().map((r) => r.name);
      if (!rcols.includes('starred')) sql.exec('ALTER TABLE replays ADD COLUMN starred INTEGER NOT NULL DEFAULT 0');
      const scols = sql.exec('PRAGMA table_info(sessions)').toArray().map((r) => r.name);
      if (!scols.includes('user_agent')) sql.exec("ALTER TABLE sessions ADD COLUMN user_agent TEXT NOT NULL DEFAULT ''");
      if (!scols.includes('device_hash')) sql.exec("ALTER TABLE sessions ADD COLUMN device_hash TEXT NOT NULL DEFAULT ''");
      if (!scols.includes('last_seen_at')) sql.exec('ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0');
      const rmcols = sql.exec('PRAGMA table_info(rooms)').toArray().map((r) => r.name);
      if (rmcols.length && !rmcols.includes('players')) sql.exec("ALTER TABLE rooms ADD COLUMN players TEXT NOT NULL DEFAULT ''");
      sql.exec(`CREATE TABLE IF NOT EXISTS follows (
        follower_phone TEXT NOT NULL, followee_phone TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (follower_phone, followee_phone))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS friend_meta (
        phone TEXT NOT NULL, friend_phone TEXT NOT NULL, starred INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (phone, friend_phone))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS weekly_missions (
        phone TEXT NOT NULL, week TEXT NOT NULL, mission_key TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0, claimed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (phone, week, mission_key))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS elo_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, delta INTEGER NOT NULL DEFAULT 0,
        won INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT '', opp_mean INTEGER NOT NULL DEFAULT 0,
        expected_pct INTEGER NOT NULL DEFAULT 50, streak_bonus INTEGER NOT NULL DEFAULT 0,
        protected INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS ranked_h2h (
        phone_a TEXT NOT NULL, phone_b TEXT NOT NULL, a_wins INTEGER NOT NULL DEFAULT 0, b_wins INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (phone_a, phone_b))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS match_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, mode TEXT NOT NULL DEFAULT '',
        won INTEGER NOT NULL DEFAULT 0, coins_delta INTEGER NOT NULL DEFAULT 0,
        opponents TEXT NOT NULL DEFAULT '[]', opp_phones TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS user_prefs (
        phone TEXT PRIMARY KEY, data TEXT NOT NULL DEFAULT '{}')`);
      sql.exec(`CREATE TABLE IF NOT EXISTS support_tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'ticket',
        subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', screenshot TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open', reply TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS qa_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'q',
        parent_id INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS clan_applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT, clan_id INTEGER NOT NULL, phone TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS clan_treasury (
        clan_id INTEGER PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS clan_contrib (
        clan_id INTEGER NOT NULL, phone TEXT NOT NULL, week TEXT NOT NULL,
        points INTEGER NOT NULL DEFAULT 0, coins INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (clan_id, phone, week))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS clan_week (
        clan_id INTEGER NOT NULL, week TEXT NOT NULL, xp INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (clan_id, week))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS clan_alliances (
        id INTEGER PRIMARY KEY AUTOINCREMENT, clan_a INTEGER NOT NULL, clan_b INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS clan_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, clan_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS replay_bookmarks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, replay_id INTEGER NOT NULL,
        frame_idx INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS wishlist (
        phone TEXT NOT NULL, kind TEXT NOT NULL, item_key TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (phone, kind, item_key))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS challenge_board (
        id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, stake INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
        acceptor_phone TEXT, room_code TEXT, created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS mini_leagues (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE,
        owner_phone TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS mini_league_members (
        league_id INTEGER NOT NULL, phone TEXT NOT NULL, PRIMARY KEY (league_id, phone))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS qr_tokens (
        token TEXT PRIMARY KEY, phone TEXT NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS otp_codes (
        phone TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT 'login', code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (phone, purpose))`);
      sql.exec(`CREATE TABLE IF NOT EXISTS devices_seen (
        phone TEXT NOT NULL, device_hash TEXT NOT NULL, user_agent TEXT NOT NULL DEFAULT '',
        first_seen_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (phone, device_hash))`);
      // ------------------------------------------------ Separate admin app
      // (/admin/, "মিডনাইট কমান্ড" — owner picks 2026-11-24). Its auth is
      // fully independent of game accounts: ONE security pass (salted
      // PBKDF2 hash, set by the owner himself on first run — never
      // hardcoded) + hashed, expiring session tokens + login throttling.
      sql.exec(`CREATE TABLE IF NOT EXISTS admin_app_auth (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS admin_app_sessions (
        token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL DEFAULT 0)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS admin_app_attempts (
        key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0,
        window_start INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0)`);
      // Scheduled / segmented push queue for the admin app. Rows are
      // delivered by the DO alarm (and lazily on admin reads).
      sql.exec(`CREATE TABLE IF NOT EXISTS admin_app_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, body TEXT NOT NULL, image_url TEXT NOT NULL DEFAULT '',
        segment TEXT NOT NULL DEFAULT 'all', send_at INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'scheduled',
        result TEXT, created_at INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL DEFAULT 0)`);
      // Admin-created events (records + flags; the game reads them once
      // its event hooks land — see the admin-app report).
      sql.exec(`CREATE TABLE IF NOT EXISTS admin_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'custom', note TEXT NOT NULL DEFAULT '',
        starts_at INTEGER NOT NULL DEFAULT 0, ends_at INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL DEFAULT 0)`);
      // Account-recovery requests (public form -> admin approval queue).
      sql.exec(`CREATE TABLE IF NOT EXISTS recovery_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL DEFAULT 0, decided_at INTEGER NOT NULL DEFAULT 0)`);
      // Ranked season resets archive the outgoing ladder here.
      sql.exec(`CREATE TABLE IF NOT EXISTS ranked_season_archive (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL, season TEXT NOT NULL,
        points INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0,
        games INTEGER NOT NULL DEFAULT 0, archived_at INTEGER NOT NULL DEFAULT 0)`);
      // Admin rebuild (2026-11-24): private per-player admin notes —
      // written and read ONLY through the admin app, never shown in
      // the game.
      sql.exec(`CREATE TABLE IF NOT EXISTS admin_player_notes (
        phone TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0)`);
      // XP top-up grant (v5.26.11, owner-decision-draft B): runs LAST,
      // after every CREATE TABLE / addCol above, inside this same
      // blockConcurrencyWhile — so the grant completes before the first
      // request on the new code is served (formula + grant land in one
      // deploy; no demoted 28/27 or inflated 36/32 state is ever visible).
      // A throw out of this callback would kill the boot, so the call is
      // guarded: on failure audit FAILED and serve — the guard key is
      // unset, so the next boot retries and converges.
      try {
        this.runXp25TopupGrant();
      } catch (e) {
        this.audit('admin-app', 'xp25-topup-FAILED', null,
          'constructor throw: ' + (e && e.message ? e.message : String(e)));
      }
    });
  }

  // XP top-up grant (owner-decision-draft B / fix-plan Option C), v5.26.11.
  // One-shot migration, guarded by meta key xp25_topup_v1. Direct SQL
  // UPDATE only — NEVER awardXp (its gift loop would re-fire milestones;
  // polo already claimed the L30 250,000 gift). Never touches coins,
  // coins_won, xp_awards, xp_last_day / last_xp_gain / last_xp_at,
  // matches, wins, Division or clan XP.
  //
  // Step order (do not reorder):
  //  1. Meta guard: 'done' -> return immediately (primary idempotency).
  //  2. Read both rows by player_id (never by phone); note any missing row.
  //  3. Effective before-values: a stored `xp25_topup_v1:before` entry wins
  //     (it holds the TRUE pre-grant values even on a retry boot, when the
  //     live row already shows the granted XP); fresh entries come from the
  //     live row. The LIVE target is computed here from the pre-grant XP
  //     under the OLD table — targetLevel = levelForXpOld(before.xp_total),
  //     targetXp = xpForLevel(targetLevel) — and recorded in the :before
  //     entry alongside the before-XP, so the rollback knows the granted
  //     target. The merged :before JSON is written DURABLY here, BEFORE
  //     any UPDATE runs — first-write-wins merge, so a recorded entry is
  //     never overwritten with a post-grant value. This record is what
  //     makes an exact XP restore possible on rollback (see
  //     ~/workspace/uno-adda-build/xp25/rollback-xp-restore.md).
  //  4. Seed the inert `lvl:<M>` claim rows in reward_claims from the
  //     PRE-grant xp_total against the OLD thresholds T_old(M) =
  //     50*M*(M-1) — never the new levelForXp, or polo's lvl:30 row would
  //     be missed (his pre-grant XP reads only 28 under the new table).
  //     INSERT OR IGNORE, so re-runs are safe. Nothing reads `lvl:` keys
  //     today; the rows are future-proofing for a gift guard.
  //  5. Conditional SET (= MAX semantics): UPDATE ... WHERE xp_total <
  //     effective target, where effective target = MAX(floorXp,
  //     computed targetXp). A player already at/above the effective
  //     target is left untouched — XP earned after the grant is never
  //     dragged back. The floor stops the live target ever dropping
  //     below the measured-band target (63,000 / 51,200); the computed
  //     target stops a hardcoded SET demoting a player who played past
  //     a band edge before deploy (old-32 -> 69,200, old-30 -> 57,000).
  //  6. Read-back asserts per player (see the code): exact target when the
  //     UPDATE wrote, unchanged values when it was a no-op, coins identical
  //     to the pre-UPDATE read, derived level at/above the target, seed
  //     count exactly as computed from the pre-grant XP.
  //  7. ONLY after all asserts pass: set the meta guard to 'done' and
  //     audit 'xp25-topup' (detail built from the read-back after-values,
  //     so a retry boot still reports the truth).
  //
  // Failure semantics: a missing player row or a failed assert audits
  // `xp25-topup-FAILED`, leaves the meta key unset, and returns — the DO
  // still boots and serves. The present player's grant (if any) still
  // stands: the next boot retries and converges (SETs idempotent, seed
  // INSERT OR IGNORE, :before merge never overwrites a true value).
  // Reader-atomicity comes from blockConcurrencyWhile, not from a SQL
  // transaction — do not claim transactional atomicity this code does
  // not provide.
  runXp25TopupGrant() {
    const sql = this.sql();
    const doneRow = sql.exec('SELECT value FROM meta WHERE key = ?', XP25_TOPUP_META_KEY).toArray()[0];
    if (doneRow && doneRow.value === 'done') return { applied: false, alreadyDone: true };
    // 2. Read both rows first.
    const rows = {};
    const missing = [];
    for (const t of XP25_TOPUP_TARGETS) {
      const r = sql.exec('SELECT phone, xp_total, xp_level, coins FROM accounts WHERE player_id = ?', t.playerId).toArray()[0];
      if (!r) missing.push(t.playerId);
      else rows[t.playerId] = { phone: r.phone, xp_total: r.xp_total || 0, xp_level: r.xp_level || 1, coins: r.coins || 0 };
    }
    // 3. Effective before-values + durable record BEFORE any UPDATE.
    let storedBefore = {};
    try {
      const bRow = sql.exec('SELECT value FROM meta WHERE key = ?', XP25_TOPUP_BEFORE_KEY).toArray()[0];
      storedBefore = (bRow && bRow.value) ? (JSON.parse(bRow.value) || {}) : {};
      if (typeof storedBefore !== 'object' || Array.isArray(storedBefore)) storedBefore = {};
    } catch { storedBefore = {}; }
    const before = {};
    for (const t of XP25_TOPUP_TARGETS) {
      if (!rows[t.playerId]) continue;
      before[t.playerId] = storedBefore[t.playerId] || rows[t.playerId];
    }
    // Live target from the PRE-grant XP under the OLD table (see step 3
    // above): a player who played past a band edge before deploy keeps
    // THEIR level. Computed from before.xp_total (never the live row,
    // which on a retry boot already shows the granted XP) and recorded
    // in the :before entry, so the rollback knows the granted target.
    for (const t of XP25_TOPUP_TARGETS) {
      if (!before[t.playerId]) continue;
      const targetLevel = levelForXpOld(before[t.playerId].xp_total);
      before[t.playerId].targetLevel = targetLevel;
      before[t.playerId].targetXp = xpForLevel(targetLevel);
    }
    const mergedBefore = Object.assign({}, storedBefore, before);
    sql.exec(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      XP25_TOPUP_BEFORE_KEY, JSON.stringify(mergedBefore)
    );
    // 4. Seed the inert lvl:<M> rows from PRE-grant XP + OLD thresholds.
    const expectedSeed = {};
    for (const t of XP25_TOPUP_TARGETS) {
      if (!before[t.playerId]) continue;
      let n = 0;
      for (const m of XP25_TOPUP_MILESTONES) {
        if (before[t.playerId].xp_total >= 50 * m * (m - 1)) {
          sql.exec('INSERT OR IGNORE INTO reward_claims (phone, claim_key, created_at) VALUES (?, ?, ?)',
            before[t.playerId].phone, 'lvl:' + m, Date.now());
          n++;
        }
      }
      expectedSeed[t.playerId] = n;
    }
    // 5-6. Conditional SET + read-back asserts.
    let ok = true;
    const problems = [];
    const afterVals = {};
    for (const t of XP25_TOPUP_TARGETS) {
      if (!rows[t.playerId]) continue;
      // Effective target: the live-computed target, never below the
      // measured-band floor. SET xp_total := MAX(xp_total, effectiveXp).
      const targetLevel = before[t.playerId].targetLevel;
      const targetXp = before[t.playerId].targetXp;
      const effectiveXp = Math.max(t.floorXp, targetXp);
      const effectiveLevel = Math.max(t.floorLevel, targetLevel);
      const wasBelow = rows[t.playerId].xp_total < effectiveXp;
      sql.exec('UPDATE accounts SET xp_total = ?, xp_level = ? WHERE player_id = ? AND xp_total < ?',
        effectiveXp, effectiveLevel, t.playerId, effectiveXp);
      const after = sql.exec('SELECT phone, xp_total, xp_level, coins FROM accounts WHERE player_id = ?', t.playerId).toArray()[0];
      if (!after) { ok = false; problems.push(t.playerId + ': row vanished after UPDATE'); continue; }
      afterVals[t.playerId] = after;
      const xpOk = wasBelow ? after.xp_total === effectiveXp : after.xp_total === rows[t.playerId].xp_total;
      const lvlOk = wasBelow ? after.xp_level === effectiveLevel : after.xp_level === rows[t.playerId].xp_level;
      const coinsOk = after.coins === rows[t.playerId].coins;
      // Derived level: exact target when the UPDATE wrote; at/above the
      // target when the player was already past it (levelForXp is
      // monotonic in xp_total, so xp_total >= target implies this).
      const derived = levelForXp(after.xp_total);
      const derivedOk = wasBelow ? derived === effectiveLevel : derived >= effectiveLevel;
      const cRow = sql.exec("SELECT COUNT(*) AS c FROM reward_claims WHERE phone = ? AND claim_key LIKE 'lvl:%'", after.phone).toArray()[0];
      const seedCount = cRow ? Number(cRow.c) : -1;
      const seedOk = seedCount === expectedSeed[t.playerId];
      if (!xpOk || !lvlOk || !coinsOk || !derivedOk || !seedOk) {
        ok = false;
        problems.push(t.playerId + ': xp=' + xpOk + ' lvl=' + lvlOk + ' coins=' + coinsOk + ' derived=' + derivedOk + ' seed=' + seedOk + ' (' + seedCount + ' vs ' + expectedSeed[t.playerId] + ')');
      }
    }
    if (missing.length > 0) { ok = false; problems.push('missing player_id: ' + missing.join(',')); }
    if (!ok) {
      this.audit('admin-app', 'xp25-topup-FAILED', null, problems.join('; '));
      return { applied: false, failed: true, problems };
    }
    // 7. ONLY after all asserts pass: mark done + audit.
    sql.exec("INSERT INTO meta (key, value) VALUES (?, 'done') ON CONFLICT(key) DO UPDATE SET value = 'done'", XP25_TOPUP_META_KEY);
    // Detail from the read-back after-values (the truth, including a
    // no-op player left above target) — never from the target alone.
    const detail = XP25_TOPUP_TARGETS.map((t) => {
      const a = afterVals[t.playerId];
      return t.playerId + ': ' + before[t.playerId].xp_total + '->' + (a ? a.xp_total : '?') + ' L' + (a ? a.xp_level : '?');
    }).join('; ') + '; coins unchanged';
    this.audit('admin-app', 'xp25-topup', null, detail);
    return { applied: true, before };
  }

  isAdminRow(row) {
    if (!row) return false;
    if (row.is_admin === 1) return true;
    return !!(this.env.ADMIN_PHONE && row.phone === this.env.ADMIN_PHONE);
  }

  audit(adminPhone, action, target, detail) {
    try {
      this.sql().exec(
        'INSERT INTO admin_audit (admin_phone, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?)',
        adminPhone, action, target || null, detail == null ? null : String(detail).slice(0, 300), Date.now()
      );
    } catch { /* audit is best-effort */ }
  }

  getSetting(key) {
    const r = this.sql().exec('SELECT value FROM settings WHERE key = ?', key).toArray()[0];
    return r ? r.value : null;
  }

  setSetting(key, value) {
    this.sql().exec(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key, value
    );
  }

  maintenanceOn() {
    return this.getSetting('maintenance') === '1';
  }

  sql() { return this.ctx.storage.sql; }

  // SECURITY-FIX helper: rows changed by the immediately preceding
  // INSERT/UPDATE/DELETE on this connection (SQLite changes()). No
  // await may sit between the write and this read — in the DO isolate
  // that makes the value exact (no other request's statement can land
  // in between). Returns -1 when the read itself fails; callers fall
  // back to a re-read comparison in that case. The money stays safe
  // either way: the conditional UPDATE already guarantees at-most-once,
  // only the 200-vs-409 distinction on a concurrent duplicate depends
  // on this read.
  sqlChanged() {
    try {
      const row = this.sql().exec('SELECT changes() AS c').toArray()[0];
      return row ? Number(row.c) || 0 : -1;
    } catch { return -1; }
  }

  accountByPhone(phone) {
    return this.sql().exec('SELECT * FROM accounts WHERE phone = ?', phone).toArray()[0] || null;
  }

  accountByPlayerId(playerId) {
    const id = Math.floor(Number(playerId));
    if (!Number.isFinite(id) || id <= 0) return null;
    return this.sql().exec('SELECT * FROM accounts WHERE player_id = ?', id).toArray()[0] || null;
  }

  friendState(phone, otherPhone) {
    const r = this.sql().exec(
      'SELECT state FROM friend_links WHERE phone = ? AND other_phone = ?', phone, otherPhone
    ).toArray()[0];
    return r ? r.state : null;
  }

  setFriendState(phone, otherPhone, state) {
    if (!state) {
      this.sql().exec('DELETE FROM friend_links WHERE phone = ? AND other_phone = ?', phone, otherPhone);
      return;
    }
    this.sql().exec(
      `INSERT INTO friend_links (phone, other_phone, state, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(phone, other_phone) DO UPDATE SET state = excluded.state`,
      phone, otherPhone, state, Date.now()
    );
  }

  isOnline(phone) {
    const r = this.sql().exec('SELECT last_seen FROM presence WHERE phone = ?', phone).toArray()[0];
    return !!r && Date.now() - r.last_seen < 90000;
  }

  lastSeenAt(phone) {
    const r = this.sql().exec('SELECT last_seen FROM presence WHERE phone = ?', phone).toArray()[0];
    return r ? r.last_seen : null;
  }

  // Notify-hub (I): the admin's fullscreen announcement, stored as
  // one JSON settings row. Distinct from the plain lobby `announcement`
  // banner setting, which is a different surface.
  popupAnnouncement() {
    try {
      const a = JSON.parse(this.getSetting('popup_announce') || 'null');
      if (a && typeof a === 'object') {
        return { active: !!a.active, title: String(a.title || ''), body: String(a.body || ''), publishedAt: a.publishedAt || 0 };
      }
    } catch { /* fall through to inactive */ }
    return { active: false, title: '', body: '', publishedAt: 0 };
  }

  setPopupAnnouncement(a) {
    this.setSetting('popup_announce', JSON.stringify(a));
  }

  // Where a push tap should land, by notification kind (+meta). The
  // client boot reads ?open= and routes to the matching view.
  pushTargetFor(kind, meta) {
    switch (kind) {
      case 'dm': return '/?open=dm' + (meta ? '&playerId=' + encodeURIComponent(meta) : '');
      case 'friend_request': return '/?open=friend-req';
      case 'clan': case 'clan_announce': return '/?open=clan';
      case 'tournament': return '/?open=tournaments';
      case 'announcement': return '/';
      case 'match_invite': return '/?open=match-invite';
      // Shop REMOVED (v5.26.7): the gift_box shop item is gone, so
      // the gift push tap lands on home now. meta is the sender's
      // playerId — not needed here.
      case 'gift': return '/';
      case 'invite': case 'h2h': case 'call': case 'revenge': case 'honor': case 'challenge':
        return meta ? '/?open=room&code=' + encodeURIComponent(meta) : '/';
      default: return '/';
    }
  }

  // Store a notification for one account and fan out a Web Push
  // (bounded, best-effort — the same discipline as admin notify).
  async notifyUser(targetPhone, title, body, kind = 'notice', meta = null, target = null) {
    const ins = this.sql().exec(
      'INSERT INTO notifications (target_phone, title, body, kind, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      targetPhone, String(title).slice(0, 80), String(body).slice(0, 500), kind, meta, Date.now()
    );
    const notifId = ins && typeof ins.lastRowId === 'number' ? ins.lastRowId : null;
    const subs = this.sql().exec('SELECT * FROM push_subs WHERE phone = ?', targetPhone).toArray();
    let pushOk = 0;
    await Promise.allSettled(subs.map(async (s) => {
      let keys = null;
      try { keys = JSON.parse(s.keys_json); } catch { keys = null; }
      if (!keys) return;
      const status = await sendPush(this.env, { endpoint: s.endpoint, keys }, { title: String(title).slice(0, 80), body: String(body).slice(0, 500), url: target || this.pushTargetFor(kind, meta) });
      if (status >= 200 && status < 300) pushOk++;
      if (status === 404 || status === 410) {
        this.sql().exec('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint);
      }
    }));
    if (notifId) {
      this.sql().exec('UPDATE notifications SET push_attempted = ?, push_ok = ? WHERE id = ?', subs.length, pushOk, notifId);
    }
    return notifId;
  }

  profileOf(row) {
    const xp = xpProgress(row.xp_total || 0);
    return {
      playerId: row.player_id,
      phone: row.phone,
      name: row.name,
      photo: row.photo || null,
      avatar: row.avatar,
      coins: row.coins,
      matches: row.matches,
      wins: row.wins,
      coinsWon: row.coins_won,
      // Level system (v5.19): prestige levels 1-50.
      xp: row.xp_total || 0,
      level: xp.level,
      xpIntoLevel: xp.into,
      xpForNext: xp.next,
      lastXpGain: row.last_xp_gain || 0,
      lastXpAt: row.last_xp_at || 0,
      isAdmin: this.isAdminRow(row),
      banned: row.banned === 1,
      // Build 2 identity + rewards surface.
      bio: row.bio || '',
      cover: row.cover || 0,
      nameColor: row.name_color || null,
      district: row.district || null,
      title: row.title_key || 'novice',
      isVip: this.isVipRow(row),
      loginStreak: row.login_streak || 0,
      // Build 3 competition surface.
      elo: row.elo || ELO_START,
      tier: this.eloTierOf(row.elo || ELO_START).key,
      winStreak: this.counterGet(row.phone, 'win_streak'),
      bestWinStreak: this.counterGet(row.phone, 'best_win_streak'),
      clan: this.clanBrief(row.phone),
      mutedUntil: row.muted_until || 0,
      // Build 4 cosmetics.
      cardSkin: row.card_skin || 'classic',
      avatarFrame: row.avatar_frame || 'none',
      // Shop REMOVED (v5.26.7): no equipped shop items any more.
      equipped: {},
      // Feature-picks surface.
      peakElo: Math.max(row.peak_elo || 1000, row.elo || ELO_START),
      verified: row.verified === 1,
      isGuest: row.is_guest === 1,
      skinMode: row.skin_mode || 'fixed',
      achievementScore: this.achievementScoreOf(row),
      createdAt: row.created_at || 0,
    };
  }

  // ------------------------------------------------------------ Build 2 helpers
  // ------------------------------------------------------------ Fix 1
  // PUBLIC player profile for the tap-to-view player card: everything a
  // fellow player may see, and nothing private — no phone, no coin
  // balance (lifetime coinsWon only), no session data. When a viewer is
  // known (valid Bearer token), the viewer's relationship rides along
  // so the client can paint the right action buttons.
  publicProfileOf(row, viewer) {
    const counters = this.countersOf(row.phone);
    const friendCount = this.friendCount(row.phone);
    const achievements = ACHIEVEMENTS.filter(
      (def) => (Math.floor(def.metric(row, counters, friendCount)) || 0) >= def.target
    ).length;
    const tier = this.eloTierOf(row.elo || ELO_START);
    const matches = row.matches || 0;
    const wins = row.wins || 0;
    const out = {
      playerId: row.player_id, name: row.name, photo: row.photo || null, avatar: row.avatar || 0,
      nameColor: row.name_color || null, cover: row.cover || 0,
      title: row.title_key || 'novice', district: row.district || null, bio: row.bio || '',
      elo: row.elo || ELO_START, tier: tier.key, tierLabel: tier.label,
      level: levelForXp(row.xp_total || 0), // Level system (v5.19)
      matches, wins, winRate: matches > 0 ? Math.round((wins / matches) * 100) : 0,
      coinsWon: row.coins_won || 0,
      winStreak: counters.win_streak || 0, bestWinStreak: counters.best_win_streak || 0,
      clan: this.clanBrief(row.phone),
      achievements, achievementsTotal: ACHIEVEMENTS.length,
      isVip: this.isVipRow(row), avatarFrame: row.avatar_frame || 'none',
      cardSkin: row.card_skin || 'classic',
      // Shop REMOVED (v5.26.7): no equipped shop items any more.
      equipped: {},
      // Feature-picks surface.
      peakElo: Math.max(row.peak_elo || 1000, row.elo || ELO_START),
      verified: row.verified === 1,
      achievementScore: this.achievementScoreOf(row),
      following: false,
    };
    if (viewer) {
      out.relation = viewer.phone === row.phone
        ? 'self'
        : (this.friendState(viewer.phone, row.phone) || 'none');
      out.blockedByMe = !!this.sql().exec(
        'SELECT 1 FROM blocks WHERE phone = ? AND other_phone = ?', viewer.phone, row.phone
      ).toArray()[0];
      out.following = viewer.phone !== row.phone && !!this.sql().exec(
        'SELECT 1 FROM follows WHERE follower_phone = ? AND followee_phone = ?', viewer.phone, row.phone
      ).toArray()[0];
    }
    return out;
  }

  // Feature-picks: achievement score = summed rewards of every
  // unlocked badge (regular + secret).
  achievementScoreOf(row) {
    const counters = this.countersOf(row.phone);
    const friends = this.friendCount(row.phone);
    let score = 0;
    for (const def of ACHIEVEMENTS) {
      if ((Math.floor(def.metric(row, counters, friends)) || 0) >= def.target) score += def.reward;
    }
    for (const def of SECRET_ACHIEVEMENTS) {
      if (def.metric(row, counters, friends)) score += def.reward;
    }
    return score;
  }

  isVipRow(row) {
    if (!row) return false;
    if (row.vip_manual === 1) return true; // admin-panel grant
    return (row.wins || 0) >= 150 || (row.total_login_days || 0) >= 30;
  }

  // ------------------------------------------------------------ Build 4 helpers
  cosmeticOwned(phone, kind, key) {
    const r = this.sql().exec(
      'SELECT item_key FROM cosmetic_owned WHERE phone = ? AND kind = ? AND item_key = ?', phone, kind, key
    ).toArray()[0];
    return !!r;
  }

  skinUnlocked(row, def) {
    if (!def) return false;
    if (def.key === 'classic') return true;
    if (this.cosmeticOwned(row.phone, 'skin', def.key)) return true;
    if (def.wins && (row.wins || 0) >= def.wins) return true;
    if (def.vip && this.isVipRow(row)) return true;
    return false;
  }

  frameUnlocked(row, def) {
    if (!def) return false;
    if (def.key === 'none') return true;
    if (this.cosmeticOwned(row.phone, 'frame', def.key)) return true;
    if (def.wins && (row.wins || 0) >= def.wins) return true;
    if (def.streak && this.counterGet(row.phone, 'best_win_streak') >= def.streak) return true;
    if (def.vip && this.isVipRow(row)) return true;
    // Feature-picks: anniversary frame — account at least 1 year old.
    if (def.anniversary && row.created_at && Date.now() - row.created_at >= 365 * 24 * 3600 * 1000) return true;
    return false;
  }

  // Feature-picks: the time-limited skin campaign. Stored in settings
  // so the window is one real deadline; seeded lazily to the end of
  // the current Dhaka month on first read.
  limitedInfo() {
    let info = null;
    try { info = JSON.parse(this.getSetting('limited_skin') || 'null'); } catch { info = null; }
    if (!info || !info.key || !Number.isFinite(Number(info.until))) {
      const now = new Date(Date.now() + 6 * 3600 * 1000);
      const until = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 6 * 3600 * 1000;
      info = { key: 'sunset', until };
      this.setSetting('limited_skin', JSON.stringify(info));
    }
    return { key: info.key, until: Number(info.until), available: Date.now() < Number(info.until) };
  }

  cosmeticsOf(row) {
    const limited = this.limitedInfo();
    const wish = new Set(this.sql().exec(
      'SELECT kind, item_key FROM wishlist WHERE phone = ?', row.phone
    ).toArray().map((r) => r.kind + ':' + r.item_key));
    const skinMode = row.skin_mode || 'fixed';
    const sets = COSMETIC_SETS.map((s) => ({
      key: s.key, label: s.label, effect: s.effect,
      active: (row.card_skin || 'classic') === s.skin && (row.avatar_frame || 'none') === s.frame,
      complete: this.skinUnlocked(row, SKIN_BY_KEY[s.skin]) && this.frameUnlocked(row, FRAME_BY_KEY[s.frame]),
    }));
    return {
      skins: CARD_SKINS.map((def) => ({
        key: def.key, label: def.label, desc: def.desc,
        price: def.price || null,
        rarity: def.rarity || 'common', rarityLabel: RARITY_LABELS[def.rarity || 'common'],
        limited: !!def.limited,
        available: def.limited ? (limited.key === def.key && limited.available) : true,
        availableUntil: def.limited && limited.key === def.key ? limited.until : null,
        wishlisted: wish.has('skin:' + def.key),
        owned: def.key !== 'classic' && this.cosmeticOwned(row.phone, 'skin', def.key),
        unlocked: this.skinUnlocked(row, def),
        equipped: skinMode === 'fixed' && (row.card_skin || 'classic') === def.key,
      })),
      frames: AVATAR_FRAMES.map((def) => ({
        key: def.key, label: def.label, desc: def.desc,
        price: null,
        rarity: def.rarity || 'common', rarityLabel: RARITY_LABELS[def.rarity || 'common'],
        wishlisted: wish.has('frame:' + def.key),
        owned: def.key !== 'none' && this.cosmeticOwned(row.phone, 'frame', def.key),
        unlocked: this.frameUnlocked(row, def),
        equipped: (row.avatar_frame || 'none') === def.key,
      })),
      skinMode,
      sets,
      setEffect: (sets.find((s) => s.active) || {}).effect || null,
    };
  }

  counterGet(phone, key) {
    const r = this.sql().exec('SELECT value FROM counters WHERE phone = ? AND key = ?', phone, key).toArray()[0];
    return r ? r.value : 0;
  }

  counterAdd(phone, key, n) {
    this.sql().exec(
      `INSERT INTO counters (phone, key, value) VALUES (?, ?, ?)
       ON CONFLICT(phone, key) DO UPDATE SET value = value + excluded.value`,
      phone, key, n
    );
    return this.counterGet(phone, key);
  }

  counterSet(phone, key, value) {
    this.sql().exec(
      `INSERT INTO counters (phone, key, value) VALUES (?, ?, ?)
       ON CONFLICT(phone, key) DO UPDATE SET value = excluded.value`,
      phone, key, value
    );
    return value;
  }

  countersOf(phone) {
    const out = {};
    for (const r of this.sql().exec('SELECT key, value FROM counters WHERE phone = ?', phone).toArray()) {
      out[r.key] = r.value;
    }
    return out;
  }

  // Credit coins server-side; positive credits count toward the
  // lifetime "coins earned" counter used by achievements.
  creditCoins(phone, amount) {
    this.sql().exec('UPDATE accounts SET coins = coins + ? WHERE phone = ?', amount, phone);
    if (amount > 0) this.counterAdd(phone, 'coins_earned', amount);
    const r = this.accountByPhone(phone);
    return r ? r.coins : 0;
  }

  friendCount(phone) {
    const r = this.sql().exec(
      "SELECT COUNT(*) AS c FROM friend_links WHERE phone = ? AND state = 'friends'", phone
    ).toArray()[0];
    return r ? r.c : 0;
  }

  titleUnlocked(acct, def) {
    if (!def) return false;
    if (!def.need) return true;
    if (def.need.wins != null) return (acct.wins || 0) >= def.need.wins;
    if (def.need.balance != null) return (acct.coins || 0) >= def.need.balance;
    if (def.need.friends != null) return this.friendCount(acct.phone) >= def.need.friends;
    return false;
  }

  // Login-day bookkeeping, run on login + session restore: Dhaka-day
  // login streak, total login days, last-seen, and comeback detection
  // (a >= 3 day absence arms a one-time welcome-back bonus).
  touchActivity(acct) {
    if (!acct) return;
    const now = Date.now();
    const today = dhakaToday();
    let streak = acct.login_streak || 0;
    let best = acct.best_login_streak || 0;
    let total = acct.total_login_days || 0;
    let comeback = acct.comeback_pending || 0;
    if (acct.last_seen_at && now - acct.last_seen_at >= 3 * 86400000 && !comeback) comeback = 1;
    // Feature-picks: inactive-account notice — returning after 25+
    // days away earns one heads-up (throttled to once per 25 days).
    if (acct.last_seen_at && now - acct.last_seen_at >= 25 * 86400000
        && now - this.counterGet(acct.phone, 'inactive_notice_at') >= 25 * 86400000) {
      this.counterSet(acct.phone, 'inactive_notice_at', now);
      this.notifyUser(acct.phone, '👋 অনেকদিন পর দেখা!',
        'আপনি অনেকদিন আসেননি — অ্যাকাউন্টটি সক্রিয় রাখতে মাঝে মাঝে লগইন করুন। আপনার কয়েন ও অগ্রগতি সব ঠিক আছে!',
        'notice', null);
    }
    if (acct.last_login_day !== today) {
      streak = acct.last_login_day === dhakaDateStr(-1) ? streak + 1 : 1;
      total += 1;
      if (streak > best) best = streak;
    }
    this.sql().exec(
      `UPDATE accounts SET login_streak = ?, best_login_streak = ?, total_login_days = ?,
         last_login_day = ?, last_seen_at = ?, comeback_pending = ? WHERE phone = ?`,
      streak, best, total, today, now, comeback, acct.phone
    );
    acct.login_streak = streak;
    acct.best_login_streak = best;
    acct.total_login_days = total;
    acct.last_login_day = today;
    acct.last_seen_at = now;
    acct.comeback_pending = comeback;
  }

  // ------------------------------------------------------------ missions
  missionPicks(phone, day) {
    // Deterministic per account+day: [play mission, quick1, rotating].
    let h = 0;
    const s = phone + '|' + day;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    const play = h % 2 === 0 ? 'play3' : 'play5';
    const rotating = ['win2', 'draw5', 'invite1'][Math.floor(h / 2) % 3];
    return [play, 'quick1', rotating];
  }

  ensureMissions(phone) {
    const day = dhakaToday();
    const rows = this.sql().exec(
      'SELECT * FROM daily_missions WHERE phone = ? AND day = ? ORDER BY idx', phone, day
    ).toArray();
    if (rows.length >= 3) return rows;
    const picks = this.missionPicks(phone, day);
    picks.forEach((mkey, idx) => {
      this.sql().exec(
        'INSERT OR IGNORE INTO daily_missions (phone, day, idx, mkey, progress, claimed) VALUES (?, ?, ?, ?, 0, 0)',
        phone, day, idx, mkey
      );
    });
    return this.sql().exec(
      'SELECT * FROM daily_missions WHERE phone = ? AND day = ? ORDER BY idx', phone, day
    ).toArray();
  }

  missionList(phone) {
    return this.ensureMissions(phone).map((r) => {
      const def = MISSION_BY_KEY[r.mkey];
      if (!def) return null;
      return {
        key: def.key, label: def.label, target: def.target, reward: def.reward,
        progress: Math.min(r.progress, def.target), claimed: r.claimed === 1,
        done: r.progress >= def.target,
      };
    }).filter(Boolean);
  }

  bumpMissions(phone, event, n) {
    if (!n) return;
    for (const r of this.ensureMissions(phone)) {
      const def = MISSION_BY_KEY[r.mkey];
      if (!def || def.event !== event || r.claimed === 1) continue;
      const next = Math.min(def.target, r.progress + n);
      if (next !== r.progress) {
        this.sql().exec(
          'UPDATE daily_missions SET progress = ? WHERE phone = ? AND day = ? AND idx = ?',
          next, phone, r.day, r.idx
        );
      }
    }
  }

  // ------------------------------------------------------------ lucky draw
  // Draw one finished week: 3 distinct winners picked ticket-weighted,
  // prizes 500/300/200, credited + notified. Idempotent per week via a
  // settings flag; returns the winners (or null when already drawn).
  runLuckyDraw(week) {
    if (this.getSetting('lucky_drawn:' + week) === '1') return null;
    const rows = this.sql().exec(
      'SELECT phone, tickets FROM lucky_tickets WHERE week = ? AND tickets > 0', week
    ).toArray();
    const winners = [];
    const pool = rows.map((r) => ({ phone: r.phone, tickets: r.tickets }));
    const draws = Math.min(3, pool.length);
    for (let i = 0; i < draws; i++) {
      const total = pool.reduce((s, p) => s + p.tickets, 0);
      let roll = Math.random() * total;
      let pick = pool[pool.length - 1];
      for (const p of pool) { roll -= p.tickets; if (roll <= 0) { pick = p; break; } }
      pool.splice(pool.indexOf(pick), 1);
      const acct = this.accountByPhone(pick.phone);
      if (!acct) continue;
      const prize = LUCKY_PRIZES[i];
      this.creditCoins(pick.phone, prize);
      winners.push({ playerId: acct.player_id, name: acct.name, prize, tickets: pick.tickets });
    }
    this.setSetting('lucky_winners', JSON.stringify({ week, winners }));
    this.setSetting('lucky_drawn:' + week, '1');
    return winners;
  }

  async ensureLuckyDraw() {
    const lastWeek = dhakaWeekMonday(-1);
    if (this.getSetting('lucky_drawn:' + lastWeek) === '1') return;
    const winners = this.runLuckyDraw(lastWeek);
    if (winners) {
      for (const w of winners) {
        const acct = this.accountByPlayerId(w.playerId);
        if (acct) {
          await this.notifyUser(acct.phone, '🎟️ Weekly Lucky Draw', 'অভিনন্দন! আপনি লাকি ড্রতে ' + w.prize + ' কয়েন জিতেছেন! 🎉', 'notice', null);
        }
      }
    }
  }

  // ------------------------------------------------------------ Build 3 helpers
  eloTierOf(elo) {
    let tier = ELO_TIERS[0];
    for (const t of ELO_TIERS) if ((elo || ELO_START) >= t.min) tier = t;
    return tier;
  }

  isMuted(acct) {
    return !!acct && (acct.muted_until || 0) > Date.now();
  }

  blockedEither(a, b) {
    const r = this.sql().exec(
      'SELECT 1 AS x FROM blocks WHERE (phone = ? AND other_phone = ?) OR (phone = ? AND other_phone = ?) LIMIT 1',
      a, b, b, a
    ).toArray()[0];
    return !!r;
  }

  // Head-to-head record from `me`'s perspective: { w, l }.
  h2hVs(me, other) {
    if (!me || !other || me === other) return { w: 0, l: 0 };
    const [a, b] = me < other ? [me, other] : [other, me];
    const r = this.sql().exec('SELECT * FROM h2h_records WHERE phone_a = ? AND phone_b = ?', a, b).toArray()[0];
    if (!r) return { w: 0, l: 0 };
    return me === a ? { w: r.a_wins, l: r.b_wins } : { w: r.b_wins, l: r.a_wins };
  }

  recordH2H(winnerPhone, loserPhone) {
    const [a, b] = winnerPhone < loserPhone ? [winnerPhone, loserPhone] : [loserPhone, winnerPhone];
    const col = winnerPhone === a ? 'a_wins' : 'b_wins';
    this.sql().exec(
      `INSERT INTO h2h_records (phone_a, phone_b, a_wins, b_wins) VALUES (?, ?, ?, ?)
       ON CONFLICT(phone_a, phone_b) DO UPDATE SET ${col} = ${col} + 1`,
      a, b, col === 'a_wins' ? 1 : 0, col === 'b_wins' ? 1 : 0
    );
  }

  clanBrief(phone) {
    const r = this.sql().exec(
      `SELECT c.id, c.name, c.tag FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.phone = ?`,
      phone
    ).toArray()[0];
    return r ? { id: r.id, name: r.name, tag: r.tag } : null;
  }

  // Per-scope chat rate limit: true (and stamps) when the sender may
  // post now, false when they must wait.
  chatRateOk(phone, scope, gapMs) {
    const now = Date.now();
    const r = this.sql().exec('SELECT last_at FROM chat_rate WHERE phone = ? AND scope = ?', phone, scope).toArray()[0];
    if (r && now - r.last_at < gapMs) return false;
    this.sql().exec(
      `INSERT INTO chat_rate (phone, scope, last_at) VALUES (?, ?, ?)
       ON CONFLICT(phone, scope) DO UPDATE SET last_at = excluded.last_at`,
      phone, scope, now
    );
    return true;
  }

  // ------------------------------------------------------------ Division helpers
  divisionSeasonSync() {
    let row = this.sql().exec(
      "SELECT * FROM division_seasons WHERE status = 'open' ORDER BY season_id DESC LIMIT 1"
    ).toArray()[0];
    if (row) return row;
    const last = this.sql().exec(
      'SELECT * FROM division_seasons ORDER BY season_id DESC LIMIT 1'
    ).toArray()[0];
    const now = Date.now();
    const id = last ? last.season_id + 1 : 1;
    const starts = last ? last.ends_at : now;
    const ends = starts + DIVISION_SEASON_MS;
    this.sql().exec(
      'INSERT INTO division_seasons (season_id, starts_at, ends_at, status) VALUES (?, ?, ?, ?)',
      id, starts, ends, 'open'
    );
    row = this.sql().exec('SELECT * FROM division_seasons WHERE season_id = ?', id).toArray()[0];
    return row;
  }

  // Synchronous part of a season rollover: rankings, prizes, archive
  // and the reset all land in one uninterrupted block, so a second
  // caller can never double-pay or double-archive. Notifications are
  // returned and sent by the async wrapper afterwards.
  divisionRolloverSync(season) {
    const rows = this.sql().exec(
      `SELECT d.*, a.player_id, a.name, a.wins AS acct_wins
       FROM division_state d JOIN accounts a ON a.phone = d.phone
       WHERE d.season_id = ?
       ORDER BY d.division ASC,
         CASE WHEN d.division <= 3 THEN COALESCE(d.rating, 1300) ELSE 0 END DESC,
         CASE WHEN d.division >= 4 THEN d.points ELSE 0 END DESC,
         a.wins DESC, a.player_id ASC`,
      season.season_id
    ).toArray();
    const notices = [];
    rows.forEach((r, i) => {
      const rank = i + 1;
      const prize = divisionPrizeForRank(rank);
      this.sql().exec(
        `INSERT OR REPLACE INTO division_history
           (phone, season_id, final_division, final_rank, prize, rating, points, matches_played, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.phone, season.season_id, r.division, rank, prize,
        r.rating == null ? null : r.rating, r.points || 0, r.matches_played || 0, Date.now()
      );
      if (prize > 0) {
        this.creditCoins(r.phone, prize);
        notices.push({
          phone: r.phone, prize, rank, division: r.division, seasonId: season.season_id,
        });
      }
    });
    const nextId = season.season_id + 1;
    this.sql().exec(
      "INSERT OR IGNORE INTO division_seasons (season_id, starts_at, ends_at, status) VALUES (?, ?, ?, 'open')",
      nextId, season.ends_at, season.ends_at + DIVISION_SEASON_MS
    );
    this.sql().exec("UPDATE division_seasons SET status = 'finalized' WHERE season_id = ?", season.season_id);
    this.sql().exec(
      `UPDATE division_state SET season_id = ?, division = 9, points = 0, matches_played = 0,
         rating = NULL, peak_division = 9, updated_at = ?`,
      nextId, Date.now()
    );
    return notices;
  }

  // Lazy rollover: on ANY division read/write, close out every season
  // whose end has passed (idempotent — a finalized season never pays
  // twice because its state rows have already moved on).
  async ensureDivisionSeason() {
    let season = this.divisionSeasonSync();
    const notices = [];
    let guard = 0;
    while (season && Date.now() >= season.ends_at && guard++ < 40) {
      notices.push(...this.divisionRolloverSync(season));
      season = this.divisionSeasonSync();
    }
    for (const n of notices) {
      await this.notifyUser(
        n.phone, '🏆 Division সিজন শেষ!',
        'সিজন ' + n.seasonId + ' শেষ — আপনার র‍্যাংক #' + n.rank + ' (Division ' + n.division + ')। পুরস্কার: +' + n.prize + ' কয়েন! নতুন সিজন শুরু হয়েছে।',
        'notice', null
      );
    }
    return season;
  }

  divisionStateSync(phone, season) {
    const ssn = season || this.divisionSeasonSync();
    let row = this.sql().exec('SELECT * FROM division_state WHERE phone = ?', phone).toArray()[0];
    if (!row) {
      this.sql().exec(
        'INSERT INTO division_state (phone, season_id, division, points, matches_played, rating, peak_division, updated_at) VALUES (?, ?, 9, 0, 0, NULL, 9, ?)',
        phone, ssn.season_id, Date.now()
      );
      row = this.sql().exec('SELECT * FROM division_state WHERE phone = ?', phone).toArray()[0];
    } else if (row.season_id !== ssn.season_id) {
      this.sql().exec(
        `UPDATE division_state SET season_id = ?, division = 9, points = 0, matches_played = 0,
           rating = NULL, peak_division = 9, updated_at = ? WHERE phone = ?`,
        ssn.season_id, Date.now(), phone
      );
      row = this.sql().exec('SELECT * FROM division_state WHERE phone = ?', phone).toArray()[0];
    }
    return row;
  }

  divisionRankingsSync(season) {
    const ssn = season || this.divisionSeasonSync();
    const rows = this.sql().exec(
      `SELECT d.*, a.player_id, a.name, a.photo, a.name_color, a.title_key, a.avatar_frame, a.wins AS acct_wins
       FROM division_state d JOIN accounts a ON a.phone = d.phone
       WHERE d.season_id = ? AND d.division <= 3
       ORDER BY COALESCE(d.rating, 1300) DESC, d.division ASC, a.wins DESC, a.player_id ASC`,
      ssn.season_id
    ).toArray();
    return rows.map((r, i) => ({
      rank: i + 1,
      playerId: r.player_id, name: r.name, photo: r.photo || null,
      nameColor: r.name_color || null, title: r.title_key || 'novice',
      avatarFrame: r.avatar_frame || 'none',
      division: r.division, rating: r.rating == null ? DIVISION_RATING_START : r.rating,
      wins: r.acct_wins || 0, phone: r.phone,
    }));
  }

  divisionView(row, season, rank) {
    const ssn = season || this.divisionSeasonSync();
    const phase = row.division <= 3 ? 'rating' : 'points';
    const t = DIVISION_TARGETS[row.division] || null;
    return {
      seasonId: ssn.season_id,
      seasonStartsAt: ssn.starts_at, seasonEndsAt: ssn.ends_at,
      seasonMsLeft: Math.max(0, ssn.ends_at - Date.now()),
      division: row.division,
      peakDivision: row.peak_division || row.division,
      phase,
      points: row.points || 0,
      matchesPlayed: row.matches_played || 0,
      target: t ? t.target : null,
      matchCap: t ? t.matches : null,
      matchesLeft: t ? Math.max(0, t.matches - (row.matches_played || 0)) : null,
      rating: phase === 'rating' ? (row.rating == null ? DIVISION_RATING_START : row.rating) : null,
      ratingFloor: DIVISION_RATING_FLOOR,
      rank: rank || null,
    };
  }

  async divisionMe(acct) {
    const season = await this.ensureDivisionSeason();
    const row = this.divisionStateSync(acct.phone, season);
    let rank = null;
    if (row.division <= 3) {
      const mine = this.divisionRankingsSync(season).find((r) => r.phone === acct.phone);
      rank = mine ? mine.rank : null;
    }
    const last = this.sql().exec(
      'SELECT * FROM division_history WHERE phone = ? ORDER BY season_id DESC LIMIT 1', acct.phone
    ).toArray()[0];
    return {
      me: this.divisionView(row, season, rank),
      lastSeason: last ? {
        seasonId: last.season_id, division: last.final_division, rank: last.final_rank,
        prize: last.prize, rating: last.rating, points: last.points,
        matchesPlayed: last.matches_played,
      } : null,
      targets: DIVISION_TARGETS,
    };
  }

  // Apply one finished 1v1 division match. outcome: 'win' (winnerPhone
  // set), 'draw' (scored draw), or 'void' (never started / broken — no
  // Level system (v5.19): award XP for one finished match, idempotent
  // per (phone, matchKey) — the GameRoom fires exactly once per seat
  // per match, but a retry must never double-award. The first match of
  // a Dhaka day adds +25. Crossing a milestone level grants its coin
  // gift once (levels never decrease, so the crossing is unique).
  awardXp(phone, matchKey, baseXp) {
    const sql = this.sql();
    const key = String(matchKey || '').slice(0, 80);
    if (!key) return { xp: 0, awarded: false };
    const xp = Math.max(0, Math.floor(baseXp) || 0);
    const seen = sql.exec('SELECT match_key FROM xp_awards WHERE phone = ? AND match_key = ?', phone, key).toArray()[0];
    if (seen) return { xp: 0, awarded: false, duplicate: true };
    sql.exec('INSERT INTO xp_awards (phone, match_key, xp, created_at) VALUES (?, ?, ?, ?)', phone, key, xp, Date.now());
    if (xp <= 0) return { xp: 0, awarded: true };
    const row = this.accountByPhone(phone);
    if (!row) return { xp: 0, awarded: true };
    const today = dhakaToday();
    const daily = (row.xp_last_day || '') !== today ? 25 : 0;
    const total = xp + daily;
    const oldTotal = row.xp_total || 0;
    const newTotal = oldTotal + total;
    const oldLevel = levelForXp(oldTotal);
    const newLevel = levelForXp(newTotal);
    let giftCoins = 0;
    for (const [m, g] of Object.entries(LEVEL_MILESTONE_GIFTS)) {
      const mNum = Number(m);
      if (oldLevel < mNum && newLevel >= mNum) giftCoins += g;
    }
    sql.exec('UPDATE accounts SET xp_total = ?, xp_level = ?, xp_last_day = ?, last_xp_gain = ?, last_xp_at = ? WHERE phone = ?',
      newTotal, newLevel, today, total, Date.now(), phone);
    if (giftCoins > 0) this.creditCoins(phone, giftCoins);
    return { xp: total, awarded: true, level: newLevel, leveledUp: newLevel > oldLevel, giftCoins, daily };
  }

  // points either side). Deduped by matchKey. Each player's own phase
  // math runs off their OWN division, so a widened cross-division pair
  // still scores correctly on both sides.
  applyDivisionResult(playerPhones, winnerPhone, outcome, matchKey) {
    const phones = [...new Set((playerPhones || []).map(String))].filter(Boolean);
    if (phones.length !== 2) return null;
    if (outcome === 'win' && !phones.includes(winnerPhone)) return null;
    if (!['win', 'draw', 'void'].includes(outcome)) return null;
    if (matchKey) {
      const seen = this.sql().exec('SELECT match_key FROM division_results WHERE match_key = ?', matchKey).toArray()[0];
      if (seen) return null;
      this.sql().exec('INSERT INTO division_results (match_key, created_at) VALUES (?, ?)', matchKey, Date.now());
    }
    if (outcome === 'void') return { void: true, updates: {} };
    const season = this.divisionSeasonSync();
    const rows = phones.map((p) => this.divisionStateSync(p, season));
    const pre = Object.fromEntries(rows.map((r) => [r.phone, { ...r }]));
    const updates = {};
    for (const row of rows) {
      const opp = rows.find((r) => r.phone !== row.phone);
      const won = outcome === 'win' && winnerPhone === row.phone;
      const drew = outcome === 'draw';
      let division = row.division;
      let points = row.points || 0;
      let matches = row.matches_played || 0;
      let rating = row.rating == null ? null : row.rating;
      let peak = row.peak_division || division;
      if (division >= 4) {
        matches += 1;
        points += won ? 3 : drew ? 1 : 0;
        const t = DIVISION_TARGETS[division];
        if (t && points >= t.target) {
          division -= 1;
          points = 0; matches = 0;
          if (division === 3) rating = DIVISION_RATING_START;
          if (division < peak) peak = division;
        } else if (t && matches >= t.matches) {
          points = 0; matches = 0;
        }
      } else {
        const myRating = rating == null ? DIVISION_RATING_START : rating;
        const oppRating = pre[opp.phone].division <= 3
          ? (pre[opp.phone].rating == null ? DIVISION_RATING_START : pre[opp.phone].rating)
          : DIVISION_RATING_START;
        let delta;
        if (drew) delta = 7;
        else {
          const expected = 1 / (1 + Math.pow(10, (oppRating - myRating) / 400));
          delta = Math.round(ELO_K * ((won ? 1 : 0) - expected));
        }
        rating = Math.max(DIVISION_RATING_FLOOR, myRating + delta);
        const byRating = divisionByRating(rating);
        if (byRating < peak) peak = byRating;
        division = peak; // no relegation inside a season
        points = 0; matches = 0;
      }
      this.sql().exec(
        `UPDATE division_state SET division = ?, points = ?, matches_played = ?, rating = ?,
           peak_division = ?, updated_at = ? WHERE phone = ?`,
        division, points, matches, rating, peak, Date.now(), row.phone
      );
      updates[row.phone] = { division, points, matchesPlayed: matches, rating, peakDivision: peak, won, drew };
    }
    return { updates };
  }

  rankedSeasonKey() {
    return dhakaToday().slice(0, 7); // 'YYYY-MM' (Dhaka)
  }

  // ELO for one finished live/ranked match: every player's rating moves
  // by K * (actual - expected) against the MEAN opponent rating (exact
  // pairwise for 1v1). Idempotent per matchKey via elo_results.
  // Ranked matches also feed the season ladder (winner +25 SP).
  applyEloMatch(playerPhones, winnerPhone, kind, matchKey) {
    const phones = [...new Set((playerPhones || []).map(String))].filter(Boolean);
    if (phones.length < 2 || !phones.includes(winnerPhone)) return null;
    if (matchKey) {
      const seen = this.sql().exec('SELECT match_key FROM elo_results WHERE match_key = ?', matchKey).toArray()[0];
      if (seen) return null;
      this.sql().exec('INSERT INTO elo_results (match_key, created_at) VALUES (?, ?)', matchKey, Date.now());
    }
    const rows = phones.map((p) => this.accountByPhone(p)).filter(Boolean);
    if (rows.length < 2) return null;
    const season = this.rankedSeasonKey();
    const TIER_FLOOR_ELO = { bronze: ELO_FLOOR, silver: 1100, gold: 1300, platinum: 1500, diamond: 1700 };
    const updates = {};
    for (const r of rows) {
      const elo = r.elo || ELO_START;
      const others = rows.filter((x) => x.phone !== r.phone);
      const meanOpp = others.reduce((s, x) => s + (x.elo || ELO_START), 0) / others.length;
      const expected = 1 / (1 + Math.pow(10, (meanOpp - elo) / 400));
      const actual = r.phone === winnerPhone ? 1 : 0;
      let delta = Math.round(ELO_K * (actual - expected));
      // Feature-picks (ranked only): streak bonus — a hot hand (3+
      // straight wins) earns up to +10 extra rating on a ranked win.
      let streakBonus = 0;
      if (kind === 'ranked' && actual === 1) {
        const streak = this.counterGet(r.phone, 'win_streak');
        if (streak >= 3) { streakBonus = Math.min(10, 2 * (streak - 2)); delta += streakBonus; }
      }
      let next = Math.max(ELO_FLOOR, elo + delta);
      // Feature-picks (ranked only): rank protection — the first loss
      // after a promotion cannot drop below the promoted tier's floor;
      // the shield is then spent.
      let protectedFlag = 0;
      if (kind === 'ranked' && actual === 0 && delta < 0) {
        const floor = this.counterGet(r.phone, 'rprot:' + season);
        if (floor > 0 && next < floor) {
          next = floor;
          protectedFlag = 1;
          this.counterSet(r.phone, 'rprot:' + season, 0);
        }
      }
      this.sql().exec(
        'UPDATE accounts SET elo = ?, peak_elo = MAX(COALESCE(peak_elo, 1000), ?) WHERE phone = ?',
        next, next, r.phone
      );
      if (kind === 'ranked' && actual === 1
          && TIER_ORDER.indexOf(this.eloTierOf(next).key) > TIER_ORDER.indexOf(this.eloTierOf(elo).key)) {
        this.counterSet(r.phone, 'rprot:' + season, TIER_FLOOR_ELO[this.eloTierOf(next).key]);
      }
      // Feature-picks: rating history with the explanation inputs.
      this.sql().exec(
        `INSERT INTO elo_history (phone, delta, won, kind, opp_mean, expected_pct, streak_bonus, protected, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.phone, next - elo, actual, kind, Math.round(meanOpp),
        Math.round(expected * 100), streakBonus, protectedFlag, Date.now()
      );
      updates[r.phone] = { elo: next, delta: next - elo };
    }
    if (kind === 'ranked') {
      for (const r of rows) {
        const won = r.phone === winnerPhone;
        this.sql().exec(
          `INSERT INTO ranked_seasons (phone, season, points, wins, games) VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(phone, season) DO UPDATE SET points = points + excluded.points,
             wins = wins + excluded.wins, games = games + 1`,
          r.phone, season, won ? RANKED_WIN_POINTS : 0, won ? 1 : 0
        );
      }
      // Feature-picks: ranked head-to-head (1v1 ranked matches only).
      if (rows.length === 2) {
        const [a, b] = rows[0].phone < rows[1].phone ? [rows[0].phone, rows[1].phone] : [rows[1].phone, rows[0].phone];
        const winnerIsA = winnerPhone === a;
        this.sql().exec(
          `INSERT INTO ranked_h2h (phone_a, phone_b, a_wins, b_wins) VALUES (?, ?, ?, ?)
           ON CONFLICT(phone_a, phone_b) DO UPDATE SET
             a_wins = a_wins + excluded.a_wins, b_wins = b_wins + excluded.b_wins`,
          a, b, winnerIsA ? 1 : 0, winnerIsA ? 0 : 1
        );
      }
    }
    return updates;
  }

  mintRoomCode() {
    const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    for (let tries = 0; tries < 12; tries++) {
      let code = '';
      for (let i = 0; i < 6; i++) code += ABC[Math.floor(Math.random() * ABC.length)];
      const clash = this.sql().exec('SELECT code FROM rooms WHERE code = ?', code).toArray()[0];
      if (!clash) return code;
    }
    return 'T' + Math.random().toString(36).slice(2, 7).toUpperCase();
  }

  tournamentEntries(tid) {
    return this.sql().exec(
      `SELECT e.seed, a.player_id, a.name, a.phone FROM tournament_entries e
       JOIN accounts a ON a.phone = e.phone WHERE e.tid = ? ORDER BY e.seed`,
      tid
    ).toArray();
  }

  tournamentMatches(tid) {
    return this.sql().exec('SELECT * FROM tournament_matches WHERE tid = ? ORDER BY round, slot', tid).toArray();
  }

  tournamentPublic(t, viewerPhone) {
    const entries = this.tournamentEntries(t.id);
    const nameOf = (p) => {
      if (!p) return null;
      const a = this.accountByPhone(p);
      return a ? { playerId: a.player_id, name: a.name } : null;
    };
    return {
      id: t.id, name: t.name, startsAt: t.starts_at, maxPlayers: t.max_players,
      stake: t.stake, status: t.status, pot: t.pot,
      clanId: t.clan_id || 0, // Feature-picks: clan-only tournaments
      entries: entries.map((e) => ({ playerId: e.player_id, name: e.name, seed: e.seed })),
      entryCount: entries.length,
      mine: entries.some((e) => e.phone === viewerPhone),
      champion: t.champion_phone ? nameOf(t.champion_phone) : null,
      matches: this.tournamentMatches(t.id).map((m) => ({
        id: m.id, round: m.round, slot: m.slot,
        p1: nameOf(m.p1_phone), p2: nameOf(m.p2_phone),
        winner: nameOf(m.winner_phone),
        roomCode: m.state === 'ready' || m.state === 'playing' ? m.room_code : null,
        state: m.state,
        mine: m.p1_phone === viewerPhone || m.p2_phone === viewerPhone,
      })),
    };
  }

  // Notify-hub (G6): a tournament was just scheduled — tell every
  // player it is coming ("শুরু হতে যাচ্ছে"). Clan tournaments only
  // reach their clan (handled at the clan create site).
  async notifyTournamentUpcoming(t, excludePhone) {
    const when = new Date(t.starts_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    const rows = this.sql().exec('SELECT phone FROM accounts WHERE banned = 0').toArray();
    for (const r of rows) {
      if (r.phone === excludePhone) continue;
      await this.notifyUser(r.phone, '🏆 নতুন টুর্নামেন্ট!',
        '"' + t.name + '" শুরু হতে যাচ্ছে — ' + when + ' (ঢাকা)। রেজিস্টার করুন!', 'tournament', String(t.id));
    }
  }

  // Notify-hub (G6): lazy pre-start reminder — checked whenever the
  // tournament list is read; an open tournament starting within
  // 15 minutes reminds its registered entries exactly once.
  async maybeTournamentReminders() {
    const now = Date.now();
    const rows = this.sql().exec(
      "SELECT * FROM tournaments WHERE status = 'open' AND starts_at > ? AND starts_at <= ?",
      now, now + 15 * 60 * 1000
    ).toArray();
    for (const t of rows) {
      const key = 'tremind:' + t.id;
      if (this.getSetting(key) === '1') continue;
      this.setSetting(key, '1');
      for (const e of this.tournamentEntries(t.id)) {
        await this.notifyUser(e.phone, '⏰ টুর্নামেন্ট শীঘ্রই!',
          '"' + t.name + '" ১৫ মিনিটের মধ্যে শুরু হচ্ছে — তৈরি থাকুন!', 'tournament', String(t.id));
      }
    }
  }

  // Lazy bracket formation (the ensureLuckyDraw pattern): once the
  // start time has passed with >= 4 entries, seed the bracket. Fewer
  // than 4 entries keeps registration open until the field fills.
  async ensureTournamentStart(t) {
    if (!t || t.status !== 'open' || Date.now() < t.starts_at) return t;
    const entries = this.tournamentEntries(t.id);
    if (entries.length < 4) return t;
    const size = 2 ** Math.ceil(Math.log2(entries.length));
    const rounds = Math.log2(size);
    const pot = t.stake * entries.length;
    this.sql().exec("UPDATE tournaments SET status = 'running', pot = ? WHERE id = ?", pot, t.id);
    const bySeed = new Map(entries.map((e) => [e.seed, e.phone]));
    const order = seedOrder(size);
    for (let i = 0; i < order.length; i += 2) {
      const slot = i / 2 + 1;
      const p1 = bySeed.get(order[i]) || null;
      const p2 = bySeed.get(order[i + 1]) || null;
      const bye = !p1 || !p2;
      const winner = bye ? (p1 || p2) : null;
      this.sql().exec(
        `INSERT INTO tournament_matches (tid, round, slot, p1_phone, p2_phone, room_code, winner_phone, state)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
        t.id, slot, p1, p2, bye ? null : this.mintRoomCode(), winner, bye ? 'done' : 'ready'
      );
    }
    for (let r = 2; r <= rounds; r++) {
      for (let s = 1; s <= size / 2 ** r; s++) {
        this.sql().exec(
          `INSERT INTO tournament_matches (tid, round, slot, state) VALUES (?, ?, ?, 'pending')`,
          t.id, r, s
        );
      }
    }
    // Push the byes through into round 2.
    for (const m of this.tournamentMatches(t.id).filter((x) => x.round === 1 && x.state === 'done')) {
      await this.placeWinner(t, m, m.winner_phone, false);
    }
    for (const e of entries) {
      await this.notifyUser(e.phone, '🏆 Tournament started!', '"' + t.name + '" শুরু হয়েছে — ব্র্যাকেট দেখে আপনার ম্যাচ খেলুন!', 'tournament', null);
    }
    for (const m of this.tournamentMatches(t.id).filter((x) => x.state === 'ready')) {
      await this.notifyMatchReady(t, m);
    }
    return this.sql().exec('SELECT * FROM tournaments WHERE id = ?', t.id).toArray()[0];
  }

  // Move a match winner into their next match. Returns false when the
  // match was the final (the caller crowns the champion instead).
  async placeWinner(t, match, winnerPhone, notify) {
    const round1 = this.tournamentMatches(t.id).filter((x) => x.round === 1).length;
    const totalRounds = Math.log2(Math.max(2, round1 * 2));
    if (match.round >= totalRounds) return false;
    const nextSlot = Math.ceil(match.slot / 2);
    const col = match.slot % 2 === 1 ? 'p1_phone' : 'p2_phone';
    this.sql().exec(
      `UPDATE tournament_matches SET ${col} = ? WHERE tid = ? AND round = ? AND slot = ?`,
      winnerPhone, t.id, match.round + 1, nextSlot
    );
    const next = this.sql().exec(
      'SELECT * FROM tournament_matches WHERE tid = ? AND round = ? AND slot = ?',
      t.id, match.round + 1, nextSlot
    ).toArray()[0];
    if (next && next.p1_phone && next.p2_phone && next.state === 'pending') {
      this.sql().exec(
        "UPDATE tournament_matches SET state = 'ready', room_code = ? WHERE id = ?",
        this.mintRoomCode(), next.id
      );
      if (notify) {
        const fresh = this.sql().exec('SELECT * FROM tournament_matches WHERE id = ?', next.id).toArray()[0];
        await this.notifyMatchReady(t, fresh);
      }
    }
    return true;
  }

  async notifyMatchReady(t, m) {
    if (!m || !m.room_code) return;
    for (const p of [m.p1_phone, m.p2_phone]) {
      if (!p) continue;
      const opp = this.accountByPhone(p === m.p1_phone ? m.p2_phone : m.p1_phone);
      await this.notifyUser(
        p, '🏆 Tournament match ready',
        '"' + t.name + '" — আপনার পরের ম্যাচ ' + (opp ? opp.name : 'opponent') + '-এর বিপক্ষে! রুম কোড: ' + m.room_code,
        'tournament', m.room_code
      );
    }
  }

  async newSession(phone, request, deviceId) {
    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);
    // Feature-picks: remember the device (id + UA) so the account
    // panel can list sessions and a NEW device raises a login alert.
    const ua = request ? String(request.headers.get('User-Agent') || '').slice(0, 200) : '';
    const deviceHash = (await sha256Hex(String(deviceId || '') + '|' + ua)).slice(0, 24);
    this.sql().exec(
      'INSERT INTO sessions (token_hash, phone, created_at, user_agent, device_hash, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
      tokenHash, phone, Date.now(), ua, deviceHash, Date.now()
    );
    const seen = this.sql().exec(
      'SELECT device_hash FROM devices_seen WHERE phone = ? AND device_hash = ?', phone, deviceHash
    ).toArray()[0];
    if (!seen) {
      const anyBefore = this.sql().exec('SELECT device_hash FROM devices_seen WHERE phone = ? LIMIT 1', phone).toArray()[0];
      this.sql().exec(
        'INSERT INTO devices_seen (phone, device_hash, user_agent, first_seen_at) VALUES (?, ?, ?, ?)',
        phone, deviceHash, ua, Date.now()
      );
      if (anyBefore) {
        await this.notifyUser(phone, '🔐 নতুন ডিভাইসে লগইন',
          'আপনার অ্যাকাউন্টে একটি নতুন ডিভাইস থেকে লগইন হয়েছে। এটি আপনি না হলে পাসওয়ার্ড বদলে ফেলুন।',
          'security', null);
      }
    }
    return token;
  }

  // Bearer token -> account row (or null).
  async accountFor(request) {
    const header = request.headers.get('Authorization') || '';
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) return null;
    const tokenHash = await sha256Hex(m[1].trim());
    const s = this.sql().exec('SELECT phone FROM sessions WHERE token_hash = ?', tokenHash).toArray()[0];
    if (!s) return null;
    return this.accountByPhone(s.phone);
  }

  // ============================================================ Feature-picks (owner form, 2026-11-23)
  // Helpers + route dispatcher for the 115 owner-picked features.
  // Routes are matched exactly and return null when not ours, so the
  // established handlers below keep full control of their own paths.

  effectiveSkin(row) {
    if ((row.skin_mode || 'fixed') === 'random') {
      const owned = CARD_SKINS.filter((d) => this.skinUnlocked(row, d));
      if (owned.length) return owned[Math.floor(Math.random() * owned.length)].key;
    }
    return row.card_skin || 'classic';
  }

  prefsOf(phone) {
    const r = this.sql().exec('SELECT data FROM user_prefs WHERE phone = ?', phone).toArray()[0];
    let data = {};
    if (r) { try { data = JSON.parse(r.data || '{}'); } catch { data = {}; } }
    return { ...PREF_DEFAULTS, ...data };
  }

  setPrefs(phone, patch) {
    const next = { ...this.prefsOf(phone), ...patch };
    this.sql().exec(
      `INSERT INTO user_prefs (phone, data) VALUES (?, ?)
       ON CONFLICT(phone) DO UPDATE SET data = excluded.data`,
      phone, JSON.stringify(next)
    );
    return next;
  }

  // Invite-control + busy-mode gate shared by every social invite
  // route (room invites, 1v1 challenges, calls, revenge, training).
  async socialGate(senderPhone, senderAcct, target) {
    const prefs = this.prefsOf(target.phone);
    if (prefs.invite_control === 'none') {
      return json({ error: 'এই খেলোয়াড় আমন্ত্রণ বন্ধ রেখেছেন' }, 403);
    }
    if (prefs.invite_control === 'friends' && this.friendState(senderPhone, target.phone) !== 'friends') {
      return json({ error: 'এই খেলোয়াড় শুধু বন্ধুদের আমন্ত্রণ নেন' }, 403);
    }
    if (prefs.auto_decline) {
      await this.notifyUser(senderPhone, '💤 ব্যস্ত আছেন',
        target.name + ' এখন ব্যস্ত আছেন' + (prefs.busy_note ? ': ' + prefs.busy_note : '') + ' — আমন্ত্রণটি পৌঁছায়নি।',
        'notice', null);
      return json({ ok: true, autoDeclined: true });
    }
    return null;
  }

  // ---------------------------------------------------------- match invites (notify-hub K)
  // The owner's BUSY RULE: a player seated in a live, started match
  // cannot be invited. The live source is the room registry the
  // GameRooms feed via /internal/room-event (phase 'playing' or
  // 'roundEnd' plus the participant list). Registry rows idle for
  // 2h+ are zombies (a room that died without its 'closed' report)
  // and are ignored, so nobody stays blocked forever.
  playerInMatch(playerId) {
    const id = Math.floor(Number(playerId)) || 0;
    if (!id) return false;
    const rows = this.sql().exec(
      "SELECT players FROM rooms WHERE phase IN ('playing', 'roundEnd') AND updated_at > ?",
      Date.now() - 2 * 3600 * 1000
    ).toArray();
    for (const r of rows) {
      try {
        const ps = JSON.parse(r.players || '[]');
        if (Array.isArray(ps) && ps.some((p) => p && p.playerId === id)) return true;
      } catch { /* an unparseable registry row is not evidence of a match */ }
    }
    return false;
  }

  // 30s in production (the pick's countdown); tests may shorten it
  // through the UNO_INVITE_TTL_MS var so the suite stays fast.
  matchInviteTtlMs() {
    const v = Number(this.env && this.env.UNO_INVITE_TTL_MS);
    return Number.isFinite(v) && v >= 3000 ? v : 30000;
  }

  // Lazy expiry sweep: a pending invite past its deadline flips to
  // 'expired' exactly once, and the inviter is told (their waiting
  // UI learns it from the outgoing poll as well).
  async expireMatchInvites() {
    const stale = this.sql().exec(
      "SELECT * FROM match_invites WHERE status = 'pending' AND expires_at <= ?", Date.now()
    ).toArray();
    for (const inv of stale) {
      this.sql().exec(
        "UPDATE match_invites SET status = 'expired', resolved_at = ? WHERE id = ? AND status = 'pending'",
        Date.now(), inv.id
      );
      const target = this.accountByPhone(inv.to_phone);
      await this.notifyUser(inv.from_phone, '⏰ ইনভাইটের সময় শেষ',
        (target ? target.name : 'খেলোয়াড়') + ' সময়সীমার মধ্যে উত্তর দেননি — ইনভাইটটি মেয়াদোত্তীর্ণ হয়ে গেছে।', 'notice', null);
    }
  }

  ensureWeeklyMissions(phone) {
    const week = dhakaWeekMonday(0);
    for (const def of WEEKLY_MISSION_DEFS) {
      this.sql().exec('INSERT OR IGNORE INTO weekly_missions (phone, week, mission_key) VALUES (?, ?, ?)', phone, week, def.key);
    }
    return this.sql().exec('SELECT * FROM weekly_missions WHERE phone = ? AND week = ?', phone, week).toArray();
  }

  bumpWeeklyMissions(phone, event, n) {
    if (!n) return;
    for (const r of this.ensureWeeklyMissions(phone)) {
      const def = WEEKLY_MISSION_DEFS.find((d) => d.key === r.mission_key);
      if (!def || def.event !== event || r.claimed === 1) continue;
      const next = Math.min(def.target, r.progress + n);
      if (next !== r.progress) {
        this.sql().exec(
          'UPDATE weekly_missions SET progress = ? WHERE phone = ? AND week = ? AND mission_key = ?',
          next, phone, r.week, r.mission_key
        );
      }
    }
  }

  weeklyMissionsOf(phone) {
    const rows = this.ensureWeeklyMissions(phone);
    const byKey = Object.fromEntries(rows.map((r) => [r.mission_key, r]));
    return WEEKLY_MISSION_DEFS.map((def) => {
      const r = byKey[def.key] || { progress: 0, claimed: 0 };
      return {
        key: def.key, icon: def.icon, label: def.label, target: def.target, reward: def.reward,
        progress: Math.min(r.progress, def.target), done: r.progress >= def.target, claimed: r.claimed === 1,
      };
    });
  }

  myClanRow(phone) {
    const m = this.sql().exec('SELECT clan_id FROM clan_members WHERE phone = ?', phone).toArray()[0];
    if (!m) return null;
    const clan = this.sql().exec('SELECT * FROM clans WHERE id = ?', m.clan_id).toArray()[0];
    if (!clan) return null;
    const mem = this.sql().exec('SELECT role FROM clan_members WHERE clan_id = ? AND phone = ?', clan.id, phone).toArray()[0];
    return { clan, role: clan.leader_phone === phone ? 'leader' : (mem && mem.role) || 'member' };
  }

  clanEvent(clanId, kind, text) {
    this.sql().exec(
      'INSERT INTO clan_events (clan_id, kind, text, created_at) VALUES (?, ?, ?, ?)',
      clanId, kind, String(text).slice(0, 200), Date.now()
    );
  }

  // Clan war settlement: the first read after a week rolls over
  // crowns last week's highest-XP clan; every current member gets a
  // gift box to open from the clan page. Idempotent via a setting.
  async ensureClanWar() {
    const lastWeek = dhakaWeekMonday(-1);
    if (this.getSetting('clan_war_settled') === lastWeek) return;
    const top = this.sql().exec(
      'SELECT clan_id, xp FROM clan_week WHERE week = ? AND xp > 0 ORDER BY xp DESC LIMIT 1', lastWeek
    ).toArray()[0];
    const clan = top ? this.sql().exec('SELECT * FROM clans WHERE id = ?', top.clan_id).toArray()[0] : null;
    if (top && clan) {
      this.setSetting('clan_war_last', JSON.stringify({
        week: lastWeek, winner: { clanId: clan.id, name: clan.name, tag: clan.tag, xp: top.xp },
      }));
      const members = this.sql().exec('SELECT phone FROM clan_members WHERE clan_id = ?', clan.id).toArray();
      for (const m of members) {
        this.counterSet(m.phone, 'clan_box_pending', 1);
        await this.notifyUser(m.phone, '⚔️ ক্ল্যান যুদ্ধে জয়!',
          'আপনার ক্ল্যান "' + clan.name + '" গত সপ্তাহের যুদ্ধে জিতেছে! উপহার বক্সটি ক্ল্যান পেজ থেকে খুলুন।',
          'clan', null);
      }
    } else {
      this.setSetting('clan_war_last', JSON.stringify({ week: lastWeek, winner: null }));
    }
    this.setSetting('clan_war_settled', lastWeek);
  }

  // Replay frame analysis: the turning point (where the eventual
  // winner first took a permanent hand-size lead / reached <=2 cards)
  // and whether the win was a comeback (winner once trailed by 5+
  // cards, or held 8+ while someone else held <=2).
  replayAnalysis(data) {
    const frames = (data && Array.isArray(data.frames)) ? data.frames : [];
    const winnerSeat = data ? data.winnerSeatId : null;
    if (!frames.length || winnerSeat == null) return { turningPoint: -1, comeback: false };
    const counts = (f) => Object.entries(f.hands || {}).map(([sid, cards]) => ({ sid, n: (cards || []).length }));
    let comeback = false;
    let turning = -1;
    frames.forEach((f, i) => {
      const cs = counts(f);
      const mine = cs.find((c) => c.sid === String(winnerSeat)) || cs.find((c) => c.sid === winnerSeat);
      if (!mine) return;
      const others = cs.filter((c) => c !== mine);
      if (!others.length) return;
      const minOther = Math.min(...others.map((c) => c.n));
      if (mine.n - minOther >= 5) comeback = true;
      if (mine.n >= 8 && minOther <= 2) comeback = true;
      const leadsFromHere = mine.n <= 2 || mine.n < minOther;
      if (leadsFromHere && turning === -1) {
        // "Permanent": the winner never falls behind again after i.
        let permanent = true;
        for (let j = i + 1; j < frames.length; j++) {
          const cs2 = counts(frames[j]);
          const m2 = cs2.find((c) => c.sid === String(winnerSeat)) || cs2.find((c) => c.sid === winnerSeat);
          if (!m2) continue;
          const o2 = cs2.filter((c) => c !== m2);
          if (o2.length && m2.n > Math.min(...o2.map((c) => c.n))) { permanent = false; break; }
        }
        if (permanent) turning = i;
      }
    });
    return { turningPoint: turning, comeback };
  }

  // ---------------------------------------------------------- Feature-picks dispatcher (authed)
  async featurePicksRoute(request, acct, path, method, url) {
    const phone = acct.phone;
    const sql = this.sql();

    // -------------------------------- weekly missions
    if (path === '/api/missions/weekly' && method === 'GET') {
      const missions = this.weeklyMissionsOf(phone);
      const allDone = missions.every((m) => m.done);
      return json({
        week: dhakaWeekMonday(0), missions, allDone,
        bonus: WEEKLY_ALL_BONUS,
        bonusClaimed: this.counterGet(phone, 'wm_bonus:' + dhakaWeekMonday(0)) === 1,
      });
    }
    if (path === '/api/missions/weekly/claim' && method === 'POST') {
      const body = await this.readBody(request);
      const key = String((body && body.key) || '');
      if (key === '__all__') {
        const missions = this.weeklyMissionsOf(phone);
        if (!missions.every((m) => m.done)) return json({ error: 'সবগুলো মিশন শেষ করুন আগে' }, 400);
        const ck = 'wm_bonus:' + dhakaWeekMonday(0);
        if (this.counterGet(phone, ck) === 1) return json({ error: 'Already claimed' }, 400);
        this.counterSet(phone, ck, 1);
        const coins = this.creditCoins(phone, WEEKLY_ALL_BONUS);
        return json({ ok: true, reward: WEEKLY_ALL_BONUS, coins });
      }
      const def = WEEKLY_MISSION_DEFS.find((d) => d.key === key);
      if (!def) return json({ error: 'Unknown mission' }, 400);
      const row = this.ensureWeeklyMissions(phone).find((r) => r.mission_key === key);
      if (!row || row.progress < def.target) return json({ error: 'Not finished yet' }, 400);
      if (row.claimed === 1) return json({ error: 'Already claimed' }, 400);
      sql.exec('UPDATE weekly_missions SET claimed = 1 WHERE phone = ? AND week = ? AND mission_key = ?',
        phone, dhakaWeekMonday(0), key);
      const coins = this.creditCoins(phone, def.reward);
      return json({ ok: true, reward: def.reward, coins });
    }

    // -------------------------------- social: stars, find, follows, contacts
    if (path === '/api/friends/star' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (this.friendState(phone, target.phone) !== 'friends') return json({ error: 'শুধু বন্ধুকেই স্টার করা যায়' }, 400);
      sql.exec(
        `INSERT INTO friend_meta (phone, friend_phone, starred) VALUES (?, ?, ?)
         ON CONFLICT(phone, friend_phone) DO UPDATE SET starred = excluded.starred`,
        phone, target.phone, body.starred === false ? 0 : 1
      );
      return json({ ok: true, starred: body.starred !== false });
    }
    if (path === '/api/friends/find' && method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim();
      if (!q) return json({ players: [] });
      let rows = [];
      if (/^01\d{9}$/.test(q)) {
        rows = sql.exec('SELECT * FROM accounts WHERE phone = ? AND banned = 0', q).toArray();
      } else if (/^\d+$/.test(q)) {
        rows = sql.exec('SELECT * FROM accounts WHERE player_id = ? AND banned = 0', Math.floor(Number(q))).toArray();
      } else {
        rows = sql.exec(
          'SELECT * FROM accounts WHERE name LIKE ? AND banned = 0 ORDER BY wins DESC LIMIT 10',
          '%' + q.slice(0, 20) + '%'
        ).toArray();
      }
      return json({
        players: rows.filter((r) => r.phone !== phone).slice(0, 10).map((r) => ({
          playerId: r.player_id, name: r.name, photo: r.photo || null,
          online: this.isOnline(r.phone),
          state: this.friendState(phone, r.phone) || 'none',
        })),
      });
    }
    if (path === '/api/friends/contacts' && method === 'POST') {
      const body = await this.readBody(request);
      const raw = Array.isArray(body && body.phones) ? body.phones : [];
      const norm = new Set();
      for (const p of raw.slice(0, 300)) {
        let d = String(p || '').replace(/\D/g, '');
        if (d.startsWith('880')) d = '0' + d.slice(3);
        else if (d.startsWith('88')) d = '0' + d.slice(2);
        if (/^01\d{9}$/.test(d)) norm.add(d);
      }
      if (!norm.size) return json({ players: [] });
      const list = [...norm];
      const rows = sql.exec(
        'SELECT * FROM accounts WHERE banned = 0 AND phone IN (' + list.map(() => '?').join(',') + ')',
        ...list
      ).toArray();
      return json({
        players: rows.filter((r) => r.phone !== phone).slice(0, 20).map((r) => ({
          playerId: r.player_id, name: r.name, photo: r.photo || null,
          online: this.isOnline(r.phone),
          state: this.friendState(phone, r.phone) || 'none',
        })),
      });
    }
    if (path === '/api/follow' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'নিজেকে ফলো করা যায় না' }, 400);
      sql.exec('INSERT OR IGNORE INTO follows (follower_phone, followee_phone, created_at) VALUES (?, ?, ?)',
        phone, target.phone, Date.now());
      return json({ ok: true, following: true });
    }
    if (path === '/api/unfollow' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      sql.exec('DELETE FROM follows WHERE follower_phone = ? AND followee_phone = ?', phone, target.phone);
      return json({ ok: true, following: false });
    }
    if (path === '/api/following' && method === 'GET') {
      const rows = sql.exec(
        `SELECT a.player_id, a.name, a.photo, a.phone AS ph FROM follows f JOIN accounts a ON a.phone = f.followee_phone
         WHERE f.follower_phone = ? ORDER BY a.name`, phone
      ).toArray();
      const followers = sql.exec('SELECT COUNT(*) AS c FROM follows WHERE followee_phone = ?', phone).toArray()[0];
      return json({
        following: rows.map((r) => ({
          playerId: r.player_id, name: r.name, photo: r.photo || null,
          online: this.isOnline(r.ph),
        })),
        followers: followers ? followers.c : 0,
      });
    }

    // -------------------------------- ranked extras
    if (path === '/api/ranked/history' && method === 'GET') {
      const rows = sql.exec(
        'SELECT * FROM elo_history WHERE phone = ? ORDER BY id DESC LIMIT 20', phone
      ).toArray();
      return json({
        peakElo: Math.max(acct.peak_elo || 1000, acct.elo || 1000),
        history: rows.map((r) => {
          const parts = [];
          if (r.won) parts.push('জয়ের জন্য ' + (r.delta >= 0 ? '+' : '') + r.delta);
          else parts.push('হারের জন্য ' + r.delta);
          parts.push('প্রতিপক্ষের গড় রেটিং ' + r.opp_mean + ' — জয়ের সম্ভাবনা ছিল ' + r.expected_pct + '%');
          if (r.streak_bonus) parts.push('স্ট্রিক বোনাস +' + r.streak_bonus);
          if (r.protected) parts.push('🛡️ র‍্যাংক সুরক্ষা কাজ করেছে — টায়ার ধরে রাখা হয়েছে');
          return {
            delta: r.delta, won: r.won === 1, kind: r.kind, oppMean: r.opp_mean,
            expectedPct: r.expected_pct, streakBonus: r.streak_bonus || 0,
            protected: r.protected === 1, createdAt: r.created_at, why: parts.join(' · '),
          };
        }),
      });
    }
    if (path === '/api/ranked/h2h' && method === 'GET') {
      const rows = sql.exec(
        `SELECT h.*, a.name AS an, a.player_id AS aid, b.name AS bn, b.player_id AS bid
         FROM ranked_h2h h
         JOIN accounts a ON a.phone = h.phone_a JOIN accounts b ON b.phone = h.phone_b
         WHERE h.phone_a = ? OR h.phone_b = ?`, phone, phone
      ).toArray();
      return json({
        records: rows.map((r) => {
          const iAmA = r.phone_a === phone;
          return {
            playerId: iAmA ? r.bid : r.aid, name: iAmA ? r.bn : r.an,
            w: iAmA ? r.a_wins : r.b_wins, l: iAmA ? r.b_wins : r.a_wins,
          };
        }).filter((r) => r.w + r.l > 0),
      });
    }
    if (path === '/api/ranked/friends' && method === 'GET') {
      const season = this.rankedSeasonKey();
      const rows = sql.exec(
        `SELECT a.player_id, a.name, a.photo, a.elo, COALESCE(s.points, 0) AS points
         FROM friend_links f JOIN accounts a ON a.phone = f.other_phone
         LEFT JOIN ranked_seasons s ON s.phone = a.phone AND s.season = ?
         WHERE f.phone = ? AND f.state = 'friends'`, season, phone
      ).toArray();
      const mine = { playerId: acct.player_id, name: acct.name, photo: acct.photo || null, elo: acct.elo || 1000, me: true };
      const seasonMine = sql.exec(
        'SELECT points FROM ranked_seasons WHERE phone = ? AND season = ?', phone, season
      ).toArray()[0];
      mine.points = seasonMine ? seasonMine.points : 0;
      const all = [mine, ...rows.map((r) => ({
        playerId: r.player_id, name: r.name, photo: r.photo || null, elo: r.elo || 1000, points: r.points || 0,
      }))].sort((x, y) => (y.elo - x.elo) || (y.points - x.points));
      return json({ season, league: all.map((r, i) => ({ ...r, rank: i + 1, tier: this.eloTierOf(r.elo).key })) });
    }
    if (path === '/api/ranked/tier-claim' && method === 'POST') {
      const season = this.rankedSeasonKey();
      const myTierIdx = TIER_ORDER.indexOf(this.eloTierOf(acct.elo || 1000).key);
      let total = 0;
      const claimedTiers = [];
      for (const [tierKey, reward] of Object.entries(TIER_REWARDS)) {
        if (TIER_ORDER.indexOf(tierKey) > myTierIdx) continue;
        const ck = 'tier:' + season + ':' + tierKey;
        const already = sql.exec('SELECT claim_key FROM reward_claims WHERE phone = ? AND claim_key = ?', phone, ck).toArray()[0];
        if (already) continue;
        sql.exec('INSERT INTO reward_claims (phone, claim_key, created_at) VALUES (?, ?, ?)', phone, ck, Date.now());
        total += reward;
        claimedTiers.push(tierKey);
      }
      if (!total) return json({ error: 'এখনো কোনো টায়ার পুরস্কার বাকি নেই' }, 400);
      const coins = this.creditCoins(phone, total);
      return json({ ok: true, reward: total, tiers: claimedTiers, coins });
    }
    if (path === '/api/ranked/spectate' && method === 'GET') {
      const rows = sql.exec(
        `SELECT code, players, updated_at FROM rooms
         WHERE mode = 'ranked' AND phase IN ('playing', 'roundEnd') AND updated_at > ?
         ORDER BY updated_at DESC LIMIT 20`, Date.now() - 15 * 60 * 1000
      ).toArray();
      const out = [];
      for (const r of rows) {
        let players = [];
        try { players = JSON.parse(r.players || '[]'); } catch { players = []; }
        const enriched = players.map((p) => {
          const a = p.playerId ? this.accountByPlayerId(p.playerId) : null;
          return { name: p.name, playerId: p.playerId, elo: a ? (a.elo || 1000) : 0, tier: a ? this.eloTierOf(a.elo || 1000).key : 'bronze' };
        });
        // Only top-tier matches are listed (a Platinum+ participant).
        if (!enriched.some((p) => p.elo >= 1500)) continue;
        out.push({ code: r.code, players: enriched, updatedAt: r.updated_at });
      }
      return json({ matches: out });
    }

    // -------------------------------- full history (filters, form, per-opponent)
    if (path === '/api/history/full' && method === 'GET') {
      const mode = String(url.searchParams.get('mode') || '').slice(0, 16);
      const result = String(url.searchParams.get('result') || '');
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 30);
      let rows = sql.exec(
        'SELECT * FROM match_log WHERE phone = ? ORDER BY id DESC LIMIT 200', phone
      ).toArray();
      const form = rows.slice(0, 30).map((r) => ({ won: r.won === 1, mode: r.mode, at: r.created_at }));
      const oppMap = new Map();
      for (const r of rows) {
        let opps = [];
        try { opps = JSON.parse(r.opponents || '[]'); } catch { opps = []; }
        let oppPhones = [];
        try { oppPhones = JSON.parse(r.opp_phones || '[]'); } catch { oppPhones = []; }
        if (opps.length === 1) {
          const cur = oppMap.get(opps[0]) || { name: opps[0], w: 0, l: 0, playerId: null };
          if (r.won) cur.w++; else cur.l++;
          if (!cur.playerId && oppPhones.length === 1) {
            const oa = this.accountByPhone(oppPhones[0]);
            if (oa) cur.playerId = oa.player_id;
          }
          oppMap.set(opps[0], cur);
        }
      }
      if (mode) rows = rows.filter((r) => r.mode === mode);
      if (result === 'win') rows = rows.filter((r) => r.won === 1);
      if (result === 'loss') rows = rows.filter((r) => r.won === 0);
      if (q) rows = rows.filter((r) => (r.opponents || '').toLowerCase().includes(q));
      return json({
        entries: rows.slice(0, 100).map((r) => {
          let opps = [];
          try { opps = JSON.parse(r.opponents || '[]'); } catch { opps = []; }
          let oppPhones = [];
          try { oppPhones = JSON.parse(r.opp_phones || '[]'); } catch { oppPhones = []; }
          const oppAcct = oppPhones.length === 1 ? this.accountByPhone(oppPhones[0]) : null;
          return {
            id: r.id, mode: r.mode, won: r.won === 1, coinsDelta: r.coins_delta,
            opponents: opps, opponentPlayerId: oppAcct ? oppAcct.player_id : null,
            createdAt: r.created_at,
          };
        }),
        form,
        perOpponent: [...oppMap.values()].sort((a, b) => (b.w + b.l) - (a.w + a.l)).slice(0, 20),
      });
    }

    // -------------------------------- server prefs (settings section)
    if (path === '/api/prefs' && method === 'GET') {
      return json({ prefs: this.prefsOf(phone) });
    }
    if (path === '/api/prefs' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const patch = {};
      if (body.invite_control !== undefined) {
        if (!['all', 'friends', 'none'].includes(body.invite_control)) return json({ error: 'Bad invite control' }, 400);
        patch.invite_control = body.invite_control;
      }
      if (body.auto_decline !== undefined) patch.auto_decline = body.auto_decline ? 1 : 0;
      if (body.busy_note !== undefined) patch.busy_note = String(body.busy_note || '').slice(0, 60);
      if (body.profile_privacy !== undefined) {
        if (!['public', 'friends', 'private'].includes(body.profile_privacy)) return json({ error: 'Bad privacy' }, 400);
        patch.profile_privacy = body.profile_privacy;
      }
      if (body.trainer !== undefined) patch.trainer = body.trainer ? 1 : 0;
      return json({ ok: true, prefs: this.setPrefs(phone, patch) });
    }
    if (path === '/api/prefs/reset' && method === 'POST') {
      sql.exec('DELETE FROM user_prefs WHERE phone = ?', phone);
      return json({ ok: true, prefs: this.prefsOf(phone) });
    }

    return null;
  }

  // ---------------------------------------------------------- Feature-picks dispatcher: clans
  async featurePicksClanRoute(request, acct, path, method, url) {
    const phone = acct.phone;
    const sql = this.sql();
    const week = dhakaWeekMonday(0);
    const CLAN_MISSIONS = [
      { key: 'cpoints', icon: '⚔️', label: 'ক্ল্যানের মোট পয়েন্ট ৩০০', target: 300, reward: 50, metric: 'points' },
      { key: 'cactive', icon: '👥', label: '৫ জন সক্রিয় সদস্য', target: 5, reward: 50, metric: 'active' },
      { key: 'cxp', icon: '⭐', label: 'ক্ল্যান XP ৮০০ অর্জন', target: 800, reward: 100, metric: 'xp' },
    ];
    const clanMissionState = (clanId) => {
      const contrib = sql.exec(
        'SELECT COALESCE(SUM(points), 0) AS pts, COUNT(DISTINCT phone) AS act FROM clan_contrib WHERE clan_id = ? AND week = ? AND points > 0',
        clanId, week
      ).toArray()[0];
      const wk = sql.exec('SELECT xp FROM clan_week WHERE clan_id = ? AND week = ?', clanId, week).toArray()[0];
      const vals = { points: contrib ? contrib.pts : 0, active: contrib ? contrib.act : 0, xp: wk ? wk.xp : 0 };
      return CLAN_MISSIONS.map((d) => ({
        key: d.key, icon: d.icon, label: d.label, target: d.target, reward: d.reward,
        progress: Math.min(vals[d.metric], d.target), done: vals[d.metric] >= d.target,
        claimed: !!sql.exec('SELECT claim_key FROM reward_claims WHERE phone = ? AND claim_key = ?',
          phone, 'clanm:' + week + ':' + d.key).toArray()[0],
      }));
    };

    if (path === '/api/clans/detail' && method === 'GET') {
      await this.ensureClanWar();
      const mine = this.myClanRow(phone);
      if (!mine) return json({ clan: null });
      const c = mine.clan;
      const members = sql.exec(
        `SELECT a.player_id, a.name, a.wins, a.phone, a.last_seen_at, m.role, m.joined_at,
                COALESCE(cc.points, 0) AS cpoints, COALESCE(cc.coins, 0) AS ccoins
         FROM clan_members m JOIN accounts a ON a.phone = m.phone
         LEFT JOIN clan_contrib cc ON cc.clan_id = m.clan_id AND cc.phone = m.phone AND cc.week = ?
         WHERE m.clan_id = ? ORDER BY cpoints DESC, a.wins DESC`, week, c.id
      ).toArray();
      const treasury = sql.exec('SELECT balance FROM clan_treasury WHERE clan_id = ?', c.id).toArray()[0];
      const canManage = mine.role === 'leader' || mine.role === 'co-leader';
      const apps = canManage ? sql.exec(
        `SELECT ap.id, ap.created_at, a.player_id, a.name FROM clan_applications ap
         JOIN accounts a ON a.phone = ap.phone WHERE ap.clan_id = ? AND ap.status = 'pending' ORDER BY ap.id`, c.id
      ).toArray() : [];
      const events = sql.exec(
        'SELECT kind, text, created_at FROM clan_events WHERE clan_id = ? ORDER BY id DESC LIMIT 10', c.id
      ).toArray();
      const level = clanLevelOf(c.xp || 0);
      return json({
        clan: {
          id: c.id, name: c.name, tag: c.tag, logo: c.logo || '🏰',
          level, xp: c.xp || 0, xpNext: CLAN_LEVEL_XP[level] || null,
          announcement: c.announcement || '', joinMode: c.join_mode || 'open',
          district: c.district || '', language: c.language || '',
          inviteCode: c.invite_code || '', myRole: mine.role,
          treasury: treasury ? treasury.balance : 0,
          boxPending: this.counterGet(phone, 'clan_box_pending') === 1,
          totalWins: members.reduce((s, r) => s + (r.wins || 0), 0),
          members: members.map((r) => ({
            playerId: r.player_id, name: r.name, wins: r.wins || 0,
            online: this.isOnline(r.phone), lastSeenAt: r.last_seen_at || 0,
            role: r.phone === c.leader_phone ? 'leader' : (r.role || 'member'),
            leader: r.phone === c.leader_phone,
            contribPoints: r.cpoints || 0, contribCoins: r.ccoins || 0,
          })),
          applications: apps.map((r) => ({ id: r.id, playerId: r.player_id, name: r.name, createdAt: r.created_at })),
          events: events.map((r) => ({ kind: r.kind, text: r.text, createdAt: r.created_at })),
        },
      });
    }

    if (path === '/api/clans/search' && method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim().slice(0, 24);
      const district = String(url.searchParams.get('district') || '').slice(0, 30);
      const language = String(url.searchParams.get('language') || '').slice(0, 20);
      const minLevel = Math.floor(Number(url.searchParams.get('level'))) || 0;
      let rows = sql.exec(
        `SELECT c.*, (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id) AS members
         FROM clans c ORDER BY c.xp DESC LIMIT 60`
      ).toArray();
      if (q) rows = rows.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()) || c.tag.toLowerCase() === q.toLowerCase());
      if (district) rows = rows.filter((c) => (c.district || '') === district);
      if (language) rows = rows.filter((c) => (c.language || '') === language);
      if (minLevel) rows = rows.filter((c) => clanLevelOf(c.xp || 0) >= minLevel);
      return json({
        clans: rows.slice(0, 30).map((c) => ({
          id: c.id, name: c.name, tag: c.tag, logo: c.logo || '🏰',
          level: clanLevelOf(c.xp || 0), xp: c.xp || 0, members: c.members,
          district: c.district || '', language: c.language || '', joinMode: c.join_mode || 'open',
        })),
      });
    }

    if (path === '/api/clans/update' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine) return json({ error: 'You are not in a clan' }, 400);
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const role = mine.role;
      const sets = [];
      const vals = [];
      if (body.name !== undefined) {
        if (role !== 'leader') return json({ error: 'শুধু লিডার নাম বদলাতে পারে' }, 403);
        const name = String(body.name || '').trim().slice(0, 24);
        if (name.length < 3) return json({ error: 'Clan name must be at least 3 characters' }, 400);
        if (mine.clan.last_rename_at && Date.now() - mine.clan.last_rename_at < 30 * 24 * 3600 * 1000) {
          return json({ error: 'নাম বদলের কুলডাউন চলছে (৩০ দিন)' }, 400);
        }
        sets.push('name = ?', 'last_rename_at = ?'); vals.push(name, Date.now());
      }
      if (body.announcement !== undefined) {
        if (!['leader', 'co-leader', 'elder'].includes(role)) return json({ error: 'ঘোষণা দেওয়ার অনুমতি নেই' }, 403);
        sets.push('announcement = ?'); vals.push(String(body.announcement || '').slice(0, 200));
      }
      if (body.logo !== undefined) {
        if (!['leader', 'co-leader'].includes(role)) return json({ error: 'লোগো বদলানোর অনুমতি নেই' }, 403);
        sets.push('logo = ?'); vals.push(String(body.logo || '🏰').slice(0, 8));
      }
      if (body.joinMode !== undefined) {
        if (!['leader', 'co-leader'].includes(role)) return json({ error: 'অনুমতি নেই' }, 403);
        if (!['open', 'apply'].includes(body.joinMode)) return json({ error: 'Bad join mode' }, 400);
        sets.push('join_mode = ?'); vals.push(body.joinMode);
      }
      if (body.district !== undefined) { sets.push('district = ?'); vals.push(String(body.district || '').slice(0, 30)); }
      if (body.language !== undefined) { sets.push('language = ?'); vals.push(String(body.language || '').slice(0, 20)); }
      if (!sets.length) return json({ error: 'Nothing to update' }, 400);
      sql.exec('UPDATE clans SET ' + sets.join(', ') + ' WHERE id = ?', ...vals, mine.clan.id);
      // A fresh announcement reaches every member's inbox.
      if (body.announcement) {
        const members = sql.exec('SELECT phone FROM clan_members WHERE clan_id = ?', mine.clan.id).toArray();
        for (const m of members) {
          if (m.phone === phone) continue;
          await this.notifyUser(m.phone, '📢 ক্ল্যান ঘোষণা',
            '"' + mine.clan.name + '": ' + String(body.announcement).slice(0, 120), 'clan', null);
        }
        this.clanEvent(mine.clan.id, 'announcement', String(body.announcement).slice(0, 120));
      }
      return json({ ok: true });
    }

    if (path === '/api/clans/role' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine || mine.role !== 'leader') return json({ error: 'শুধু লিডার ভূমিকা বদলাতে পারে' }, 403);
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      const role = String((body && body.role) || '');
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (!['co-leader', 'elder', 'member'].includes(role)) return json({ error: 'Bad role' }, 400);
      if (target.phone === phone) return json({ error: 'নিজের ভূমিকা বদলানো যায় না' }, 400);
      const mem = sql.exec('SELECT phone FROM clan_members WHERE clan_id = ? AND phone = ?', mine.clan.id, target.phone).toArray()[0];
      if (!mem) return json({ error: 'সে এই ক্ল্যানের সদস্য নয়' }, 400);
      if (role === 'co-leader') {
        const count = sql.exec(
          "SELECT COUNT(*) AS c FROM clan_members WHERE clan_id = ? AND role = 'co-leader'", mine.clan.id
        ).toArray()[0];
        if (count && count.c >= 3) return json({ error: 'সর্বোচ্চ ৩ জন কো-লিডার' }, 400);
      }
      sql.exec('UPDATE clan_members SET role = ? WHERE clan_id = ? AND phone = ?', role, mine.clan.id, target.phone);
      await this.notifyUser(target.phone, '🏰 ক্ল্যান ভূমিকা',
        '"' + mine.clan.name + '" ক্ল্যানে আপনার ভূমিকা এখন: ' + role, 'clan', null);
      return json({ ok: true });
    }

    if (path === '/api/clans/apply' && method === 'POST') {
      const body = await this.readBody(request);
      const clanId = Math.floor(Number(body && body.clanId));
      const clan = sql.exec('SELECT * FROM clans WHERE id = ?', clanId).toArray()[0];
      if (!clan) return json({ error: 'No such clan' }, 404);
      if (this.clanBrief(phone)) return json({ error: 'You are already in a clan — leave it first' }, 400);
      const pending = sql.exec(
        "SELECT id FROM clan_applications WHERE clan_id = ? AND phone = ? AND status = 'pending'", clanId, phone
      ).toArray()[0];
      if (pending) return json({ error: 'আবেদন ইতিমধ্যে পাঠানো হয়েছে' }, 400);
      sql.exec('INSERT INTO clan_applications (clan_id, phone, created_at) VALUES (?, ?, ?)', clanId, phone, Date.now());
      await this.notifyUser(clan.leader_phone, '🏰 নতুন আবেদন',
        acct.name + ' "' + clan.name + '" ক্ল্যানে যোগ দিতে আবেদন করেছে।', 'clan', null);
      return json({ ok: true });
    }

    if (path === '/api/clans/applications/decide' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine || !['leader', 'co-leader'].includes(mine.role)) return json({ error: 'অনুমতি নেই' }, 403);
      const body = await this.readBody(request);
      const app = sql.exec('SELECT * FROM clan_applications WHERE id = ? AND clan_id = ?',
        Math.floor(Number(body && body.id)), mine.clan.id).toArray()[0];
      if (!app || app.status !== 'pending') return json({ error: 'আবেদনটি পাওয়া যায়নি' }, 404);
      const applicant = this.accountByPhone(app.phone);
      if (body.accept) {
        if (applicant && !this.clanBrief(app.phone)) {
          sql.exec('INSERT INTO clan_members (phone, clan_id, joined_at) VALUES (?, ?, ?)', app.phone, mine.clan.id, Date.now());
        }
        sql.exec("UPDATE clan_applications SET status = 'accepted' WHERE id = ?", app.id);
        if (applicant) await this.notifyUser(app.phone, '🏰 আবেদন গৃহীত!',
          '"' + mine.clan.name + '" ক্ল্যানে আপনাকে স্বাগতম!', 'clan', null);
      } else {
        sql.exec("UPDATE clan_applications SET status = 'rejected' WHERE id = ?", app.id);
        if (applicant) await this.notifyUser(app.phone, '🏰 আবেদনের ফল',
          '"' + mine.clan.name + '" ক্ল্যানের আবেদনটি গৃহীত হয়নি। অন্য ক্ল্যান চেষ্টা করুন!', 'clan', null);
      }
      return json({ ok: true });
    }

    if (path === '/api/clans/join-link' && method === 'POST') {
      const body = await this.readBody(request);
      const code = String((body && body.code) || '').trim().toUpperCase();
      const clan = sql.exec('SELECT * FROM clans WHERE invite_code = ?', code).toArray()[0];
      if (!clan) return json({ error: 'আমন্ত্রণ লিংকটি সঠিক নয়' }, 404);
      if (this.clanBrief(phone)) return json({ error: 'You are already in a clan — leave it first' }, 400);
      sql.exec('INSERT INTO clan_members (phone, clan_id, joined_at) VALUES (?, ?, ?)', phone, clan.id, Date.now());
      return json({ ok: true, clan: { id: clan.id, name: clan.name, tag: clan.tag } });
    }

    if (path === '/api/clans/treasury/donate' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine) return json({ error: 'You are not in a clan' }, 400);
      const body = await this.readBody(request);
      const amount = clampInt(body && body.amount, 10, 10000, 0);
      if (!amount) return json({ error: 'কমপক্ষে ১০ কয়েন দিন' }, 400);
      // SECURITY-FIX H4: the acct snapshot is stale by the time the
      // body arrives (a slow body parks at readBody while other
      // requests drain the balance). Re-read fresh and debit with ONE
      // conditional UPDATE; the `coins >= ?` guard makes the debit
      // unable to overdraw (same pattern as /api/wallet/adjust). The
      // treasury/contrib writes below run ONLY if the debit applied.
      const fresh = this.accountByPhone(phone);
      if (!fresh || (fresh.coins || 0) < amount) return json({ error: 'Not enough coins' }, 400);
      sql.exec('UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?', amount, phone, amount);
      const afterDebit = this.accountByPhone(phone);
      if (!afterDebit || afterDebit.coins !== fresh.coins - amount) return json({ error: 'Not enough coins' }, 400);
      sql.exec(
        `INSERT INTO clan_treasury (clan_id, balance) VALUES (?, ?)
         ON CONFLICT(clan_id) DO UPDATE SET balance = balance + excluded.balance`,
        mine.clan.id, amount
      );
      sql.exec(
        `INSERT INTO clan_contrib (clan_id, phone, week, points, coins) VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(clan_id, phone, week) DO UPDATE SET coins = coins + excluded.coins`,
        mine.clan.id, phone, week, amount
      );
      const final = this.accountByPhone(phone);
      return json({ ok: true, coins: final ? final.coins : 0 });
    }

    if (path === '/api/clans/treasury/distribute' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine || !['leader', 'co-leader'].includes(mine.role)) return json({ error: 'অনুমতি নেই' }, 403);
      const row = sql.exec('SELECT balance FROM clan_treasury WHERE clan_id = ?', mine.clan.id).toArray()[0];
      const balance = row ? row.balance : 0;
      const members = sql.exec('SELECT phone FROM clan_members WHERE clan_id = ?', mine.clan.id).toArray();
      if (!members.length || balance < members.length) return json({ error: 'ট্রেজারিতে যথেষ্ট কয়েন নেই' }, 400);
      const each = Math.floor(balance / members.length);
      for (const m of members) this.creditCoins(m.phone, each);
      sql.exec('UPDATE clan_treasury SET balance = balance - ? WHERE clan_id = ?', each * members.length, mine.clan.id);
      this.clanEvent(mine.clan.id, 'treasury', 'ট্রেজারি থেকে সবাইকে ' + each + ' কয়েন করে দেওয়া হয়েছে');
      return json({ ok: true, each, members: members.length });
    }

    if (path === '/api/clans/war' && method === 'GET') {
      await this.ensureClanWar();
      const rows = sql.exec(
        `SELECT w.clan_id, w.xp, c.name, c.tag FROM clan_week w JOIN clans c ON c.id = w.clan_id
         WHERE w.week = ? ORDER BY w.xp DESC LIMIT 10`, week
      ).toArray();
      let lastWinner = null;
      try { lastWinner = (JSON.parse(this.getSetting('clan_war_last') || 'null') || {}).winner || null; } catch { lastWinner = null; }
      const mine = this.myClanRow(phone);
      const myXp = mine ? (sql.exec('SELECT xp FROM clan_week WHERE clan_id = ? AND week = ?', mine.clan.id, week).toArray()[0] || {}).xp || 0 : 0;
      return json({
        week, standings: rows.map((r, i) => ({ rank: i + 1, clanId: r.clan_id, name: r.name, tag: r.tag, xp: r.xp })),
        lastWinner, myClanXp: myXp,
        boxPending: this.counterGet(phone, 'clan_box_pending') === 1,
      });
    }

    if (path === '/api/clans/box/claim' && method === 'POST') {
      if (this.counterGet(phone, 'clan_box_pending') !== 1) return json({ error: 'কোনো উপহার বক্স নেই' }, 400);
      this.counterSet(phone, 'clan_box_pending', 0);
      const prize = 30000 + Math.floor(Math.random() * 91000); // 30000..120000 (ECONOMY x1000)
      const coins = this.creditCoins(phone, prize);
      return json({ ok: true, prize, coins });
    }

    if (path === '/api/clans/missions' && method === 'GET') {
      const mine = this.myClanRow(phone);
      if (!mine) return json({ missions: [] });
      return json({ missions: clanMissionState(mine.clan.id) });
    }
    if (path === '/api/clans/missions/claim' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine) return json({ error: 'You are not in a clan' }, 400);
      const body = await this.readBody(request);
      const state = clanMissionState(mine.clan.id).find((m) => m.key === String((body && body.key) || ''));
      if (!state) return json({ error: 'Unknown mission' }, 400);
      if (!state.done) return json({ error: 'মিশন এখনো শেষ হয়নি' }, 400);
      if (state.claimed) return json({ error: 'Already claimed' }, 400);
      sql.exec('INSERT INTO reward_claims (phone, claim_key, created_at) VALUES (?, ?, ?)',
        phone, 'clanm:' + week + ':' + state.key, Date.now());
      const coins = this.creditCoins(phone, state.reward);
      return json({ ok: true, reward: state.reward, coins });
    }

    if (path === '/api/clans/tournament' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine || mine.role !== 'leader') return json({ error: 'শুধু ক্ল্যান লিডার টুর্নামেন্ট বানাতে পারে' }, 403);
      const body = await this.readBody(request);
      const name = String((body && body.name) || '').trim().slice(0, 40);
      if (name.length < 3) return json({ error: 'Tournament name must be at least 3 characters' }, 400);
      const startsAt = Math.floor(Number(body && body.startsAt));
      if (!Number.isFinite(startsAt) || startsAt <= 0) return json({ error: 'startsAt (ms epoch) required' }, 400);
      const maxPlayers = clampInt(body && body.maxPlayers, 4, 32, 8);
      sql.exec(
        'INSERT INTO tournaments (name, starts_at, max_players, stake, status, created_by, created_at, clan_id) VALUES (?, ?, ?, 0, ?, ?, ?, ?)',
        name, startsAt, maxPlayers, 'open', phone, Date.now(), mine.clan.id
      );
      const tRow = sql.exec('SELECT id FROM tournaments WHERE created_by = ? ORDER BY id DESC LIMIT 1', phone).toArray()[0];
      const members = sql.exec('SELECT phone FROM clan_members WHERE clan_id = ?', mine.clan.id).toArray();
      for (const m of members) {
        if (m.phone === phone) continue;
        await this.notifyUser(m.phone, '🏆 ক্ল্যান টুর্নামেন্ট!',
          '"' + mine.clan.name + '"-এর নিজস্ব টুর্নামেন্ট: ' + name + ' — রেজিস্টার করুন!', 'clan', null);
      }
      return json({ ok: true, id: tRow ? tRow.id : null });
    }

    // -------------------------------- clan alliances
    if (path === '/api/clans/alliances' && method === 'GET') {
      const mine = this.myClanRow(phone);
      if (!mine) return json({ alliances: [], incoming: [], outgoing: [] });
      const rows = sql.exec(
        `SELECT al.*, ca.name AS an, ca.tag AS at, cb.name AS bn, cb.tag AS bt
         FROM clan_alliances al JOIN clans ca ON ca.id = al.clan_a JOIN clans cb ON cb.id = al.clan_b
         WHERE al.clan_a = ? OR al.clan_b = ? ORDER BY al.id DESC`, mine.clan.id, mine.clan.id
      ).toArray();
      const brief = (r) => {
        const otherIsB = r.clan_a === mine.clan.id;
        return {
          id: r.id, status: r.status,
          other: { id: otherIsB ? r.clan_b : r.clan_a, name: otherIsB ? r.bn : r.an, tag: otherIsB ? r.bt : r.at },
          incoming: r.clan_b === mine.clan.id && r.status === 'pending',
        };
      };
      const all = rows.map(brief);
      return json({
        alliances: all.filter((a) => a.status === 'accepted'),
        incoming: all.filter((a) => a.incoming),
        outgoing: all.filter((a) => a.status === 'pending' && !a.incoming),
      });
    }
    if (path === '/api/clans/alliance' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine || !['leader', 'co-leader'].includes(mine.role)) return json({ error: 'অনুমতি নেই' }, 403);
      const body = await this.readBody(request);
      const tag = String((body && body.tag) || '').trim().toUpperCase();
      const other = sql.exec('SELECT * FROM clans WHERE tag = ?', tag).toArray()[0];
      if (!other) return json({ error: 'ওই ট্যাগের ক্ল্যান নেই' }, 404);
      if (other.id === mine.clan.id) return json({ error: 'নিজের ক্ল্যানের সাথে জোট হয় না' }, 400);
      const dupe = sql.exec(
        `SELECT id FROM clan_alliances WHERE status IN ('pending', 'accepted')
         AND ((clan_a = ? AND clan_b = ?) OR (clan_a = ? AND clan_b = ?))`,
        mine.clan.id, other.id, other.id, mine.clan.id
      ).toArray()[0];
      if (dupe) return json({ error: 'ইতিমধ্যে জোট/প্রস্তাব আছে' }, 400);
      sql.exec('INSERT INTO clan_alliances (clan_a, clan_b, created_by, created_at) VALUES (?, ?, ?, ?)',
        mine.clan.id, other.id, phone, Date.now());
      await this.notifyUser(other.leader_phone, '🤝 জোটের প্রস্তাব',
        '"' + mine.clan.name + '" ক্ল্যান জোটের প্রস্তাব পাঠিয়েছে।', 'clan', null);
      return json({ ok: true });
    }
    if (path === '/api/clans/alliance/decide' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine || !['leader', 'co-leader'].includes(mine.role)) return json({ error: 'অনুমতি নেই' }, 403);
      const body = await this.readBody(request);
      const row = sql.exec('SELECT * FROM clan_alliances WHERE id = ? AND clan_b = ? AND status = ?',
        Math.floor(Number(body && body.id)), mine.clan.id, 'pending').toArray()[0];
      if (!row) return json({ error: 'প্রস্তাবটি পাওয়া যায়নি' }, 404);
      const other = sql.exec('SELECT * FROM clans WHERE id = ?', row.clan_a).toArray()[0];
      if (body.accept) {
        sql.exec("UPDATE clan_alliances SET status = 'accepted' WHERE id = ?", row.id);
        if (other) await this.notifyUser(other.leader_phone, '🤝 জোট হয়েছে!',
          '"' + mine.clan.name + '" আপনার জোটের প্রস্তাব গ্রহণ করেছে।', 'clan', null);
      } else {
        sql.exec('DELETE FROM clan_alliances WHERE id = ?', row.id);
      }
      return json({ ok: true });
    }
    if (path === '/api/clans/alliance/friendly' && method === 'POST') {
      const mine = this.myClanRow(phone);
      if (!mine || !['leader', 'co-leader'].includes(mine.role)) return json({ error: 'অনুমতি নেই' }, 403);
      const body = await this.readBody(request);
      const row = sql.exec("SELECT * FROM clan_alliances WHERE id = ? AND status = 'accepted'",
        Math.floor(Number(body && body.allianceId))).toArray()[0];
      if (!row || (row.clan_a !== mine.clan.id && row.clan_b !== mine.clan.id)) {
        return json({ error: 'জোটটি পাওয়া যায়নি' }, 404);
      }
      const code = String((body && body.code) || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: 'Bad room code' }, 400);
      const otherId = row.clan_a === mine.clan.id ? row.clan_b : row.clan_a;
      const members = sql.exec('SELECT phone FROM clan_members WHERE clan_id = ?', otherId).toArray();
      for (const m of members) {
        await this.notifyUser(m.phone, '🤝 জোটের ফ্রেন্ডলি ম্যাচ!',
          '"' + mine.clan.name + '" জোটের ফ্রেন্ডলি ম্যাচে ডাকছে — রুম ' + code + ', Join করুন!',
          'alliance', code);
      }
      return json({ ok: true, invited: members.length });
    }

    return null;
  }

  // ---------------------------------------------------------- Feature-picks dispatcher: challenges, inbox, cosmetics, replays
  async featurePicksRoute3(request, acct, path, method, url) {
    const phone = acct.phone;
    const sql = this.sql();

    // -------------------------------- challenges
    if (path === '/api/challenges/revenge' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'নিজেকে চ্যালেঞ্জ করা যায় না' }, 400);
      if (this.blockedEither(phone, target.phone)) return json({ error: 'blocked' }, 403);
      const gate = await this.socialGate(phone, acct, target);
      if (gate) return gate;
      const code = String((body && body.code) || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: 'Bad room code' }, 400);
      await this.notifyUser(target.phone, '😤 রিভেঞ্জ ম্যাচ!',
        acct.name + ' হারের বদলা নিতে চায়! রুম ' + code + ' — Join করুন!', 'revenge', code);
      return json({ ok: true });
    }
    if (path === '/api/challenges/honor' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'নিজেকে চ্যালেঞ্জ করা যায় না' }, 400);
      if (this.blockedEither(phone, target.phone)) return json({ error: 'blocked' }, 403);
      const gate = await this.socialGate(phone, acct, target);
      if (gate) return gate;
      const code = String((body && body.code) || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: 'Bad room code' }, 400);
      await this.notifyUser(target.phone, '🎖️ সম্মানের চ্যালেঞ্জ',
        acct.name + ' সম্মানের চ্যালেঞ্জ পাঠিয়েছে — কোনো বাজি বা রেটিং নয়, শুধু খেলা! রুম ' + code,
        'honor', code);
      return json({ ok: true });
    }
    if (path === '/api/challenges/board' && method === 'GET') {
      // Lazy expiry: an unaccepted challenge older than 24h refunds
      // its escrowed stake and leaves the board.
      const stale = sql.exec(
        "SELECT id, phone, stake FROM challenge_board WHERE status = 'open' AND created_at <= ?",
        Date.now() - 24 * 3600 * 1000
      ).toArray();
      for (const s of stale) {
        sql.exec("UPDATE challenge_board SET status = 'expired' WHERE id = ?", s.id);
        if (s.stake > 0) this.creditCoins(s.phone, s.stake);
      }
      const rows = sql.exec(
        `SELECT b.*, a.player_id, a.name FROM challenge_board b JOIN accounts a ON a.phone = b.phone
         WHERE b.status = 'open' AND b.created_at > ? ORDER BY b.id DESC LIMIT 30`,
        Date.now() - 24 * 3600 * 1000
      ).toArray();
      return json({
        challenges: rows.map((r) => ({
          id: r.id, playerId: r.player_id, name: r.name, stake: r.stake,
          note: r.note, mine: r.phone === phone, createdAt: r.created_at,
        })),
      });
    }
    if (path === '/api/challenges/board' && method === 'POST') {
      const body = await this.readBody(request);
      const stake = clampInt(body && body.stake, 0, 250, 0);
      const note = String((body && body.note) || '').slice(0, 60);
      // The stake is escrowed at post time; it is refunded on cancel
      // or 24h expiry, and paid to the winner when the match settles.
      if (stake > 0) {
        // SECURITY-FIX H4: the acct snapshot is stale by the time the
        // body arrives (a slow body parks at readBody while other
        // requests drain the balance). Re-read fresh and escrow with
        // ONE conditional UPDATE; the `coins >= ?` guard makes the
        // debit unable to overdraw (same pattern as
        // /api/wallet/adjust). The board row below is inserted ONLY
        // if the escrow applied.
        const fresh = this.accountByPhone(phone);
        if (!fresh || (fresh.coins || 0) < stake) return json({ error: 'Not enough coins' }, 400);
        sql.exec('UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?', stake, phone, stake);
        const afterDebit = this.accountByPhone(phone);
        if (!afterDebit || afterDebit.coins !== fresh.coins - stake) return json({ error: 'Not enough coins' }, 400);
      }
      sql.exec('INSERT INTO challenge_board (phone, stake, note, created_at) VALUES (?, ?, ?, ?)',
        phone, stake, note, Date.now());
      const row = sql.exec('SELECT id FROM challenge_board WHERE phone = ? ORDER BY id DESC LIMIT 1', phone).toArray()[0];
      const fresh = this.accountByPhone(phone);
      return json({ ok: true, id: row ? row.id : null, coins: fresh ? fresh.coins : 0 });
    }
    if (path === '/api/challenges/board/accept' && method === 'POST') {
      const body = await this.readBody(request);
      const row = sql.exec("SELECT * FROM challenge_board WHERE id = ? AND status = 'open'",
        Math.floor(Number(body && body.id))).toArray()[0];
      if (!row) return json({ error: 'চ্যালেঞ্জটি আর খোলা নেই' }, 404);
      if (row.phone === phone) return json({ error: 'নিজের চ্যালেঞ্জ নেওয়া যায় না' }, 400);
      if (this.blockedEither(phone, row.phone)) return json({ error: 'blocked' }, 403);
      const code = String((body && body.code) || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: 'Bad room code' }, 400);
      // The acceptor matches the escrowed stake.
      if (row.stake > 0) {
        // SECURITY-FIX H4: same stale-snapshot debit as the board
        // post above — re-read fresh, conditional UPDATE, verify.
        // The board status is marked accepted ONLY if the debit
        // applied.
        const fresh = this.accountByPhone(phone);
        if (!fresh || (fresh.coins || 0) < row.stake) return json({ error: 'Not enough coins' }, 400);
        sql.exec('UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?', row.stake, phone, row.stake);
        const afterDebit = this.accountByPhone(phone);
        if (!afterDebit || afterDebit.coins !== fresh.coins - row.stake) return json({ error: 'Not enough coins' }, 400);
      }
      sql.exec("UPDATE challenge_board SET status = 'accepted', acceptor_phone = ?, room_code = ? WHERE id = ?",
        phone, code, row.id);
      const poster = this.accountByPhone(row.phone);
      if (poster) {
        await this.notifyUser(row.phone, '⚔️ চ্যালেঞ্জ গৃহীত!',
          acct.name + ' আপনার ওপেন চ্যালেঞ্জ নিয়েছে! রুম ' + code + ' — Join করুন!', 'challenge', code);
      }
      return json({ ok: true });
    }
    if (path === '/api/challenges/board/cancel' && method === 'POST') {
      const body = await this.readBody(request);
      const row = sql.exec("SELECT * FROM challenge_board WHERE id = ? AND phone = ? AND status = 'open'",
        Math.floor(Number(body && body.id)), phone).toArray()[0];
      if (row) {
        sql.exec("UPDATE challenge_board SET status = 'cancelled' WHERE id = ?", row.id);
        if (row.stake > 0) this.creditCoins(phone, row.stake);
      }
      const fresh = this.accountByPhone(phone);
      return json({ ok: true, coins: fresh ? fresh.coins : 0 });
    }
    if (path === '/api/challenges/result' && method === 'POST') {
      // Honor-system report, same trust model as /api/stats/match:
      // feeds the challenge streak + badge ladder only.
      const body = await this.readBody(request);
      const won = !!(body && body.won);
      this.counterAdd(phone, 'challenge_games', 1);
      if (won) {
        const streak = this.counterAdd(phone, 'challenge_streak', 1);
        if (streak > this.counterGet(phone, 'challenge_best')) this.counterSet(phone, 'challenge_best', streak);
        this.counterAdd(phone, 'challenge_wins', 1);
      } else {
        this.counterSet(phone, 'challenge_streak', 0);
      }
      return json({
        ok: true,
        streak: this.counterGet(phone, 'challenge_streak'),
        best: this.counterGet(phone, 'challenge_best'),
      });
    }
    if (path === '/api/challenges/me' && method === 'GET') {
      const best = this.counterGet(phone, 'challenge_best');
      return json({
        games: this.counterGet(phone, 'challenge_games'),
        wins: this.counterGet(phone, 'challenge_wins'),
        streak: this.counterGet(phone, 'challenge_streak'),
        best,
        badges: [3, 5, 10].map((at) => ({ at, got: best >= at })),
      });
    }
    // Mini leagues: standings derive from the pair H2H records among
    // the league's members (win = 3 points).
    if (path === '/api/leagues' && method === 'GET') {
      const leagues = sql.exec(
        `SELECT l.* FROM mini_leagues l JOIN mini_league_members m ON m.league_id = l.id
         WHERE m.phone = ? ORDER BY l.id DESC`, phone
      ).toArray();
      const out = [];
      for (const l of leagues) {
        const members = sql.exec(
          `SELECT a.phone, a.player_id, a.name FROM mini_league_members m
           JOIN accounts a ON a.phone = m.phone WHERE m.league_id = ?`, l.id
        ).toArray();
        const table = members.map((m) => ({ playerId: m.player_id, name: m.name, w: 0, l: 0, points: 0 }));
        const byPhone = Object.fromEntries(members.map((m, i) => [m.phone, table[i]]));
        for (let i = 0; i < members.length; i++) {
          for (let j = i + 1; j < members.length; j++) {
            const rec = this.h2hVs(members[i].phone, members[j].phone);
            byPhone[members[i].phone].w += rec.w; byPhone[members[i].phone].l += rec.l;
            byPhone[members[j].phone].w += rec.l; byPhone[members[j].phone].l += rec.w;
          }
        }
        for (const t of table) t.points = t.w * 3;
        table.sort((a, b) => b.points - a.points || b.w - a.w);
        out.push({ id: l.id, name: l.name, code: l.code, mine: l.owner_phone === phone, table });
      }
      return json({ leagues: out });
    }
    if (path === '/api/leagues' && method === 'POST') {
      const body = await this.readBody(request);
      const name = String((body && body.name) || '').trim().slice(0, 30);
      if (name.length < 3) return json({ error: 'League name must be at least 3 characters' }, 400);
      let code = '';
      for (let tries = 0; tries < 8 && !code; tries++) {
        const cand = Array.from({ length: 6 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 31)]).join('');
        if (!sql.exec('SELECT id FROM mini_leagues WHERE code = ?', cand).toArray()[0]) code = cand;
      }
      sql.exec('INSERT INTO mini_leagues (name, code, owner_phone, created_at) VALUES (?, ?, ?, ?)',
        name, code, phone, Date.now());
      const row = sql.exec('SELECT id FROM mini_leagues WHERE code = ?', code).toArray()[0];
      sql.exec('INSERT INTO mini_league_members (league_id, phone) VALUES (?, ?)', row.id, phone);
      return json({ ok: true, id: row.id, code });
    }
    if (path === '/api/leagues/join' && method === 'POST') {
      const body = await this.readBody(request);
      const code = String((body && body.code) || '').trim().toUpperCase();
      const league = sql.exec('SELECT * FROM mini_leagues WHERE code = ?', code).toArray()[0];
      if (!league) return json({ error: 'লিগটি পাওয়া যায়নি' }, 404);
      sql.exec('INSERT OR IGNORE INTO mini_league_members (league_id, phone) VALUES (?, ?)', league.id, phone);
      return json({ ok: true, id: league.id, name: league.name });
    }

    // -------------------------------- notification centre: missed summary
    if (path === '/api/notifications/summary' && method === 'GET') {
      const marker = this.counterGet(phone, 'summary_seen_at');
      const rows = sql.exec(
        `SELECT n.id, n.title, n.body, n.kind, n.meta, n.created_at,
                (r.notification_id IS NOT NULL) AS is_read
         FROM notifications n
         LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.phone = ?
         WHERE (n.target_phone IS NULL OR n.target_phone = ?)
           AND (n.created_at > ? OR r.notification_id IS NULL)
         ORDER BY n.id DESC LIMIT 10`, phone, phone, marker
      ).toArray();
      const requests = sql.exec(
        "SELECT COUNT(*) AS c FROM friend_links WHERE phone = ? AND state = 'in'", phone
      ).toArray()[0];
      const daily = this.missionList(phone).filter((m) => m.done && !m.claimed).length;
      const weekly = this.weeklyMissionsOf(phone).filter((m) => m.done && !m.claimed).length;
      return json({
        missed: rows.map((r) => ({
          id: r.id, title: r.title, body: r.body, kind: r.kind || 'notice',
          meta: r.meta || null, read: r.is_read === 1 || r.is_read === true, createdAt: r.created_at,
        })),
        friendRequests: requests ? requests.c : 0,
        claimable: daily + weekly,
        clanBox: this.counterGet(phone, 'clan_box_pending') === 1,
        comeback: acct.comeback_pending === 1,
      });
    }
    if (path === '/api/notifications/summary/seen' && method === 'POST') {
      this.counterSet(phone, 'summary_seen_at', Date.now());
      return json({ ok: true });
    }

    // -------------------------------- cosmetics actions
    if (path === '/api/profile/cosmetics' && method === 'GET') {
      // Side effect only: a wishlisted limited item inside its window
      // earns one notification per campaign. Falls through (null) to
      // the established cosmetics handler for the response itself.
      const limited = this.limitedInfo();
      if (limited.available) {
        const wished = sql.exec(
          "SELECT item_key FROM wishlist WHERE phone = ? AND kind = 'skin' AND item_key = ?", phone, limited.key
        ).toArray()[0];
        const ck = 'wish_note:' + limited.key;
        if (wished && this.counterGet(phone, ck) !== limited.until) {
          this.counterSet(phone, ck, limited.until);
          await this.notifyUser(phone, '⭐ উইশলিস্ট অফার!',
            'আপনার উইশলিস্টের লিমিটেড স্কিনটি এখন পাওয়া যাচ্ছে — সময় শেষ হওয়ার আগেই নিন!', 'notice', null);
        }
      }
      return null;
    }
    if (path === '/api/profile/cosmetics/wishlist' && method === 'POST') {
      const body = await this.readBody(request);
      const kind = String((body && body.kind) || '');
      const key = String((body && body.key) || '');
      const def = kind === 'skin' ? SKIN_BY_KEY[key] : kind === 'frame' ? FRAME_BY_KEY[key] : null;
      if (!def) return json({ error: 'Unknown item' }, 400);
      if (body.wished === false) {
        sql.exec('DELETE FROM wishlist WHERE phone = ? AND kind = ? AND item_key = ?', phone, kind, key);
        return json({ ok: true, wished: false });
      }
      sql.exec('INSERT OR IGNORE INTO wishlist (phone, kind, item_key, created_at) VALUES (?, ?, ?, ?)',
        phone, kind, key, Date.now());
      return json({ ok: true, wished: true });
    }
    if (path === '/api/profile/cosmetics/skin-mode' && method === 'POST') {
      const body = await this.readBody(request);
      const mode = String((body && body.mode) || '');
      if (!['fixed', 'random'].includes(mode)) return json({ error: 'Bad skin mode' }, 400);
      sql.exec('UPDATE accounts SET skin_mode = ? WHERE phone = ?', mode, phone);
      return json({ ok: true, skinMode: mode });
    }
    // Limited-skin purchase window enforcement rides the buy route:
    // intercept only limited skins; everything else falls through.
    if (path === '/api/profile/cosmetics/buy' && method === 'POST') {
      const body = await this.readBody(request);
      const def = body && SKIN_BY_KEY[String(body.key || '')];
      if (def && def.limited) {
        const limited = this.limitedInfo();
        if (limited.key !== def.key || !limited.available) {
          return json({ error: 'এই লিমিটেড স্কিনের অফার শেষ হয়ে গেছে' }, 400);
        }
      }
      return null;
    }

    // -------------------------------- replay extras
    const hlMatch = path.match(/^\/api\/replays\/(\d+)\/highlights$/);
    if (hlMatch && method === 'GET') {
      const row = sql.exec('SELECT * FROM replays WHERE id = ? AND phone = ?', Number(hlMatch[1]), phone).toArray()[0];
      if (!row) return json({ error: 'replay not found' }, 404);
      let data = null;
      try { data = JSON.parse(row.data); } catch { data = null; }
      if (!data) return json({ error: 'replay not found' }, 404);
      const analysis = this.replayAnalysis(data);
      const frames = data.frames || [];
      let bigPending = -1;
      let bigPendingVal = 0;
      const moments = [];
      frames.forEach((f, i) => {
        if ((f.pending || 0) > bigPendingVal) { bigPendingVal = f.pending; bigPending = i; }
        const ev = f.ev || [];
        // v5.26.8: +4 challenge removed — challenge_won/lost events no longer occur, so no highlight moment.
        if (ev.includes('uno_caught')) moments.push({ label: '🚨 UNO ধরা!', frame: i });
        else if (ev.includes('uno_called')) moments.push({ label: '📢 UNO!', frame: i });
      });
      const highlights = [];
      if (analysis.turningPoint >= 0) highlights.push({ label: '🔄 টার্নিং পয়েন্ট', frame: analysis.turningPoint });
      if (bigPending > 0) highlights.push({ label: '💥 বড় পেন্ডিং +' + bigPendingVal, frame: bigPending });
      for (const m of moments.slice(0, 3)) highlights.push(m);
      if (frames.length) highlights.push({ label: '🏁 শেষ মুহূর্ত', frame: frames.length - 1 });
      return json({ turningPoint: analysis.turningPoint, comeback: analysis.comeback, highlights });
    }
    const shareMatch = path.match(/^\/api\/replays\/(\d+)\/share$/);
    if (shareMatch && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      const row = sql.exec('SELECT * FROM replays WHERE id = ? AND phone = ?', Number(shareMatch[1]), phone).toArray()[0];
      if (!row) return json({ error: 'replay not found' }, 404);
      sql.exec('INSERT INTO replays (phone, mode, data, created_at) VALUES (?, ?, ?, ?)',
        target.phone, row.mode, row.data, Date.now());
      const copy = sql.exec('SELECT id FROM replays WHERE phone = ? ORDER BY id DESC LIMIT 1', target.phone).toArray()[0];
      await this.notifyUser(target.phone, '🎬 রিপ্লে শেয়ার!',
        acct.name + ' একটি ম্যাচ রিপ্লে শেয়ার করেছে — প্রোফাইলে গিয়ে দেখুন!', 'replay', copy ? String(copy.id) : null);
      return json({ ok: true, id: copy ? copy.id : null });
    }
    if (path === '/api/replays/bookmarks' && method === 'GET') {
      const rows = sql.exec(
        `SELECT b.*, r.mode FROM replay_bookmarks b JOIN replays r ON r.id = b.replay_id
         WHERE b.phone = ? ORDER BY b.id DESC LIMIT 50`, phone
      ).toArray();
      return json({
        bookmarks: rows.map((r) => ({
          id: r.id, replayId: r.replay_id, frameIdx: r.frame_idx,
          label: r.label, mode: r.mode, createdAt: r.created_at,
        })),
      });
    }
    if (path === '/api/replays/bookmarks' && method === 'POST') {
      const body = await this.readBody(request);
      const replayId = Math.floor(Number(body && body.replayId));
      const own = sql.exec('SELECT id FROM replays WHERE id = ? AND phone = ?', replayId, phone).toArray()[0];
      if (!own) return json({ error: 'replay not found' }, 404);
      sql.exec('INSERT INTO replay_bookmarks (phone, replay_id, frame_idx, label, created_at) VALUES (?, ?, ?, ?, ?)',
        phone, replayId, clampInt(body.frameIdx, 0, 100000, 0), String((body && body.label) || '').slice(0, 40), Date.now());
      const row = sql.exec('SELECT id FROM replay_bookmarks WHERE phone = ? ORDER BY id DESC LIMIT 1', phone).toArray()[0];
      return json({ ok: true, id: row ? row.id : null });
    }
    if (path === '/api/replays/bookmarks/delete' && method === 'POST') {
      const body = await this.readBody(request);
      sql.exec('DELETE FROM replay_bookmarks WHERE id = ? AND phone = ?', Math.floor(Number(body && body.id)), phone);
      return json({ ok: true });
    }
    if (path === '/api/replays/collection' && method === 'GET') {
      const rows = sql.exec(
        'SELECT id, mode, data, created_at, starred FROM replays WHERE phone = ? ORDER BY id DESC LIMIT 30', phone
      ).toArray();
      const out = [];
      for (const r of rows) {
        let d = null;
        try { d = JSON.parse(r.data); } catch { d = null; }
        if (!d) continue;
        if (!this.replayAnalysis(d).comeback) continue;
        out.push({
          id: r.id, mode: r.mode, createdAt: r.created_at, starred: r.starred === 1,
          players: Array.isArray(d.seats) ? d.seats.map((s) => s.name) : [],
          winnerName: d.winnerName || '',
        });
      }
      return json({ comebacks: out });
    }

    return null;
  }

  // ---------------------------------------------------------- Feature-picks dispatcher: account + help
  async featurePicksRoute4(request, acct, path, method, url) {
    const phone = acct.phone;
    const sql = this.sql();

    // -------------------------------- devices & sessions
    if (path === '/api/auth/devices' && method === 'GET') {
      const header = request.headers.get('Authorization') || '';
      const m = header.match(/^Bearer\s+(.+)$/i);
      const myHash = m ? await sha256Hex(m[1].trim()) : '';
      const rows = sql.exec(
        'SELECT token_hash, created_at, user_agent, device_hash, last_seen_at FROM sessions WHERE phone = ? ORDER BY created_at DESC',
        phone
      ).toArray();
      return json({
        devices: rows.map((r) => ({
          id: r.token_hash.slice(0, 12),
          createdAt: r.created_at, lastSeenAt: r.last_seen_at || r.created_at,
          userAgent: r.user_agent || '', current: r.token_hash === myHash,
        })),
      });
    }
    if (path === '/api/auth/devices/revoke' && method === 'POST') {
      const body = await this.readBody(request);
      const id = String((body && body.id) || '');
      if (!/^[a-f0-9]{12}$/.test(id)) return json({ error: 'Bad device id' }, 400);
      const header = request.headers.get('Authorization') || '';
      const m = header.match(/^Bearer\s+(.+)$/i);
      const myHash = m ? await sha256Hex(m[1].trim()) : '';
      const row = sql.exec('SELECT token_hash FROM sessions WHERE phone = ? AND token_hash LIKE ?', phone, id + '%').toArray()[0];
      if (!row) return json({ error: 'Session not found' }, 404);
      if (row.token_hash === myHash) return json({ error: 'এটি বর্তমান ডিভাইস — লগআউট ব্যবহার করুন' }, 400);
      sql.exec('DELETE FROM sessions WHERE token_hash = ?', row.token_hash);
      return json({ ok: true });
    }
    if (path === '/api/auth/logout-all' && method === 'POST') {
      const header = request.headers.get('Authorization') || '';
      const m = header.match(/^Bearer\s+(.+)$/i);
      const myHash = m ? await sha256Hex(m[1].trim()) : '';
      const body = await this.readBody(request);
      if (body && body.keepCurrent === false) {
        sql.exec('DELETE FROM sessions WHERE phone = ?', phone);
        return json({ ok: true, all: true });
      }
      sql.exec('DELETE FROM sessions WHERE phone = ? AND token_hash != ?', phone, myHash);
      return json({ ok: true });
    }

    // -------------------------------- guest link, OTP pairing, QR, vanity, delete, export
    if (path === '/api/auth/link-phone' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const newPhone = String(body.phone || '').trim();
      const password = String(body.password || '');
      if (!PHONE_RE.test(newPhone)) return json({ error: 'Enter a valid mobile number (11 digits, starting 01)' }, 400);
      if (password.length < 6) return json({ error: 'Password must be at least 6 characters' }, 400);
      if (this.accountByPhone(newPhone)) return json({ error: 'This number already has an account' }, 409);
      const dupe = sql.exec('SELECT phone FROM accounts WHERE login_phone = ?', newPhone).toArray()[0];
      if (dupe) return json({ error: 'This number is already linked to another account' }, 409);
      const salt = randomHex(16);
      const passHash = await hashPassword(password, salt);
      sql.exec('UPDATE accounts SET login_phone = ?, pass_hash = ?, salt = ?, is_guest = 0 WHERE phone = ?',
        newPhone, passHash, salt, phone);
      return json({ ok: true, profile: this.profileOf(this.accountByPhone(phone)) });
    }
    if (path === '/api/auth/otp/request' && method === 'POST') {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const hash = await sha256Hex(code + ':' + phone);
      sql.exec(
        `INSERT INTO otp_codes (phone, purpose, code_hash, expires_at) VALUES (?, 'verify', ?, ?)
         ON CONFLICT(phone, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at`,
        phone, hash, Date.now() + 10 * 60 * 1000
      );
      // No SMS exists in this app: the code is delivered to the
      // account's own inbox/push (i.e. its other signed-in devices).
      await this.notifyUser(phone, '🔐 যাচাইকরণ কোড',
        'আপনার যাচাইকরণ কোড: ' + code + ' (১০ মিনিট মেয়াদ)', 'security', null);
      return json({ ok: true, expiresInSec: 600 });
    }
    if (path === '/api/auth/otp/verify' && method === 'POST') {
      const body = await this.readBody(request);
      const code = String((body && body.code) || '').trim();
      const row = sql.exec("SELECT * FROM otp_codes WHERE phone = ? AND purpose = 'verify'", phone).toArray()[0];
      if (!row || row.expires_at < Date.now()) return json({ error: 'কোডটির মেয়াদ শেষ' }, 400);
      const hash = await sha256Hex(code + ':' + phone);
      if (hash !== row.code_hash) return json({ error: 'ভুল কোড' }, 400);
      sql.exec("DELETE FROM otp_codes WHERE phone = ? AND purpose = 'verify'", phone);
      sql.exec('UPDATE accounts SET verified = 1 WHERE phone = ?', phone);
      return json({ ok: true, profile: this.profileOf(this.accountByPhone(phone)) });
    }
    if (path === '/api/auth/qr/create' && method === 'POST') {
      const token = randomHex(16);
      sql.exec('INSERT INTO qr_tokens (token, phone, expires_at) VALUES (?, ?, ?)',
        token, phone, Date.now() + 5 * 60 * 1000);
      return json({ ok: true, token, expiresInSec: 300 });
    }
    if (path === '/api/auth/google/link' && method === 'POST') {
      const body = await this.readBody(request);
      const g = await this.googleSubFor(body && body.idToken);
      if (!g || !g.sub) return json({ error: 'Google যাচাই ব্যর্থ হয়েছে' }, 400);
      const dupe = sql.exec('SELECT phone FROM accounts WHERE google_sub = ?', g.sub).toArray()[0];
      if (dupe && dupe.phone !== phone) return json({ error: 'এই Google অ্যাকাউন্ট অন্য প্রোফাইলে যুক্ত আছে' }, 409);
      sql.exec('UPDATE accounts SET google_sub = ? WHERE phone = ?', g.sub, phone);
      return json({ ok: true, profile: this.profileOf(this.accountByPhone(phone)) });
    }
    if (path === '/api/auth/vanity' && method === 'POST') {
      const body = await this.readBody(request);
      const wanted = Math.floor(Number(body && body.playerId));
      if (acct.vanity_set === 1) return json({ error: 'আপনি ইতিমধ্যে একবার আইডি বদলেছেন' }, 400);
      if (!Number.isFinite(wanted) || wanted < 100000 || wanted > 99999999) {
        return json({ error: 'আইডি ১০০০০০–৯৯৯৯৯৯৯৯ এর মধ্যে হতে হবে' }, 400);
      }
      if (wanted === acct.player_id) return json({ error: 'এটাই আপনার বর্তমান আইডি' }, 400);
      if (this.accountByPlayerId(wanted)) return json({ error: 'এই আইডিটি অন্য কেউ নিয়েছে' }, 409);
      sql.exec('UPDATE accounts SET player_id = ?, vanity_set = 1 WHERE phone = ?', wanted, phone);
      return json({ ok: true, profile: this.profileOf(this.accountByPhone(phone)) });
    }
    if (path === '/api/auth/export' && method === 'GET') {
      const counters = this.countersOf(phone);
      const log = sql.exec('SELECT mode, won, coins_delta, opponents, created_at FROM match_log WHERE phone = ? ORDER BY id DESC LIMIT 200', phone).toArray();
      const friends = sql.exec(
        "SELECT a.player_id, a.name FROM friend_links f JOIN accounts a ON a.phone = f.other_phone WHERE f.phone = ? AND f.state = 'friends'",
        phone
      ).toArray();
      return json({
        exportedAt: Date.now(),
        profile: this.profileOf(acct),
        counters,
        prefs: this.prefsOf(phone),
        friends: friends.map((r) => ({ playerId: r.player_id, name: r.name })),
        clan: this.clanBrief(phone),
        matchLog: log.map((r) => ({ mode: r.mode, won: r.won === 1, coinsDelta: r.coins_delta, opponents: r.opponents, at: r.created_at })),
      });
    }
    if (path === '/api/auth/delete' && method === 'POST') {
      const body = await this.readBody(request);
      const password = String((body && body.password) || '');
      const candidate = await hashPassword(password, acct.salt);
      if (candidate !== acct.pass_hash) return json({ error: 'Wrong password' }, 401);
      // Leave the clan first (with the usual leader succession).
      const brief = this.clanBrief(phone);
      if (brief) {
        sql.exec('DELETE FROM clan_members WHERE phone = ?', phone);
        const clan = sql.exec('SELECT * FROM clans WHERE id = ?', brief.id).toArray()[0];
        const rest = sql.exec('SELECT phone FROM clan_members WHERE clan_id = ? ORDER BY joined_at LIMIT 1', brief.id).toArray();
        if (!rest.length) {
          sql.exec('DELETE FROM clans WHERE id = ?', brief.id);
          sql.exec('DELETE FROM clan_messages WHERE clan_id = ?', brief.id);
        } else if (clan && clan.leader_phone === phone) {
          sql.exec('UPDATE clans SET leader_phone = ? WHERE id = ?', rest[0].phone, brief.id);
          sql.exec("UPDATE clan_members SET role = 'leader' WHERE clan_id = ? AND phone = ?", brief.id, rest[0].phone);
        }
      }
      const wipe = [
        ['sessions', 'phone'], ['friend_links', 'phone'], ['friend_links', 'other_phone'],
        ['follows', 'follower_phone'], ['follows', 'followee_phone'],
        ['friend_meta', 'phone'], ['friend_meta', 'friend_phone'],
        ['blocks', 'phone'], ['blocks', 'other_phone'],
        ['daily_missions', 'phone'], ['weekly_missions', 'phone'], ['counters', 'phone'],
        ['match_history', 'phone'], ['match_log', 'phone'], ['replays', 'phone'],
        ['replay_bookmarks', 'phone'], ['cosmetic_owned', 'phone'], ['wishlist', 'phone'],
        ['user_prefs', 'phone'], ['ranked_seasons', 'phone'], ['elo_history', 'phone'],
        ['weekly_stats', 'phone'], ['division_state', 'phone'], ['support_tickets', 'phone'],
        ['tournament_entries', 'phone'], ['mini_league_members', 'phone'],
        ['clan_applications', 'phone'], ['clan_contrib', 'phone'],
        ['notification_reads', 'phone'], ['push_subs', 'phone'],
      ];
      for (const [table, col] of wipe) {
        try { sql.exec('DELETE FROM ' + table + ' WHERE ' + col + ' = ?', phone); } catch { /* table shape guard */ }
      }
      sql.exec('DELETE FROM notifications WHERE target_phone = ?', phone);
      sql.exec('DELETE FROM accounts WHERE phone = ?', phone);
      return json({ ok: true, deleted: true });
    }

    // -------------------------------- help: support tickets, Q&A, tutorial, training
    if (path === '/api/support' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const kind = ['ticket', 'bug', 'feedback'].includes(body.kind) ? body.kind : 'ticket';
      const subject = String(body.subject || '').slice(0, 80);
      const text = String(body.body || '').slice(0, 1000);
      if (text.length < 3) return json({ error: 'বিস্তারিত লিখুন' }, 400);
      const shot = typeof body.screenshot === 'string' && body.screenshot.length <= 200000 ? body.screenshot : '';
      sql.exec(
        'INSERT INTO support_tickets (phone, kind, subject, body, screenshot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        phone, kind, subject, text, shot, Date.now(), Date.now()
      );
      const row = sql.exec('SELECT id FROM support_tickets WHERE phone = ? ORDER BY id DESC LIMIT 1', phone).toArray()[0];
      return json({ ok: true, id: row ? row.id : null });
    }
    if (path === '/api/support/mine' && method === 'GET') {
      const rows = sql.exec('SELECT * FROM support_tickets WHERE phone = ? ORDER BY id DESC LIMIT 20', phone).toArray();
      return json({
        tickets: rows.map((r) => ({
          id: r.id, kind: r.kind, subject: r.subject, body: r.body,
          status: r.status, reply: r.reply, createdAt: r.created_at, updatedAt: r.updated_at,
        })),
      });
    }
    if (path === '/api/admin/support' && method === 'GET') {
      if (!this.isAdminRow(acct)) return json({ error: 'admins only' }, 403);
      const rows = sql.exec(
        `SELECT t.*, a.name, a.player_id FROM support_tickets t JOIN accounts a ON a.phone = t.phone
         ORDER BY t.id DESC LIMIT 50`
      ).toArray();
      return json({
        tickets: rows.map((r) => ({
          id: r.id, kind: r.kind, subject: r.subject, body: r.body, hasScreenshot: !!r.screenshot,
          status: r.status, reply: r.reply, name: r.name, playerId: r.player_id, createdAt: r.created_at,
        })),
      });
    }
    if (path === '/api/admin/support/reply' && method === 'POST') {
      if (!this.isAdminRow(acct)) return json({ error: 'admins only' }, 403);
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const t = sql.exec('SELECT * FROM support_tickets WHERE id = ?', id).toArray()[0];
      if (!t) return json({ error: 'No such ticket' }, 404);
      const status = ['open', 'answered', 'closed'].includes(body && body.status) ? body.status : 'answered';
      sql.exec('UPDATE support_tickets SET reply = ?, status = ?, updated_at = ? WHERE id = ?',
        String((body && body.reply) || '').slice(0, 1000), status, Date.now(), id);
      await this.notifyUser(t.phone, '🎫 সাপোর্টের উত্তর',
        'আপনার ' + (t.kind === 'bug' ? 'বাগ রিপোর্ট' : 'টিকিট') + ' #' + id + '-এর উত্তর এসেছে — হেল্প প্যানেলে দেখুন।',
        'notice', null);
      return json({ ok: true });
    }
    if (path === '/api/qa' && method === 'GET') {
      const qs = sql.exec(
        `SELECT q.*, a.name FROM qa_posts q JOIN accounts a ON a.phone = q.phone
         WHERE q.kind = 'q' ORDER BY q.id DESC LIMIT 30`
      ).toArray();
      const answers = sql.exec(
        `SELECT q.*, a.name FROM qa_posts q JOIN accounts a ON a.phone = q.phone
         WHERE q.kind = 'a' ORDER BY q.id`
      ).toArray();
      const byParent = {};
      for (const a of answers) (byParent[a.parent_id] = byParent[a.parent_id] || []).push({
        id: a.id, name: a.name, text: a.text, createdAt: a.created_at, mine: a.phone === phone,
      });
      return json({
        questions: qs.map((q) => ({
          id: q.id, name: q.name, text: q.text, createdAt: q.created_at,
          mine: q.phone === phone, answers: byParent[q.id] || [],
        })),
      });
    }
    if (path === '/api/qa' && method === 'POST') {
      const body = await this.readBody(request);
      const text = String((body && body.text) || '').trim().slice(0, 300);
      if (text.length < 4) return json({ error: 'প্রশ্নটি লিখুন' }, 400);
      if (!this.chatRateOk(phone, 'qa', 5000)) return json({ error: 'Too fast — slow down a moment' }, 429);
      sql.exec("INSERT INTO qa_posts (phone, kind, parent_id, text, created_at) VALUES (?, 'q', 0, ?, ?)",
        phone, text, Date.now());
      const row = sql.exec('SELECT id FROM qa_posts WHERE phone = ? ORDER BY id DESC LIMIT 1', phone).toArray()[0];
      return json({ ok: true, id: row ? row.id : null });
    }
    if (path === '/api/qa/answer' && method === 'POST') {
      const body = await this.readBody(request);
      const qid = Math.floor(Number(body && body.questionId));
      const q = sql.exec("SELECT * FROM qa_posts WHERE id = ? AND kind = 'q'", qid).toArray()[0];
      if (!q) return json({ error: 'প্রশ্নটি পাওয়া যায়নি' }, 404);
      const text = String((body && body.text) || '').trim().slice(0, 300);
      if (text.length < 2) return json({ error: 'উত্তরটি লিখুন' }, 400);
      if (!this.chatRateOk(phone, 'qa', 3000)) return json({ error: 'Too fast — slow down a moment' }, 429);
      sql.exec("INSERT INTO qa_posts (phone, kind, parent_id, text, created_at) VALUES (?, 'a', ?, ?, ?)",
        phone, qid, text, Date.now());
      if (q.phone !== phone) {
        await this.notifyUser(q.phone, '💬 আপনার প্রশ্নের উত্তর!',
          acct.name + ' আপনার প্রশ্নের উত্তর দিয়েছে — হেল্প প্যানেলে দেখুন।', 'notice', null);
      }
      return json({ ok: true });
    }
    if (path === '/api/help/tutorial' && method === 'GET') {
      const steps = {
        rules_read: this.counterGet(phone, 'tut:rules_read') === 1,
        practice_done: this.counterGet(phone, 'tut:practice_done') === 1,
        first_game: this.counterGet(phone, 'games') >= 1,
        glossary_seen: this.counterGet(phone, 'tut:glossary_seen') === 1,
      };
      const claimed = !!sql.exec("SELECT claim_key FROM reward_claims WHERE phone = ? AND claim_key = 'tutorial'", phone).toArray()[0];
      return json({ steps, allDone: Object.values(steps).every(Boolean), giftClaimed: claimed, gift: 100 });
    }
    if (path === '/api/help/tutorial' && method === 'POST') {
      const body = await this.readBody(request);
      const step = String((body && body.step) || '');
      if (['rules_read', 'practice_done', 'glossary_seen'].includes(step)) {
        this.counterSet(phone, 'tut:' + step, 1);
      }
      const steps = {
        rules_read: this.counterGet(phone, 'tut:rules_read') === 1,
        practice_done: this.counterGet(phone, 'tut:practice_done') === 1,
        first_game: this.counterGet(phone, 'games') >= 1,
        glossary_seen: this.counterGet(phone, 'tut:glossary_seen') === 1,
      };
      let gift = 0;
      if (Object.values(steps).every(Boolean)) {
        const claimed = sql.exec("SELECT claim_key FROM reward_claims WHERE phone = ? AND claim_key = 'tutorial'", phone).toArray()[0];
        if (!claimed) {
          sql.exec("INSERT INTO reward_claims (phone, claim_key, created_at) VALUES (?, 'tutorial', ?)", phone, Date.now());
          this.creditCoins(phone, 100000); // ECONOMY x1000 (tutorial gift)
          gift = 100000;
        }
      }
      return json({ ok: true, steps, gift });
    }
    if (path === '/api/help/training' && method === 'POST') {
      const body = await this.readBody(request);
      const code = String((body && body.code) || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: 'Bad room code' }, 400);
      // prefs live as JSON in user_prefs — filter in JS for trainer=1.
      const all = sql.exec(
        `SELECT a.phone, a.name, p.data FROM accounts a JOIN user_prefs p ON p.phone = a.phone
         WHERE a.phone != ? AND a.elo >= 1300 AND a.banned = 0 LIMIT 40`, phone
      ).toArray();
      let sent = 0;
      for (const r of all) {
        let prefs = {};
        try { prefs = JSON.parse(r.data || '{}'); } catch { prefs = {}; }
        if (!prefs.trainer) continue;
        if (!this.isOnline(r.phone)) continue;
        await this.notifyUser(r.phone, '🎓 প্রশিক্ষণ রুমের ডাক',
          acct.name + ' শিখতে চায় — প্রশিক্ষণ রুম ' + code + ', Join করে সাহায্য করুন!', 'training', code);
        sent++;
        if (sent >= 5) break;
      }
      return json({ ok: true, sent });
    }

    return null;
  }

  // ---------------------------------------------------------- Feature-picks: public auth routes
  // Guest mode, OTP login, QR redeem and Google login — all reached
  // WITHOUT a session, so they run before the authed section.
  async featurePicksPublicRoute(request, path, method) {
    const sql = this.sql();
    if (path === '/api/auth/guest' && method === 'POST') {
      const body = await this.readBody(request);
      const name = String((body && body.name) || '').trim().slice(0, 20);
      const guestPhone = 'guest:' + randomHex(8);
      const idRow = sql.exec("SELECT value FROM meta WHERE key = 'next_player_id'").toArray()[0];
      const playerId = parseInt(idRow && idRow.value, 10) || 1001;
      sql.exec("UPDATE meta SET value = ? WHERE key = 'next_player_id'", String(playerId + 1));
      const salt = randomHex(16);
      const passHash = await hashPassword(randomHex(16), salt);
      sql.exec(
        `INSERT INTO accounts (phone, player_id, pass_hash, salt, name, photo, avatar, coins, created_at, is_admin, referred_by, is_guest)
         VALUES (?, ?, ?, ?, ?, NULL, 0, 1000000, ?, 0, NULL, 1)`,
        guestPhone, playerId, passHash, salt, name.length >= 2 ? name : 'Guest ' + playerId, Date.now()
      );
      const fresh = this.accountByPhone(guestPhone);
      this.touchActivity(fresh);
      const token = await this.newSession(guestPhone, request, body && body.deviceId);
      return json({ token, profile: this.profileOf(this.accountByPhone(guestPhone)) });
    }
    if (path === '/api/auth/otp-login/request' && method === 'POST') {
      const body = await this.readBody(request);
      const phoneIn = String((body && body.phone) || '').trim();
      // Always answer ok (no account enumeration); a code is only
      // actually created + delivered when the account exists. With no
      // SMS in this app, delivery is the account's own inbox/push —
      // i.e. a device that is already signed in.
      if (PHONE_RE.test(phoneIn)) {
        let acct = this.accountByPhone(phoneIn);
        if (!acct) {
          const row = sql.exec('SELECT * FROM accounts WHERE login_phone = ?', phoneIn).toArray()[0];
          if (row) acct = row;
        }
        if (acct && acct.banned !== 1) {
          const code = String(Math.floor(100000 + Math.random() * 900000));
          const hash = await sha256Hex(code + ':' + acct.phone);
          sql.exec(
            `INSERT INTO otp_codes (phone, purpose, code_hash, expires_at) VALUES (?, 'login', ?, ?)
             ON CONFLICT(phone, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at`,
            acct.phone, hash, Date.now() + 10 * 60 * 1000
          );
          await this.notifyUser(acct.phone, '🔐 লগইন কোড',
            'আপনার এক-ট্যাপ লগইন কোড: ' + code + ' (১০ মিনিট মেয়াদ)', 'security', null);
        }
      }
      return json({ ok: true });
    }
    if (path === '/api/auth/otp-login/verify' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const phoneIn = String(body.phone || '').trim();
      let acct = PHONE_RE.test(phoneIn) ? this.accountByPhone(phoneIn) : null;
      if (!acct && PHONE_RE.test(phoneIn)) {
        const row = sql.exec('SELECT * FROM accounts WHERE login_phone = ?', phoneIn).toArray()[0];
        if (row) acct = row;
      }
      if (!acct) return json({ error: 'Wrong phone number or code' }, 401);
      const row = sql.exec("SELECT * FROM otp_codes WHERE phone = ? AND purpose = 'login'", acct.phone).toArray()[0];
      if (!row || row.expires_at < Date.now()) return json({ error: 'কোডটির মেয়াদ শেষ — আবার চেষ্টা করুন' }, 400);
      const hash = await sha256Hex(String(body.code || '').trim() + ':' + acct.phone);
      if (hash !== row.code_hash) return json({ error: 'ভুল কোড' }, 400);
      sql.exec("DELETE FROM otp_codes WHERE phone = ? AND purpose = 'login'", acct.phone);
      if (acct.banned === 1) return json({ error: BANNED_MSG }, 403);
      this.touchActivity(acct);
      const token = await this.newSession(acct.phone, request, body.deviceId);
      return json({ token, profile: this.profileOf(this.accountByPhone(acct.phone)) });
    }
    if (path === '/api/auth/qr/redeem' && method === 'POST') {
      const body = await this.readBody(request);
      const tokenIn = String((body && body.token) || '');
      const row = sql.exec('SELECT * FROM qr_tokens WHERE token = ?', tokenIn).toArray()[0];
      if (!row || row.used === 1 || row.expires_at < Date.now()) {
        return json({ error: 'QR কোডটির মেয়াদ শেষ বা ব্যবহৃত হয়েছে' }, 400);
      }
      sql.exec('UPDATE qr_tokens SET used = 1 WHERE token = ?', tokenIn);
      const acct = this.accountByPhone(row.phone);
      if (!acct) return json({ error: 'Account unavailable' }, 404);
      this.touchActivity(acct);
      const token = await this.newSession(acct.phone, request, body.deviceId);
      return json({ token, profile: this.profileOf(this.accountByPhone(acct.phone)) });
    }
    if (path === '/api/auth/google' && method === 'POST') {
      if (!this.env.GOOGLE_CLIENT_ID) {
        return json({ error: 'Google login is not configured on this server yet', needsConfig: true }, 501);
      }
      const body = await this.readBody(request);
      const g = await this.googleSubFor(body && body.idToken);
      if (!g || !g.sub) return json({ error: 'Google যাচাই ব্যর্থ হয়েছে' }, 400);
      let acct = sql.exec('SELECT * FROM accounts WHERE google_sub = ?', g.sub).toArray()[0] || null;
      if (!acct) {
        const gPhone = 'g:' + g.sub.slice(0, 24);
        const idRow = sql.exec("SELECT value FROM meta WHERE key = 'next_player_id'").toArray()[0];
        const playerId = parseInt(idRow && idRow.value, 10) || 1001;
        sql.exec("UPDATE meta SET value = ? WHERE key = 'next_player_id'", String(playerId + 1));
        const salt = randomHex(16);
        const passHash = await hashPassword(randomHex(16), salt);
        sql.exec(
          `INSERT INTO accounts (phone, player_id, pass_hash, salt, name, photo, avatar, coins, created_at, is_admin, referred_by, google_sub)
           VALUES (?, ?, ?, ?, ?, NULL, 0, 1000000, ?, 0, NULL, ?)`,
          gPhone, playerId, passHash, salt, (g.name || 'Google Player').slice(0, 20), Date.now(), g.sub
        );
        acct = this.accountByPhone(gPhone);
      }
      if (acct.banned === 1) return json({ error: BANNED_MSG }, 403);
      this.touchActivity(acct);
      const token = await this.newSession(acct.phone, request, body.deviceId);
      return json({ token, profile: this.profileOf(this.accountByPhone(acct.phone)) });
    }
    return null;
  }

  // Verify a Google ID token via Google's tokeninfo endpoint and
  // return its subject id — only when the deployment configured a
  // client id (GOOGLE_CLIENT_ID); otherwise null (feature dormant).
  async googleSubFor(idToken) {
    const clientId = this.env.GOOGLE_CLIENT_ID || '';
    if (!clientId || !idToken) return null;
    try {
      const res = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(idToken)));
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || data.aud !== clientId) return null;
      if (data.email_verified !== 'true' && data.email_verified !== true) return null;
      return { sub: String(data.sub || ''), name: String(data.name || ''), email: String(data.email || '') };
    } catch {
      return null;
    }
  }

  async readBody(request) {
    // The parsed body is cached on the request: a Worker request
    // stream can only be consumed once, and the feature-picks
    // dispatchers may inspect a body and still fall through to the
    // established handler for the same route.
    if (request.__unoBody !== undefined) return request.__unoBody;
    try {
      request.__unoBody = await request.json();
    } catch {
      request.__unoBody = null;
    }
    return request.__unoBody;
  }

  // ==================================================== Separate admin app
  // Backend for the standalone admin app served at /admin/ (owner
  // picks 2026-11-24: "মিডনাইট কমান্ড" design, security-pass-only
  // login). Auth is INDEPENDENT of game accounts: one owner-set
  // security pass (salted PBKDF2 — the same hashPassword() as player
  // passwords), hashed 12h session tokens, login throttling. Every
  // mutating action lands in admin_audit with admin_phone 'admin-app'.
  // The in-game admin control center (ADMIN_PHONE) is untouched.

  adminAppAuthRow() {
    return this.sql().exec('SELECT * FROM admin_app_auth WHERE id = 1').toArray()[0] || null;
  }

  adminAppSafeEqual(a, b) {
    const x = String(a || ''), y = String(b || '');
    if (x.length !== y.length) return false;
    let diff = 0;
    for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
    return diff === 0;
  }

  async adminAppSessionOk(request) {
    const header = request.headers.get('Authorization') || '';
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) return false;
    const tokenHash = await sha256Hex(m[1].trim());
    const s = this.sql().exec(
      'SELECT token_hash, expires_at FROM admin_app_sessions WHERE token_hash = ?', tokenHash
    ).toArray()[0];
    if (!s) return false;
    if (s.expires_at <= Date.now()) {
      this.sql().exec('DELETE FROM admin_app_sessions WHERE token_hash = ?', tokenHash);
      return false;
    }
    return true;
  }

  async adminAppIssueSession() {
    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);
    const now = Date.now();
    this.sql().exec('DELETE FROM admin_app_sessions WHERE expires_at <= ?', now);
    this.sql().exec(
      'INSERT INTO admin_app_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)',
      tokenHash, now, now + 12 * 3600 * 1000
    );
    return token;
  }

  // Login throttling: 5 failures inside a 10-minute window lock the
  // key (per-IP + a global key) for 5 minutes.
  adminAppLockedUntil(key) {
    const r = this.sql().exec('SELECT locked_until FROM admin_app_attempts WHERE key = ?', key).toArray()[0];
    return r ? r.locked_until || 0 : 0;
  }

  adminAppRecordFail(key) {
    const now = Date.now();
    const r = this.sql().exec('SELECT * FROM admin_app_attempts WHERE key = ?', key).toArray()[0];
    if (!r || now - r.window_start > 10 * 60 * 1000) {
      this.sql().exec(
        'INSERT OR REPLACE INTO admin_app_attempts (key, count, window_start, locked_until) VALUES (?, 1, ?, 0)',
        key, now
      );
      return;
    }
    const count = r.count + 1;
    if (count >= 5) {
      this.sql().exec(
        'UPDATE admin_app_attempts SET count = 0, window_start = ?, locked_until = ? WHERE key = ?',
        now, now + 5 * 60 * 1000, key
      );
    } else {
      this.sql().exec('UPDATE admin_app_attempts SET count = ? WHERE key = ?', count, key);
    }
  }

  adminAppClearFails(key) {
    this.sql().exec('DELETE FROM admin_app_attempts WHERE key = ?', key);
  }

  // Push segments for the admin app (banned accounts never receive).
  adminSegmentPhones(segment) {
    const now = Date.now();
    const q = (sql, ...a) => this.sql().exec(sql, ...a).toArray().map((r) => r.phone);
    switch (segment) {
      case 'push':
        return q('SELECT DISTINCT a.phone AS phone FROM accounts a JOIN push_subs p ON p.phone = a.phone WHERE a.banned = 0');
      case 'active7':
        return q('SELECT a.phone AS phone FROM accounts a JOIN presence p ON p.phone = a.phone WHERE a.banned = 0 AND p.last_seen >= ?', now - 7 * 86400000);
      case 'inactive7':
        // Build 5 verification gap-fix: a brand-new account has no
        // presence row yet — it must NOT count as "inactive for 7
        // days". Never-seen accounts qualify only once the ACCOUNT
        // itself is 7+ days old.
        return q('SELECT a.phone AS phone FROM accounts a LEFT JOIN presence p ON p.phone = a.phone WHERE a.banned = 0 AND (p.last_seen < ? OR (p.last_seen IS NULL AND a.created_at < ?))', now - 7 * 86400000, now - 7 * 86400000);
      case 'new7':
        return q('SELECT phone FROM accounts WHERE banned = 0 AND created_at >= ?', now - 7 * 86400000);
      case 'division': {
        const season = this.divisionSeasonSync();
        return q('SELECT a.phone AS phone FROM accounts a JOIN division_state d ON d.phone = a.phone WHERE a.banned = 0 AND d.season_id = ?', season.season_id);
      }
      default:
        return q('SELECT phone FROM accounts WHERE banned = 0');
    }
  }

  // Inbox + Web Push fan-out for the admin app. Like notifyUser(),
  // plus the optional image (stored in the inbox row's meta and sent
  // in the push payload; the game SW displays it once it reads the
  // field — see the admin-app report's hook list).
  async adminNotifyPhones(phones, note) {
    const title = String(note.title || '').slice(0, 80);
    const body = String(note.body || '').slice(0, 500);
    const imageUrl = String(note.imageUrl || '').slice(0, 500);
    let stored = 0, pushAttempted = 0, pushOk = 0;
    for (const phone of phones) {
      const ins = this.sql().exec(
        'INSERT INTO notifications (target_phone, title, body, kind, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        phone, title, body, 'notice', imageUrl ? JSON.stringify({ image: imageUrl }) : null, Date.now()
      );
      stored++;
      const notifId = ins && typeof ins.lastRowId === 'number' ? ins.lastRowId : null;
      const subs = this.sql().exec('SELECT * FROM push_subs WHERE phone = ?', phone).toArray();
      let ok = 0;
      await Promise.allSettled(subs.map(async (s) => {
        let keys = null;
        try { keys = JSON.parse(s.keys_json); } catch { keys = null; }
        if (!keys) return;
        const payload = { title, body, url: '/' };
        if (imageUrl) payload.image = imageUrl;
        const status = await sendPush(this.env, { endpoint: s.endpoint, keys }, payload);
        if (status >= 200 && status < 300) ok++;
        if (status === 404 || status === 410) {
          this.sql().exec('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint);
        }
      }));
      pushAttempted += subs.length;
      pushOk += ok;
      if (notifId) {
        this.sql().exec('UPDATE notifications SET push_attempted = ?, push_ok = ? WHERE id = ?', subs.length, ok, notifId);
      }
    }
    return { stored, pushAttempted, pushOk };
  }

  // Scheduled notifications: delivered by the DO alarm; also drained
  // lazily whenever the admin app is used, so a missed alarm can
  // never strand a due send for long.
  armAdminNotifyAlarm() {
    try {
      const r = this.sql().exec(
        "SELECT MIN(send_at) AS m FROM admin_app_notifications WHERE status = 'scheduled'"
      ).toArray()[0];
      if (r && r.m) this.ctx.storage.setAlarm(Math.max(r.m, Date.now() + 1000));
    } catch { /* best-effort — lazy draining covers admin reads */ }
  }

  async processDueAdminNotifications() {
    const due = this.sql().exec(
      "SELECT * FROM admin_app_notifications WHERE status = 'scheduled' AND send_at <= ? ORDER BY send_at ASC LIMIT 20",
      Date.now()
    ).toArray();
    for (const row of due) {
      const claim = this.sql().exec(
        "UPDATE admin_app_notifications SET status = 'sending' WHERE id = ? AND status = 'scheduled'", row.id
      );
      if (!claim || claim.rowsWritten === 0) continue; // another processor took it
      const phones = this.adminSegmentPhones(row.segment);
      const res = await this.adminNotifyPhones(phones, { title: row.title, body: row.body, imageUrl: row.image_url });
      this.sql().exec(
        "UPDATE admin_app_notifications SET status = 'sent', sent_at = ?, result = ? WHERE id = ?",
        Date.now(), JSON.stringify({ recipients: phones.length, ...res }), row.id
      );
    }
    if (due.length) this.armAdminNotifyAlarm();
  }

  async alarm() {
    await this.processDueAdminNotifications();
    this.armAdminNotifyAlarm();
  }

  adminStakeTiers() {
    try {
      const t = JSON.parse(this.getSetting('stake_tiers') || 'null');
      if (Array.isArray(t) && t.length && t.every((n) => Number.isSafeInteger(n) && n > 0)) return t;
    } catch { /* fall through to defaults */ }
    return ADMIN_APP_STAKE_DEFAULTS.slice();
  }

  // The admin app's whole API surface, under /api/admin/app/*.
  async adminAppRoute(request, url, path, method) {
    const sub = path.slice('/api/admin/app'.length);

    // ---------------------------------------------------------- auth (public)
    if (sub === '/auth/state' && method === 'GET') {
      return json({ setupDone: !!this.adminAppAuthRow() });
    }
    if (sub === '/auth/setup' && method === 'POST') {
      if (this.adminAppAuthRow()) return json({ error: 'পাস আগেই তৈরি করা আছে — লগইন করুন' }, 409);
      const body = await this.readBody(request);
      const pass = String((body && body.pass) || '');
      if (pass.length < 8) return json({ error: 'সিকিউরিটি পাস কমপক্ষে ৮ অক্ষরের হতে হবে' }, 400);
      const salt = randomHex(16);
      const passHash = await hashPassword(pass, salt);
      this.sql().exec(
        'INSERT INTO admin_app_auth (id, pass_hash, salt, updated_at) VALUES (1, ?, ?, ?)',
        passHash, salt, Date.now()
      );
      const token = await this.adminAppIssueSession();
      this.audit('admin-app', 'app-setup', null, 'security pass created');
      return json({ ok: true, token });
    }
    if (sub === '/auth/login' && method === 'POST') {
      const row = this.adminAppAuthRow();
      if (!row) return json({ error: 'আগে সিকিউরিটি পাস তৈরি করুন' }, 400);
      const ip = request.headers.get('cf-connecting-ip') || 'local';
      const keys = ['ip:' + ip, 'global'];
      for (const k of keys) {
        const lu = this.adminAppLockedUntil(k);
        if (lu > Date.now()) {
          return json({ error: 'অনেকবার ভুল চেষ্টা হয়েছে — কিছুক্ষণ পর আবার চেষ্টা করুন', lockedUntil: lu }, 429);
        }
      }
      const body = await this.readBody(request);
      const pass = String((body && body.pass) || '');
      const candidate = await hashPassword(pass, row.salt);
      if (!this.adminAppSafeEqual(candidate, row.pass_hash)) {
        for (const k of keys) this.adminAppRecordFail(k);
        return json({ error: 'সিকিউরিটি পাস মিলছে না' }, 401);
      }
      for (const k of keys) this.adminAppClearFails(k);
      const token = await this.adminAppIssueSession();
      this.audit('admin-app', 'app-login', null, ip);
      return json({ ok: true, token });
    }

    // ---------------------------------------------------------- session gate
    if (!(await this.adminAppSessionOk(request))) {
      return json({ error: 'অ্যাডমিন লগইন দরকার' }, 401);
    }
    if (sub === '/auth/me' && method === 'GET') return json({ ok: true });
    if (sub === '/auth/logout' && method === 'POST') {
      const header = request.headers.get('Authorization') || '';
      const m = header.match(/^Bearer\s+(.+)$/i);
      if (m) {
        const tokenHash = await sha256Hex(m[1].trim());
        this.sql().exec('DELETE FROM admin_app_sessions WHERE token_hash = ?', tokenHash);
      }
      return json({ ok: true });
    }
    if (sub === '/auth/change-pass' && method === 'POST') {
      const body = await this.readBody(request);
      const row = this.adminAppAuthRow();
      const current = String((body && body.currentPass) || '');
      const next = String((body && body.newPass) || '');
      if (next.length < 8) return json({ error: 'নতুন পাস কমপক্ষে ৮ অক্ষরের হতে হবে' }, 400);
      const candidate = await hashPassword(current, row.salt);
      if (!this.adminAppSafeEqual(candidate, row.pass_hash)) {
        return json({ error: 'বর্তমান পাস মিলছে না' }, 401);
      }
      const salt = randomHex(16);
      const passHash = await hashPassword(next, salt);
      this.sql().exec('UPDATE admin_app_auth SET pass_hash = ?, salt = ?, updated_at = ? WHERE id = 1', passHash, salt, Date.now());
      this.sql().exec('DELETE FROM admin_app_sessions'); // every old session dies
      const token = await this.adminAppIssueSession();
      this.audit('admin-app', 'app-change-pass', null, 'all sessions revoked');
      return json({ ok: true, token });
    }

    // ---------------------------------------------------------- dashboard
    if (sub === '/dashboard' && method === 'GET') {
      await this.processDueAdminNotifications();
      const one = (q, ...a) => this.sql().exec(q, ...a).toArray()[0] || {};
      const metaVal = (key) => {
        const r = this.sql().exec('SELECT value FROM meta WHERE key = ?', key).toArray()[0];
        return r ? Number(r.value) || 0 : 0;
      };
      const eco = one('SELECT COALESCE(SUM(coins), 0) AS coins, COALESCE(SUM(coins_won), 0) AS won, COALESCE(SUM(matches), 0) AS played FROM accounts');
      const season = this.divisionSeasonSync();
      return json({
        totalPlayers: one('SELECT COUNT(*) AS c FROM accounts').c || 0,
        onlineNow: one('SELECT COUNT(*) AS c FROM presence WHERE last_seen >= ?', Date.now() - 90000).c || 0,
        matchesToday: metaVal('stats:games:' + dhakaToday()),
        totalMatches: metaVal('stats:totalGames'),
        joinedToday: one('SELECT COUNT(*) AS c FROM accounts WHERE created_at >= ?', dayStartMs(dhakaToday())).c || 0,
        coinEconomy: {
          totalCoins: eco.coins || 0, totalCoinsWon: eco.won || 0,
          totalMatchesPlayed: eco.played || 0,
          pushUsers: one('SELECT COUNT(DISTINCT phone) AS c FROM push_subs').c || 0,
        },
        activeRooms: one('SELECT COUNT(*) AS c FROM rooms WHERE updated_at > ?', Date.now() - 10 * 60 * 1000).c || 0,
        pendingRecovery: one("SELECT COUNT(*) AS c FROM recovery_requests WHERE status = 'pending'").c || 0,
        pendingReports: one("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'").c || 0,
        openTickets: one("SELECT COUNT(*) AS c FROM support_tickets WHERE status = 'open'").c || 0,
        divisionSeason: {
          id: season.season_id, startsAt: season.starts_at, endsAt: season.ends_at,
          players: one('SELECT COUNT(*) AS c FROM division_state WHERE season_id = ?', season.season_id).c || 0,
        },
        announcementActive: !!this.popupAnnouncement().active,
      });
    }

    // ---------------------------------------------------------- players
    if (sub === '/players' && method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim();
      let rows;
      if (!q) {
        rows = this.sql().exec('SELECT * FROM accounts ORDER BY created_at DESC LIMIT 50').toArray();
      } else if (/^\d+$/.test(q)) {
        rows = this.sql().exec(
          'SELECT * FROM accounts WHERE player_id = ? OR phone LIKE ? OR name LIKE ? ORDER BY created_at DESC LIMIT 50',
          Number(q), '%' + q + '%', '%' + q + '%'
        ).toArray();
      } else {
        rows = this.sql().exec(
          'SELECT * FROM accounts WHERE name LIKE ? OR phone LIKE ? ORDER BY created_at DESC LIMIT 50',
          '%' + q + '%', '%' + q + '%'
        ).toArray();
      }
      return json({ players: rows.map((r) => ({ ...this.profileOf(r), createdAt: r.created_at })) });
    }

    const detailMatch = sub.match(/^\/players\/(\d{6,15})$/);
    if (detailMatch && method === 'GET') {
      const target = this.accountByPhone(detailMatch[1]);
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const history = this.sql().exec(
        'SELECT mode, won, coins_delta, opponents, created_at FROM match_history WHERE phone = ? ORDER BY id DESC LIMIT 20',
        target.phone
      ).toArray().map((h) => {
        let opp = [];
        try { opp = JSON.parse(h.opponents || '[]'); } catch { opp = []; }
        return { mode: h.mode, won: h.won === 1, coinsDelta: h.coins_delta, opponents: opp, createdAt: h.created_at };
      });
      const season = this.divisionSeasonSync();
      const div = this.sql().exec(
        'SELECT * FROM division_state WHERE phone = ? AND season_id = ?', target.phone, season.season_id
      ).toArray()[0];
      const ranked = this.sql().exec(
        'SELECT points, wins, games FROM ranked_seasons WHERE phone = ? AND season = ?',
        target.phone, this.rankedSeasonKey()
      ).toArray()[0];
      const subCount = this.sql().exec('SELECT COUNT(*) AS c FROM push_subs WHERE phone = ?', target.phone).toArray()[0];
      const noteRow = this.sql().exec('SELECT note FROM admin_player_notes WHERE phone = ?', target.phone).toArray()[0];
      const matchLog = this.sql().exec(
        'SELECT mode, won, coins_delta, opponents, created_at FROM match_log WHERE phone = ? ORDER BY id DESC LIMIT 30',
        target.phone
      ).toArray().map((h) => {
        let opp = [];
        try { opp = JSON.parse(h.opponents || '[]'); } catch { opp = []; }
        return { mode: h.mode, won: h.won === 1, coinsDelta: h.coins_delta, opponents: opp, createdAt: h.created_at };
      });
      return json({
        player: {
          ...this.profileOf(target), createdAt: target.created_at,
          warnings: this.counterGet(target.phone, 'admin_warnings'),
          vipManual: target.vip_manual === 1,
          vipStat: (target.wins || 0) >= 150 || (target.total_login_days || 0) >= 30,
          adminNote: noteRow ? noteRow.note : '',
          pushSubscribed: !!(subCount && subCount.c > 0),
          division: div ? { division: div.division, points: div.points, matchesPlayed: div.matches_played, rating: div.rating } : null,
          ranked: ranked ? { points: ranked.points, wins: ranked.wins, games: ranked.games, season: this.rankedSeasonKey() } : null,
        },
        history,
        matchLog,
      });
    }

    if (sub === '/players/coins' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const amount = clampInt(body.amount, -1000000000000, 1000000000000, 0);
      if (!amount) return json({ error: 'কয়েনের পরিমাণ দিন' }, 400);
      const reason = String(body.reason || '').trim().slice(0, 120);
      if (!reason) return json({ error: 'কারণ লিখুন — কারণ ছাড়া কয়েন বদলানো যাবে না' }, 400);
      const coins = Math.max(0, target.coins + amount);
      this.sql().exec('UPDATE accounts SET coins = ? WHERE phone = ?', coins, target.phone);
      if (amount > 0) this.counterAdd(target.phone, 'coins_earned', amount);
      this.audit('admin-app', 'app-adjust-coins', target.phone,
        (amount >= 0 ? '+' : '') + amount + ' -> ' + coins + ' | ' + reason);
      return json({ ok: true, coins });
    }

    if (sub === '/players/ban' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const banned = body.banned ? 1 : 0;
      this.sql().exec('UPDATE accounts SET banned = ? WHERE phone = ?', banned, target.phone);
      if (banned) this.sql().exec('DELETE FROM sessions WHERE phone = ?', target.phone);
      this.audit('admin-app', banned ? 'app-ban' : 'app-unban', target.phone, target.name);
      return json({ ok: true, banned: !!banned });
    }

    if (sub === '/players/warn' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const message = String((body && body.message) || '').trim().slice(0, 300);
      if (!message) return json({ error: 'সতর্কবার্তা লিখুন' }, 400);
      const count = this.counterAdd(target.phone, 'admin_warnings', 1);
      await this.notifyUser(target.phone, '⚠️ সতর্কবার্তা', message, 'notice', null);
      this.audit('admin-app', 'app-warn', target.phone, '#' + count + ' ' + message.slice(0, 100));
      return json({ ok: true, warnings: count });
    }

    // ---------------------------------------------------------- fullscreen announcement
    if (sub === '/announcement' && method === 'GET') {
      return json(this.popupAnnouncement());
    }
    if (sub === '/announcement' && method === 'POST') {
      const body = await this.readBody(request);
      const title = String((body && body.title) || '').trim().slice(0, 80);
      const text = String((body && body.body) || '').trim().slice(0, 500);
      if (!title || !text) return json({ error: 'শিরোনাম ও লেখা দুটোই লাগবে' }, 400);
      const publishedAt = Date.now();
      this.setPopupAnnouncement({ active: true, title, body: text, publishedAt });
      this.audit('admin-app', 'app-announcement-publish', null, title);
      const rows = this.sql().exec('SELECT phone FROM accounts WHERE banned = 0').toArray();
      let delivered = 0;
      for (const r of rows) {
        await this.notifyUser(r.phone, '📣 ' + title, text, 'announcement', null, '/');
        delivered++;
      }
      return json({ ok: true, active: true, title, body: text, publishedAt, delivered });
    }
    if (sub === '/announcement/stop' && method === 'POST') {
      const cur = this.popupAnnouncement();
      this.setPopupAnnouncement({ active: false, title: cur.title, body: cur.body, publishedAt: cur.publishedAt });
      this.audit('admin-app', 'app-announcement-stop', null, cur.title);
      return json({ ok: true, active: false });
    }

    // ---------------------------------------------------------- notifications (send / schedule)
    if (sub === '/notify/send' && method === 'POST') {
      const body = await this.readBody(request);
      const title = String((body && body.title) || '').trim().slice(0, 80);
      const text = String((body && body.body) || '').trim().slice(0, 500);
      if (!title || !text) return json({ error: 'শিরোনাম ও লেখা দুটোই লাগবে' }, 400);
      const segment = ADMIN_APP_SEGMENTS.includes(body && body.segment) ? body.segment : 'all';
      const imageUrl = String((body && body.imageUrl) || '').trim().slice(0, 500);
      const phones = this.adminSegmentPhones(segment);
      const res = await this.adminNotifyPhones(phones, { title, body: text, imageUrl });
      this.audit('admin-app', 'app-notify-send', segment, title + ' -> ' + res.stored + ' inboxes');
      return json({ ok: true, segment, recipients: phones.length, ...res });
    }
    if (sub === '/notify/schedule' && method === 'POST') {
      const body = await this.readBody(request);
      const title = String((body && body.title) || '').trim().slice(0, 80);
      const text = String((body && body.body) || '').trim().slice(0, 500);
      if (!title || !text) return json({ error: 'শিরোনাম ও লেখা দুটোই লাগবে' }, 400);
      const segment = ADMIN_APP_SEGMENTS.includes(body && body.segment) ? body.segment : 'all';
      const imageUrl = String((body && body.imageUrl) || '').trim().slice(0, 500);
      const sendAt = Math.floor(Number(body && body.sendAt));
      if (!Number.isFinite(sendAt) || sendAt < Date.now() + 30000) {
        return json({ error: 'সময় অন্তত ৩০ সেকেন্ড পরে হতে হবে' }, 400);
      }
      if (sendAt > Date.now() + 90 * 86400000) return json({ error: 'সময় ৯০ দিনের বেশি পরে নয়' }, 400);
      this.sql().exec(
        `INSERT INTO admin_app_notifications (title, body, image_url, segment, send_at, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'scheduled', ?)`,
        title, text, imageUrl, segment, sendAt, Date.now()
      );
      const newRow = this.sql().exec('SELECT id FROM admin_app_notifications ORDER BY id DESC LIMIT 1').toArray()[0];
      this.armAdminNotifyAlarm();
      this.audit('admin-app', 'app-notify-schedule', segment, title + ' @ ' + new Date(sendAt).toISOString());
      return json({ ok: true, id: newRow ? newRow.id : null, sendAt });
    }
    if (sub === '/notify/scheduled' && method === 'GET') {
      await this.processDueAdminNotifications();
      const rows = this.sql().exec('SELECT * FROM admin_app_notifications ORDER BY id DESC LIMIT 50').toArray();
      return json({
        notifications: rows.map((r) => ({
          id: r.id, title: r.title, body: r.body, imageUrl: r.image_url, segment: r.segment,
          sendAt: r.send_at, status: r.status, result: r.result, createdAt: r.created_at, sentAt: r.sent_at,
        })),
      });
    }
    if (sub === '/notify/cancel' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const row = this.sql().exec('SELECT * FROM admin_app_notifications WHERE id = ?', id).toArray()[0];
      if (!row) return json({ error: 'পাওয়া যায়নি' }, 404);
      if (row.status !== 'scheduled') return json({ error: 'এটা আর বাতিল করা যাবে না' }, 400);
      this.sql().exec("UPDATE admin_app_notifications SET status = 'cancelled' WHERE id = ?", id);
      this.armAdminNotifyAlarm();
      this.audit('admin-app', 'app-notify-cancel', String(id), row.title);
      return json({ ok: true });
    }

    // ---------------------------------------------------------- events + switches
    if (sub === '/events' && method === 'GET') {
      const rows = this.sql().exec('SELECT * FROM admin_events ORDER BY id DESC LIMIT 50').toArray();
      return json({
        events: rows.map((r) => ({
          id: r.id, name: r.name, kind: r.kind, note: r.note,
          startsAt: r.starts_at, endsAt: r.ends_at, active: r.active === 1, createdAt: r.created_at,
        })),
      });
    }
    if (sub === '/events' && method === 'POST') {
      const body = await this.readBody(request);
      const name = String((body && body.name) || '').trim().slice(0, 60);
      if (!name) return json({ error: 'ইভেন্টের নাম লিখুন' }, 400);
      const kind = ['festival', 'limited', 'custom'].includes(body && body.kind) ? body.kind : 'custom';
      const note = String((body && body.note) || '').trim().slice(0, 300);
      const startsAt = Math.floor(Number(body && body.startsAt)) || Date.now();
      const endsAt = Math.floor(Number(body && body.endsAt)) || 0;
      this.sql().exec(
        'INSERT INTO admin_events (name, kind, note, starts_at, ends_at, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
        name, kind, note, startsAt, endsAt, Date.now()
      );
      const newEv = this.sql().exec('SELECT id FROM admin_events ORDER BY id DESC LIMIT 1').toArray()[0];
      const id = newEv ? newEv.id : null;
      this.audit('admin-app', 'app-event-create', String(id), name + ' (' + kind + ')');
      return json({ ok: true, id });
    }
    if (sub === '/events/toggle' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const row = this.sql().exec('SELECT * FROM admin_events WHERE id = ?', id).toArray()[0];
      if (!row) return json({ error: 'পাওয়া যায়নি' }, 404);
      const active = body.active ? 1 : 0;
      this.sql().exec('UPDATE admin_events SET active = ? WHERE id = ?', active, id);
      this.audit('admin-app', active ? 'app-event-on' : 'app-event-off', String(id), row.name);
      return json({ ok: true, active: !!active });
    }
    if (sub === '/events/delete' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const row = this.sql().exec('SELECT * FROM admin_events WHERE id = ?', id).toArray()[0];
      if (!row) return json({ error: 'পাওয়া যায়নি' }, 404);
      this.sql().exec('DELETE FROM admin_events WHERE id = ?', id);
      this.audit('admin-app', 'app-event-delete', String(id), row.name);
      return json({ ok: true });
    }
    if (sub === '/switches' && method === 'GET') {
      return json({
        festivalTable: this.getSetting('festival_table_on') === '1',
        limitedMode: this.getSetting('limited_mode_on') === '1',
      });
    }
    if (sub === '/switches' && method === 'POST') {
      const body = await this.readBody(request);
      const changes = [];
      if (body && body.festivalTable !== undefined) {
        this.setSetting('festival_table_on', body.festivalTable ? '1' : '0');
        changes.push('festivalTable=' + (body.festivalTable ? 'on' : 'off'));
      }
      if (body && body.limitedMode !== undefined) {
        this.setSetting('limited_mode_on', body.limitedMode ? '1' : '0');
        changes.push('limitedMode=' + (body.limitedMode ? 'on' : 'off'));
      }
      this.audit('admin-app', 'app-switches', null, changes.join(', '));
      return json({
        ok: true,
        festivalTable: this.getSetting('festival_table_on') === '1',
        limitedMode: this.getSetting('limited_mode_on') === '1',
      });
    }

    // ---------------------------------------------------------- division season
    if (sub === '/division' && method === 'GET') {
      const season = this.divisionSeasonSync();
      const top = this.sql().exec(
        `SELECT d.division, d.points, d.rating, d.matches_played, a.name, a.player_id
         FROM division_state d JOIN accounts a ON a.phone = d.phone
         WHERE d.season_id = ?
         ORDER BY d.division ASC,
           CASE WHEN d.division <= 3 THEN COALESCE(d.rating, 1300) ELSE 0 END DESC,
           CASE WHEN d.division >= 4 THEN d.points ELSE 0 END DESC,
           a.player_id ASC LIMIT 10`,
        season.season_id
      ).toArray().map((r) => ({
        name: r.name, playerId: r.player_id, division: r.division,
        points: r.points, rating: r.rating, matchesPlayed: r.matches_played,
      }));
      const players = this.sql().exec(
        'SELECT COUNT(*) AS c FROM division_state WHERE season_id = ?', season.season_id
      ).toArray()[0].c || 0;
      const fin = this.sql().exec(
        "SELECT * FROM division_seasons WHERE status = 'finalized' ORDER BY season_id DESC LIMIT 1"
      ).toArray()[0];
      let lastFinalized = null;
      if (fin) {
        const champs = this.sql().exec(
          `SELECT h.final_rank, h.final_division, h.prize, a.name, a.player_id
           FROM division_history h JOIN accounts a ON a.phone = h.phone
           WHERE h.season_id = ? ORDER BY h.final_rank ASC LIMIT 5`,
          fin.season_id
        ).toArray().map((r) => ({
          rank: r.final_rank, name: r.name, playerId: r.player_id, division: r.final_division, prize: r.prize,
        }));
        lastFinalized = { id: fin.season_id, endsAt: fin.ends_at, champions: champs };
      }
      return json({
        season: { id: season.season_id, startsAt: season.starts_at, endsAt: season.ends_at, status: season.status },
        players, top, lastFinalized,
      });
    }
    if (sub === '/division/end' && method === 'POST') {
      const season = this.divisionSeasonSync();
      // Force the open season to end NOW; ensureDivisionSeason() then
      // runs the exact production rollover (prizes by rank, archive,
      // everyone back to Division 9, next season opens, winners get
      // their inbox + push notice).
      this.sql().exec('UPDATE division_seasons SET ends_at = ? WHERE season_id = ?', Date.now(), season.season_id);
      const current = await this.ensureDivisionSeason();
      this.audit('admin-app', 'app-division-end', String(season.season_id), 'season ended early from admin app');
      return json({ ok: true, endedSeason: season.season_id, currentSeason: current ? current.season_id : null });
    }

    // ---------------------------------------------------------- live rooms
    if (sub === '/rooms' && method === 'GET') {
      const rows = this.sql().exec(
        'SELECT * FROM rooms WHERE updated_at > ? ORDER BY updated_at DESC LIMIT 100',
        Date.now() - 10 * 60 * 1000
      ).toArray();
      return json({
        rooms: rows.map((r) => ({
          code: r.code, mode: r.mode, hostName: r.host_name,
          seats: r.seats, phase: r.phase, updatedAt: r.updated_at,
        })),
      });
    }
    if (sub === '/rooms/close' && method === 'POST') {
      const body = await this.readBody(request);
      const code = String((body && body.code) || '').toUpperCase();
      if (!code) return json({ error: 'রুম কোড লাগবে' }, 400);
      const stub = this.env.GAME_ROOM.get(this.env.GAME_ROOM.idFromName(code));
      await stub.fetch('https://room.internal/admin-close', { method: 'POST' }).catch(() => null);
      this.sql().exec('DELETE FROM rooms WHERE code = ?', code);
      this.audit('admin-app', 'app-room-close', code, null);
      return json({ ok: true });
    }

    // ---------------------------------------------------------- stake tiers
    if (sub === '/stakes' && method === 'GET') {
      return json({ tiers: this.adminStakeTiers(), defaults: ADMIN_APP_STAKE_DEFAULTS });
    }
    if (sub === '/stakes' && method === 'POST') {
      const body = await this.readBody(request);
      const raw = body && Array.isArray(body.tiers) ? body.tiers : null;
      if (!raw || raw.length < 1 || raw.length > 12) return json({ error: '১–১২টা স্টেক ধাপ দিন' }, 400);
      const tiers = [...new Set(raw.map((n) => Math.floor(Number(n))))].sort((a, b) => a - b);
      if (tiers.some((n) => !Number.isSafeInteger(n) || n <= 0)) {
        return json({ error: 'সব স্টেক ধনাত্মক সংখ্যা হতে হবে' }, 400);
      }
      this.setSetting('stake_tiers', JSON.stringify(tiers));
      this.audit('admin-app', 'app-stakes', null, tiers.join(', '));
      return json({ ok: true, tiers });
    }

    // ---------------------------------------------------------- shop REMOVED (v5.26.7)
    // The coin shop is gone (owner 2026-11-27). The catalog list and
    // the item save answer 410 directly. The delete handler below is
    // kept VERBATIM (its tail is the anchor for the refund migration's
    // accounts.js hunk — lag-refund-migration.diff adds the
    // /shop-refund/preview + /run bridge routes right after it); the
    // refusal itself lives in the deleteShopItem core (src/shop-api.js),
    // mapped to 410 here. No path — player or admin — can buy, grant,
    // or equip a shop item. Admin coin grant/deduct lives elsewhere.
    if (sub === '/shop' && method === 'GET') {
      return json({ error: 'shop_removed' }, 410);
    }
    if (sub === '/shop/save' && method === 'POST') {
      return json({ error: 'shop_removed' }, 410);
    }
    if (sub === '/shop/delete' && method === 'POST') {
      const body = await this.readBody(request);
      const r = deleteShopItem(this, body && body.key);
      if (!r.ok) return json({ error: r.error }, r.error === 'shop_removed' ? 410 : r.error === 'Item not found' ? 404 : 400);
      this.audit('admin-app', 'shop.delete', r.key, '');
      return json({ ok: true, key: r.key });
    }

    // ---------------------------------------------------------- shop refund (v5.26.7)
    // One-time migration for the shop removal (owner decision
    // 2026-11-27 16:39): every player who bought shop items gets the
    // coins back IN FULL. Same admin-app security-pass gate as the
    // backfill above. GET preview = BOTH price bases side by side
    // (live vs seed — the owner picks the basis from these numbers;
    // writes nothing). POST run applies ONE basis and returns the
    // verification output (per-player rows + audit) in the same call.
    // Re-running is safe: already-refunded players are skipped and
    // pay 0, even under a different priceBasis (the claim row records
    // which basis paid). Full rules in src/shop-api.js (runShopRefund).
    // POST body: { dryRun?: bool, priceBasis?: 'live'|'seed',
    // bundlePolicy?: 'bundle-once'|'per-row' } — defaults live +
    // bundle-once. DO NOT run apply mode without the owner's
    // confirmed priceBasis.
    if (sub === '/shop-refund/preview' && method === 'GET') {
      const bundlePolicy = url.searchParams.get('bundlePolicy');
      return json(previewShopRefund(this, bundlePolicy ? { bundlePolicy } : {}));
    }
    if (sub === '/shop-refund/run' && method === 'POST') {
      const body = await this.readBody(request);
      const priceBasis = body && body.priceBasis != null ? String(body.priceBasis) : 'live';
      const bundlePolicy = body && body.bundlePolicy != null ? String(body.bundlePolicy) : 'bundle-once';
      if (priceBasis !== 'live' && priceBasis !== 'seed') {
        return json({ error: "priceBasis must be 'live' or 'seed'" }, 400);
      }
      if (bundlePolicy !== 'bundle-once' && bundlePolicy !== 'per-row') {
        return json({ error: "bundlePolicy must be 'bundle-once' or 'per-row'" }, 400);
      }
      return json(runShopRefund(this, {
        dryRun: !!(body && body.dryRun),
        priceBasis: normalizePriceBasis(priceBasis),
        bundlePolicy: normalizeBundlePolicy(bundlePolicy),
      }));
    }

    // ---------------------------------------------------------- ranked season reset
    if (sub === '/ranked' && method === 'GET') {
      const season = this.rankedSeasonKey();
      const players = this.sql().exec(
        'SELECT COUNT(*) AS c FROM ranked_seasons WHERE season = ?', season
      ).toArray()[0].c || 0;
      let lastReset = null;
      try { lastReset = JSON.parse(this.getSetting('ranked_last_reset') || 'null'); } catch { lastReset = null; }
      return json({ season, players, lastReset });
    }
    if (sub === '/ranked/reset' && method === 'POST') {
      const season = this.rankedSeasonKey();
      const rows = this.sql().exec('SELECT * FROM ranked_seasons WHERE season = ?', season).toArray();
      for (const r of rows) {
        this.sql().exec(
          'INSERT INTO ranked_season_archive (phone, season, points, wins, games, archived_at) VALUES (?, ?, ?, ?, ?, ?)',
          r.phone, season, r.points || 0, r.wins || 0, r.games || 0, Date.now()
        );
      }
      this.sql().exec('DELETE FROM ranked_seasons WHERE season = ?', season);
      // Tier rewards are claimed per season key — a reset re-opens them.
      this.sql().exec('DELETE FROM reward_claims WHERE claim_key LIKE ?', 'tier:' + season + ':%');
      this.setSetting('ranked_last_reset', JSON.stringify({ season, at: Date.now(), archived: rows.length }));
      this.audit('admin-app', 'app-ranked-reset', season, rows.length + ' players archived');
      return json({ ok: true, season, archived: rows.length });
    }

    // ---------------------------------------------------------- user export
    if (sub === '/export/users' && method === 'GET') {
      const format = url.searchParams.get('format') === 'json' ? 'json' : 'csv';
      const rows = this.sql().exec(
        'SELECT player_id, name, phone, coins, matches, wins, coins_won, banned, created_at FROM accounts ORDER BY player_id ASC'
      ).toArray();
      this.audit('admin-app', 'app-export-users', format, rows.length + ' users');
      const mapped = rows.map((r) => ({
        playerId: r.player_id, name: r.name, phone: r.phone, coins: r.coins,
        matches: r.matches, wins: r.wins, coinsWon: r.coins_won,
        banned: r.banned === 1, joined: new Date(r.created_at || 0).toISOString(),
      }));
      if (format === 'json') {
        return new Response(JSON.stringify(mapped, null, 2), {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="uno-users.json"',
            'Cache-Control': 'no-store',
          },
        });
      }
      const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      const lines = ['playerId,name,phone,coins,matches,wins,coinsWon,banned,joined'];
      for (const u of mapped) {
        lines.push([u.playerId, esc(u.name), u.phone, u.coins, u.matches, u.wins, u.coinsWon, u.banned ? 1 : 0, u.joined].join(','));
      }
      return new Response(lines.join('\n') + '\n', {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="uno-users.csv"',
          'Cache-Control': 'no-store',
        },
      });
    }

    // ---------------------------------------------------------- recovery approvals
    if (sub === '/recovery' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT r.*, a.name, a.player_id FROM recovery_requests r
         LEFT JOIN accounts a ON a.phone = r.phone
         ORDER BY (r.status = 'pending') DESC, r.id DESC LIMIT 50`
      ).toArray();
      return json({
        requests: rows.map((r) => ({
          id: r.id, phone: r.phone, note: r.note, status: r.status,
          createdAt: r.created_at, decidedAt: r.decided_at,
          player: r.player_id ? { playerId: r.player_id, name: r.name } : null,
        })),
      });
    }
    if (sub === '/recovery/decide' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const row = this.sql().exec('SELECT * FROM recovery_requests WHERE id = ?', id).toArray()[0];
      if (!row) return json({ error: 'অনুরোধ পাওয়া যায়নি' }, 404);
      if (row.status !== 'pending') return json({ error: 'এটার সিদ্ধান্ত আগেই হয়েছে' }, 409);
      const target = this.accountByPhone(row.phone);
      if (!target) return json({ error: 'এই ফোনে কোনো অ্যাকাউন্ট নেই' }, 404);
      if (body.approve) {
        const newPassword = String(body.newPassword || '');
        if (newPassword.length < 6) return json({ error: 'নতুন পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে' }, 400);
        const salt = randomHex(16);
        const passHash = await hashPassword(newPassword, salt);
        this.sql().exec('UPDATE accounts SET pass_hash = ?, salt = ? WHERE phone = ?', passHash, salt, target.phone);
        this.sql().exec('DELETE FROM sessions WHERE phone = ?', target.phone);
        this.sql().exec("UPDATE recovery_requests SET status = 'approved', decided_at = ? WHERE id = ?", Date.now(), id);
        await this.notifyUser(target.phone, '✅ অ্যাকাউন্ট রিকভারি অনুমোদিত',
          'আপনার অ্যাকাউন্ট ফিরিয়ে দেওয়া হয়েছে। অ্যাডমিনের দেওয়া নতুন পাসওয়ার্ড দিয়ে লগইন করুন।', 'notice', null);
        this.audit('admin-app', 'app-recovery-approve', target.phone, 'request #' + id);
        return json({ ok: true, status: 'approved' });
      }
      this.sql().exec("UPDATE recovery_requests SET status = 'rejected', decided_at = ? WHERE id = ?", Date.now(), id);
      await this.notifyUser(target.phone, 'অ্যাকাউন্ট রিকভারি',
        'দুঃখিত, আপনার রিকভারি অনুরোধটি অনুমোদিত হয়নি। বিস্তারিত জানতে অ্যাডমিনের সঙ্গে যোগাযোগ করুন।', 'notice', null);
      this.audit('admin-app', 'app-recovery-reject', target.phone, 'request #' + id);
      return json({ ok: true, status: 'rejected' });
    }

    // ---------------------------------------------------------- audit log
    if (sub === '/audit' && method === 'GET') {
      const rows = this.sql().exec('SELECT * FROM admin_audit ORDER BY id DESC LIMIT 100').toArray();
      return json({
        audit: rows.map((r) => ({
          id: r.id, admin: r.admin_phone, action: r.action,
          target: r.target, detail: r.detail, createdAt: r.created_at,
        })),
      });
    }

    // ==========================================================
    // Admin rebuild (2026-11-24, "গোল্ডেন ভল্ট" + full expansion):
    // reports/charts, leaderboard control, match log, transactions,
    // moderation (reports/chat/clans), tournaments, promo, grant-all,
    // settings/maintenance, support, and the sweep of everything the
    // old in-game admin (ADMIN_PHONE) could do that this panel could
    // not. Same auth gate + audit discipline as everything above.
    // ==========================================================

    // ---------------------------------------------------------- reports + charts
    if (sub === '/reports' && method === 'GET') {
      const daysWanted = clampInt(url.searchParams.get('days'), 1, 31, 14);
      const metaVal = (key) => {
        const r = this.sql().exec('SELECT value FROM meta WHERE key = ?', key).toArray()[0];
        return r ? Number(r.value) || 0 : 0;
      };
      const days = [];
      let sumSignups = 0, sumMatches = 0, sumIn = 0, sumOut = 0;
      for (let i = daysWanted - 1; i >= 0; i--) {
        const d = new Date(Date.now() + 6 * 3600000 - i * 86400000).toISOString().slice(0, 10);
        const start = dayStartMs(d);
        const end = start + 86400000;
        const signups = this.sql().exec('SELECT COUNT(*) AS c FROM accounts WHERE created_at >= ? AND created_at < ?', start, end).toArray()[0].c || 0;
        const flow = this.sql().exec(
          `SELECT COALESCE(SUM(CASE WHEN coins_delta > 0 THEN coins_delta ELSE 0 END), 0) AS cin,
                  COALESCE(SUM(CASE WHEN coins_delta < 0 THEN -coins_delta ELSE 0 END), 0) AS cout
           FROM match_log WHERE created_at >= ? AND created_at < ?`, start, end
        ).toArray()[0] || {};
        const row = {
          date: d, signups, matches: metaVal('stats:games:' + d),
          coinsIn: flow.cin || 0, coinsOut: flow.cout || 0,
        };
        sumSignups += row.signups; sumMatches += row.matches; sumIn += row.coinsIn; sumOut += row.coinsOut;
        days.push(row);
      }
      // Player growth: cumulative accounts at each day end (30 days).
      const growth = [];
      let running = this.sql().exec('SELECT COUNT(*) AS c FROM accounts WHERE created_at < ?', dayStartMs(days[0].date)).toArray()[0].c || 0;
      for (const row of days) { running += row.signups; growth.push({ date: row.date, total: running }); }
      const eco = this.sql().exec('SELECT COALESCE(SUM(coins), 0) AS coins, COALESCE(SUM(coins_won), 0) AS won FROM accounts').toArray()[0] || {};
      return json({
        days, growth,
        totals: { signups: sumSignups, matches: sumMatches, coinsIn: sumIn, coinsOut: sumOut },
        economy: { totalCoins: eco.coins || 0, totalCoinsWon: eco.won || 0 },
      });
    }

    // ---------------------------------------------------------- recent signups
    if (sub === '/signups' && method === 'GET') {
      const rows = this.sql().exec('SELECT * FROM accounts ORDER BY created_at DESC LIMIT 50').toArray();
      const today = this.sql().exec('SELECT COUNT(*) AS c FROM accounts WHERE created_at >= ?', dayStartMs(dhakaToday())).toArray()[0].c || 0;
      return json({ today, players: rows.map((r) => ({ ...this.profileOf(r), createdAt: r.created_at })) });
    }

    // ---------------------------------------------------------- top gainers (anti-cheat glance)
    if (sub === '/gainers' && method === 'GET') {
      const shape = (rows) => rows.map((r) => ({ phone: r.phone, playerId: r.player_id, name: r.name, amount: r.amount || 0 }));
      const dayAgo = Date.now() - 86400000;
      const today = this.sql().exec(
        `SELECT m.phone, a.player_id, a.name, SUM(m.coins_delta) AS amount
         FROM match_log m JOIN accounts a ON a.phone = m.phone
         WHERE m.created_at >= ? AND m.coins_delta > 0
         GROUP BY m.phone ORDER BY amount DESC LIMIT 20`, dayAgo
      ).toArray();
      const week = this.sql().exec(
        `SELECT w.phone, a.player_id, a.name, w.coins AS amount
         FROM weekly_stats w JOIN accounts a ON a.phone = w.phone
         WHERE w.week = ? AND w.coins > 0 ORDER BY w.coins DESC LIMIT 20`, dhakaWeekMonday(0)
      ).toArray();
      const allTime = this.sql().exec(
        `SELECT c.phone, a.player_id, a.name, c.value AS amount
         FROM counters c JOIN accounts a ON a.phone = c.phone
         WHERE c.key = 'coins_earned' AND c.value > 0 ORDER BY c.value DESC LIMIT 20`
      ).toArray();
      return json({ today: shape(today), week: shape(week), weekKey: dhakaWeekMonday(0), allTime: shape(allTime) });
    }

    // ---------------------------------------------------------- leaderboard control
    if (sub === '/leaderboard' && method === 'GET') {
      const stub = this.env.BOARD.get(this.env.BOARD.idFromName('global'));
      const res = await stub.fetch('https://board.internal/internal/list').catch(() => null);
      const data = res ? await res.json().catch(() => ({ entries: [] })) : { entries: [] };
      const weekRows = this.sql().exec(
        `SELECT a.player_id, a.name, a.avatar, w.wins, w.coins
         FROM weekly_stats w JOIN accounts a ON a.phone = w.phone
         WHERE w.week = ? ORDER BY w.coins DESC, w.wins DESC LIMIT 50`, dhakaWeekMonday(0)
      ).toArray().map((r) => ({ playerId: r.player_id, name: r.name, avatar: r.avatar, wins: r.wins || 0, coinsWon: r.coins || 0 }));
      return json({ allTime: data.entries || [], weekly: { week: dhakaWeekMonday(0), entries: weekRows } });
    }
    if (sub === '/leaderboard/remove' && method === 'POST') {
      const body = await this.readBody(request);
      const playerId = Math.floor(Number(body && body.playerId)) || 0;
      const name = String((body && body.name) || '').trim();
      if (!playerId && !name) return json({ error: 'প্লেয়ার আইডি বা নাম লাগবে' }, 400);
      const stub = this.env.BOARD.get(this.env.BOARD.idFromName('global'));
      await stub.fetch('https://board.internal/internal/remove', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId: playerId || undefined, name: name || undefined }),
      });
      this.audit('admin-app', 'app-leaderboard-remove', playerId ? String(playerId) : name, null);
      return json({ ok: true });
    }
    if (sub === '/leaderboard/reset' && method === 'POST') {
      const stub = this.env.BOARD.get(this.env.BOARD.idFromName('global'));
      await stub.fetch('https://board.internal/internal/reset', { method: 'POST' });
      this.audit('admin-app', 'app-leaderboard-reset', null, 'all-time board wiped');
      return json({ ok: true });
    }

    // ------------------------------------------- leaderboard backfill (Part A)
    // Owner-approved 2026-11-25: correct Tanvir's all-time board row
    // (player 1002) from the all-weeks SUM of weekly_stats. There is
    // no D1 and no other write path for server_coins — this is the
    // only one. Both routes sit behind the admin-app Bearer session
    // (the gate above); nothing here is public.
    if (sub === '/leaderboard/weekly-sum' && method === 'GET') {
      const phone = String(url.searchParams.get('phone') || '').trim();
      if (!phone) return json({ error: 'phone লাগবে' }, 400);
      const acct = this.accountByPhone(phone);
      if (!acct) return json({ error: 'এই ফোনে কোনো অ্যাকাউন্ট নেই' }, 404);
      const weeks = this.sql().exec(
        'SELECT week, wins, coins FROM weekly_stats WHERE phone = ? ORDER BY week', phone
      ).toArray().map((r) => ({ week: r.week, wins: r.wins || 0, coins: r.coins || 0 }));
      const sum = this.sql().exec(
        'SELECT COALESCE(SUM(coins), 0) AS sumCoins, COALESCE(SUM(wins), 0) AS sumWins FROM weekly_stats WHERE phone = ?',
        phone
      ).toArray()[0] || { sumCoins: 0, sumWins: 0 };
      return json({
        phone, playerId: acct.player_id, name: acct.name,
        weeks, sumCoins: sum.sumCoins || 0, sumWins: sum.sumWins || 0,
      });
    }
    if (sub === '/leaderboard/backfill' && method === 'POST') {
      const body = await this.readBody(request);
      const phone = String((body && body.phone) || '').trim();
      if (!phone) return json({ error: 'phone লাগবে' }, 400);
      // Step 1 — the phone on the accounts row for player 1002 must be
      // Tanvir's phone BEFORE the SUM is trusted (Part B step 1).
      const acct = this.accountByPhone(phone);
      if (!acct) return json({ error: 'এই ফোনে কোনো অ্যাকাউন্ট নেই' }, 404);
      const playerId = acct.player_id;
      if (playerId !== BACKFILL_PLAYER_ID) {
        return json({
          decision: 'refuse',
          reason: 'backfill শুধু player ' + BACKFILL_PLAYER_ID + ' (Tanvir)-এর জন্য — এই ফোনের playerId ' + playerId,
          phone, playerId, name: acct.name, sumCoins: null, sumWins: null, delta: null, before: null,
        }, 400);
      }
      // Step 2 — all-weeks SUM (never the current week only, never the
      // GROSS profile coinsWon figure).
      const sum = this.sql().exec(
        'SELECT COALESCE(SUM(coins), 0) AS sumCoins, COALESCE(SUM(wins), 0) AS sumWins FROM weekly_stats WHERE phone = ?',
        phone
      ).toArray()[0] || { sumCoins: 0, sumWins: 0 };
      const sumCoins = sum.sumCoins || 0;
      const sumWins = sum.sumWins || 0;
      // Step 3 — before-split from the board binding.
      const stub = this.env.BOARD.get(this.env.BOARD.idFromName('global'));
      const rowRes = await stub.fetch('https://board.internal/internal/row?playerId=' + playerId).catch(() => null);
      if (!rowRes || !rowRes.ok) return json({ error: 'বোর্ডের row পড়া যায়নি' }, 502);
      const before = await rowRes.json().catch(() => null);
      if (!before || typeof before.serverCoins !== 'number') {
        return json({ error: 'বোর্ডের row পড়া যায়নি' }, 502);
      }
      // Step 4 — the A1 guards, run here too (same numbers). A wrong
      // SUM read can never reach the write.
      // The displayed board total is serverCoins + botCoins, and the
      // botCoins is proven legacy residue (client botDelta coins are
      // always 0 — the same NET is already inside the SUM). So the
      // correction targets server_coins = SUM − botCoins and the
      // applied delta is SUM − serverCoins − botCoins; the displayed
      // total then lands exactly on the SUM (live read 2026-11-25:
      // SUM 13,011,070, before 7,311,070 / 1,100 → delta 5,698,900,
      // displayed 13,011,070, rank 1).
      const targetCoins = sumCoins - (before.botCoins || 0);
      const delta = targetCoins - (before.serverCoins || 0);
      let decision = 'apply';
      let reason = null;
      if (sumCoins === BACKFILL_GROSS_COINS_WON) {
        decision = 'refuse';
        reason = 'SUM ' + sumCoins + ' equals the GROSS profile coinsWon figure — pot shares including the player\'s own stake, NOT net server coins. Re-check the SUM query.';
      } else if (delta === 0) {
        decision = 'noop';
        reason = 'server_coins already equals the SUM — nothing to do';
      } else if (delta < 0) {
        decision = 'refuse';
        reason = 'SUM ' + sumCoins + ' is BELOW the current server_coins ' + before.serverCoins + ' (delta ' + delta + ') — the clamp only ever under-credited, so a lower SUM means a wrong read.';
      } else if (delta < BACKFILL_FLOOR_DELTA) {
        decision = 'refuse';
        reason = 'delta ' + delta + ' is BELOW the certain floor ' + BACKFILL_FLOOR_DELTA + ' — outside the owner-approved range; re-check the SUM with the owner before applying.';
      } else if (delta > BACKFILL_CEILING_DELTA) {
        decision = 'refuse';
        reason = 'delta ' + delta + ' is ABOVE the ceiling ' + BACKFILL_CEILING_DELTA + ' — outside the owner-approved range; re-check the SUM and the ceiling with the owner before applying.';
      }
      const result = {
        decision, reason, phone, playerId, name: acct.name,
        sumCoins, sumWins, delta, targetCoins, before,
      };
      // Step 5 — dryRun writes nothing; apply goes through the board
      // binding (which enforces the same guards a second time), then
      // leaves an audit row.
      if (body && body.dryRun === true) return json(result);
      if (decision !== 'apply') {
        // Apply-mode responses always carry `applied` (false here) so
        // the caller can tell a no-op/refusal from an application
        // without re-reading the board. dryRun responses carry no
        // `applied` field — they are decisions, not applications.
        return json({ ...result, applied: false }, decision === 'refuse' ? 400 : 200);
      }
      const applyRes = await stub.fetch('https://board.internal/internal/backfill', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId, serverCoins: targetCoins }),
      }).catch(() => null);
      if (!applyRes || !applyRes.ok) {
        const err = applyRes ? await applyRes.json().catch(() => ({})) : {};
        return json({
          ...result, decision: 'refuse',
          reason: 'board backfill refused: ' + ((err && err.error) || 'board unreachable'),
          applied: false,
        }, 502);
      }
      const applied = await applyRes.json().catch(() => null);
      this.audit('admin-app', 'app-leaderboard-backfill', String(playerId),
        'server_coins ' + before.serverCoins + ' -> ' + targetCoins + ' (delta +' + delta + ')');
      return json({ ...result, applied });
    }

    // ---------------------------------------------------------- match log viewer
    if (sub === '/matches' && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 1, 200, 100);
      const rows = this.sql().exec(
        `SELECT m.*, a.name, a.player_id FROM match_log m JOIN accounts a ON a.phone = m.phone
         ORDER BY m.id DESC LIMIT ?`, limit
      ).toArray();
      return json({
        matches: rows.map((r) => {
          let opp = [];
          try { opp = JSON.parse(r.opponents || '[]'); } catch { opp = []; }
          return {
            id: r.id, phone: r.phone, playerId: r.player_id, name: r.name,
            mode: r.mode, won: r.won === 1, coinsDelta: r.coins_delta,
            opponents: opp, createdAt: r.created_at,
          };
        }),
      });
    }

    // ---------------------------------------------------------- per-player transactions
    // There is no single coin ledger table; this view is assembled
    // from the tables that DO record movements: player transfers,
    // promo redemptions and this panel's own audit rows.
    const txMatch = sub.match(/^\/players\/(\d{6,15})\/transactions$/);
    if (txMatch && method === 'GET') {
      const target = this.accountByPhone(txMatch[1]);
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const items = [];
      for (const r of this.sql().exec(
        `SELECT t.*, a.name AS other_name FROM transfers t LEFT JOIN accounts a ON a.phone = t.to_phone
         WHERE t.from_phone = ? ORDER BY t.id DESC LIMIT 50`, target.phone).toArray()) {
        items.push({ kind: 'transfer-out', amount: -r.amount, label: 'পাঠিয়েছে → ' + (r.other_name || r.to_phone), createdAt: r.created_at });
      }
      for (const r of this.sql().exec(
        `SELECT t.*, a.name AS other_name FROM transfers t LEFT JOIN accounts a ON a.phone = t.from_phone
         WHERE t.to_phone = ? ORDER BY t.id DESC LIMIT 50`, target.phone).toArray()) {
        items.push({ kind: 'transfer-in', amount: r.amount, label: 'পেয়েছে ← ' + (r.other_name || r.from_phone), createdAt: r.created_at });
      }
      for (const r of this.sql().exec(
        `SELECT pr.created_at, p.amount, p.code FROM promo_redemptions pr JOIN promo_codes p ON p.code = pr.code
         WHERE pr.phone = ? ORDER BY pr.created_at DESC LIMIT 50`, target.phone).toArray()) {
        items.push({ kind: 'promo', amount: r.amount, label: 'প্রোমো কোড ' + r.code, createdAt: r.created_at });
      }
      for (const r of this.sql().exec(
        'SELECT action, detail, created_at FROM admin_audit WHERE target = ? ORDER BY id DESC LIMIT 50', target.phone).toArray()) {
        items.push({ kind: 'admin', amount: null, label: r.action + (r.detail ? ' — ' + r.detail : ''), createdAt: r.created_at });
      }
      items.sort((a, b) => b.createdAt - a.createdAt);
      return json({
        coinsEarnedLifetime: this.counterGet(target.phone, 'coins_earned'),
        transactions: items.slice(0, 100),
      });
    }

    // ---------------------------------------------------------- player power actions (sweep)
    if (sub === '/players/vip' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const vip = body.vip ? 1 : 0;
      this.sql().exec('UPDATE accounts SET vip_manual = ? WHERE phone = ?', vip, target.phone);
      this.audit('admin-app', vip ? 'app-vip-on' : 'app-vip-off', target.phone, target.name);
      return json({ ok: true, vipManual: !!vip, isVip: vip ? true : this.isVipRow({ ...target, vip_manual: 0 }) });
    }
    if (sub === '/players/note' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const note = String((body && body.note) || '').slice(0, 1000);
      this.sql().exec(
        'INSERT INTO admin_player_notes (phone, note, updated_at) VALUES (?, ?, ?) ON CONFLICT(phone) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at',
        target.phone, note, Date.now()
      );
      this.audit('admin-app', 'app-player-note', target.phone, note.slice(0, 100));
      return json({ ok: true });
    }
    if (sub === '/players/mute' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const hours = clampInt(body && body.hours, 0, 24 * 30, 0);
      const until = hours > 0 ? Date.now() + hours * 3600000 : 0;
      this.sql().exec('UPDATE accounts SET muted_until = ? WHERE phone = ?', until, target.phone);
      this.audit('admin-app', hours > 0 ? 'app-mute' : 'app-unmute', target.phone, hours + 'h');
      return json({ ok: true, mutedUntil: until });
    }
    if (sub === '/players/reset-password' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      const newPassword = String((body && body.newPassword) || '');
      if (newPassword.length < 6) return json({ error: 'নতুন পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে' }, 400);
      const salt = randomHex(16);
      const passHash = await hashPassword(newPassword, salt);
      this.sql().exec('UPDATE accounts SET pass_hash = ?, salt = ? WHERE phone = ?', passHash, salt, target.phone);
      this.sql().exec('DELETE FROM sessions WHERE phone = ?', target.phone);
      this.audit('admin-app', 'app-reset-password', target.phone, 'sessions revoked');
      return json({ ok: true });
    }
    if (sub === '/players/delete' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (!target) return json({ error: 'প্লেয়ার পাওয়া যায়নি' }, 404);
      if (this.env.ADMIN_PHONE && target.phone === this.env.ADMIN_PHONE) {
        return json({ error: 'মালিকের অ্যাকাউন্ট মোছা যাবে না' }, 400);
      }
      this.sql().exec('DELETE FROM accounts WHERE phone = ?', target.phone);
      this.sql().exec('DELETE FROM sessions WHERE phone = ?', target.phone);
      this.sql().exec('DELETE FROM push_subs WHERE phone = ?', target.phone);
      this.sql().exec('DELETE FROM notification_reads WHERE phone = ?', target.phone);
      this.audit('admin-app', 'app-delete-user', target.phone, target.name);
      return json({ ok: true });
    }
    if (sub === '/players/grant-all' && method === 'POST') {
      const body = await this.readBody(request);
      const amount = clampInt(body && body.amount, 1, 100000000, 0);
      if (!amount) return json({ error: 'কয়েনের পরিমাণ দিন' }, 400);
      const reason = String((body && body.reason) || '').trim().slice(0, 120);
      if (!reason) return json({ error: 'কারণ লিখুন — কারণ ছাড়া সবাইকে কয়েন দেওয়া যাবে না' }, 400);
      const res = this.sql().exec('UPDATE accounts SET coins = coins + ?', amount);
      const affected = res && typeof res.rowsWritten === 'number' ? res.rowsWritten : 0;
      // Bump the lifetime-earned counter for everyone too. (The DO
      // SQLite rejects INSERT..SELECT..ON CONFLICT DO UPDATE, so:
      // create any missing counter rows at 0, then add in place.)
      this.sql().exec(
        "INSERT OR IGNORE INTO counters (phone, key, value) SELECT phone, 'coins_earned', 0 FROM accounts"
      );
      this.sql().exec(
        "UPDATE counters SET value = value + ? WHERE key = 'coins_earned' AND phone IN (SELECT phone FROM accounts)",
        amount
      );
      this.audit('admin-app', 'app-grant-all', null, '+' + amount + ' to ' + affected + ' players | ' + reason);
      return json({ ok: true, affected });
    }
    if (sub === '/players/deduct-all/preview' && method === 'POST') {
      const body = await this.readBody(request);
      // CRITICAL (v5.26.2): clampInt does NOT reject negatives — it
      // clamps them to 1. Reject 0 / negative / missing / non-numeric /
      // > 100M BEFORE any clamp, or a bad amount silently becomes 1.
      const rawAmount = body ? Number(body.amount) : NaN;
      if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 100000000) {
        return json({ error: 'কয়েনের পরিমাণ দিন' }, 400);
      }
      const amount = clampInt(rawAmount, 1, 100000000, 0);
      const agg = this.sql().exec(
        `SELECT COUNT(*) AS players,
                COALESCE(SUM(min(?, MAX(0, coins))), 0) AS total,
                COALESCE(SUM(CASE WHEN coins <= ? THEN 1 ELSE 0 END), 0) AS floored
         FROM accounts`,
        amount, amount
      ).toArray()[0];
      return json({
        players: Number((agg && agg.players) || 0),
        totalDeducted: Number((agg && agg.total) || 0),
        floored: Number((agg && agg.floored) || 0),
      });
    }
    if (sub === '/players/deduct-all' && method === 'POST') {
      const body = await this.readBody(request);
      // Same pre-clamp rejection as preview (see above): clampInt
      // would silently turn -5000 / 0 into a valid amount of 1.
      const rawAmount = body ? Number(body.amount) : NaN;
      if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 100000000) {
        return json({ error: 'কয়েনের পরিমাণ দিন' }, 400);
      }
      const amount = clampInt(rawAmount, 1, 100000000, 0);
      const reason = String((body && body.reason) || '').trim().slice(0, 120);
      if (!reason) return json({ error: 'কারণ লিখুন — কারণ ছাড়া সবার থেকে কয়েন কাটা যাবে না' }, 400);
      // Pre-UPDATE aggregate for `floored` only: rowsWritten would
      // overcount players already at 0 (they lose nothing but still
      // count as written), and `affected` / `totalDeducted` below are
      // the verified per-player figures (players whose balance
      // actually decreased / Σ verified-applied debits) — equal to the
      // aggregate in this synchronous segment, honest if a guard ever
      // fires. floored uses <= : a balance exactly equal to amount
      // lands at zero too, and zero-balance players count as floored.
      const agg = this.sql().exec(
        `SELECT COALESCE(SUM(CASE WHEN coins <= ? THEN 1 ELSE 0 END), 0) AS floored
         FROM accounts`,
        amount
      ).toArray()[0];
      const floored = Number((agg && agg.floored) || 0);
      // Per-player debit, re-read at execute time, one synchronous
      // segment — NO await inside the loop, so no other request can
      // land between a re-read and its guarded UPDATE. Relative
      // conditional UPDATE + verify-by-re-read (mirror
      // /api/wallet/adjust); a zero-balance player debits 0 and its
      // row is left untouched. coins_earned is NOT touched, and the
      // leaderboard is NOT touched. Exactly ONE audit row, after the
      // loop (admin_audit is unbounded; the UI shows only the newest
      // 100 rows, so one row per player would flush the window).
      const phones = this.sql().exec('SELECT phone FROM accounts').toArray();
      let totalDeducted = 0;
      let affected = 0;
      for (const row of phones) {
        const fresh = this.accountByPhone(row.phone);
        if (!fresh) continue;
        let debit = Math.min(amount, Math.max(0, fresh.coins));
        if (debit <= 0) continue;
        this.sql().exec(
          'UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?',
          debit, row.phone, debit
        );
        let after = this.accountByPhone(row.phone);
        if (!after || after.coins !== fresh.coins - debit) {
          // Guard failure: re-read once, recompute, retry once.
          const fresh2 = this.accountByPhone(row.phone);
          if (!fresh2) continue;
          debit = Math.min(amount, Math.max(0, fresh2.coins));
          if (debit <= 0) continue;
          this.sql().exec(
            'UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?',
            debit, row.phone, debit
          );
          after = this.accountByPhone(row.phone);
          if (!after || after.coins !== fresh2.coins - debit) continue;
        }
        totalDeducted += debit;
        affected++;
      }
      this.audit('admin-app', 'app-deduct-all', null,
        '-' + amount + ' from ' + affected + ' players | total -' + totalDeducted
        + ' | ' + floored + ' hit zero floor | ' + reason);
      return json({ ok: true, affected, totalDeducted, floored });
    }

    // ---------------------------------------------------------- fair-play reports + flags
    if (sub === '/reports/fair' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT r.*, a.name AS reporter_name, a.player_id AS reporter_id,
                b.name AS target_name, b.player_id AS target_id
         FROM reports r LEFT JOIN accounts a ON a.phone = r.reporter_phone
         LEFT JOIN accounts b ON b.phone = r.target_phone
         ORDER BY (r.status = 'open') DESC, r.id DESC LIMIT 50`
      ).toArray();
      const flags = this.sql().exec(
        `SELECT f.*, a.name, a.player_id FROM fair_flags f LEFT JOIN accounts a ON a.phone = f.phone
         ORDER BY f.id DESC LIMIT 50`
      ).toArray();
      const flagCounts = this.sql().exec(
        `SELECT f.phone, a.name, a.player_id, COUNT(*) AS c FROM fair_flags f
         LEFT JOIN accounts a ON a.phone = f.phone GROUP BY f.phone ORDER BY c DESC LIMIT 20`
      ).toArray();
      return json({
        reports: rows.map((r) => ({
          id: r.id, reason: r.reason, detail: r.detail, status: r.status, createdAt: r.created_at,
          reporter: { playerId: r.reporter_id, name: r.reporter_name || '—' },
          target: { playerId: r.target_id, name: r.target_name || '—', phone: r.target_phone },
        })),
        flags: flags.map((r) => ({
          id: r.id, kind: r.kind, detail: r.detail, createdAt: r.created_at,
          player: { playerId: r.player_id, name: r.name || '—', phone: r.phone },
        })),
        flagCounts: flagCounts.map((r) => ({ playerId: r.player_id, name: r.name || '—', phone: r.phone, count: r.c })),
      });
    }
    if (sub === '/reports/action' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const r = this.sql().exec('SELECT * FROM reports WHERE id = ?', id).toArray()[0];
      if (!r) return json({ error: 'রিপোর্ট পাওয়া যায়নি' }, 404);
      if (r.status !== 'open') return json({ error: 'এটার সিদ্ধান্ত আগেই হয়েছে' }, 409);
      const action = String((body && body.action) || '');
      const target = this.accountByPhone(r.target_phone);
      if (action === 'dismiss') {
        this.sql().exec("UPDATE reports SET status = 'dismissed' WHERE id = ?", id);
        this.audit('admin-app', 'app-report-dismiss', r.target_phone, 'report #' + id);
        return json({ ok: true, status: 'dismissed' });
      }
      if (!target) return json({ error: 'অভিযুক্ত প্লেয়ারের অ্যাকাউন্ট নেই' }, 404);
      if (action === 'warn') {
        const count = this.counterAdd(target.phone, 'admin_warnings', 1);
        await this.notifyUser(target.phone, '⚠️ সতর্কবার্তা', 'রিপোর্টের ভিত্তিতে আপনাকে সতর্ক করা হলো — নিয়ম মেনে খেলুন।', 'notice', null);
        this.sql().exec("UPDATE reports SET status = 'actioned' WHERE id = ?", id);
        this.audit('admin-app', 'app-report-warn', target.phone, 'report #' + id + ' warning #' + count);
        return json({ ok: true, status: 'actioned', warnings: count });
      }
      if (action === 'mute') {
        const hours = clampInt(body && body.hours, 1, 24 * 30, 24);
        const until = Date.now() + hours * 3600000;
        this.sql().exec('UPDATE accounts SET muted_until = ? WHERE phone = ?', until, target.phone);
        this.sql().exec("UPDATE reports SET status = 'actioned' WHERE id = ?", id);
        this.audit('admin-app', 'app-report-mute', target.phone, 'report #' + id + ' ' + hours + 'h');
        return json({ ok: true, status: 'actioned', mutedUntil: until });
      }
      if (action === 'ban') {
        this.sql().exec('UPDATE accounts SET banned = 1 WHERE phone = ?', target.phone);
        this.sql().exec('DELETE FROM sessions WHERE phone = ?', target.phone);
        this.sql().exec("UPDATE reports SET status = 'actioned' WHERE id = ?", id);
        this.audit('admin-app', 'app-report-ban', target.phone, 'report #' + id);
        return json({ ok: true, status: 'actioned' });
      }
      return json({ error: 'অজানা অ্যাকশন' }, 400);
    }

    // ---------------------------------------------------------- chat moderation
    if (sub === '/chat' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT g.*, a.player_id FROM global_messages g LEFT JOIN accounts a ON a.phone = g.phone
         ORDER BY g.id DESC LIMIT 100`
      ).toArray();
      return json({
        messages: rows.map((r) => ({
          id: r.id, phone: r.phone, playerId: r.player_id, name: r.name,
          text: r.text, createdAt: r.created_at,
        })),
      });
    }
    if (sub === '/chat/delete' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const row = this.sql().exec('SELECT * FROM global_messages WHERE id = ?', id).toArray()[0];
      if (!row) return json({ error: 'মেসেজ পাওয়া যায়নি' }, 404);
      this.sql().exec('DELETE FROM global_messages WHERE id = ?', id);
      this.audit('admin-app', 'app-chat-delete', row.phone, String(row.text || '').slice(0, 80));
      return json({ ok: true });
    }

    // ---------------------------------------------------------- clans
    if (sub === '/clans' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT c.*, a.name AS leader_name,
                (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id) AS members,
                (SELECT balance FROM clan_treasury t WHERE t.clan_id = c.id) AS treasury
         FROM clans c LEFT JOIN accounts a ON a.phone = c.leader_phone
         ORDER BY members DESC, c.id ASC LIMIT 100`
      ).toArray();
      return json({
        clans: rows.map((r) => ({
          id: r.id, name: r.name, tag: r.tag, leaderPhone: r.leader_phone,
          leaderName: r.leader_name || '—', members: r.members || 0,
          treasury: r.treasury || 0, createdAt: r.created_at,
        })),
      });
    }
    const clanMatch = sub.match(/^\/clans\/(\d+)$/);
    if (clanMatch && method === 'GET') {
      const clan = this.sql().exec('SELECT * FROM clans WHERE id = ?', Number(clanMatch[1])).toArray()[0];
      if (!clan) return json({ error: 'ক্ল্যান পাওয়া যায়নি' }, 404);
      const members = this.sql().exec(
        `SELECT m.phone, m.joined_at, a.name, a.player_id FROM clan_members m
         LEFT JOIN accounts a ON a.phone = m.phone WHERE m.clan_id = ? ORDER BY m.joined_at ASC`, clan.id
      ).toArray().map((r) => ({ phone: r.phone, name: r.name || '—', playerId: r.player_id, joinedAt: r.joined_at }));
      const treasury = this.sql().exec('SELECT balance FROM clan_treasury WHERE clan_id = ?', clan.id).toArray()[0];
      const messages = this.sql().exec(
        'SELECT * FROM clan_messages WHERE clan_id = ? ORDER BY id DESC LIMIT 30', clan.id
      ).toArray().map((r) => ({ id: r.id, phone: r.phone, name: r.name, text: r.text, createdAt: r.created_at }));
      return json({
        clan: { id: clan.id, name: clan.name, tag: clan.tag, leaderPhone: clan.leader_phone, createdAt: clan.created_at },
        members, treasury: treasury ? treasury.balance : 0, messages,
      });
    }
    if (sub === '/clans/dissolve' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const clan = this.sql().exec('SELECT * FROM clans WHERE id = ?', id).toArray()[0];
      if (!clan) return json({ error: 'ক্ল্যান পাওয়া যায়নি' }, 404);
      this.sql().exec('DELETE FROM clan_members WHERE clan_id = ?', id);
      this.sql().exec('DELETE FROM clan_messages WHERE clan_id = ?', id);
      this.sql().exec('DELETE FROM clan_treasury WHERE clan_id = ?', id);
      this.sql().exec('DELETE FROM clan_applications WHERE clan_id = ?', id);
      this.sql().exec('DELETE FROM clan_contrib WHERE clan_id = ?', id);
      this.sql().exec('DELETE FROM clan_week WHERE clan_id = ?', id);
      this.sql().exec('DELETE FROM clans WHERE id = ?', id);
      this.audit('admin-app', 'app-clan-dissolve', String(id), clan.name + ' [' + clan.tag + ']');
      return json({ ok: true });
    }
    if (sub === '/clans/message-delete' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const row = this.sql().exec('SELECT * FROM clan_messages WHERE id = ?', id).toArray()[0];
      if (!row) return json({ error: 'মেসেজ পাওয়া যায়নি' }, 404);
      this.sql().exec('DELETE FROM clan_messages WHERE id = ?', id);
      this.audit('admin-app', 'app-clan-chat-delete', row.phone, String(row.text || '').slice(0, 80));
      return json({ ok: true });
    }

    // ---------------------------------------------------------- division standings (full)
    if (sub === '/division/standings' && method === 'GET') {
      const season = this.divisionSeasonSync();
      const rows = this.sql().exec(
        `SELECT d.division, d.points, d.rating, d.matches_played, a.name, a.player_id, a.phone
         FROM division_state d JOIN accounts a ON a.phone = d.phone
         WHERE d.season_id = ?
         ORDER BY d.division ASC,
           CASE WHEN d.division <= 3 THEN COALESCE(d.rating, 1300) ELSE 0 END DESC,
           CASE WHEN d.division >= 4 THEN d.points ELSE 0 END DESC,
           a.player_id ASC LIMIT 100`, season.season_id
      ).toArray();
      return json({
        season: { id: season.season_id, startsAt: season.starts_at, endsAt: season.ends_at },
        standings: rows.map((r, i) => ({
          rank: i + 1, phone: r.phone, name: r.name, playerId: r.player_id,
          division: r.division, points: r.points, rating: r.rating,
          matchesPlayed: r.matches_played,
        })),
      });
    }

    // ---------------------------------------------------------- tournaments
    if (sub === '/tournaments' && method === 'GET') {
      const rows = this.sql().exec('SELECT * FROM tournaments ORDER BY starts_at DESC LIMIT 30').toArray();
      return json({
        tournaments: rows.map((t) => ({
          id: t.id, name: t.name, startsAt: t.starts_at, maxPlayers: t.max_players,
          stake: t.stake, status: t.status, pot: t.pot,
          entryCount: this.tournamentEntries(t.id).length,
          champion: t.champion_phone ? (this.accountByPhone(t.champion_phone) || {}).name || null : null,
        })),
      });
    }
    const tourneyMatch = sub.match(/^\/tournaments\/(\d+)$/);
    if (tourneyMatch && method === 'GET') {
      const t = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', Number(tourneyMatch[1])).toArray()[0];
      if (!t) return json({ error: 'টুর্নামেন্ট পাওয়া যায়নি' }, 404);
      const entries = this.tournamentEntries(t.id).map((e) => {
        const a = this.accountByPhone(e.phone);
        return { phone: e.phone, name: a ? a.name : '—', playerId: a ? a.player_id : null, seed: e.seed };
      });
      const matches = this.sql().exec(
        'SELECT * FROM tournament_matches WHERE tid = ? ORDER BY round ASC, slot ASC', t.id
      ).toArray().map((m) => ({
        id: m.id, round: m.round, slot: m.slot, roomCode: m.room_code, state: m.state,
        p1: m.p1_phone, p2: m.p2_phone, winner: m.winner_phone,
      }));
      return json({
        tournament: {
          id: t.id, name: t.name, startsAt: t.starts_at, maxPlayers: t.max_players,
          stake: t.stake, status: t.status, pot: t.pot,
          champion: t.champion_phone ? (this.accountByPhone(t.champion_phone) || {}).name || null : null,
        },
        entries, matches,
      });
    }
    if (sub === '/tournaments' && method === 'POST') {
      const body = await this.readBody(request);
      const name = String((body && body.name) || '').trim().slice(0, 40);
      if (name.length < 3) return json({ error: 'টুর্নামেন্টের নাম কমপক্ষে ৩ অক্ষরের হতে হবে' }, 400);
      const startsAt = Math.floor(Number(body && body.startsAt));
      if (!Number.isFinite(startsAt) || startsAt <= 0) return json({ error: 'শুরুর সময় দিন' }, 400);
      const maxPlayers = clampInt(body && body.maxPlayers, 4, 64, 8);
      const stake = clampInt(body && body.stake, 0, 100000000, 0);
      this.sql().exec(
        'INSERT INTO tournaments (name, starts_at, max_players, stake, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        name, startsAt, maxPlayers, stake, 'open', 'admin-app', Date.now()
      );
      const tRow = this.sql().exec("SELECT id FROM tournaments WHERE created_by = 'admin-app' ORDER BY id DESC LIMIT 1").toArray()[0];
      const id = tRow ? tRow.id : null;
      this.audit('admin-app', 'app-tournament-create', String(id), name + ' stake ' + stake + ' max ' + maxPlayers);
      if (id) {
        const fresh = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', id).toArray()[0];
        if (fresh) await this.notifyTournamentUpcoming(fresh, null);
      }
      return json({ ok: true, id });
    }
    if (sub === '/tournaments/start' && method === 'POST') {
      const body = await this.readBody(request);
      const t = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', Math.floor(Number(body && body.id))).toArray()[0];
      if (!t) return json({ error: 'টুর্নামেন্ট পাওয়া যায়নি' }, 404);
      if (t.status !== 'open') return json({ error: 'শুধু খোলা টুর্নামেন্ট শুরু করা যায়' }, 400);
      // "Start now" = pull the start time to now and run the exact
      // production start path (bracket build + room creation).
      this.sql().exec('UPDATE tournaments SET starts_at = ? WHERE id = ?', Date.now(), t.id);
      const fresh = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', t.id).toArray()[0];
      await this.ensureTournamentStart(fresh);
      const after = this.sql().exec('SELECT status FROM tournaments WHERE id = ?', t.id).toArray()[0];
      this.audit('admin-app', 'app-tournament-start', String(t.id), t.name);
      return json({ ok: true, status: after ? after.status : 'open' });
    }
    if (sub === '/tournaments/cancel' && method === 'POST') {
      const body = await this.readBody(request);
      const t = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', Math.floor(Number(body && body.id))).toArray()[0];
      if (!t) return json({ error: 'টুর্নামেন্ট পাওয়া যায়নি' }, 404);
      if (t.status !== 'open') return json({ error: 'শুধু খোলা টুর্নামেন্ট বাতিল করা যায়' }, 400);
      for (const e of this.tournamentEntries(t.id)) {
        if (t.stake > 0) this.creditCoins(e.phone, t.stake);
        await this.notifyUser(e.phone, '🏆 টুর্নামেন্ট বাতিল', '"' + t.name + '" বাতিল হয়েছে — এন্ট্রি ফি ফেরত দেওয়া হয়েছে।', 'tournament', null);
      }
      this.sql().exec("UPDATE tournaments SET status = 'cancelled' WHERE id = ?", t.id);
      this.audit('admin-app', 'app-tournament-cancel', String(t.id), t.name);
      return json({ ok: true });
    }

    // ---------------------------------------------------------- promo codes
    if (sub === '/promo' && method === 'GET') {
      const rows = this.sql().exec('SELECT * FROM promo_codes ORDER BY created_at DESC LIMIT 50').toArray();
      return json({
        promos: rows.map((r) => ({
          code: r.code, amount: r.amount, maxUses: r.max_uses, uses: r.uses,
          expiresAt: r.expires_at, createdAt: r.created_at, createdBy: r.created_by,
          active: !(r.expires_at && Date.now() > r.expires_at) && r.uses < r.max_uses,
        })),
      });
    }
    if (sub === '/promo' && method === 'POST') {
      const body = await this.readBody(request);
      const code = String((body && body.code) || '').trim().toUpperCase();
      if (!/^[A-Z0-9_-]{4,16}$/.test(code)) return json({ error: 'কোড ৪–১৬ অক্ষরের হতে হবে (A–Z, 0–9, -, _)' }, 400);
      const amount = clampInt(body && body.amount, 1, 100000000, 0);
      if (!amount) return json({ error: 'কয়েনের পরিমাণ দিন' }, 400);
      const maxUses = clampInt(body && body.maxUses, 1, 100000, 1);
      const days = clampInt(body && body.expiresInDays, 0, 3650, 30);
      const expiresAt = days > 0 ? Date.now() + days * 86400000 : Date.now();
      const exists = this.sql().exec('SELECT code FROM promo_codes WHERE code = ?', code).toArray()[0];
      if (exists) return json({ error: 'এই কোড আগেই আছে' }, 409);
      this.sql().exec(
        'INSERT INTO promo_codes (code, amount, max_uses, uses, expires_at, created_by, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
        code, amount, maxUses, expiresAt, 'admin-app', Date.now()
      );
      this.audit('admin-app', 'app-promo-create', code, '+' + amount + ' x' + maxUses);
      return json({ ok: true, code, amount, maxUses, expiresAt });
    }
    if (sub === '/promo/deactivate' && method === 'POST') {
      const body = await this.readBody(request);
      const code = String((body && body.code) || '').trim().toUpperCase();
      const row = this.sql().exec('SELECT * FROM promo_codes WHERE code = ?', code).toArray()[0];
      if (!row) return json({ error: 'কোড পাওয়া যায়নি' }, 404);
      // Deactivate = expire it now and cap uses at the current count,
      // so the player-side redeem rejects it on both checks.
      this.sql().exec('UPDATE promo_codes SET expires_at = ?, max_uses = uses WHERE code = ?', Date.now() - 1000, code);
      this.audit('admin-app', 'app-promo-deactivate', code, 'uses ' + row.uses + '/' + row.max_uses);
      return json({ ok: true });
    }

    // ---------------------------------------------------------- lucky draw (sweep)
    if (sub === '/lucky-draw' && method === 'POST') {
      const body = await this.readBody(request);
      const week = body && typeof body.week === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.week)
        ? body.week : dhakaWeekMonday(0);
      const winners = this.runLuckyDraw(week);
      if (winners === null) return json({ error: 'এই সপ্তাহের ড্র আগেই হয়ে গেছে' }, 409);
      for (const w of winners) {
        const target = this.accountByPlayerId(w.playerId);
        if (target) {
          await this.notifyUser(target.phone, '🎟️ সাপ্তাহিক লাকি ড্র', 'অভিনন্দন! আপনি লাকি ড্রতে ' + w.prize + ' কয়েন জিতেছেন! 🎉', 'notice', null);
        }
      }
      this.audit('admin-app', 'app-lucky-draw', week, winners.map((w) => w.name + ':' + w.prize).join(', ') || 'no tickets');
      return json({ ok: true, week, winners });
    }

    // ---------------------------------------------------------- app settings + maintenance
    if (sub === '/settings' && method === 'GET') {
      return json({
        announcement: this.getSetting('announcement') || '',
        maintenance: this.maintenanceOn(),
        aboutText: this.getSetting('about_text') || DEFAULT_ABOUT_TEXT,
      });
    }
    if (sub === '/settings' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const changes = [];
      if (typeof body.announcement === 'string') {
        this.setSetting('announcement', body.announcement.slice(0, 300));
        changes.push('announcement');
      }
      if (typeof body.aboutText === 'string') {
        this.setSetting('about_text', body.aboutText.slice(0, 4000));
        changes.push('about_text');
      }
      if (body.maintenance !== undefined) {
        this.setSetting('maintenance', body.maintenance ? '1' : '0');
        changes.push('maintenance=' + (body.maintenance ? 'on' : 'off'));
      }
      this.audit('admin-app', 'app-settings', null, changes.join(', '));
      return json({
        ok: true,
        announcement: this.getSetting('announcement') || '',
        maintenance: this.maintenanceOn(),
        aboutText: this.getSetting('about_text') || DEFAULT_ABOUT_TEXT,
      });
    }

    // ---------------------------------------------------------- support tickets (sweep)
    if (sub === '/support' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT t.*, a.name, a.player_id FROM support_tickets t LEFT JOIN accounts a ON a.phone = t.phone
         ORDER BY (t.status = 'open') DESC, t.id DESC LIMIT 50`
      ).toArray();
      return json({
        tickets: rows.map((r) => ({
          id: r.id, phone: r.phone, kind: r.kind, subject: r.subject, body: r.body,
          hasScreenshot: !!r.screenshot, status: r.status, reply: r.reply,
          name: r.name || '—', playerId: r.player_id, createdAt: r.created_at, updatedAt: r.updated_at,
        })),
      });
    }
    if (sub === '/support/reply' && method === 'POST') {
      const body = await this.readBody(request);
      const id = Math.floor(Number(body && body.id));
      const t = this.sql().exec('SELECT * FROM support_tickets WHERE id = ?', id).toArray()[0];
      if (!t) return json({ error: 'টিকিট পাওয়া যায়নি' }, 404);
      const status = ['open', 'answered', 'closed'].includes(body && body.status) ? body.status : 'answered';
      const reply = String((body && body.reply) || '').slice(0, 1000);
      this.sql().exec('UPDATE support_tickets SET reply = ?, status = ?, updated_at = ? WHERE id = ?', reply, status, Date.now(), id);
      await this.notifyUser(t.phone, '🎫 সাপোর্টের উত্তর',
        'আপনার ' + (t.kind === 'bug' ? 'বাগ রিপোর্ট' : 'টিকিট') + ' #' + id + '-এর উত্তর এসেছে — হেল্প প্যানেলে দেখুন।', 'notice', null);
      this.audit('admin-app', 'app-support-reply', t.phone, 'ticket #' + id + ' -> ' + status);
      return json({ ok: true });
    }

    return json({ error: 'not found' }, 404);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // WALLET-SECURITY-1 (defense in depth): /internal/* routes are
    // DO-to-DO only — the GameRoom / Matchmaker / LeaderboardDO call
    // them via https://*.internal URLs. The Worker never routes an
    // external request to an /internal/* path (it falls through to
    // static assets), so an /internal/* call arriving with a public
    // hostname is forged. Reject it here so the server-side settlement
    // in /internal/match-history stays trustworthy even if Worker
    // routing ever changes. (/resolve is also DO-to-DO but lives
    // outside /internal/, so it is unaffected.)
    if (path.startsWith('/internal/') && !(url.hostname || '').endsWith('.internal')) {
      return json({ error: 'internal only' }, 403);
    }

    // ---------------------------------------------------------- internal
    if (path === '/resolve' && method === 'POST') {
      const body = await this.readBody(request);
      const token = body && typeof body.token === 'string' ? body.token : '';
      if (!token) return json({ error: 'invalid session' }, 401);
      const tokenHash = await sha256Hex(token);
      const s = this.sql().exec('SELECT phone FROM sessions WHERE token_hash = ?', tokenHash).toArray()[0];
      if (!s) return json({ error: 'invalid session' }, 401);
      const acct = this.accountByPhone(s.phone);
      if (!acct) return json({ error: 'invalid session' }, 401);
      return json({
        phone: acct.phone,
        playerId: acct.player_id,
        name: acct.name,
        photo: acct.photo || null,
        avatar: acct.avatar,
        wins: acct.wins || 0, // badge tier (Bronze/Silver/Gold) in lobbies & games
        banned: acct.banned === 1, // room/matchmaker refuse banned seats
        nameColor: acct.name_color || null, // Build 2 identity, rendered on pods
        title: acct.title_key || 'novice',
        winStreak: this.counterGet(acct.phone, 'win_streak'), // Build 3: pod flame + bounty
        elo: acct.elo || ELO_START,
        division: this.divisionStateSync(acct.phone).division, // Division ladder (pairing bands)
        divisionRating: this.divisionStateSync(acct.phone).rating,
        mutedUntil: acct.muted_until || 0, // Build 3: room chat enforces mutes
        cardSkin: this.effectiveSkin(acct), // Build 4 cosmetics, rendered on cards
        avatarFrame: acct.avatar_frame || 'none', // Build 4: rendered around avatars
        setEffect: this.cosmeticsOf(acct).setEffect, // Feature-picks: theme-set table effect
        // Shop REMOVED (v5.26.7): no equipped shop items any more.
        equipped: {},
      });
    }

    // Sheru Bhai: batch canonical-wins lookup for the LeaderboardDO —
    // ধনভান্ডার tiers from accounts.wins, not the board's reconstructed
    // server_wins + bot_wins. Mirrors /api/levels below; internal only
    // (hostname guard above). Unknown ids are simply absent from the map.
    // POST /internal/wins-by-ids {playerIds:[...]} -> {wins:{playerId: accounts.wins}}
    if (path === '/internal/wins-by-ids' && method === 'POST') {
      const body = await this.readBody(request);
      const ids = Array.isArray(body && body.playerIds)
        ? [...new Set(body.playerIds.map((v) => Math.floor(Number(v)))
          .filter((v) => Number.isSafeInteger(v) && v > 0))].slice(0, 51) : [];
      const wins = {};
      if (ids.length) {
        const rows = this.sql().exec(
          `SELECT player_id, wins FROM accounts WHERE player_id IN (${ids.map(() => '?').join(',')})`, ...ids
        ).toArray();
        for (const r of rows) wins[r.player_id] = r.wins || 0;
      }
      return json({ wins });
    }

    // Shop REMOVED (v5.26.7): GameRoomDO's mid-match equipped pull
    // now always answers {} — no shop items exist to refresh.
    if (path === '/internal/equipped' && method === 'POST') {
      const body = await this.readBody(request);
      const phone = String((body && body.phone) || '').trim();
      if (!phone) return json({ error: 'phone required' }, 400);
      return json({ equipped: {} });
    }

    // GameRoom lifecycle -> live room registry (binding-only).
    if (path === '/internal/room-event' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body || !body.code) return json({ error: 'bad room event' }, 400);
      const code = String(body.code).toUpperCase();
      if (body.phase === 'closed') {
        this.sql().exec('DELETE FROM rooms WHERE code = ?', code);
      } else {
        const playersJson = Array.isArray(body.players)
          ? JSON.stringify(body.players.slice(0, 12).map((p) => ({
              name: String((p && p.name) || '').slice(0, 20),
              playerId: Math.floor(Number(p && p.playerId)) || 0,
              elo: Math.floor(Number(p && p.elo)) || 0,
            })))
          : '';
        this.sql().exec(
          `INSERT INTO rooms (code, mode, host_name, seats, phase, updated_at, players)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(code) DO UPDATE SET mode = excluded.mode, host_name = excluded.host_name,
             seats = excluded.seats, phase = excluded.phase, updated_at = excluded.updated_at,
             players = CASE WHEN excluded.players != '' THEN excluded.players ELSE rooms.players END`,
          code, String(body.mode || ''), String(body.hostName || ''),
          clampInt(body.seats, 0, 99, 0), String(body.phase || ''), Date.now(), playersJson
        );
      }
      return json({ ok: true });
    }

    // Cached maintenance read for rooms / matchmaker (binding-only).
    // Stake spec (owner, 2026-11-24): the matchmaker also reads the
    // admin-configured stake tiers from here so its pools validate
    // against the same list the admin app stores.
    if (path === '/internal/settings' && method === 'GET') {
      return json({ maintenance: this.maintenanceOn(), announcement: this.getSetting('announcement') || '', stakeTiers: this.adminStakeTiers() });
    }

    // LeaderboardDO -> current-week weekly stats (binding-only). The
    // board's read-time seed needs every player's CURRENT Dhaka-week
    // weekly_stats row joined to the account, so a legacy/unseeded
    // board row can be resolved by playerId (or by name) and seeded
    // without waiting for the player's next finished human match.
    if (path === '/internal/weekly-stats' && method === 'GET') {
      const week = dhakaWeekMonday(0);
      const rows = this.sql().exec(
        `SELECT a.player_id AS playerId, a.name AS name, w.wins AS wins, w.coins AS coins
         FROM weekly_stats w JOIN accounts a ON a.phone = w.phone
         WHERE w.week = ?`, week
      ).toArray();
      return json({
        week,
        players: rows.map((r) => ({
          playerId: r.playerId, name: r.name,
          wins: r.wins || 0, coins: r.coins || 0,
        })),
      });
    }

    // GameRoom -> per-account match history at match end (binding-only).
    // One call per FINISHED match from GameRoom (not per seat): bumps
    // the dashboard counters — total games + today's daily bucket.
    if (path === '/internal/game-played' && method === 'POST') {
      const bump = (key) => {
        this.sql().exec("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1", key);
      };
      bump('stats:totalGames');
      bump('stats:games:' + dhakaToday());
      return json({ ok: true });
    }

    if (path === '/internal/match-history' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body || !body.phone) return json({ error: 'bad history entry' }, 400);
      const target = this.accountByPhone(String(body.phone));
      if (!target) return json({ error: 'unknown account' }, 404);
      // WALLET-SECURITY-1: claim this (phone, match) exactly once, up
      // front, BEFORE any mutation below. A retried/duplicated report
      // (the room posts best-effort with waitUntil) returns early, so
      // the wallet settlement, the profile counters, the weekly
      // upsert and the board feed below can never run twice for one
      // match. The claim row is the settlement record: it carries the
      // applied net delta. A report with no key (legacy/unknown
      // caller) still records history as before, but settles NO coins
      // — a wallet move without a dedupe key is never safe.
      const settleKey = body && typeof body.xpMatchKey === 'string' ? String(body.xpMatchKey).slice(0, 80) : '';
      if (settleKey) {
        const seen = this.sql().exec(
          'SELECT match_key FROM wallet_settlements WHERE phone = ? AND match_key = ?', target.phone, settleKey
        ).toArray()[0];
        if (seen) return json({ ok: true, duplicate: true });
        this.sql().exec(
          'INSERT INTO wallet_settlements (phone, match_key, coins_delta, created_at) VALUES (?, ?, ?, ?)',
          target.phone, settleKey, clampInt(body.coinsDelta, -2000000000, 2000000000, 0), Date.now()
        );
        // Settle the pot + profile counters here, in the synchronous
        // prefix (before the first await below), from the ROOM's
        // authoritative report — never from the client. coinsDelta is
        // the NET delta (pot share minus the stake already paid, per
        // the room's finish-order math); a zero delta moves nothing.
        // Floor at zero: a player who spent their stake mid-match can
        // lose at most their current balance — the wallet never goes
        // negative, and the absorbed shortfall is counted (and flagged
        // for admin review) so it is visible instead of silent.
        // Residual, NOT closed here: a player can double-stake the
        // same coins in two overlapping matches (no escrow at match
        // start — the room never verified the balance server-side).
        // The floor bounds the damage to the loser's shortfall and the
        // flag exposes it; a start-time escrow is the follow-up.
        const delta = clampInt(body.coinsDelta, -2000000000, 2000000000, 0);
        const fresh = this.accountByPhone(target.phone);
        // SECURITY-FIX H2: the floor must never CREDIT a negative
        // balance. max(delta, -balance) with balance < 0 turns a LOSS
        // into a +|balance| payout (balance -100k + losing -50k ->
        // applied +100k -> balance 0). Clamp the floor at 0: a player
        // at or below zero loses at most 0 on a loss, never gains.
        const applied = Math.max(delta, -Math.max(0, fresh ? fresh.coins : 0));
        if (applied !== 0) {
          this.sql().exec('UPDATE accounts SET coins = coins + ? WHERE phone = ?', applied, target.phone);
          if (applied > 0) this.counterAdd(target.phone, 'coins_earned', applied);
        }
        if (applied !== delta) {
          const shortfall = applied - delta; // > 0: coins the loser could not cover
          this.counterAdd(target.phone, 'settlement_shortfall', shortfall);
          this.sql().exec(
            'INSERT INTO fair_flags (phone, kind, detail, created_at) VALUES (?, ?, ?, ?)',
            target.phone, 'settlement_shortfall',
            'match ' + settleKey + ': shortfall ' + shortfall + ' (delta ' + delta + ', applied ' + applied + ')', Date.now()
          );
        }
        // Keep the claim row honest: record what was actually applied.
        this.sql().exec(
          'UPDATE wallet_settlements SET coins_delta = ? WHERE phone = ? AND match_key = ?',
          applied, target.phone, settleKey
        );
        // Profile counters, from the same authoritative report — this
        // is the ONLY writer now (see /api/stats/match below). The
        // room posts exactly once per counted match: quick = one round
        // per match, friend stake = one post per round (recordHistory
        // routes stake rooms to recordStakeRound and returns),
        // anything else = once at match end (historyRecorded guard) —
        // the same cadence the client used to report, so the totals do
        // not jump. NOTE: coins_won is NET from here on (pot share
        // minus stake, matching the board and weekly stats); values
        // recorded before this change stay gross — forward-only.
        const reportWon = !!body.won;
        this.sql().exec(
          'UPDATE accounts SET matches = matches + 1, wins = wins + ?, coins_won = coins_won + ? WHERE phone = ?',
          reportWon ? 1 : 0, Math.max(0, delta), target.phone
        );
      }
      const opponents = Array.isArray(body.opponents) ? body.opponents.map((n) => String(n).slice(0, 20)).slice(0, 11) : [];
      this.sql().exec(
        'INSERT INTO match_history (phone, mode, won, coins_delta, opponents, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        target.phone, String(body.mode || 'friends').slice(0, 16), body.won ? 1 : 0,
        // Stake spec (owner, 2026-11-24): deltas now span the full
        // pot range (a 12-seat 1M-tier pot nets up to ±24M) — the old
        // ±1000 clamp silently rewrote big results in the history.
        clampInt(body.coinsDelta, -2000000000, 2000000000, 0), JSON.stringify(opponents), Date.now()
      );
      // Keep only the newest 20 per account.
      this.sql().exec(
        `DELETE FROM match_history WHERE phone = ? AND id NOT IN
           (SELECT id FROM match_history WHERE phone = ? ORDER BY id DESC LIMIT 20)`,
        target.phone, target.phone
      );
      // Level system (v5.19): the GameRoom reports the XP this seat
      // earned (computed from the authoritative match state); the
      // award is idempotent per match key.
      if (body.xpMatchKey) this.awardXp(target.phone, body.xpMatchKey, body.xp);
      // ------------------------------------------------ Feature-picks:
      // open-challenge board settlement. Both stakes were escrowed at
      // post/accept; the first party's history call for the finished
      // room settles the pot (winner takes 2× stake; a draw refunds
      // both). Later calls find the row no longer 'accepted'.
      if (body.roomCode && String(body.mode || '') === 'friends') {
        const brow = this.sql().exec(
          "SELECT * FROM challenge_board WHERE room_code = ? AND status = 'accepted'",
          String(body.roomCode).toUpperCase()
        ).toArray()[0];
        if (brow && brow.stake > 0 && (brow.phone === target.phone || brow.acceptor_phone === target.phone)) {
          const winnerPhone = body.winnerPhone ? String(body.winnerPhone) : null;
          if (winnerPhone && (winnerPhone === brow.phone || winnerPhone === brow.acceptor_phone)) {
            this.sql().exec("UPDATE challenge_board SET status = 'settled' WHERE id = ?", brow.id);
            this.creditCoins(winnerPhone, brow.stake * 2);
            const loserPhone = winnerPhone === brow.phone ? brow.acceptor_phone : brow.phone;
            const streak = this.counterAdd(winnerPhone, 'challenge_streak', 1);
            if (streak > this.counterGet(winnerPhone, 'challenge_best')) {
              this.counterSet(winnerPhone, 'challenge_best', streak);
            }
            this.counterAdd(winnerPhone, 'challenge_wins', 1);
            this.counterAdd(winnerPhone, 'challenge_games', 1);
            this.counterAdd(loserPhone, 'challenge_games', 1);
            this.counterSet(loserPhone, 'challenge_streak', 0);
          } else if (!winnerPhone) {
            this.sql().exec("UPDATE challenge_board SET status = 'refunded' WHERE id = ?", brow.id);
            this.creditCoins(brow.phone, brow.stake);
            if (brow.acceptor_phone) this.creditCoins(brow.acceptor_phone, brow.stake);
          }
        }
      }
      // ------------------------------------------------ Build 2: the
      // game-end event also drives missions, lucky-draw tickets, the
      // mystery-box cadence, server-side mode/win-streak counters and
      // the referral first-game payout. One finished match = one call.
      const mode = String(body.mode || 'friends').slice(0, 16);
      const won = !!body.won;
      const games = this.counterAdd(target.phone, 'games', 1);
      if (won) {
        const streak = this.counterAdd(target.phone, 'win_streak', 1);
        if (streak > this.counterGet(target.phone, 'best_win_streak')) {
          this.counterSet(target.phone, 'best_win_streak', streak);
        }
        if (mode === 'quick') this.counterAdd(target.phone, 'quick_wins', 1);
        if (mode === 'wild') this.counterAdd(target.phone, 'wild_wins', 1);
      } else {
        this.counterSet(target.phone, 'win_streak', 0);
      }
      if (mode === 'friends' || mode === '2v2') this.counterAdd(target.phone, 'friend_games', 1);
      if (mode === 'bots') this.counterAdd(target.phone, 'bot_games', 1);
      this.bumpMissions(target.phone, 'game', 1);
      if (won) this.bumpMissions(target.phone, 'win', 1);
      if (mode === 'quick') this.bumpMissions(target.phone, 'quick', 1);
      const drawCards = clampInt(body.drawCards, 0, 500, 0);
      if (drawCards > 0) this.bumpMissions(target.phone, 'draw', drawCards);
      this.sql().exec(
        `INSERT INTO lucky_tickets (phone, week, tickets) VALUES (?, ?, 1)
         ON CONFLICT(phone, week) DO UPDATE SET tickets = tickets + 1`,
        target.phone, dhakaWeekMonday(0)
      );
      // ------------------------------------------------ Build 3: weekly
      // leaderboard stats (Dhaka Mon–Sun), bounty payout on the winner's
      // row, and the head-to-head pair record (winner's row only, when
      // there was exactly one human opponent).
      this.sql().exec(
        `INSERT INTO weekly_stats (phone, week, wins, coins) VALUES (?, ?, ?, ?)
         ON CONFLICT(phone, week) DO UPDATE SET wins = wins + excluded.wins, coins = coins + excluded.coins`,
        target.phone, dhakaWeekMonday(0), won ? 1 : 0,
        Math.max(0, clampInt(body.coinsDelta, -2000000000, 2000000000, 0)) // STAKE-RAIL v5.22: pot-scale to the 2B totals cap (was ±24M)
      );
      // ------------------------------------------------ Fix 2: feed the
      // all-time board from THIS SAME result path, so all-time and
      // weekly can never drift apart again. Human matches only — bot
      // games reach the board as client deltas. (CORRECTED 2026-11-26:
      // the old note here claimed a room with any bot seat reports
      // mode 'bots', so the two could never double up — FALSE for
      // stake rounds: recordStakeRound feeds friends/2v2 rooms with
      // bot seats to this path as mode 'friends'/'2v2', AND the client
      // used to report the same win as a bot delta, counting it
      // twice. settleFriendStake now always passes 'identity', so
      // stake rounds never report a bot delta; classic bot games
      // (mode 'bots', countMatchEnd) still do — the server never
      // feeds those.)
      // The seed is this week's weekly totals read back AFTER the
      // upsert above (so it already includes this match); the board
      // uses it exactly once to initialize the server counters.
      if (mode !== 'bots') {
        try {
          const wk = this.sql().exec(
            'SELECT wins, coins FROM weekly_stats WHERE phone = ? AND week = ?',
            target.phone, dhakaWeekMonday(0)
          ).toArray()[0];
          const board = this.env.BOARD.get(this.env.BOARD.idFromName('global'));
          await board.fetch('https://board.internal/internal/server-result', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              playerId: target.player_id, name: target.name, avatar: target.avatar || 0,
              photo: target.photo || undefined,
              frame: target.avatar_frame && target.avatar_frame !== 'none' ? target.avatar_frame : undefined,
              nameColor: target.name_color || undefined, title: target.title_key || undefined,
              // Shop REMOVED (v5.26.7): board rows carry no shop items.
              equipped: {},
              won, coins: Math.max(0, clampInt(body.coinsDelta, -2000000000, 2000000000, 0)), // STAKE-RAIL v5.22: pot-scale to 2B (was ±24M)
              seedWins: wk ? wk.wins : (won ? 1 : 0), seedCoins: wk ? wk.coins : 0,
            }),
          });
        } catch { /* the board is best-effort; the match record stands */ }
      }
      const bountyBonus = clampInt(body.bountyBonus, 0, 24000000, 0); // ECONOMY: pot-scale cap (was 1000)
      if (won && bountyBonus > 0) {
        this.creditCoins(target.phone, bountyBonus);
        await this.notifyUser(target.phone, '🎯 Bounty bonus!', 'স্ট্রিক-ধারীকে হারিয়ে বাউন্টি বোনাস পেলেন: +' + bountyBonus + ' কয়েন!', 'notice', null);
      }
      const oppPhones = Array.isArray(body.opponentPhones) ? body.opponentPhones.map((p) => String(p)) : [];
      // Friend-room H2H is recorded per ROUND via /internal/h2h-result;
      // here it covers live 1v1 (quick/wild/ranked) + tournament games.
      if (won && oppPhones.length === 1 && oppPhones[0] !== target.phone
          && !['friends', '2v2', 'bots'].includes(mode)) {
        this.recordH2H(target.phone, oppPhones[0]);
      }
      if (this.counterGet(target.phone, 'box_pending') === 0) {
        const since = this.counterAdd(target.phone, 'box_games', 1);
        if (since >= MYSTERY_EVERY) {
          this.counterSet(target.phone, 'box_games', 0);
          this.counterSet(target.phone, 'box_pending', 1);
        }
      }
      // Referral payout: exactly once, on the referred player's FIRST
      // finished game — referrer +100, new player +50.
      const fresh = this.accountByPhone(target.phone);
      if (fresh && fresh.referred_by && !fresh.referral_paid && games === 1) {
        this.sql().exec('UPDATE accounts SET referral_paid = 1 WHERE phone = ?', target.phone);
        const referrer = this.accountByPlayerId(fresh.referred_by);
        if (referrer) {
          this.creditCoins(referrer.phone, 100000); // ECONOMY x1000
          this.counterAdd(referrer.phone, 'referrals', 1);
          await this.notifyUser(referrer.phone, '🎁 Referral bonus', fresh.name + ' প্রথম গেম শেষ করেছে — আপনি পেলেন +100,000 কয়েন!', 'notice', null);
        }
        this.creditCoins(target.phone, 50000); // ECONOMY x1000
        await this.notifyUser(target.phone, '🎁 Welcome bonus', 'রেফারেল বোনাস: প্রথম গেম শেষ করায় +50,000 কয়েন!', 'notice', null);
      }
      // ------------------------------------------------ Feature-picks feeds
      const cdNow = clampInt(body.coinsDelta, -2000000000, 2000000000, 0); // STAKE-RAIL v5.22: pot-scale to 2B (was ±24M)
      // Filterable match log (history filters/search, form graph,
      // per-opponent records) — the 20-row match_history stays as-is.
      this.sql().exec(
        'INSERT INTO match_log (phone, mode, won, coins_delta, opponents, opp_phones, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        target.phone, mode, won ? 1 : 0, cdNow, JSON.stringify(opponents), JSON.stringify(oppPhones), Date.now()
      );
      this.sql().exec(
        `DELETE FROM match_log WHERE phone = ? AND id NOT IN
           (SELECT id FROM match_log WHERE phone = ? ORDER BY id DESC LIMIT 200)`,
        target.phone, target.phone
      );
      // Weekly missions (big weekly goals).
      this.bumpWeeklyMissions(target.phone, 'game', 1);
      if (won) this.bumpWeeklyMissions(target.phone, 'win', 1);
      if (won && (mode === 'quick' || mode === 'wild' || mode === 'ranked')) this.bumpWeeklyMissions(target.phone, 'quick_win', 1);
      if (mode === 'friends' || mode === '2v2') this.bumpWeeklyMissions(target.phone, 'friend_game', 1);
      if (drawCards > 0) this.bumpWeeklyMissions(target.phone, 'draw', drawCards);
      // Secret achievement flag: a finished game in the Dhaka small
      // hours (02:00–05:00; Bangladesh keeps UTC+6 year-round).
      const dhakaHour = new Date(Date.now() + 6 * 3600 * 1000).getUTCHours();
      if (dhakaHour >= 2 && dhakaHour < 5) this.counterSet(target.phone, 'secret_night', 1);
      // Followers hear about big wins (150+ coins).
      if (won && cdNow >= 150) {
        const followers = this.sql().exec(
          'SELECT follower_phone FROM follows WHERE followee_phone = ? LIMIT 50', target.phone
        ).toArray();
        for (const f of followers) {
          await this.notifyUser(f.follower_phone, '🌟 বড় জয়!',
            target.name + ' জিতেছে +' + cdNow + ' কয়েন (' + mode + ')!', 'follow_win', null);
        }
      }
      // Big-win auto-save: star the newest replay so the trim keeps it.
      if (won && cdNow >= 200) {
        this.sql().exec(
          `UPDATE replays SET starred = 1 WHERE id =
             (SELECT id FROM replays WHERE phone = ? AND created_at > ? ORDER BY id DESC LIMIT 1)`,
          target.phone, Date.now() - 5 * 60 * 1000
        );
      }
      // Clan XP + this week's war contribution.
      const myClanRow = this.sql().exec('SELECT clan_id FROM clan_members WHERE phone = ?', target.phone).toArray()[0];
      if (myClanRow) {
        const xpGain = won ? 25 : 10;
        const week = dhakaWeekMonday(0);
        this.sql().exec('UPDATE clans SET xp = xp + ? WHERE id = ?', xpGain, myClanRow.clan_id);
        this.sql().exec(
          `INSERT INTO clan_week (clan_id, week, xp) VALUES (?, ?, ?)
           ON CONFLICT(clan_id, week) DO UPDATE SET xp = xp + excluded.xp`,
          myClanRow.clan_id, week, xpGain
        );
        this.sql().exec(
          `INSERT INTO clan_contrib (clan_id, phone, week, points, coins) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(clan_id, phone, week) DO UPDATE SET points = points + excluded.points, coins = coins + excluded.coins`,
          myClanRow.clan_id, target.phone, week, won ? 3 : 1, Math.max(0, cdNow)
        );
      }
      return json({ ok: true });
    }

    // ------------------------------------------------ Build 3 internal
    // GameRoom -> ELO + ranked-season result for one finished live or
    // ranked match (binding-only, once per match, deduped by matchKey).
    if (path === '/internal/elo-result' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body || !body.winnerPhone || !Array.isArray(body.playerPhones)) {
        return json({ error: 'bad elo result' }, 400);
      }
      const kind = body.kind === 'ranked' ? 'ranked' : 'live';
      const updates = this.applyEloMatch(body.playerPhones, String(body.winnerPhone), kind, body.matchKey ? String(body.matchKey) : null);
      return json({ ok: true, applied: !!updates });
    }

    // GameRoom -> Division result for one finished division match
    // (binding-only, once per match, deduped by matchKey). Draws and
    // disconnect/timeout verdicts arrive here too; 'void' records the
    // matchKey without moving anyone.
    if (path === '/internal/division-result' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body || !Array.isArray(body.playerPhones)) return json({ error: 'bad division result' }, 400);
      const phones = body.playerPhones.map(String);
      const accts = phones.map((ph) => this.accountByPhone(ph));
      if (accts.some((a) => !a)) return json({ error: 'unknown account' }, 404);
      await this.ensureDivisionSeason();
      const outcome = body.outcome === 'draw' ? 'draw' : body.outcome === 'void' ? 'void' : 'win';
      const applied = this.applyDivisionResult(
        phones,
        body.winnerPhone ? String(body.winnerPhone) : null,
        outcome,
        body.matchKey ? String(body.matchKey) : null
      );
      return json({ ok: true, applied: !!applied, updates: applied ? applied.updates : null });
    }

    // GameRoom -> tournament match result (binding-only). Validates the
    // winner actually played the match, advances the bracket, and on
    // the final credits the champion the pot.
    if (path === '/internal/tournament-result' && method === 'POST') {
      const body = await this.readBody(request);
      const tid = Math.floor(Number(body && body.tid));
      const matchId = Math.floor(Number(body && body.matchId));
      const winnerPhone = String((body && body.winnerPhone) || '');
      const t = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', tid).toArray()[0];
      if (!t) return json({ error: 'unknown tournament' }, 404);
      const m = this.sql().exec('SELECT * FROM tournament_matches WHERE id = ? AND tid = ?', matchId, tid).toArray()[0];
      if (!m) return json({ error: 'unknown match' }, 404);
      if (m.state === 'done') return json({ ok: true, already: true });
      if (winnerPhone !== m.p1_phone && winnerPhone !== m.p2_phone) {
        return json({ error: 'winner did not play this match' }, 400);
      }
      this.sql().exec("UPDATE tournament_matches SET winner_phone = ?, state = 'done' WHERE id = ?", winnerPhone, m.id);
      const advanced = await this.placeWinner(t, { ...m, winner_phone: winnerPhone }, winnerPhone, true);
      if (!advanced) {
        // Final: crown the champion and pay the pot.
        this.sql().exec("UPDATE tournaments SET status = 'done', champion_phone = ? WHERE id = ?", winnerPhone, t.id);
        const champ = this.accountByPhone(winnerPhone);
        if (champ && t.pot > 0) this.creditCoins(winnerPhone, t.pot);
        for (const e of this.tournamentEntries(t.id)) {
          await this.notifyUser(
            e.phone, '🏆 Tournament finished!',
            (champ ? champ.name : 'A champion') + ' জিতেছে "' + t.name + '" — পুরস্কার ' + t.pot + ' কয়েন!',
            'tournament', null
          );
        }
      }
      return json({ ok: true });
    }

    // GameRoom -> head-to-head round result for 2-player friend rooms
    // (binding-only). Friend matches run to 500 over many rounds, so
    // the H2H record counts ROUNDS there; live 1v1 matches record via
    // /internal/match-history instead.
    if (path === '/internal/h2h-result' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body || !body.winnerPhone || !body.loserPhone) return json({ error: 'bad h2h result' }, 400);
      const w = this.accountByPhone(String(body.winnerPhone));
      const l = this.accountByPhone(String(body.loserPhone));
      if (!w || !l || w.phone === l.phone) return json({ error: 'unknown account' }, 404);
      this.recordH2H(w.phone, l.phone);
      return json({ ok: true });
    }

    // GameRoom -> fair-play flag (binding-only, admin review only,
    // never an automatic punishment).
    if (path === '/internal/fair-flag' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body || !body.phone || !body.kind) return json({ error: 'bad flag' }, 400);
      const target = this.accountByPhone(String(body.phone));
      if (!target) return json({ error: 'unknown account' }, 404);
      this.sql().exec(
        'INSERT INTO fair_flags (phone, kind, detail, created_at) VALUES (?, ?, ?, ?)',
        target.phone, String(body.kind).slice(0, 40), String(body.detail || '').slice(0, 200), Date.now()
      );
      return json({ ok: true });
    }

    // GameRoom -> block check before a friend-room join (binding-only).
    if (path === '/internal/block-check' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body || !body.a || !body.b) return json({ error: 'bad check' }, 400);
      return json({ blocked: this.blockedEither(String(body.a), String(body.b)) });
    }

    // GameRoom -> one finished round's replay (Build 4, binding-only).
    // Stored verbatim (the room already compacted the frames); each
    // player keeps only their newest REPLAY_KEEP replays.
    if (path === '/internal/replay' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body || !body.phone || !body.replay) return json({ error: 'bad replay' }, 400);
      const target = this.accountByPhone(String(body.phone));
      if (!target) return json({ error: 'unknown account' }, 404);
      let data;
      try { data = JSON.stringify(body.replay); } catch { return json({ error: 'bad replay' }, 400); }
      if (!data || data.length > REPLAY_MAX_BYTES) return json({ ok: true, dropped: 'too large' });
      this.sql().exec(
        'INSERT INTO replays (phone, mode, data, created_at) VALUES (?, ?, ?, ?)',
        target.phone, String(body.replay.mode || 'friends').slice(0, 16), data, Date.now()
      );
      // Feature-picks: starred replays (big-win auto-saves) survive in
      // their own pool; the everyday pool keeps the newest REPLAY_KEEP.
      this.sql().exec(
        `DELETE FROM replays WHERE phone = ? AND starred = 0 AND id NOT IN
           (SELECT id FROM replays WHERE phone = ? AND starred = 0 ORDER BY id DESC LIMIT ?)`,
        target.phone, target.phone, REPLAY_KEEP
      );
      this.sql().exec(
        `DELETE FROM replays WHERE phone = ? AND starred = 1 AND id NOT IN
           (SELECT id FROM replays WHERE phone = ? AND starred = 1 ORDER BY id DESC LIMIT 20)`,
        target.phone, target.phone
      );
      return json({ ok: true });
    }

    // ---------------------------------------------------------- public
    if (path === '/api/settings' && method === 'GET') {
      return json({
        announcement: this.getSetting('announcement') || '',
        maintenance: this.maintenanceOn(),
        aboutText: this.getSetting('about_text') || DEFAULT_ABOUT_TEXT,
        // Feature-picks: present only when the deployment configured
        // a Google OAuth client id (the login button stays hidden
        // until then).
        googleClientId: this.env.GOOGLE_CLIENT_ID || '',
        // Stake spec (owner, 2026-11-24): the game client builds its
        // stake pickers from the admin app's stored tier list.
        stakeTiers: this.adminStakeTiers(),
        // Build 5 (2026-11-24): the game side of the admin app's
        // switches + events — the SAME settings keys the admin app
        // writes (festival_table_on / limited_mode_on) and the SAME
        // admin_events rows, filtered to active + inside the window.
        festivalTable: this.getSetting('festival_table_on') === '1',
        limitedMode: this.getSetting('limited_mode_on') === '1',
        events: this.sql().exec(
          "SELECT id, name, kind, note, starts_at, ends_at FROM admin_events WHERE active = 1 AND starts_at <= ? AND (ends_at = 0 OR ends_at > ?) ORDER BY id DESC LIMIT 10",
          Date.now(), Date.now()
        ).toArray().map((r) => ({ id: r.id, name: r.name, kind: r.kind, note: r.note, startsAt: r.starts_at, endsAt: r.ends_at })),
      });
    }

    if (path === '/api/push/vapid-public-key' && method === 'GET') {
      return json({ publicKey: this.env.VAPID_PUBLIC_KEY || '' });
    }

    // Notify-hub (I): the active fullscreen announcement, if any.
    // Clients fetch this on every app load/refresh — while active it
    // is shown EVERY time (owner rule, not once per player).
    if (path === '/api/announcement' && method === 'GET') {
      const a = this.popupAnnouncement();
      return json(a.active
        ? { active: true, title: a.title, body: a.body, publishedAt: a.publishedAt }
        : { active: false });
    }

    // ---------------------------------------------------------- signup
    if (path === '/api/auth/signup' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const phone = String(body.phone || '').trim();
      const password = String(body.password || '');
      const name = String(body.name || '').trim().slice(0, 20);
      if (!PHONE_RE.test(phone)) {
        return json({ error: 'Enter a valid mobile number (11 digits, starting 01 — e.g. 01712345678)' }, 400);
      }
      if (password.length < 6) {
        return json({ error: 'Password must be at least 6 characters' }, 400);
      }
      if (name.length < 2) {
        return json({ error: 'Name must be at least 2 characters' }, 400);
      }
      if (this.accountByPhone(phone)) {
        return json({ error: 'This number already has an account — try logging in instead.' }, 409);
      }
      // Maintenance blocks new signups (the bootstrap admin's own
      // signup is allowed so the panel can always be reached).
      if (this.maintenanceOn() && !(this.env.ADMIN_PHONE && phone === this.env.ADMIN_PHONE)) {
        return json({ error: MAINTENANCE_MSG }, 503);
      }
      const idRow = this.sql().exec("SELECT value FROM meta WHERE key = 'next_player_id'").toArray()[0];
      const playerId = parseInt(idRow && idRow.value, 10) || 1001;
      this.sql().exec("UPDATE meta SET value = ? WHERE key = 'next_player_id'", String(playerId + 1));
      const salt = randomHex(16);
      const passHash = await hashPassword(password, salt);
      const isAdmin = this.env.ADMIN_PHONE && phone === this.env.ADMIN_PHONE ? 1 : 0;
      // Referral (Build 2): an optional ref = the referrer's Player ID.
      // Stored now; the payout lands on the new player's FIRST finished
      // game (see /internal/match-history), so empty signups earn nobody
      // anything. Unknown/self references are ignored silently.
      let referredBy = null;
      const refId = Math.floor(Number(body.ref));
      if (Number.isFinite(refId) && refId > 0) {
        const referrer = this.accountByPlayerId(refId);
        if (referrer && referrer.phone !== phone) referredBy = referrer.player_id;
      }
      this.sql().exec(
        `INSERT INTO accounts (phone, player_id, pass_hash, salt, name, photo, avatar, coins, created_at, is_admin, referred_by)
         VALUES (?, ?, ?, ?, ?, NULL, 0, 1000000, ?, ?, ?)`,
        phone, playerId, passHash, salt, name, Date.now(), isAdmin, referredBy
      );
      const fresh = this.accountByPhone(phone);
      this.touchActivity(fresh);
      const token = await this.newSession(phone, request, body && body.deviceId);
      return json({ token, profile: this.profileOf(this.accountByPhone(phone)) });
    }

    // ---------------------------------------------------------- login
    if (path === '/api/auth/login' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const phone = String(body.phone || '').trim();
      const password = String(body.password || '');
      let acct = PHONE_RE.test(phone) ? this.accountByPhone(phone) : null;
      // Feature-picks: guest accounts linked later keep their real
      // number in login_phone (the phone column stays the guest key).
      if (!acct && PHONE_RE.test(phone)) {
        const row = this.sql().exec('SELECT * FROM accounts WHERE login_phone = ?', phone).toArray()[0];
        if (row) acct = row;
      }
      if (!acct) return json({ error: 'Wrong phone number or password' }, 401);
      const candidate = await hashPassword(password, acct.salt);
      if (candidate !== acct.pass_hash) return json({ error: 'Wrong phone number or password' }, 401);
      if (acct.banned === 1) return json({ error: BANNED_MSG }, 403);
      // Bootstrap admin re-assert: the env phone is always admin.
      if (this.env.ADMIN_PHONE && phone === this.env.ADMIN_PHONE && acct.is_admin !== 1) {
        this.sql().exec('UPDATE accounts SET is_admin = 1 WHERE phone = ?', phone);
        acct.is_admin = 1;
      }
      // Maintenance blocks logins — except the admin's.
      if (this.maintenanceOn() && !this.isAdminRow(acct)) {
        return json({ error: MAINTENANCE_MSG }, 503);
      }
      this.touchActivity(acct);
      const token = await this.newSession(acct.phone, request, body && body.deviceId);
      return json({ token, profile: this.profileOf(this.accountByPhone(acct.phone)) });
    }

    // ------------------------------------------------------------ Fix 1
    // Public player profiles: tapping any player anywhere opens their
    // card. No auth required — a valid Bearer token only adds the
    // viewer's relationship for the action buttons.
    if (path === '/api/players/lookup' && method === 'GET') {
      const name = String(url.searchParams.get('name') || '').trim();
      if (!name) return json({ error: 'name required' }, 400);
      const row = this.sql().exec(
        'SELECT player_id FROM accounts WHERE name = ? COLLATE NOCASE AND banned = 0 ORDER BY wins DESC LIMIT 1',
        name
      ).toArray()[0];
      if (!row) return json({ error: 'No player with that name' }, 404);
      return json({ playerId: row.player_id });
    }

    // Level system (v5.19): public batch level lookup — the client
    // paints level badges (and, in v5.20, level frames) for other
    // players on the leaderboard, friends list and table pods, where
    // it only has their playerId. No auth required; levels are public.
    if (path === '/api/levels' && method === 'POST') {
      const body = await this.readBody(request);
      const ids = Array.isArray(body && body.playerIds)
        ? body.playerIds.map((v) => Math.floor(Number(v)) || 0).filter((v) => v > 0).slice(0, 50) : [];
      const levels = {};
      if (ids.length) {
        const rows = this.sql().exec(
          `SELECT player_id, xp_total FROM accounts WHERE player_id IN (${ids.map(() => '?').join(',')})`, ...ids
        ).toArray();
        for (const r of rows) levels[r.player_id] = levelForXp(r.xp_total || 0);
      }
      return json({ levels });
    }
    const playerMatch = path.match(/^\/api\/players\/(\d+)$/);
    if (playerMatch && method === 'GET') {
      const target = this.accountByPlayerId(Number(playerMatch[1]));
      if (!target || target.banned === 1) return json({ error: 'No player with that ID' }, 404);
      const viewer = await this.accountFor(request);
      // Feature-picks: profile privacy — private profiles show only
      // the identity basics; friends-only profiles open up to friends.
      if (viewer && viewer.phone !== target.phone) {
        const privacy = this.prefsOf(target.phone).profile_privacy;
        const isFriend = this.friendState(viewer.phone, target.phone) === 'friends';
        if (privacy === 'private' || (privacy === 'friends' && !isFriend)) {
          return json({
            playerId: target.player_id, name: target.name, photo: target.photo || null,
            avatar: target.avatar || 0, private: true,
            relation: this.friendState(viewer.phone, target.phone) || 'none',
          });
        }
      }
      return json(this.publicProfileOf(target, viewer));
    }

    // Feature-picks public auth (guest / OTP login / QR / Google).
    const fpPublic = await this.featurePicksPublicRoute(request, path, method);
    if (fpPublic) return fpPublic;

    // ------------------------------------------ separate admin app API
    // (/api/admin/app/*): its own security-pass auth, deliberately
    // BEFORE the game-session gate. The in-game admin (further down,
    // ADMIN_PHONE session based) is completely untouched.
    if (path.startsWith('/api/admin/app/')) {
      return this.adminAppRoute(request, url, path, method);
    }

    // Account-recovery request (public): lands in the admin app's
    // approval queue. Always answers ok so the form cannot be used to
    // probe which phone numbers have accounts.
    if (path === '/api/recovery/request' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPhone(String(body.phone || ''));
      if (target) {
        const pending = this.sql().exec(
          "SELECT id FROM recovery_requests WHERE phone = ? AND status = 'pending'", target.phone
        ).toArray()[0];
        if (!pending) {
          this.sql().exec(
            "INSERT INTO recovery_requests (phone, note, status, created_at) VALUES (?, ?, 'pending', ?)",
            target.phone, String(body.note || '').slice(0, 300), Date.now()
          );
        }
      }
      return json({ ok: true });
    }

    // ------------------------------------------------- crash telemetry (v5.26.3)
    // POST /api/telemetry/crash — tiny best-effort client crash reports.
    // PUBLIC (no auth, placed BEFORE the authed block on purpose): a
    // dying session cannot authenticate, and the payload is small,
    // clamped and contains no PII beyond an optional playerId. Kept in
    // DO memory only (last 200, ~1 KB each) — enough to verify the next
    // crash, deliberately not a permanent log. Admins read it at
    // GET /api/admin/telemetry (admin block below).
    if (path === '/api/telemetry/crash' && method === 'POST') {
      // Guard (v5.26.3): public + unauthenticated, so this is the only
      // flood/OOM protection the endpoint gets — byte cap BEFORE any
      // parse, per-IP 20/min, unknown kind rejected. No auth, no
      // Origin check, by design (a dying session cannot authenticate).
      if (Number(request.headers.get('content-length') || 0) > 2048) return json({ error: 'too large' }, 413);
      const tip = request.headers.get('cf-connecting-ip') || 'local';
      const nowT = Date.now();
      if (!this.telemetryRate) this.telemetryRate = new Map();
      let win = this.telemetryRate.get(tip);
      if (!win || nowT - win.start >= 60000) { win = { start: nowT, count: 0 }; this.telemetryRate.set(tip, win); }
      if (++win.count > 20) return json({ error: 'too many reports' }, 429);
      if (request.headers.get('content-length') === null) {
        // No length (chunked sender): cap by reading text first.
        const raw = await request.text();
        if (raw.length > 2048) return json({ error: 'too large' }, 413);
        try { request.__unoBody = JSON.parse(raw); } catch { request.__unoBody = null; }
      }
      const body = await this.readBody(request);
      if (!body || typeof body !== 'object') return json({ error: 'bad json' }, 400);
      const kind = ['js-error', 'unhandled-rejection', 'crash-suspected'].includes(String(body.kind || ''))
        ? String(body.kind) : null;
      if (!kind) return json({ error: 'bad kind' }, 400);
      const rec = {
        kind,
        app: String(body.app || '').slice(0, 16),
        build: String(body.build || '').slice(0, 32),
        session: String(body.session || '').slice(0, 40),
        view: String(body.view || '').slice(0, 32),
        room: String(body.room || '').slice(0, 16),
        prevView: String(body.prevView || '').slice(0, 32),
        prevRoom: String(body.prevRoom || '').slice(0, 16),
        msg: String(body.msg || '').slice(0, 200),
        src: String(body.src || '').slice(0, 200),
        line: Math.floor(Number(body.line)) || 0,
        col: Math.floor(Number(body.col)) || 0,
        stack: String(body.stack || '').slice(0, 300),
        heap: body.heap && typeof body.heap === 'object' ? {
          usedMB: Number(body.heap.usedMB) || 0,
          totalMB: Number(body.heap.totalMB) || 0,
          limitMB: Number(body.heap.limitMB) || 0,
          peakMB: Number(body.heap.peakMB) || 0,
        } : null,
        playerId: Math.floor(Number(body.playerId)) || 0,
        ts: Math.floor(Number(body.ts)) || Date.now(),
        receivedAt: Date.now(),
      };
      if (!this.telemetryReports) this.telemetryReports = [];
      this.telemetryReports.push(rec);
      if (this.telemetryReports.length > 200) this.telemetryReports.splice(0, this.telemetryReports.length - 200);
      return json({ ok: true });
    }

    // ---------------------------------------------------------- authed routes
    const acct = await this.accountFor(request);
    if (!acct) return json({ error: 'Please log in again' }, 401);
    const phone = acct.phone;

    // Shop REMOVED (v5.26.7, owner 2026-11-27): every /api/shop*
    // route — catalog, buy, equip, unequip, mine, equipped, gift,
    // bundle, daily deal, admin save — answers 410 Gone with
    // {error:'shop_removed'}. NEVER a half-open path that takes
    // coins or equips an item. (Unauthenticated callers still get
    // 401 from the gate above, before reaching here.)
    if (path === '/api/shop' || path.startsWith('/api/shop/')) {
      return json({ error: 'shop_removed' }, 410);
    }

    // Shop REMOVED (v5.26.7): the 410 above already answered every
    // /api/shop* route. handleShopRoute stays wired (its own in-file
    // gate answers 410 too) and the import above stays VERBATIM so
    // the refund migration (lag-refund-migration.diff) applies
    // cleanly — it extends the import with runShopRefund /
    // previewShopRefund / normalizePriceBasis / normalizeBundlePolicy.
    const shopRes = await handleShopRoute(this, request, path, method, url, acct);
    if (shopRes) return shopRes;

    // Feature-picks routes (exact matches; null = not ours).
    const fpResponse = await this.featurePicksRoute(request, acct, path, method, url)
      || await this.featurePicksClanRoute(request, acct, path, method, url)
      || await this.featurePicksRoute3(request, acct, path, method, url)
      || await this.featurePicksRoute4(request, acct, path, method, url);
    if (fpResponse) return fpResponse;

    if (path === '/api/auth/me' && method === 'GET') {
      // Session restore counts as showing up: streak / last-seen /
      // comeback bookkeeping rides along (idempotent per Dhaka day).
      this.touchActivity(acct);
      return json(this.profileOf(this.accountByPhone(phone)));
    }

    if (path === '/api/auth/logout' && method === 'POST') {
      const header = request.headers.get('Authorization') || '';
      const m = header.match(/^Bearer\s+(.+)$/i);
      if (m) {
        const tokenHash = await sha256Hex(m[1].trim());
        this.sql().exec('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
      }
      return json({ ok: true });
    }

    if (path === '/api/auth/name' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const name = String(body.name || '').trim().slice(0, 20);
      if (name.length < 2) return json({ error: 'Name must be at least 2 characters' }, 400);
      // Feature-picks: renames carry a 30-day cooldown (the first
      // rename is always free — name_changed_at starts at 0).
      if (name !== acct.name && acct.name_changed_at
          && Date.now() - acct.name_changed_at < 30 * 24 * 3600 * 1000) {
        const days = Math.ceil((30 * 24 * 3600 * 1000 - (Date.now() - acct.name_changed_at)) / (24 * 3600 * 1000));
        return json({ error: 'নাম আবার বদলাতে ' + days + ' দিন বাকি', cooldownDays: days }, 400);
      }
      this.sql().exec('UPDATE accounts SET name = ?, name_changed_at = ? WHERE phone = ?', name, Date.now(), phone);
      return json({ ok: true, profile: this.profileOf(this.accountByPhone(phone)) });
    }

    if (path === '/api/auth/photo' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const photo = typeof body.photo === 'string' ? body.photo : '';
      if (!photo.startsWith('data:image/jpeg')) {
        return json({ error: 'Photo must be a JPEG image' }, 400);
      }
      const comma = photo.indexOf(',');
      const b64 = comma >= 0 ? photo.slice(comma + 1) : '';
      if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
        return json({ error: 'Photo data looks broken — try another photo' }, 400);
      }
      const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
      const decodedBytes = Math.floor((b64.length * 3) / 4) - padding;
      if (decodedBytes > MAX_PHOTO_BYTES) {
        return json({ error: 'Photo is too large — pick a smaller one' }, 400);
      }
      this.sql().exec('UPDATE accounts SET photo = ? WHERE phone = ?', photo, phone);
      return json({ ok: true, profile: this.profileOf(this.accountByPhone(phone)) });
    }

    if (path === '/api/wallet/gift' && method === 'POST') {
      const today = dhakaToday();
      if (acct.last_gift === today) return json({ error: 'already' }, 409);
      // SECURITY-FIX H1: the acct snapshot is stale by the time this
      // handler runs (4x featurePicks awaits sit
      // between the snapshot and here). The old absolute write
      // `coins = acct.coins + GIFT_COINS` ERASED any debit that landed
      // in between (150M -> -100M debit -> gift resumes -> 150.2M).
      // Re-read fresh, then credit with ONE relative conditional
      // UPDATE: the `last_gift != today` guard makes the claim
      // at-most-once and the relative `coins + ?` keeps a concurrent
      // debit. 0 rows changed means a concurrent claim won -> 409.
      const fresh = this.accountByPhone(phone);
      if (!fresh) return json({ error: 'Please log in again' }, 401);
      if (fresh.last_gift === today) return json({ error: 'already' }, 409);
      // VIP pass (Build 2): VIP accounts get +50 attached to the daily
      // gift, reported separately so the client can show it.
      const vipBonus = this.isVipRow(fresh) ? 50000 : 0; // ECONOMY x1000
      const amount = GIFT_COINS + vipBonus;
      this.sql().exec(
        'UPDATE accounts SET coins = coins + ?, last_gift = ? WHERE phone = ? AND (last_gift IS NULL OR last_gift != ?)',
        amount, today, phone, today
      );
      const changed = this.sqlChanged();
      const after = this.accountByPhone(phone);
      if (changed === 0 || !after || after.last_gift !== today) {
        return json({ error: 'already' }, 409);
      }
      this.counterAdd(phone, 'coins_earned', amount);
      return json({ coins: after.coins, vipBonus });
    }

    if (path === '/api/wallet/rescue' && method === 'POST') {
      const today = dhakaToday();
      // SECURITY-FIX H1b: same stale-snapshot absolute write as gift
      // (400k -> -300k debit -> rescue resumes -> 1.4M). Re-read fresh
      // and fold the WHOLE eligibility check into the conditional
      // UPDATE's WHERE clause, so the rescue applies only against the
      // balance and flags as they stand right now.
      const fresh = this.accountByPhone(phone);
      if (!fresh) return json({ error: 'Please log in again' }, 401);
      this.sql().exec(
        'UPDATE accounts SET coins = coins + ?, last_rescue = ? WHERE phone = ? AND (last_rescue IS NULL OR last_rescue != ?) AND coins < 500000 AND last_gift = ?',
        RESCUE_COINS, today, phone, today, today
      );
      const changed = this.sqlChanged();
      const after = this.accountByPhone(phone);
      if (changed === 0 || !after || after.last_rescue !== today) {
        return json({ error: 'not eligible' }, 409);
      }
      this.counterAdd(phone, 'coins_earned', RESCUE_COINS);
      return json({ coins: after.coins });
    }

    if (path === '/api/wallet/adjust' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      // WALLET-SECURITY-1: client-posted CREDITS are gone. A client
      // that could post +2B per call could mint unlimited coins, so
      // this endpoint now accepts DEBITS ONLY (negative amounts).
      // Pot settlement moved server-side: the GameRoom reports the
      // authoritative net delta per seat to /internal/match-history
      // and the AccountsDO settles it idempotently per match key —
      // the client no longer calls this endpoint for stakes at all.
      // (The stake-rail hotfix's ±2B clamp stays as the per-call
      // sanity bound for debits.)
      const amount = clampInt(body.amount, -2000000000, 0, 0);
      if (amount === 0) return json({ error: 'wallet/adjust accepts debits only' }, 400);
      // STALE-SNAPSHOT FIX: the acct snapshot from fetch() start is
      // stale by the time the body arrives (another request may have
      // moved the balance during the await). Re-read AFTER readBody(),
      // then debit with ONE relative conditional UPDATE — the guard
      // (coins + amount >= 0) makes a concurrent debit unable to
      // overdraw. The re-read after the UPDATE verifies the guard
      // fired: no await sits between the UPDATE and the re-read, so
      // the comparison is exact (unchanged = blocked, +amount =
      // applied). The old absolute `SET coins = ?` write could clobber
      // a concurrent change (lost update) and go negative.
      const fresh = this.accountByPhone(phone);
      if (!fresh || fresh.coins + amount < 0) {
        return json({ error: 'Not enough coins' }, 400);
      }
      this.sql().exec(
        'UPDATE accounts SET coins = coins + ? WHERE phone = ? AND coins + ? >= 0',
        amount, phone, amount
      );
      const after = this.accountByPhone(phone);
      if (!after || after.coins !== fresh.coins + amount) {
        return json({ error: 'Not enough coins' }, 400);
      }
      return json({ coins: after.coins });
    }

    if (path === '/api/stats/match' && method === 'POST') {
      // WALLET-SECURITY-1: read-only now. The profile counters
      // (matches / wins / coins_won) are maintained ONLY by the
      // GameRoom's /internal/match-history report — the room is the
      // single source of truth for whether a match happened and what
      // it paid. Client-reported `won` / `coinsWon` are accepted for
      // back-compat and IGNORED: any client could otherwise inflate
      // its own wins and coins_won (the leaderboard's inputs) with no
      // proof a match happened. The client still calls this after
      // every match end to refresh its display from the authoritative
      // totals (and the fresh balance, which now reflects the
      // server-side pot settlement). NOTE: coins_won is NET from here
      // on (pot share minus stake, matching the board and weekly
      // stats); values recorded before this change stay gross —
      // forward-only, like the v5.21 clamp fix.
      await this.readBody(request);
      const fresh = this.accountByPhone(phone);
      if (!fresh) return json({ error: 'Please log in again' }, 401);
      return json({
        matches: fresh.matches, wins: fresh.wins,
        coinsWon: fresh.coins_won, coins: fresh.coins,
      });
    }

    // ------------------------------------------------- notifications (user)
    if (path === '/api/notifications' && method === 'GET') {
      // Feature-picks: mission reminder — after 20:00 Dhaka, if any
      // daily mission is unfinished or unclaimed, drop ONE reminder
      // per day into the inbox.
      const dhakaNow = new Date(Date.now() + 6 * 3600 * 1000);
      if (dhakaNow.getUTCHours() >= 20) {
        const todayNum = dhakaNow.getUTCFullYear() * 10000 + (dhakaNow.getUTCMonth() + 1) * 100 + dhakaNow.getUTCDate();
        if (this.counterGet(phone, 'mission_reminder_day') !== todayNum) {
          const open = this.missionList(phone).filter((m) => !m.claimed).length;
          if (open > 0) {
            this.counterSet(phone, 'mission_reminder_day', todayNum);
            await this.notifyUser(phone, '⏰ মিশন রিমাইন্ডার',
              'দিন শেষ হওয়ার আগেই ' + open + 'টি মিশন বাকি — শেষ করে পুরস্কার নিন!', 'mission', null);
          }
        }
      }
      // Feature-picks: notification centre — optional kind filter +
      // per-kind unread counts for the filter tabs.
      const kindFilter = String(url.searchParams.get('kind') || '').slice(0, 24);
      const rows = this.sql().exec(
        `SELECT n.id, n.title, n.body, n.target_phone, n.created_at, n.kind, n.meta,
                (r.notification_id IS NOT NULL) AS is_read
         FROM notifications n
         LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.phone = ?
         WHERE (n.target_phone IS NULL OR n.target_phone = ?)
           AND (? = '' OR n.kind = ?)
         ORDER BY n.id DESC LIMIT 50`,
        phone, phone, kindFilter, kindFilter
      ).toArray();
      const kindRows = this.sql().exec(
        `SELECT n.kind AS kind, COUNT(*) AS c FROM notifications n
         LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.phone = ?
         WHERE (n.target_phone IS NULL OR n.target_phone = ?) AND r.notification_id IS NULL
         GROUP BY n.kind`,
        phone, phone
      ).toArray();
      const kindCounts = {};
      for (const r of kindRows) kindCounts[r.kind || 'notice'] = r.c;
      return json({
        notifications: rows.map((r) => ({
          id: r.id, title: r.title, body: r.body,
          kind: r.kind || 'notice', meta: r.meta || null,
          direct: r.target_phone !== null,
          read: r.is_read === 1 || r.is_read === true,
          createdAt: r.created_at,
        })),
        kindCounts,
      });
    }

    if ((path === '/api/notifications/read' || path === '/api/notifications/read-all') && method === 'POST') {
      const body = await this.readBody(request);
      if (path === '/api/notifications/read-all' || (body && body.all === true)) {
        const rows = this.sql().exec(
          'SELECT id FROM notifications WHERE target_phone IS NULL OR target_phone = ?', phone
        ).toArray();
        for (const r of rows) {
          this.sql().exec(
            'INSERT OR IGNORE INTO notification_reads (phone, notification_id, read_at) VALUES (?, ?, ?)',
            phone, r.id, Date.now()
          );
        }
        return json({ ok: true });
      }
      const id = body && Math.floor(Number(body.id));
      if (!id) return json({ error: 'bad id' }, 400);
      this.sql().exec(
        'INSERT OR IGNORE INTO notification_reads (phone, notification_id, read_at) VALUES (?, ?, ?)',
        phone, id, Date.now()
      );
      return json({ ok: true });
    }

    if (path === '/api/notifications/unread-count' && method === 'GET') {
      const r = this.sql().exec(
        `SELECT COUNT(*) AS c FROM notifications n
         LEFT JOIN notification_reads rd ON rd.notification_id = n.id AND rd.phone = ?
         WHERE (n.target_phone IS NULL OR n.target_phone = ?) AND rd.notification_id IS NULL`,
        phone, phone
      ).toArray()[0];
      // Notify-hub: the two lobby bells split the count — `general`
      // is unread notifications EXCLUDING friend requests, and
      // `friendRequests` is the live pending-request count (accurate
      // even after the notification itself has been read).
      const g = this.sql().exec(
        `SELECT COUNT(*) AS c FROM notifications n
         LEFT JOIN notification_reads rd ON rd.notification_id = n.id AND rd.phone = ?
         WHERE (n.target_phone IS NULL OR n.target_phone = ?) AND rd.notification_id IS NULL
           AND COALESCE(n.kind, 'notice') != 'friend_request'`,
        phone, phone
      ).toArray()[0];
      const fr = this.sql().exec(
        "SELECT COUNT(*) AS c FROM friend_links WHERE phone = ? AND state = 'in'", phone
      ).toArray()[0];
      return json({
        count: r ? r.c : 0,
        general: g ? g.c : 0,
        friendRequests: fr ? fr.c : 0,
      });
    }

    // ------------------------------------------------- friends + presence (Phase 1)
    if (path === '/api/presence' && method === 'POST') {
      this.sql().exec(
        `INSERT INTO presence (phone, last_seen) VALUES (?, ?)
         ON CONFLICT(phone) DO UPDATE SET last_seen = excluded.last_seen`,
        phone, Date.now()
      );
      return json({ ok: true });
    }

    if (path === '/api/friends' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT f.other_phone, f.state, a.player_id, a.name, a.photo, a.bio, a.district, a.title_key, a.name_color, a.avatar_frame
         FROM friend_links f JOIN accounts a ON a.phone = f.other_phone
         WHERE f.phone = ? ORDER BY a.name`,
        phone
      ).toArray();
      const starRows = this.sql().exec(
        'SELECT friend_phone FROM friend_meta WHERE phone = ? AND starred = 1', phone
      ).toArray();
      const starredSet = new Set(starRows.map((r) => r.friend_phone));
      const pub = (r) => ({
        playerId: r.player_id, name: r.name, photo: r.photo || null,
        online: this.isOnline(r.other_phone),
        // Notify-hub: raw last-seen (ms epoch, null if never seen) so
        // the profile Friends page can show "X মিনিট আগে অ্যাক্টিভ ছিল".
        lastSeen: this.lastSeenAt(r.other_phone),
        bio: r.bio || '', district: r.district || null,
        title: r.title_key || 'novice', nameColor: r.name_color || null,
        avatarFrame: r.avatar_frame || 'none', // Build 4
        h2h: this.h2hVs(phone, r.other_phone), // Build 3: ⚔️ record vs this friend
        starred: starredSet.has(r.other_phone), // Feature-picks: favourite friend
      });
      const friendRows = rows.filter((r) => r.state === 'friends');
      // Feature-picks: online alert for starred friends (throttled to
      // one alert per friend per 30 minutes).
      for (const r of friendRows) {
        if (!starredSet.has(r.other_phone) || !this.isOnline(r.other_phone)) continue;
        const key = 'oa:' + r.player_id;
        if (Date.now() - this.counterGet(phone, key) < 30 * 60 * 1000) continue;
        this.counterSet(phone, key, Date.now());
        await this.notifyUser(phone, '⭐ বন্ধু অনলাইন!', r.name + ' এখন অনলাইনে আছে — খেলতে ডাকুন!', 'friend_online', null);
      }
      return json({
        friends: friendRows.map(pub),
        requests: rows.filter((r) => r.state === 'in').map(pub),
        sent: rows.filter((r) => r.state === 'out').map(pub),
      });
    }

    if (path === '/api/friends/request' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'That is your own ID' }, 400);
      if (target.banned === 1) return json({ error: 'No player with that ID' }, 404);
      if (this.blockedEither(phone, target.phone)) return json({ error: 'blocked' }, 403);
      const cur = this.friendState(phone, target.phone);
      if (cur === 'friends') return json({ ok: true, state: 'friends' });
      if (cur === 'out') return json({ ok: true, state: 'sent' });
      if (cur === 'in') {
        // They already asked me — a request back accepts instantly.
        this.setFriendState(phone, target.phone, 'friends');
        this.setFriendState(target.phone, phone, 'friends');
        return json({ ok: true, state: 'friends' });
      }
      this.setFriendState(phone, target.phone, 'out');
      this.setFriendState(target.phone, phone, 'in');
      // Notify-hub: its own kind + the requester's playerId in meta,
      // so the notification centre can render ✓/✕ actions in place
      // and the friend bell can count it separately.
      await this.notifyUser(target.phone, '👥 Friend request', acct.name + ' wants to be your friend — accept or decline right here.', 'friend_request', String(acct.player_id));
      return json({ ok: true, state: 'sent' });
    }

    if (path === '/api/friends/accept' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (this.friendState(phone, target.phone) !== 'in') {
        return json({ error: 'No pending request from that player' }, 400);
      }
      this.setFriendState(phone, target.phone, 'friends');
      this.setFriendState(target.phone, phone, 'friends');
      return json({ ok: true });
    }

    if (path === '/api/friends/decline' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (this.friendState(phone, target.phone) === 'in') {
        this.setFriendState(phone, target.phone, null);
        this.setFriendState(target.phone, phone, null);
      }
      return json({ ok: true });
    }

    if (path === '/api/friends/remove' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      this.setFriendState(phone, target.phone, null);
      this.setFriendState(target.phone, phone, null);
      return json({ ok: true });
    }

    // Invite a friend to my room: stored as a kind='invite'
    // notification (meta = room code) + a Web Push via notifyUser.
    if (path === '/api/invite' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (this.friendState(phone, target.phone) !== 'friends') {
        return json({ error: 'You can only invite friends' }, 403);
      }
      if (this.blockedEither(phone, target.phone)) return json({ error: 'blocked' }, 403);
      const gate = await this.socialGate(phone, acct, target);
      if (gate) return gate;
      const code = String((body && body.code) || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: 'Bad room code' }, 400);
      await this.notifyUser(
        target.phone,
        '🎮 Game invite',
        acct.name + ' invited you to room ' + code + ' — tap Join to hop in!',
        'invite', code
      );
      this.bumpMissions(phone, 'invite', 1);
      return json({ ok: true });
    }

    // ------------------------------------------------- match invites (notify-hub K)
    // Fullscreen friend match invite (owner pick "পুরো স্ক্রিন
    // ইনভাইট"): real-time delivery via the pending poll; offline
    // targets also get a notification + push. The INVITED player
    // picks the stake (২০/৫০/১০০/২৫০); accepting reserves a live
    // 'quick' room for the pair on the matchmaking stake rail —
    // both wallets are charged when the room turns 'playing',
    // exactly like Quick Match, and a failed balance check starts
    // nothing.
    if (path === '/api/match-invite' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'নিজেকে ইনভাইট করা যায় না' }, 400);
      if (this.friendState(phone, target.phone) !== 'friends') {
        return json({ error: 'শুধু বন্ধুদের ম্যাচ ইনভাইট পাঠানো যায়' }, 403);
      }
      if (this.blockedEither(phone, target.phone)) return json({ error: 'blocked' }, 403);
      const gate = await this.socialGate(phone, acct, target);
      if (gate) return gate;
      // BUSY RULE (owner, hard requirement): live room state
      // decides — a target seated in a started match cannot be
      // invited at all, and the inviter is told immediately.
      if (this.playerInMatch(target.player_id)) {
        return json({ error: 'এই মুহূর্তে ম্যাচে আছেন, কিছুক্ষণ পর চেষ্টা করুন।', busy: true }, 409);
      }
      await this.expireMatchInvites();
      // A fresh invite supersedes my earlier pending one to them.
      this.sql().exec(
        "UPDATE match_invites SET status = 'cancelled', resolved_at = ? WHERE from_phone = ? AND to_phone = ? AND status = 'pending'",
        Date.now(), phone, target.phone
      );
      const now = Date.now();
      const ttl = this.matchInviteTtlMs();
      this.sql().exec(
        "INSERT INTO match_invites (from_phone, to_phone, status, created_at, expires_at) VALUES (?, ?, 'pending', ?, ?)",
        phone, target.phone, now, now + ttl
      );
      const idRow = this.sql().exec(
        'SELECT id FROM match_invites WHERE from_phone = ? AND to_phone = ? ORDER BY id DESC LIMIT 1',
        phone, target.phone
      ).toArray()[0];
      const inviteId = idRow ? idRow.id : null;
      // Offline target: the invite ALSO lands as a notification +
      // push (item G). Online targets receive it in real time via
      // the pending poll, so no inbox noise for them.
      if (!this.isOnline(target.phone)) {
        await this.notifyUser(target.phone, '🎮 ম্যাচ ইনভাইট',
          acct.name + ' আপনাকে একটি স্টেক ম্যাচে ইনভাইট করেছেন — দ্রুত অ্যাপ খুলে এক্সেপ্ট করুন!',
          'match_invite', inviteId ? String(inviteId) : null);
      }
      this.bumpMissions(phone, 'invite', 1);
      return json({ ok: true, inviteId, expiresAt: now + ttl });
    }

    if (path === '/api/match-invite/pending' && method === 'GET') {
      await this.expireMatchInvites();
      const now = Date.now();
      // Delivery suppression (owner): never surface an invite while
      // the receiver is mid-match — it waits out its TTL instead.
      const iAmBusy = this.playerInMatch(acct.player_id);
      const inRows = iAmBusy ? [] : this.sql().exec(
        "SELECT * FROM match_invites WHERE to_phone = ? AND status = 'pending' AND expires_at > ? ORDER BY id DESC LIMIT 5",
        phone, now
      ).toArray();
      const incoming = inRows.map((r) => {
        const from = this.accountByPhone(r.from_phone);
        return {
          id: r.id, mode: 'classic',
          fromName: from ? from.name : 'খেলোয়াড়',
          fromPlayerId: from ? from.player_id : 0,
          fromPhoto: from ? (from.photo || null) : null,
          fromAvatar: from ? (from.avatar || '🦊') : '🦊',
          fromWins: from ? (from.wins || 0) : 0,
          createdAt: r.created_at, expiresAt: r.expires_at,
        };
      });
      const outRows = this.sql().exec(
        `SELECT * FROM match_invites WHERE from_phone = ? AND
           (status = 'pending' OR resolved_at > ?) ORDER BY id DESC LIMIT 5`,
        phone, now - 20000
      ).toArray();
      const outgoing = outRows.map((r) => {
        const to = this.accountByPhone(r.to_phone);
        const view = {
          id: r.id, status: r.status, stake: r.stake || 0,
          toName: to ? to.name : 'খেলোয়াড়',
          toPlayerId: to ? to.player_id : 0,
          createdAt: r.created_at, expiresAt: r.expires_at,
        };
        if (r.status === 'accepted') {
          view.code = r.room_code;
          view.ticket = r.from_ticket;
          view.opponent = {
            name: to ? to.name : 'খেলোয়াড়',
            photo: to ? (to.photo || null) : null,
            avatar: to ? (to.avatar || '🦊') : '🦊',
            wins: to ? (to.wins || 0) : 0,
          };
        }
        return view;
      });
      const fresh = this.accountByPhone(phone);
      return json({ incoming, outgoing, coins: fresh ? (fresh.coins || 0) : 0 });
    }

    if (path === '/api/match-invite/accept' && method === 'POST') {
      const body = await this.readBody(request);
      const stake = Math.floor(Number(body && body.stake));
      // Stake spec (owner, 2026-11-24): valid stakes are exactly the
      // admin app's stored tier list (defaults 500…1,000,000).
      if (!this.adminStakeTiers().includes(stake)) return json({ error: 'স্টেক ঠিক নেই' }, 400);
      await this.expireMatchInvites();
      const row = this.sql().exec('SELECT * FROM match_invites WHERE id = ? AND to_phone = ?',
        Math.floor(Number(body && body.id)), phone).toArray()[0];
      if (!row) return json({ error: 'ইনভাইটটি পাওয়া যায়নি' }, 404);
      if (row.status === 'expired') return json({ error: 'ইনভাইটের সময় শেষ হয়ে গেছে' }, 410);
      if (row.status !== 'pending') return json({ error: 'ইনভাইটটি আর সক্রিয় নেই' }, 409);
      const inviter = this.accountByPhone(row.from_phone);
      if (!inviter) return json({ error: 'ইনভাইটদাতাকে পাওয়া যায়নি' }, 404);
      // Either side having sat down to another match kills the start.
      if (this.playerInMatch(acct.player_id)) {
        return json({ error: 'এই মুহূর্তে ম্যাচে আছেন, কিছুক্ষণ পর চেষ্টা করুন।', busy: true }, 409);
      }
      if (this.playerInMatch(inviter.player_id)) {
        return json({ error: 'ইনভাইটদাতা এই মুহূর্তে অন্য ম্যাচে আছেন' }, 409);
      }
      // Balance gate (owner): say WHY and start nothing. The invite
      // stays pending, so a smaller stake can still be picked.
      if ((acct.coins || 0) < stake) {
        return json({ error: 'আপনার ব্যালেন্সে যথেষ্ট কয়েন নেই — আছে ' + (acct.coins || 0) + ' কয়েন, লাগবে ' + stake + '। ছোট স্টেক বেছে নিন।', insufficient: 'self' }, 402);
      }
      if ((inviter.coins || 0) < stake) {
        return json({ error: 'ইনভাইটদাতার ব্যালেন্সে যথেষ্ট কয়েন নেই — এই স্টেকে ম্যাচ শুরু হবে না।', insufficient: 'inviter' }, 402);
      }
      // Reserve the live room on the matchmaker rail: both seats
      // ticketed, stakes leave the wallets when the room turns
      // 'playing' — identical to Quick Match.
      if (!this.env.GAME_ROOM) return json({ error: 'Match service unavailable' }, 503);
      const mkPlayer = (a, ticket) => ({
        ticket, name: a.name, photo: a.photo || null, avatar: a.avatar || '🦊',
        wins: a.wins || 0, phone: a.phone, playerId: a.player_id,
        winStreak: 0, mutedUntil: a.muted_until || 0,
        cardSkin: this.effectiveSkin(a), avatarFrame: a.avatar_frame || 'none',
        // Shop REMOVED (v5.26.7): no equipped shop items any more.
        equipped: {},
      });
      const fromTicket = randomHex(16);
      const toTicket = randomHex(16);
      let code = null;
      for (let attempt = 0; attempt < 3 && !code; attempt++) {
        const candidate = randomRoomCode();
        try {
          const stub = this.env.GAME_ROOM.get(this.env.GAME_ROOM.idFromName(candidate));
          const res = await stub.fetch('https://room.internal/reserve', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: 'quick', bet: stake,
              rules: { stacking: true, challenge: false, allWild: false }, // v5.26.8: +4 challenge removed
              players: [mkPlayer(inviter, fromTicket), mkPlayer(acct, toTicket)],
            }),
          });
          if (res.ok) code = candidate;
        } catch { /* mint another code */ }
      }
      if (!code) return json({ error: 'ম্যাচ রুম তৈরি হয়নি — আবার চেষ্টা করুন' }, 502);
      this.sql().exec(
        "UPDATE match_invites SET status = 'accepted', stake = ?, room_code = ?, from_ticket = ?, to_ticket = ?, resolved_at = ? WHERE id = ?",
        stake, code, fromTicket, toTicket, Date.now(), row.id
      );
      await this.notifyUser(row.from_phone, '✅ ইনভাইট গৃহীত!',
        acct.name + ' আপনার ইনভাইট এক্সেপ্ট করেছেন — ' + stake + ' কয়েন স্টেকের ম্যাচ শুরু হচ্ছে!', 'notice', null);
      return json({
        ok: true, code, ticket: toTicket, stake, pot: stake * 2,
        opponent: { name: inviter.name, photo: inviter.photo || null, avatar: inviter.avatar || '🦊', wins: inviter.wins || 0 },
      });
    }

    if (path === '/api/match-invite/decline' && method === 'POST') {
      const body = await this.readBody(request);
      const row = this.sql().exec("SELECT * FROM match_invites WHERE id = ? AND to_phone = ? AND status = 'pending'",
        Math.floor(Number(body && body.id)), phone).toArray()[0];
      if (row) {
        this.sql().exec("UPDATE match_invites SET status = 'declined', resolved_at = ? WHERE id = ?", Date.now(), row.id);
        await this.notifyUser(row.from_phone, '❌ ইনভাইট নাকচ',
          acct.name + ' আপনার ম্যাচ ইনভাইট নাকচ করেছেন।', 'notice', null);
      }
      return json({ ok: true });
    }

    if (path === '/api/match-invite/cancel' && method === 'POST') {
      const body = await this.readBody(request);
      this.sql().exec(
        "UPDATE match_invites SET status = 'cancelled', resolved_at = ? WHERE id = ? AND from_phone = ? AND status = 'pending'",
        Date.now(), Math.floor(Number(body && body.id)), phone
      );
      return json({ ok: true });
    }

    // ------------------------------------------------- match history (Phase 1)
    if (path === '/api/history' && method === 'GET') {
      const rows = this.sql().exec(
        'SELECT * FROM match_history WHERE phone = ? ORDER BY id DESC LIMIT 20', phone
      ).toArray();
      return json({
        history: rows.map((r) => {
          let opponents = [];
          try { opponents = JSON.parse(r.opponents || '[]'); } catch { opponents = []; }
          return {
            id: r.id, mode: r.mode, won: r.won === 1,
            coinsDelta: r.coins_delta, opponents, createdAt: r.created_at,
          };
        }),
      });
    }

    // ------------------------------------------------- Build 2: rewards
    if (path === '/api/missions' && method === 'GET') {
      return json({ day: dhakaToday(), missions: this.missionList(phone) });
    }

    if (path === '/api/missions/claim' && method === 'POST') {
      const body = await this.readBody(request);
      const key = String((body && body.key) || '');
      const def = MISSION_BY_KEY[key];
      if (!def) return json({ error: 'Unknown mission' }, 400);
      const row = this.ensureMissions(phone).find((r) => r.mkey === key);
      if (!row) return json({ error: 'Unknown mission' }, 400);
      if (row.claimed === 1) return json({ error: 'Already claimed' }, 400);
      if (row.progress < def.target) return json({ error: 'Mission not complete yet' }, 400);
      this.sql().exec(
        'UPDATE daily_missions SET claimed = 1 WHERE phone = ? AND day = ? AND idx = ?',
        phone, row.day, row.idx
      );
      const coins = this.creditCoins(phone, def.reward);
      return json({ ok: true, reward: def.reward, coins });
    }

    if (path === '/api/spin' && method === 'GET') {
      const row = this.sql().exec(
        'SELECT prize FROM spin_days WHERE phone = ? AND day = ?', phone, dhakaToday()
      ).toArray()[0];
      return json({ segments: SPIN_SEGMENTS, spunToday: !!row, prize: row ? row.prize : null });
    }

    if (path === '/api/spin' && method === 'POST') {
      const today = dhakaToday();
      const existing = this.sql().exec(
        'SELECT prize FROM spin_days WHERE phone = ? AND day = ?', phone, today
      ).toArray()[0];
      if (existing) return json({ error: 'already', prize: existing.prize }, 409);
      // The server picks the segment (weighted); the client only
      // animates the wheel onto it — the prize cannot be rigged.
      const totalW = SPIN_WEIGHTS.reduce((s, w) => s + w, 0);
      let roll = Math.random() * totalW;
      let index = SPIN_SEGMENTS.length - 1;
      for (let i = 0; i < SPIN_WEIGHTS.length; i++) { roll -= SPIN_WEIGHTS[i]; if (roll <= 0) { index = i; break; } }
      const prize = SPIN_SEGMENTS[index];
      this.sql().exec('INSERT INTO spin_days (phone, day, prize) VALUES (?, ?, ?)', phone, today, prize);
      const coins = this.creditCoins(phone, prize);
      return json({ ok: true, prize, index, coins });
    }

    if (path === '/api/achievements' && method === 'GET') {
      const counters = this.countersOf(phone);
      const friends = this.friendCount(phone);
      const claimed = new Set(this.sql().exec(
        'SELECT claim_key FROM reward_claims WHERE phone = ?', phone
      ).toArray().map((r) => r.claim_key));
      const list = ACHIEVEMENTS.map((def) => {
        const progress = Math.max(0, Math.floor(def.metric(acct, counters, friends)) || 0);
        return {
          key: def.key, label: def.label, desc: def.desc, target: def.target, reward: def.reward,
          progress: Math.min(progress, def.target), unlocked: progress >= def.target,
          claimed: claimed.has('ach:' + def.key),
        };
      });
      // Feature-picks: secret achievements — label/desc stay hidden
      // until the hidden condition is met; score = sum of the rewards
      // of every unlocked badge (regular + secret).
      const secrets = SECRET_ACHIEVEMENTS.map((def) => {
        const unlocked = !!def.metric(acct, counters, friends);
        return {
          key: def.key, secret: true,
          label: unlocked ? def.label : '???',
          desc: unlocked ? 'গোপন শর্ত পূরণ হয়েছে!' : 'গোপন শর্ত — খেলতে থাকুন, হঠাৎ খুলে যাবে!',
          icon: unlocked ? def.icon : '❓',
          target: 1, reward: def.reward,
          progress: unlocked ? 1 : 0, unlocked,
          claimed: claimed.has('sec:' + def.key),
        };
      });
      const score = list.filter((a) => a.unlocked).reduce((s, a) => s + a.reward, 0)
        + secrets.filter((a) => a.unlocked).reduce((s, a) => s + a.reward, 0);
      return json({ achievements: list, secrets, score });
    }

    if (path === '/api/achievements/claim' && method === 'POST') {
      const body = await this.readBody(request);
      const key = String((body && body.key) || '');
      const def = ACH_BY_KEY[key];
      const secDef = !def ? SECRET_ACHIEVEMENTS.find((d) => d.key === key) : null;
      if (!def && !secDef) return json({ error: 'Unknown achievement' }, 400);
      const claimKey = (def ? 'ach:' : 'sec:') + key;
      const already = this.sql().exec(
        'SELECT claim_key FROM reward_claims WHERE phone = ? AND claim_key = ?', phone, claimKey
      ).toArray()[0];
      if (already) return json({ error: 'Already claimed' }, 400);
      if (def) {
        const progress = def.metric(acct, this.countersOf(phone), this.friendCount(phone));
        if (progress < def.target) return json({ error: 'Not unlocked yet' }, 400);
      } else if (!secDef.metric(acct, this.countersOf(phone), this.friendCount(phone))) {
        return json({ error: 'Not unlocked yet' }, 400);
      }
      const reward = def ? def.reward : secDef.reward;
      this.sql().exec('INSERT INTO reward_claims (phone, claim_key, created_at) VALUES (?, ?, ?)', phone, claimKey, Date.now());
      const coins = this.creditCoins(phone, reward);
      return json({ ok: true, reward, coins });
    }

    if (path === '/api/streak' && method === 'GET') {
      const claimed = new Set(this.sql().exec(
        'SELECT claim_key FROM reward_claims WHERE phone = ?', phone
      ).toArray().map((r) => r.claim_key));
      return json({
        streak: acct.login_streak || 0,
        best: acct.best_login_streak || 0,
        totalDays: acct.total_login_days || 0,
        milestones: STREAK_MILESTONES.map((m) => ({
          days: m.days, reward: m.reward,
          reached: (acct.login_streak || 0) >= m.days,
          claimed: claimed.has('streak:' + m.days),
        })),
      });
    }

    if (path === '/api/streak/claim' && method === 'POST') {
      const body = await this.readBody(request);
      const m = STREAK_MILESTONES.find((x) => x.days === Math.floor(Number(body && body.days)));
      if (!m) return json({ error: 'Unknown milestone' }, 400);
      if ((acct.login_streak || 0) < m.days) return json({ error: 'Streak not long enough yet' }, 400);
      const claimKey = 'streak:' + m.days;
      const already = this.sql().exec(
        'SELECT claim_key FROM reward_claims WHERE phone = ? AND claim_key = ?', phone, claimKey
      ).toArray()[0];
      if (already) return json({ error: 'Already claimed' }, 400);
      this.sql().exec('INSERT INTO reward_claims (phone, claim_key, created_at) VALUES (?, ?, ?)', phone, claimKey, Date.now());
      const coins = this.creditCoins(phone, m.reward);
      return json({ ok: true, reward: m.reward, coins });
    }

    if (path === '/api/comeback' && method === 'GET') {
      return json({ pending: acct.comeback_pending === 1, amount: COMEBACK_COINS });
    }

    if (path === '/api/comeback/claim' && method === 'POST') {
      if (acct.comeback_pending !== 1) return json({ error: 'No comeback bonus waiting' }, 400);
      this.sql().exec('UPDATE accounts SET comeback_pending = 0 WHERE phone = ?', phone);
      const coins = this.creditCoins(phone, COMEBACK_COINS);
      return json({ ok: true, reward: COMEBACK_COINS, coins });
    }

    if (path === '/api/mystery/claim' && method === 'POST') {
      if (this.counterGet(phone, 'box_pending') !== 1) return json({ error: 'No mystery box waiting' }, 400);
      this.counterSet(phone, 'box_pending', 0);
      const prize = 20000 + Math.floor(Math.random() * 131000); // 20000..150000 (ECONOMY x1000)
      const coins = this.creditCoins(phone, prize);
      return json({ ok: true, prize, coins });
    }

    // One summary call paints every lobby reward surface.
    if (path === '/api/rewards' && method === 'GET') {
      const missions = this.missionList(phone);
      const spinRow = this.sql().exec(
        'SELECT prize FROM spin_days WHERE phone = ? AND day = ?', phone, dhakaToday()
      ).toArray()[0];
      return json({
        missionsClaimable: missions.filter((m) => m.done && !m.claimed).length,
        missionsDone: missions.filter((m) => m.done).length,
        spinAvailable: !spinRow,
        boxPending: this.counterGet(phone, 'box_pending') === 1,
        boxGames: this.counterGet(phone, 'box_games'),
        comebackPending: acct.comeback_pending === 1,
        streak: acct.login_streak || 0,
        luckyTickets: this.sql().exec(
          'SELECT tickets FROM lucky_tickets WHERE phone = ? AND week = ?', phone, dhakaWeekMonday(0)
        ).toArray()[0]?.tickets || 0,
        referralCode: acct.player_id,
        referrals: this.counterGet(phone, 'referrals'),
        isVip: this.isVipRow(acct),
      });
    }

    if (path === '/api/lucky' && method === 'GET') {
      await this.ensureLuckyDraw();
      let lastWinners = { week: dhakaWeekMonday(-1), winners: [] };
      try { lastWinners = JSON.parse(this.getSetting('lucky_winners') || 'null') || lastWinners; } catch { /* keep default */ }
      const mine = this.sql().exec(
        'SELECT tickets FROM lucky_tickets WHERE phone = ? AND week = ?', phone, dhakaWeekMonday(0)
      ).toArray()[0];
      return json({
        week: dhakaWeekMonday(0), myTickets: mine ? mine.tickets : 0,
        prizes: LUCKY_PRIZES, lastWinners,
      });
    }

    // ------------------------------------------------- coin gifting
    if (path === '/api/gift-coins' && method === 'GET') {
      const sent = this.sql().exec(
        'SELECT COALESCE(SUM(amount), 0) AS s FROM transfers WHERE from_phone = ? AND created_at >= ?',
        phone, dayStartMs(dhakaToday())
      ).toArray()[0];
      const rows = this.sql().exec(
        `SELECT t.*, a.name AS from_name, b.name AS to_name FROM transfers t
         JOIN accounts a ON a.phone = t.from_phone JOIN accounts b ON b.phone = t.to_phone
         WHERE t.from_phone = ? OR t.to_phone = ? ORDER BY t.id DESC LIMIT 10`,
        phone, phone
      ).toArray();
      return json({
        sentToday: sent ? sent.s : 0, cap: GIFT_DAILY_CAP,
        transfers: rows.map((r) => ({
          dir: r.from_phone === phone ? 'out' : 'in',
          name: r.from_phone === phone ? r.to_name : r.from_name,
          amount: r.amount, createdAt: r.created_at,
        })),
      });
    }

    if (path === '/api/gift-coins' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'নিজেকে গিফট করা যায় না' }, 400);
      if (this.friendState(phone, target.phone) !== 'friends') {
        return json({ error: 'শুধু বন্ধুদেরই কয়েন গিফট করা যায়' }, 403);
      }
      const amount = Math.floor(Number(body && body.amount));
      if (!Number.isFinite(amount) || amount < 1) return json({ error: 'সঠিক পরিমাণ দিন' }, 400);
      const sentRow = this.sql().exec(
        'SELECT COALESCE(SUM(amount), 0) AS s FROM transfers WHERE from_phone = ? AND created_at >= ?',
        phone, dayStartMs(dhakaToday())
      ).toArray()[0];
      const sentToday = sentRow ? sentRow.s : 0;
      if (sentToday + amount > GIFT_DAILY_CAP) {
        return json({ error: 'দৈনিক গিফট লিমিট ' + GIFT_DAILY_CAP + ' কয়েন (আজ পাঠানো হয়েছে ' + sentToday + ')' }, 400);
      }
      // STALE-SNAPSHOT FIX: the acct snapshot from fetch() start is
      // stale by the time the body arrives — two concurrent gifts
      // could each pass `acct.coins < amount` on the same stale
      // balance and together overdraw the account. Re-read the
      // balance AFTER readBody() and debit with a relative
      // conditional UPDATE, verified by re-read: no await sits
      // between the checks and the debit, so no second request can
      // interleave. (Residual: two concurrent gifts can each pass
      // the daily-cap SUM before either inserts its transfer row —
      // the cap can then be exceeded by at most one gift amount; the
      // debit guard still prevents any overdraft. A strict cap needs
      // a serialized claim; out of scope here.)
      const fresh = this.accountByPhone(phone);
      if (!fresh || fresh.coins < amount) return json({ error: 'Not enough coins' }, 400);
      this.sql().exec(
        'UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?',
        amount, phone, amount
      );
      const after = this.accountByPhone(phone);
      if (!after || after.coins !== fresh.coins - amount) {
        return json({ error: 'Not enough coins' }, 400);
      }
      this.sql().exec('UPDATE accounts SET coins = coins + ? WHERE phone = ?', amount, target.phone);
      this.sql().exec(
        'INSERT INTO transfers (from_phone, to_phone, amount, created_at) VALUES (?, ?, ?, ?)',
        phone, target.phone, amount, Date.now()
      );
      await this.notifyUser(target.phone, '🎁 Coin gift', acct.name + ' আপনাকে ' + amount + ' কয়েন গিফট করেছে!', 'notice', null);
      const me = this.accountByPhone(phone);
      return json({ ok: true, coins: me ? me.coins : 0, sentToday: sentToday + amount });
    }

    // ------------------------------------------------- promo codes (user)
    if (path === '/api/promo/redeem' && method === 'POST') {
      const body = await this.readBody(request);
      const code = String((body && body.code) || '').trim().toUpperCase();
      if (!code) return json({ error: 'কোডটি লিখুন' }, 400);
      const promo = this.sql().exec('SELECT * FROM promo_codes WHERE code = ?', code).toArray()[0];
      if (!promo) return json({ error: 'কোডটি সঠিক নয়' }, 404);
      if (promo.expires_at && Date.now() > promo.expires_at) return json({ error: 'কোডটির মেয়াদ শেষ' }, 400);
      if (promo.uses >= promo.max_uses) return json({ error: 'কোডটির ব্যবহার শেষ হয়ে গেছে' }, 400);
      const used = this.sql().exec(
        'SELECT code FROM promo_redemptions WHERE code = ? AND phone = ?', code, phone
      ).toArray()[0];
      if (used) return json({ error: 'আপনি এই কোডটি আগেই ব্যবহার করেছেন' }, 400);
      this.sql().exec('INSERT INTO promo_redemptions (code, phone, created_at) VALUES (?, ?, ?)', code, phone, Date.now());
      this.sql().exec('UPDATE promo_codes SET uses = uses + 1 WHERE code = ?', code);
      const coins = this.creditCoins(phone, promo.amount);
      return json({ ok: true, amount: promo.amount, coins });
    }

    // ------------------------------------------------- profile identity
    if (path === '/api/profile/meta' && method === 'GET') {
      return json({
        districts: DISTRICTS,
        colors: Object.entries(NAME_COLORS).map(([key, v]) => ({ key, hex: v.hex, label: v.label })),
        covers: COVER_COUNT,
        titles: TITLES.map((t) => ({
          key: t.key, label: t.label, desc: t.desc, unlocked: this.titleUnlocked(acct, t),
        })),
      });
    }

    if (path === '/api/profile/customize' && method === 'POST') {
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const sets = [];
      const vals = [];
      if (body.bio !== undefined) {
        const bio = String(body.bio || '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
        sets.push('bio = ?'); vals.push(bio);
      }
      if (body.cover !== undefined) {
        const cover = Math.floor(Number(body.cover));
        if (!Number.isFinite(cover) || cover < 0 || cover >= COVER_COUNT) return json({ error: 'Bad cover' }, 400);
        sets.push('cover = ?'); vals.push(cover);
      }
      if (body.nameColor !== undefined) {
        if (body.nameColor !== null && !NAME_COLORS[String(body.nameColor)]) return json({ error: 'Bad color' }, 400);
        sets.push('name_color = ?'); vals.push(body.nameColor === null ? null : String(body.nameColor));
      }
      if (body.district !== undefined) {
        if (body.district !== null && !DISTRICTS.includes(String(body.district))) return json({ error: 'Bad district' }, 400);
        sets.push('district = ?'); vals.push(body.district === null ? null : String(body.district));
      }
      if (body.title !== undefined) {
        const def = TITLES.find((t) => t.key === String(body.title));
        if (!def) return json({ error: 'Bad title' }, 400);
        if (!this.titleUnlocked(acct, def)) return json({ error: 'এই টাইটেলটি এখনো আনলক হয়নি' }, 400);
        sets.push('title_key = ?'); vals.push(def.key);
      }
      // Build 4 cosmetics ride the same customize call.
      if (body.cardSkin !== undefined) {
        const def = SKIN_BY_KEY[String(body.cardSkin)];
        if (!def) return json({ error: 'Bad card skin' }, 400);
        if (!this.skinUnlocked(acct, def)) return json({ error: 'এই কার্ড স্কিনটি এখনো আনলক হয়নি' }, 400);
        sets.push('card_skin = ?'); vals.push(def.key);
      }
      if (body.avatarFrame !== undefined) {
        const def = FRAME_BY_KEY[String(body.avatarFrame)];
        if (!def) return json({ error: 'Bad avatar frame' }, 400);
        if (!this.frameUnlocked(acct, def)) return json({ error: 'এই ফ্রেমটি এখনো আনলক হয়নি' }, 400);
        sets.push('avatar_frame = ?'); vals.push(def.key);
      }
      if (!sets.length) return json({ error: 'Nothing to update' }, 400);
      this.sql().exec('UPDATE accounts SET ' + sets.join(', ') + ' WHERE phone = ?', ...vals, phone);
      return json({ ok: true, profile: this.profileOf(this.accountByPhone(phone)) });
    }

    // ------------------------------------------------- Build 4: cosmetics + replays
    if (path === '/api/profile/cosmetics' && method === 'GET') {
      return json({ ...this.cosmeticsOf(acct), coins: acct.coins });
    }

    // Buy a coin-priced card skin (frames are stat/VIP-earned only).
    if (path === '/api/profile/cosmetics/buy' && method === 'POST') {
      const body = await this.readBody(request);
      const kind = String((body && body.kind) || '');
      const key = String((body && body.key) || '');
      if (kind !== 'skin') return json({ error: 'শুধু কার্ড স্কিনই কয়েন দিয়ে কেনা যায়' }, 400);
      const def = SKIN_BY_KEY[key];
      if (!def || !def.price) return json({ error: 'এই স্কিনটি কেনা যায় না' }, 400);
      if (this.cosmeticOwned(phone, 'skin', key)) return json({ error: 'আপনি এই স্কিনটি আগেই কিনেছেন' }, 400);
      // SECURITY-FIX H4: the acct snapshot is stale by the time the
      // body arrives (a slow body parks at readBody while other
      // requests drain the balance). Re-read fresh for the unlock +
      // balance checks, then debit with ONE conditional UPDATE; the
      // `coins >= ?` guard makes the debit unable to overdraw (same
      // pattern as /api/wallet/adjust). The ownership row below is
      // inserted ONLY if the debit applied.
      const fresh = this.accountByPhone(phone);
      if (!fresh) return json({ error: 'Please log in again' }, 401);
      if (this.skinUnlocked(fresh, def)) return json({ error: 'এই স্কিনটি আপনি আগেই আনলক করেছেন' }, 400);
      if (fresh.coins < def.price) return json({ error: 'Not enough coins' }, 400);
      this.sql().exec('UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?', def.price, phone, def.price);
      const afterDebit = this.accountByPhone(phone);
      if (!afterDebit || afterDebit.coins !== fresh.coins - def.price) return json({ error: 'Not enough coins' }, 400);
      this.sql().exec(
        'INSERT INTO cosmetic_owned (phone, kind, item_key, created_at) VALUES (?, ?, ?, ?)',
        phone, 'skin', key, Date.now()
      );
      const me = this.accountByPhone(phone);
      return json({ ok: true, coins: me ? me.coins : 0, cosmetics: this.cosmeticsOf(me) });
    }

    // Match replays (Build 4): summaries for the profile list…
    if (path === '/api/replays' && method === 'GET') {
      const rows = this.sql().exec(
        'SELECT id, mode, data, created_at, starred FROM replays WHERE phone = ? ORDER BY id DESC LIMIT 30',
        phone
      ).toArray();
      return json({
        replays: rows.map((r) => {
          let d = null;
          try { d = JSON.parse(r.data); } catch { d = null; }
          return {
            id: r.id, mode: r.mode, createdAt: r.created_at,
            starred: r.starred === 1, // Feature-picks: big-win auto-save
            comeback: d ? this.replayAnalysis(d).comeback : false, // Feature-picks
            players: d && Array.isArray(d.seats) ? d.seats.map((s) => s.name) : [],
            winnerName: d ? (d.winnerName || '') : '',
            frames: d && Array.isArray(d.frames) ? d.frames.length : 0,
            roundNo: d ? (d.roundNo || 1) : 1,
          };
        }),
      });
    }

    // …and the full frame data for one replay (owner only).
    if (path.startsWith('/api/replays/') && method === 'GET') {
      const id = Math.floor(Number(path.slice('/api/replays/'.length)));
      if (!Number.isFinite(id) || id <= 0) return json({ error: 'bad replay id' }, 400);
      const row = this.sql().exec('SELECT * FROM replays WHERE id = ? AND phone = ?', id, phone).toArray()[0];
      if (!row) return json({ error: 'replay not found' }, 404);
      let replay = null;
      try { replay = JSON.parse(row.data); } catch { replay = null; }
      if (!replay) return json({ error: 'replay not found' }, 404);
      return json({ replay });
    }

    // Test-only staging hook (Build 2): lets the local suites move an
    // account's clock-sensitive fields (login day, last seen, streak,
    // wins, matches, coinsWon, counters) so day-based features and
    // profile/leaderboard fixtures can be tested without waiting days
    // or playing real games. Active ONLY when the UNO_TEST_BACKDATE
    // var is set (run-local.sh) — production deploys never set it.
    if (path === '/api/test/backdate' && method === 'POST') {
      if (this.env.UNO_TEST_BACKDATE !== '1') return json({ error: 'not found' }, 404);
      const body = await this.readBody(request);
      if (!body) return json({ error: 'bad json' }, 400);
      const sets = [];
      const vals = [];
      if (typeof body.lastLoginDay === 'string') { sets.push('last_login_day = ?'); vals.push(body.lastLoginDay); }
      if (Number.isFinite(Number(body.lastSeenAt))) { sets.push('last_seen_at = ?'); vals.push(Math.floor(Number(body.lastSeenAt))); }
      if (Number.isFinite(Number(body.loginStreak))) { sets.push('login_streak = ?'); vals.push(Math.floor(Number(body.loginStreak))); }
      if (Number.isFinite(Number(body.wins))) { sets.push('wins = ?'); vals.push(Math.floor(Number(body.wins))); }
      if (Number.isFinite(Number(body.matches))) { sets.push('matches = ?'); vals.push(Math.floor(Number(body.matches))); }
      if (Number.isFinite(Number(body.coinsWon))) { sets.push('coins_won = ?'); vals.push(Math.floor(Number(body.coinsWon))); }
      if (sets.length) this.sql().exec('UPDATE accounts SET ' + sets.join(', ') + ' WHERE phone = ?', ...vals, phone);
      if (body.counters && typeof body.counters === 'object') {
        for (const [k, v] of Object.entries(body.counters)) {
          if (Number.isFinite(Number(v))) this.counterSet(phone, String(k).slice(0, 40), Math.floor(Number(v)));
        }
      }
      // Feature-picks staging: account age (anniversary frame), rename
      // cooldown, raw ELO, a real ELO match through the production
      // math, and the limited-skin campaign deadline.
      if (Number.isFinite(Number(body.createdAt))) {
        this.sql().exec('UPDATE accounts SET created_at = ? WHERE phone = ?', Math.floor(Number(body.createdAt)), phone);
      }
      if (Number.isFinite(Number(body.nameChangedAt))) {
        this.sql().exec('UPDATE accounts SET name_changed_at = ? WHERE phone = ?', Math.floor(Number(body.nameChangedAt)), phone);
      }
      if (Number.isFinite(Number(body.elo))) {
        this.sql().exec('UPDATE accounts SET elo = ? WHERE phone = ?', Math.floor(Number(body.elo)), phone);
      }
      if (body.eloMatch && typeof body.eloMatch === 'object') {
        const opp = this.accountByPlayerId(body.eloMatch.opponentPlayerId);
        if (opp && opp.phone !== phone) {
          const kind = body.eloMatch.kind === 'ranked' ? 'ranked' : 'live';
          const winner = body.eloMatch.won === false ? opp.phone : phone;
          this.applyEloMatch([phone, opp.phone], winner, kind,
            'test|elo|' + phone + '|' + opp.phone + '|' + Date.now() + '|' + Math.random());
        }
      }
      if (Number.isFinite(Number(body.limitedUntil))) {
        this.setSetting('limited_skin', JSON.stringify({ key: 'sunset', until: Math.floor(Number(body.limitedUntil)) }));
      }
      // Stage this account's Division state (+ optionally the current
      // season's end) so ladder/season scenarios can be arranged.
      if (body.division && typeof body.division === 'object') {
        const season = await this.ensureDivisionSeason();
        const cur = this.divisionStateSync(phone, season);
        const d = body.division;
        const division = Math.min(9, Math.max(1, Math.floor(Number(d.division)) || cur.division));
        const rating = d.rating == null ? cur.rating : Math.floor(Number(d.rating));
        const peak = d.peakDivision == null
          ? Math.min(cur.peak_division || 9, division)
          : Math.min(9, Math.max(1, Math.floor(Number(d.peakDivision))));
        this.sql().exec(
          `UPDATE division_state SET division = ?, points = ?, matches_played = ?, rating = ?,
             peak_division = ?, season_id = ?, updated_at = ? WHERE phone = ?`,
          division,
          Math.max(0, Math.floor(Number(d.points)) || 0),
          Math.max(0, Math.floor(Number(d.matchesPlayed)) || 0),
          rating, peak, season.season_id, Date.now(), phone
        );
      }
      // Apply a real Division result against another account (by
      // Player ID) through the exact production math — outcomes:
      // 'win' (this account won), 'loss', 'draw', 'void'.
      if (body.divisionResult && typeof body.divisionResult === 'object') {
        const opp = this.accountByPlayerId(body.divisionResult.opponentPlayerId);
        if (opp && opp.phone !== phone) {
          await this.ensureDivisionSeason();
          const oc = String(body.divisionResult.outcome || 'win');
          const outcome = oc === 'draw' ? 'draw' : oc === 'void' ? 'void' : 'win';
          const winnerPhone = oc === 'loss' ? opp.phone : oc === 'win' ? phone : null;
          this.applyDivisionResult([phone, opp.phone], winnerPhone, outcome,
            'test|' + phone + '|' + opp.phone + '|' + Date.now() + '|' + Math.random());
        }
      }
      if (Number.isFinite(Number(body.divisionSeasonEndsAt))) {
        const season = await this.ensureDivisionSeason();
        this.sql().exec('UPDATE division_seasons SET ends_at = ? WHERE season_id = ?',
          Math.floor(Number(body.divisionSeasonEndsAt)), season.season_id);
      }
      // Stage the CURRENT Dhaka week's weekly_stats row (set, not
      // add) so board-seed scenarios can be arranged exactly.
      if (body.weekly && typeof body.weekly === 'object') {
        this.sql().exec(
          `INSERT INTO weekly_stats (phone, week, wins, coins) VALUES (?, ?, ?, ?)
           ON CONFLICT(phone, week) DO UPDATE SET wins = excluded.wins, coins = excluded.coins`,
          phone, dhakaWeekMonday(0),
          clampInt(body.weekly.wins, 0, 100000, 0), clampInt(body.weekly.coins, 0, 2000000000, 0) // ECONOMY: totals cap 10M -> 2B
        );
      }
      return json({ ok: true, profile: this.profileOf(this.accountByPhone(phone)) });
    }

    // ================================================= Division (user)
    if (path === '/api/division/me' && method === 'GET') {
      const data = await this.divisionMe(acct);
      return json(data);
    }

    if (path === '/api/division/rankings' && method === 'GET') {
      const season = await this.ensureDivisionSeason();
      const rankings = this.divisionRankingsSync(season).map((r) => ({
        rank: r.rank, playerId: r.playerId, name: r.name, photo: r.photo,
        nameColor: r.nameColor, title: r.title, avatarFrame: r.avatarFrame,
        division: r.division, rating: r.rating, wins: r.wins,
      }));
      return json({
        seasonId: season.season_id, seasonEndsAt: season.ends_at,
        seasonMsLeft: Math.max(0, season.ends_at - Date.now()),
        rankings,
      });
    }

    // ================================================= Build 3: Competition & Social (user)
    // ------------------------------------------------- leaderboards: weekly + ELO + ranked
    if (path === '/api/weekly-top' && method === 'GET') {
      const week = dhakaWeekMonday(0);
      const pub = (r) => ({
        playerId: r.player_id, name: r.name, photo: r.photo || null, wins: r.wins, coins: r.coins,
        nameColor: r.name_color || null, title: r.title_key || 'novice', avatarFrame: r.avatar_frame || 'none',
      });
      const byWins = this.sql().exec(
        `SELECT a.player_id, a.name, a.photo, a.name_color, a.title_key, a.avatar_frame, w.wins, w.coins FROM weekly_stats w
         JOIN accounts a ON a.phone = w.phone WHERE w.week = ?
         ORDER BY w.wins DESC, w.coins DESC LIMIT 20`, week
      ).toArray().map(pub);
      const byCoins = this.sql().exec(
        `SELECT a.player_id, a.name, a.photo, a.name_color, a.title_key, a.avatar_frame, w.wins, w.coins FROM weekly_stats w
         JOIN accounts a ON a.phone = w.phone WHERE w.week = ?
         ORDER BY w.coins DESC, w.wins DESC LIMIT 20`, week
      ).toArray().map(pub);
      return json({ week, byWins, byCoins });
    }

    if (path === '/api/elo-top' && method === 'GET') {
      const rows = this.sql().exec(
        'SELECT player_id, name, photo, elo, wins, name_color, title_key, avatar_frame FROM accounts WHERE banned = 0 ORDER BY elo DESC, wins DESC LIMIT 20'
      ).toArray();
      return json({
        top: rows.map((r) => ({
          playerId: r.player_id, name: r.name, photo: r.photo || null,
          elo: r.elo || ELO_START, tier: this.eloTierOf(r.elo || ELO_START).key, wins: r.wins || 0,
          nameColor: r.name_color || null, title: r.title_key || 'novice', avatarFrame: r.avatar_frame || 'none',
        })),
      });
    }

    if (path === '/api/ranked/me' && method === 'GET') {
      const season = this.rankedSeasonKey();
      const row = this.sql().exec(
        'SELECT * FROM ranked_seasons WHERE phone = ? AND season = ?', phone, season
      ).toArray()[0];
      const elo = acct.elo || ELO_START;
      return json({
        elo, tier: this.eloTierOf(elo).key, tierLabel: this.eloTierOf(elo).label,
        season, seasonPoints: row ? row.points : 0,
        seasonWins: row ? row.wins : 0, seasonGames: row ? row.games : 0,
        tiers: ELO_TIERS.map((t) => ({ key: t.key, label: t.label, min: t.min })),
      });
    }

    // ------------------------------------------------- head-to-head
    const h2hMatch = path.match(/^\/api\/h2h\/(\d+)$/);
    if (h2hMatch && method === 'GET') {
      const target = this.accountByPlayerId(Number(h2hMatch[1]));
      if (!target) return json({ error: 'No player with that ID' }, 404);
      const rec = this.h2hVs(phone, target.phone);
      return json({
        me: { playerId: acct.player_id, name: acct.name },
        them: { playerId: target.player_id, name: target.name },
        myWins: rec.w, theirWins: rec.l,
      });
    }

    if (path === '/api/h2h/challenge' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (this.friendState(phone, target.phone) !== 'friends') {
        return json({ error: 'You can only challenge friends' }, 403);
      }
      if (this.blockedEither(phone, target.phone)) return json({ error: 'blocked' }, 403);
      const gate = await this.socialGate(phone, acct, target);
      if (gate) return gate;
      const code = String((body && body.code) || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: 'Bad room code' }, 400);
      const rec = this.h2hVs(phone, target.phone);
      await this.notifyUser(
        target.phone, '⚔️ Head-to-head challenge',
        acct.name + ' আপনাকে 1v1 চ্যালেঞ্জ করেছে (রেকর্ড: ' + rec.w + '–' + rec.l + ')! রুম ' + code + ' — Join করুন!',
        'h2h', code
      );
      return json({ ok: true });
    }

    // 1-to-1 voice call invite (Build 3's lobby-voice: a friend room
    // both sides auto-join voice in; kind='call', meta = room code).
    if (path === '/api/call' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (this.friendState(phone, target.phone) !== 'friends') {
        return json({ error: 'You can only call friends' }, 403);
      }
      if (this.blockedEither(phone, target.phone)) return json({ error: 'blocked' }, 403);
      const gate = await this.socialGate(phone, acct, target);
      if (gate) return gate;
      const code = String((body && body.code) || '').toUpperCase().trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: 'Bad room code' }, 400);
      await this.notifyUser(
        target.phone, '📞 Voice call',
        acct.name + ' আপনাকে ভয়েস কলে ডাকছে — রুম ' + code + ', Join করুন!',
        'call', code
      );
      return json({ ok: true });
    }

    // ------------------------------------------------- blocks
    if (path === '/api/blocks' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT a.player_id, a.name FROM blocks b JOIN accounts a ON a.phone = b.other_phone
         WHERE b.phone = ? ORDER BY a.name`, phone
      ).toArray();
      return json({ blocks: rows.map((r) => ({ playerId: r.player_id, name: r.name })) });
    }

    if (path === '/api/blocks' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'You cannot block yourself' }, 400);
      this.sql().exec(
        'INSERT OR IGNORE INTO blocks (phone, other_phone, created_at) VALUES (?, ?, ?)',
        phone, target.phone, Date.now()
      );
      // Blocking also severs the friendship both ways.
      this.setFriendState(phone, target.phone, null);
      this.setFriendState(target.phone, phone, null);
      return json({ ok: true });
    }

    if (path === '/api/blocks/remove' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      this.sql().exec('DELETE FROM blocks WHERE phone = ? AND other_phone = ?', phone, target.phone);
      return json({ ok: true });
    }

    // ------------------------------------------------- direct messages
    if (path === '/api/dm/unread-count' && method === 'GET') {
      const r = this.sql().exec(
        'SELECT COUNT(*) AS c FROM dm_messages WHERE to_phone = ? AND read_at IS NULL', phone
      ).toArray()[0];
      return json({ count: r ? r.c : 0 });
    }

    if (path === '/api/dm' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT m.*, a.player_id, a.name, a.photo FROM dm_messages m
         JOIN accounts a ON a.phone = CASE WHEN m.from_phone = ? THEN m.to_phone ELSE m.from_phone END
         WHERE m.from_phone = ? OR m.to_phone = ? ORDER BY m.id DESC LIMIT 200`,
        phone, phone, phone
      ).toArray();
      const threads = new Map();
      for (const r of rows) {
        const key = r.player_id;
        if (!threads.has(key)) {
          threads.set(key, {
            playerId: r.player_id, name: r.name, photo: r.photo || null,
            lastText: r.text, lastAt: r.created_at, mine: r.from_phone === phone, unread: 0,
          });
        }
        if (r.to_phone === phone && !r.read_at) threads.get(key).unread += 1;
      }
      return json({ threads: [...threads.values()] });
    }

    if (path === '/api/dm/thread' && method === 'GET') {
      const target = this.accountByPlayerId(Number(url.searchParams.get('playerId')));
      if (!target) return json({ error: 'No player with that ID' }, 404);
      const rows = this.sql().exec(
        `SELECT * FROM dm_messages WHERE (from_phone = ? AND to_phone = ?) OR (from_phone = ? AND to_phone = ?)
         ORDER BY id DESC LIMIT 50`,
        phone, target.phone, target.phone, phone
      ).toArray().reverse();
      this.sql().exec(
        'UPDATE dm_messages SET read_at = ? WHERE to_phone = ? AND from_phone = ? AND read_at IS NULL',
        Date.now(), phone, target.phone
      );
      return json({
        with: { playerId: target.player_id, name: target.name },
        messages: rows.map((r) => ({ id: r.id, mine: r.from_phone === phone, text: r.text, createdAt: r.created_at })),
      });
    }

    if (path === '/api/dm' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'You cannot message yourself' }, 400);
      if (this.isMuted(acct)) return json({ error: 'muted', mutedUntil: acct.muted_until }, 403);
      if (this.blockedEither(phone, target.phone)) return json({ error: 'blocked' }, 403);
      if (this.friendState(phone, target.phone) !== 'friends') {
        return json({ error: 'You can only message friends' }, 403);
      }
      const text = String((body && body.text) || '').trim().slice(0, 300);
      if (!text) return json({ error: 'Empty message' }, 400);
      if (!this.chatRateOk(phone, 'dm', 1000)) return json({ error: 'Too fast — slow down a moment' }, 429);
      const prev = this.sql().exec(
        `SELECT * FROM dm_messages WHERE (from_phone = ? AND to_phone = ?) OR (from_phone = ? AND to_phone = ?)
         ORDER BY id DESC LIMIT 1`,
        phone, target.phone, target.phone, phone
      ).toArray()[0];
      this.sql().exec(
        'INSERT INTO dm_messages (from_phone, to_phone, text, created_at) VALUES (?, ?, ?, ?)',
        phone, target.phone, text, Date.now()
      );
      // Notify on a fresh conversation burst, not on every reply.
      if (!prev || prev.from_phone === target.phone || Date.now() - prev.created_at > 600000) {
        await this.notifyUser(target.phone, '💬 ' + acct.name, text, 'dm', String(acct.player_id));
      }
      return json({ ok: true });
    }

    // ------------------------------------------------- global lobby chat
    if (path === '/api/chat/global' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT g.*, a.player_id FROM global_messages g JOIN accounts a ON a.phone = g.phone
         ORDER BY g.id DESC LIMIT 30`
      ).toArray().reverse();
      return json({
        messages: rows.map((r) => ({ id: r.id, playerId: r.player_id, name: r.name, text: r.text, createdAt: r.created_at })),
        mutedUntil: acct.muted_until || 0,
      });
    }

    if (path === '/api/chat/global' && method === 'POST') {
      if (this.isMuted(acct)) return json({ error: 'muted', mutedUntil: acct.muted_until }, 403);
      const text = String(((await this.readBody(request)) || {}).text || '').trim().slice(0, 300);
      if (!text) return json({ error: 'Empty message' }, 400);
      // 1 msg/sec for everyone; non-VIP players get a 5s slow-mode.
      const gap = this.isVipRow(acct) ? 1000 : 5000;
      if (!this.chatRateOk(phone, 'global', gap)) {
        return json({ error: 'slow-mode', retryAfterMs: gap }, 429);
      }
      this.sql().exec(
        'INSERT INTO global_messages (phone, name, text, created_at) VALUES (?, ?, ?, ?)',
        phone, acct.name, text, Date.now()
      );
      return json({ ok: true });
    }

    // ------------------------------------------------- clans
    if (path === '/api/clans' && method === 'GET') {
      const rows = this.sql().exec(
        `SELECT c.id, c.name, c.tag, COUNT(m.phone) AS members,
                COALESCE(SUM(a.wins), 0) AS wins
         FROM clans c LEFT JOIN clan_members m ON m.clan_id = c.id
         LEFT JOIN accounts a ON a.phone = m.phone
         GROUP BY c.id ORDER BY wins DESC, members DESC LIMIT 20`
      ).toArray();
      return json({
        mine: this.clanBrief(phone),
        top: rows.map((r) => ({ id: r.id, name: r.name, tag: r.tag, members: r.members, wins: r.wins })),
      });
    }

    if (path === '/api/clans' && method === 'POST') {
      const body = await this.readBody(request);
      const name = String((body && body.name) || '').trim().slice(0, 24);
      const tag = String((body && body.tag) || '').trim().toUpperCase();
      if (name.length < 3) return json({ error: 'Clan name must be at least 3 characters' }, 400);
      if (!CLAN_TAG_RE.test(tag)) return json({ error: 'Tag must be 2-5 letters/digits' }, 400);
      if (this.clanBrief(phone)) return json({ error: 'You are already in a clan — leave it first' }, 400);
      const clash = this.sql().exec('SELECT id FROM clans WHERE tag = ?', tag).toArray()[0];
      if (clash) return json({ error: 'That tag is taken' }, 409);
      const inviteCode = Array.from({ length: 6 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 31)]).join('');
      this.sql().exec(
        'INSERT INTO clans (name, tag, leader_phone, created_at, invite_code) VALUES (?, ?, ?, ?, ?)',
        name, tag, phone, Date.now(), inviteCode
      );
      // NOTE: sql.exec's lastRowId is not reliable in this runtime —
      // read the row back by its UNIQUE tag instead.
      const clanRow = this.sql().exec('SELECT id FROM clans WHERE tag = ?', tag).toArray()[0];
      const clanId = clanRow ? clanRow.id : null;
      this.sql().exec(
        "INSERT INTO clan_members (phone, clan_id, joined_at, role) VALUES (?, ?, ?, 'leader')", phone, clanId, Date.now()
      );
      return json({ ok: true, clan: { id: clanId, name, tag } });
    }

    if (path === '/api/clans/join' && method === 'POST') {
      const body = await this.readBody(request);
      const clanId = Math.floor(Number(body && body.clanId));
      const clan = this.sql().exec('SELECT * FROM clans WHERE id = ?', clanId).toArray()[0];
      if (!clan) return json({ error: 'No such clan' }, 404);
      if (this.clanBrief(phone)) return json({ error: 'You are already in a clan — leave it first' }, 400);
      // Feature-picks: application-only clans take the apply route.
      if (clan.join_mode === 'apply') return json({ error: 'এই ক্ল্যানে আবেদন করে যোগ দিতে হয়', needsApply: true }, 400);
      this.sql().exec('INSERT INTO clan_members (phone, clan_id, joined_at) VALUES (?, ?, ?)', phone, clan.id, Date.now());
      return json({ ok: true, clan: { id: clan.id, name: clan.name, tag: clan.tag } });
    }

    if (path === '/api/clans/leave' && method === 'POST') {
      const brief = this.clanBrief(phone);
      if (!brief) return json({ error: 'You are not in a clan' }, 400);
      this.sql().exec('DELETE FROM clan_members WHERE phone = ?', phone);
      const clan = this.sql().exec('SELECT * FROM clans WHERE id = ?', brief.id).toArray()[0];
      const rest = this.sql().exec(
        'SELECT phone FROM clan_members WHERE clan_id = ? ORDER BY joined_at LIMIT 1', brief.id
      ).toArray();
      if (!rest.length) {
        this.sql().exec('DELETE FROM clans WHERE id = ?', brief.id);
        this.sql().exec('DELETE FROM clan_messages WHERE clan_id = ?', brief.id);
        this.sql().exec('DELETE FROM clan_treasury WHERE clan_id = ?', brief.id);
        this.sql().exec('DELETE FROM clan_contrib WHERE clan_id = ?', brief.id);
        this.sql().exec('DELETE FROM clan_week WHERE clan_id = ?', brief.id);
      } else if (clan && clan.leader_phone === phone) {
        this.sql().exec('UPDATE clans SET leader_phone = ? WHERE id = ?', rest[0].phone, brief.id);
        this.sql().exec("UPDATE clan_members SET role = 'leader' WHERE clan_id = ? AND phone = ?", brief.id, rest[0].phone);
      }
      return json({ ok: true });
    }

    if (path === '/api/clans/mine' && method === 'GET') {
      const brief = this.clanBrief(phone);
      if (!brief) return json({ clan: null });
      const clan = this.sql().exec('SELECT * FROM clans WHERE id = ?', brief.id).toArray()[0];
      const members = this.sql().exec(
        `SELECT a.player_id, a.name, a.wins, a.phone FROM clan_members m
         JOIN accounts a ON a.phone = m.phone WHERE m.clan_id = ? ORDER BY a.wins DESC`, brief.id
      ).toArray();
      const chat = this.sql().exec(
        'SELECT * FROM clan_messages WHERE clan_id = ? ORDER BY id DESC LIMIT 30', brief.id
      ).toArray().reverse();
      return json({
        clan: {
          id: clan.id, name: clan.name, tag: clan.tag,
          leaderPlayerId: (this.accountByPhone(clan.leader_phone) || {}).player_id || null,
          members: members.map((r) => ({
            playerId: r.player_id, name: r.name, wins: r.wins || 0,
            online: this.isOnline(r.phone), leader: r.phone === clan.leader_phone,
          })),
          totalWins: members.reduce((s, r) => s + (r.wins || 0), 0),
          chat: chat.map((r) => ({ id: r.id, name: r.name, text: r.text, createdAt: r.created_at, mine: r.phone === phone })),
        },
      });
    }

    if (path === '/api/clans/chat' && method === 'POST') {
      const brief = this.clanBrief(phone);
      if (!brief) return json({ error: 'You are not in a clan' }, 400);
      if (this.isMuted(acct)) return json({ error: 'muted', mutedUntil: acct.muted_until }, 403);
      const text = String(((await this.readBody(request)) || {}).text || '').trim().slice(0, 300);
      if (!text) return json({ error: 'Empty message' }, 400);
      if (!this.chatRateOk(phone, 'clan', 1000)) return json({ error: 'Too fast — slow down a moment' }, 429);
      this.sql().exec(
        'INSERT INTO clan_messages (clan_id, phone, name, text, created_at) VALUES (?, ?, ?, ?, ?)',
        brief.id, phone, acct.name, text, Date.now()
      );
      // Notify-hub (G3): push the other clan members — throttled to
      // one push per member per clan per 5 minutes so a busy chat
      // cannot flood phones; the first message of a burst always goes.
      const members = this.sql().exec('SELECT phone FROM clan_members WHERE clan_id = ?', brief.id).toArray();
      for (const m of members) {
        if (m.phone === phone) continue;
        const key = 'clanpush:' + brief.id;
        if (Date.now() - this.counterGet(m.phone, key) < 5 * 60 * 1000) continue;
        this.counterSet(m.phone, key, Date.now());
        await this.notifyUser(m.phone, '🏰 ' + brief.name, acct.name + ': ' + text, 'clan', String(brief.id));
      }
      return json({ ok: true });
    }

    // ------------------------------------------------- reports
    if (path === '/api/report' && method === 'POST') {
      const body = await this.readBody(request);
      const target = body && this.accountByPlayerId(body.playerId);
      if (!target) return json({ error: 'No player with that ID' }, 404);
      if (target.phone === phone) return json({ error: 'You cannot report yourself' }, 400);
      const reason = REPORT_REASONS.includes(String(body.reason || '')) ? String(body.reason) : 'other';
      const dup = this.sql().exec(
        'SELECT id FROM reports WHERE reporter_phone = ? AND target_phone = ? AND created_at >= ?',
        phone, target.phone, dayStartMs(dhakaToday())
      ).toArray()[0];
      if (dup) return json({ error: 'You already reported this player today' }, 409);
      this.sql().exec(
        'INSERT INTO reports (reporter_phone, target_phone, reason, detail, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        phone, target.phone, reason, String(body.detail || '').slice(0, 200), 'open', Date.now()
      );
      return json({ ok: true });
    }

    // ------------------------------------------------- tournaments (user)
    if (path === '/api/tournaments' && method === 'GET') {
      await this.maybeTournamentReminders();
      let rows = this.sql().exec('SELECT * FROM tournaments ORDER BY starts_at DESC LIMIT 30').toArray();
      for (const t of rows) await this.ensureTournamentStart(t);
      rows = this.sql().exec('SELECT * FROM tournaments ORDER BY starts_at DESC LIMIT 30').toArray();
      return json({ tournaments: rows.map((t) => this.tournamentPublic(t, phone)) });
    }

    const tourneyMatch = path.match(/^\/api\/tournaments\/(\d+)(\/register|\/withdraw)?$/);
    if (tourneyMatch && method === 'GET' && !tourneyMatch[2]) {
      let t = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', Number(tourneyMatch[1])).toArray()[0];
      if (!t) return json({ error: 'No such tournament' }, 404);
      t = await this.ensureTournamentStart(t);
      return json({ tournament: this.tournamentPublic(t, phone) });
    }

    if (tourneyMatch && method === 'POST' && tourneyMatch[2] === '/register') {
      let t = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', Number(tourneyMatch[1])).toArray()[0];
      if (!t) return json({ error: 'No such tournament' }, 404);
      t = await this.ensureTournamentStart(t);
      if (t.status !== 'open') return json({ error: 'Registration is closed' }, 400);
      const entries = this.tournamentEntries(t.id);
      if (entries.some((e) => e.phone === phone)) return json({ error: 'You are already registered' }, 409);
      // Feature-picks: clan tournaments admit only that clan's members.
      if (t.clan_id) {
        const myClan = this.sql().exec('SELECT clan_id FROM clan_members WHERE phone = ?', phone).toArray()[0];
        if (!myClan || myClan.clan_id !== t.clan_id) return json({ error: 'এটি শুধু ওই ক্ল্যানের সদস্যদের জন্য' }, 403);
      }
      if (entries.length >= t.max_players) return json({ error: 'Tournament is full' }, 400);
      // SECURITY-FIX (tournament register): the `acct` snapshot is
      // stale by the time the awaited ensureTournamentStart() above
      // returns — a slow body / concurrent drain can move the balance
      // between the check and the debit, and the unguarded relative
      // UPDATE below then overdraws the account (the debit also lands
      // BEFORE the entry INSERT, so a failed INSERT still keeps the
      // money). Re-read fresh right before the debit and debit with
      // ONE conditional UPDATE; the `coins >= ?` guard makes the debit
      // unable to overdraw (same pattern as the H4 skin-buy fix). The
      // entry row below is inserted ONLY if the debit applied — reject
      // on 0 rows changed (sqlChanged), falling back to a re-read
      // comparison when the changes() read itself fails. No await sits
      // between the re-read and the debit, so no second request can
      // interleave.
      if (t.stake > 0) {
        const freshBal = this.accountByPhone(phone);
        if (!freshBal) return json({ error: 'Please log in again' }, 401);
        if (freshBal.coins < t.stake) return json({ error: 'Not enough coins for the entry stake' }, 400);
        this.sql().exec('UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?', t.stake, phone, t.stake);
        const changed = this.sqlChanged();
        if (changed === 0) return json({ error: 'Not enough coins for the entry stake' }, 400);
        if (changed === -1) {
          const afterDebit = this.accountByPhone(phone);
          if (!afterDebit || afterDebit.coins !== freshBal.coins - t.stake) {
            return json({ error: 'Not enough coins for the entry stake' }, 400);
          }
        }
      }
      this.sql().exec(
        'INSERT INTO tournament_entries (tid, phone, seed) VALUES (?, ?, ?)',
        t.id, phone, entries.length + 1
      );
      const fresh = this.accountByPhone(phone);
      return json({ ok: true, coins: fresh ? fresh.coins : acct.coins, entryCount: entries.length + 1 });
    }

    if (tourneyMatch && method === 'POST' && tourneyMatch[2] === '/withdraw') {
      const t = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', Number(tourneyMatch[1])).toArray()[0];
      if (!t) return json({ error: 'No such tournament' }, 404);
      if (t.status !== 'open') return json({ error: 'The tournament already started' }, 400);
      const entry = this.sql().exec(
        'SELECT * FROM tournament_entries WHERE tid = ? AND phone = ?', t.id, phone
      ).toArray()[0];
      if (!entry) return json({ error: 'You are not registered' }, 400);
      this.sql().exec('DELETE FROM tournament_entries WHERE tid = ? AND phone = ?', t.id, phone);
      // Reseed the remaining entries so the bracket stays 1..n.
      const rest = this.tournamentEntries(t.id);
      rest.forEach((e, i) => {
        if (e.seed !== i + 1) this.sql().exec('UPDATE tournament_entries SET seed = ? WHERE tid = ? AND phone = ?', i + 1, t.id, e.phone);
      });
      const coins = t.stake > 0 ? this.creditCoins(phone, t.stake) : acct.coins;
      return json({ ok: true, coins });
    }

    // ------------------------------------------------- web push (user)
    if (path === '/api/push/subscribe' && method === 'POST') {
      const body = await this.readBody(request);
      const sub = body && body.subscription;
      if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
        return json({ error: 'bad subscription' }, 400);
      }
      this.sql().exec(
        `INSERT INTO push_subs (phone, endpoint, keys_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET phone = excluded.phone,
           keys_json = excluded.keys_json, updated_at = excluded.updated_at`,
        phone, sub.endpoint, JSON.stringify({ p256dh: sub.keys.p256dh, auth: sub.keys.auth }), Date.now()
      );
      return json({ ok: true });
    }

    if ((path === '/api/push/unsubscribe' && method === 'POST') ||
        (path === '/api/push/subscribe' && method === 'DELETE')) {
      const body = await this.readBody(request);
      const endpoint = body && typeof body.endpoint === 'string' ? body.endpoint : '';
      if (endpoint) this.sql().exec('DELETE FROM push_subs WHERE endpoint = ?', endpoint);
      return json({ ok: true });
    }

    // ------------------------------------------------- admin control center
    if (path.startsWith('/api/admin/')) {
      if (!this.isAdminRow(acct)) return json({ error: 'Admins only' }, 403);
      const adminPhone = phone;

      // Crash telemetry (v5.26.3): the last 200 client crash reports
      // (js errors + crash-suspected session deaths, newest first).
      // In-memory only — a DO restart clears it.
      if (path === '/api/admin/telemetry' && method === 'GET') {
        const rows = (this.telemetryReports || []).slice(-100).reverse();
        return json({ reports: rows, count: (this.telemetryReports || []).length });
      }
      // NB: the leaderboard singleton is addressed as 'global'
      // (worker.js) — any other name would be a different, empty DO.
      const boardStub = () => this.env.BOARD.get(this.env.BOARD.idFromName('global'));

      // ---- users: list / search / detail
      if (path === '/api/admin/users' && method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim();
        const rows = q
          ? this.sql().exec(
              'SELECT * FROM accounts WHERE name LIKE ? OR phone LIKE ? ORDER BY created_at DESC LIMIT 100',
              '%' + q + '%', '%' + q + '%'
            ).toArray()
          : this.sql().exec('SELECT * FROM accounts ORDER BY created_at DESC LIMIT 100').toArray();
        return json({ users: rows.map((r) => this.profileOf(r)) });
      }

      const userDetailMatch = path.match(/^\/api\/admin\/users\/(\d{6,15})$/);
      if (userDetailMatch && method === 'GET') {
        const target = this.accountByPhone(userDetailMatch[1]);
        if (!target) return json({ error: 'user not found' }, 404);
        const recent = this.sql().exec(
          `SELECT id, title, body, created_at FROM notifications
           WHERE target_phone IS NULL OR target_phone = ? ORDER BY id DESC LIMIT 10`,
          target.phone
        ).toArray();
        const sub = this.sql().exec(
          'SELECT COUNT(*) AS c FROM push_subs WHERE phone = ?', target.phone
        ).toArray()[0];
        return json({
          user: { ...this.profileOf(target), createdAt: target.created_at },
          pushSubscribed: !!(sub && sub.c > 0),
          recentNotifications: recent.map((r) => ({ id: r.id, title: r.title, body: r.body, createdAt: r.created_at })),
        });
      }

      // ---- user management actions
      if (path === '/api/admin/users/adjust-coins' && method === 'POST') {
        const body = await this.readBody(request);
        const target = body && this.accountByPhone(String(body.phone || ''));
        if (!target) return json({ error: 'user not found' }, 404);
        // No practical cap (user order 2026-11-22): balances are
        // unbounded; the clamp only keeps values safe integers.
        const amount = clampInt(body.amount, -1000000000000, 1000000000000, 0);
        const coins = Math.max(0, target.coins + amount);
        this.sql().exec('UPDATE accounts SET coins = ? WHERE phone = ?', coins, target.phone);
        if (amount > 0) this.counterAdd(target.phone, 'coins_earned', amount);
        this.audit(adminPhone, 'adjust-coins', target.phone, (amount >= 0 ? '+' : '') + amount + ' -> ' + coins);
        return json({ ok: true, coins });
      }

      if (path === '/api/admin/users/grant-all' && method === 'POST') {
        const body = await this.readBody(request);
        const amount = clampInt(body && body.amount, 1, 100000000, 0); // ECONOMY: admin grant cap raised
        if (!amount) return json({ error: 'amount required' }, 400);
        const res = this.sql().exec('UPDATE accounts SET coins = coins + ?', amount);
        const affected = res && typeof res.rowsWritten === 'number' ? res.rowsWritten : 0;
        this.audit(adminPhone, 'grant-all', null, '+' + amount + ' to ' + affected + ' users');
        return json({ ok: true, affected });
      }

      if (path === '/api/admin/users/reset-password' && method === 'POST') {
        const body = await this.readBody(request);
        const target = body && this.accountByPhone(String(body.phone || ''));
        if (!target) return json({ error: 'user not found' }, 404);
        const newPassword = String((body && body.newPassword) || '');
        if (newPassword.length < 6) return json({ error: 'Password must be at least 6 characters' }, 400);
        const salt = randomHex(16);
        const passHash = await hashPassword(newPassword, salt);
        this.sql().exec('UPDATE accounts SET pass_hash = ?, salt = ? WHERE phone = ?', passHash, salt, target.phone);
        this.sql().exec('DELETE FROM sessions WHERE phone = ?', target.phone);
        this.audit(adminPhone, 'reset-password', target.phone, 'sessions revoked');
        return json({ ok: true });
      }

      if (path === '/api/admin/users/ban' && method === 'POST') {
        const body = await this.readBody(request);
        const target = body && this.accountByPhone(String(body.phone || ''));
        if (!target) return json({ error: 'user not found' }, 404);
        if (target.phone === adminPhone) return json({ error: 'You cannot ban yourself' }, 400);
        const banned = body.banned ? 1 : 0;
        this.sql().exec('UPDATE accounts SET banned = ? WHERE phone = ?', banned, target.phone);
        if (banned) this.sql().exec('DELETE FROM sessions WHERE phone = ?', target.phone);
        this.audit(adminPhone, banned ? 'ban' : 'unban', target.phone, null);
        return json({ ok: true, banned: !!banned });
      }

      if (path === '/api/admin/users/delete' && method === 'POST') {
        const body = await this.readBody(request);
        const target = body && this.accountByPhone(String(body.phone || ''));
        if (!target) return json({ error: 'user not found' }, 404);
        if (target.phone === adminPhone) return json({ error: 'You cannot delete yourself' }, 400);
        this.sql().exec('DELETE FROM accounts WHERE phone = ?', target.phone);
        this.sql().exec('DELETE FROM sessions WHERE phone = ?', target.phone);
        this.sql().exec('DELETE FROM push_subs WHERE phone = ?', target.phone);
        this.sql().exec('DELETE FROM notification_reads WHERE phone = ?', target.phone);
        this.audit(adminPhone, 'delete-user', target.phone, target.name);
        return json({ ok: true });
      }

      // ---- overview stats
      if (path === '/api/admin/stats' && method === 'GET') {
        const one = (q) => this.sql().exec(q).toArray()[0] || {};
        const users = one('SELECT COUNT(*) AS c FROM accounts').c || 0;
        const matches = one('SELECT COALESCE(SUM(matches), 0) AS s FROM accounts').s || 0;
        const coins = one('SELECT COALESCE(SUM(coins), 0) AS s FROM accounts').s || 0;
        const notifs = one('SELECT COUNT(*) AS c FROM notifications').c || 0;
        const dayStart = Date.parse(dhakaToday() + 'T00:00:00+06:00') || 0;
        const joinedToday = this.sql().exec(
          'SELECT COUNT(*) AS c FROM accounts WHERE created_at >= ?', dayStart
        ).toArray()[0].c || 0;
        // Dashboard aggregates (admin redesign): presence-based online
        // count + game counters maintained by /internal/game-played.
        const onlineNow = this.sql().exec(
          'SELECT COUNT(*) AS c FROM presence WHERE last_seen >= ?', Date.now() - 90000
        ).toArray()[0].c || 0;
        const metaVal = (key) => {
          const r = this.sql().exec('SELECT value FROM meta WHERE key = ?', key).toArray()[0];
          return r ? Number(r.value) || 0 : 0;
        };
        const last7Days = [];
        for (let i = 6; i >= 0; i--) {
          const d = new Date(Date.now() + 6 * 3600000 - i * 86400000).toISOString().slice(0, 10);
          last7Days.push({ date: d, games: metaVal('stats:games:' + d) });
        }
        return json({
          users, matches, coins, notifications: notifs, joinedToday,
          totalUsers: users, totalGames: metaVal('stats:totalGames'),
          gamesToday: last7Days[6].games, onlineNow, totalCoins: coins, last7Days,
        });
      }

      // ---- notify (store + bounded push fan-out)
      if (path === '/api/admin/notify' && method === 'POST') {
        const body = await this.readBody(request);
        const title = String((body && body.title) || '').trim().slice(0, 80);
        const text = String((body && body.body) || '').trim().slice(0, 500);
        if (!title || !text) return json({ error: 'title and body are required' }, 400);
        const targetPhone = body && body.phone ? String(body.phone) : null;
        if (targetPhone && !this.accountByPhone(targetPhone)) {
          return json({ error: 'target user not found' }, 404);
        }
        const ins = this.sql().exec(
          'INSERT INTO notifications (target_phone, title, body, created_at) VALUES (?, ?, ?, ?)',
          targetPhone, title, text, Date.now()
        );
        const notifId = ins && typeof ins.lastRowId === 'number' ? ins.lastRowId : null;
        const subs = (targetPhone
          ? this.sql().exec('SELECT * FROM push_subs WHERE phone = ?', targetPhone)
          : this.sql().exec('SELECT * FROM push_subs')
        ).toArray();
        // Bounded fan-out: every send has a 5s timeout and failures
        // never block or fail the notify call itself.
        let pushOk = 0;
        await Promise.allSettled(subs.map(async (s) => {
          let keys = null;
          try { keys = JSON.parse(s.keys_json); } catch { keys = null; }
          if (!keys) return;
          const status = await sendPush(this.env, { endpoint: s.endpoint, keys }, { title, body: text, url: '/' });
          if (status >= 200 && status < 300) pushOk++;
          if (status === 404 || status === 410) {
            this.sql().exec('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint);
          }
        }));
        if (notifId) {
          this.sql().exec(
            'UPDATE notifications SET push_attempted = ?, push_ok = ? WHERE id = ?',
            subs.length, pushOk, notifId
          );
        }
        this.audit(adminPhone, 'notify', targetPhone, title);
        return json({ stored: true, pushAttempted: subs.length, pushOk });
      }

      if (path === '/api/admin/history' && method === 'GET') {
        const rows = this.sql().exec(
          'SELECT * FROM notifications ORDER BY id DESC LIMIT 50'
        ).toArray();
        return json({
          history: rows.map((r) => ({
            id: r.id, title: r.title, body: r.body, target: r.target_phone,
            pushAttempted: r.push_attempted, pushOk: r.push_ok, createdAt: r.created_at,
          })),
        });
      }

      // ---- leaderboard control (via the LeaderboardDO binding)
      if (path === '/api/admin/leaderboard' && method === 'GET') {
        const res = await boardStub().fetch('https://board.internal/internal/list');
        const data = await res.json().catch(() => ({ entries: [] }));
        return json({ entries: data.entries || [] });
      }
      if (path === '/api/admin/leaderboard/remove' && method === 'POST') {
        const body = await this.readBody(request);
        const name = String((body && body.name) || '');
        if (!name) return json({ error: 'name required' }, 400);
        await boardStub().fetch('https://board.internal/internal/remove', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        this.audit(adminPhone, 'leaderboard-remove', name, null);
        return json({ ok: true });
      }
      if (path === '/api/admin/leaderboard/reset' && method === 'POST') {
        await boardStub().fetch('https://board.internal/internal/reset', { method: 'POST' });
        this.audit(adminPhone, 'leaderboard-reset', null, null);
        return json({ ok: true });
      }

      // ---- live rooms
      if (path === '/api/admin/rooms' && method === 'GET') {
        const rows = this.sql().exec(
          'SELECT * FROM rooms WHERE updated_at > ? ORDER BY updated_at DESC LIMIT 100',
          Date.now() - 10 * 60 * 1000
        ).toArray();
        return json({
          rooms: rows.map((r) => ({
            code: r.code, mode: r.mode, hostName: r.host_name,
            seats: r.seats, phase: r.phase, updatedAt: r.updated_at,
          })),
        });
      }
      if (path === '/api/admin/rooms/close' && method === 'POST') {
        const body = await this.readBody(request);
        const code = String((body && body.code) || '').toUpperCase();
        if (!code) return json({ error: 'code required' }, 400);
        const stub = this.env.GAME_ROOM.get(this.env.GAME_ROOM.idFromName(code));
        await stub.fetch('https://room.internal/admin-close', { method: 'POST' }).catch(() => null);
        this.sql().exec('DELETE FROM rooms WHERE code = ?', code);
        this.audit(adminPhone, 'room-close', code, null);
        return json({ ok: true });
      }

      // ---- site settings
      if (path === '/api/admin/settings' && method === 'GET') {
        return json({
          announcement: this.getSetting('announcement') || '',
          maintenance: this.maintenanceOn(),
          aboutText: this.getSetting('about_text') || DEFAULT_ABOUT_TEXT,
        });
      }
      if (path === '/api/admin/settings' && method === 'POST') {
        const body = await this.readBody(request);
        if (!body) return json({ error: 'bad json' }, 400);
        const changes = [];
        if (typeof body.announcement === 'string') {
          this.setSetting('announcement', body.announcement.slice(0, 300));
          changes.push('announcement');
        }
        if (typeof body.aboutText === 'string') {
          this.setSetting('about_text', body.aboutText.slice(0, 4000));
          changes.push('about_text');
        }
        if (body.maintenance !== undefined) {
          this.setSetting('maintenance', body.maintenance ? '1' : '0');
          changes.push('maintenance=' + (body.maintenance ? 'on' : 'off'));
        }
        this.audit(adminPhone, 'settings', null, changes.join(', '));
        return json({
          ok: true,
          announcement: this.getSetting('announcement') || '',
          maintenance: this.maintenanceOn(),
          aboutText: this.getSetting('about_text') || DEFAULT_ABOUT_TEXT,
        });
      }

      // ---- Notify-hub (I): fullscreen announcement composer
      if (path === '/api/admin/announcement' && method === 'GET') {
        return json(this.popupAnnouncement());
      }
      if (path === '/api/admin/announcement' && method === 'POST') {
        const body = await this.readBody(request);
        const title = String((body && body.title) || '').trim().slice(0, 80);
        const text = String((body && body.body) || '').trim().slice(0, 500);
        if (!title || !text) return json({ error: 'title and body are required' }, 400);
        const publishedAt = Date.now();
        this.setPopupAnnouncement({ active: true, title, body: text, publishedAt });
        this.audit(adminPhone, 'announcement-publish', null, title);
        // G4: every player gets the inbox entry + a phone push.
        const rows = this.sql().exec('SELECT phone FROM accounts WHERE banned = 0').toArray();
        let delivered = 0;
        for (const r of rows) {
          await this.notifyUser(r.phone, '📣 ' + title, text, 'announcement', null, '/');
          delivered++;
        }
        return json({ ok: true, active: true, title, body: text, publishedAt, delivered });
      }
      if (path === '/api/admin/announcement/stop' && method === 'POST') {
        const cur = this.popupAnnouncement();
        this.setPopupAnnouncement({ active: false, title: cur.title, body: cur.body, publishedAt: cur.publishedAt });
        this.audit(adminPhone, 'announcement-stop', null, cur.title);
        return json({ ok: true, active: false });
      }

      // ---- audit log
      if (path === '/api/admin/audit' && method === 'GET') {
        const rows = this.sql().exec(
          'SELECT * FROM admin_audit ORDER BY id DESC LIMIT 100'
        ).toArray();
        return json({
          audit: rows.map((r) => ({
            id: r.id, admin: r.admin_phone, action: r.action,
            target: r.target, detail: r.detail, createdAt: r.created_at,
          })),
        });
      }

      // ---- promo codes (Build 2)
      if (path === '/api/admin/promo' && method === 'GET') {
        const rows = this.sql().exec('SELECT * FROM promo_codes ORDER BY created_at DESC LIMIT 50').toArray();
        return json({
          promos: rows.map((r) => ({
            code: r.code, amount: r.amount, maxUses: r.max_uses, uses: r.uses,
            expiresAt: r.expires_at, createdAt: r.created_at,
          })),
        });
      }
      if (path === '/api/admin/promo' && method === 'POST') {
        const body = await this.readBody(request);
        const code = String((body && body.code) || '').trim().toUpperCase();
        if (!/^[A-Z0-9_-]{4,16}$/.test(code)) return json({ error: 'Code must be 4-16 letters/digits' }, 400);
        const amount = clampInt(body && body.amount, 1, 100000000, 0); // ECONOMY: promo amount cap raised
        if (!amount) return json({ error: 'amount required' }, 400);
        const maxUses = clampInt(body && body.maxUses, 1, 100000, 1);
        const days = clampInt(body && body.expiresInDays, 0, 3650, 30);
        const expiresAt = days > 0 ? Date.now() + days * 86400000 : Date.now();
        const exists = this.sql().exec('SELECT code FROM promo_codes WHERE code = ?', code).toArray()[0];
        if (exists) return json({ error: 'That code already exists' }, 409);
        this.sql().exec(
          'INSERT INTO promo_codes (code, amount, max_uses, uses, expires_at, created_by, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
          code, amount, maxUses, expiresAt, adminPhone, Date.now()
        );
        this.audit(adminPhone, 'promo-create', code, '+' + amount + ' x' + maxUses);
        return json({ ok: true, code, amount, maxUses, expiresAt });
      }

      // ---- lucky draw: force a week's draw now (Build 2)
      if (path === '/api/admin/lucky-draw' && method === 'POST') {
        const body = await this.readBody(request);
        const week = body && typeof body.week === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.week)
          ? body.week : dhakaWeekMonday(0);
        const winners = this.runLuckyDraw(week);
        if (winners === null) return json({ error: 'That week is already drawn' }, 409);
        for (const w of winners) {
          const target = this.accountByPlayerId(w.playerId);
          if (target) {
            await this.notifyUser(target.phone, '🎟️ Weekly Lucky Draw', 'অভিনন্দন! আপনি লাকি ড্রতে ' + w.prize + ' কয়েন জিতেছেন! 🎉', 'notice', null);
          }
        }
        this.audit(adminPhone, 'lucky-draw', week, winners.map((w) => w.name + ':' + w.prize).join(', ') || 'no tickets');
        return json({ ok: true, week, winners });
      }

      // ---- Build 3: tournaments (create / list / cancel)
      if (path === '/api/admin/tournaments' && method === 'GET') {
        const rows = this.sql().exec('SELECT * FROM tournaments ORDER BY starts_at DESC LIMIT 30').toArray();
        return json({
          tournaments: rows.map((t) => ({
            id: t.id, name: t.name, startsAt: t.starts_at, maxPlayers: t.max_players,
            stake: t.stake, status: t.status, pot: t.pot,
            entryCount: this.tournamentEntries(t.id).length,
            champion: t.champion_phone ? (this.accountByPhone(t.champion_phone) || {}).name || null : null,
          })),
        });
      }
      if (path === '/api/admin/tournaments' && method === 'POST') {
        const body = await this.readBody(request);
        const name = String((body && body.name) || '').trim().slice(0, 40);
        if (name.length < 3) return json({ error: 'Tournament name must be at least 3 characters' }, 400);
        const startsAt = Math.floor(Number(body && body.startsAt));
        if (!Number.isFinite(startsAt) || startsAt <= 0) return json({ error: 'startsAt (ms epoch) required' }, 400);
        const maxPlayers = clampInt(body && body.maxPlayers, 4, 64, 8);
        const stake = clampInt(body && body.stake, 0, 100000, 0);
        this.sql().exec(
          'INSERT INTO tournaments (name, starts_at, max_players, stake, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          name, startsAt, maxPlayers, stake, 'open', adminPhone, Date.now()
        );
        const tRow = this.sql().exec(
          'SELECT id FROM tournaments WHERE created_by = ? ORDER BY id DESC LIMIT 1', adminPhone
        ).toArray()[0];
        const id = tRow ? tRow.id : null;
        this.audit(adminPhone, 'tournament-create', String(id), name + ' stake ' + stake + ' max ' + maxPlayers);
        // Notify-hub (G6): everyone hears a new tournament is coming.
        if (id) {
          const fresh = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', id).toArray()[0];
          if (fresh) await this.notifyTournamentUpcoming(fresh, adminPhone);
        }
        return json({ ok: true, id });
      }
      if (path === '/api/admin/tournaments/cancel' && method === 'POST') {
        const body = await this.readBody(request);
        const t = this.sql().exec('SELECT * FROM tournaments WHERE id = ?', Math.floor(Number(body && body.id))).toArray()[0];
        if (!t) return json({ error: 'No such tournament' }, 404);
        if (t.status !== 'open') return json({ error: 'Only an open tournament can be cancelled' }, 400);
        for (const e of this.tournamentEntries(t.id)) {
          if (t.stake > 0) this.creditCoins(e.phone, t.stake);
          await this.notifyUser(e.phone, '🏆 Tournament cancelled', '"' + t.name + '" বাতিল হয়েছে — এন্ট্রি ফি ফেরত দেওয়া হয়েছে।', 'tournament', null);
        }
        this.sql().exec("UPDATE tournaments SET status = 'cancelled' WHERE id = ?", t.id);
        this.audit(adminPhone, 'tournament-cancel', String(t.id), t.name);
        return json({ ok: true });
      }

      // ---- Build 3: player reports + mutes
      if (path === '/api/admin/reports' && method === 'GET') {
        const rows = this.sql().exec(
          `SELECT r.*, a.name AS reporter_name, a.player_id AS reporter_id,
                  b.name AS target_name, b.player_id AS target_id
           FROM reports r JOIN accounts a ON a.phone = r.reporter_phone
           JOIN accounts b ON b.phone = r.target_phone
           ORDER BY (r.status = 'open') DESC, r.id DESC LIMIT 50`
        ).toArray();
        return json({
          reports: rows.map((r) => ({
            id: r.id, reason: r.reason, detail: r.detail, status: r.status, createdAt: r.created_at,
            reporter: { playerId: r.reporter_id, name: r.reporter_name },
            target: { playerId: r.target_id, name: r.target_name, phone: r.target_phone },
          })),
        });
      }
      if (path === '/api/admin/reports/dismiss' && method === 'POST') {
        const body = await this.readBody(request);
        const id = Math.floor(Number(body && body.id));
        const r = this.sql().exec('SELECT * FROM reports WHERE id = ?', id).toArray()[0];
        if (!r) return json({ error: 'No such report' }, 404);
        this.sql().exec("UPDATE reports SET status = 'dismissed' WHERE id = ?", id);
        this.audit(adminPhone, 'report-dismiss', r.target_phone, 'report #' + id);
        return json({ ok: true });
      }
      if (path === '/api/admin/users/mute' && method === 'POST') {
        const body = await this.readBody(request);
        const target = body && this.accountByPhone(String(body.phone || ''));
        if (!target) return json({ error: 'user not found' }, 404);
        if (target.phone === adminPhone) return json({ error: 'You cannot mute yourself' }, 400);
        const hours = clampInt(body && body.hours, 0, 24 * 30, 0);
        const until = hours > 0 ? Date.now() + hours * 3600000 : 0;
        this.sql().exec('UPDATE accounts SET muted_until = ? WHERE phone = ?', until, target.phone);
        if (body && body.reportId) {
          this.sql().exec("UPDATE reports SET status = 'actioned' WHERE id = ?", Math.floor(Number(body.reportId)));
        }
        this.audit(adminPhone, hours > 0 ? 'mute' : 'unmute', target.phone, hours + 'h');
        return json({ ok: true, mutedUntil: until });
      }

      // ---- Build 3: fair-play flags (review only, no auto-bans)
      if (path === '/api/admin/fair-flags' && method === 'GET') {
        const rows = this.sql().exec(
          `SELECT f.*, a.name, a.player_id FROM fair_flags f JOIN accounts a ON a.phone = f.phone
           ORDER BY f.id DESC LIMIT 50`
        ).toArray();
        const counts = this.sql().exec(
          `SELECT f.phone, a.name, a.player_id, COUNT(*) AS c FROM fair_flags f
           JOIN accounts a ON a.phone = f.phone GROUP BY f.phone ORDER BY c DESC LIMIT 20`
        ).toArray();
        return json({
          flags: rows.map((r) => ({
            id: r.id, kind: r.kind, detail: r.detail, createdAt: r.created_at,
            player: { playerId: r.player_id, name: r.name },
          })),
          counts: counts.map((r) => ({ playerId: r.player_id, name: r.name, count: r.c })),
        });
      }

      return json({ error: 'not found' }, 404);
    }

    return json({ error: 'not found' }, 404);
  }
}
