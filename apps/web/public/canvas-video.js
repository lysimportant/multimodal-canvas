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
          nativePreview: event.request.mode === 'no-cors',
          path: new URL(event.request.url).pathname,
          range: event.request.headers.get('range'),
        },
        [port2],
      );
    });
    if (response.previewUrl && event.request.mode === 'no-cors') {
      // 仅将不透明响应交给发起请求的视频元素，不读取或持久化内容。
      const url = new URL(response.previewUrl);
      if (
        url.protocol !== 'https:' ||
        url.origin === self.location.origin ||
        !url.hostname.includes('.') ||
        /(?:\d|\.local|\.internal|\.localhost)\.?$/i.test(url.hostname) ||
        url.username ||
        url.password ||
        url.port ||
        url.hash
      )
        return new Response(null, { status: 403 });
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        return await fetch(url, {
          mode: 'no-cors',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, event.request.signal]),
        });
      } finally {
        clearTimeout(timeout);
      }
    }
    return new Response(response.body, { status: response.status, headers: response.headers });
  } finally {
    port1.close();
  }
}
