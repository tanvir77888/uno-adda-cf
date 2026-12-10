/*
 * UNO Adda service worker — Web Push + PWA installability.
 *
 * Push: a push arrives as { title, body, url } (see src/push.js fan-out
 * in the AccountsDO notify route) and shows a system notification even
 * when the app is closed; tapping it focuses the game tab or opens a
 * fresh one.
 *
 * Fetch (PWA): makes the app installable and a bit more resilient,
 * WITHOUT ever endangering the live game —
 *   - /api/* and WebSocket paths are never intercepted;
 *   - navigations are NETWORK-FIRST (a stale client would be worse
 *     than none), falling back to the cached shell only when offline;
 *   - other static assets (css/js/art/icons) are cache-first under a
 *     versioned cache; bump CACHE on every client release.
 */
const CACHE = 'uno-adda-v56';
// v5.26.3 MEMORY: the runtime cache was UNCAPPED — every static asset
// ever fetched (all 39 FX APNGs, shop art, screens) accumulated in one
// Cache Storage bucket forever. Cache Storage is disk, not RAM, but an
// unbounded bucket is still unbounded growth on a phone. The shell
// (precache) is exempt; runtime entries are capped and the oldest
// non-shell entry is evicted first.
const MAX_RUNTIME_ENTRIES = 120;
const SHELL = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/manifest.webmanifest',
  // Sheru Bhai core art (reports 13 §6.1, 55/61): only idle+turn are
  // precached (~32.9 KB total) — the two baseline states (current
  // player = turn, everyone else = idle; also the pair sheru.js
  // init() preloads) — so first table/profile paint never pops in
  // after a CACHE bump wipes the runtime cache. The other expressions
  // are runtime-cached + idle-prefetched, NOT precached. bust is NOT
  // shipped (square idle absorbed its job; scratch master only).
  '/assets/sheru/sheru-idle.webp',
  '/assets/sheru/sheru-turn.webp',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/badge-96.png',
  '/icons/icon-notif-512.png',
  '/icons/logo.png',
];
const SHELL_SET = new Set(SHELL);

// Sheru Bhai (report 13 §6.3): expression/treasure art under
// /assets/sheru/ is exempt from the runtime trim below — exempt is NOT
// precached; only idle+turn are in SHELL, the rest arrive via runtime
// caching + idle prefetch and must then survive shop/FX browsing
// instead of being evicted (insertion-order eviction) and refetched
// mid-match. /sheru.js + /sheru.css are exempt for the same reason:
// they are runtime-cached like level-frames.js/fx.js (not precached),
// and evicting the pet's code/style while app.js expects it would
// leave an unstyled/missing pet until the next online fetch. The set
// is bounded by the shipped files (<=14 images + treasure tiers), so
// this cannot grow unboundedly. Trailing slash on the prefix matters:
// it must not match a hypothetical /assets/sheru-evil/.
const TRIM_EXEMPT_PREFIXES = ['/assets/sheru/'];
const TRIM_EXEMPT_PATHS = new Set(['/sheru.js', '/sheru.css']);
function isTrimExempt(pathname) {
  return SHELL_SET.has(pathname)
    || TRIM_EXEMPT_PATHS.has(pathname)
    || TRIM_EXEMPT_PREFIXES.some((p) => pathname.startsWith(p));
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL);
    } catch { /* precache is best-effort; runtime caching still works */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// Silent auto-update (v5.26.3): when the page detects a newer web
// build it asks the waiting worker to take over NOW instead of
// waiting for the next navigation — the page then reloads itself
// (never mid-match; see checkForUpdates in app.js). No prompt, no
// banner: the message is only ever sent by our own page.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Live traffic is never touched: APIs and room/match sockets.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  if (req.mode === 'navigate') {
    // Network-first for pages; the cached shell only when offline.
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(CACHE);
        cache.put('/index.html', fresh.clone());
        return fresh;
      } catch {
        const cache = await caches.open(CACHE);
        return (await cache.match('/index.html')) || (await cache.match('/')) || Response.error();
      }
    })());
    return;
  }

  // Static assets: cache-first, then network (and remember them).
  // Runtime entries are bounded (MAX_RUNTIME_ENTRIES): after storing,
  // the oldest non-shell entries are evicted. Best-effort — a trim
  // failure must never break the response.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    const fresh = await fetch(req);
    if (fresh && fresh.ok) {
      try {
        await cache.put(req, fresh.clone());
        await trimRuntimeCache(cache);
      } catch { /* caching is best-effort */ }
    }
    return fresh;
  })());
});

async function trimRuntimeCache(cache) {
  const keys = await cache.keys();
  const runtime = keys.filter((k) => {
    try { return !isTrimExempt(new URL(k.url).pathname); } catch { return true; }
  });
  const excess = runtime.length - MAX_RUNTIME_ENTRIES;
  if (excess <= 0) return 0;
  // Cache.keys() returns entries in insertion order: the head is oldest.
  await Promise.all(runtime.slice(0, excess).map((k) => cache.delete(k)));
  return excess;
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'UNO Adda';
  // Icon/badge MUST be absolute paths: relative ones fail to resolve in
  // a service worker on Android Chrome, which left the notification's
  // image slot blank. The icon is the full-colour logo cropped tight to
  // its violet badge (the white-framed full logo washed out to a blank
  // white box at notification size — owner screenshot 2026-11-22); the
  // badge is the monochrome alpha silhouette Android requires.
  const options = {
    body: data.body || '',
    icon: '/icons/icon-notif-512.png',
    badge: '/icons/badge-96.png',
    data: { url: data.url || '/' },
  };
  // Build 5 (notify-image): the admin app can attach an image to a
  // notification — the server already puts it in the payload
  // (payload.image); render it as the notification's large image.
  if (data.image) options.image = data.image;
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = (event.notification.data && event.notification.data.url) || '/';
  // Always an absolute URL: WindowClient.navigate() and openWindow()
  // reject or mis-resolve relative URLs from a service worker on
  // Android Chrome, which is why taps used to go nowhere.
  const target = new URL(rawUrl, self.location.origin).href;
  event.waitUntil((async () => {
    // Open a fresh window FIRST: when the app is installed (WebAPK),
    // openWindow lands the tap inside the installed app, whereas
    // focusing an existing client can hijack the tap into a stray
    // browser tab that happens to have the site open (owner report,
    // 2026-11-22). Fall back to focusing an existing window only when
    // openWindow is unavailable or fails.
    if (self.clients.openWindow) {
      try { const w = await self.clients.openWindow(target); if (w) return w; } catch { /* fall through to focus */ }
    }
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of wins) {
      if (!('focus' in client)) continue;
      // Only navigate when not already showing the target (a same-URL
      // navigate can throw on Android and used to abort tap handling).
      if (client.url !== target && 'navigate' in client) {
        try { await client.navigate(target); } catch { /* focus alone still lands the user in the app */ }
      }
      try { return await client.focus(); } catch { /* try the next client */ }
    }
    return undefined;
  })());
});
