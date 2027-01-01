/* =============================================================================
   Sandogh Service Worker — cache performance optimized (GitHub Pages)
   Goals: fast repeat visits, low main-thread work, bounded storage, offline HTML.
   Does NOT touch IndexedDB / fund data.

   Versioning (independent of product release):
   - PRODUCT_VERSION lives only in index.html ('1.0.0').
   - This file's VERSION controls cache names only (shell/runtime/fonts).
   - Bump VERSION here when shell assets or caching strategy change — not on
     every product release.
   - Activate cleanup deletes only caches whose names start with 'sandogh-' and
     are not in KNOWN; other origins/apps are untouched.
   ============================================================================= */
'use strict';

const VERSION = 'v1'; // SW/cache revision — independent of PRODUCT_VERSION and schema
const SHELL = 'sandogh-shell-' + VERSION;
const RUNTIME = 'sandogh-runtime-' + VERSION;
const FONTS = 'sandogh-fonts-' + VERSION;
const KNOWN = new Set([SHELL, RUNTIME, FONTS]);

const PRECACHE = Object.freeze([
  './index.html',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-256.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png'
]);

const FONT_HOST = 'cdn.jsdelivr.net';
const RUNTIME_MAX = 32;
const FONT_MAX = 24;
const NAV_TIMEOUT_MS = 2800;

/** In-flight network dedupe: same URL shares one fetch */
const inflight = new Map();

function netFetch(request, init) {
  const key = typeof request === 'string' ? request : request.url;
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = fetch(request, init).finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

function isHTMLNav(request) {
  return request.mode === 'navigate' ||
    ((request.headers.get('accept') || '').includes('text/html'));
}

function isShellAsset(url) {
  const p = url.pathname;
  return p.includes('/icons/') ||
    p.endsWith('/manifest.webmanifest') ||
    p.endsWith('manifest.webmanifest');
}

function isFont(url) {
  return url.hostname === FONT_HOST || /\.(woff2?|ttf|otf)(\?|$)/i.test(url.pathname);
}

/** Cache key without volatile query noise for same-origin static */
function cacheRequest(request, url) {
  if (url.origin === self.location.origin && isShellAsset(url)) {
    return new Request(url.origin + url.pathname, { method: 'GET' });
  }
  return request;
}

async function putOk(cache, request, response) {
  if (!response || !response.ok) return;
  if (response.status === 206) return; // partial — skip
  try {
    await cache.put(request, response.clone());
  } catch (_) { /* quota / opaque */ }
}

async function trimTo(cacheName, max) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    const excess = keys.length - max;
    if (excess <= 0) return;
    // FIFO: delete oldest first (keys order is insertion order in modern browsers)
    await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)));
  } catch (_) {}
}

async function precache() {
  const cache = await caches.open(SHELL);
  // Parallel, resilient: one failure does not abort others
  await Promise.all(PRECACHE.map(async (path) => {
    try {
      const res = await netFetch(path, { cache: 'reload', credentials: 'same-origin' });
      if (res && res.ok) await cache.put(path, res);
    } catch (_) {}
  }));
  // Alias root → index for offline navigations to ./
  try {
    const idx = await cache.match('./index.html');
    if (idx) await cache.put('./', idx.clone());
  } catch (_) {}
}

/** Network with timeout — resolve cache faster when offline/slow */
function fetchWithTimeout(request, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ms);
    netFetch(request)
      .then((r) => { clearTimeout(t); resolve(r); })
      .catch((e) => { clearTimeout(t); reject(e); });
  });
}

async function networkFirstHTML(event) {
  const cache = await caches.open(SHELL);
  // Prefer navigation preload byte-stream when available
  try {
    const pre = await event.preloadResponse;
    if (pre) {
      putOk(cache, './index.html', pre);
      return pre;
    }
  } catch (_) {}

  try {
    const fresh = await fetchWithTimeout(event.request, NAV_TIMEOUT_MS);
    if (fresh && fresh.ok) {
      putOk(cache, './index.html', fresh);
      putOk(cache, './', fresh);
    }
    return fresh;
  } catch (_) {
    return (await cache.match('./index.html')) ||
      (await cache.match('./')) ||
      offlinePage();
  }
}

