# relay — WebSocket 原始 TCP 中继（NestJS / Cloudflare Pages）

在 443 上接受 WebSocket `/tunnel`，经 `X-Relay-Colams`（以及可选的 Bearer Token）鉴权、目标域名/端口校验和私网检查后，把 WebSocket 二进制帧还原成到目标服务器的原始 TCP 字节流。它不解密 TLS。

本仓库同时提供两个实现，共用同一套协议 v1 与大多数环境变量：

- **Cloudflare Pages 版（本分支 `feat/cloudflare-pages`）**：Advanced mode `_worker.js`，源码在 `src/pages/`，见下方「Cloudflare Pages 版」。
- **NestJS / Node.js 版（Koyeb 部署）**：`src/main.ts` 等，见「NestJS 版：技术栈与目录」与「NestJS 版：部署到 Koyeb」。

## Cloudflare Pages 版

Pages Advanced mode 要求构建输出目录根部有单文件 `_worker.js`（Module Worker 语法），由它接管全部请求。本分支的 `_worker.js` 由 `scripts/build-pages.mjs` 调用 Wrangler 从 `src/pages/index.ts` 打包生成：`fetch` 直接接受 WebSocket Upgrade（`WebSocketPair`），用 `cloudflare:sockets.connect()` 连接经过 DNS 校验的公网 IP，把 WebSocket 二进制帧还原为原始 TCP 字节。不依赖 NestJS，也不需要 `ws` 或 `node:http` 的 `upgrade` 事件。

~~~text
src/pages/index.ts        Pages Advanced mode 入口：接上 cloudflare:sockets / node:dns 适配器
src/pages/app.ts          (request, env, ctx) 路由、X-Relay-Colams/Bearer 门禁、101 升级、ASSETS 转发
src/pages/tunnel.ts       协议 v1 状态机：DNS 校验、多地址连接、流式转发
src/pages/tcp.ts          cloudflare:sockets.connect() + node:dns(DoH) 适配
src/pages/auth.ts         Web Crypto 的常量时间比较
src/pages/docs.ts         最小 /api-json 与 /api 页面
src/pages/logger.ts       Pages Functions console 一行 JSON 日志
scripts/build-pages.mjs   打包生成 dist-pages/_worker.js
wrangler.jsonc            Pages 项目配置（pages_build_output_dir、compatibility_date 2026-12-26）
test/pages-*.spec.ts      Pages 单测（假 WebSocket/TCP，不发外网）
~~~

### 本地检查与构建

~~~bash
npm ci
npm run typecheck         # Node + Pages 两套类型检查
npm test                  # Node 版 42 项 + Pages 版 20 项
npm run build:pages       # 生成 dist-pages/_worker.js（Pages Advanced mode 产物）
~~~

本地开发：把 `.dev.vars.example` 复制为 `.dev.vars`，填入 `RELAY_COLAMS` 后运行 `npm run dev:pages`（`wrangler pages dev dist-pages`）。本地联调示例：

~~~bash
curl -sS http://127.0.0.1:8788/healthz                                  # {"ok":true}
curl -sS -H 'X-Relay-Colams: <值>' http://127.0.0.1:8788/tunnel         # 426 upgrade_required
~~~

### 部署到 Cloudflare Pages

Pages 项目必须开启 **Advanced mode**（输出目录含 `_worker.js`），仅静态 Direct Upload 不会运行 Functions：

| Pages 配置项 | 值 |
| --- | --- |
| Production branch | `feat/cloudflare-pages`（或与 GitHub 集成的分支） |
| Root directory | `/`（仓库根） |
| Build command | `npm run build:pages` |
| Build output directory | `dist-pages` |
| Compatibility date | `2026-12-26`（该日期默认启用 `nodejs_compat`，供 `node:dns` 使用） |
| Environment variables | `RELAY_COLAMS=<随机值>`；可选 `RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS`、`RELAY_ALLOWED_PORTS`、`LOG_LEVEL`、`RELAY_DOCS_ENABLED` |

