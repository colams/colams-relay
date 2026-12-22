# relay — Koyeb 端 WebSocket 中继（NestJS）

relay 是 [主设计稿](../README.md) 中部署到 Koyeb 的 Web Service 端实现：
在 443 端口上接受带 Bearer Token 的 WebSocket，经域名/端口白名单与私网检查后，
把 WebSocket 二进制帧还原成目标服务器的原始 TCP 字节。它不解密 TLS。

项目已从裸 Node.js HTTP server 改为 **NestJS 12** 实现，文档使用 **@nestjs/swagger + Knife4j**。
完整的文档入口、Swagger/Knife4j 使用步骤和 WebSocket 调用示例见 [中继使用文档](../docs/中继使用文档.md)。
本地 `local-proxy` 的实现规格见 [本机代理实现文档](../docs/本机代理实现文档.md)（待实现）。

## 技术栈与结构

- NestJS 12（`@nestjs/common` / `@nestjs/core` / `@nestjs/platform-express`），TypeScript 6，Node.js 22
- `ws@8.23.4`：升级后的 WebSocket 隧道（Nest 的 HTTP server 的 `upgrade` 事件由 `RelayService` 接管）
- `@nestjs/swagger@12.1.3`：生成 OpenAPI 3.0 JSON 和 Swagger UI
- `nestjs-knife4j-plus@1.0.10`：读取同一份 OpenAPI JSON，提供 Knife4j UI
- Vitest 4：单元测试与 Nest e2e；`npm run build` 由 Nest CLI 输出 `dist/main.js`

```text
relay/
  src/main.ts                 读配置 → NestFactory.create(AppModule.forRoot(config)) → 装文档 → listen
  src/app.module.ts           DynamicModule：controllers + RELAY_CONFIG + RelayService
  src/relay.service.ts        OnApplicationBootstrap 时把 TunnelHub.handleUpgrade 挂到 http.Server 'upgrade'
  src/tunnel-hub.ts           WebSocket 升级、鉴权、白名单、SSRF 防护、隧道状态机（与 HTTP 框架解耦）
  src/colams-gate.ts          全局 X-Relay-Colams 门禁（HTTP middleware 与 WS Upgrade 共用）
  src/health.controller.ts    GET /healthz（Swagger 装饰器）
  src/tunnel.controller.ts    /tunnel 的普通 HTTP 请求 → 426，并在 Swagger 中文档化 WebSocket 入口
  src/docs.ts                 DocumentBuilder + SwaggerModule.setup + knife4jSetup
  src/config.ts               环境变量解析；LIMITS 资源限制常量
  src/host-policy.ts          主机名规范化与后缀白名单匹配
  src/ip.ts                   公网 IP 判定（IPv4 + IPv6 + IPv4-mapped）
  src/logger.ts               一行一条 JSON 日志
  test/*.spec.ts              Vitest 测试（注入假 DNS 与本地 echo 目标）
  nest-cli.json tsconfig*.json vitest.config.ts Dockerfile package.json
```

## 文档入口

`RELAY_DOCS_ENABLED` 默认 `true`。部署后：

| 入口 | URL | 说明 |
| --- | --- | --- |
| Swagger UI | `https://<service>.koyeb.app/api` | `@nestjs/swagger` 标准 UI |
| OpenAPI JSON | `https://<service>.koyeb.app/api-json` | OpenAPI 3.0；用于导入/代码生成 |
| Knife4j | `https://<service>.koyeb.app/doc.html` | 增强 UI，读取 `/api-json` |
| Knife4j 配置 | `https://<service>.koyeb.app/services.json` | 指向 `/api-json` |

把 `RELAY_DOCS_ENABLED=false` 后，这几个文档端点与 `/api-json` 都不再挂载（404）。

