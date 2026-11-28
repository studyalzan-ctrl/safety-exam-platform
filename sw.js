/* ============================================================
   sw.js — Service Worker للعمل بدون إنترنت
   استراتيجية:
   - ملفات الواجهة (HTML/CSS/JS/Aimanifest/Aicons): Cache First
     ثم تحديث في الخلفية (stale-while-revalidate).
   - طلبات المزامنة (contents/, auth/) لا تُخزَّن أبداً.
   ============================================================ */
'use strict';

const CACHE = 'safety-exam-v1';
const APP_FILES = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/css/styles.css',
  './assets/js/sync-config.js',
  './assets/js/store.js',
  './assets/js/cloud.js',
  './assets/js/quiz.js',
  './assets/js/app.js',
  './data/questions.js',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/contents/') || url.pathname.includes('/auth/')) return;

  event.respondWith(
    caches.match(req).then(hit => {
      const network = fetch(req).then(res => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || network;
    })
  );
});
