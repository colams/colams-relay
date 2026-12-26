import type { AppLogger, LogFields, LogLevel } from '../logger.js';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** Pages 版日志：直接输出一行 JSON，交给 Pages Functions Logs / Logpush 收集。 */
export function createPagesLogger(level: LogLevel): AppLogger {
  const threshold = ORDER[level];
  if (threshold === undefined) throw new Error(`未知日志级别: ${level}`);

  function write(lvl: Exclude<LogLevel, 'silent'>, event: string, fields: LogFields = {}): void {
    if (ORDER[lvl] < threshold) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level: lvl, event, ...fields });
    if (lvl === 'error' || lvl === 'warn') console.error(line);
    else console.log(line);
  }

  return {
    level,
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}