**全局门禁**：除 `GET /healthz` 与 Swagger/Knife4j 文档入口及其静态资源（`/api`、`/api/*`、`/api-json`、`/api-yaml`、`/doc.html`、`/services.json`、`/assets/*` 等）外，所有请求（包括 `/tunnel` 的普通请求和 WebSocket Upgrade）都必须带 `X-Relay-Colams` 请求头，值为 `RELAY_COLAMS`（未设置时默认 `colams`）；缺失或错误会直接得到 `403 {"error":"colams_required"}`。文档入口本身不需要这个 Header。
文档只用 `@nestjs/swagger` 的 controller/DTO 装饰器生成一份规范；Knife4j 不单独维护第二份文档。
具体使用方式、Swagger 里怎么 Authorize、为什么 `/tunnel` 的 Try it out 返回 426，见 [中继使用文档](../docs/中继使用文档.md)。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `PORT` | 否 | `8000` | Koyeb 注入的端口。进程固定监听 `0.0.0.0:$PORT`。 |
| `RELAY_TOKEN` | 是 | — | 至少 16 个非空白字符；建议 `openssl rand -hex 32`（64 个十六进制字符）。放 Koyeb Secret。 |
| `RELAY_COLAMS` | 否 | `colams` | 全局门禁值。除 `GET /healthz` 和 Swagger/Knife4j 文档入口/静态资源外，所有 HTTP 请求和 WebSocket Upgrade 都必须带 `X-Relay-Colams: <值>`，否则 403。空白值会启动失败；建议在 Koyeb Secret 里设成随机值。 |
| `RELAY_ALLOWED_HOSTS` | 是 | — | 逗号分隔的域名**后缀**。`qq.com` 同时匹配 `qq.com` 与 `*.qq.com`；也接受 `.qq.com` / `*.qq.com` 写法。不接受 IP 字面量。 |
| `RELAY_ALLOWED_PORTS` | 否 | `443,80` | 逗号分隔的目标端口列表（1–65535 的整数）。 |
| `RELAY_MAX_CONNS` | 否 | `256` | 同时活动的 WebSocket 隧道上限；超限的新升级返回 HTTP 503。 |
| `LOG_LEVEL` | 否 | `info` | `debug` / `info` / `warn` / `error` / `silent`。 |
| `RELAY_DOCS_ENABLED` | 否 | `true` | 是否挂载 Swagger UI、`/api-json` 和 Knife4j；`false` 关闭。 |

完整的初始域名后缀见主 README 第 7 节。一个可以直接使用的例子：

```text
qq.com,gtimg.com,gtimg.cn,qlogo.cn,weixin.qq.com,weixin.com,wechat.com,qpic.cn,tencent.com,tencent-cloud.net,tencent-cloud.com,tencentcs.com,tencentcloudapi.com,myqcloud.com,qcloud.com,tencentmusic.com,tencentvideo.com,workbuddy.cn,workbuddy.ai,codebuddy.cn,codebuddy.ai
```

启动时任何非法配置都会打印具体错误并退出；错误信息不会打印环境变量的值。

## HTTP 路由

| 请求 | 行为 |
| --- | --- |
| `GET /healthz` | `200` + `{"ok":true}`（无敏感信息，由 `HealthController` 返回）；无需 `X-Relay-Colams`。 |
| 除 `GET /healthz` 与文档入口（含 `/api/*`、`/api-json`、`/doc.html`、`/services.json`、`/assets/*` 等）外的请求（含 Upgrade、未知路径） | 缺/错 `X-Relay-Colams` → `403 {"error":"colams_required"}`，先于路由和 Bearer 校验。 |
| `GET /tunnel` 且带 WebSocket Upgrade | 校验 `Authorization: Bearer <RELAY_TOKEN>` 后进入隧道（由 `TunnelHub` 的 http.Server `upgrade` 监听器处理）。 |
| `/tunnel` 的普通 HTTP 请求 | `426 Upgrade Required`，`{"error":"upgrade_required"}`，响应带 `Upgrade: websocket`。 |
| `GET /api` | Swagger UI（启用文档时）。 |
| `GET /api-json` | OpenAPI 3.0 JSON（启用文档时）。 |
| `GET /doc.html` | Knife4j UI（启用文档时）。 |
| `GET /services.json` | Knife4j 的服务配置（启用文档时）。 |
| 其它路径 | `404`。 |

> 注意：Swagger / Knife4j 的 Try it out 发的是普通 HTTP GET，无法完成 WebSocket Upgrade，所以 `/tunnel` 在 UI 里点执行必然得到 426。真正的调用要使用 WebSocket 客户端。

