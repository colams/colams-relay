import { afterEach, test } from 'vitest';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';

import { createTunnelHub, isAuthorizedHeader, tokenMatches } from '../src/tunnel-hub.js';
import type { ConnectTcpFn, LookupFn, LookupRecord } from '../src/tunnel-hub.js';
import { createLogger } from '../src/logger.js';
import type { AppLogger } from '../src/logger.js';
import { LIMITS } from '../src/config.js';
import type { RelayConfig, RelayLimits } from '../src/config.js';

const TOKEN = 'unit-test-token-0123456789abcdef';
const COLAMS = 'unit-test-colams';
const PUBLIC_V4 = '93.184.216.34';
const cleanups: Array<() => unknown | Promise<unknown>> = [];

afterEach(async () => {
  const fns = cleanups.splice(0).reverse();
  for (const fn of fns) await fn();
});

type MessageEntry = { data: Buffer; isBinary: boolean };
type MessageWaiter = {
  resolve: (entry: MessageEntry) => void;
  reject: (err: Error) => void;
};

function makeConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    port: 0,
    token: TOKEN,
    colams: COLAMS,
    // 默认按后缀清单测白名单行为；传 allowedHosts: null 可测“允许所有”模式。
    allowedHosts: ['qq.com', 'weixin.qq.com'],
    allowedPorts: new Set([443, 80]),
    maxConns: 20,
    logLevel: 'silent',
    docsEnabled: true,
    ...overrides,
  };
}

const publicLookup: LookupFn = async () => [{ address: PUBLIC_V4, family: 4 }];

function silentLogger() {
  return createLogger('silent');
}

/** 捕获 logger 写出的 JSON 行，供断言日志字段。 */
function captureLogger(): { logger: AppLogger; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const stream = {
    write(chunk: string | Uint8Array): boolean {
      events.push(JSON.parse(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')));
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  return { logger: createLogger('debug', { stdout: stream, stderr: stream }), events };
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

interface StartRelayOptions {
  config?: RelayConfig;
  lookup?: LookupFn;
  connectTcp?: ConnectTcpFn;
  limits?: Partial<RelayLimits>;
  logger?: AppLogger;
}

async function startRelay(options: StartRelayOptions = {}) {
  const config = options.config ?? makeConfig();
  const relay = createTunnelHub({
    config,
    lookup: options.lookup ?? publicLookup,
    connectTcp: options.connectTcp,
    limits: options.limits,
    logger: options.logger ?? silentLogger(),
  });
  // hub 测试不用 Nest：用一个裸 http.Server 提供 HTTP upgrade 事件。
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    relay.closeConnections();
    for (const ws of relay.tunnels) ws.terminate();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { ...relay, server, port, wsUrl: `ws://127.0.0.1:${port}/tunnel` };
}

type RelayHandle = Awaited<ReturnType<typeof startRelay>>;

async function startEcho() {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket: net.Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => socket.write(chunk));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as AddressInfo).port, server };
}

function echoConnector(echoPort: number, calls: Array<{ address: string; port: number; timeoutMs: number }> = []): ConnectTcpFn {
  return (address, port, timeoutMs) => new Promise((resolve, reject) => {
    calls.push({ address, port, timeoutMs });
    const socket = net.connect({ host: '127.0.0.1', port: echoPort });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }, Math.max(1, timeoutMs));
    socket.once('connect', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function createMessageQueue(ws: WebSocket) {
  const queue: MessageEntry[] = [];
  const waiters: MessageWaiter[] = [];
  let closeInfo: { code: number; reason: string } | null = null;

  ws.on('message', (data: RawData, isBinary: boolean) => {
    const entry = { data: rawDataToBuffer(data), isBinary };
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(entry);
    else queue.push(entry);
  });
  ws.on('close', (code: number, reason: Buffer) => {
    closeInfo = { code, reason: reason?.toString?.() ?? '' };
    for (const waiter of waiters.splice(0)) waiter.reject(new Error(`WebSocket closed (${code})`));
  });

  return {
    next(timeoutMs = 2000): Promise<MessageEntry> {
      if (queue.length > 0) return Promise.resolve(queue.shift() as MessageEntry);
      if (closeInfo) return Promise.reject(new Error(`WebSocket closed (${closeInfo.code})`));
      return new Promise<MessageEntry>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>;
        const waiter: MessageWaiter = {
          resolve: (entry) => { clearTimeout(timer); resolve(entry); },
          reject: (err) => { clearTimeout(timer); reject(err); },
        };
        timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`等待 WebSocket 消息超时（${timeoutMs}ms）`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    get closeInfo() { return closeInfo; },
  };
}

function newWs(url: string, headers: Record<string, string> = {}): WebSocket {
  return new WebSocket(url, { headers: { 'X-Relay-Colams': COLAMS, ...headers } });
}

function bearerHeaders(): Record<string, string> {
  return { Authorization: `Bearer ${TOKEN}` };
}

async function openAuthorized(url: string): Promise<WebSocket> {
  const ws = newWs(url, bearerHeaders());
  await once(ws, 'open');
  return ws;
}

function wsHandshakeStatus(url: string, headers: Record<string, string> = {}, withColams = true): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = withColams ? newWs(url, headers) : new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.terminate();
      reject(new Error('等待 WebSocket 升级结果超时'));
    }, 2000);
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res.statusCode);
    });
    ws.on('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(new Error('本应被拒绝，但 WebSocket 升级成功'));
    });
    ws.on('error', () => {
      // 注册了 unexpected-response 的路径不会触发；这里避免未处理的 error。
    });
  });
}

