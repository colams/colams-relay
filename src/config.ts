import type { LogLevel } from './logger.js';
import { parseHostSuffixes } from './host-policy.js';

export interface RelayLimits {
  handshakeTimeoutMs: number;
  connectTimeoutMs: number;
  pingIntervalMs: number;
  maxPayloadBytes: number;
  wsHighWaterBytes: number;
  wsLowWaterBytes: number;
  maxAddressesPerHost: number;
}

/** 协议层与资源限制常量（README 设计要求：10s 连接超时、20–30s 心跳、16–32 KiB 帧）。 */
export const LIMITS: RelayLimits = Object.freeze({
  handshakeTimeoutMs: 10_000,
  connectTimeoutMs: 10_000,
  pingIntervalMs: 25_000,
  maxPayloadBytes: 32 * 1024,
  wsHighWaterBytes: 1024 * 1024,
  wsLowWaterBytes: 256 * 1024,
  maxAddressesPerHost: 16,
});

export interface RelayConfig {
  port: number;
  token: string;
  colams: string;
  allowedHosts: string[];
  allowedPorts: Set<number>;
  maxConns: number;
  logLevel: LogLevel;
  docsEnabled: boolean;
}

/** NestJS DI 的配置注入 token（AppModule.forRoot 提供）。 */
export const RELAY_CONFIG = Symbol('RELAY_CONFIG');

export const DEFAULT_MAX_CONNS = 256;
export const DEFAULT_ALLOWED_PORTS = '443,80';
export const DEFAULT_COLAMS = 'colams';

/** 不设置 RELAY_ALLOWED_HOSTS 时使用的内置初始域名后缀清单（与主 README 第 7 节一致）。 */
export const DEFAULT_ALLOWED_HOSTS = [
  'qq.com',
  'gtimg.com',
  'gtimg.cn',
  'qlogo.cn',
  'weixin.qq.com',
  'weixin.com',
  'wechat.com',
  'qpic.cn',
  'tencent.com',
  'tencent-cloud.net',
  'tencent-cloud.com',
  'tencentcs.com',
  'tencentcloudapi.com',
  'myqcloud.com',
  'qcloud.com',
  'tencentmusic.com',
  'tencentvideo.com',
  'workbuddy.cn',
  'workbuddy.ai',
  'codebuddy.cn',
  'codebuddy.ai',
];

const LOG_LEVELS: ReadonlySet<LogLevel> = new Set(['debug', 'info', 'warn', 'error', 'silent']);

export function parsePortList(raw: string | number): Set<number> {
  const text = String(raw ?? '');
  const ports = new Set<number>();
  for (const part of text.split(',')) {
    const item = part.trim();
    if (!item) continue;
    if (!/^[0-9]+$/.test(item)) {
      throw new Error(`端口不是 1–65535 的整数: ${item}`);
    }
    const port = Number(item);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error(`端口不是 1–65535 的整数: ${item}`);
    }
    ports.add(port);
  }
  if (ports.size === 0) throw new Error('端口白名单不能为空');
  return ports;
}

function parsePositiveInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} 必须是正整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100000) {
    throw new Error(`${name} 必须是 1–100000 的正整数`);
  }
  return value;
}

function parseBoolean(raw: string | undefined, name: string, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name} 只能是 true 或 false`);
}

/**
 * 从环境变量读取配置。默认只需设置 RELAY_COLAMS（对应 X-Relay-Colams 请求头）：
 * - RELAY_TOKEN 不设置时，/tunnel 不再要求 Authorization Bearer，只靠 X-Relay-Colams 门禁；
 * - RELAY_ALLOWED_HOSTS 不设置时，使用内置 DEFAULT_ALLOWED_HOSTS 清单。
 * 任何非法配置都会抛出错误，由 main.ts 打印后退出。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const port = parsePositiveInt(env.PORT, 'PORT', 8000);
  if (port > 65535) throw new Error('PORT 必须是 1–65535 的整数');

  const token = String(env.RELAY_TOKEN ?? '').trim();
  if (/\s/.test(token)) throw new Error('RELAY_TOKEN 不能包含空白字符');

  const colams = String(env.RELAY_COLAMS ?? DEFAULT_COLAMS).trim();
  if (!colams) throw new Error('RELAY_COLAMS 不能为空');
  if (/\s/.test(colams)) throw new Error('RELAY_COLAMS 不能包含空白字符');

  const allowedHostsRaw = typeof env.RELAY_ALLOWED_HOSTS === 'string' ? env.RELAY_ALLOWED_HOSTS.trim() : '';
  const allowedHosts = parseHostSuffixes(allowedHostsRaw || DEFAULT_ALLOWED_HOSTS.join(','));
  const allowedPorts = parsePortList(env.RELAY_ALLOWED_PORTS ?? DEFAULT_ALLOWED_PORTS);

  const maxConns = parsePositiveInt(env.RELAY_MAX_CONNS, 'RELAY_MAX_CONNS', DEFAULT_MAX_CONNS);
  const logLevelRaw = String(env.LOG_LEVEL ?? 'info').trim().toLowerCase() || 'info';
  if (!LOG_LEVELS.has(logLevelRaw as LogLevel)) {
    throw new Error(`LOG_LEVEL 只能是: ${[...LOG_LEVELS].join(', ')}`);
  }
  const docsEnabled = parseBoolean(env.RELAY_DOCS_ENABLED, 'RELAY_DOCS_ENABLED', true);

  return {
    port,
    token,
    colams,
    allowedHosts,
    allowedPorts,
    maxConns,
    logLevel: logLevelRaw as LogLevel,
    docsEnabled,
  };
}