> **构建命令与构建输出不能留空**：如果两者为空，Pages 会跳过构建、直接把仓库根目录上传为静态文件，此时根目录没有 `_worker.js`，Advanced mode 不会启用，所有路由 404，且仓库源码会被当作静态资源公开。必须以 `dist-pages` 作为构建输出目录。

CLI 方式创建项目和部署（项目名与线上 `cloudflare-relay.pages.dev` 对齐）：

~~~bash
npx wrangler pages project create cloudflare-relay \
  --production-branch feat/cloudflare-pages \
  --compatibility-date 2026-12-26 \
  --compatibility-flags nodejs_compat

npm run deploy:pages      # build:pages + wrangler pages deploy dist-pages --project-name cloudflare-relay
~~~

> 根目录 `wrangler.jsonc` 声明 `pages_build_output_dir: "dist-pages"`，作为 Pages 构建输出目录与兼容日期的权威配置（Dashboard 的构建输出需与之保持一致，否则 Pages 会把仓库根目录上传为静态资产）。`scripts/build-pages.mjs` 另外生成一份临时 Workers 配置，用 `wrangler deploy --dry-run --config` 打包出 `dist-pages/_worker.js`。

### 与 NestJS 版的行为差异

- 协议 v1 不变：先文本 `{"type":"connect","host":"...","port":443}`，收到 `{"type":"connected"}` 后用二进制帧转发原始 TCP 字节；错误帧结构也不变。
- Advanced mode 下 `_worker.js` 接管所有请求；Pages 会优先返回匹配的静态资产，本产物只包含 `_worker.js`，因此 `/healthz`、`/tunnel` 与门禁不会被静态资产绕过。`env.ASSETS` 只为豁免的静态路径（`/assets/*`、`/favicon.ico`、`/robots.txt`）提供转发。
- `RELAY_MAX_CONNS` 在 Pages 版**不强制**：多个 isolate 没有共享计数；未引入 Durable Object。需要全局硬上限时自行加 DO / Rate Limiting 绑定。
- Pages Functions 的 WebSocket API 不提供 `ping/pong` 与 `bufferedAmount`。因此**没有服务端 WS 心跳**；client→target 写入改为 `WritableStreamDefaultWriter` 串行化，待写字节超过 `wsHighWaterBytes`（1 MiB）时发送新增错误 `BACKPRESSURE` 并以 1013 关闭。
- 平台单条入站消息上限是 32 MiB；本版在应用层检查 `LIMITS.maxPayloadBytes`（32 KiB），超限以 1009 关闭且不发错误帧。出站仍按 32 KiB 切片。
- DNS 通过 `node:dns` 走 1.1.1.1 DoH 解析，会产生 subrequest 配额消耗；出站 TCP 用 `cloudflare:sockets`，不能连 Cloudflare IP 段、私网、localhost，25 端口被封。
- 文档入口简化：只有 `/api-json` 与 `/api`（最小 HTML），不提供 Swagger UI / Knife4j / `/api-yaml`；`RELAY_DOCS_ENABLED=false` 时两者 404。
- 运行时更新最多给旧连接约 20 分钟，之后会断开，客户端需把隧道当作可重连的短生命周期连接；免费计划有 CPU/内存限制，生产应评估 Paid 计划。

## NestJS 版：技术栈与目录

- Node.js >= 22，NestJS 12（`@nestjs/common` / `@nestjs/core` / `@nestjs/platform-express`），TypeScript
- `ws`：在 Nest 的 HTTP server 的 `upgrade` 事件上处理 WebSocket 隧道
- `@nestjs/swagger` 生成 OpenAPI 3.0 与 Swagger UI；`nestjs-knife4j-plus` 提供 Knife4j UI
- Vitest；`npm run build` 通过 Nest CLI 输出 `dist/main.js`

