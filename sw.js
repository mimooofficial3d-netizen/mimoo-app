// Offline support for mimoo print studio.
// Bump VERSION whenever index.html changes so phones pick up the new build.
const VERSION = 'mimoo-202612232120a';
const SHELL = ['./', './index.html', './manifest.webmanifest', './config.js?v=2', './vendor/supabase.js', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('mimoo-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
function keep(req, res) { if (res && res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); } return res; }
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) {
    // Fonts: cache after first use. Supabase calls are never cached.
    if (/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) e.respondWith(caches.match(req).then(m => m || fetch(req).then(r => keep(req, r))));
    return;
  }
  // The page and config: network first so updates arrive, cached copy when offline.
  if (req.mode === 'navigate' || /\/config\.js$/.test(url.pathname)) {
    e.respondWith(fetch(req.url, { cache: 'no-cache' }).then(r => keep(req, r)).catch(() => caches.match(req).then(m => m || caches.match('./index.html'))));
    return;
  }
  e.respondWith(caches.match(req).then(m => m || fetch(req).then(r => keep(req, r))));
});
