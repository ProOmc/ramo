const fallbackCache = 'ramo-offline-v2';
const fallbackPage = '/offline.html';

self.addEventListener('install', event => {
  event.waitUntil(caches.open(fallbackCache).then(cache => cache.add(fallbackPage)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('ramo-offline-') && key !== fallbackCache) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.mode === 'navigate' && url.origin === self.location.origin &&
      (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith(fetch(event.request).then(response => {
      return [502, 503, 504].includes(response.status) ? caches.match(fallbackPage) : response;
    }).catch(() => caches.match(fallbackPage)));
  }
});