~~~text
./
  src/main.ts                 读配置 → 创建 Nest → colams 门禁 → 文档 → 监听 0.0.0.0:$PORT
  src/app.module.ts           DynamicModule：controllers + RELAY_CONFIG + RelayService
  src/relay.service.ts        启动时把 TunnelHub.handleUpgrade 挂到 http.Server 的 'upgrade'
  src/tunnel-hub.ts           升级鉴权、域名/端口校验、SSRF、隧道状态机
  src/colams-gate.ts         X-Relay-Colams 全局门禁（HTTP middleware 与最前面的升级检查）
  src/health.controller.ts    GET /healthz
  src/tunnel.controller.ts    /tunnel 普通 HTTP → 426，并在 OpenAPI 中文档化
  src/docs.ts                 DocumentBuilder + SwaggerModule + knife4jSetup
  src/config.ts               环境变量解析、LIMITS 与参考域名清单
  src/host-policy.ts          主机名规范化与后缀白名单
  src/ip.ts                   公网 IP 判断（IPv4 + IPv6 + IPv4-mapped）
  src/logger.ts               一行一条 JSON 日志
  test/{app,config,host-policy,ip,tunnel-hub}.spec.ts  Vitest：5 个文件、42 项测试
  Dockerfile                  多阶段构建
~~~

## NestJS 版：本地运行

~~~bash
npm ci
npm run build
RELAY_COLAMS='local-colams' PORT=8000 npm run start:prod

# 另开终端
curl -sS http://127.0.0.1:8000/healthz                         # {"ok":true}
curl -sS http://127.0.0.1:8000/api-json | jq '.info.title'
# 本地文档：http://127.0.0.1:8000/api、/doc.html、/api-json、/api-yaml
~~~

开发时可用 `npm run start:dev`。只有 `RELAY_COLAMS` 是建议设置的；不设 `RELAY_TOKEN` 时只靠 `X-Relay-Colams` 门禁。

~~~bash
npm test               # 62 项，7 个文件，不需要外网（Node 42 + Pages 20）
npm run typecheck      # tsconfig.json + tsconfig.pages.json
~~~

测试注入假 DNS、本地 echo TCP server 和本地 WebSocket，不发出外网连接。覆盖：token/401、域名白名单与默认全放行、端口白名单、全部 DNS 结果的私网检查、带 URL 分隔符的 host、协议误用错误码、`X-Relay-Colams` 门禁与文档豁免、超时、最大并发、32 KiB 分帧、心跳，以及 Nest HTTP、Swagger UI、`/api-json`、Knife4j 的 e2e。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `PORT` | 否 | `8000` | 仅 NestJS 版使用；Koyeb 注入的端口。进程固定监听 `0.0.0.0:$PORT`。 |
| `RELAY_COLAMS` | 否 | `colams` | **唯一建议设置的变量**。除豁免路径外的所有 HTTP 请求与 WebSocket Upgrade 必须带 `X-Relay-Colams: <值>`，否则 403。空白值启动失败；建议用 Koyeb Secret 或 Pages 环境变量设成随机值。 |
| `RELAY_TOKEN` | 否 | 未设置 | 可选。非空且不含空白即可（没有最小长度）。设置后 `/tunnel` 升级还必须带 `Authorization: Bearer <RELAY_TOKEN>`；不设置则跳过 Bearer 校验，只有 colams 门禁。 |
| `RELAY_ALLOWED_HOSTS` | 否 | 允许所有合法域名 | 逗号分隔的域名**后缀**；`qq.com` 同时匹配 `qq.com` 与 `*.qq.com`；也接受 `.qq.com` / `*.qq.com`。不接受 IP 字面量。**不设置（或设为 `*` / 空值）时允许所有合法域名**；设置具体清单时只允许清单内的域名及其子域。 |
| `RELAY_ALLOWED_PORTS` | 否 | `443,80` | 逗号分隔的目标端口（1–65535 的整数）。 |
| `RELAY_MAX_CONNS` | 否 | `256` | 仅 NestJS 版强制：同时活动的 WebSocket 隧道上限；超限的新升级返回 HTTP 503（带 `Retry-After: 5`）。 |
| `LOG_LEVEL` | 否 | `info` | `debug` / `info` / `warn` / `error` / `silent`。 |
| `RELAY_DOCS_ENABLED` | 否 | `true` | NestJS 版挂载 Swagger UI、`/api-json` 与 Knife4j；Pages 版只保留 `/api-json` 与 `/api`；`false` 时这些路径 404。 |

