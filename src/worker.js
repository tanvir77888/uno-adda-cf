/*
 * UNO Adda — Cloudflare Worker entry point.
 *
 * - Static client (index.html / style.css / app.js) is served from the
 *   [assets] binding (./public).
 * - /health answers directly (same contract as the Node server).
 * - WebSocket upgrades are routed to one Durable Object per room:
 *     /ws          -> a fresh room code is generated (create flows)
 *     /ws/<CODE>   -> the Durable Object named <CODE> (join / reconnect)
 *   The client protocol itself is unchanged from the Node version.
 */
import { GameRoom } from './room.js';
import { LeaderboardDO } from './leaderboard.js';
import { AccountsDO } from './accounts.js';
import { MatchmakerDO } from './matchmaker.js';

export { GameRoom, LeaderboardDO, AccountsDO, MatchmakerDO };

const STUN_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];

// GET /api/turn-credentials -> { iceServers } for WebRTC voice.
// STUN (Google) is always included. When the TURN_KEY_ID /
// TURN_KEY_API_TOKEN secrets are configured, short-lived Cloudflare
// TURN credentials are generated server-side and appended — symmetric
// NATs (common on mobile data) cannot punch through STUN alone, which
// is the classic "signaling works, no audio" failure. Any failure
// (secrets absent, API down) degrades quietly to STUN-only.
// A static card-free public relay (Metered Open Relay, community
// credentials) is also appended so CGNAT peers have a TURN path even
// when no Cloudflare TURN key exists (Cloudflare demands a payment
// method before issuing one). Disable with TURN_STATIC_OFF=1.
async function turnCredentials(env) {
  const iceServers = STUN_SERVERS.slice();
  if (!env.TURN_STATIC_OFF) {
    iceServers.push({
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turns:openrelay.metered.ca:443?transport=tcp',
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject',
    });
  }
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    try {
      const res = await fetch(
        'https://rtc.live.cloudflare.com/v1/turn/keys/' + env.TURN_KEY_ID + '/credentials/generate',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + env.TURN_KEY_API_TOKEN, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: 3600 }),
        });
      if (res.ok) {
        const data = await res.json();
        if (data && data.iceServers) iceServers.push(data.iceServers);
      }
    } catch { /* STUN-only fallback */ }
  }
  return new Response(JSON.stringify({ iceServers }), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// GET /api/app-version -> the newest Android wrapper APK + the live
// web build. Static config (no storage): bump latestVersionCode +
// versionName whenever a new wrapper ships at /UnoAdda.apk, and bump
// the web block on every client release. The web block is what the
// client's SILENT auto-update reads (v5.26.3): the running
// APP_VERSION / CLIENT_BUILD are compared against web.appVersion /
// web.clientBuild, and a mismatch reloads the page automatically —
// no popup, no banner, no tap, never mid-match. minVersionCode and
// apkSha256 are recorded for a FUTURE wrapper flow; nothing in this
// release forces a wrapper update or shows a wrapper popup around
// them. forceReload is likewise inert in this release.
const APP_VERSION_INFO = {
  latestVersionCode: 4,
  versionName: '4.0',
  apkUrl: '/UnoAdda.apk',
  changelog: [
    'অ্যাপ খোলার সময় বন্ধ হয়ে যাওয়ার সমস্যা ঠিক করা হয়েছে',
    'ব্যাক বাটন ঠিক করা হয়েছে — এখন ব্যাক চাপলে অ্যাপ থেকে বেরিয়ে যাবে না, আগের পেজে ফিরে যাবে',
    'এখন থেকে অ্যাপের ভেতর থেকেই এক চাপে আপডেট করা যাবে',
    'মাইক্রোফোন ও নোটিফিকেশনের অনুমতি আরও নির্ভরযোগ্যভাবে কাজ করবে',
  ],
  minVersionCode: 4,
  apkSha256: 'e36234a10e29dfb003315912a8bd0c4b5e6efa9c847e9186fcc72036343d8d74',
  web: {
    appVersion: '5.26.13',
    clientBuild: 'sheru-house-1',
    swCache: 'uno-adda-v56',
    forceReload: false,
  },
};

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function randomCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = '';
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
    }

    if (url.pathname === '/api/leaderboard') {
      const stub = env.BOARD.get(env.BOARD.idFromName('global'));
      return stub.fetch(request);
    }

    // Accounts (singleton DO): auth, wallet, stats, notifications,
    // web push, site settings and the admin control center.
    if (url.pathname.startsWith('/api/auth/') || url.pathname.startsWith('/api/wallet/') ||
        url.pathname.startsWith('/api/stats/') || url.pathname.startsWith('/api/admin/') ||
        url.pathname.startsWith('/api/notifications') || url.pathname.startsWith('/api/push/') ||
        url.pathname.startsWith('/api/friends') || url.pathname === '/api/presence' ||
        url.pathname === '/api/announcement' ||
        // Separate admin app: account-recovery requests (the admin
        // API itself rides the /api/admin/ prefix above).
        url.pathname.startsWith('/api/recovery') ||
        url.pathname === '/api/invite' || url.pathname.startsWith('/api/match-invite') ||
        url.pathname.startsWith('/api/history') ||
        // Feature-picks: follows, server prefs, challenges, mini
        // leagues, support tickets, community Q&A, help rails.
        url.pathname.startsWith('/api/follow') || url.pathname === '/api/unfollow' ||
        url.pathname.startsWith('/api/prefs') ||
        url.pathname.startsWith('/api/challenges') || url.pathname.startsWith('/api/leagues') ||
        url.pathname.startsWith('/api/support') || url.pathname.startsWith('/api/qa') ||
        url.pathname.startsWith('/api/help') ||
        url.pathname.startsWith('/api/missions') || url.pathname.startsWith('/api/spin') ||
        url.pathname.startsWith('/api/achievements') || url.pathname.startsWith('/api/streak') ||
        url.pathname.startsWith('/api/comeback') || url.pathname === '/api/rewards' ||
        url.pathname.startsWith('/api/mystery') || url.pathname === '/api/lucky' ||
        url.pathname.startsWith('/api/gift-coins') || url.pathname.startsWith('/api/promo') ||
        url.pathname.startsWith('/api/profile/') || url.pathname === '/api/test/backdate' ||
        // Build 3: tournaments, ranked/ELO, weekly top, H2H, calls,
        // blocks, DMs, global chat, clans, reports.
        url.pathname.startsWith('/api/tournaments') || url.pathname.startsWith('/api/clans') ||
        url.pathname.startsWith('/api/chat/') || url.pathname.startsWith('/api/dm') ||
        url.pathname.startsWith('/api/blocks') || url.pathname === '/api/report' ||
        url.pathname.startsWith('/api/h2h') || url.pathname === '/api/call' ||
        url.pathname === '/api/weekly-top' || url.pathname === '/api/elo-top' ||
        url.pathname.startsWith('/api/ranked') ||
        // Build 4: match replays (list + viewer data).
        url.pathname.startsWith('/api/replays') ||
        // Division ladder (me + rankings).
        url.pathname.startsWith('/api/division') ||
        // Fix package: public player profiles (tap-to-view cards).
        url.pathname.startsWith('/api/players') ||
        // Level system (v5.19): public batch level lookup.
        url.pathname === '/api/levels' ||
        // Crash telemetry (v5.26.3): tiny best-effort client reports
        // (js errors + crash-suspected session liveness). No auth —
        // a dying session's token may already be dead; the payload
        // carries no names, chat text or coin values.
        url.pathname === '/api/telemetry/crash' ||
        // Shop REMOVED (v5.26.7): /api/shop* still routes here so
        // AccountsDO can answer 410 Gone with {error:'shop_removed'}.
        url.pathname.startsWith('/api/shop') ||
        url.pathname === '/api/settings') {
      const stub = env.ACCOUNTS.get(env.ACCOUNTS.idFromName('accounts'));
      return stub.fetch(request);
    }

    if (url.pathname === '/api/turn-credentials' && request.method === 'GET') {
      return turnCredentials(env);
    }

    if (url.pathname === '/api/app-version' && request.method === 'GET') {
      return new Response(JSON.stringify(APP_VERSION_INFO), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    // Live matchmaking (singleton DO): the client opens this socket,
    // sends find_match, and is handed a room code + join ticket.
    if (url.pathname === '/ws-match') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('expected a websocket upgrade', { status: 426 });
      }
      const stub = env.MATCHMAKER.get(env.MATCHMAKER.idFromName('matchmaker'));
      return stub.fetch(request);
    }

    if (url.pathname === '/ws' || url.pathname.startsWith('/ws/')) {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('expected a websocket upgrade', { status: 426 });
      }
      const code = url.pathname === '/ws'
        ? randomCode()
        : url.pathname.slice('/ws/'.length).toUpperCase();
      const stub = env.GAME_ROOM.get(env.GAME_ROOM.idFromName(code));
      return stub.fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};
