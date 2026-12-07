// Service worker: cache do app, recebimento de push e clique na notificação.
const VERSION = 'v3.4.0';
const SHELL = ['./', './index.html', './app.js', './config.js', './styles.css', './manifest.webmanifest', './icons/icon-192.png', './icons/badge-96.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // app shell: rede primeiro, cache como reserva (funciona offline)
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('./index.html')))
  );
});

// ------------------------------------------------------------------ push
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'Olist Notifica', body: event.data?.text() }; }

  const title = data.title || 'Olist Notifica';
  const options = {
    body: data.body || '',
    icon: new URL('./icons/icon-192.png', self.registration.scope).href,
    badge: new URL('./icons/badge-96.png', self.registration.scope).href,
    tag: data.tag,
    renotify: Boolean(data.tag),
    silent: Boolean(data.silent),
    vibrate: data.silent ? undefined : ({ sale: [80, 40, 80, 40, 220], deadline: [300, 120, 300, 120, 300], release: [150, 80, 150, 80, 400], pending: [200, 100, 200, 100, 200], low: [400, 150, 200], out: [400, 150, 400] })[data.kind] || [200, 100, 200],
    requireInteraction: data.kind === 'deadline' || data.kind === 'release',
    timestamp: Date.now(),
    data: { url: new URL(data.url || './', self.registration.scope).href, kind: data.kind },
  };

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);
      // contador no ícone do app (Android/desktop/iOS 16.4+, quando suportado)
      if (self.navigator.setAppBadge) {
        const n = (await self.registration.getNotifications()).length;
        self.navigator.setAppBadge(n).catch(() => {});
      }
      // avisa telas abertas para atualizar a lista na hora
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      wins.forEach((w) => w.postMessage({ type: 'push', data }));
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.url || self.registration.scope;
  event.waitUntil(
    (async () => {
      if (self.navigator.clearAppBadge) self.navigator.clearAppBadge().catch(() => {});
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of wins) {
        if (w.url.startsWith(self.registration.scope)) {
          await w.focus();
          w.postMessage({ type: 'navigate', url: target });
          return;
        }
      }
      await self.clients.openWindow(target);
    })()
  );
});

// O navegador pode trocar a assinatura: renova sozinho e avisa o servidor.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      const oldEndpoint = event.oldSubscription?.endpoint;
      const api = await apiBase();
      const { vapidPublicKey } = await (await fetch(`${api}/public-config`)).json();
      const sub =
        event.newSubscription ||
        (await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(vapidPublicKey) }));
      if (oldEndpoint) {
        await fetch(`${api}/push/resubscribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldEndpoint, subscription: sub.toJSON() }),
        });
      }
    })()
  );
});

function urlB64ToUint8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

// lê o endereço da API do config.js do app
async function apiBase() {
  const txt = await (await fetch(new URL('./config.js', self.registration.scope))).text();
  return (txt.match(/NOTIFICA_API\s*=\s*'([^']+)'/) || [])[1];
}
