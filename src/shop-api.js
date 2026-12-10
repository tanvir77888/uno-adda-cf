/*
 * UNO Adda — Shop API (Package 3, v5.20).
 *
 * Coin shop on the HOMEPAGE / LOBBY ONLY. All purchases are paid in
 * coins (free play money — never real money). This module is deliberately
 * standalone: it takes the AccountsDO instance (`accounts`) as the first
 * argument of every handler, so it never imports accounts.js internals.
 * The coordinator mounts it (see WIRING at the bottom of this file).
 *
 * FRAMES WARNING — shop frames vs level frames are DIFFERENT designs
 * by owner rule. Level frames (public/assets/frames/lvl01.png …
 * lvl50_max.png) are EARNED by XP (v5.19 level system) and are NEVER
 * sold. The shop sells only `frame_gold` (public/assets/shop/
 * frame_gold.png) — a different, shop-only gold design. Never add a
 * level-frame tier to SHOP_ITEMS, and never sell a level frame here.
 *
 * Prices below are SEED DEFAULTS ONLY — the admin changes them from
 * the admin app (POST /api/shop/admin/save). Do not treat these numbers
 * as final; the admin price is the source of truth once edited.
 * (dailydeal_tag is seeded at 5,000 — owner-finalized 2026-11-26,
 * changeable from the admin panel like any other price.)
 *
 * Validity: 'permanent' (owned forever) or a number of days (timed —
 * owned_until is a ms epoch; an expired item stops working and may be
 * bought again). gift_box is the only consumable: a single-use item,
 * re-buyable any time; its shop_owned row is just the last-purchase
 * record (owned_until NULL).
 *
 * Item 18 (owner's rule): every NEW shop product gets an
 * announcement-style popup at game entry, REPEATEDLY, at least 4–5
 * times per Dhaka day (NOT once per player). That popup lives on the
 * client (public/shop.js — shouldShowNewProductPopup /
 * newProductPopupHtml); the server's part is the `isNew` flag on
 * listShop items, computed from a `shop_new_since` settings row
 * ({key: first-seen epoch ms}) written by seedShop() for the launch
 * catalog and by adminSave() for any brand-new key. A product counts
 * as new for SHOP_NEW_WINDOW_MS after it first appears. No in-game
 * toast banners ever — the popup is a game-entry overlay only.
 *
 * EQUIP SYSTEM (v5.22 shop-apply): buying records ownership; USING
 * is a separate step. Every item has a `slot` (see SHOP_SLOTS) — one
 * active item per slot. POST /api/shop/equip equips/unequips (server
 * validates ownership + ownedUntil on every call); GET
 * /api/shop/equipped returns the caller's active map. Equipped rows
 * are re-validated on every read — an expired item stops applying
 * automatically (lazy cleanup deletes the stale row). gift_box is a
 * consumable and bundle_chest is a collectible: both have slot 'none'
 * and cannot be equipped. A product the admin adds later MUST declare
 * a slot (admin form) or it lands in 'none' and shows as a
 * collectible — never silently dead.
 */

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export const SHOP_ASSET_DIR = 'assets/shop/';
export const SHOP_NEW_WINDOW_MS = 7 * 86400000; // a product is "new" for 7 days
export const SHOP_MAX_POPUPS_PER_DAY = 5; // item 18: up to 5x per Dhaka day

// ---------------------------------------------------------------- catalog
// SEED DEFAULT prices — the admin changes them (see header). validity:
// 'permanent' or a number of days. special: shown with the special-offer
// animation. consumable: gift_box only.
export const SHOP_ITEMS = [
  { key: 'frame_gold', name: 'সোনালি ফ্রেম', desc: 'প্রোফাইলে ঝলমলে সোনালি ফ্রেম — দোকানের নিজস্ব ডিজাইন, লেভেল ফ্রেম থেকে আলাদা।', image: 'assets/shop/frame_gold.png', price: 50000, validity: 'permanent', special: false, consumable: false, slot: 'frame' },
  { key: 'cardback_midnight', name: 'মিডনাইট কার্ড ব্যাক', desc: 'গভীর রাতের নীল-কালো কার্ড ব্যাক।', image: 'assets/shop/cardback_midnight.png', price: 25000, validity: 'permanent', special: false, consumable: false, slot: 'cardback' },
  { key: 'cardback_neon', name: 'নিয়ন কার্ড ব্যাক', desc: 'উজ্জ্বল নিয়ন আলোর কার্ড ব্যাক।', image: 'assets/shop/cardback_neon.png', price: 25000, validity: 'permanent', special: false, consumable: false, slot: 'cardback' },
  { key: 'cardtheme_fan', name: 'ফ্যান কার্ড থিম', desc: 'ফ্যানদের জন্য বিশেষ কার্ড থিম।', image: 'assets/shop/cardtheme_fan.png', price: 30000, validity: 'permanent', special: false, consumable: false, slot: 'cardtheme' },
  { key: 'emoji_pack', name: 'ইমোজি প্যাক', desc: 'চ্যাট আর টেবিলে ব্যবহারের মজার ইমোজি সেট।', image: 'assets/shop/emoji_pack.png', price: 15000, validity: 'permanent', special: false, consumable: false, slot: 'emoji' },
  { key: 'nameglow_plate', name: 'নামের ঝলকানি প্লেট', desc: 'আপনার নামের পাশে ঝলমলে গ্লো প্লেট।', image: 'assets/shop/nameglow_plate.png', price: 40000, validity: 'permanent', special: false, consumable: false, slot: 'nameglow' },
  { key: 'entry_portal', name: 'এন্ট্রি পোর্টাল', desc: 'টেবিলে ঢোকার সময় পোর্টাল এফেক্ট — ৩০ দিনের জন্য।', image: 'assets/shop/entry_portal.png', price: 35000, validity: 30, special: false, consumable: false, slot: 'entry' },
  { key: 'win_trophy', name: 'জয়ের ট্রফি উদযাপন', desc: 'জিতলে ট্রফি উদযাপন এনিমেশন — ৭ দিনের জন্য।', image: 'assets/shop/win_trophy.png', price: 30000, validity: 7, special: false, consumable: false, slot: 'win' },
  { key: 'gift_box', name: 'গিফট বক্স', desc: 'বন্ধুকে পাঠানোর উপহার — একবার ব্যবহারের আইটেম, যতবার খুশি কিনুন।', image: 'assets/shop/gift_box.png', price: 10000, validity: 'permanent', special: false, consumable: true, slot: 'none' },
  { key: 'bundle_chest', name: 'বান্ডেল চেস্ট', desc: 'একসাথে অনেক আইটেমের বড় বান্ডেল বাক্স।', image: 'assets/shop/bundle_chest.png', price: 100000, validity: 'permanent', special: false, consumable: false, slot: 'none' },
  { key: 'dailydeal_tag', name: 'ডেইলি ডিল ট্যাগ', desc: 'আজকের বিশেষ ডিল — স্পেশাল অফার দামে, মাত্র ১ দিনের জন্য!', image: 'assets/shop/dailydeal_tag.png', price: 5000, validity: 1, special: true, consumable: false, slot: 'deal' },
  { key: 'limited_crown', name: 'লিমিটেড ক্রাউন', desc: 'সীমিত সময়ের রাজকীয় মুকুট — ৩০ দিনের জন্য।', image: 'assets/shop/limited_crown.png', price: 200000, validity: 30, special: true, consumable: false, slot: 'crown' },
  { key: 'table_theme', name: 'টেবিল থিম', desc: 'গেম টেবিলের নতুন থিম — আপনার টেবিল, আপনার স্টাইল।', image: 'assets/shop/table_theme.png', price: 75000, validity: 'permanent', special: false, consumable: false, slot: 'table' },
  { key: 'season_crescent', name: 'সিজন ক্রিসেন্ট', desc: 'এই সিজনের বিশেষ চাঁদ আইটেম — ৩০ দিনের জন্য।', image: 'assets/shop/season_crescent.png', price: 50000, validity: 30, special: true, consumable: false, slot: 'season' },
  { key: 'clan_flag', name: 'ক্ল্যান ফ্ল্যাগ', desc: 'আপনার ক্ল্যানের পতাকা — গর্বের চিহ্ন।', image: 'assets/shop/clan_flag.png', price: 20000, validity: 'permanent', special: false, consumable: false, slot: 'clan' },
  { key: 'vip_badge', name: 'VIP ব্যাজ', desc: 'VIP ব্যাজ — ৩০ দিনের জন্য VIP মর্যাদা।', image: 'assets/shop/vip_badge.png', price: 500000, validity: 30, special: false, consumable: false, slot: 'vip' },
];
export const SHOP_ITEM_BY_KEY = Object.fromEntries(SHOP_ITEMS.map((i) => [i.key, i]));

