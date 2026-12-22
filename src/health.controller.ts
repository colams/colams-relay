import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';

export class HealthResponseDto {
  @ApiProperty({ example: true, description: 'relay 可接受请求时恒为 true' })
  ok: boolean;
}

@ApiTags('health')
@Controller('healthz')
export class HealthController {
  @Get()
  @ApiOperation({
    summary: '健康检查',
    description: 'Koyeb Health Check 使用；无需鉴权，不返回敏感信息。',
  })
  @ApiOkResponse({ description: '服务正常', type: HealthResponseDto })
  health(): HealthResponseDto {
    return { ok: true };
  }
}
