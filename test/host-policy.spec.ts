import { test } from 'vitest';
import assert from 'node:assert/strict';

import { canonicalizeHost, isHostAllowed, parseHostSuffixes } from '../src/host-policy.js';

test('canonicalizeHost: 规范化合法主机名，拒绝 IP、通配符和非法标签', () => {
  assert.equal(canonicalizeHost('WWW.QQ.COM.'), 'www.qq.com');
  assert.equal(canonicalizeHost('  Example.COM  '), 'example.com');
  assert.equal(canonicalizeHost('localhost'), 'localhost');

  for (const bad of ['', '127.0.0.1', '::1', 'qq .com', '*.qq.com', 'a..qq.com', '-bad.com', 'bad-.com', 'a_b.com', 'host:443', 'qq.com/path']) {
    assert.equal(canonicalizeHost(bad), null, `应拒绝: ${JSON.stringify(bad)}`);
  }
});

test('parseHostSuffixes: 兼容 qq.com / .qq.com / *.qq.com 三种写法并去重', () => {
  assert.deepEqual(
    parseHostSuffixes(' QQ.COM, .tencent.com ,*.workbuddy.cn,qq.com '),
    ['qq.com', 'tencent.com', 'workbuddy.cn'],
  );
  for (const bad of ['', ',', 'qq.com,127.0.0.1', '*.qq.com,http://x', '*', 'qq.com/path', '*.']) {
    assert.throws(() => parseHostSuffixes(bad), /RELAY_ALLOWED_HOSTS/);
  }
});

test('isHostAllowed: 白名单为 null（RELAY_ALLOWED_HOSTS 未设置或 *）时任何合法 host 都通过', () => {
  for (const host of ['example.com', 'www.qq.com', 'a.b.tgalileo.com', 'localhost']) {
    assert.equal(isHostAllowed(host, null), true, host);
  }
  assert.equal(isHostAllowed('', null), false, '空 host 仍非法');
});

test('isHostAllowed: 后缀必须按 DNS 标签边界匹配', () => {
  const allowed = ['qq.com'];
  assert.equal(isHostAllowed('qq.com', allowed), true);
  assert.equal(isHostAllowed('www.qq.com', allowed), true);
  assert.equal(isHostAllowed('a.b.qq.com', allowed), true);
  assert.equal(isHostAllowed('evilqq.com', allowed), false);
  assert.equal(isHostAllowed('qq.com.evil.com', allowed), false);
  assert.equal(isHostAllowed('xqq.com', allowed), false);
  assert.equal(isHostAllowed('qq.co', allowed), false);
  assert.equal(isHostAllowed('qq.com', ['weixin.qq.com']), false);
  assert.equal(isHostAllowed('a.weixin.qq.com', ['weixin.qq.com']), true);
});