// The daily-deal price 5,000 is owner-finalized (2026-11-26),
// changeable from the admin panel like any other price — it is no
// longer a placeholder awaiting a real price. The admin UI still
// flags the seed/default price (list badge + edit-form note) via
// this helper.
export const DAILYDEAL_PLACEHOLDER_PRICE = 5000;
export function isPlaceholderPrice(item) {
  return !!item && item.key === 'dailydeal_tag' && Math.floor(Number(item.price)) === DAILYDEAL_PLACEHOLDER_PRICE;
}

// Gift + bundle (owner decisions 2026-11-25 17:05):
// a gift_box sends GIFT_COINS to another player (POST /api/shop/gift);
// buying a bundle_chest grants its four components permanently.
export const GIFT_COINS = 10000;
export const BUNDLE_CHEST_COMPONENTS = ['frame_gold', 'cardback_neon', 'emoji_pack', 'nameglow_plate'];

// Equip slots — one active item per slot. 'none' = no equip slot
// (gift_box consumable, bundle_chest collectible). An admin-added
// product MUST pick a slot in the admin form; unknown keys fall back
// to 'none' so a future item is never silently dead — it shows as a
// collectible until the admin assigns its slot. The fallback is
// surfaced as a save warning, never silent (see upsertShopItem).
export const SHOP_SLOTS = {
  frame: 'ফ্রেম', cardback: 'কার্ড ব্যাক', cardtheme: 'কার্ড থিম',
  emoji: 'ইমোজি', nameglow: 'নামের গ্লো', entry: 'এন্ট্রি এফেক্ট',
  win: 'জয়ের উদযাপন', table: 'টেবিল থিম', crown: 'মুকুট',
  vip: 'VIP ব্যাজ', season: 'সিজন', clan: 'ক্ল্যান', deal: 'ডেইলি ডিল',
  none: 'সংগ্রহ (পরার জায়গা নেই)',
};
export const SHOP_SLOT_BY_KEY = Object.fromEntries(SHOP_ITEMS.map((i) => [i.key, i.slot]));
export function slotForItem(item) {
  if (!item) return 'none';
  if (item.slot && SHOP_SLOTS[item.slot]) return item.slot;
  return SHOP_SLOT_BY_KEY[item.key] || 'none';
}

// Extra shop art (not buyable items): home-screen shop icon,
// special-offer banner, item-18 popup panel background.
export const SHOP_ICON = 'assets/shop/shop_icon.png';
export const SHOP_OFFER_BANNER = 'assets/shop/offer_banner.png';
export const SHOP_POPUP_PANEL = 'assets/shop/popup_panel.png';

// ---------------------------------------------------------------- DDL
export const SHOP_ITEMS_DDL = `CREATE TABLE IF NOT EXISTS shop_items (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  desc TEXT NOT NULL DEFAULT '',
  image TEXT NOT NULL,
  price INTEGER NOT NULL DEFAULT 0,
  validity TEXT NOT NULL DEFAULT 'permanent',
  special INTEGER NOT NULL DEFAULT 0,
  slot TEXT NOT NULL DEFAULT 'none'
)`;
export const SHOP_OWNED_DDL = `CREATE TABLE IF NOT EXISTS shop_owned (
  phone TEXT NOT NULL,
  key TEXT NOT NULL,
  owned_until INTEGER,
  PRIMARY KEY (phone, key)
)`;
// One active item per equip slot per player.
export const SHOP_EQUIPPED_DDL = `CREATE TABLE IF NOT EXISTS shop_equipped (
  phone TEXT NOT NULL,
  slot TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (phone, slot)
)`;

// ---------------------------------------------------------------- helpers
// validity: 'permanent' | number-of-days | numeric string.
// Returns { kind: 'permanent' } | { kind: 'timed', days } | null (invalid).
export function parseValidity(v) {
  if (v === 'permanent' || v === 'perm' || v == null) return { kind: 'permanent', days: 0 };
  const n = Math.floor(Number(v));
  if (Number.isFinite(n) && n > 0) return { kind: 'timed', days: n };
  return null;
}

export function validityLabel(v) {
  const p = parseValidity(v);
  if (!p) return 'স্থায়ী';
  return p.kind === 'permanent' ? 'স্থায়ী' : p.days + ' দিন';
}

// ms epoch until which a purchase made at nowMs stays valid; null = forever.
export function ownedUntilFor(validity, nowMs) {
  const p = parseValidity(validity);
  if (!p || p.kind === 'permanent') return null;
  return (nowMs || Date.now()) + p.days * 86400000;
}

// shop_owned row -> is it still usable right now?
export function isOwnedActive(ownedRow, nowMs) {
  if (!ownedRow) return false;
  if (ownedRow.owned_until == null) return true;
  return Number(ownedRow.owned_until) > (nowMs || Date.now());
}

