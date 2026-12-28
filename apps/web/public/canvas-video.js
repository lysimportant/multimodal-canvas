// 只转发当前标签页自己的临时视频请求。签名、媒体和账号信息均不保存在 Service Worker。
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.destination !== 'video' || request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !/^\/_canvas-video\/[a-f0-9-]{36}$/.test(url.pathname))
    return;
  event.respondWith(play(event).catch(() => new Response(null, { status: 502 })));
});

async function play(event) {
  const client = await self.clients.get(event.clientId);
  if (!client) return new Response(null, { status: 410 });
  const { port1, port2 } = new MessageChannel();
  try {
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(reject, 20000);
      port1.onmessage = ({ data }) => {
        clearTimeout(timer);
        resolve(data);
      };
      client.postMessage(
        {
          type: 'canvas-video-read',
          path: new URL(event.request.url).pathname,
          range: event.request.headers.get('range'),
        },
        [port2],
      );
    });
    return new Response(response.body, { status: response.status, headers: response.headers });
  } finally {
    port1.close();
  }
}
