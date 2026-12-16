/* 화면이 꺼져 있어도 서버가 보낸 가격 알림을 시스템 알림으로 표시 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
const tell = async () => { for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) c.postMessage('sync') };
self.addEventListener('push', e => {
  let m = {}; try { m = e.data.json() } catch { }
  const price = m.tag === 'price';
  e.waitUntil(Promise.all([self.registration.showNotification(m.t || '가격 알림', {
    body: m.b || '앱을 열어 확인해 주세요.', tag: m.tag || 'price', renotify: true, requireInteraction: true, vibrate: [300, 120, 300, 120, 500],
    icon: 'icon-192.png', badge: 'badge.png', lang: 'ko', timestamp: Date.now(), data: { k: m.k },
    actions: price ? [{ action: 'ack', title: '확인' }, { action: 'open', title: '차트 보기' }] : []
  }), tell()]));
});
/* 서버 주소는 앱이 캐시에 남겨 둔 값을 사용 */
async function ack(k) {
  if (!k) return; const r = await (await caches.open('srv')).match('url'); if (!r) return; const u = await r.text();
  for (let i = 0; i < 3; i++) try { if ((await fetch(u + '/ack', { method: 'POST', body: JSON.stringify({ k }) })).ok) return } catch { await new Promise(f => setTimeout(f, 1500)) }
}
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const done = ack(e.notification.data?.k).then(tell);
  if (e.action === 'ack') return e.waitUntil(done);
  e.waitUntil(Promise.all([done, (async () => {
    const c = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))[0];
    if (c) { await c.focus(); c.postMessage('alert') } else await self.clients.openWindow('./#alert');
  })()]));
});
