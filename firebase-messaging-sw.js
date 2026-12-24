/* 四湖分隊班表 FCM推播 Service Worker 版本 20261224-1049
   請把這個檔案與 index.html、manifest.json、icon-192.png、icon-512.png
   放在 GitHub 倉庫同一資料夾（檔名保持 firebase-messaging-sw.js）。
   用途：接收 Firebase Cloud Messaging Web Push（瀏覽器沒開也會跳通知）、
   點通知開啟調假核准頁。不快取任何檔案，不會造成班表版本卡舊版。 */
self.addEventListener('install', function (event) {
  self.skipWaiting();
});
self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});
/* 不攔截請求、不快取，全部走網路 */
self.addEventListener('fetch', function (event) {});

/* FCM推播到達（背景/瀏覽器關閉）：跳系統通知 */
self.addEventListener('push', function (event) {
  var title = '🔔 新的調假申請';
  var body = '有同仁申請調假，待核准';
  var url = './#swap';
  var tag = 'sihu-swap-push';
  try {
    var payload = event.data ? event.data.json() : null;
    if (payload) {
      var n = payload.notification || {};
      var d = payload.data || {};
      var wp = payload.webpush || {};
      var wn = wp.notification || {};
      title = n.title || wn.title || d.title || title;
      body = n.body || wn.body || d.body || body;
      url = d.url || (wp.fcm_options && wp.fcm_options.link) || url;
      tag = d.tag || wn.tag || tag;
    }
  } catch (e) {
    try { if (event.data) body = event.data.text() || body; } catch (e2) {}
  }
  event.waitUntil(self.registration.showNotification(title, {
    body: body,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: tag,
    renotify: true,
    requireInteraction: true,
    vibrate: [200, 100, 200],
    data: { url: url }
  }));
});

/* 點通知：已有班表分頁就切回來並跳到調假核准頁，沒有就新開 */
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || './#swap';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var client = list[i];
        if (client.url.indexOf(self.registration.scope) === 0 && 'focus' in client) {
          client.postMessage({ type: 'sihu-open-swap' });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })
  );
});