**最小配置**：只设 `RELAY_COLAMS=<随机值>` 即可启动；请求带 `X-Relay-Colams: <同样的值>`。默认 `colams` 很弱，只适合当过滤误扫的门槛。

> 桌面端注意：`desktop/src/main.ts` 只要 wsUrl 非空就认为 relay 已配置（是否走 Koyeb 由客户端自己决定）。`RELAY_TOKEN` 只有 relay 侧设置时才需要同步填到桌面界面；留空时请求不带 `Authorization`。桌面端只从环境变量读 `RELAY_COLAMS`（无界面字段），必须与 relay 一致。

内置参考清单（`src/config.ts` 的 `DEFAULT_ALLOWED_HOSTS`，需要收紧时复制到 `RELAY_ALLOWED_HOSTS` 使用；**不设置该变量时默认允许所有合法域名，本清单不自动生效**）：

~~~text
qq.com,gtimg.com,gtimg.cn,qlogo.cn,weixin.qq.com,weixin.com,wechat.com,qpic.cn,tencent.com,tencent-cloud.net,tencent-cloud.com,tencentcs.com,tencentcloudapi.com,myqcloud.com,qcloud.com,tencentmusic.com,tencentvideo.com,workbuddy.cn,workbuddy.ai,codebuddy.cn,codebuddy.ai
~~~

启动时任何非法配置会打印具体错误并退出（错误信息不打印环境变量的值）。日志里出现 `HOST_NOT_ALLOWED` 时，日志中的 `host` 可以用来按实际流量补 `RELAY_ALLOWED_HOSTS` 清单。

## HTTP 路由与文档入口

| 请求 | 行为 |
| --- | --- |
| `GET /healthz` | `200 {"ok":true}`；无需 `X-Relay-Colams`。 |
| 除 `/healthz` 与文档入口外的 HTTP（含未知路径和 Upgrade） | 先过 `X-Relay-Colams`；缺失/错误 → `403 {"error":"colams_required"}`。 |
| `GET /tunnel` 且带 WebSocket Upgrade | 先过 colams；设置了 `RELAY_TOKEN` 时再校验 `Authorization: Bearer <token>`（失败 401，带 `WWW-Authenticate: Bearer`）；超过 `RELAY_MAX_CONNS` 返回 503。通过后由 TunnelHub 接管。 |
| `/tunnel` 的普通 HTTP 请求 | `426 {"error":"upgrade_required"}`，响应带 `Upgrade: websocket`。 |
| `GET /api` | Swagger UI（文档开启时，`@nestjs/swagger`）。 |
| `GET /api-json`、`GET /api-yaml` | OpenAPI 3.0 JSON / YAML（文档开启时）。 |
| `GET /doc.html` | Knife4j UI（文档开启时）。 |
| `GET /services.json` | Knife4j 的服务配置（文档开启时）。 |

`X-Relay-Colams` **豁免**的路径：`/healthz`、`/api`、`/api/*`、`/api-json`、`/api-yaml`、`/doc.html`、`/services.json`、`/favicon.ico`、`/robots.txt`、`/assets/*`。文档入口及静态资源不需要 `X-Relay-Colams`。

- 只有一份由 controller/DTO 装饰器生成的 OpenAPI 文档；Knife4j 读取同一份 `/api-json`。`RELAY_DOCS_ENABLED=false` 时这些路径不再挂载（404）。
- OpenAPI 里声明了 `relay-token` HTTP Bearer securityScheme；`X-Relay-Colams` 没有作为 securityScheme 建模。Swagger UI 的 **Authorize** 只能设 Bearer，不会自动带 `X-Relay-Colams`。
- **Swagger / Knife4j 的 Try it out 不能做 WebSocket Upgrade**：普通 HTTP 打到 `/tunnel` 时，带对 colams 才会得到 426。不带 colams 的 Try it out 会先被门禁拦成 403。真正调用请使用「隧道协议 v1」中的握手流程。
- 因 `@All()` 会把 `/tunnel` 展开成 7 个 HTTP method；它们都只是 426 的文档化视图，不影响 WebSocket 入口。

