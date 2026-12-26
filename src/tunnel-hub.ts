import * as crypto from 'node:crypto';
import * as net from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';

import { LIMITS } from './config.js';
import type { RelayConfig, RelayLimits } from './config.js';
import { COLAMS_HEADER, colamsMatches } from './colams-gate.js';
import { isColamsExemptPath } from './path-policy.js';
import { canonicalizeHost, isHostAllowed } from './host-policy.js';
import { isPublicAddress } from './ip.js';
import { createLogger } from './logger.js';
import type { AppLogger, LogFields, LogLevel } from './logger.js';

export type LookupRecord = { address: string; family?: number };
export type LookupFn = (
  host: string,
  options: { all: true; verbatim: true },
) => Promise<LookupRecord[]>;
export type ConnectTcpFn = (address: string, port: number, timeoutMs: number) => Promise<net.Socket>;

export interface TunnelHubOptions {
  config: RelayConfig;
  limits?: Partial<RelayLimits>;
  logger?: AppLogger;
  lookup?: LookupFn;
  connectTcp?: ConnectTcpFn;
}

export interface TunnelHub {
  config: RelayConfig;
  limits: RelayLimits;
  logger: AppLogger;
  wss: WebSocketServer;
  tunnels: Set<WebSocket>;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  closeConnections(): void;
}

function timeoutError(): Error & { code: string } {
  return Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), Math.max(1, ms));
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(() => promise), timeout]).finally(() => clearTimeout(timer));
}

