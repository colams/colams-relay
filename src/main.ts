import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module.js';
import { installColamsGate } from './colams-gate.js';
import { loadConfig } from './config.js';
import type { RelayConfig } from './config.js';
import { setupDocumentation } from './docs.js';
import { createLogger } from './logger.js';

let config: RelayConfig;
try {
  config = loadConfig(process.env);
} catch (err) {
  // 配置错误只打印错误本身，不打印环境变量内容（可能含 token）。
  process.stderr.write(`relay 配置错误: ${(err as Error).message}\n`);
  process.exit(1);
}

const logger = createLogger(config.logLevel);

if (config.token === '') {
  logger.warn('auth_disabled', { reason: 'RELAY_TOKEN_not_set', gate: 'X-Relay-Colams' });
}

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule.forRoot(config), { logger: false });
  // useProcessExit: 完成 onApplicationShutdown（发 close 帧、清理连接）后以 0 退出，
  // 不再把 SIGTERM 重新抛回进程（默认行为会让退出码变成 143）。
  app.enableShutdownHooks([], { useProcessExit: true });

  // 必须挂在 setupDocumentation 之前；否则 Swagger/Knife4j 路由会绕过全局门禁。
  installColamsGate(app, config.colams);

  if (config.docsEnabled) {
    await setupDocumentation(app);
  }

  await app.listen(config.port, '0.0.0.0');
  logger.info('listening', { port: config.port, docsEnabled: config.docsEnabled });
}

try {
  await bootstrap();
} catch (err) {
  logger.error('startup_failed', {
    code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN',
    message: (err as Error).message,
  });
  process.exitCode = 1;
}