// Pure buy gate, shared by the handler and the tests. `item` is a
// catalog/DB row ({price, validity, consumable}); `ownedRow` is the
// caller's shop_owned row for that key (or null); `coins` is the
// caller's balance. Returns { ok: true } or { ok: false, error }.
export function validateBuy(item, ownedRow, coins, nowMs) {
  if (!item) return { ok: false, error: 'Item not found' };
  const price = Math.floor(Number(item.price));
  if (!Number.isFinite(price) || price < 0) return { ok: false, error: 'Invalid price' };
  if (!item.consumable && isOwnedActive(ownedRow, nowMs)) {
    return { ok: false, error: 'Already owned' };
  }
  if ((Number(coins) || 0) < price) return { ok: false, error: 'Not enough coins' };
  return { ok: true };
}

function ensureShopTables(accounts) {
  accounts.sql().exec(SHOP_ITEMS_DDL);
  accounts.sql().exec(SHOP_OWNED_DDL);
  accounts.sql().exec(SHOP_EQUIPPED_DDL);
  // Migration for tables created before the slot column existed:
  // add it once, then backfill the 16 known keys. All guarded —
  // a missing PRAGMA or a duplicate column must never break the shop.
  try {
    const cols = accounts.sql().exec('PRAGMA table_info(shop_items)').toArray();
    if (Array.isArray(cols) && !cols.some((c) => c && c.name === 'slot')) {
      accounts.sql().exec('ALTER TABLE shop_items ADD COLUMN slot TEXT NOT NULL DEFAULT \'none\'');
    }
  } catch { /* column already there */ }
  for (const [key, slot] of Object.entries(SHOP_SLOT_BY_KEY)) {
    try {
      accounts.sql().exec(
        "UPDATE shop_items SET slot = ? WHERE key = ? AND (slot IS NULL OR slot = '' OR slot = 'none')",
        slot, key
      );
    } catch { /* backfill is best-effort */ }
  }
}

// Active equipped map for one player, re-validated against ownership:
// an equipped row whose item is no longer owned-or-active (expired,
// deleted from the catalog) is dropped on the spot, so an expired
// item stops applying the moment it is read — no separate cron.
export function equippedMap(accounts, phone, nowMs) {
  try { accounts.sql().exec(SHOP_EQUIPPED_DDL); } catch { /* noop */ }
  const now = nowMs || Date.now();
  let rows = [];
  try {
    rows = accounts.sql().exec('SELECT slot, key FROM shop_equipped WHERE phone = ?', phone).toArray();
  } catch { return {}; }
  const out = {};
  for (const r of rows || []) {
    const ownedRow = accounts.sql().exec(
      'SELECT key, owned_until FROM shop_owned WHERE phone = ? AND key = ?', phone, r.key
    ).toArray()[0] || null;
    const itemRow = accounts.sql().exec('SELECT key FROM shop_items WHERE key = ?', r.key).toArray()[0] || null;
    if (!itemRow || !isOwnedActive(ownedRow, now)) {
      try { accounts.sql().exec('DELETE FROM shop_equipped WHERE phone = ? AND slot = ?', phone, r.slot); } catch { /* noop */ }
      continue;
    }
    out[r.slot] = r.key;
  }
  return out;
}

// Pure equip gate, shared by the handler and the tests. `item` is a
// catalog/DB row (with slot); `ownedRow` is the caller's shop_owned
// row for that key (or null). Returns { ok: true, slot } or
// { ok: false, error }.
export function validateEquip(item, ownedRow, nowMs) {
  if (!item) return { ok: false, error: 'Item not found' };
  if (item.consumable) return { ok: false, error: 'Consumable cannot be equipped' };
  const slot = slotForItem(item);
  if (!slot || slot === 'none') return { ok: false, error: 'This item has no equip slot' };
  if (!isOwnedActive(ownedRow, nowMs)) return { ok: false, error: 'Not owned or expired' };
  return { ok: true, slot };
}

function readNewSince(accounts) {
  try {
    if (typeof accounts.getSetting !== 'function') return {};
    return JSON.parse(accounts.getSetting('shop_new_since') || '{}') || {};
  } catch { return {}; }
}

function writeNewSince(accounts, map) {
  try {
    if (typeof accounts.setSetting === 'function') accounts.setSetting('shop_new_since', JSON.stringify(map));
  } catch { /* new-flag is best-effort */ }
}

function rowToItem(r) {
  const parsed = parseValidity(r.validity);
  return {
    key: r.key,
    name: r.name,
    desc: r.desc || '',
    image: r.image,
    price: r.price,
    validity: parsed && parsed.kind === 'timed' ? parsed.days : 'permanent',
    special: r.special === 1,
    placeholderPrice: isPlaceholderPrice({ key: r.key, price: r.price }),
    consumable: r.key === 'gift_box',
    slot: slotForItem({ key: r.key, slot: r.slot }),
  };
}

// Seed the 16 catalog items if shop_items is empty. Also stamps the
// launch catalog as "new" (item 18) the first time it seeds.
export function seedShop(accounts) {
  ensureShopTables(accounts);
  const count = accounts.sql().exec('SELECT COUNT(*) AS c FROM shop_items').toArray()[0];
  if (count && count.c > 0) return false;
  const now = Date.now();
  for (const item of SHOP_ITEMS) {
    accounts.sql().exec(
      'INSERT OR IGNORE INTO shop_items (key, name, desc, image, price, validity, special, slot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      item.key, item.name, item.desc, item.image, item.price,
      String(item.validity), item.special ? 1 : 0, item.slot
    );
  }
  const since = readNewSince(accounts);
  for (const item of SHOP_ITEMS) if (since[item.key] == null) since[item.key] = now;
  writeNewSince(accounts, since);
  return true;
}

function callerOwnedMap(accounts, phone, nowMs) {
  const rows = accounts.sql().exec('SELECT key, owned_until FROM shop_owned WHERE phone = ?', phone).toArray();
  const owned = {};
  for (const r of rows) {
    owned[r.key] = {
      ownedUntil: r.owned_until == null ? null : Number(r.owned_until),
      active: isOwnedActive(r, nowMs),
    };
  }
  return owned;
}

export function listShopItems(accounts) {
  const rows = accounts.sql().exec('SELECT * FROM shop_items ORDER BY special DESC, price ASC').toArray();
  const since = readNewSince(accounts);
  const now = Date.now();
  return rows.map((r) => {
    const item = rowToItem(r);
    const firstSeen = Number(since[r.key] || 0);
    item.isNew = firstSeen > 0 && now - firstSeen < SHOP_NEW_WINDOW_MS;
    item.newSince = firstSeen || null;
    return item;
  });
}

function listItemsWithNew(accounts) {
  return listShopItems(accounts);
}

