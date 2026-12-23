import * as net from 'node:net';
import { domainToASCII } from 'node:url';

// DNS 标签规则：长度 1–63，首尾必须是字母或数字。
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * 把客户端/配置里的主机名规范化为小写 ASCII（punycode）形式。
 * 返回 null 表示非法的主机名。IP 字面量一律拒绝：白名单按域名后缀匹配。
 */
export function canonicalizeHost(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let host = input.trim().toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host || host.length > 253) return null;
  if (net.isIP(host)) return null;
  // domainToASCII 会把 qq.com/path 当成 URL 并只返回 qq.com；在转换前先拒绝 URL 分隔符和控制字符。
  if (/[\s/\\:?#@\[\]%\u0000-\u001f\u007f]/.test(host)) return null;

  let ascii: string;
  try {
    ascii = domainToASCII(host);
  } catch {
    return null;
  }
  if (!ascii || ascii.length > 253) return null;

  const labels = ascii.split('.');
  if (labels.some((label) => !LABEL_RE.test(label))) return null;
  return ascii;
}

/**
 * 解析 RELAY_ALLOWED_HOSTS：逗号分隔的域名后缀。
 * 允许写 qq.com、.qq.com 或 *.qq.com 三种等价形式；两种都匹配自身及任意子域。
 */
export function parseHostSuffixes(raw: string): string[] {
  if (typeof raw !== 'string') {
    throw new Error('RELAY_ALLOWED_HOSTS 必须是逗号分隔的域名后缀列表');
  }
  const entries = raw.split(',').map((item) => item.trim()).filter(Boolean);
  if (entries.length === 0) {
    throw new Error('RELAY_ALLOWED_HOSTS 不能为空');
  }

  const suffixes = new Set<string>();
  for (const entry of entries) {
    let value = entry.toLowerCase();
    if (value.startsWith('*.')) value = value.slice(2);
    else if (value.startsWith('.')) value = value.slice(1);

    const canonical = canonicalizeHost(value);
    if (!canonical) {
      throw new Error(`RELAY_ALLOWED_HOSTS 中有非法域名后缀: ${entry}`);
    }
    suffixes.add(canonical);
  }
  return [...suffixes];
}

/** host 是否命中后缀白名单（自身或任意子域）。host 应已通过 canonicalizeHost。
 *  allowedSuffixes 为 null 时表示“允许所有合法域名”（RELAY_ALLOWED_HOSTS 未设置或为 *）。 */
export function isHostAllowed(host: string, allowedSuffixes: readonly string[] | null): boolean {
  if (typeof host !== 'string' || !host) return false;
  if (allowedSuffixes === null) return true;
  for (const suffix of allowedSuffixes) {
    if (host === suffix || host.endsWith('.' + suffix)) return true;
  }
  return false;
}
