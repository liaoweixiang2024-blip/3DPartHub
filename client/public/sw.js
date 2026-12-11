// 无 fetch handler 的占位 worker：仅为 PWA 可安装性存在，故意不缓存任何内容
// （应用依赖 API/大体积 WASM/模型文件，激进预缓存只会撑爆存储并可能投喂过期包）。
// 历史背景见 git 提交 v6.2.x（Chrome 2023 起已不要求 fetch handler，no-op 监听反而报警）。

const SW_VERSION = '3dparthub-sw-v2';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== SW_VERSION).map((key) => caches.delete(key)));
    })(),
  );
});
