# WorkBuddy 适配器（`workbuddy-adapter`）

Subdeck L2 插件（`type: ai-adapter`，`apiVersion: host.v1`，当前 `0.2.1`）：把若干 WorkBuddy 账号池化成一个 **OpenAI 兼容网关**（`/plugin-http/workbuddy-adapter/v1`），包含账号池、登录态加密存储、OAuth/导入、Token 刷新、积分/模型同步、调度/冷却/会话绑定、对外 API Key、OpenAI Chat/Models 数据面（流式与非流式）与 UI。

## 对外使用（OpenAI 兼容网关）

- **Base URL**：`https://<Subdeck 对外地址>/plugin-http/workbuddy-adapter/v1`；经反向代理对外暴露时可在插件配置「对外 Base URL（可选）」填写完整 Base URL（只影响页面展示）。
- **接口**：仅 `GET /v1/models` 与 `POST /v1/chat/completions`（含 `stream: true`）；不实现 Anthropic Messages 或 OpenAI Responses；暂不支持图片输入（`messages[].content` 含非文本段返回 400，文案「暂不支持图片输入」）；`n` 仅支持 1。
- **鉴权**：插件签发的 `wbk_` API Key，经 `Authorization: Bearer <Key>` 或 `X-API-Key: <Key>` 传入（两者并存以 `Authorization` 为准）；Key 明文经凭据加密密钥加密保存，可在列表「查看」随时查看并复制（需确认）；更换凭据加密密钥后不可恢复，需轮换。Subdeck 管理令牌（`pat_`）会被宿主直接 401 拒绝，不会到达插件。
- **模型**：模型 ID 原样透传、无区服前缀（国内/国际账号同池）；`/v1/models` 只列出当前有可用账号支持的模型（去重并按 ID 排序）。
- **响应格式**：非流式为标准 `chat.completion`（含 `usage`，上游未提供时为 0）；流式为 `chat.completion.chunk` SSE 帧，最后 `data: [DONE]`。上游推理内容透传为兼容字段 `reasoning_content`；工具调用在 `message.tool_calls` / 流式 `delta.tool_calls` 中完整给出（参数为合法 JSON）。
- **自动换号**：账号被限流、额度不足或登录失效时，在向客户端输出有效内容**之前**自动换下一个账号重试（单请求最多尝试 `maxAccountsPerRequest` 个账号）；**已开始输出后出错只返回一帧错误并结束，不换号、不重放、不写 `[DONE]`**。
- **会话亲和**：同一 Key + 同一模型下，按请求头 `x-session-id` 识别会话并尽量固定账号；没有该请求头时用请求体的 `prompt_cache_key`；两者都没有则按普通调度，不做绑定。
- **取消**：客户端断开后插件取消上游请求、释放资源，账号按「部分输出 / 客户端取消」如实登记（不冷却、不计错）。

### 错误码表

所有错误为 OpenAI 形状 `{"error":{"message","type","param","code"}}`，`message` 为固定安全文案（不含上游原始错误正文、业务码细节、账号信息、上游地址）。

| 触发条件 | 状态码 | `code` |
| --- | --- | --- |
| 缺少 / 无效 / 已停用 / 已删除 Key | 401 | `invalid_api_key` |
| 请求体不合法（非 JSON、缺 model、messages 非法、图片输入、超 4 MiB 等） | 400 | `invalid_request_error` |
| 模型不在已知模型全集（所有未删除账号含停用 / 登录过期 / 冷却中的模型并集） | 404 | `model_not_found` |
| 上游内容审核拒绝（如业务码 11128 / moderation） | 400 | `content_policy_violation` |
| 支持该模型的账号全部额度耗尽；换号耗尽且最后一次为额度类（如 14018 / HTTP 402）或账号受限（11140） | 402 | `quota_exceeded` |
| 换号耗尽且最后一次为上游限流（如 6004 限流窗口 / 裸 429）；会话切换超限 | 429 | `rate_limit_exceeded` |
| 换号耗尽且最后一次为上游 5xx / 未知业务码 / 响应无法解析；流中上游侧错误 | 502 | `upstream_error` |
| 账号池为空；支持该模型的账号全部停用 / 登录过期 / 冷却中；插件未就绪 | 503 | `service_unavailable` |
| 换号耗尽且最后一次为超时；流中超时 | 504 | `upstream_timeout` |
| 未知路径 / 方法不匹配 | 404 | `not_found` |

