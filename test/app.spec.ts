import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';

import { AppModule } from '../src/app.module.js';
import { installColamsGate } from '../src/colams-gate.js';
import type { RelayConfig } from '../src/config.js';
import { setupDocumentation } from '../src/docs.js';

const config: RelayConfig = {
  port: 0,
  token: 'e2e-test-token-0123456789abcdef',
  colams: 'e2e-test-colams',
  allowedHosts: ['qq.com'],
  allowedPorts: new Set([443, 80]),
  maxConns: 20,
  logLevel: 'silent',
  docsEnabled: true,
};

describe('NestJS relay HTTP + Swagger/Knife4j', () => {
  let app: INestApplication;
  let wsUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config)],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    installColamsGate(app, config.colams);
    await setupDocumentation(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as AddressInfo;
    wsUrl = `ws://127.0.0.1:${address.port}/tunnel`;
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /healthz → 200 {"ok":true}', async () => {
    const res = await request(app.getHttpServer()).get('/healthz').expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('非豁免路径缺/错 X-Relay-Colams → 403', async () => {
    for (const path of ['/tunnel', '/unknown-path', '/api-other']) {
      const missing = await request(app.getHttpServer()).get(path).expect(403);
      expect(missing.body).toEqual({ error: 'colams_required' });
      await request(app.getHttpServer()).get(path).set('X-Relay-Colams', 'wrong-colams').expect(403);
    }
    await request(app.getHttpServer()).get('/healthz?probe=1').expect(200);
  });

  it('Swagger UI / Knife4j 文档入口与静态资源无需 X-Relay-Colams', async () => {
    for (const path of ['/api', '/api-json', '/api-yaml', '/doc.html', '/services.json', '/favicon.ico', '/robots.txt']) {
      await request(app.getHttpServer()).get(path).expect(200);
    }
    for (const pagePath of ['/api', '/doc.html']) {
      const page = await request(app.getHttpServer()).get(pagePath).expect(200);
      const refs = [...new Set([...page.text.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]))]
        .filter((ref) => !/^(?:https?:|data:|#)/.test(ref));
      expect(refs.length).toBeGreaterThan(0);
      for (const ref of refs) {
        const pathname = new URL(ref, `http://relay.local${pagePath}`).pathname;
        await request(app.getHttpServer()).get(pathname).expect(200);
      }
    }
  });

  it('GET /tunnel 普通 HTTP → 426 upgrade_required，带 Upgrade: websocket 头', async () => {
    const res = await request(app.getHttpServer()).get('/tunnel').set('X-Relay-Colams', config.colams).expect(426);
    expect(res.body).toEqual({ error: 'upgrade_required' });
    expect(res.headers.upgrade).toBe('websocket');
  });

  it('未知路径 → 404', async () => {
    await request(app.getHttpServer()).get('/unknown-path').set('X-Relay-Colams', config.colams).expect(404);
  });

  it('OpenAPI JSON /api-json 包含两个接口与文档描述', async () => {
    const res = await request(app.getHttpServer()).get('/api-json').set('X-Relay-Colams', config.colams).expect(200);
    const doc = res.body as {
      openapi: string;
      info: { title: string; description: string };
      paths: Record<string, unknown>;
    };
    expect(doc.openapi).toMatch(/^3\./);
    expect(doc.info.title).toBe('Koyeb Proxy Relay API');
    expect(doc.info.description).toContain('WebSocket');
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(['/healthz', '/tunnel']));
    expect(doc.paths['/healthz']).toHaveProperty('get');
    expect(doc.paths['/tunnel']).toHaveProperty('get');
    const components = (res.body as { components?: { securitySchemes?: Record<string, unknown> } }).components;
    expect(components?.securitySchemes?.['relay-token']).toBeDefined();
  });

  it('Swagger UI 在 /api 可访问', async () => {
    const res = await request(app.getHttpServer()).get('/api').set('X-Relay-Colams', config.colams).expect(200);
    expect(res.text).toContain('swagger');
  });

  it('Knife4j UI 在 /doc.html 可访问，且 services.json 指向 /api-json', async () => {
    const page = await request(app.getHttpServer()).get('/doc.html').set('X-Relay-Colams', config.colams).expect(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.text).toContain('Knife4j');

    const services = await request(app.getHttpServer()).get('/services.json').set('X-Relay-Colams', config.colams).expect(200);
    expect(services.body).toEqual([{ name: 'Koyeb Proxy Relay', url: '/api-json' }]);
  });

  it('Nest 的 http.Server 确实把 WebSocket upgrade 交给了 TunnelHub', async () => {
    const rejected = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { 'X-Relay-Colams': config.colams, Authorization: 'Bearer wrong' } });
      ws.on('unexpected-response', (_req, res) => {
        res.resume();
        ws.terminate();
        resolve(res.statusCode);
      });
      ws.on('error', () => {});
    });
    expect(rejected).toBe(401);

    const ws = new WebSocket(wsUrl, { headers: { 'X-Relay-Colams': config.colams, Authorization: `Bearer ${config.token}` } });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const message = new Promise<string>((resolve) => {
      ws.once('message', (data) => resolve(data.toString()));
    });
    ws.send(JSON.stringify({ type: 'connect', host: 'evil.com', port: 443 }));
    expect(JSON.parse(await message)).toMatchObject({ type: 'error', code: 'HOST_NOT_ALLOWED' });
    ws.terminate();
  });

  it('WebSocket upgrade 缺少 X-Relay-Colams → 403（即使 Bearer 正确）', async () => {
    const status = await new Promise<number | undefined>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${config.token}` } });
      ws.on('unexpected-response', (_req, res) => {
        res.resume();
        ws.terminate();
        resolve(res.statusCode);
      });
      ws.on('error', () => {});
    });
    expect(status).toBe(403);
  });
});
