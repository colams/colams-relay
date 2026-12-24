import { afterEach, describe, expect, test } from 'vitest';

import { LIMITS } from '../src/config.js';
import type { RelayConfig, RelayLimits } from '../src/config.js';
import type { AppLogger } from '../src/logger.js';
import { startTunnel } from '../src/worker/tunnel.js';
import type { ConnectTcpFn, LookupFn, LookupRecord } from '../src/worker/tunnel.js';
import { FakeRelaySocket, FakeWebSocket, captureLogger, settle, silentLogger, waitFor } from './worker-fakes.js';

const PUBLIC_V4 = '93.184.216.34';
const active: FakeWebSocket[] = [];

afterEach(async () => {
  for (const ws of active.splice(0)) ws.emitClose();
  await settle();
});

function makeConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    port: 0,
    token: 'unit-test-token',
    colams: 'unit-test-colams',
    allowedHosts: ['qq.com'],
    allowedPorts: new Set([443, 80]),
    maxConns: 20,
    logLevel: 'silent',
    docsEnabled: true,
    ...overrides,
  };
}

interface NewTestOptions {
  config?: Partial<RelayConfig>;
  limits?: Partial<RelayLimits>;
  lookup?: LookupFn;
  connectTcp?: ConnectTcpFn;
  logger?: AppLogger;
}

function newTest(options: NewTestOptions = {}) {
  const ws = new FakeWebSocket(0);
  ws.accept();
  active.push(ws);

  const lookups: string[] = [];
  const connects: Array<{ address: string; port: number; timeoutMs: number }> = [];
  let lastSocket: FakeRelaySocket | null = null;

  const lookup: LookupFn = async (host, lookupOptions) => {
    lookups.push(host);
    if (options.lookup) return options.lookup(host, lookupOptions);
    return [{ address: PUBLIC_V4, family: 4 }];
  };

  const connectTcp: ConnectTcpFn = async (address, port, timeoutMs) => {
    connects.push({ address, port, timeoutMs });
    if (options.connectTcp) return options.connectTcp(address, port, timeoutMs);
    lastSocket = new FakeRelaySocket();
    return lastSocket;
  };

  startTunnel(ws, {
    config: makeConfig(options.config),
    limits: { handshakeTimeoutMs: 500, connectTimeoutMs: 300, ...options.limits },
    logger: options.logger ?? silentLogger(),
    lookup,
    connectTcp,
  });

  return {
    ws,
    lookups,
    connects,
    get lastSocket(): FakeRelaySocket | null {
      return lastSocket;
    },
  };
}

const CONNECT_FRAME = { type: 'connect', host: 'www.qq.com', port: 443 };

async function expectProtocolError(h: ReturnType<typeof newTest>, payload: string | Uint8Array | object) {
  if (typeof payload === 'string' || payload instanceof Uint8Array) {
    h.ws.emitMessage(payload);
  } else {
    h.ws.emitMessage(JSON.stringify(payload));
  }
  await waitFor(() => h.ws.jsonMessages().some((message) => message.type === 'error'));
  const error = h.ws.jsonMessages().find((message) => message.type === 'error');
  return { error, closeCode: h.ws.closeCalls.at(-1)?.code };
}

async function connectAndAwaitConnected(h: ReturnType<typeof newTest>): Promise<void> {
  h.ws.emitMessage(JSON.stringify(CONNECT_FRAME));
  await waitFor(() => h.ws.jsonMessages().some((message) => message.type === 'connected'));
}