## 隧道协议 v1

一条 WebSocket 对应一条目标 TCP 连接（不做多路复用）。握手顺序：

~~~text
1. 带 X-Relay-Colams: <值>（设置了 RELAY_TOKEN 时再带 Authorization: Bearer <值>）完成 WebSocket Upgrade
2. client 发文本帧：{"type":"connect","host":"www.qq.com","port":443}
3. relay 校验 host（合法域名；设置 RELAY_ALLOWED_HOSTS 清单时还要命中后缀）与 port 白名单 → DNS → 私网检查 → 直连已校验的 IP
4. relay 发文本帧：{"type":"connected"}
5. 之后双方只发二进制帧，承载原始 TCP 字节
~~~

- 首帧必须是 `connect`，等待上限 10s；成功前不要发目标数据。
- 失败时 relay 会发文本帧 `{"type":"error","code":"...","message":"..."}` 并关闭 WebSocket。`message` 只供人读，控制逻辑用 `code`。
- 正常关闭：1000（目标关闭）或 1001（服务端关停）。

### 错误码

| `code` | 含义 | WS close code |
| --- | --- | --- |
| `INVALID_JSON` | 首帧不是合法 JSON | 1002 |
| `INVALID_MESSAGE` | 首帧不是 `{"type":"connect","host":...,"port":...}`，或首帧是二进制帧 | 1002 |
| `HOST_NOT_ALLOWED` | host 非法（IP 字面量 / 格式不合法），或设置了 `RELAY_ALLOWED_HOSTS` 清单且 host 不在其中 | 1008 |
| `PORT_NOT_ALLOWED` | 端口不在 `RELAY_ALLOWED_PORTS` 内 | 1008 |
| `DNS_FAILED` | DNS 失败、超时、无结果或结果过多（> 16 条） | 1008 |
| `PRIVATE_ADDRESS` | DNS 的任一解析结果不是公网地址 | 1008 |
| `CONNECT_TIMEOUT` | 目标 TCP 连接在 15s 总预算内未成功 | 1008 |
| `CONNECT_FAILED` | 目标 TCP 连接失败（非超时） | 1008 |
| `HANDSHAKE_TIMEOUT` | Upgrade 后 10s 内没有 `connect` 首帧 | 1008 |
| `NOT_CONNECTED` | 收到 `connected` 之前发了数据帧 | 1002 |
| `UNEXPECTED_TEXT` | `connected` 之后发了文本帧（只允许二进制帧） | 1002 |
| `TARGET_ERROR` | 建连后目标侧 socket 出错 | 1011 |
| `INTERNAL_ERROR` | 未预期的服务端错误 | 1011 |
| `BACKPRESSURE`（仅 Pages 版） | client→target 待写队列超过 `wsHighWaterBytes`；见「与 NestJS 版的行为差异」 | 1013 |

> 超过 maxPayload（32 KiB）的消息由 `ws` 库（NestJS 版）或应用层检查（Pages 版）以 close code 1009 关闭，不走上面的 JSON error 帧。

### 诊断日志（DNS / 连接）

日志是一行一条 JSON。`LOG_LEVEL=debug` 时还会输出每次解析与连接尝试；所有隧道事件都带 `conn` / `host` / `port`，不会输出 token、`X-Relay-Colams` 或代理凭据。