// ---------------------------------------------------------------- handlers
// Every handler takes (accounts, request, path, method, url, acct) — `accounts` is
// the AccountsDO instance, `acct` is the already-authenticated account
// row (or null). They return a Response; handleShopRoute() returns null
// when the path is not a shop route.

export async function listShop(accounts, request, path, method, url, acct) {
  if (!acct) return json({ error: 'Please log in again' }, 401);
  seedShop(accounts);
  const fresh = accounts.accountByPhone(acct.phone);
  return json({
    items: listItemsWithNew(accounts),
    owned: callerOwnedMap(accounts, acct.phone, Date.now()),
    equipped: equippedMap(accounts, acct.phone, Date.now()),
    coins: fresh ? fresh.coins : acct.coins,
  });
}

export async function buyItem(accounts, request, path, method, url, acct) {
  if (!acct) return json({ error: 'Please log in again' }, 401);
  const body = await accounts.readBody(request);
  const itemKey = String((body && body.itemKey) || '').trim();
  if (!itemKey) return json({ error: 'itemKey required' }, 400);
  seedShop(accounts);
  const row = accounts.sql().exec('SELECT * FROM shop_items WHERE key = ?', itemKey).toArray()[0];
  if (!row) return json({ error: 'Item not found' }, 404);
  const item = rowToItem(row);
  const now = Date.now();
  const ownedRow = accounts.sql().exec(
    'SELECT key, owned_until FROM shop_owned WHERE phone = ? AND key = ?', acct.phone, itemKey
  ).toArray()[0] || null;
  const fresh = accounts.accountByPhone(acct.phone);
  const balance = fresh ? fresh.coins : acct.coins;
  const gate = validateBuy(item, ownedRow, balance, now);
  if (!gate.ok) return json({ error: gate.error }, 400);
  // SECURITY-FIX H4 (defense-in-depth): buyItem already re-reads the
  // balance after readBody, and the check+debit+grant sit in one
  // synchronous segment after the last await, so the slow-body /
  // double-charge race was NOT actually open here — but that guarantee
  // rested on sync-atomicity reasoning alone. Make the debit
  // conditional like /api/wallet/adjust, so the grant below runs ONLY
  // if the debit applied against the fresh balance.
  accounts.sql().exec(
    'UPDATE accounts SET coins = coins - ? WHERE phone = ? AND coins >= ?',
    item.price, acct.phone, item.price
  );
  const afterDebit = accounts.accountByPhone(acct.phone);
  if (!afterDebit || afterDebit.coins !== balance - item.price) {
    return json({ error: 'Not enough coins' }, 400);
  }
  const coins = afterDebit.coins;
  const ownedUntil = item.consumable ? null : ownedUntilFor(item.validity, now);
  accounts.sql().exec(
    `INSERT INTO shop_owned (phone, key, owned_until) VALUES (?, ?, ?)
     ON CONFLICT(phone, key) DO UPDATE SET owned_until = excluded.owned_until`,
    acct.phone, itemKey, ownedUntil
  );
  // Bundle grant (owner decision): buying the bundle_chest grants its
  // four components permanently, in the same synchronous block as the
  // purchase. INSERT OR IGNORE + the "Already owned" gate above make
  // a replay a no-op (a component already owned keeps its own row).
  if (itemKey === 'bundle_chest') {
    for (const comp of BUNDLE_CHEST_COMPONENTS) {
      accounts.sql().exec(
        'INSERT OR IGNORE INTO shop_owned (phone, key, owned_until) VALUES (?, ?, NULL)',
        acct.phone, comp
      );
    }
  }
  return json({ ok: true, coins, item, ownedUntil });
}

export async function myItems(accounts, request, path, method, url, acct) {
  if (!acct) return json({ error: 'Please log in again' }, 401);
  seedShop(accounts);
  const now = Date.now();
  const owned = callerOwnedMap(accounts, acct.phone, now);
  const items = listItemsWithNew(accounts)
    .filter((i) => owned[i.key] && owned[i.key].active)
    .map((i) => ({ ...i, ownedUntil: owned[i.key].ownedUntil }));
  return json({ items, owned, equipped: equippedMap(accounts, acct.phone, now) });
}

// Equip (or unequip) one owned item: POST { itemKey, equip? }.
// equip defaults to true; equip:false (or equipping the same key
// again) removes it from the slot. One active item per slot —
// equipping a second card back replaces the first. Server-side the
// caller must own the item and it must still be active (not expired).
export async function equipItem(accounts, request, path, method, url, acct) {
  if (!acct) return json({ error: 'Please log in again' }, 401);
  const body = await accounts.readBody(request);
  const itemKey = String((body && body.itemKey) || '').trim();
  const equip = !(body && body.equip === false);
  if (!itemKey) return json({ error: 'itemKey required' }, 400);
  seedShop(accounts);
  const row = accounts.sql().exec('SELECT * FROM shop_items WHERE key = ?', itemKey).toArray()[0];
  if (!row) return json({ error: 'Item not found' }, 404);
  const item = rowToItem(row);
  const now = Date.now();
  const ownedRow = accounts.sql().exec(
    'SELECT key, owned_until FROM shop_owned WHERE phone = ? AND key = ?', acct.phone, itemKey
  ).toArray()[0] || null;
  if (equip) {
    const gate = validateEquip(item, ownedRow, now);
    if (!gate.ok) return json({ error: gate.error }, 400);
    accounts.sql().exec(
      `INSERT INTO shop_equipped (phone, slot, key) VALUES (?, ?, ?)
       ON CONFLICT(phone, slot) DO UPDATE SET key = excluded.key`,
      acct.phone, gate.slot, itemKey
    );
  } else {
    accounts.sql().exec('DELETE FROM shop_equipped WHERE phone = ? AND key = ?', acct.phone, itemKey);
  }
  return json({ ok: true, equipped: equippedMap(accounts, acct.phone, now) });
}

// The apply layer (public/shop-apply.js) reads this on load — the
// single source of truth for what the player currently has equipped.
export async function getEquipped(accounts, request, path, method, url, acct) {
  if (!acct) return json({ error: 'Please log in again' }, 401);
  seedShop(accounts);
  return json({ equipped: equippedMap(accounts, acct.phone, Date.now()) });
}