function offlinePage() {
  const body = '<!DOCTYPE html><html lang="fa" dir="rtl"><meta charset="utf-8"/>' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"/>' +
    '<title>آفلاین — صندوق</title>' +
    '<body style="margin:0;min-height:100vh;display:grid;place-items:center;font-family:Tahoma,sans-serif;background:#f2f6f4;color:#1a2e22;padding:2rem;text-align:center">' +
    '<div><div style="width:56px;height:56px;border-radius:14px;background:#0a9a57;margin:0 auto 1rem"></div>' +
    '<h1 style="font-size:1.25rem;margin:0 0 .5rem">ارتباط برقرار نیست</h1>' +
    '<p style="color:#5a6b62;margin:0 0 1.25rem;line-height:1.7">نسخهٔ کش‌شده در دسترس نیست یا منقضی شده است.</p>' +
    '<button type="button" onclick="location.reload()" style="padding:.65rem 1.4rem;border:0;border-radius:10px;background:#0a9a57;color:#fff;font-weight:700;font-size:14px">تلاش مجدد</button></div></body></html>';
  return new Response(body, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

/** Cache-first; revalidate in background without blocking response */
async function cacheFirstRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const key = request;
  const hit = await cache.match(key);
  if (hit) {
    // background refresh (don't await)
    netFetch(key).then((res) => putOk(cache, key, res)).catch(() => {});
    return hit;
  }
  const fresh = await netFetch(key);
  await putOk(cache, key, fresh);
  return fresh;
}

/** SWR with coalesced network + bounded cache */
async function staleWhileRevalidate(request, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  const updating = netFetch(request)
    .then(async (res) => {
      await putOk(cache, request, res);
      if (maxEntries) await trimTo(cacheName, maxEntries);
      return res;
    })
    .catch(() => null);
  if (hit) {
    // fire-and-forget update
    updating.catch(() => {});
    return hit;
  }
  const fresh = await updating;
  return fresh || Response.error();
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    precache()
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    if (self.registration.navigationPreload) {
      try { await self.registration.navigationPreload.enable(); } catch (_) {}
    }
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((k) => k.startsWith('sandogh-') && !KNOWN.has(k)).map((k) => caches.delete(k))
    );
    await self.clients.claim();
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      try { c.postMessage({ type: 'SANDOGH_SW_ACTIVATED', version: VERSION }); } catch (_) {}
    }
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  /* Cache/SW revision only — not product version */
  if (data.type === 'GET_VERSION' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: VERSION });
  }
  if (data.type === 'CLEAR_RUNTIME_CACHE') {
    event.waitUntil(caches.delete(RUNTIME).then(() => caches.open(RUNTIME)));
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try { url = new URL(request.url); } catch (_) { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  const local = url.origin === self.location.origin;
  if (!local && url.hostname !== FONT_HOST) return;

  // Navigations / HTML: network-first with timeout → shell cache
  if (local && isHTMLNav(request)) {
    event.respondWith(networkFirstHTML(event));
    return;
  }

  // Icons + manifest: cache-first + background revalidate (fast repeat paint)
  if (local && isShellAsset(url)) {
    const key = cacheRequest(request, url);
    event.respondWith(cacheFirstRevalidate(key, SHELL));
    return;
  }

  // Vazirmatn / font files
  if (isFont(url)) {
    event.respondWith(staleWhileRevalidate(request, FONTS, FONT_MAX));
    return;
  }

  // Other same-origin (rare for single-file app)
  if (local) {
    event.respondWith(staleWhileRevalidate(request, RUNTIME, RUNTIME_MAX));
  }
});