| event | level | 字段 | 说明 |
| --- | --- | --- | --- |
| `dns_lookup_ok` | debug | `addresses:[{address,family}]`, `addressCount`, `durationMs` | DNS 解析成功，记录完整结果 |
| `dns_lookup_failed` | warn | `code`, `message`, `durationMs` | DNS 抛错 / 超时（如 `ENOTFOUND`、`ETIMEDOUT`） |
| `dns_lookup_empty` | warn | `durationMs` | 解析结果为空 |
| `dns_too_many_addresses` | warn | `addresses`, `addressCount`, `maxAddressesPerHost` | 结果超过上限 |
| `private_address_rejected` | warn | `addresses`（完整解析结果）, `blocked`（被判非公网的项）, `addressCount`, `durationMs` | 触发 `PRIVATE_ADDRESS`；`addresses` 里就是 relay 实际拿到的 IP |
| `connect_attempt_failed` | debug | `address`, `attempt`, `attemptCount`, `timeoutMs`, `durationMs`, `code`, `message` | 单个地址连接失败 |
| `connect_attempts_exhausted` | warn | `attemptCount`, `addressCount`, `lastCode`, `lastMessage`, `durationMs` | 所有地址都试完，随后发 `CONNECT_TIMEOUT` / `CONNECT_FAILED` |
| `connect_ok` | info | `address`, `attempt`, `attemptCount`, `durationMs` | 连上目标，带实际选中的地址 |

> 排查 `PRIVATE_ADDRESS`：看 `private_address_rejected.addresses` 与 `blocked`，那是 relay 侧 DNS 实际返回的全部结果（含 family）。

### 资源限制与行为（`src/config.ts` 的 `LIMITS`）

| 项目 | 值 |
| --- | --- |
| Upgrade → 首帧 `connect` 超时 | 10s |
| `connect` → TCP 连接成功的总预算 | 15s（多 IP 共享；优先 IPv4） |
| 最大 WebSocket 消息（maxPayload） | 32 KiB；relay 读取目标的块也按 32 KiB 切片下发 |
| 下发 client 背压 | `ws.bufferedAmount >= 1 MiB` 时 pause 目标 socket；降至 <= 256 KiB 时 resume |
| client → 目标背压 | `socket.write()` 返回 false 时 `ws.pause()`，等 `drain` 后 `ws.resume()` |
| 心跳 | 每 25s 发 WS ping；一个周期内没 pong 就 terminate（客户端 ws 默认自动 pong） |
| DNS 结果数上限 | 16 |
| 最大并发 | `RELAY_MAX_CONNS`（默认 256） |

SSRF 关键点：先对**所有** DNS 结果做 `isPublicAddress`；任一不通过就整单拒绝；随后用已校验的 **IP**（不再 hostname）调用 `net.connect`，避免二次解析。host 规范化用 `domainToASCII`，并先拒绝 `/ : ? @` 等 URL 分隔字符与 IP 字面量。

## NestJS 版：部署到 Koyeb

Koyeb 会注入 `$PORT`；`src/main.ts` 监听 `0.0.0.0:$PORT`。`Dockerfile` 是多阶段构建：build 阶段 `npm ci && npm run build`，runtime 阶段仅生产依赖并以非 root 的 `node` 用户运行 `node dist/main.js`。

### GitHub 集成

| Koyeb 配置项 | 值 |
| --- | --- |
| Builder | **Dockerfile** |
| Work directory | **`/`（仓库根）**——本独立仓库的根目录就是应用根，不能再填 `relay` |
| Dockerfile path | `Dockerfile`（相对 Work directory） |
| Port / protocol | `8000` / HTTP |
| Route | `/` → 8000 |
| Health check | HTTP GET `/healthz` |
| Environment | `RELAY_COLAMS=<随机值>`（另可设 `RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS` 供桌面端/收紧域名） |

**注意**：本仓库的根目录就是应用根（Dockerfile 与 package.json 均在根目录）。用 GitHub 集成时选 Dockerfile builder，Work directory 留在 `/`。

环境变量的 **Name** 必须是 `RELAY_COLAMS`，不是 `x-relay-colams`。`x-relay-colams` 是 HTTP Header 名；Koyeb 会以 `must be a valid environment variable name` 拒绝含连字符的变量名。

### 用 Koyeb CLI 直接上传仓库根目录

~~~bash
brew install koyeb/tap/koyeb
koyeb login

# 建议随机：只生成一个 colams 门禁 secret
mkdir -p ~/.config/cloudflare-relay
umask 077
openssl rand -hex 24 > ~/.config/cloudflare-relay/relay-colams
koyeb secrets create relaycolams --value-from-stdin < ~/.config/cloudflare-relay/relay-colams

