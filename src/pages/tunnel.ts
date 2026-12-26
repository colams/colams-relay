import { isIP } from 'node:net';

import { LIMITS } from '../config.js';
import type { RelayConfig, RelayLimits } from '../config.js';
import { canonicalizeHost, isHostAllowed } from '../host-policy.js';
import { isPublicAddress } from '../ip.js';
import type { AppLogger, LogFields, LogLevel } from '../logger.js';

export interface LookupRecord {
  address: string;
  family?: number;
}

export type LookupFn = (
  host: string,
  options: { all: true; verbatim: true },
) => Promise<LookupRecord[]>;

/** cloudflare:sockets.Socket 中本实现实际使用的部分（Pages Functions Advanced mode 可用）。 */
export interface RelaySocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened: Promise<unknown>;
  close(): Promise<void>;
}

export type ConnectTcpFn = (
  address: string,
  port: number,
  timeoutMs: number,
) => Promise<RelaySocket>;

/** Workers WebSocket 中本状态机实际使用的部分；测试里可以用假对象实现。 */
export interface RelayWebSocket {
  readonly readyState: number;
  binaryType: string;
  accept(): void;
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

export interface TunnelOptions {
  config: RelayConfig;
  limits?: Partial<RelayLimits>;
  logger: AppLogger;
  lookup: LookupFn;
  connectTcp: ConnectTcpFn;
  connectionId?: string;
}

const WS_OPEN = 1;
const textEncoder = new TextEncoder();

type CodedError = Error & { code?: string };

function timeoutError(): CodedError {
  return Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
}

function errorCode(err: unknown): string {
  return (err as CodedError | undefined)?.code ?? 'UNKNOWN';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeoutError()), Math.max(1, ms));
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function closeSocketQuietly(socket: RelaySocket | null): void {
  if (!socket) return;
  try {
    void socket.close().catch(() => {});
  } catch {}
}

