'use strict';
// Caches the app shell so the page still opens if the server is briefly unreachable.
// (Service workers only run on HTTPS or localhost; on plain http://192.168.x.x the app works without it.)
const CACHE = 'airshare-v1';
const SHELL = ['/', '/index.html', '/style.css', '/app.js', '/manifest.json', '/assets/logo.svg', '/assets/icons/icon.svg', '/vendor/qrcode.js'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname === '/api/info') return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request)));
});
