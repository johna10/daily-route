/* Daily Route service worker: shows push notifications (sent free through Firebase Cloud Messaging by
   notifier/send.mjs on GitHub Actions) and opens the right screen when one is tapped.
   Messages are data-only, so this file decides how they look, and it needs no Firebase SDK.
   There is no fetch handler on purpose: the app always loads fresh from Firebase Hosting. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let p = {};
  try{ p = e.data ? e.data.json() : {}; }catch{ p = { data:{ body: e.data && e.data.text() } }; }
  const d = p.data || p.notification || p;
  const title = d.title || 'Daily Route';
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    icon: '/assets/icon-192.png',
    badge: '/assets/badge-96.png',
    data: { url: d.url || '/#hub' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/#hub', self.location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    for(const c of all){
      if(new URL(c.url).origin === self.location.origin){ await c.focus(); try{ await c.navigate(url); }catch{} return; }
    }
    await self.clients.openWindow(url);
  })());
});
