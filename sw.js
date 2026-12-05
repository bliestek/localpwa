/* LocalPWA service worker: caches the shell, serves unpacked app files from Cache Storage. */
const SHELL_CACHE = 'localpwa-shell-v1';
const SHELL_FILES = ['./', 'index.html', 'shell.js', 'payload.js', 'icon-180.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith('localpwa-shell-') && k !== SHELL_CACHE) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  const scope = new URL(self.registration.scope);
  const appPrefix = scope.pathname + 'a/';

  if (url.pathname.startsWith(appPrefix)) {
    e.respondWith((async () => {
      const clean = url.origin + url.pathname;
      const hit = (await caches.match(clean)) || (clean.endsWith('/') && (await caches.match(clean + 'index.html')));
      return hit || new Response('Not found in this app bundle: ' + url.pathname, { status: 404, headers: { 'Content-Type': 'text/plain' } });
    })());
    return;
  }

  // Shell: network first so updates land, cache fallback for offline.
  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      if (res.ok && SHELL_FILES.some((f) => new URL(f, scope).pathname === url.pathname)) {
        const c = await caches.open(SHELL_CACHE);
        c.put(url.origin + url.pathname, res.clone());
      }
      return res;
    } catch (_) {
      return (await caches.match(url.origin + url.pathname, { ignoreSearch: true })) ||
        (e.request.mode === 'navigate' && (await caches.match(new URL('./', scope).href))) ||
        Response.error();
    }
  })());
});
