const encoder = new TextEncoder();

/** 解析标准 Bearer 头；不接受 URL、查询串或其它认证方案。 */
export function parseBearerHeader(header: string | null): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header.trim());
  return match ? match[1] : null;
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

/** 先各做一次 SHA-256，再逐字节 XOR 比较，避免比较长度/前缀时序泄漏。 */
export async function tokenMatches(
  expectedToken: string,
  providedToken: string | null | undefined,
): Promise<boolean> {
  if (typeof providedToken !== 'string' || providedToken.length === 0) return false;
  const [expected, provided] = await Promise.all([digest(expectedToken), digest(providedToken)]);
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected[i] ^ provided[i];
  return diff === 0;
}

export async function isAuthorizedHeader(
  header: string | null,
  expectedToken: string,
): Promise<boolean> {
  const provided = parseBearerHeader(header);
  return provided !== null && (await tokenMatches(expectedToken, provided));
}

export async function colamsMatches(
  provided: string | null,
  expected: string,
): Promise<boolean> {
  return tokenMatches(expected, provided);
}
