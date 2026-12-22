export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export type LogFields = Record<string, unknown>;

export interface AppLogger {
  readonly level: LogLevel;
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface LoggerStreams {
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

/**
 * 一行一条 JSON 的结构化日志。调用方只传 Host / 端口 / 结果 / 错误码等字段，
 * 不要在 fields 里放入 token、请求内容、URL 或代理凭据。
 */
export function createLogger(level: LogLevel = 'info', streams: LoggerStreams = {}): AppLogger {
  const threshold = ORDER[level];
  if (threshold === undefined) throw new Error(`未知日志级别: ${level}`);
  const stdout = streams.stdout ?? process.stdout;
  const stderr = streams.stderr ?? process.stderr;

  function write(lvl: LogLevel, event: string, fields: LogFields = {}): void {
    if (ORDER[lvl] < threshold) return;
    const record = { ts: new Date().toISOString(), level: lvl, event, ...fields };
    const line = JSON.stringify(record) + '\n';
    (lvl === 'error' ? stderr : stdout).write(line);
  }

  return {
    level,
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}