// Send a gift_box to another player: POST /api/shop/gift { playerId }.
// The caller's box is consumed (its shop_owned row is deleted), the
// recipient gets +GIFT_COINS via creditCoins, and the recipient is
// notified — all in one synchronous block (a replay finds no box to
// consume). The 10,000 comes from the box, never from the sender's
// balance. Returns 404 for an unknown playerId, 400 for a self-gift
// or when the caller owns no active gift_box; a failed send never
// consumes the box (every failure returns before any mutation).
export async function giftItem(accounts, request, path, method, url, acct) {
  if (!acct) return json({ error: 'Please log in again' }, 401);
  const body = await accounts.readBody(request);
  const playerId = Math.floor(Number(body && body.playerId));
  const target = (Number.isFinite(playerId) && playerId > 0 && typeof accounts.accountByPlayerId === 'function')
    ? accounts.accountByPlayerId(playerId)
    : null;
  if (!target) return json({ error: 'Player not found' }, 404);
  if (target.phone === acct.phone) return json({ error: 'Cannot send a gift to yourself' }, 400);
  const now = Date.now();
  const ownedRow = accounts.sql().exec(
    'SELECT key, owned_until FROM shop_owned WHERE phone = ? AND key = ?', acct.phone, 'gift_box'
  ).toArray()[0] || null;
  if (!isOwnedActive(ownedRow, now)) return json({ error: 'No gift box — buy one first' }, 400);
  // Consume + credit with no await in between (single DO instance).
  accounts.sql().exec('DELETE FROM shop_owned WHERE phone = ? AND key = ?', acct.phone, 'gift_box');
  const recipientCoins = accounts.creditCoins(target.phone, GIFT_COINS);
  const senderRow = (typeof accounts.accountByPhone === 'function')
    ? accounts.accountByPhone(acct.phone) : null;
  const senderName = (senderRow && senderRow.name) || acct.name || 'একজন বন্ধু';
  const senderId = (senderRow && (senderRow.player_id || senderRow.playerId)) || null;
  await accounts.notifyUser(
    target.phone,
    '🎁 গিফট পেয়েছেন!',
    senderName + ' আপনাকে 10,000 কয়েনের গিফট পাঠিয়েছেন! 🎉',
    'gift',
    senderId != null ? String(senderId) : null
  );
  return json({
    ok: true,
    gifted: GIFT_COINS,
    recipient: { playerId: target.player_id || target.playerId || playerId, name: target.name || null },
    coins: recipientCoins,
  });
}

// Shared upsert core (no auth — callers gate it): the game route
// (adminSave, game-session admin) and the admin-app bridge
// (/api/admin/app/shop/save, security-pass session) both use this,
// so validation + the item-18 new-flag live in exactly one place.
// Returns { ok: true, item, created } or { ok: false, error }.
export function upsertShopItem(accounts, body) {
  // Shop REMOVED (v5.26.7, owner 2026-11-27): no shop item can be
  // created or edited any more — player or admin. (The refund
  // migration only READS shop_items prices; it never calls this.)
  return { ok: false, error: 'shop_removed' };
  const key = String((body && body.key) || '').trim();
  const name = String((body && body.name) || '').trim();
  const desc = String((body && body.desc) || '').slice(0, 300);
  const price = Math.floor(Number(body && body.price));
  const validity = parseValidity(body && body.validity);
  const special = body && body.special ? 1 : 0;
  // Slot: the admin picks where the item applies in the game. An
  // unknown/missing slot falls back to the seed map, else 'none'
  // (collectible — visible in My Items, never silently dead). The
  // fallback is NOT silent any more: it is surfaced as a warning in
  // the save response, so the admin sees it in a toast.
  const slotRaw = String((body && body.slot) || '').trim();
  let slot;
  const warnings = [];
  if (slotRaw && SHOP_SLOTS[slotRaw]) {
    slot = slotRaw;
  } else {
    const why = slotRaw ? 'চেনা যায়নি ("' + slotRaw + '")' : 'দেওয়া হয়নি';
    if (SHOP_SLOT_BY_KEY[key]) {
      slot = SHOP_SLOT_BY_KEY[key];
      warnings.push('কাজের জায়গা (slot) ' + why + ' — সিডের "' + SHOP_SLOTS[slot] + '" ব্যবহার করা হয়েছে।');
    } else {
      slot = 'none';
      warnings.push('কাজের জায়গা (slot) ' + why + ' — "সংগ্রহ" (পরার জায়গা নেই) হিসেবে সেভ হয়েছে।');
    }
  }
  if (!/^[a-z0-9_]{2,40}$/.test(key)) return { ok: false, error: 'Invalid key' };
  if (!name) return { ok: false, error: 'name required' };
  if (!Number.isFinite(price) || price < 0) return { ok: false, error: 'Invalid price' };
  if (!validity) return { ok: false, error: 'Invalid validity (use "permanent" or days)' };
  seedShop(accounts);
  const existed = accounts.sql().exec('SELECT key FROM shop_items WHERE key = ?', key).toArray()[0];
  const image = String((body && body.image) || (SHOP_ITEM_BY_KEY[key] && SHOP_ITEM_BY_KEY[key].image) || ('assets/shop/' + key + '.png'));
  accounts.sql().exec(
    `INSERT INTO shop_items (key, name, desc, image, price, validity, special, slot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET name = excluded.name, desc = excluded.desc,
       image = excluded.image, price = excluded.price,
       validity = excluded.validity, special = excluded.special, slot = excluded.slot`,
    key, name, desc, image, price,
    validity.kind === 'permanent' ? 'permanent' : String(validity.days), special, slot
  );
  // A brand-new key starts its item-18 "new product" window now.
  if (!existed) {
    const since = readNewSince(accounts);
    since[key] = Date.now();
    writeNewSince(accounts, since);
  }
  const saved = accounts.sql().exec('SELECT * FROM shop_items WHERE key = ?', key).toArray()[0];
  return { ok: true, item: rowToItem(saved), created: !existed, warnings };
}

// Shared delete core (no auth — callers gate it). shop_owned rows are
// intentionally kept — players who already bought the item keep it;
// only future sales stop. Returns { ok: true, key } or { ok: false, error }.
export function deleteShopItem(accounts, key) {
  // Shop REMOVED (v5.26.7, owner 2026-11-27): no catalog item can be
  // deleted any more. The function body below is UNTOUCHED (its tail
  // is the anchor for the refund migration's shop-api.js hunk).
  return { ok: false, error: 'shop_removed' };
  key = String(key || '').trim();
  if (!key) return { ok: false, error: 'key required' };
  seedShop(accounts);
  const existed = accounts.sql().exec('SELECT key FROM shop_items WHERE key = ?', key).toArray()[0];
  if (!existed) return { ok: false, error: 'Item not found' };
  accounts.sql().exec('DELETE FROM shop_items WHERE key = ?', key);
  return { ok: true, key };
}