## 隧道协议 v1

一条 WebSocket 对应一条目标 TCP 连接（不做多路复用）。握手顺序：

```text
WebSocket 连接建立（带 X-Relay-Colams: <值> 和 Authorization: Bearer）
   → client 发送文本帧：{"type":"connect","host":"www.qq.com","port":443}
   → relay 校验 colams → token（HTTP 阶段已完成）→ host/port 白名单 → DNS → 私网检查 → 直连 IP
   → relay 发送文本帧：{"type":"connected"}
   → 之后双方发送**二进制帧**，承载原始 TCP 字节
```

失败时 relay 发送一条文本错误帧然后关闭 WebSocket：

```json
{"type":"error","code":"HOST_NOT_ALLOWED","message":"Host is not allowed by RELAY_ALLOWED_HOSTS"}
```

### 错误码

| `code` | 含义 | WS close code |
| --- | --- | --- |
| `INVALID_JSON` | 首帧不是合法 JSON | 1002 |
| `INVALID_MESSAGE` | 首帧不是 `{"type":"connect","host":...,"port":...}`，或首帧是二进制帧 | 1002 |
| `HOST_NOT_ALLOWED` | host 非法或不在 `RELAY_ALLOWED_HOSTS` 后缀白名单内 | 1008 |
| `PORT_NOT_ALLOWED` | 端口不在 `RELAY_ALLOWED_PORTS` 内 | 1008 |
| `DNS_FAILED` | DNS 失败、超时或无结果 | 1008 |
| `PRIVATE_ADDRESS` | DNS 的**任一**解析结果不是公网地址（私网、环回、link-local、文档段等） | 1008 |
| `CONNECT_TIMEOUT` | 目标 TCP 连接在 10s 总预算内未成功 | 1008 |
| `CONNECT_FAILED` | 目标 TCP 连接失败（非超时） | 1008 |
| `HANDSHAKE_TIMEOUT` | WebSocket 升级后 10s 内没有 `connect` 首帧 | 1008 |
| `NOT_CONNECTED` | 收到 `connected` 之前发送了任何数据帧 | 1002 |
| `UNEXPECTED_TEXT` | 收到 `connected` 之后发送了文本帧（只允许二进制帧） | 1002 |
| `TARGET_ERROR` | 建连后目标侧 socket 出错 | 1011 |
| `INTERNAL_ERROR` | 未预期的服务端错误 | 1011 |

正常关闭用 close code 1000（目标关闭）或 1001（服务端关停）。错误帧的 `message` 仅供人读，控制逻辑请用 `code`。

### 资源限制与行为

| 项目 | 值 |
| --- | --- |
| 每次升级到首帧 `connect` 的超时 | 10s |
| 从 `connect` 到 TCP 连接成功的总预算 | 10s（多 IP 时均分；优先尝试 IPv4） |
| 最大 WebSocket 消息（maxPayload） | 32 KiB；relay 向目标读到的块会按 32 KiB 切片下发 |
| 下发给 client 的背压 | `ws.bufferedAmount ≥ 1 MiB` 时 pause 目标 socket；降到 ≤ 256 KiB 时 resume |
| client→目标背压 | `socket.write()` 返回 false 时 `ws.pause()`，等 `drain` 后 `ws.resume()` |
| 心跳 | relay 每 25s 发 WS ping；一个周期内没有 pong 就 terminate（客户端 ws 库默认自动 pong） |
| DNS 结果数上限 | 16 条 |
| 私网检查 | 只允许公网单播；IPv4 特例段 + IPv6 只允许 2000::/3（再排除 2001::/23、2001:db8::/32、2002::/16、3fff::/20） |

SSRF 关键点：先对 **所有** DNS 结果做 `isPublicAddress` 判定，任一不通过就整单拒绝；
然后用已校验的 **IP 地址**（而不是 hostname）调用 `net.connect`，避免 DNS rebinding 二次解析。
host 规范化用 `domainToASCII`，但会先拒绝 `/ : ? @` 等 URL 分隔字符（否则 `domainToASCII` 会悄悄截掉路径）。


## 本地运行与测试

