import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { RELAY_CONFIG } from './config.js';
import type { RelayConfig } from './config.js';
import { createLogger } from './logger.js';
import type { AppLogger } from './logger.js';
import { createTunnelHub } from './tunnel-hub.js';
import type { TunnelHub } from './tunnel-hub.js';

/**
 * 把 TunnelHub 挂到 Nest 使用的 http.Server 的 'upgrade' 事件上。
 * HTTP 的 /healthz、/tunnel 普通请求等由 controller 处理，文档由 main.ts 安装。
 */
@Injectable()
export class RelayService implements OnApplicationBootstrap, OnApplicationShutdown {
  private hub: TunnelHub | null = null;
  private server: Server | null = null;
  private readonly logger: AppLogger;

  private readonly onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    this.hub?.handleUpgrade(req, socket, head);
  };

  constructor(
    @Inject(RELAY_CONFIG) private readonly config: RelayConfig,
    private readonly adapterHost: HttpAdapterHost,
  ) {
    this.logger = createLogger(config.logLevel);
  }

  onApplicationBootstrap(): void {
    const server = this.adapterHost.httpAdapter.getHttpServer() as Server;
    this.server = server;
    this.hub = createTunnelHub({ config: this.config, logger: this.logger });
    server.on('upgrade', this.onUpgrade);
  }

  onApplicationShutdown(signal?: string): void {
    if (!this.hub) return;
    this.logger.info('shutdown', { signal: signal ?? 'app.close' });
    this.server?.off('upgrade', this.onUpgrade);
    this.hub.closeConnections();
    const server = this.server;
    // app.close() 会等待 server.close 完成；客户端不配合 close 握手时最多 3 秒后强制断连接。
    const force = setTimeout(() => server?.closeAllConnections?.(), 3000);
    force.unref?.();
    this.hub = null;
    this.server = null;
  }

  /** 供测试或诊断使用的活动隧道数。 */
  get activeTunnels(): number {
    return this.hub?.tunnels.size ?? 0;
  }
}
