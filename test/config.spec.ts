import { test } from 'vitest';
import assert from 'node:assert/strict';

import { loadConfig, parsePortList, LIMITS } from '../src/config.js';

const TOKEN = '0123456789abcdef0123456789abcdef';

test('loadConfig: 读取必需变量，端口列表与并发数有默认值', () => {
  const config = loadConfig({
    RELAY_TOKEN: TOKEN,
    RELAY_ALLOWED_HOSTS: 'qq.com,*.workbuddy.cn',
  });
  assert.equal(config.port, 8000);
  assert.equal(config.token, TOKEN);
  assert.equal(config.colams, 'colams');
  assert.deepEqual(config.allowedHosts, ['qq.com', 'workbuddy.cn']);
  assert.deepEqual([...config.allowedPorts], [443, 80]);
  assert.equal(config.maxConns, 256);
  assert.equal(config.logLevel, 'info');
  assert.equal(config.docsEnabled, true);
});

test('loadConfig: 环境变量覆盖与边界输入', () => {
  const config = loadConfig({
    PORT: '9999',
    RELAY_TOKEN: `  ${TOKEN}  `,
    RELAY_COLAMS: '  custom-colams  ',
    RELAY_ALLOWED_HOSTS: 'QQ.COM',
    RELAY_ALLOWED_PORTS: '443, 8443',
    RELAY_MAX_CONNS: '7',
    LOG_LEVEL: 'DEBUG',
    RELAY_DOCS_ENABLED: 'false',
  });
  assert.equal(config.port, 9999);
  assert.equal(config.token, TOKEN);
  assert.equal(config.colams, 'custom-colams');
  assert.deepEqual([...config.allowedPorts], [443, 8443]);
  assert.equal(config.maxConns, 7);
  assert.equal(config.logLevel, 'debug');
  assert.equal(config.docsEnabled, false);
});

test('loadConfig: 只设置 RELAY_COLAMS 即可启动；未设 RELAY_ALLOWED_HOSTS 时允许所有合法域名', () => {
  const config = loadConfig({ RELAY_COLAMS: 'my-colams' });
  assert.equal(config.colams, 'my-colams');
  assert.equal(config.token, '');
  assert.equal(config.allowedHosts, null);
  assert.deepEqual([...config.allowedPorts], [443, 80]);
});

test('loadConfig: RELAY_ALLOWED_HOSTS=* 或空串等价于允许所有；具体清单仍按后缀解析', () => {
  assert.equal(loadConfig({ RELAY_COLAMS: 'c', RELAY_ALLOWED_HOSTS: '*' }).allowedHosts, null);
  assert.equal(loadConfig({ RELAY_COLAMS: 'c', RELAY_ALLOWED_HOSTS: '   ' }).allowedHosts, null);
  assert.deepEqual(loadConfig({ RELAY_COLAMS: 'c', RELAY_ALLOWED_HOSTS: 'qq.com,*.workbuddy.cn' }).allowedHosts, ['qq.com', 'workbuddy.cn']);
});

test('loadConfig: 缺省可选变量与非法配置时抛错', () => {
  // token 不设最小长度（用户可能用 6 字符的短 token），只要非空且无空白即可。
  assert.equal(loadConfig({ RELAY_TOKEN: '123456', RELAY_ALLOWED_HOSTS: 'qq.com' }).token, '123456');
  assert.throws(() => loadConfig({ RELAY_TOKEN: 'has space in token', RELAY_ALLOWED_HOSTS: 'qq.com' }), /空白/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_COLAMS: '   ' }), /RELAY_COLAMS/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_COLAMS: 'has space' }), /空白/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_ALLOWED_PORTS: '0' }), /端口/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_MAX_CONNS: '0' }), /RELAY_MAX_CONNS/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', LOG_LEVEL: 'verbose' }), /LOG_LEVEL/);
  assert.throws(() => loadConfig({ RELAY_TOKEN: TOKEN, RELAY_ALLOWED_HOSTS: 'qq.com', RELAY_DOCS_ENABLED: 'sometimes' }), /RELAY_DOCS_ENABLED/);
});

test('parsePortList: 只接受逗号分隔的 1–65535 整数', () => {
  assert.deepEqual([...parsePortList('443,80, 443')], [443, 80]);
  assert.throws(() => parsePortList(''), /不能为空/);
  assert.throws(() => parsePortList('443-445'), /端口/);
  assert.throws(() => parsePortList('70000'), /端口/);
  assert.throws(() => parsePortList('http'), /端口/);
});

test('限制常量符合 README 的 10s 连接超时与 16–32 KiB 帧设计', () => {
  assert.equal(LIMITS.connectTimeoutMs, 10_000);
  assert.equal(LIMITS.maxPayloadBytes, 32 * 1024);
  assert.ok(LIMITS.pingIntervalMs >= 20_000 && LIMITS.pingIntervalMs <= 30_000);
});