流中错误（输出前、尚未写出任何数据帧）与 HTTP 层同路径处理：按业务码分类换号重试，耗尽后映射（14018→402、6004→429、11140→402、裸 429→429、换号耗尽 auth→502）。已输出后只能经 SSE `data: {"error":{...}}` 帧表达，`code` 为 `upstream_error` 或 `upstream_timeout`，不换号、不重放。

### 反向代理要求

`/plugin-http/` 前缀必须单独配置 nginx location（详见宿主文档）：关闭响应与请求缓冲（`proxy_buffering off;`、`proxy_request_buffering off;`）、`client_max_body_size` ≥ 34m、放宽读/发超时（`proxy_read_timeout 1800s;`、`proxy_send_timeout 1800s;`）、关闭压缩与缓存；反代/WAF 不得记录 `Authorization`、`X-API-Key` 与请求/响应正文。反代变更需管理员确认。

> 注意：把 Subdeck 资源的上游指向本插件公共路由（`/plugin-http/…`）**不在 Subdeck 网关契约支持范围内**，反向代理或宿主升级变更后需复查资源可用性；资源写入需在 Subdeck 资源页由管理员完成。

## 已实现功能

- **账号加密存储**：账号元数据存 `plugins-data/workbuddy-adapter/accounts.json`；登录态 `auth/account` JSON 使用配置项 `credentialKey`（`password`，宿主加密）经 scrypt + AES-256-GCM 加密后存储；不回显、不写日志。
- **账号接入**：
  - OAuth 链接授权（对齐 WorkBuddy 桌面端/panel）：国内版 `POST https://www.workbuddy.cn/v2/plugin/auth/state?platform=workbuddy`；国际版 `POST https://www.workbuddy.ai/v2/plugin/auth/state?platform=workbuddy-ai`；真实 `state` 只存在服务端内存；授权链接追加 `version`/`traceparent`/`loginSessionId` 等观测参数；轮询 `GET <域>/v2/plugin/auth/token?state=...`（pending 码 `11217`），成功后取账号（国内 `GET <域>/v2/plugin/account`；国际 `GET <域>/v2/plugin/login/account?state=...`，pending 码 `12151`）；授权错误码 `12005`/`11212`/`11216`/`11140`/`12153` 给出可读提示；登录态按桌面端 `.info` 形状加密入库。
  - 登录态导入：粘贴或选择桌面端 `.info` JSON；按 `domain` 识别国内/国际区服，支持覆盖同 UID 账号。
- **Token 刷新**：调用 `/v2/plugin/auth/token/refresh`（`X-Refresh-Token`、`X-Auth-Refresh-Source: plugin`）；同账号并发请求 single-flight 合并；刷新失败标记 `auth_expired`，需要重新授权/导入。对话接口返回 HTTP 401 或流内 auth 类错误时，账号置 `authExpired:true` 并冷却（可在账号池点「重置状态」`reset-state` 解除）；**不会因 401 自动刷新 Token 重试**（见已知限制）。
- **模型与额度**：刷新 `/v2/enterprises/{personal|enterpriseId}/models`（兼容 `models[]` 与 `agents[].models`）与 `/v2/billing/meter/get-user-resource`（credits 包 `CapacitySize` / `CycleCapacityRemain` 汇总）；单字段失败返回告警，不丢另一项成功结果。
- **上游请求头**：对齐桌面端/CLI 身份画像（`User-Agent`、`X-Product: SaaS`、`X-Client-Version/Platform/Product`、`X-Request-ID`、`X-Requested-With`、`X-User-Id`/`X-Enterprise-Id`/`X-Tenant-Id`/`X-Department-Info`/`X-Domain` 等）；不发送 `X-Machine-ID`/`X-Session-ID`；对话接口另带桌面端 IDE/agent 头与环境追踪头（均由插件派生，不读取任何客户端入站头）。
- **账号池调度**：
  - 健康过滤：启用、未冷却、未 `auth_expired`、余额 >0、区服/模型白名单/已同步模型匹配、排除已尝试；
  - 排序：优先级 → 剩余额度 → LRU → 实时压力（在途请求/近期 429）→ 绑定负载；防撞号（`lastPickedAt`）；账号级 `maxConcurrency`/`rpm` 字段当前**未强制**（见已知限制）；
  - 会话亲和：`租户（Key 记录 id）+ 会话哈希 + model` 绑定账号，持久化在 `bindings.json`，TTL 30 天；绑定账号不可用则解绑重绑；60 秒内同会话同模型最多切换 3 次（超过 429）；
  - 错误分类与冷却：WorkBuddy 业务码 `11128`（内容审核/渠道校验，不换号/不冷却）、`6004`（quota_window，限流窗口，解析重置墙钟做冷却）、`14018`/HTTP 402（quota）、`11140`（restricted，换号 + 长冷却）、HTTP 401（auth，置 `authExpired` + 冷却）、429/5xx、网络层、未知码（不猜测）；支持 `Retry-After`；换号耗尽按末次类别映射（14018→402、6004→429、11140→402、裸 429→429、auth→502）；
  - 状态计算与脱敏视图。
