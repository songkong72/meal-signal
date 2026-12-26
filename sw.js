/* 식단 신호등 service worker: app opens offline after the first visit */
const CACHE = 'meal-signal-v70';
const APP_SHELL = ['./', './index.html', './foods.js', './manifest.webmanifest', './icons/icon-192.png?v=2', './icons/icon-512.png?v=2'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  const cdn = /cdn\.tailwindcss\.com|cdn\.jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url.host);
  if (!sameOrigin && !cdn) return; // e.g. the AI analysis server: always live

  if (sameOrigin) {
    // Network first so updates show up right away; cache when offline.
    // 'no-cache' skips the browser's 10-minute HTTP cache so a new version shows on the next open.
    event.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then(res => {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
          return res;
        })
        .catch(() => caches.match(req).then(r => r || caches.match('./index.html')))
    );
  } else {
    // CDN files: cache first, refresh in background
    event.respondWith(
      caches.match(req).then(cached => {
        const live = fetch(req).then(res => {
          caches.open(CACHE).then(c => c.put(req, res.clone()));
          return res;
        }).catch(() => cached);
        return cached || live;
      })
    );
  }
});