async function connectExpectError(relay: Pick<RelayHandle, 'wsUrl'>, payload: unknown): Promise<{ error: { type: string; code: string; message?: string }; closeCode: number }> {
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  const closed = once(ws, 'close') as Promise<[number, Buffer]>;
  if (Buffer.isBuffer(payload) || typeof payload === 'string') ws.send(payload);
  else ws.send(JSON.stringify(payload));
  const message = await messages.next();
  assert.equal(message.isBinary, false, '错误帧应为文本帧');
  const error = JSON.parse(message.data.toString('utf8'));
  const [code] = await closed;
  return { error, closeCode: code };
}

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await delay(5);
  }
}

test('tokenMatches / isAuthorizedHeader：只接受标准 Bearer 头', () => {
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches(TOKEN, TOKEN + 'x'), false);
  assert.equal(tokenMatches(TOKEN, ''), false);
  assert.equal(isAuthorizedHeader(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(isAuthorizedHeader(`bearer ${TOKEN}`, TOKEN), true);
  assert.equal(isAuthorizedHeader(`Bearer   ${TOKEN}  `, TOKEN), true);
  assert.equal(isAuthorizedHeader(`Basic ${Buffer.from(TOKEN).toString('base64')}`, TOKEN), false);
  assert.equal(isAuthorizedHeader(undefined, TOKEN), false);
  assert.equal(isAuthorizedHeader('Bearer wrong', TOKEN), false);
});

test('WebSocket 鉴权：缺失 / 错误 / 查询串 token 都 401，正确 Bearer 可升级', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });

  assert.equal(await wsHandshakeStatus(relay.wsUrl), 401);
  assert.equal(await wsHandshakeStatus(relay.wsUrl, { Authorization: 'Bearer wrong-token' }), 401);
  assert.equal(await wsHandshakeStatus(`${relay.wsUrl}?token=${TOKEN}`), 401);
  assert.equal(await wsHandshakeStatus(relay.wsUrl, { Authorization: `Basic ${Buffer.from('x:y').toString('base64')}` }), 401);

  const ws = await openAuthorized(relay.wsUrl);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('X-Relay-Colams 门禁：缺失/错误 403，先于 Bearer；带对 colams 才继续到 401/101', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });

  assert.equal(await wsHandshakeStatus(relay.wsUrl, {}, false), 403, '缺失 colams → 403');
  assert.equal(await wsHandshakeStatus(relay.wsUrl, bearerHeaders(), false), 403, '只有 Bearer 没有 colams → 403');
  assert.equal(await wsHandshakeStatus(relay.wsUrl, { ...bearerHeaders(), 'X-Relay-Colams': 'wrong-colams' }, false), 403, '错误 colams → 403');
  assert.equal(await wsHandshakeStatus(relay.wsUrl, {}), 401, 'colams 通过后才轮到 Bearer 401');

  const ws = await openAuthorized(relay.wsUrl);
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('RELAY_TOKEN 未设置（空）时只靠 X-Relay-Colams 门禁：无 Authorization 也能升级', async () => {
  const relay = await startRelay({ config: makeConfig({ token: '' }) });

  assert.equal(await wsHandshakeStatus(relay.wsUrl, {}, false), 403, '缺 colams 仍 403');

  const ws = newWs(relay.wsUrl);
  await once(ws, 'open');
  assert.equal(ws.readyState, WebSocket.OPEN);
  ws.terminate();
});

