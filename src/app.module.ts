import { DynamicModule, Module } from '@nestjs/common';

import { RELAY_CONFIG } from './config.js';
import type { RelayConfig } from './config.js';
import { HealthController } from './health.controller.js';
import { RelayService } from './relay.service.js';
import { TunnelController } from './tunnel.controller.js';

@Module({})
export class AppModule {
  /** 配置从 main.ts 的 loadConfig 传入，测试也能用同一入口覆盖配置。 */
  static forRoot(config: RelayConfig): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, TunnelController],
      providers: [{ provide: RELAY_CONFIG, useValue: config }, RelayService],
      exports: [RelayService],
    };
  }
}
