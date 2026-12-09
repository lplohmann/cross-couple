// Rede primeiro (para pegar atualizações), cache como reserva offline.
const CACHE = 'cc-v10';
const ASSETS = ['./', 'index.html', 'style.css', 'app.js', 'logic.js', 'gen.js', 'words.json', 'manifest.webmanifest', 'icons/icon-192.png', 'vendor/supabase.js', 'fonts/fredoka.woff2'];
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).catch(() => {})); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request)));
});