test('隧道：connect → connected → 二进制回显，连接用的是已校验 IP 而不是域名', async () => {
  const echo = await startEcho();
  const calls: Array<{ address: string; port: number; timeoutMs: number }> = [];
  const lookups: string[] = [];
  const lookup: LookupFn = async (host) => { lookups.push(host); return [{ address: PUBLIC_V4, family: 4 }]; };
  const relay = await startRelay({ lookup, connectTcp: echoConnector(echo.port, calls) });

  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  ws.send(JSON.stringify({ type: 'connect', host: 'WWW.QQ.COM.', port: 443 }));

  let message = await messages.next();
  assert.equal(message.isBinary, false);
  assert.deepEqual(JSON.parse(message.data.toString()), { type: 'connected' });
  assert.deepEqual(lookups, ['www.qq.com']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].address, PUBLIC_V4);
  assert.equal(calls[0].port, 443);

  ws.send(Buffer.from('hello raw tcp'));
  message = await messages.next();
  assert.equal(message.isBinary, true);
  assert.equal(message.data.toString(), 'hello raw tcp');

  const closed = once(ws, 'close');
  ws.close();
  await closed;
});

test('白名单与 SSRF：host/port 被拒，DNS 私网结果会被整单拒绝且从不 connect', async () => {
  let records = [{ address: PUBLIC_V4, family: 4 }];
  let dnsThrows = false;
  let lookupCalls = 0;
  let connectCalls = 0;
  const lookup = async () => {
    lookupCalls += 1;
    if (dnsThrows) throw Object.assign(new Error('dns fail'), { code: 'ENOTFOUND' });
    return records;
  };
  const connectTcp = async () => { connectCalls += 1; throw new Error('connect 不应被调用'); };
  const relay = await startRelay({ lookup, connectTcp });

  let result = await connectExpectError(relay, { type: 'connect', host: 'evilqq.com', port: 443 });
  assert.equal(result.error.code, 'HOST_NOT_ALLOWED');
  assert.equal(lookupCalls, 0);

  result = await connectExpectError(relay, { type: 'connect', host: 'www.qq.com', port: 22 });
  assert.equal(result.error.code, 'PORT_NOT_ALLOWED');
  assert.equal(lookupCalls, 0);

  records = [{ address: '169.254.169.254', family: 4 }];
  result = await connectExpectError(relay, { type: 'connect', host: 'www.qq.com', port: 443 });
  assert.equal(result.error.code, 'PRIVATE_ADDRESS');
  assert.equal(lookupCalls, 1);

  records = [{ address: PUBLIC_V4, family: 4 }, { address: '127.0.0.1', family: 4 }];
  result = await connectExpectError(relay, { type: 'connect', host: 'www.qq.com', port: 443 });
  assert.equal(result.error.code, 'PRIVATE_ADDRESS', '任一解析结果是私网就整单拒绝');

  dnsThrows = true;
  result = await connectExpectError(relay, { type: 'connect', host: 'www.qq.com', port: 443 });
  assert.equal(result.error.code, 'DNS_FAILED');
  assert.equal(connectCalls, 0, '上述拒绝路径都不能调用 connectTcp');
});