describe('Worker tunnel 状态机', () => {
  test('connect -> connected -> 双向二进制转发，连接用已解析 IP 而非域名', async () => {
    const h = newTest();
    await connectAndAwaitConnected(h);

    expect(h.lookups).toEqual(['www.qq.com']);
    expect(h.connects).toHaveLength(1);
    expect(h.connects[0].address).toBe(PUBLIC_V4);
    expect(h.connects[0].port).toBe(443);
    expect(h.lastSocket).not.toBeNull();

    h.ws.emitMessage(new Uint8Array([1, 2, 3]));
    await waitFor(() => h.lastSocket!.received.length === 1);
    expect(Array.from(h.lastSocket!.received[0])).toEqual([1, 2, 3]);

    h.lastSocket!.push(new Uint8Array([9, 8, 7]));
    await waitFor(() => h.ws.binaryMessages().length === 1);
    expect(Array.from(h.ws.binaryMessages()[0])).toEqual([9, 8, 7]);

    h.ws.emitClose();
    await settle();
    expect(h.lastSocket!.closed).toBe(true);
  });

  test('白名单、端口、私网地址都会返回结构化错误且不连接目标', async () => {
    let lookupCalls = 0;
    const h = newTest({
      lookup: async () => {
        lookupCalls += 1;
        return [{ address: PUBLIC_V4, family: 4 }];
      },
      connectTcp: async () => {
        throw new Error('connect should not be called');
      },
    });

    let result = await expectProtocolError(h, { type: 'connect', host: 'evilqq.com', port: 443 });
    expect(result.error.code).toBe('HOST_NOT_ALLOWED');
    expect(lookupCalls).toBe(0);

    // 失败后的 ws 已进入 closing；后续用新的 ws 测剩下的分支。
    const h2 = newTest({
      lookup: async () => [{ address: PUBLIC_V4, family: 4 }],
      connectTcp: async () => { throw new Error('connect should not be called'); },
    });
    result = await expectProtocolError(h2, { type: 'connect', host: 'www.qq.com', port: 22 });
    expect(result.error.code).toBe('PORT_NOT_ALLOWED');
    expect(lookupCalls).toBe(0);

    const h3 = newTest({
      lookup: async () => [
        { address: PUBLIC_V4, family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      connectTcp: async () => { throw new Error('connect should not be called'); },
    });
    result = await expectProtocolError(h3, CONNECT_FRAME);
    expect(result.error.code).toBe('PRIVATE_ADDRESS');
  });

  test('PRIVATE_ADDRESS 的日志保留完整 DNS 结果与 blocked 地址', async () => {
    const { logger, events } = captureLogger();
    const h = newTest({
      logger,
      lookup: async () => [
        { address: PUBLIC_V4, family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      connectTcp: async () => { throw new Error('connect should not be called'); },
    });
    const result = await expectProtocolError(h, CONNECT_FRAME);
    expect(result.error.code).toBe('PRIVATE_ADDRESS');
    const rejected = events.find((entry) => entry.event === 'private_address_rejected');
    expect(rejected?.addresses).toEqual([
      { address: PUBLIC_V4, family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
    expect(rejected?.blocked).toEqual([{ address: '127.0.0.1', family: 4 }]);
    expect(rejected?.host).toBe('www.qq.com');
    expect(rejected?.port).toBe(443);
  });

  test('协议误用：非法 JSON、非法消息、首帧二进制、connected 前数据、connected 后文本', async () => {
    let h = newTest();
    let result = await expectProtocolError(h, 'not-json');
    expect(result.error.code).toBe('INVALID_JSON');
    expect(result.closeCode).toBe(1002);

    h = newTest();
    result = await expectProtocolError(h, { type: 'hello' });
    expect(result.error.code).toBe('INVALID_MESSAGE');

    h = newTest();
    result = await expectProtocolError(h, new Uint8Array([1]));
    expect(result.error.code).toBe('INVALID_MESSAGE');

    // lookup 暂不返回时，connected 之前发二进制 -> NOT_CONNECTED。
    let releaseLookup: ((records: LookupRecord[]) => void) | null = null;
    const lookupStarted = new Promise<void>((resolve) => {
      h = newTest({
        lookup: () => new Promise<LookupRecord[]>((res) => {
          releaseLookup = res;
          resolve();
        }),
      });
    });
    h.ws.emitMessage(JSON.stringify(CONNECT_FRAME));
    await lookupStarted;
    h.ws.emitMessage(new Uint8Array([4, 5]));
    await waitFor(() => h.ws.jsonMessages().some((message) => message.code === 'NOT_CONNECTED'));
    releaseLookup!([]);

    h = newTest();
    await connectAndAwaitConnected(h);
    h.ws.emitMessage('text-after-connected');
    await waitFor(() => h.ws.jsonMessages().some((message) => message.code === 'UNEXPECTED_TEXT'));
    expect(h.ws.closeCalls.at(-1)?.code).toBe(1002);
  });

  test('CONNECT_FAILED 与 CONNECT_TIMEOUT', async () => {
    let h = newTest({
      connectTcp: async () => {
        throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      },
    });
    let result = await expectProtocolError(h, CONNECT_FRAME);
    expect(result.error.code).toBe('CONNECT_FAILED');
    expect(result.closeCode).toBe(1008);

    h = newTest({
      connectTcp: () => new Promise<never>(() => {}),
      limits: { connectTimeoutMs: 40, handshakeTimeoutMs: 500 },
    });
    result = await expectProtocolError(h, CONNECT_FRAME);
    expect(result.error.code).toBe('CONNECT_TIMEOUT');
  });

  test('DNS 失败、握手超时', async () => {
    let h = newTest({
      lookup: async () => { throw Object.assign(new Error('dns fail'), { code: 'ENOTFOUND' }); },
    });
    let result = await expectProtocolError(h, CONNECT_FRAME);
    expect(result.error.code).toBe('DNS_FAILED');

    h = newTest({ limits: { handshakeTimeoutMs: 30, connectTimeoutMs: 200 } });
    await waitFor(() => h.ws.jsonMessages().some((message) => message.code === 'HANDSHAKE_TIMEOUT'));
    const error = h.ws.jsonMessages().find((message) => message.code === 'HANDSHAKE_TIMEOUT');
    expect(error).toBeTruthy();
    expect(h.ws.closeCalls.at(-1)?.code).toBe(1008);
  });

  test('多个地址优先 IPv4；第一个失败后继续下一个地址', async () => {
    const sockets: FakeRelaySocket[] = [];
    let first = true;
    const h = newTest({
      lookup: async () => [
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        { address: PUBLIC_V4, family: 4 },
      ],
      connectTcp: async (address) => {
        if (first) {
          first = false;
          expect(address).toBe(PUBLIC_V4);
          throw Object.assign(new Error('nope'), { code: 'ECONNREFUSED' });
        }
        const socket = new FakeRelaySocket();
        sockets.push(socket);
        return socket;
      },
    });
    await connectAndAwaitConnected(h);
    expect(h.connects.map((c) => c.address)).toEqual([
      PUBLIC_V4,
      '2606:2800:220:1:248:1893:25c8:1946',
    ]);
    expect(sockets).toHaveLength(1);
  });

  test('目标发送数据按 maxPayloadBytes 切片', async () => {
    const h = newTest({ limits: { maxPayloadBytes: 64, handshakeTimeoutMs: 500 } });
    await connectAndAwaitConnected(h);
    h.lastSocket!.push(new Uint8Array(200).fill(7));
    await waitFor(() => h.ws.binaryMessages().length === 4);
    expect(h.ws.binaryMessages().map((b) => b.length)).toEqual([64, 64, 64, 8]);
  });

  test('入站消息超过 maxPayloadBytes 关闭码 1009；客户端文本帧返回 UNEXPECTED_TEXT', async () => {
    const h = newTest({ limits: { maxPayloadBytes: 256 } });
    await connectAndAwaitConnected(h);
    h.ws.emitMessage(new Uint8Array(257));
    await waitFor(() => h.ws.closeCalls.length > 0);
    expect(h.ws.closeCalls.at(-1)?.code).toBe(1009);

    const h2 = newTest();
    await connectAndAwaitConnected(h2);
    h2.ws.emitMessage('text-after-connected');
    await waitFor(() => h2.ws.jsonMessages().some((message) => message.code === 'UNEXPECTED_TEXT'));
  });

  test('有界写队列：超过高水位返回 BACKPRESSURE 并关连接', async () => {
    const h = newTest({ limits: { wsHighWaterBytes: 8, maxPayloadBytes: 1024 } });
    await connectAndAwaitConnected(h);
    h.ws.emitMessage(new Uint8Array(6));
    h.ws.emitMessage(new Uint8Array(6));
    await waitFor(() => h.ws.jsonMessages().some((message) => message.code === 'BACKPRESSURE'));
    const error = h.ws.jsonMessages().find((message) => message.code === 'BACKPRESSURE');
    expect(error).toBeTruthy();
    expect(h.ws.closeCalls.at(-1)?.code).toBe(1013);
  });

  test('目标关闭返回 1000；目标读错误返回 TARGET_ERROR 1011', async () => {
    const h = newTest();
    await connectAndAwaitConnected(h);
    h.lastSocket!.end();
    await waitFor(() => h.ws.closeCalls.some((call) => call.code === 1000));

    const h2 = newTest();
    await connectAndAwaitConnected(h2);
    h2.lastSocket!.fail(new Error('boom'));
    await waitFor(() => h2.ws.jsonMessages().some((message) => message.code === 'TARGET_ERROR'));
    expect(h2.ws.closeCalls.at(-1)?.code).toBe(1011);
  });

  test('默认限制来自 config 的 LIMITS（Worker 没有心跳 timer）', () => {
    expect(LIMITS.maxPayloadBytes).toBe(32 * 1024);
    expect(LIMITS.handshakeTimeoutMs).toBe(10_000);
  });
});