// 连接尝试超时后，如果 socket 才迟到成功，要立刻销毁它，避免泄漏。
function withConnectTimeout(promise: Promise<net.Socket>, ms: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(timeoutError());
    }, Math.max(1, ms));
    timer.unref?.();
    Promise.resolve(promise).then(
      (socket) => {
        if (settled) {
          try { socket.destroy(); } catch {}
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** 对已通过 DNS+IP 校验的地址发起直接 TCP 连接（不传 hostname，避免再次解析）。 */
export function connectTcp(address: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port, allowHalfOpen: false });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(timeoutError());
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    // 这个监听器在 settle 后保留：避免 resolve 之后、调用方挂 error 监听之前的空档抛 unhandled error。
    socket.on('error', (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

function parseBearerHeader(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** 双方都先做 SHA-256 再 timingSafeEqual，避免比较长度泄漏。 */
export function tokenMatches(expectedToken: string, providedToken: string): boolean {
  if (typeof providedToken !== 'string' || providedToken.length === 0) return false;
  const expected = crypto.createHash('sha256').update(expectedToken).digest();
  const provided = crypto.createHash('sha256').update(providedToken).digest();
  return crypto.timingSafeEqual(expected, provided);
}

export function isAuthorizedHeader(header: unknown, expectedToken: string): boolean {
  const provided = parseBearerHeader(header);
  return provided !== null && tokenMatches(expectedToken, provided);
}

const STATUS_REASONS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  426: 'Upgrade Required',
  503: 'Service Unavailable',
};

function rejectUpgrade(socket: Duplex, status: number, extraHeaders: Record<string, string> = {}): void {
  if (socket.destroyed) return;
  const body = (STATUS_REASONS[status] ?? 'Error') + '\n';
  const lines = [
    `HTTP/1.1 ${status} ${STATUS_REASONS[status] ?? 'Error'}`,
    ...Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}`),
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
  ];
  try {
    socket.end(lines.join('\r\n') + '\r\n\r\n' + body);
  } catch {
    socket.destroy();
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function defaultLookup(host: string): Promise<LookupRecord[]> {
  return dnsLookup(host, { all: true, verbatim: true });
}

/**
 * TunnelHub 只负责原始 WebSocket 升级与隧道状态机，不创建 HTTP server。
 * NestJS 的 RelayService 会把 handleUpgrade 挂到 Nest 的 http.Server 'upgrade' 事件上；
 * /healthz、/tunnel 的普通 HTTP 响应与文档由 Nest controller 负责。
 */
export function createTunnelHub(options: TunnelHubOptions): TunnelHub {
  const config = options.config;
  const limits: RelayLimits = { ...LIMITS, ...(options.limits ?? {}) };
  const logger = options.logger ?? createLogger(config.logLevel);
  const lookup = options.lookup ?? defaultLookup;
  const connectImpl = options.connectTcp ?? connectTcp;

  const tunnels = new Set<WebSocket>();
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: limits.maxPayloadBytes,
  });

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    // 先挂 error 监听，避免握手阶段 socket 出错变成未捕获异常。
    socket.on('error', (err: NodeJS.ErrnoException) => logger.debug('socket_error', { code: err.code ?? 'ERROR' }));
    const reqUrl = req.url ?? '/';
    let pathname: string;
    try {
      pathname = new URL(reqUrl, 'http://relay.local').pathname;
    } catch {
      rejectUpgrade(socket, 400);
      return;
    }

    // 与 HTTP 门禁一致：除 /healthz 外，所有 Upgrade 也先要求 X-Relay-Colams。
    if (!isColamsExemptPath(pathname) && !colamsMatches(req.headers[COLAMS_HEADER], config.colams)) {
      logger.warn('upgrade_rejected', { reason: 'invalid_colams' });
      rejectUpgrade(socket, 403);
      return;
    }

    if (pathname !== '/tunnel') {
      rejectUpgrade(socket, 404);
      return;
    }

    if (config.token !== '' && !isAuthorizedHeader(req.headers.authorization, config.token)) {
      logger.warn('upgrade_rejected', { reason: 'unauthorized' });
      rejectUpgrade(socket, 401, { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    // 只有 active conn 触发上限时拒绝。连接加入 tunnels 发生在 handleUpgrade 的回调里。
    if (tunnels.size >= config.maxConns) {
      logger.warn('upgrade_rejected', { reason: 'max_connections' });
      rejectUpgrade(socket, 503, { 'Retry-After': '5' });
      return;
    }

    try {
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        try {
          handleConnection(ws);
        } catch (err) {
          logger.error('connection_handler_error', { code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' });
          ws.terminate();
        }
      });
    } catch (err) {
      logger.error('upgrade_error', { code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' });
      socket.destroy();
    }
  }

  function handleConnection(ws: WebSocket): void {
    const connId = crypto.randomBytes(4).toString('hex');
    const openedAt = Date.now();
    tunnels.add(ws);

    let phase: 'awaiting_connect' | 'connecting' | 'open' | 'closing' | 'closed' = 'awaiting_connect';
    let host: string | null = null;
    let port: number | null = null;
    let target: net.Socket | null = null;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let isAlive = true;
    let clientPaused = false;

    function log(level: Exclude<LogLevel, 'silent'>, event: string, extra: LogFields = {}): void {
      logger[level](event, { conn: connId, host, port, ...extra });
    }

    function clearTimers(): void {
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    }

    function sendErrorAndClose(code: string, message: string, closeCode: number): void {
      if (phase === 'closing' || phase === 'closed') return;
      phase = 'closing';
      clearTimers();
      if (target) { target.destroy(); target = null; }
      log('warn', 'tunnel_error', { code, message });
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'error', code, message }));
          ws.close(closeCode, code);
        } else {
          ws.terminate();
        }
      } catch {
        ws.terminate();
      }
      // 客户端不配合 close 握手时，最多等 2 秒强制清理。
      const force = setTimeout(() => ws.terminate(), 2000);
      force.unref?.();
    }

    function closeGracefully(code: number, reason: string): void {
      if (phase === 'closing' || phase === 'closed') return;
      phase = 'closing';
      clearTimers();
      try { ws.close(code, reason); } catch { ws.terminate(); }
      // 正常关闭也要兜底：对端迟迟不完成 close 握手时就强制断开。
      const force = setTimeout(() => ws.terminate(), 2000);
      force.unref?.();
    }

    function fail(code: string, message: string, closeCode = 1008): void {
      sendErrorAndClose(code, message, closeCode);
    }

    function cleanup(): void {
      if (phase === 'closed') return;
      phase = 'closed';
      clearTimers();
      if (target) { target.destroy(); target = null; }
      tunnels.delete(ws);
      log('info', 'tunnel_closed', { durationMs: Date.now() - openedAt });
    }

    function writeToTarget(data: Buffer): void {
      if (!target || target.destroyed || phase !== 'open') return;
      const ok = target.write(data);
      if (!ok && !clientPaused) {
        clientPaused = true;
        ws.pause();
        target.once('drain', () => {
          clientPaused = false;
          if (phase === 'open') ws.resume();
        });
      }
    }

    function handleConnectMessage(data: Buffer, isBinary: boolean): void {
      if (isBinary) {
        fail('INVALID_MESSAGE', 'First message must be a JSON text frame', 1002);
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        fail('INVALID_JSON', 'First message must be valid JSON', 1002);
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message) || (message as { type?: unknown }).type !== 'connect') {
        fail('INVALID_MESSAGE', 'First message must be {"type":"connect","host":"...","port":443}', 1002);
        return;
      }

      const connectMessage = message as { host?: unknown; port?: unknown };
      const normalizedHost = typeof connectMessage.host === 'string' ? canonicalizeHost(connectMessage.host) : null;
      // 拒绝时也要把合法规范化的域名/端口记进日志，便于按实际流量补白名单。
      if (normalizedHost) host = normalizedHost;
      if (Number.isInteger(connectMessage.port)) port = connectMessage.port as number;
      if (!normalizedHost || !isHostAllowed(normalizedHost, config.allowedHosts)) {
        fail(
          'HOST_NOT_ALLOWED',
          config.allowedHosts === null
            ? 'Host must be a valid DNS name; IP literals are not allowed'
            : 'Host is not allowed by RELAY_ALLOWED_HOSTS',
        );
        return;
      }
      if (!Number.isInteger(connectMessage.port) || !config.allowedPorts.has(connectMessage.port as number)) {
        fail('PORT_NOT_ALLOWED', 'Port is not allowed by RELAY_ALLOWED_PORTS');
        return;
      }

      host = normalizedHost;
      port = connectMessage.port as number;
      phase = 'connecting';
      if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
      log('info', 'connect_request');
      openTarget().catch((err: unknown) => {
        logger.error('connect_internal_error', {
          conn: connId,
          host,
          port,
          code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN',
        });
        fail('INTERNAL_ERROR', 'Internal relay error', 1011);
      });
    }

    async function openTarget(): Promise<void> {
      const deadline = Date.now() + limits.connectTimeoutMs;
      const dnsStartedAt = Date.now();
      let records: LookupRecord[];
      try {
        records = await withTimeout(lookup(host ?? '', { all: true, verbatim: true }), deadline - Date.now());
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        log('warn', 'dns_lookup_failed', {
          durationMs: Date.now() - dnsStartedAt,
          code: error?.code ?? 'UNKNOWN',
          message: error?.message ?? '',
        });
        if (phase === 'connecting') fail('DNS_FAILED', 'Failed to resolve target host');
        return;
      }
      const dnsMs = Date.now() - dnsStartedAt;
      if (phase !== 'connecting') return;
      if (!Array.isArray(records) || records.length === 0) {
        log('warn', 'dns_lookup_empty', { durationMs: dnsMs });
        fail('DNS_FAILED', 'Failed to resolve target host');
        return;
      }
      // DNS 解析结果是 PRIVATE_ADDRESS / DNS_FAILED 排查时最关键的信息，直接带 address+family 落日志。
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
        fail('DNS_FAILED', 'Too many DNS results for target host');
        return;
      }

      const addresses: string[] = [];
      for (const record of records) {
        const address = record && record.address;
        if (typeof address !== 'string' || !isPublicAddress(address)) {
          // 解析结果中只要有一个私网/保留地址就整单拒绝，避免只检查第一个的绕过。
          log('warn', 'private_address_rejected', {
            durationMs: dnsMs,
            addressCount: records.length,
            addresses: resolved,
            blocked: resolved.filter((r) => r.address === null || !isPublicAddress(r.address)),
          });
          fail('PRIVATE_ADDRESS', 'Target resolves to a non-public address');
          return;
        }
        if (!addresses.includes(address)) addresses.push(address);
      }
      if (addresses.length === 0) { fail('DNS_FAILED', 'Failed to resolve target host'); return; }
      // 优先 IPv4，IPv6 作为后备；每个地址平分剩余连接超时预算。
      addresses.sort((a, b) => (net.isIP(a) === 4 ? 0 : 1) - (net.isIP(b) === 4 ? 0 : 1));

      let lastError: (Error & { code?: string }) | null = null;
      let attemptCount = 0;
      // 第一个地址给足时间（总预算的 60%），后续地址平分剩余。
      // 避免多 IP 场景每个都分到很少时间、全部擦边超时。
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
        let socket: net.Socket;
        try {
          socket = await withConnectTimeout(connectImpl(addresses[i], port as number, attemptTimeout), attemptTimeout);
        } catch (err) {
          lastError = err as Error & { code?: string };
          log('debug', 'connect_attempt_failed', {
            address: addresses[i],
            attempt: attemptCount,
            attemptCount: addresses.length,
            timeoutMs: attemptTimeout,
            durationMs: Date.now() - attemptStartedAt,
            code: lastError.code ?? 'UNKNOWN',
            message: lastError.message,
          });
          continue;
        }
        if (phase !== 'connecting') { socket.destroy(); return; }

        target = socket;
        phase = 'open';
        attachTarget(socket);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'connected' }));
          log('info', 'connect_ok', {
            durationMs: Date.now() - openedAt,
            address: addresses[i],
            attempt: attemptCount,
            attemptCount: addresses.length,
          });
        } else {
          socket.destroy();
        }
        return;
      }

      if (phase !== 'connecting') return;
      log('warn', 'connect_attempts_exhausted', {
        attemptCount,
        addressCount: addresses.length,
        lastCode: lastError?.code ?? null,
        lastMessage: lastError?.message ?? null,
        durationMs: Date.now() - openedAt,
      });
      if ((lastError && lastError.code === 'ETIMEDOUT') || Date.now() >= deadline) {
        fail('CONNECT_TIMEOUT', 'Timed out connecting to target');
      } else {
        fail('CONNECT_FAILED', 'Could not connect to target');
      }
    }

    function attachTarget(socket: net.Socket): void {
      socket.setNoDelay(true);
      socket.on('data', (chunk: Buffer) => {
        if (phase !== 'open' || ws.readyState !== WebSocket.OPEN) return;
        // 按 32 KiB 切片，保证单条 WebSocket 消息不超过 maxPayload。
        for (let offset = 0; offset < chunk.length; offset += limits.maxPayloadBytes) {
          const frame = chunk.subarray(offset, offset + limits.maxPayloadBytes);
          ws.send(frame, { binary: true }, (err?: Error) => {
            if (err) return;
            if (socket.isPaused() && ws.bufferedAmount <= limits.wsLowWaterBytes) socket.resume();
          });
        }
        if (ws.bufferedAmount >= limits.wsHighWaterBytes) socket.pause();
      });
      socket.on('end', () => closeGracefully(1000, 'target ended'));
      socket.on('close', () => {
        if (phase === 'open' || phase === 'connecting') closeGracefully(1000, 'target closed');
      });
      socket.on('error', () => {
        if (phase === 'open' || phase === 'connecting') fail('TARGET_ERROR', 'Target connection error', 1011);
      });
    }

    ws.on('pong', () => { isAlive = true; });
    ws.on('error', (err: Error) => log('warn', 'ws_error', { code: (err as NodeJS.ErrnoException).code ?? 'ERROR' }));
    ws.on('close', cleanup);
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buffer = rawDataToBuffer(data);
      if (phase === 'awaiting_connect') {
        handleConnectMessage(buffer, isBinary);
        return;
      }
      if (phase === 'connecting') {
        fail('NOT_CONNECTED', 'No messages are allowed before connected', 1002);
        return;
      }
      if (phase === 'open') {
        if (!isBinary) {
          fail('UNEXPECTED_TEXT', 'Only binary frames are allowed after connected', 1002);
          return;
        }
        writeToTarget(buffer);
      }
    });

    handshakeTimer = setTimeout(() => fail('HANDSHAKE_TIMEOUT', 'No connect message received'), limits.handshakeTimeoutMs);
    handshakeTimer.unref?.();

    heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!isAlive) {
        log('warn', 'heartbeat_timeout');
        ws.terminate();
        return;
      }
      isAlive = false;
      try { ws.ping(); } catch { ws.terminate(); }
    }, limits.pingIntervalMs);
    heartbeatTimer.unref?.();

    log('info', 'tunnel_opened');
  }

  /** 正常关停时给现有隧道发 1001（Going Away）；HTTP server 的 close 由 Nest 负责。 */
  function closeConnections(): void {
    for (const ws of tunnels) {
      try { ws.close(1001, 'server shutting down'); } catch { ws.terminate(); }
    }
  }

  return { config, limits, logger, wss, tunnels, handleUpgrade, closeConnections };
}