// ---------------------------------------------------------------- shop refund (v5.26.7)
// Owner decision 2026-11-27 16:39 ("হ্যা কয়েন ফেরত পাবে"): when the
// shop is removed, EVERY player who bought shop items gets the coins
// back IN FULL, in the same release — items go, coins come back
// together, never items gone with no coins.
//
// HARD TRUTH ABOUT THE SOURCE DATA (refund-totals.md, 16:44 27 Nov —
// the totals agent proved it by code search + live reads): there is
// NO purchase ledger in this codebase. buyItem() never wrote a
// price-paid / timestamp / count row: the only record of a purchase
// is the shop_owned row (phone, key, owned_until). So "price actually
// paid" cannot be recovered per purchase from live data. The refund
// is necessarily reconstructed as: every shop_owned row × a price
// chosen AT RUN TIME. That price basis is an OWNER DECISION (pending
// — parent is asking him now) and is therefore a PARAMETER, never
// hard-coded:
//   priceBasis 'live' (default): the LIVE catalog price in force at
//     run time (shop_items.price, admin-edited). Over-refunds
//     pre-reprice buyers by up to 100,000x (AsiF's 12 items:
//     1,070,000 at seed vs 31,760,000,000 live). If the item was
//     deleted from the live catalog after purchase, falls back to the
//     seed price (source 'seed-fallback').
//   priceBasis 'seed': the SEED catalog price (SHOP_ITEMS) for every
//     item. Under-refunds post-reprice buyers (player 1001 paid
//     19,200,000,000 live; seed would pay a fraction of that).
// Preview (GET /shop-refund/preview) returns BOTH bases side by
// side, per player and grand total, so the decision can be made from
// real numbers. Run (POST /shop-refund/run) takes priceBasis +
// bundlePolicy explicitly; the response echoes them, and every claim
// row records which basis paid it. DO NOT run without the owner's
// confirmed basis.
//
// GAP-4 — bundle_chest (named policy flag `bundlePolicy`, default
// 'bundle-once'): buying bundle_chest grants 4 component rows
// (frame_gold, cardback_neon, emoji_pack, nameglow_plate) IDENTICAL
// to separately-bought rows. Naive per-row refund pays 19,265,000,000
// for a 10,000,000,000 purchase. Default 'bundle-once' refunds the
// bundle once (10,000,000,000 live) and prices its component rows at
// 0 ('bundle-granted'). 'per-row' refunds every row at catalog price
// (owner override only). A component bought separately BEFORE the
// bundle is indistinguishable from a free grant — same row, no
// timestamp — so under 'bundle-once' it is also listed 0 /
// bundle-granted, named in the audit row for a manual top-up.
//
// GAP-3 — A's 250,000,000 discrepancy (stated 19,200,000,000 vs
// live-price sum 19,450,000,000 = exactly cardback_neon): every
// per-player audit row records per-item amounts + price source, so
// any such discrepancy is VISIBLE, never silently absorbed. If A's
// cardback_neon came free via a bundle grant, 'bundle-once' prices
// it 0 and the audit shows why.
//
// GAP-5 — repeat purchases collapse to one row (PRIMARY KEY
// (phone, key)): at most ONE refund per (player, item) is computable.
// A re-bought gift_box / expired timed item is under-refunded by
// this method; a gifted-away gift_box has no row at all (no refund).
//
// GAP-6 / VALIDITY — expired timed items refund at FULL price, no
// pro-rating. Only win_trophy (7d), vip_badge (30d), dailydeal_tag
// (1d) can still expire (live catalog re-read 16:44: limited_crown,
// season_crescent, entry_portal are now PERMANENT, seed said 30d).
// Expiry is read from the LIVE owned_until value on each row, and
// the LIVE catalog validity is recorded per item in the audit —
// seed validity is never consulted. shop_owned rows survive expiry
// (only shop_equipped rows are lazily cleaned), so expired items are
// still refunded.
//
// MECHANISM (totals agent's recommendation): the migration reads
// shop_owned IN-DO at deploy time — no cross-player endpoint exists
// (not even with admin auth), so the in-DO read is the only complete
// enumeration. Compute-then-credit, per-player audit row, idempotent.
//   - IDEMPOTENCY: one claim row per player in shop_refunds (phone
//     PRIMARY KEY), written BEFORE the credit, in the same synchronous
//     DO block (no await between check/insert/credit — the DO is
//     single-threaded, so a re-run can never double-pay). A re-run
//     skips already-refunded players and pays 0 additional coins —
//     EVEN under a different priceBasis (the claim records which
//     basis paid; a basis-switch re-run cannot double-pay).
//   - CREDIT PATH: accounts.creditCoins() — the same credit path the
//     gift flow uses (coins_earned counter included). The owner
//     (playerId 1002) is refunded like any other player; there is no
//     special-casing anywhere in this code.
//   - AUDIT: one admin_audit row per refunded player, action
//     'app-shop-refund', target = playerId, detail = basis + total +
//     per-item amounts (audit() truncates detail to 300 chars — the
//     FULL per-item list lives in shop_refunds.items_json).
//   - Purchase/ownership rows are NEVER deleted by the refund — the
//     audit trail stays (the shop-removal agent owns deleting shop
//     data, if it deletes any at all).
export const SHOP_REFUNDS_DDL = `CREATE TABLE IF NOT EXISTS shop_refunds (
  phone TEXT PRIMARY KEY,
  player_id INTEGER NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  price_basis TEXT NOT NULL DEFAULT 'live',
  items_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL DEFAULT 0
)`;

export function ensureShopRefundTable(accounts) {
  accounts.sql().exec(SHOP_REFUNDS_DDL);
  // Tables created by an earlier draft of this migration (sandbox
  // only — never deployed) lack price_basis; add it once, guarded.
  try {
    const cols = accounts.sql().exec('PRAGMA table_info(shop_refunds)').toArray();
    if (Array.isArray(cols) && !cols.some((c) => c && c.name === 'price_basis')) {
      accounts.sql().exec("ALTER TABLE shop_refunds ADD COLUMN price_basis TEXT NOT NULL DEFAULT 'live'");
    }
  } catch { /* column already there */ }
}

export function normalizePriceBasis(v) {
  return v === 'seed' ? 'seed' : 'live';
}
export function normalizeBundlePolicy(v, legacyRefundComponents) {
  if (v === 'per-row') return 'per-row';
  if (v === 'bundle-once') return 'bundle-once';
  if (legacyRefundComponents === true) return 'per-row';
  return 'bundle-once';
}

// Price one owned row under the chosen basis + bundle policy.
// Returns { amount, source } where source is 'live' | 'seed' |
// 'seed-fallback' | 'bundle-granted' | 'unknown'.
function priceOwnedRow(key, livePrices, hasBundle, opts) {
  if (hasBundle && opts.bundlePolicy === 'bundle-once' && BUNDLE_CHEST_COMPONENTS.includes(key)) {
    return { amount: 0, source: 'bundle-granted' };
  }
  if (opts.priceBasis === 'seed') {
    const seed = SHOP_ITEM_BY_KEY[key];
    if (seed) return { amount: Math.floor(Number(seed.price)) || 0, source: 'seed' };
    return { amount: 0, source: 'unknown' };
  }
  if (livePrices.has(key)) return { amount: Math.floor(Number(livePrices.get(key))) || 0, source: 'live' };
  const seed = SHOP_ITEM_BY_KEY[key];
  if (seed) return { amount: Math.floor(Number(seed.price)) || 0, source: 'seed-fallback' };
  return { amount: 0, source: 'unknown' };
}

