import type { RelayConfig } from '../config.js';

/** Workers 版保留最小可读的 OpenAPI 文档；不再依赖 Nest/Swagger UI/Knife4j。 */
export function openApiDocument(config: RelayConfig): Record<string, unknown> {
  return {
    openapi: '3.0.0',
    info: {
      title: 'colams relay (Cloudflare Workers)',
      version: '0.2.0',
      description:
        'WebSocket 隧道：先发 {"type":"connect","host":"...","port":443}，收到 {"type":"connected"} 后发送二进制原始 TCP 字节。',
    },
    paths: {
      '/healthz': {
        get: {
          summary: '健康检查',
          responses: { '200': { description: '{"ok":true}' } },
        },
      },
      '/tunnel': {
        get: {
          summary: 'WebSocket 隧道入口（HTTP 普通请求返回 426）',
          description:
            '必须带 Upgrade: websocket 与 X-Relay-Colams。设置了 RELAY_TOKEN 时还需 Authorization: Bearer <token>。',
          responses: {
            '101': { description: 'Switching Protocols' },
            '401': { description: 'Bearer token 缺失或错误' },
            '403': { description: '缺少或错误的 X-Relay-Colams' },
            '426': { description: '缺少 WebSocket Upgrade' },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        'relay-token': { type: 'http', scheme: 'bearer' },
      },
    },
    'x-relay-docs-enabled': config.docsEnabled,
  };
}

const HTML_PAGE = [
  '<!doctype html>',
  '<html lang="zh">',
  '<head><meta charset="utf-8"><title>colams relay · Workers</title></head>',
  '<body>',
  '<h1>colams relay · Cloudflare Workers</h1>',
  '<p>OpenAPI 文档：<a href="/api-json">/api-json</a></p>',
  '<p>WebSocket 入口：<code>/tunnel</code>。完整协议见仓库 README。</p>',
  '</body>',
  '</html>',
  '',
].join('\n');

export function docsResponse(pathname: string, config: RelayConfig): Response | null {
  if (!config.docsEnabled) return null;
  if (pathname === '/api-json') {
    return new Response(JSON.stringify(openApiDocument(config)), {
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  if (pathname === '/api' || pathname === '/doc.html') {
    return new Response(HTML_PAGE, {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  return null;
}