test('PRIVATE_ADDRESS 拒绝时日志带完整 DNS 解析结果与 blocked 地址', async () => {
  const { logger, events } = captureLogger();
  const records: LookupRecord[] = [
    { address: PUBLIC_V4, family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];
  const relay = await startRelay({
    lookup: async () => records,
    connectTcp: async () => { throw new Error('不应 connect'); },
    logger,
  });

  const result = await connectExpectError(relay, { type: 'connect', host: 'www.qq.com', port: 443 });
  assert.equal(result.error.code, 'PRIVATE_ADDRESS');

  const rejected = events.find((e) => e.event === 'private_address_rejected');
  assert.ok(rejected, '应记录 private_address_rejected');
  assert.deepEqual(rejected.addresses, [
    { address: PUBLIC_V4, family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);
  assert.deepEqual(rejected.blocked, [{ address: '127.0.0.1', family: 4 }]);
  assert.equal(rejected.addressCount, 2);
  assert.equal(rejected.host, 'www.qq.com');
  assert.equal(rejected.port, 443);

  const lookupOk = events.find((e) => e.event === 'dns_lookup_ok');
  assert.ok(lookupOk, 'debug 级别应记录 dns_lookup_ok');
  assert.deepEqual(lookupOk.addresses, rejected.addresses);
});

test('DNS 失败与连接失败会记录错误码和地址尝试', async () => {
  const { logger, events } = captureLogger();
  let mode = 'dns';
  const lookup: LookupFn = async () => {
    if (mode === 'dns') throw Object.assign(new Error('dns fail'), { code: 'ENOTFOUND' });
    return [{ address: PUBLIC_V4, family: 4 }];
  };
  const connectTcp: ConnectTcpFn = async () => {
    throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  };
  const relay = await startRelay({ lookup, connectTcp, logger });
  const frame = { type: 'connect', host: 'www.qq.com', port: 443 };

  let result = await connectExpectError(relay, frame);
  assert.equal(result.error.code, 'DNS_FAILED');
  const dnsFailed = events.find((e) => e.event === 'dns_lookup_failed');
  assert.ok(dnsFailed);
  assert.equal(dnsFailed.code, 'ENOTFOUND');
  assert.equal(dnsFailed.message, 'dns fail');
  assert.equal(typeof dnsFailed.durationMs, 'number');

  mode = 'ok';
  result = await connectExpectError(relay, frame);
  assert.equal(result.error.code, 'CONNECT_FAILED');
  const attempt = events.find((e) => e.event === 'connect_attempt_failed');
  assert.ok(attempt);
  assert.equal(attempt.address, PUBLIC_V4);
  assert.equal(attempt.code, 'ECONNREFUSED');
  assert.equal(attempt.message, 'refused');
  const exhausted = events.find((e) => e.event === 'connect_attempts_exhausted');
  assert.ok(exhausted);
  assert.equal(exhausted.lastCode, 'ECONNREFUSED');
});

test('允许所有域名（RELAY_ALLOWED_HOSTS 未设置 / *）：任意公网域名通过，IP 字面量与端口白名单仍生效', async () => {
  const echo = await startEcho();
  const relay = await startRelay({
    config: makeConfig({ allowedHosts: null }),
    lookup: publicLookup,
    connectTcp: echoConnector(echo.port),
  });

  // 任意域名（清单模式外的 tgalileo.com 等）都能连。
  const okWs = await openAuthorized(relay.wsUrl);
  const okMessages = createMessageQueue(okWs);
  okWs.send(JSON.stringify({ type: 'connect', host: 'tgalileo.com', port: 443 }));
  let message = await okMessages.next();
  assert.deepEqual(JSON.parse(message.data.toString()), { type: 'connected' });
  okWs.terminate();

  // IP 字面量仍被拒（canonicalizeHost 拒绝 IP）。
  let result = await connectExpectError(relay, { type: 'connect', host: '93.184.216.34', port: 443 });
  assert.equal(result.error.code, 'HOST_NOT_ALLOWED');

  // 端口白名单仍然生效。
  result = await connectExpectError(relay, { type: 'connect', host: 'tgalileo.com', port: 22 });
  assert.equal(result.error.code, 'PORT_NOT_ALLOWED');
});

test('协议误用：非法首帧、connected 前发数据、connected 后发文本都返回结构化错误', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });

  let result = await connectExpectError(relay, 'not-json');
  assert.equal(result.error.code, 'INVALID_JSON');
  assert.equal(result.closeCode, 1002);

  result = await connectExpectError(relay, { type: 'hello' });
  assert.equal(result.error.code, 'INVALID_MESSAGE');
  assert.equal(result.closeCode, 1002);

  result = await connectExpectError(relay, Buffer.from('first-frame-is-binary'));
  assert.equal(result.error.code, 'INVALID_MESSAGE');

  // connected 前发数据：lookup 故意挂着，确认此时任何数据帧都会按协议错误处理。
  let lookupStartedResolve!: () => void;
  const lookupStarted = new Promise<void>((resolve) => { lookupStartedResolve = resolve; });
  let releaseLookup!: (records: LookupRecord[]) => void;
  const slowLookup: LookupFn = () => {
    lookupStartedResolve();
    return new Promise<LookupRecord[]>((resolve) => { releaseLookup = resolve; });
  };
  const slowRelay = await startRelay({ lookup: slowLookup, connectTcp: echoConnector(echo.port) });
  const waitingWs = await openAuthorized(slowRelay.wsUrl);
  const waitingMessages = createMessageQueue(waitingWs);
  waitingWs.send(JSON.stringify({ type: 'connect', host: 'www.qq.com', port: 443 }));
  await lookupStarted;
  waitingWs.send(Buffer.from('too-early'));
  let message = await waitingMessages.next();
  assert.equal(JSON.parse(message.data.toString()).code, 'NOT_CONNECTED');
  releaseLookup([]);

  // connected 后发文本帧。
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  ws.send(JSON.stringify({ type: 'connect', host: 'www.qq.com', port: 443 }));
  await messages.next(); // connected
  const closed = once(ws, 'close');
  ws.send('text-after-connected');
  message = await messages.next();
  assert.equal(JSON.parse(message.data.toString()).code, 'UNEXPECTED_TEXT');
  const [closeCode] = await closed;
  assert.equal(closeCode, 1002);

  waitingWs.terminate();
});

