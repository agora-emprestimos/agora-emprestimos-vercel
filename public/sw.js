// Service worker do Agora Empréstimos: permite instalar o site como
// aplicativo no celular e recebe as notificações diretas (Web Push)
// mesmo com o site fechado. Não guarda páginas em cache de propósito:
// dados de empréstimo precisam estar sempre atualizados, então a rede
// é sempre a fonte (sem cache, sem tela velha).
'use strict';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Sem cache: toda requisição vai para a rede, como se não houvesse
// service worker. O registro existe para o aplicativo instalável e
// para as notificações push.
self.addEventListener('fetch', () => {});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const title = data.title || 'Agora Empréstimos';
  const options = {
    body: data.body || 'Você tem uma novidade no Agora Empréstimos.',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: data.tag || 'agora-emprestimos',
    renotify: true,
    data: { url: data.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        await client.focus();
        if ('navigate' in client) { try { await client.navigate(url); } catch {} }
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});
