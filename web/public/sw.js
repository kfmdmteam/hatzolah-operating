// Service worker: phone alerts only. It deliberately caches nothing - patient data must never be stored on the device.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { /* empty push */ }
  e.waitUntil(self.registration.showNotification(d.title || 'EMS alert', {
    body: d.body || '', tag: d.tag || 'ems', renotify: true, requireInteraction: !!d.urgent,
    icon: '/icon-192.png', badge: '/icon-192.png', data: { url: d.url || '/' }, vibrate: d.urgent ? [300, 100, 300, 100, 300] : [200],
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data.url, self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if ('focus' in c) { c.navigate(url); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