test('连接错误码：DNS 失败、连接失败、CONNECT_TIMEOUT', async () => {
  let mode = 'dns';
  const lookup: LookupFn = async () => {
    if (mode === 'dns') throw Object.assign(new Error('dns fail'), { code: 'ENOTFOUND' });
    return [{ address: PUBLIC_V4, family: 4 }];
  };
  const connectTcp: ConnectTcpFn = async () => {
    if (mode === 'fail') throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    return new Promise<net.Socket>(() => {}); // hang，等 withConnectTimeout 超时
  };
  const relay = await startRelay({
    lookup,
    connectTcp,
    limits: { ...LIMITS, connectTimeoutMs: 80, handshakeTimeoutMs: 1000, pingIntervalMs: 5000 },
  });
  const frame = { type: 'connect', host: 'www.qq.com', port: 443 };

  mode = 'dns';
  let result = await connectExpectError(relay, frame);
  assert.equal(result.error.code, 'DNS_FAILED');

  mode = 'fail';
  result = await connectExpectError(relay, frame);
  assert.equal(result.error.code, 'CONNECT_FAILED');

  mode = 'hang';
  result = await connectExpectError(relay, frame);
  assert.equal(result.error.code, 'CONNECT_TIMEOUT');
});

test('握手超时：升级后不发送 connect 帧会收到 HANDSHAKE_TIMEOUT 并关闭', async () => {
  const relay = await startRelay({
    lookup: publicLookup,
    connectTcp: async () => { throw new Error('不应 connect'); },
    limits: { ...LIMITS, handshakeTimeoutMs: 60, pingIntervalMs: 5000 },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  const closed = once(ws, 'close');
  const message = await messages.next(1000);
  assert.equal(JSON.parse(message.data.toString()).code, 'HANDSHAKE_TIMEOUT');
  const [closeCode] = await closed;
  assert.equal(closeCode, 1008);
});

test('RELAY_MAX_CONNS：超出上限的升级返回 503，释放后可再连接', async () => {
  const echo = await startEcho();
  const relay = await startRelay({
    config: makeConfig({ maxConns: 1 }),
    lookup: publicLookup,
    connectTcp: echoConnector(echo.port),
  });
  const ws1 = await openAuthorized(relay.wsUrl);
  assert.equal(await wsHandshakeStatus(relay.wsUrl, bearerHeaders()), 503);

  ws1.terminate();
  await waitUntil(() => relay.tunnels.size === 0);
  const ws2 = await openAuthorized(relay.wsUrl);
  assert.equal(ws2.readyState, WebSocket.OPEN);
  ws2.terminate();
});

test('目标返回的大数据会被切成不超过 maxPayload 的二进制帧', async () => {
  const echo = await startEcho();
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port) });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  ws.send(JSON.stringify({ type: 'connect', host: 'www.qq.com', port: 443 }));
  await messages.next(); // connected

  const total = 100_000;
  const payload = Buffer.alloc(total);
  for (let i = 0; i < total; i += 1) payload[i] = i % 251;
  for (let offset = 0; offset < total; offset += LIMITS.maxPayloadBytes) {
    ws.send(payload.subarray(offset, offset + LIMITS.maxPayloadBytes));
  }

  const out = Buffer.alloc(total);
  let received = 0;
  let frameCount = 0;
  while (received < total) {
    const message = await messages.next(3000);
    assert.equal(message.isBinary, true);
    assert.ok(message.data.length <= LIMITS.maxPayloadBytes, `帧过大: ${message.data.length}`);
    message.data.copy(out, received);
    received += message.data.length;
    frameCount += 1;
  }
  assert.equal(received, total);
  assert.ok(frameCount >= Math.ceil(total / LIMITS.maxPayloadBytes));
  assert.deepEqual(out, payload);
  ws.terminate();
});

