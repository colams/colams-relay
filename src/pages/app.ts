import { loadConfig } from '../config.js';
import type { RelayLimits } from '../config.js';
import type { AppLogger, LogLevel } from '../logger.js';
import { isColamsExemptPath } from '../path-policy.js';
import { colamsMatches, isAuthorizedHeader } from './auth.js';
import { docsResponse } from './docs.js';
import { createPagesLogger } from './logger.js';
import { startTunnel } from './tunnel.js';
import type { ConnectTcpFn, LookupFn, RelayWebSocket } from './tunnel.js';

/** Pages 静态资源绑定（Advanced mode 默认提供）在单测中用最小接口表示。 */
export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface PagesEnv {
  /** Cloudflare Pages Advanced mode 注入的 ASSETS 绑定。 */
  ASSETS?: AssetFetcher;
  RELAY_COLAMS?: string;
  RELAY_TOKEN?: string;
  RELAY_ALLOWED_HOSTS?: string;
  RELAY_ALLOWED_PORTS?: string;
  RELAY_MAX_CONNS?: string;
  LOG_LEVEL?: string;
  RELAY_DOCS_ENABLED?: string;
  [key: string]: unknown;
}

export interface PagesWebSocketPair {
  0: RelayWebSocket;
  1: RelayWebSocket;
}

export interface PagesDeps {
  lookup: LookupFn;
  connectTcp: ConnectTcpFn;
  createWebSocketPair: () => PagesWebSocketPair;
  /** 仅供测试替换 101 响应；默认用 Workers/Pages 的 Response webSocket 扩展。 */
  makeUpgradeResponse?: (client: RelayWebSocket) => Response;
  loggerFactory?: (level: LogLevel) => AppLogger;
  limits?: Partial<RelayLimits>;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body) + '\n', {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function defaultUpgradeResponse(client: RelayWebSocket): Response {
  return new Response(null, {
    status: 101,
    webSocket: client,
  } as unknown as ResponseInit);
}

/** 静态资源路径：有 ASSETS 绑定时交给 Pages 的静态资源服务，仍受 colams 豁免规则约束。 */
function isStaticAssetPath(pathname: string): boolean {
  return pathname.startsWith('/assets/') || pathname === '/favicon.ico' || pathname === '/robots.txt';
}

/**
 * Cloudflare Pages Advanced mode（_worker.js）入口工厂。
 * 导出对象直接作为 Pages Functions 的 default export，接收 (request, env, ctx)。
 * 注意：不要调用 ctx.passThroughOnException()，否则配置/鉴权异常会绕过门禁。
 */
export function createPagesApp(deps: PagesDeps) {
  const loggerFactory = deps.loggerFactory ?? createPagesLogger;
  const upgradeResponse = deps.makeUpgradeResponse ?? defaultUpgradeResponse;

  return {
    async fetch(request: Request, env: PagesEnv, _ctx?: ExecutionContext): Promise<Response> {
      let config;
      try {
        config = loadConfig(env as Record<string, string | undefined>);
      } catch (err) {
        return jsonResponse(500, { error: 'config_error', message: (err as Error).message });
      }

      const pathname = new URL(request.url).pathname;

      // 与 NestJS 版一致：除 /healthz 与文档/静态资源路径外，先过 X-Relay-Colams。
      if (!isColamsExemptPath(pathname)) {
        const providedColams = request.headers.get('x-relay-colams');
        if (!(await colamsMatches(providedColams, config.colams))) {
          return jsonResponse(403, { error: 'colams_required' });
        }
      }

      if (pathname === '/healthz') {
        return jsonResponse(200, { ok: true });
      }

      const docs = docsResponse(pathname, config);
      if (docs) return docs;

      if (pathname === '/tunnel') {
        const upgrade = (request.headers.get('upgrade') ?? '').toLowerCase() === 'websocket';
        if (!upgrade) {
          return new Response(JSON.stringify({ error: 'upgrade_required' }) + '\n', {
            status: 426,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              upgrade: 'websocket',
            },
          });
        }

        if (config.token !== '') {
          const authorized = await isAuthorizedHeader(
            request.headers.get('authorization'),
            config.token,
          );
          if (!authorized) {
            return new Response('Unauthorized\n', {
              status: 401,
              headers: {
                'content-type': 'text/plain; charset=utf-8',
                'www-authenticate': 'Bearer',
              },
            });
          }
        }

        const pair = deps.createWebSocketPair();
        const server = pair[1];
        const client = pair[0];
        // binaryType 必须在 accept() 前设置；否则新兼容日期下二进制消息会变成 Blob。
        server.binaryType = 'arraybuffer';
        server.accept();
        startTunnel(server, {
          config,
          limits: deps.limits,
          logger: loggerFactory(config.logLevel),
          lookup: deps.lookup,
          connectTcp: deps.connectTcp,
        });
        return upgradeResponse(client);
      }

      if (isStaticAssetPath(pathname) && env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response('Not Found\n', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    },
  };
}