- **对外 API Key**：生成（`wbk_` + 256bit 随机）、列表、轮换、删除、查看（`POST /keys/:id/reveal`，需 `{confirm:true}`，仅管理通道可达）；明文经凭据加密密钥加密落盘（与账号登录态同一机制），可随时查看并复制；存量旧版 Key（仅哈希）查看时引导轮换；Key 最近使用时间在请求进入时更新（按 Key 节流落盘）。
- **OpenAI 兼容网关数据面**（`src/gateway.js`，经宿主 `/plugin-http/workbuddy-adapter/*` + `handleHttp`）：
  - 鉴权 fail-closed（缺失/无效/停用/已删除统一 401 同一文案；存储异常 503；鉴权先于请求体读取）；
  - `GET /v1/models` 聚合可用模型；`POST /v1/chat/completions` 请求校验（4 MiB 插件侧上限、消息形状、图片拒绝、原型污染键、嵌套深度上限、会话标识限长 128）；
  - 执行循环：`selectAccount → 上游流式 → 记账（锁内读-改-写）→ 换号`，输出后不重放；输出前收到流内错误帧与 HTTP 层同路径分类换号/映射，输出后才写单帧错误；上游只收 `stream:true`，非流式由网关聚合；SSE 转换（`delta/message` 兼容、工具调用纯增量 + 累计快照双模式、`reasoning_content`/`refusal`、finish_reason 归一、`[DONE]` 恰好一次、空流不伪造成功、上游 `error:null` 不当错误、流内错误帧插件自建、CRLF 行尾归一）；
  - 客户端断开经 `request.signal` 全链路取消上游并释放资源；
  - 每请求一条脱敏取证日志（`requestId`、方法、路径、结果类别、状态、尝试数、上游调用数、耗时；不含 Key/账号标识/消息内容；经 `log.write` 走插件日志轮转；按「插件 + 结果类别」5 秒节流聚合，窗口内以 `suppressed` 计数）。
- **资源同步辅助**（v0.2.1）：`GET /models-sync` 只读返回 `{known, available}`（known=所有未删除账号含停用/登录过期/冷却中的已同步模型并集；available=当前可用账号支持模型；均去重按 ID 排序）；状态卡「同步到 Subdeck 资源」折叠区展示两组清单、粘贴 Subdeck 资源当前模型行计算差异（缺失/多余/一致，只在本页比较不保存）、一键复制建议写入清单（每行一个模型 ID）；插件不读写 Subdeck 资源，权限集合不变。
- **UI**：账号池（筛选/搜索/刷新/编辑/重置状态/删除/添加账号 OAuth 与导入）、对外 API Key（「OpenAI 兼容入口」状态卡：入口状态/可用账号数/可复制 Base URL/提示；生成/轮换/删除/查看/复制）、调度与会话（配置摘要、调度规则说明、绑定列表与清空）；深浅色、390px 响应式、四态、无第二套壳层、无外部存储/token 落盘；iframe 握手按宿主契约（`load` 后带 `nonce` 的 `ready` → `init` 下发 `sessionKey` → 带 `nonce+sessionKey` 的 `token-request`）。

## 依赖平台待接入（仍保留）

| 能力 | 当前状态 | 接入点 |
| --- | --- | --- |
| `X-Device-Token`（Turing SDK） | 不可用（依赖桌面端原生 SDK），当前优雅省略该头 | `src/upstream.js` |
| 国际版新账号自动注册/补地区/激活 Trial | 未实现（panel 有 `/console/login/account`、`/auth/realms/copilot/overseas/user/register` 等链路） | 待真实国际账号验证后补齐 |
| 自动签到/成长任务 | 不做 | — |

## 权限