test('心跳：relay 周期发 WS ping，客户端自动 pong 后隧道仍可传数据', async () => {
  const echo = await startEcho();
  const relay = await startRelay({
    lookup: publicLookup,
    connectTcp: echoConnector(echo.port),
    limits: { ...LIMITS, pingIntervalMs: 25, handshakeTimeoutMs: 1000 },
  });
  const ws = await openAuthorized(relay.wsUrl);
  const messages = createMessageQueue(ws);
  let pings = 0;
  ws.on('ping', () => { pings += 1; });
  ws.send(JSON.stringify({ type: 'connect', host: 'www.qq.com', port: 443 }));
  await messages.next(); // connected
  await waitUntil(() => pings >= 2, 2000);
  ws.send(Buffer.from('still-alive'));
  const message = await messages.next(2000);
  assert.equal(message.data.toString(), 'still-alive');
  ws.terminate();
});

test('边界：端口 443 的允许子域和多个合法域名均按后缀规则匹配', async () => {
  const echo = await startEcho();
  const calls: Array<{ address: string; port: number; timeoutMs: number }> = [];
  const relay = await startRelay({ lookup: publicLookup, connectTcp: echoConnector(echo.port, calls) });
  for (const host of ['weixin.qq.com', 'a.b.qq.com', 'qq.com']) {
    const ws = await openAuthorized(relay.wsUrl);
    const messages = createMessageQueue(ws);
    ws.send(JSON.stringify({ type: 'connect', host, port: 443 }));
    const message = await messages.next();
    assert.equal(JSON.parse(message.data.toString()).type, 'connected', host);
    ws.terminate();
  }
});
