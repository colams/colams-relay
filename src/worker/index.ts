import { createWorkerApp } from './app.js';
import { connectTcp, lookupAll } from './tcp.js';
import type { RelayWorkerPair } from './app.js';

const app = createWorkerApp({
  lookup: lookupAll,
  connectTcp,
  createWebSocketPair: () => new WebSocketPair() as unknown as RelayWorkerPair,
});

export default app;
