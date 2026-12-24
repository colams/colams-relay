/**
 * 对 X-Relay-Colams 豁免的路径：健康检查与文档/静态资源入口。
 * HTTP 与 WebSocket Upgrade 共用同一套判断，避免两边门禁不一致。
 */
const DOCUMENTATION_EXACT_PATHS = new Set([
  '/api',
  '/api-json',
  '/api-yaml',
  '/doc.html',
  '/services.json',
  '/favicon.ico',
  '/robots.txt',
]);

const DOCUMENTATION_PATH_PREFIXES = ['/api/', '/assets/'];

export function isColamsExemptPath(pathname: string): boolean {
  if (pathname === '/healthz' || DOCUMENTATION_EXACT_PATHS.has(pathname)) return true;
  return DOCUMENTATION_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}
