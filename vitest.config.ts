import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // `workers-fetch-proxy` 内部静态导入了 `cloudflare:sockets`，必须由 Vite 内联解析以命中下方 stub。
    server: { deps: { inline: ['workers-fetch-proxy'] } },
  },
  resolve: {
    // `cloudflare:sockets` 只在 workerd 里存在；节点环境给一个会大声失败的桩。
    alias: { 'cloudflare:sockets': fileURLToPath(new URL('./tests/sockets-stub.ts', import.meta.url)) },
  },
});
