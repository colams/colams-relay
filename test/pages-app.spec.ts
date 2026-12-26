import { afterEach, describe, expect, test } from 'vitest';

import { createPagesApp } from '../src/pages/app.js';
import type { PagesEnv, PagesWebSocketPair, PagesDeps } from '../src/pages/app.js';
import { FakeRelaySocket, FakeWebSocket, settle, silentLogger } from './pages-fakes.js';

const COLAMS = 'app-test-colams';
const TOKEN = 'app-test-token';
const active: FakeWebSocket[] = [];

afterEach(async () => {
  for (const ws of active.splice(0)) ws.emitClose();
  await settle();
});

function makeEnv(overrides: Partial<PagesEnv> = {}): PagesEnv {
  return {
    RELAY_COLAMS: COLAMS,
    RELAY_TOKEN: TOKEN,
    RELAY_ALLOWED_HOSTS: 'qq.com',
    RELAY_ALLOWED_PORTS: '443',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}

function makeApp(overrides: Partial<PagesDeps> = {}) {
  let pair: { 0: FakeWebSocket; 1: FakeWebSocket } | null = null;
  const app = createPagesApp({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connectTcp: async () => new FakeRelaySocket(),
    createWebSocketPair: () => {
      pair = { 0: new FakeWebSocket(0), 1: new FakeWebSocket(0) };
      active.push(pair[1]);
      return pair as unknown as PagesWebSocketPair;
    },
    makeUpgradeResponse: (client) => ({ status: 101, webSocket: client }) as unknown as Response,
    loggerFactory: () => silentLogger(),
    ...overrides,
  });
  return { app, getPair: () => pair };
}

function request(path: string, headers: Record<string, string> = {}): Request {
  return new Request('https://relay.example' + path, { headers });
}

const upgradeHeaders = () => ({
  Upgrade: 'websocket',
  'X-Relay-Colams': COLAMS,
  Authorization: 'Bearer ' + TOKEN,
});

describe('Pages app 路由与门禁', () => {
  test('/healthz 不需要鉴权，返回 {"ok":true}', async () => {
    const { app } = makeApp();
    const res = await app.fetch(request('/healthz'), makeEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test('缺/错 X-Relay-Colams 返回 403；带对后 /tunnel 普通 HTTP 返回 426', async () => {
    const { app } = makeApp();
    const env = makeEnv();

    let res = await app.fetch(request('/tunnel'), env);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'colams_required' });

    res = await app.fetch(request('/tunnel', { 'X-Relay-Colams': 'wrong' }), env);
    expect(res.status).toBe(403);

    res = await app.fetch(request('/tunnel', { 'X-Relay-Colams': COLAMS }), env);
    expect(res.status).toBe(426);
    expect(res.headers.get('upgrade')).toBe('websocket');
    expect(await res.json()).toEqual({ error: 'upgrade_required' });
  });

  test('未知路径先过 colams；带对后 404', async () => {
    const { app } = makeApp();
    let res = await app.fetch(request('/nope'), makeEnv());
    expect(res.status).toBe(403);
    res = await app.fetch(request('/nope', { 'X-Relay-Colams': COLAMS }), makeEnv());
    expect(res.status).toBe(404);
  });

  test('文档入口不需要 colams；RELAY_DOCS_ENABLED=false 时 404', async () => {
    const { app } = makeApp();
    let res = await app.fetch(request('/api-json'), makeEnv());
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.openapi).toBe('3.0.0');
    expect((doc.paths as Record<string, unknown>)['/tunnel']).toBeTruthy();

    res = await app.fetch(request('/api'), makeEnv());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('/api-json');

    res = await app.fetch(request('/api-json'), makeEnv({ RELAY_DOCS_ENABLED: 'false' }));
    expect(res.status).toBe(404);
  });

  test('升级鉴权：colams 先于 Bearer；查询串 token 不接受；401 带 WWW-Authenticate', async () => {
    const { app, getPair } = makeApp();
    const env = makeEnv();

    let res = await app.fetch(request('/tunnel', { Upgrade: 'websocket', Authorization: 'Bearer ' + TOKEN }), env);
    // 没有 colams 时即使 Bearer 正确也先 403。
    expect(res.status).toBe(403);

    res = await app.fetch(request('/tunnel', { Upgrade: 'websocket', 'X-Relay-Colams': COLAMS }), env);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');

    res = await app.fetch(
      request('/tunnel?token=' + TOKEN, { Upgrade: 'websocket', 'X-Relay-Colams': COLAMS }),
      env,
    );
    // 查询串 token 不通过。
    expect(res.status).toBe(401);

    res = await app.fetch(
      request('/tunnel', { Upgrade: 'websocket', 'X-Relay-Colams': COLAMS, Authorization: 'Bearer wrong' }),
      env,
    );
    expect(res.status).toBe(401);

    res = await app.fetch(request('/tunnel', upgradeHeaders()), env);
    expect(res.status).toBe(101);
    expect(getPair()).not.toBeNull();
    expect(getPair()![1].accepted).toBe(true);
    expect(getPair()![1].binaryType).toBe('arraybuffer');
    getPair()![1].emitClose();
  });

  test('RELAY_TOKEN 留空时只靠 colams 即可升级；未提供 createWebSocketPair 正确调用', async () => {
    const { app, getPair } = makeApp();
    const env = makeEnv({ RELAY_TOKEN: '' });
    const res = await app.fetch(
      request('/tunnel', { Upgrade: 'websocket', 'X-Relay-Colams': COLAMS }),
      env,
    );
    expect(res.status).toBe(101);
    expect(getPair()?.[1].accepted).toBe(true);
    getPair()?.[1].emitClose();
  });

  test('错误配置返回 500 config_error，且不回显 token 以外的环境变量内容', async () => {
    const { app } = makeApp();
    const res = await app.fetch(request('/healthz'), makeEnv({ LOG_LEVEL: 'not-a-level' }));
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('config_error');
    expect(JSON.stringify(body)).not.toContain(COLAMS);
  });

  test('Pages 的 ASSETS 绑定只转发豁免静态路径，且 ASSETS 对象不影响配置解析', async () => {
    const { app } = makeApp();
    const fetched: string[] = [];
    const env = makeEnv({
      ASSETS: {
        fetch: async (req) => {
          fetched.push(new URL(req.url).pathname);
          return new Response('asset-ok', { status: 200 });
        },
      },
    });
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {
        throw new Error('passThroughOnException 不应被调用');
      },
    } as unknown as ExecutionContext;

    const res = await app.fetch(request('/assets/logo.png'), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('asset-ok');
    expect(fetched).toEqual(['/assets/logo.png']);

    const res2 = await app.fetch(request('/nope'), env, ctx);
    expect(res2.status).toBe(403);
    expect(fetched).toEqual(['/assets/logo.png']);
  });
});
