import * as crypto from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { isColamsExemptPath } from './path-policy.js';

export const COLAMS_HEADER = 'x-relay-colams';

/** 与 token 比较相同：先做 SHA-256 再 timingSafeEqual，避免比较长度/内容时序泄漏。 */
export function colamsMatches(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(a, b);
}

/** 兼容既有导入：路径豁免规则位于 path-policy，供 Node 与 Worker 入口共用。 */
export { isColamsExemptPath };

/**
 * 在挂载 Swagger/Knife4j 和 Nest 路由之前调用，保证除 `/healthz` 与 Swagger/Knife4j 文档
 * 入口/静态资源外的 HTTP 请求都先过 X-Relay-Colams 门禁。
 * WebSocket Upgrade 走 TunnelHub.handleUpgrade 的同一检查。
 */
export function installColamsGate(app: INestApplication, expected: string): void {
  app.use((req: Request, res: Response, next: NextFunction): void => {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://relay.local').pathname;
    } catch {}
    if (isColamsExemptPath(pathname) || colamsMatches(req.headers[COLAMS_HEADER], expected)) {
      next();
      return;
    }
    res.status(403).json({ error: 'colams_required' });
  });
}