/** 除了 connectTcp 自己的预算，状态机再强制一个外层超时；迟到成功的 socket 会立即关闭。 */
function connectWithTimeout(
  connectTcp: ConnectTcpFn,
  address: string,
  port: number,
  ms: number,
): Promise<RelaySocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(timeoutError());
    }, Math.max(1, ms));

    let pending: Promise<RelaySocket>;
    try {
      pending = connectTcp(address, port, ms);
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }

    Promise.resolve(pending).then(
      (socket) => {
        if (settled) {
          closeSocketQuietly(socket);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function randomConnectionId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 接管一条已经 accept 的 Worker WebSocket，运行协议 v1 状态机。
 * 第一次消息必须是 connect 文本帧；之后二进制帧按原始 TCP 字节转发。
 */
export function startTunnel(ws: RelayWebSocket, options: TunnelOptions): void {
  const { config, logger, lookup, connectTcp } = options;
  const limits: RelayLimits = { ...LIMITS, ...(options.limits ?? {}) };
  const connId = options.connectionId ?? randomConnectionId();
  const openedAt = Date.now();

  let phase: 'awaiting_connect' | 'connecting' | 'open' | 'closing' | 'closed' = 'awaiting_connect';
  let host: string | null = null;
  let port: number | null = null;
  let targetSocket: RelaySocket | null = null;
  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let queuedBytes = 0;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;

  function log(level: Exclude<LogLevel, 'silent'>, event: string, extra: LogFields = {}): void {
    logger[level](event, { conn: connId, host, port, ...extra });
  }

  function clearTimers(): void {
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  }

  function releaseTarget(): void {
    const socket = targetSocket;
    targetSocket = null;
    writer = null;
    closeSocketQuietly(socket);
  }

  function sendErrorAndClose(code: string, message: string, closeCode: number): void {
    if (phase === 'closing' || phase === 'closed') return;
    phase = 'closing';
    clearTimers();
    releaseTarget();
    log('warn', 'tunnel_error', { code, message });
    try {
      ws.send(JSON.stringify({ type: 'error', code, message }));
    } catch {}
    try {
      ws.close(closeCode, code);
    } catch {
      try { ws.close(); } catch {}
    }
  }

  function closeGracefully(code: number, reason: string): void {
    if (phase === 'closing' || phase === 'closed') return;
    phase = 'closing';
    clearTimers();
    releaseTarget();
    try {
      ws.close(code, reason);
    } catch {
      try { ws.close(); } catch {}
    }
  }

  function cleanup(): void {
    if (phase === 'closed') return;
    phase = 'closed';
    clearTimers();
    releaseTarget();
    log('info', 'tunnel_closed', { durationMs: Date.now() - openedAt });
  }

  function writeToTarget(bytes: Uint8Array): void {
    if (!writer || phase !== 'open') return;
    if (queuedBytes + bytes.byteLength > limits.wsHighWaterBytes) {
      log('warn', 'client_backpressure_limit', {
        queuedBytes,
        incomingBytes: bytes.byteLength,
        maxQueuedBytes: limits.wsHighWaterBytes,
      });
      // Workers WebSocket 不能 pause；超过有界队列就关闭，避免把 128 MiB isolate 内存打满。
      sendErrorAndClose('BACKPRESSURE', 'Too much client data queued for target', 1013);
      return;
    }

    queuedBytes += bytes.byteLength;
    const targetWriter = writer;
    writeChain = writeChain.then(async () => {
      try {
        if (phase === 'open') await targetWriter.write(bytes);
      } catch (err) {
        if (phase === 'open') {
          log('warn', 'target_write_failed', { code: errorCode(err), message: errorMessage(err) });
          sendErrorAndClose('TARGET_ERROR', 'Target connection error', 1011);
        }
      } finally {
        queuedBytes -= bytes.byteLength;
      }
    });
  }

  async function pumpTarget(socket: RelaySocket): Promise<void> {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = socket.readable.getReader();
      while (phase === 'open') {
        const { done, value } = await reader.read();
        if (phase !== 'open') break;
        if (done) {
          closeGracefully(1000, 'target ended');
          break;
        }
        if (!value || value.byteLength === 0) continue;
        for (let offset = 0; offset < value.byteLength && phase === 'open'; offset += limits.maxPayloadBytes) {
          const frame = value.slice(offset, Math.min(value.byteLength, offset + limits.maxPayloadBytes));
          ws.send(frame);
        }
      }
    } catch (err) {
      if (phase === 'open') {
        log('warn', 'target_read_failed', { code: errorCode(err), message: errorMessage(err) });
        sendErrorAndClose('TARGET_ERROR', 'Target connection error', 1011);
      }
    } finally {
      if (reader) {
        try { reader.releaseLock(); } catch {}
      }
    }
  }

  async function openTarget(): Promise<void> {
    const deadline = Date.now() + limits.connectTimeoutMs;
    const dnsStartedAt = Date.now();
    let records: LookupRecord[];
    try {
      records = await withTimeout(
        lookup(host ?? '', { all: true, verbatim: true }),
        deadline - Date.now(),
      );
    } catch (err) {
      log('warn', 'dns_lookup_failed', {
        durationMs: Date.now() - dnsStartedAt,
        code: errorCode(err),
        message: errorMessage(err),
      });
      if (phase === 'connecting') sendErrorAndClose('DNS_FAILED', 'Failed to resolve target host', 1008);
      return;
    }
    const dnsMs = Date.now() - dnsStartedAt;
    if (phase !== 'connecting') return;

    if (!Array.isArray(records) || records.length === 0) {
      log('warn', 'dns_lookup_empty', { durationMs: dnsMs });
      sendErrorAndClose('DNS_FAILED', 'Failed to resolve target host', 1008);
      return;
    }

    const resolved = records.map((record) => ({
      address: typeof record?.address === 'string' ? record.address : null,
      family: record?.family ?? null,
    }));
    log('debug', 'dns_lookup_ok', { durationMs: dnsMs, addressCount: records.length, addresses: resolved });

    if (records.length > limits.maxAddressesPerHost) {
      log('warn', 'dns_too_many_addresses', {
        durationMs: dnsMs,
        addressCount: records.length,
        maxAddressesPerHost: limits.maxAddressesPerHost,
        addresses: resolved,
      });
      sendErrorAndClose('DNS_FAILED', 'Too many DNS results for target host', 1008);
      return;
    }

    const addresses: string[] = [];
    for (const record of records) {
      const address = record && record.address;
      if (typeof address !== 'string' || !isPublicAddress(address)) {
        log('warn', 'private_address_rejected', {
          durationMs: dnsMs,
          addressCount: records.length,
          addresses: resolved,
          blocked: resolved.filter((r) => r.address === null || !isPublicAddress(r.address)),
        });
        sendErrorAndClose('PRIVATE_ADDRESS', 'Target resolves to a non-public address', 1008);
        return;
      }
      if (!addresses.includes(address)) addresses.push(address);
    }
    if (addresses.length === 0) {
      sendErrorAndClose('DNS_FAILED', 'Failed to resolve target host', 1008);
      return;
    }

    // 优先 IPv4，IPv6 作为后备。
    addresses.sort((a, b) => (isIP(a) === 4 ? 0 : 1) - (isIP(b) === 4 ? 0 : 1));

    let lastError: CodedError | null = null;
    let attemptCount = 0;
    const firstAttemptBudget = Math.max(1, Math.floor(limits.connectTimeoutMs * 0.6));

    for (let i = 0; i < addresses.length; i += 1) {
      if (phase !== 'connecting') return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const attemptTimeout = i === 0
        ? Math.min(firstAttemptBudget, remaining)
        : Math.max(1, Math.floor(remaining / (addresses.length - i)));
      attemptCount += 1;
      const attemptStartedAt = Date.now();

      let socket: RelaySocket;
      try {
        socket = await connectWithTimeout(connectTcp, addresses[i], port as number, attemptTimeout);
      } catch (err) {
        lastError = err as CodedError;
        log('debug', 'connect_attempt_failed', {
          address: addresses[i],
          attempt: attemptCount,
          attemptCount: addresses.length,
          timeoutMs: attemptTimeout,
          durationMs: Date.now() - attemptStartedAt,
          code: errorCode(err),
          message: errorMessage(err),
        });
        continue;
      }

      if (phase !== 'connecting') {
        closeSocketQuietly(socket);
        return;
      }

      targetSocket = socket;
      phase = 'open';
      try {
        writer = socket.writable.getWriter();
      } catch (err) {
        log('warn', 'target_writer_failed', { code: errorCode(err), message: errorMessage(err) });
        sendErrorAndClose('TARGET_ERROR', 'Target connection error', 1011);
        return;
      }
      void pumpTarget(socket);

      try {
        ws.send(JSON.stringify({ type: 'connected' }));
      } catch (err) {
        log('warn', 'ws_send_connected_failed', { code: errorCode(err), message: errorMessage(err) });
        sendErrorAndClose('INTERNAL_ERROR', 'Internal relay error', 1011);
        return;
      }

      log('info', 'connect_ok', {
        durationMs: Date.now() - openedAt,
        address: addresses[i],
        attempt: attemptCount,
        attemptCount: addresses.length,
      });
      return;
    }

    if (phase !== 'connecting') return;
    log('warn', 'connect_attempts_exhausted', {
      attemptCount,
      addressCount: addresses.length,
      lastCode: lastError?.code ?? null,
      lastMessage: lastError ? lastError.message : null,
      durationMs: Date.now() - openedAt,
    });
    if ((lastError && lastError.code === 'ETIMEDOUT') || Date.now() >= deadline) {
      sendErrorAndClose('CONNECT_TIMEOUT', 'Timed out connecting to target', 1008);
    } else {
      sendErrorAndClose('CONNECT_FAILED', 'Could not connect to target', 1008);
    }
  }

  function handleConnectMessage(text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      sendErrorAndClose('INVALID_JSON', 'First message must be valid JSON', 1002);
      return;
    }

    if (
      !message ||
      typeof message !== 'object' ||
      Array.isArray(message) ||
      (message as { type?: unknown }).type !== 'connect'
    ) {
      sendErrorAndClose('INVALID_MESSAGE', 'First message must be {"type":"connect","host":"...","port":443}', 1002);
      return;
    }

    const connectMessage = message as { host?: unknown; port?: unknown };
    const normalizedHost = typeof connectMessage.host === 'string' ? canonicalizeHost(connectMessage.host) : null;
    if (normalizedHost) host = normalizedHost;
    if (Number.isInteger(connectMessage.port)) port = connectMessage.port as number;

    if (!normalizedHost || !isHostAllowed(normalizedHost, config.allowedHosts)) {
      sendErrorAndClose(
        'HOST_NOT_ALLOWED',
        config.allowedHosts === null
          ? 'Host must be a valid DNS name; IP literals are not allowed'
          : 'Host is not allowed by RELAY_ALLOWED_HOSTS',
        1008,
      );
      return;
    }
    if (!Number.isInteger(connectMessage.port) || !config.allowedPorts.has(connectMessage.port as number)) {
      sendErrorAndClose('PORT_NOT_ALLOWED', 'Port is not allowed by RELAY_ALLOWED_PORTS', 1008);
      return;
    }

    host = normalizedHost;
    port = connectMessage.port as number;
    phase = 'connecting';
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
    log('info', 'connect_request');
    void openTarget().catch((err) => {
      logger.error('connect_internal_error', {
        conn: connId,
        host,
        port,
        code: errorCode(err),
      });
      sendErrorAndClose('INTERNAL_ERROR', 'Internal relay error', 1011);
    });
  }

  function handleMessage(data: unknown): void {
    const isText = typeof data === 'string';
    let bytes: Uint8Array | null = null;

    if (isText) {
      bytes = textEncoder.encode(data as string);
    } else {
      bytes = toBytes(data);
    }
    if (!bytes) {
      sendErrorAndClose('INVALID_MESSAGE', 'Unsupported WebSocket message type', 1002);
      return;
    }
    if (bytes.byteLength > limits.maxPayloadBytes) {
      log('warn', 'message_too_large', {
        bytes: bytes.byteLength,
        maxPayloadBytes: limits.maxPayloadBytes,
      });
      closeGracefully(1009, 'Message too big');
      return;
    }

    if (phase === 'awaiting_connect') {
      if (!isText) {
        sendErrorAndClose('INVALID_MESSAGE', 'First message must be a JSON text frame', 1002);
        return;
      }
      handleConnectMessage(data as string);
      return;
    }
    if (phase === 'connecting') {
      sendErrorAndClose('NOT_CONNECTED', 'No messages are allowed before connected', 1002);
      return;
    }
    if (phase === 'open') {
      if (isText) {
        sendErrorAndClose('UNEXPECTED_TEXT', 'Only binary frames are allowed after connected', 1002);
        return;
      }
      writeToTarget(bytes);
    }
  }

  ws.addEventListener('message', (event) => {
    handleMessage(event?.data);
  });
  ws.addEventListener('close', () => cleanup());
  ws.addEventListener('error', (event) => {
    const e = event as { error?: { name?: string }; message?: string } | undefined;
    log('warn', 'ws_error', { code: e?.error?.name ?? e?.message ?? 'ERROR' });
  });

  log('info', 'tunnel_opened');
  handshakeTimer = setTimeout(() => {
    if (phase === 'awaiting_connect') {
      sendErrorAndClose('HANDSHAKE_TIMEOUT', 'No connect message received', 1008);
    }
  }, Math.max(1, limits.handshakeTimeoutMs));
}
