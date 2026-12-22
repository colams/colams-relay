import { test } from 'vitest';
import assert from 'node:assert/strict';

import { isPublicAddress } from '../src/ip.js';

test('公网 IPv4 地址可以通过', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.0.1', '172.32.0.1', '192.169.0.1']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test('私网 / 环回 / link-local / 保留 IPv4 地址都被拒绝', () => {
  for (const ip of [
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '192.0.2.1', '198.51.100.1', '203.0.113.1', '198.18.0.1', '192.0.0.1', '192.88.99.1',
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test('IPv6：只允许全球单播，拒绝 ULA / link-local / 环回 / 组播 / 文档段', () => {
  for (const ip of ['2001:4860:4860::8888', '2606:4700:4700::1111', '2a00:1450:4001:81b::200e']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
  for (const ip of [
    '::', '::1', 'fc00::1', 'fd12:3456:789a::1', 'fe80::1', 'ff02::1',
    '2001:db8::1', '2002:7f00:1::', '2001::1', '64:ff9b::7f00:1', '3fff::1',
  ]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test('IPv4-mapped IPv6 按内嵌 IPv4 判断', () => {
  assert.equal(isPublicAddress('::ffff:8.8.8.8'), true);
  assert.equal(isPublicAddress('::ffff:127.0.0.1'), false);
  assert.equal(isPublicAddress('::ffff:10.0.0.1'), false);
  assert.equal(isPublicAddress('::ffff:192.168.1.1'), false);
});

test('非法或被 zone id 修饰的地址一律拒绝', () => {
  for (const bad of ['', 'not-an-ip', 'localhost', '8.8.8.256', 'fe80::1%lo0', '2001:db8:::1']) {
    assert.equal(isPublicAddress(bad), false, bad);
  }
});