| 权限 | 用途 |
| --- | --- |
| `publicHttp: true` | 经宿主公共路由 `/plugin-http/workbuddy-adapter/*` 对外提供 OpenAI 兼容网关（安装/升级时管理员需逐项确认「公共 HTTP 路由」权限项） |
| `network`: `copilot.tencent.com`、`*.codebuddy.cn`、`*.workbuddy.cn`、`*.workbuddy.ai`、`*.codebuddy.ai` | OAuth/Token 刷新/模型/额度/对话上游 |
| `allowPrivateNetwork: false` | 仅访问公网 WorkBuddy/CodeBuddy 域名 |
| `config.read` / `http.request` / `log.write` | 读取全局配置、上游调用（流式出站 `host.http.stream` 沿用 `http.request` 权限）、写插件日志 |

不申请 `storage.kv`：账号/密钥/绑定全部落在插件数据目录的原子 JSON 文件中（备份随 `plugins-data/`，日志脱敏由宿主统一处理）。

## 配置项

| key | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `credentialKey` | password | 必填 | 加密账号登录态与对外 API Key 明文的主密钥（建议 ≥16 位随机值）；更换后已有账号需重新导入/授权、Key 明文需轮换 |
| `defaultRealm` | select | `cn` | 默认区服：`cn` 国内版 / `global` 国际版 |
| `cnBackend` | url | `https://www.workbuddy.cn` | 国内版上游地址（须在白名单内） |
| `globalBackend` | url | `https://www.workbuddy.ai` | 国际版上游地址（须在白名单内） |
| `sessionAffinity` | boolean | `true` | 启用会话亲和（`x-session-id` → `prompt_cache_key` 回退） |
| `autoSwitchOn429` | boolean | `true` | 账号出错时在输出前自动换号（仅输出前生效；输出后不重放） |
| `maxAccountsPerRequest` | number | `3` | 单请求最多尝试账号数（1–10） |
| `defaultCooldownSeconds` | number | `300` | 额度类冷却默认秒数（10–86400） |
| `publicBaseUrlOverride` | url | 空 | 经反向代理对外暴露网关时填写完整 Base URL（如 `https://域名/前缀/workbuddy-adapter/v1`）；未填写时按页面访问地址推算，仅影响展示 |

## 风险与用户须知（请知情后使用）

- **账号风控与上游服务条款**：插件以桌面端/CLI 身份画像调用 WorkBuddy 非公开接口，账号池转 API 属上游服务条款灰色地带；封号/限流风险由账号持有者承担。默认对极小范围客户端系统提示词指纹做精确剥离（仅限已知会导致上游 400 的前缀，不重写其他消息内容），不新增伪装身份。
- **Key 保管与泄露面**：本期不做按 Key 的用量账本、配额或速率限制；Key 泄露即账号池额度可被他人消耗。请妥善保管 `wbk_` Key，泄露时立即在「对外 API Key」页轮换或删除。宿主限流（每插件 600/分钟、并发 8）兜底。**v0.2.1 起 Key 明文加密落盘可恢复**：数据目录单独泄露不能恢复 Key（需凭据加密密钥），但完整宿主备份（含 `subdeck.db`、`secret.key`、`plugins-data/`）与凭据加密密钥持有者可恢复 Key 明文——**凭据加密密钥的保管等同于 Key 与账号登录态的保管**，建议 ≥16 位随机值；更换凭据加密密钥后所有 Key 明文不可重看（需轮换）。复制 Key 后请妥善保管剪贴板。
- **内容与日志**：请求内容（messages）不落盘、不入日志；对外错误与 SSE 错误帧只含固定文案与 code；Key 与账号登录态不进入日志、错误帧、页面。
- **长请求建议用流式**：非流式请求需等上游完整返回，受宿主响应首包 60 秒与空闲 120 秒约束，长推理可能超时；建议客户端使用流式。
- **双计费提示**：上游 5xx 与流中错误在输出前可能在尝试上限内换号重试（单请求最多尝试 `maxAccountsPerRequest` 个账号），上游侧可能对已受理请求计费；输出后绝不重放。
- **真实协议保真度**：上游 `/v2/chat/completions` 协议按公开参考实现交叉研究实现（路径与业务码集中常量、未知码如实上报）；**真实上游帧保真度、流式经反向代理是否被缓冲，均未经真实账号验证**；首个真实请求前建议先用非流式小流量请求试用。
- **未启用字段**：账号级 `maxConcurrency`、`rpm` 可在账号编辑中填写并展示，但 **未强制生效**（单账号并发由宿主每插件并发 8 限制）。
- **升级提示（0.2.1）**：权限集合不变（无需重新逐项确认）、`dataVersion` 不变（无数据迁移）；升级前创建的存量 Key 查看时提示「创建于旧版，明文不可恢复」，轮换后即可随时查看；回滚到 0.2.0 后 Key 鉴权不受影响（旧版忽略密文字段），但密文仍留在数据目录——如需彻底消除明文可恢复性，回滚后删除并重建 Key。
- **自动签到**：维持不做——模拟每日任务类行为的风控与上游服务条款风险高，不纳入。
- **登录失效需手动处理**：上游对话返回 401 或流内 auth 类错误时，账号被置为「需重新授权」（`authExpired:true`）并冷却；插件**不做**「401 触发一次 token 刷新重试」。解除方式：重新 OAuth 授权 / 重新导入登录态，或在账号池点击「重置状态」（`reset-state`，清除冷却与 `authExpired`）。
- **操作风险**：若直接用面板原生 API 修改客户端，请确保提交完整客户端字段（面板 update 为整体替换语义）；通过本插件编辑客户端已做完整字段提交。

