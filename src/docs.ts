import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { knife4jSetup } from 'nestjs-knife4j-plus';

export const SWAGGER_UI_PATH = 'api';
export const OPENAPI_JSON_PATH = '/api-json';
export const KNIFE4J_UI_PATH = '/doc.html';

const DESCRIPTION = [
  'Koyeb 端 WebSocket 原始 TCP 中继的 API 文档。',
  '',
  '### HTTP 接口',
  '- `GET /healthz`：健康检查，无需鉴权。',
  '- `GET /tunnel`：WebSocket 隧道入口；必须带 `Upgrade: websocket` 与 `X-Relay-Colams: <RELAY_COLAMS>`。设置了 `RELAY_TOKEN` 时还需 `Authorization: Bearer <RELAY_TOKEN>`。普通 HTTP 请求会返回 426。',
  '',
  '### 使用 WebSocket 隧道',
  '1. 建立 `wss://colams.koyeb.app/tunnel`（Koyeb 控制台显示的 Service URL），Header 带 `X-Relay-Colams: <RELAY_COLAMS>`；设置了 `RELAY_TOKEN` 时再带 `Authorization: Bearer <RELAY_TOKEN>`。',
  '2. 发送文本帧 `{"type":"connect","host":"www.qq.com","port":443}`。',
  '3. 收到 `{"type":"connected"}` 后，用二进制帧双向发送原始 TCP 字节。',
  '4. 失败时会收到 `{"type":"error","code":"...","message":"..."}`，随后连接关闭。',
  '',
  '> Swagger UI 的 Try it out 不能完成 WebSocket Upgrade；请用 Node `ws`、wscat 或 local-proxy。',
  '> 完整说明见仓库的 `docs/中继使用文档.md` 与 `relay/README.md`。',
].join('\n');

/**
 * 安装 @nestjs/swagger 与 Knife4j 两套文档 UI：
 *   - Swagger UI: /api
 *   - OpenAPI JSON: /api-json
 *   - Knife4j: /doc.html
 * Knife4j 只是读取同一份 OpenAPI JSON 的增强 UI，不生成第二份文档。
 */
export async function setupDocumentation(app: INestApplication): Promise<void> {
  const config = new DocumentBuilder()
    .setTitle('Koyeb Proxy Relay API')
    .setDescription(DESCRIPTION)
    .setVersion('0.2.0')
    .addTag('health', '健康检查')
    .addTag('tunnel', 'WebSocket 隧道（原始 TCP）')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'RELAY_TOKEN',
        description: '可选：设置了 RELAY_TOKEN 时，必须通过 Authorization: Bearer 头发送，不能放在 URL。',
      },
      'relay-token',
    )
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup(SWAGGER_UI_PATH, app, document, {
    customSiteTitle: 'Koyeb Proxy Relay API Docs',
    swaggerOptions: { persistAuthorization: true },
  });

  await knife4jSetup(app, [
    { name: 'Koyeb Proxy Relay', url: OPENAPI_JSON_PATH },
  ]);
}