```bash
cd relay
npm ci
npm run build
RELAY_TOKEN="$(openssl rand -hex 32)" \
RELAY_COLAMS="local-colams-secret" \
RELAY_ALLOWED_HOSTS="qq.com" \
RELAY_ALLOWED_PORTS="443,80" \
PORT=8000 npm run start:prod

# 另一个终端：
curl -sS http://127.0.0.1:8000/healthz                  # {"ok":true}
curl -sS http://127.0.0.1:8000/api-json > /dev/null       # 文档入口不需要 X-Relay-Colams
# 可直接打开 http://127.0.0.1:8000/api 、/doc.html

npm test                                                # Vitest：5 个文件 35 个测试，无需外网
npm run typecheck                                       # tsc --noEmit（src + test）
```

- 开发时用 `npm run start:dev`；`npm ci` 从 lockfile 安装是正常的（直接 `npm install` 当前 npm 版本可能碰到 arborist bug，用 `npm ci` 即可）。
- 测试注入假的 DNS 结果和本地 echo TCP server，不会发出外网连接。它们覆盖：token 与 401、
  host/port 白名单、全部 DNS 结果的私网检查、带 URL 分隔符的 host、协议误用错误码、
  `X-Relay-Colams` 门禁、10s（测试里缩短）超时、最大并发、32 KiB 分帧、心跳，以及 Nest HTTP、Swagger UI、`/api-json`、
  Knife4j `/doc.html` 与 `/services.json` 的 e2e。
- 本机 Node 是 22.22.1，能构建并通过测试；安装 `@nestjs/schematics` 时会出现 engines warning（它写的是 22.22.3+）。
  想消掉 warning 可以把 Node 22 小版本升到 22.22.3+，或者只管用 Docker 的 `node:22-alpine`。
- 在测试里验证过 SIGTERM：会打印 `shutdown` JSON 日志并以 0 退出（`enableShutdownHooks` 使用 `useProcessExit:true`）。

## 部署到 Koyeb

Koyeb 会注入 `$PORT`，应用必须监听 `0.0.0.0:$PORT`；`src/main.ts` 已固定如此。
`Dockerfile` 是多阶段构建：build 阶段 `npm ci && npm run build`（TypeScript → `dist/`），
runtime 阶段只安装 production 依赖并以非 root 的 `node` 用户运行 `node dist/main.js`。

### 推荐：Koyeb CLI 直接上传 `relay/` 目录

当前机器只有连接 Koyeb API 的上游路径可保证可达，直接上传本地目录不依赖 GitHub。

```bash
brew install koyeb/tap/koyeb        # 官方安装方式之一
koyeb login

# 生成并保存本地 token（权限 0600）
mkdir -p ~/.config/koyeb-proxy
umask 077
openssl rand -hex 32 > ~/.config/koyeb-proxy/relay-token

# 新建 Koyeb Secret（名字用小写 relaytoken）；值从标准输入读取，不出现在命令行参数/历史记录里
koyeb secrets create relaytoken --value-from-stdin < ~/.config/koyeb-proxy/relay-token
# 可选：给 colams 配一个随机 Secret（不配则使用默认值 colams）
openssl rand -hex 24 > ~/.config/koyeb-proxy/relay-colams
koyeb secrets create relaycolams --value-from-stdin < ~/.config/koyeb-proxy/relay-colams

# 部署：<app> 换成你自己的 App 名；region 换成你计划的可用区（如 was / fra）
koyeb deploy ./relay <app>/koyeb-proxy-relay \
  --type web \
  --archive-builder docker \
  --regions was \
  --ports 8000:http \
  --routes /:8000 \
  --checks 8000:http:/healthz \
  --env 'RELAY_TOKEN={{secret.relaytoken}}' \
  --env 'RELAY_COLAMS={{secret.relaycolams}}' \
  --env 'RELAY_ALLOWED_HOSTS=qq.com,gtimg.com,weixin.qq.com,tencent.com' \
  --env 'RELAY_ALLOWED_PORTS=443,80' \
  --env 'RELAY_DOCS_ENABLED=true' \
  --wait
```

- 若 Koyeb 控制台里使用 GitHub 集成：仓库指到本仓库，root/build context 用 `relay/`，
  builder 选 Dockerfile，端口 8000 / HTTP，route `/`，health check 用 HTTP GET `/healthz`。
