import * as net from 'node:net';

// 不可作为 SSRF 目标/由黑名单覆盖的 IPv4 网段（IANA 特殊用途地址）。
const IPV4_BLOCKS: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

// IPv6 中额外禁止的非公网网段。允许范围只限 2000::/3 全球单播。
const IPV6_BLOCKS: Array<[string, number]> = [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
];

function ipv4ToInt(ip: string): number {
  const [a, b, c, d] = ip.split('.').map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function inIPv4Block(ipInt: number, base: string, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (ipv4ToInt(base) & mask);
}

export function isPublicIPv4(ip: string): boolean {
  if (net.isIP(ip) !== 4) return false;
  const value = ipv4ToInt(ip);
  return !IPV4_BLOCKS.some(([base, prefix]) => inIPv4Block(value, base, prefix));
}

/**
 * 解析 IPv6 为 8 个 16 位分组；支持 :: 压缩与内嵌 IPv4。
 * 非法格式或带 zone id（fe80::1%lo0）统一返回 null。
 */
function parseIPv6(ip: string): number[] | null {
  if (typeof ip !== 'string') return null;
  let addr = ip.toLowerCase();
  if (!addr.includes(':') || addr.includes('%')) return null;

  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) return null;
    const [a, b, c, d] = tail.split('.').map(Number);
    addr = addr.slice(0, lastColon + 1) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = addr.split(':');
    if (groups.length !== 8) return null;
  }

  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

function groupsToBigInt(groups: readonly number[]): bigint {
  let value = 0n;
  for (const group of groups) value = (value << 16n) + BigInt(group);
  return value;
}

function inIPv6Block(value: bigint, base: string, prefix: number): boolean {
  const baseValue = groupsToBigInt(parseIPv6(base) ?? []);
  const shift = 128n - BigInt(prefix);
  return value >> shift === baseValue >> shift;
}

function v4FromGroups(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

export function isPublicIPv6(ip: string): boolean {
  if (net.isIP(ip) !== 6) return false;
  const groups = parseIPv6(ip);
  if (!groups) return false;

  // IPv4-mapped（::ffff:a.b.c.d）：按内嵌 IPv4 的规则判定。
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return isPublicIPv4(v4FromGroups(groups[6], groups[7]));
  }

  const value = groupsToBigInt(groups);
  // 只允许 2000::/3 的全球单播；天然排除 ::1、ULA、fe80::、组播等。
  if (value >> 125n !== 0b001n) return false;
  for (const [base, prefix] of IPV6_BLOCKS) {
    if (inIPv6Block(value, base, prefix)) return false;
  }
  return true;
}

/** 只有公网可路由单播地址返回 true；其它（私网、环回、link-local、组播、文档段等）一律 false。 */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return isPublicIPv4(address);
  if (family === 6) return isPublicIPv6(address);
  return false;
}