# 当前服务为 colams/relay；region 例如 was / fra
koyeb deploy . colams/relay \
  --type web \
  --archive-builder docker \
  --regions was \
  --ports 8000:http \
  --routes /:8000 \
  --checks 8000:http:/healthz \
  --env 'RELAY_COLAMS={{secret.relaycolams}}' \
  --wait
~~~

- CLI 上传的目录就是构建上下文，所以在仓库根目录用 `.`，不需要 Work directory 覆盖。
- 如要用桌面端：另建一个 `RELAY_TOKEN` secret（例如 `koyeb secrets create relaytoken ...`），并在 deploy 时加 `--env 'RELAY_TOKEN={{secret.relaytoken}}'`；桌面界面填同一个 token（relay 不设 `RELAY_TOKEN` 时桌面端可留空）。
- 免费/旧 Starter 只能选 FRA / WAS；付费区域先测延迟。
- 文档默认开启；不需要在线文档时设 `RELAY_DOCS_ENABLED=false`。
- 不要把 token 直接塞命令行或 URL；用 Secret 引用；也不要在日志/回复里打印。

### 部署后验证

控制台 **Service → Overview / Domains** 显示的 **Service URL** 是 **https://colams.koyeb.app**。设 `BASE=https://colams.koyeb.app` 后：

~~~bash
curl -sS "$BASE/healthz"                                  # {"ok":true}
curl -sS "$BASE/api-json" | jq '.info, (.paths | keys)'   # 含 /healthz 与 /tunnel
# 本机若只有上游代理能出网：curl -x "$https_proxy" ...
~~~

- `/api`、`/api-json`、`/api-yaml`、`/doc.html`、`/services.json` 不带 Header 应可访问（文档开启时）。
- 不带 `X-Relay-Colams` 的 `/tunnel` / 未知路径 → 403；带对是 426（普通 HTTP）或进入 Upgrade。
- 遇到 `{"code":10,"message":"invalid request",...}` 不是 relay 的响应（它以 `{"error":"..."}` / `{"ok":true}` 为主）；核对是否用对了当前 Service URL/route，别用旧服务域名。`502 Service unavailable` 则说明实例未就绪/Health Check 未过，先看 Deployments 日志。

### 上线检查清单

- [ ] `GET /healthz` 返回 200 `{"ok":true}`。
- [ ] `/api`、`/api-json`、`/doc.html` 可达；或已设 `RELAY_DOCS_ENABLED=false` 确认 404。
- [ ] 不带 `X-Relay-Colams` 的 `/tunnel` / 未知路径 403；`/healthz` 与文档入口不带 Header 仍 200。
- [ ] 设了 `RELAY_TOKEN` 时，无/错 Bearer 的升级 401；URL 查询串里的 token 不通过。
- [ ] 设置 `RELAY_ALLOWED_HOSTS` 清单时，清单外域名返回 `HOST_NOT_ALLOWED`；不设时任意合法域名（如 `www.qq.com:443`）都能连，IP 字面量仍返回 `HOST_NOT_ALLOWED`；`169.254.169.254`、`127.0.0.1` 等解析结果返回 `PRIVATE_ADDRESS`。
- [ ] 正确的 WS 客户端对 `www.qq.com:443` 发送 `connect`，收到 `connected`；随后由 local-proxy 做完整 TLS 验收。
- [ ] Koyeb 日志是 JSON 行，只有 host/port/result/code 等，不含 token、URL 路径、查询串、Cookie、请求体。
- [ ] 实例数 1；免费实例 1 小时 scale-to-zero、30 分钟 keepalive 的效果未验证（keepalive 未实现）。

## 已知问题（审计）

审计发现两个 relay 运行时缺陷，当前代码尚未修复：

- **F1（高）**：有活动 WebSocket 时，`SIGTERM` / `app.close()` 会挂在 HTTP server close，必须等连接超时，不能按预期发 1001 并优雅退出。
- **F2（中）**：持续 client→target 背压时，`ws.pause()` 连 pong 也读不进来，25–50s 后心跳会误杀本来健康的连接。