// Build the full refund plan WITHOUT writing anything: every player
// with shop_owned rows, priced per the given basis + bundle policy,
// plus claim state. Pure read — safe to call for preview/dry-run.
export function computeShopRefund(accounts, opts) {
  const options = opts || {};
  const priceBasis = normalizePriceBasis(options.priceBasis);
  const bundlePolicy = normalizeBundlePolicy(options.bundlePolicy, options.refundBundleComponents);
  ensureShopRefundTable(accounts);
  seedShop(accounts); // live: no-op (catalog exists); fresh DB: seeds so pricing has a catalog
  const now = Date.now();
  const livePrices = new Map();
  const liveValidity = new Map();
  for (const r of accounts.sql().exec('SELECT key, price, validity FROM shop_items').toArray()) {
    livePrices.set(r.key, r.price);
    liveValidity.set(r.key, r.validity);
  }
  const owned = accounts.sql().exec(
    `SELECT o.phone, o.key, o.owned_until, a.player_id, a.name, a.coins
     FROM shop_owned o JOIN accounts a ON a.phone = o.phone
     ORDER BY a.player_id ASC, o.key ASC`
  ).toArray();
  const totalPlayers = (accounts.sql().exec('SELECT COUNT(*) AS c FROM accounts').toArray()[0] || {}).c || 0;
  const byPhone = new Map();
  for (const row of owned) {
    if (!byPhone.has(row.phone)) {
      byPhone.set(row.phone, {
        phone: row.phone, playerId: row.player_id, name: row.name || null,
        coinsBefore: Number(row.coins) || 0, items: [], total: 0,
      });
    }
    byPhone.get(row.phone).items.push(row);
  }
  const players = [];
  const errors = [];
  let alreadyRefundedCount = 0;
  let payableTotal = 0;
  for (const p of byPhone.values()) {
    const keys = new Set(p.items.map((r) => r.key));
    const hasBundle = keys.has('bundle_chest');
    const items = [];
    let total = 0;
    for (const r of p.items) {
      const priced = priceOwnedRow(r.key, livePrices, hasBundle, { priceBasis, bundlePolicy });
      const expired = r.owned_until != null && Number(r.owned_until) <= now;
      // Live catalog validity (GAP-5 validity update): 'permanent' or
      // days as stored live; seed validity only when the item left the
      // live catalog; null when in neither.
      const seed = SHOP_ITEM_BY_KEY[r.key];
      const validity = liveValidity.has(r.key) ? String(liveValidity.get(r.key))
        : (seed ? String(seed.validity) : null);
      items.push({
        key: r.key, amount: priced.amount, source: priced.source, expired,
        validity,
        ownedUntil: r.owned_until == null ? null : Number(r.owned_until),
      });
      total += priced.amount;
      if (priced.source === 'unknown') {
        errors.push({ playerId: p.playerId, phone: p.phone, key: r.key, error: 'no live or seed price — pays 0' });
      }
    }
    const claim = accounts.sql().exec('SELECT * FROM shop_refunds WHERE phone = ?', p.phone).toArray()[0] || null;
    const alreadyRefunded = !!claim;
    if (alreadyRefunded) alreadyRefundedCount++;
    else payableTotal += total;
    players.push({
      phone: p.phone, playerId: p.playerId, name: p.name,
      coinsBefore: p.coinsBefore, items, total,
      alreadyRefunded,
      refundedAt: claim ? claim.created_at : null,
      refundedTotal: claim ? claim.total : null,
      refundedBasis: claim ? (claim.price_basis || 'live') : null,
      status: alreadyRefunded ? 'already-refunded' : (total > 0 ? 'payable' : 'payable-zero'),
    });
  }
  return {
    priceBasis, bundlePolicy,
    players,
    errors,
    totalPlayers,
    playersWithItems: byPhone.size,
    noPurchases: Math.max(0, totalPlayers - byPhone.size),
    alreadyRefundedCount,
    payablePlayers: players.filter((p) => !p.alreadyRefunded && p.total > 0).length,
    payableTotal,
  };
}

function summarizePlan(plan) {
  return {
    priceBasis: plan.priceBasis,
    bundlePolicy: plan.bundlePolicy,
    playersWithItems: plan.playersWithItems,
    totalPlayers: plan.totalPlayers,
    noPurchases: plan.noPurchases,
    alreadyRefundedCount: plan.alreadyRefundedCount,
    payablePlayers: plan.payablePlayers,
    payableTotal: plan.payableTotal,
    errors: plan.errors,
    players: plan.players,
  };
}

// Preview for the pending owner decision: BOTH price bases, side by
// side, per player and grand total. Writes NOTHING.
export function previewShopRefund(accounts, opts) {
  const options = opts || {};
  const bundlePolicy = normalizeBundlePolicy(options.bundlePolicy, options.refundBundleComponents);
  return {
    ok: true,
    dryRun: true,
    bundlePolicy,
    bases: {
      live: summarizePlan(computeShopRefund(accounts, { priceBasis: 'live', bundlePolicy })),
      seed: summarizePlan(computeShopRefund(accounts, { priceBasis: 'seed', bundlePolicy })),
    },
  };
}

