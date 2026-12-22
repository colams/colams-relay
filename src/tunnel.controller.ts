import { All, Controller, Header, HttpException } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';

const TUNNEL_DESCRIPTION = [
  'WebSocket 隧道入口：`/tunnel`。必须带 `Upgrade: websocket` 与 `Authorization: Bearer <RELAY_TOKEN>`。',
  '',
  '握手成功后先发送文本帧 `{"type":"connect","host":"www.qq.com","port":443}`；',
  '收到 `{"type":"connected"}` 后再用二进制帧双向传送原始 TCP 字节。',
  '错误帧形如 `{"type":"error","code":"HOST_NOT_ALLOWED","message":"..."}`。',
  '',
  'Swagger UI 的 Try it out 不能完成 WebSocket Upgrade；这个 HTTP 操作只用于展示与探测，',
  '正常请求会返回 426。实际调用请用 Node `ws`、wscat 或 local-proxy。',
].join('\n');

@ApiTags('tunnel')
@ApiBearerAuth('relay-token')
@Controller('tunnel')
export class TunnelController {
  @All()
  @Header('Upgrade', 'websocket')
  @ApiOperation({ summary: 'WebSocket 隧道入口（需 HTTP Upgrade）', description: TUNNEL_DESCRIPTION })
  @ApiResponse({
    status: 426,
    description: '缺少 WebSocket Upgrade（普通 HTTP 请求）',
    schema: { example: { error: 'upgrade_required' } },
  })
  @ApiResponse({ status: 401, description: 'Bearer token 缺失或错误（在 WebSocket Upgrade 阶段返回）' })
  @ApiResponse({ status: 503, description: '活动隧道达到 RELAY_MAX_CONNS' })
  upgradeRequired(): never {
    throw new HttpException({ error: 'upgrade_required' }, 426);
  }
}
