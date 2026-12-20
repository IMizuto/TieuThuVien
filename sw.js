const CACHE_NAME = 'ttv-shell-v13';
const RUNTIME_VENDOR_CACHE = 'ttv-vendor-v1';

const SHELL_ASSETS = [
  './',
  './index.html',
  './app.js',
  './js/db.js',
  './js/covers.js',
  './js/translate.js',
  './js/bilingual.js',
  './js/ui-buttons.js',
  './js/library.js',
  './js/reader.js',
  './styles/tokens.css',
  './styles/app.css',
  './styles/buttons.css',
  './styles/reader.css',
  './styles/bilingual.css',
  './manifest.webmanifest'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== RUNTIME_VENDOR_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return;
  if (event.request.method !== 'GET') return;

  // Lazy runtime cache for vendor/foliate-js & pdf.js (don't bloat initial install)
  if (url.pathname.includes('/vendor/')) {
    event.respondWith(
      caches.open(RUNTIME_VENDOR_CACHE).then(async (cache) => {
        const hit = await cache.match(event.request);
        if (hit) return hit;
        const res = await fetch(event.request);
        if (res.ok) cache.put(event.request, res.clone());
        return res;
      })
    );
    return;
  }

  // Network-first for HTML/JS/CSS shell so updates appear immediately; fallback to cache offline
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
          }
          return res;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((hit) => hit || fetch(event.request))
  );
});