// Run (or dry-run) the migration under ONE explicit basis. dryRun:true
// writes NOTHING and returns the exact plan run 1 would execute.
// Apply mode: for each payable player, claim row FIRST (recording the
// basis), then creditCoins, then one admin_audit row — all synchronous,
// so a crash/re-run between steps cannot double-pay, even under a
// different priceBasis. Returns the verification output in the same
// call: summary + one row per player + errors.
export function runShopRefund(accounts, opts) {
  const options = opts || {};
  const dryRun = !!options.dryRun;
  const priceBasis = normalizePriceBasis(options.priceBasis);
  const bundlePolicy = normalizeBundlePolicy(options.bundlePolicy, options.refundBundleComponents);
  const plan = computeShopRefund(accounts, { priceBasis, bundlePolicy });
  const outPlayers = [];
  let playersRefunded = 0;
  let playersZero = 0;
  let totalCoins = 0;
  const alreadyRefunded = [];
  for (const p of plan.players) {
    if (p.alreadyRefunded) {
      alreadyRefunded.push(p.playerId);
      outPlayers.push({ ...p, status: 'already-refunded', coinsAfter: p.coinsBefore, paid: 0 });
      continue;
    }
    if (dryRun) {
      outPlayers.push({ ...p, status: p.total > 0 ? 'would-refund' : 'would-refund-zero', coinsAfter: p.coinsBefore + p.total, paid: 0 });
      continue;
    }
    // Claim FIRST (idempotency anchor, basis recorded), then credit,
    // then audit — no await anywhere in this block.
    accounts.sql().exec(
      'INSERT OR IGNORE INTO shop_refunds (phone, player_id, total, price_basis, items_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      p.phone, p.playerId, p.total, priceBasis, JSON.stringify(p.items), Date.now()
    );
    let coinsAfter = p.coinsBefore;
    if (p.total > 0) {
      coinsAfter = accounts.creditCoins(p.phone, p.total);
      playersRefunded++;
      totalCoins += p.total;
    } else {
      playersZero++;
    }
    if (typeof accounts.audit === 'function') {
      const detail = 'refund +' + p.total + ' coins [basis:' + priceBasis + ', bundle:' + bundlePolicy + '] (' +
        p.items.length + ' items): ' +
        p.items.map((i) => i.key + '=' + i.amount + '(' + i.source + (i.expired ? ',expired' : '') + ')').join(', ');
      accounts.audit('admin-app', 'app-shop-refund', String(p.playerId), detail.slice(0, 290));
    }
    outPlayers.push({ ...p, status: p.total > 0 ? 'refunded' : 'refunded-zero', coinsAfter, paid: p.total });
  }
  return {
    ok: true,
    dryRun,
    priceBasis,
    bundlePolicy,
    playersRefunded,
    playersZero,
    totalCoins,
    alreadyRefunded,
    alreadyRefundedCount: alreadyRefunded.length,
    noPurchases: plan.noPurchases,
    playersWithItems: plan.playersWithItems,
    totalPlayers: plan.totalPlayers,
    errors: plan.errors,
    players: outPlayers,
  };
}

export async function adminSave(accounts, request, path, method, url, acct) {
  if (!acct) return json({ error: 'Please log in again' }, 401);
  if (!accounts.isAdminRow(acct)) return json({ error: 'Admins only' }, 403);
  const body = await accounts.readBody(request);
  const r = upsertShopItem(accounts, body);
  if (!r.ok) return json({ error: r.error }, 400);
  if (typeof accounts.audit === 'function') {
    accounts.audit(acct.phone, 'shop.save', r.item.key, r.item.name + ' @ ' + r.item.price + ' coins');
  }
  return json({ ok: true, item: r.item, created: r.created, warnings: r.warnings });
}

export async function adminDelete(accounts, request, path, method, url, acct) {
  if (!acct) return json({ error: 'Please log in again' }, 401);
  if (!accounts.isAdminRow(acct)) return json({ error: 'Admins only' }, 403);
  const body = await accounts.readBody(request);
  const r = deleteShopItem(accounts, body && body.key);
  if (!r.ok) return json({ error: r.error }, r.error === 'Item not found' ? 404 : 400);
  if (typeof accounts.audit === 'function') accounts.audit(acct.phone, 'shop.delete', r.key, '');
  return json({ ok: true, key: r.key });
}

// Dispatcher: returns a Response for shop paths, null otherwise.
// Shop REMOVED (v5.26.7, owner 2026-11-27): every game shop route —
// catalog, buy, gift, mine, equip, equipped, admin save/delete —
// answers 410 Gone {error:'shop_removed'}. NEVER a half-open path
// that takes coins or equips an item. This file is KEPT (not
// deleted): the refund migration (lag-refund-migration.diff) adds
// runShopRefund / previewShopRefund HERE, and the refund endpoints
// live OUTSIDE this dispatcher (admin-app bridge /shop-refund/* in
// accounts.js), so this gate never blocks them. seedShop /
// listShopItems / equippedMap stay functional: the refund reads the
// live catalog prices + shop_owned rows through them.
export async function handleShopRoute(accounts, request, path, method, url, acct) {
  if (path === '/api/shop' || path.startsWith('/api/shop/')) return json({ error: 'shop_removed' }, 410);
  if (path === '/api/shop' && method === 'GET') return listShop(accounts, request, path, method, url, acct);
  if (path === '/api/shop/buy' && method === 'POST') return buyItem(accounts, request, path, method, url, acct);
  if (path === '/api/shop/gift' && method === 'POST') return giftItem(accounts, request, path, method, url, acct);
  if (path === '/api/shop/mine' && method === 'GET') return myItems(accounts, request, path, method, url, acct);
  if (path === '/api/shop/equip' && method === 'POST') return equipItem(accounts, request, path, method, url, acct);
  if (path === '/api/shop/equipped' && method === 'GET') return getEquipped(accounts, request, path, method, url, acct);
  if (path === '/api/shop/admin/save' && method === 'POST') return adminSave(accounts, request, path, method, url, acct);
  if (path === '/api/shop/admin/delete' && method === 'POST') return adminDelete(accounts, request, path, method, url, acct);
  return null;
}

/*
 * WIRING (coordinator — accounts NOT wire here, this file only):
 *
 * 1. src/worker.js — add `url.pathname.startsWith('/api/shop')` to the
 *    AccountsDO routing condition (the long `if` that forwards /api/*
 *    paths to the accounts singleton).
 * 2. src/accounts.js — in fetch(), AFTER `const acct = await
 *    this.accountFor(request);` (the authed-routes gate), add:
 *        const shopRes = await handleShopRoute(this, request, path, method, url, acct);
 *        if (shopRes) return shopRes;
 *    and `import { handleShopRoute } from './shop-api.js';` at the top.
 *    (handleShopRoute itself returns 401 when acct is null, so it is
 *    safe to call right after the gate; place it BEFORE the admin
 *    `/api/admin/` block only if shop admin routes must not collide —
 *    they don't: /api/shop/admin/* is distinct from /api/admin/*.)
 * 3. public/index.html — add `<link rel="stylesheet" href="shop.css">`
 *    after style.css, and `<script src="shop.js"></script>` BEFORE
 *    `<script src="app.js"></script>` (shop.js must load first so
 *    window.Shop exists when app.js opens the lobby).
 * 4. public/app.js — lobby only: add a shop button (use
 *    window.Shop.ICON = 'assets/shop/shop_icon.png') that calls
 *    window.Shop.openShop(); on home-view entry call
 *    window.Shop.maybeShowNewProductPopup() for the item-18 popup.
 * 5. Admin app (public/admin/*) — a "Shop" page under the Game
 *    section: list items from GET /api/admin/app/shop, edit
 *    price/name/desc/validity/special via POST
 *    /api/admin/app/shop/save, delete via POST
 *    /api/admin/app/shop/delete. Those bridge routes live in
 *    accounts.js adminAppRoute() and call the shared
 *    upsertShopItem/deleteShopItem cores — they are authorized by the
 *    admin-app security-pass session, NOT a game session (the game
 *    session token is in-memory only in app.js, so the admin app
 *    cannot reuse it). The /api/shop/admin/* game routes above stay
 *    for game-session admins (isAdminRow).
 */