- `RELAY_ALLOWED_HOSTS` 上面只是示例，请把主 README 第 7 节的完整初始清单填进去；
  后续按日志里 `HOST_NOT_ALLOWED` 的 `host` 字段逐项补。
- 免费 Starter 只能选 FRA / WAS，付费区域（如 SIN / TYO）先测延迟再定。
- Koyeb 需要把 HTTP 探测配为 `GET /healthz`；`/healthz` 不鉴权、返回固定 JSON。
- `/healthz` 与 Swagger/Knife4j 文档入口及其静态资源是 `X-Relay-Colams` 的豁免；其他请求（含 `/tunnel` 的普通请求和 WebSocket Upgrade）都要带这个 Header。
- 文档默认开启；不需要在线文档时把 `RELAY_DOCS_ENABLED` 设为 `false` 再部署。
- 如果不是用 Secret 引用，而是直接 `--env RELAY_TOKEN=...`，token 可能会留在 shell 历史/进程参数里——不推荐。

部署后用现有上游验证（`$https_proxy` 是你当前 shell 里的值；不要打印它）：

```bash
curl -sS -x "$https_proxy" https://<service>.koyeb.app/healthz
# 期望：{"ok":true}
# 浏览器/curl 看文档：
curl -sS -x "$https_proxy" https://<service>.koyeb.app/api-json | jq '.info'
#   https://<service>.koyeb.app/api       Swagger UI（文档入口无需 Header）
#   https://<service>.koyeb.app/doc.html  Knife4j（文档入口无需 Header）
```

注意：`curl -x` 时还要确保 `NO_PROXY` 没有把 koyeb.app 排除掉；失败时先用 `curl -v`
看 CONNECT 是否 200、TLS 是否完成。随后再做 `local-proxy`（待实现）的端到端验收。

### 上线检查清单

- [ ] `GET /healthz` 经现有上游可达并返回 200。
- [ ] 不带 `X-Relay-Colams` 的 `/tunnel`、未知路径返回 403；带对（默认 `colams`）才能进入后续路由；`/healthz`、`/api`、`/api-json`、`/doc.html` 等文档入口不带 Header 仍 200（文档开启时）。
- [ ] `GET /api`、`GET /api-json`、`GET /doc.html` 可达（或按需设 `RELAY_DOCS_ENABLED=false` 关闭）。
- [ ] `/api-json` 的 `paths` 包含 `/healthz`、`/tunnel`，securitySchemes 有 `relay-token`。
- [ ] 不带 token / 错 token 的 `/tunnel` 升级返回 401；URL 查询串里塞 token 也不通过。
- [ ] 白名单外域名返回 `HOST_NOT_ALLOWED`；`169.254.169.254`、`127.0.0.1` 等解析结果返回 `PRIVATE_ADDRESS`。
- [ ] 用带正确 token 的客户端对 `www.qq.com:443` 发 `connect`，收到 `connected`（后续由 local-proxy 验证完整 TLS）。
- [ ] Koyeb 日志是 JSON 行，只有 host/port/result/code 等字段，**没有 token、URL 路径、查询串、Cookie、请求体**。
- [ ] 实例数 1；免费实例的 1 小时空闲 scale-to-zero 行为、30 分钟 keepalive 效果按主 README 实测。

## 与主设计的对应关系

主 README 第 6.2、6.3、8 节的要求（`/healthz`、`/tunnel`、Bearer Header、白名单、
DNS 全量校验后连 IP、二进制帧、背压、超时、心跳、清理、日志脱敏）都由本实现覆盖。
NestJS 只接管 HTTP 路由、配置装配和文档；原始 `http.Server` 的 `upgrade` 事件与 WebSocket 隧道状态机在 `TunnelHub`，
避免让框架改变字节泵的背压语义。
本次新增的是 `@nestjs/swagger` + Knife4j 文档（`/api`、`/api-json`、`/doc.html`）与使用文档 [中继使用文档](../docs/中继使用文档.md)。
尚未实现的是本地端 `local-proxy`，其实现文档见 [本机代理实现文档](../docs/本机代理实现文档.md)。