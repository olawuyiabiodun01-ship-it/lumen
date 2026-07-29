// Service worker — offline app shell for LUMEN (LC-1).
//
// Strategy: NETWORK-FIRST for same-origin GETs. Online, the user always gets the
// freshest build (and it refreshes the cache); offline, they fall back to the
// last-cached version, so the app still LAUNCHES and the UI stays usable.
//
// Cross-origin calls (Supabase, Anthropic, ElevenLabs, CDNs) are never
// intercepted, so auth and streaming are untouched. The cloud AI features still
// need a connection — they degrade gracefully in the UI when offline.

const CACHE = 'lumen-shell-v1';
const SHELL = [
  './', './index.html', './avatar.js', './manifest.json',
  './icon-192.png', './icon-512.png', './lumen-bg.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL)).catch(() => {})   // best-effort precache
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Only same-origin GETs. Everything cross-origin is left completely alone.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(event.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(event.request).then((r) => r || caches.match('./index.html')))
  );
});