## 数据文件（`PLUGIN_DATA_DIR`）

- `meta.json`：加密盐（非敏感）
- `accounts.json`：账号元数据 + `authCipher`（密文凭据）
- `api-keys.json`：对外 API Key 哈希、前缀与明文密文（`keyCipher`，凭据加密密钥派生 AES-256-GCM）
- `bindings.json`：会话亲和绑定与切换事件（会话标识只存哈希，不存原文）

OAuth 待完成会话仅保存在进程内存（TTL 10 分钟），不落盘。

## 插件 API（`/plugin-api/workbuddy-adapter/*`）

- `GET /meta`
- `GET /accounts`（`realm`/`status`/`q`）
- `POST /accounts/import`、`PUT /accounts/:id`、`DELETE /accounts/:id`
- `POST /accounts/:id/refresh`、`POST /accounts/:id/reset-state`
- `POST /keys/:id/reveal`（查看 Key 明文，需 `{confirm:true}`；仅管理通道）、`GET /models-sync`（只读模型并集）
- `POST /accounts/oauth/start`（`realm: cn|global`）、`GET /accounts/oauth/:loginId`（轮询 pending/ready/error）、`POST /accounts/oauth/:loginId/commit`、`DELETE /accounts/oauth/:loginId`
- `GET/POST /keys`、`POST /keys/:id/rotate`、`DELETE /keys/:id`
- `GET/DELETE /bindings`

公共网关入口：`/plugin-http/workbuddy-adapter/v1/models`、`/plugin-http/workbuddy-adapter/v1/chat/completions`（经宿主 `handleHttp` 流式通道，不受 `/plugin-api` 1 MiB/30 秒限制）。

## 开发与测试

```bash
cd plugins/workbuddy-adapter
npm test

# 仓库根
npm run validate
npm run check
```

测试全部使用临时数据目录与模拟宿主/模拟上游（含 SSE 脚本 DSL、错误包络三形态、`host.http.stream` 假实现与取消信号），不需要真实 WorkBuddy 登录态与外网。

## 版本与回滚

- `version: 0.2.1`，兼容 `subdeck >=4.25.0`（宿主公共路由自 4.25.0 提供；4.25.0 起的公共路由加固在后续 4.26.x 未变更，故维持 4.25.0），`dataVersion: 1`（无数据迁移；新字段带默认值读取）。
- **升级提示**：新增 `permissions.publicHttp` 会触发管理员逐项权限确认（自动更新在 `publicHttpAdded` 时阻断，需手动确认）。
- **Key 查看的安全边界**：v0.2.1 起 Key 明文经 credentialKey 派生加密落盘，列表「查看」可随时复制；真正的边界是宿主短期插件 token 与管理员会话，UI 确认弹窗只是防误触不是安全边界。复制后请妥善保管剪贴板；数据目录单独泄露仍不可恢复 Key（credentialKey 不在数据目录），完整备份可恢复。
- **回滚**：停用插件 → 公共路由随之 503/404，不影响 Subdeck 本体订阅与 AI 网关；卸载（输入插件名确认）默认保留插件数据目录（账号加密数据、Key 哈希、绑定），删除数据需确认；已被外部客户端使用的 Key 在停用/卸载后收到 503/404，需自行更新客户端配置；代码回滚 = 回退本任务 commit，`dataVersion` 未变无数据降级问题。
- 公开仓库前需脱敏：不保留真实域名、IP、账号标识与凭据。
