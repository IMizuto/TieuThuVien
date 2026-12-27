const CACHE_NAME = 'ttv-shell-v65';
const RUNTIME_VENDOR_CACHE = 'ttv-vendor-v1';
const RUNTIME_DICT_CACHE = 'ttv-dict-v1';

const SHELL_ASSETS = [
  './',
  './index.html',
  './app.js',
  './js/db.js',
  './js/android-bridge.js',
  './js/covers.js',
  './js/glossary.js',
  './js/dict.js',
  './js/comic.js',
  './js/comic-translate.js',
  './js/comic-translate-ui.js',
  './js/mangadex.js',
  './js/docx.js',
  './js/txt-utils.js',
  './js/book-studio.js',
  './js/batch-translate.js',
  './js/book-studio-ui.js',
  './js/novel-finder.js',
  './js/novel-finder-ui.js',
  './js/sources.js',
  './js/web-reader.js',
  './js/translate.js',
  './js/story-memory.js',
  './js/memory-store.js',
  './js/memory-panel.js',
  './js/translate-profile.js',
  './js/bilingual.js',
  './js/tts.js',
  './js/tts-providers.js',
  './js/ocr.js',
  './js/epub-export.js',
  './js/backup.js',
  './js/webdav.js',
  './js/ui-buttons.js',
  './js/library.js',
  './js/reader.js',
  './styles/tokens.css',
  './styles/app.css',
  './styles/library.css',
  './styles/buttons.css',
  './styles/reader.css',
  './styles/bilingual.css',
  './styles/tts.css',
  './icons/favicon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './manifest.webmanifest'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(SHELL_ASSETS.map((u) => cache.add(new Request(u, { cache: 'reload' })))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== RUNTIME_VENDOR_CACHE && k !== RUNTIME_DICT_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return;
  if (event.request.method !== 'GET') return;

  // Lazy runtime cache for Hán-Việt dictionary JSON (not precached on initial install)
  if (url.pathname.includes('/data/hanviet-core.json')) {
    event.respondWith(
      caches.open(RUNTIME_DICT_CACHE).then(async (cache) => {
        const hit = await cache.match(event.request);
        if (hit) return hit;
        const res = await fetch(event.request);
        if (res.ok) cache.put(event.request, res.clone());
        return res;
      })
    );
    return;
  }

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

  // Network-first (bypassing stale HTTP disk cache) so updates appear immediately; fallback to cache offline
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' })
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
