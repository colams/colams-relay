import { connect } from 'cloudflare:sockets';
import { lookup } from 'node:dns/promises';

import type { ConnectTcpFn, LookupFn, LookupRecord, RelaySocket } from './tunnel.js';

/** Pages Functions 的 node:dns 通过 DoH（1.1.1.1）解析域名；会消耗 subrequest 配额。 */
export const lookupAll: LookupFn = async (host: string): Promise<LookupRecord[]> => {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((record) => ({ address: record.address, family: record.family }));
};

function timeoutError(): Error & { code: string } {
  return Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
}

/**
 * 用已经通过 DNS+公网校验的 IP 字面量发起原始 TCP；不在这里解析域名。
 * secureTransport 保持 off：内层 TLS 仍由桌面端与目标端端到端握手，Pages Function 只转发密文字节。
 */
export const connectTcp: ConnectTcpFn = async (address, port, timeoutMs) => {
  const socket = connect(
    { hostname: address, port },
    { secureTransport: 'off', allowHalfOpen: false },
  ) as unknown as RelaySocket;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      socket.opened,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), Math.max(1, timeoutMs));
      }),
    ]);
  } catch (err) {
    try { await socket.close(); } catch {}
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return socket;
};
