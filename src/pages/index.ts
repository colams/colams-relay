import { createPagesApp } from './app.js';
import { connectTcp, lookupAll } from './tcp.js';
import type { PagesWebSocketPair } from './app.js';

/**
 * Cloudflare Pages Advanced mode 入口：构建产物为输出目录根下的 _worker.js。
 * Pages Functions 以 `(request, env, ctx)` 调用 default.fetch，env 中包含 Pages 环境变量与 ASSETS 绑定。
 */
const app = createPagesApp({
  lookup: lookupAll,
  connectTcp,
  createWebSocketPair: () => new WebSocketPair() as unknown as PagesWebSocketPair,
});

export default app;
