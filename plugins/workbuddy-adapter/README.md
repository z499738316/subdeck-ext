# WorkBuddy 适配器（`workbuddy-adapter`）

Subdeck L2 插件（`type: ai-adapter`，`apiVersion: host.v1`，当前 `0.3.3`）：把若干 WorkBuddy 账号池化成一个 **OpenAI 兼容网关**（`/plugin-http/workbuddy-adapter/v1`），包含账号池、登录态加密存储、OAuth/导入、Token 刷新、积分/模型同步（后台自动刷新与积分到期明细）、调度/冷却/会话绑定、对外 API Key、OpenAI Chat/Models 数据面（流式与非流式，**v0.3.0 起支持图片输入**）、**每日自动签到（v0.2.4 起）**与 UI。

## 对外使用（OpenAI 兼容网关）

- **Base URL**：`https://<Subdeck 对外地址>/plugin-http/workbuddy-adapter/v1`；经反向代理对外暴露时可在插件配置「对外 Base URL（可选）」填写完整 Base URL（只影响页面展示）。
- **接口**：仅 `GET /v1/models` 与 `POST /v1/chat/completions`（含 `stream: true`）；不实现 Anthropic Messages 或 OpenAI Responses；v0.3.0 起支持图片输入（`user` 消息 `content` 数组中的 `image_url` 段；详见下文「图片输入（v0.3.0）」；其余非文本内容段返回 400）；`n` 仅支持 1。
- **鉴权**：插件签发的 `wbk_` API Key，经 `Authorization: Bearer <Key>` 或 `X-API-Key: <Key>` 传入（两者并存以 `Authorization` 为准）；Key 明文经凭据加密密钥加密保存，可在列表「查看」随时查看并复制（需确认）；更换凭据加密密钥后不可恢复，需轮换。Subdeck 管理令牌（`pat_`）会被宿主直接 401 拒绝，不会到达插件。
- **模型**：模型 ID 原样透传、无区服前缀（国内/国际账号同池）；`/v1/models` 只列出当前有可用账号支持的模型（去重并按 ID 排序）；已知支持图片的模型额外返回 `supports_images: true` 与 `modalities: {input:["text","image"]}`（模型目录未声明时不输出，不编造能力）。
- **响应格式**：非流式为标准 `chat.completion`（含 `usage`，上游未提供时为 0）；流式为 `chat.completion.chunk` SSE 帧，最后 `data: [DONE]`。上游推理内容透传为兼容字段 `reasoning_content`；工具调用在 `message.tool_calls` / 流式 `delta.tool_calls` 中完整给出（参数为合法 JSON）。
- **自动换号**：账号被限流、额度不足或登录失效时，在向客户端输出有效内容**之前**自动换下一个账号重试（单请求最多尝试 `maxAccountsPerRequest` 个账号）；**已开始输出后出错只返回一帧错误并结束，不换号、不重放、不写 `[DONE]`**。
- **会话亲和**：同一 Key + 同一模型下，按请求头 `x-session-id` 识别会话并尽量固定账号；没有该请求头时用请求体的 `prompt_cache_key`；两者都没有则按普通调度，不做绑定。
- **取消**：客户端断开后插件取消上游请求、释放资源，账号按「部分输出 / 客户端取消」如实登记（不冷却、不计错）。

### 错误码表

所有错误为 OpenAI 形状 `{"error":{"message","type","param","code"}}`，`message` 为固定安全文案（不含上游原始错误正文、业务码细节、账号信息、上游地址）。

| 触发条件 | 状态码 | `code` |
| --- | --- | --- |
| 缺少 / 无效 / 已停用 / 已删除 Key | 401 | `invalid_api_key` |
| 请求体不合法（非 JSON、缺 model、messages 非法、图片格式/地址/数量超限、其他非文本内容段、超 4 MiB 等） | 400 | `invalid_request_error` |
| 当前模型不支持图片输入（账号模型目录明确声明 `supportsImages:false`）或上游拒绝图片（11133 / 11135 / 图片格式数据错误） | 400 | `invalid_request_error` |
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
- **模型与额度**：刷新 `/v2/enterprises/{personal|enterpriseId}/models`（兼容 `models[]` 与 `agents[].models`）与 `/v2/billing/meter/get-user-resource`（credits 包 `CapacitySize` / `CycleCapacityRemain` 汇总）；单字段失败返回告警，不丢另一项成功结果。模型目录同时保留上游 `supportsImages` 布尔值到账号模型条目（`supportsImages`），供图片请求筛选账号与 `/v1/models` 能力透出。**积分到期（v0.3.2）**：余额查询同时保留各积分包到期明细——账号视图/落盘 `quota` 新增 `expiresAt`（剩余积分中最早到期时间）与 `packages`（`{name,total,remain,expiresAt}`，仅保留 `remain>0`，按到期升序、最多 20 个；到期时间优先 `ExpiredTime`、其次 `CycleEndTime`（按北京时间 UTC+8 解析）、最后回退 `DeductionEndTime`）；不保存 AccountId/Uin 等账号标识。UI 积分列列出各到期日及对应剩余积分（同到期日合并），悬停显示各积分包名称/余量/到期时间。**刷新入口（v0.2.9，v0.3.1 起后台定时）**：页头「刷新」逐个刷新全部账号的模型与积分（并发上限 2，单账号失败不阻塞其他账号并逐个汇总）；添加账号（OAuth 授权 / 导入登录态）成功后自动刷新该账号（失败不影响账号加入，仅提示告警）；**插件进程内按「自动刷新间隔」后台定时刷新启用且未登录失效账号的模型与积分（页面关闭/从未打开也持续运行；账号并发上限 2，单账号失败只记告警不阻断其他账号；`off` 关闭；停用插件后停止）**；页面打开或回到前台时若数据已过期会追加一次静默刷新，页面可见期间按间隔同步后台刷新后的最新状态；账号行内「刷新」保持单账号同步刷新。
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
  - `GET /v1/models` 聚合可用模型（已知视觉模型带 `supports_images` / `modalities`）；`POST /v1/chat/completions` 请求校验（4 MiB 插件侧上限、消息形状、图片输入白名单校验、原型污染键、嵌套深度上限、会话标识限长 128）；
  - 执行循环：`selectAccount → 上游流式 → 记账（锁内读-改-写）→ 换号`，输出后不重放；输出前收到流内错误帧与 HTTP 层同路径分类换号/映射，输出后才写单帧错误；上游只收 `stream:true`，非流式由网关聚合；SSE 转换（`delta/message` 兼容、工具调用纯增量 + 累计快照双模式、`reasoning_content`/`refusal`、finish_reason 归一、`[DONE]` 恰好一次、空流不伪造成功、上游 `error:null` 不当错误、流内错误帧插件自建、CRLF 行尾归一）；
  - 客户端断开经 `request.signal` 全链路取消上游并释放资源；
  - 每请求一条脱敏取证日志（`requestId`、方法、路径、结果类别、状态、尝试数、上游调用数、耗时；不含 Key/账号标识/消息内容；经 `log.write` 走插件日志轮转；按「插件 + 结果类别」5 秒节流聚合，窗口内以 `suppressed` 计数）。
- **资源同步辅助**（v0.2.1）：`GET /models-sync` 只读返回 `{known, available}`（known=所有未删除账号含停用/登录过期/冷却中的已同步模型并集；available=当前可用账号支持模型；均去重按 ID 排序）；状态卡「同步到 Subdeck 资源」折叠区展示两组清单、粘贴 Subdeck 资源当前模型行计算差异（缺失/多余/一致，只在本页比较不保存）、一键复制建议写入清单（每行一个模型 ID）；插件不读写 Subdeck 资源，权限集合不变。
- **每日自动签到（v0.2.4）**：北京时间 08:00–10:00 窗口内每个启用的个人账号在一个随机时刻自动签到；账号间串行、相邻间隔 2–5 秒；每账号每天自动至多 2 次、不跨日；页面「立即签到」「全部签到」与自动签到开关；详见下文「每日签到」。
- **UI**：账号池（筛选/搜索/页头刷新全部账号/行内刷新/编辑/重置状态/删除/添加账号 OAuth 与导入（成功后自动刷新模型与积分）；**账号名内联备注：有备注显示「名称（备注）」，无备注不显示括号、不再单独占行**；页面可见时按配置间隔同步后台刷新后的积分与模型；积分列显示剩余积分、各积分包到期日与剩余（悬停查看积分包明细）；账号行签到状态与「立即签到」；工具栏「全部签到」）、对外 API Key（「OpenAI 兼容入口」状态卡：入口状态/可用账号数/可复制 Base URL/提示；生成/轮换/删除/查看/复制）、调度与会话（配置摘要与自动签到开关、调度规则说明、绑定列表与清空）；深浅色、390px 响应式、四态、无第二套壳层、无外部存储/token 落盘；iframe 握手按宿主契约（`load` 后带 `nonce` 的 `ready` → `init` 下发 `sessionKey` → 带 `nonce+sessionKey` 的 `token-request`）。

## 图片输入（v0.3.0）

OpenAI Chat Completions 多模态请求：`user` 消息的 `content` 可以是 `text` 与 `image_url` 段的数组（其他 role 仍只接受字符串或文本段）。

- **可接受形态**：
  - `{"type":"image_url","image_url":{"url":"...","detail":"auto|low|high"}}`（`detail` 可省略；未知字段丢弃）；
  - OpenAI 字符串简写 `{"type":"image_url","image_url":"..."}` 自动归一化为对象形态 `{"url":"..."}`（实测上游只认对象形态，字符串会 400 `code=11101`）。
- **地址白名单**：
  - `data:image/(png|jpeg|jpg|webp|gif);base64,<base64>`（标准 base64，非空，非法字符/长度拒绝）；
  - `https://<公网主机>/...`（禁止 URL 内账号密码；拒绝 `localhost`、回环/私网/链路本地 IPv4/IPv6 字面量等本机与内网目标）。
- **上限**：单请求最多 `8` 张图片；单张图片地址字符串（含 data URL）≤ `2 MiB`；请求体总计仍受 `4 MiB` 上限约束。
- **拒绝**：图片出现在 `system` / `assistant` / `tool` 消息、非法 `image_url`、非白名单协议、非法 `detail`、超数量/超长度、`input_audio`/`file` 等其他内容段均返回 400 `invalid_request_error`（零出站，文案固定）。
- **模型能力筛选**：账号模型目录保留上游 `supportsImages`（`true`/`false`/缺失=未知）。带图请求只跳过明确 `supportsImages:false` 的账号，未知能力（旧缓存）仍尝试上游；若支持该模型的账号全部明确不支持 → 直接 400「当前模型不支持图片输入」（零出站、不冷却）。
- **上游图片错误**：上游 `11133`（带图时的模型参数非法）、`11135`（图片数据非法）、`11101` 且文案为 `invalid image_url content` / `invalid_image_data` / `replace the image` 归为客户端错误 → 对外 400「图片输入被上游拒绝（模型不支持图片或图片数据无效）」，不换号、不冷却、不计账号错误；不带图的 `11133` 仍按普通请求参数错误处理。
- **验证**：已用真实 WorkBuddy 账号验证 `image_url` 对象形态（`data:image/png;base64,...`）在 `glm-5.3-flash`（模型目录 `supportsImages:true`）上被上游接受并正确识图；图片不落盘、不入日志，仅按白名单重建后转发上游。
- **调度/浏览器兼容**：Subdeck 的 Anthropic→OpenAI 转换会把 `tool_result` / `user` 中的 `image` 转为 `image_url` 段；Claude Code 读取截图产生的历史图片可直接走本插件（模型需支持图片）。

## 每日签到（v0.2.4）

每个 WorkBuddy 个人账号每天可在上游签到领取积分（数额由上游返回，插件不写死）。插件内置每日自动签到，并提供手动入口与状态展示。

**调度**

- **窗口与随机时刻**：北京时间（固定 UTC+8，与容器时区无关）每天 `[08:00, 10:00)`。每个符合条件的账号在窗口内有一个独立随机触发时刻，当天落盘后不再重新随机；重启、重载配置都不改变它。
- **对象**：已启用、非企业账号（企业标识为空）、未处于「需重新授权」的账号。企业账号、登录失效账号、停用账号不发起任何签到请求（含状态查询），账号行如实标注原因。
- **串行与间隔**：全池同一时刻至多一个签到流程在途，相邻两个流程随机间隔 2–5 秒；同一账号任意两次流程间隔至少 2 秒（自动、手动、「全部签到」、重试共用同一把锁与同一时间基准）。
- **每日限次**：每账号每天自动至多 2 次。只有瞬时类失败（网络错误 / 超时 / HTTP 5xx / 429 / 业务码 10001 的瞬时形态 / 状态查询失败）会在退避后重试一次；退避取上游 `Retry-After`（夹到 60–180 秒）或默认 60–180 秒随机，`0`、负数、非法值一律走默认退避，绝不立即重试。已签到、无资格、活动结束、企业拒绝、结果未确认、登录失效、未知业务码等业务类结果当天不再重试。次日重新计数。
- **不跨日**：重试可以晚于 10:00，但不跨北京时间日界；错过窗口（停机跨窗）不补签，次日正常。窗口之外不发起任何自动签到请求（状态查询也算）。
- **先落账再发请求**：每个流程开始前先把当日尝试记录写入 `checkin-records.json`，写失败就不发请求。若进程在请求已发出、结果尚未落账时被终止，该账号当天显示「结果未确认」且不再自动发起，次日恢复。
- **重启恢复**：窗口内重启或重新打开开关时，随机时刻未到的账号按原时刻执行；时刻已过且当天未尝试的补跑一次；瞬时失败且次数未用尽的续试；已有结果或未确认的不再发。窗口结束后才恢复则当天零请求。
- **单次流程**：状态查询 →（未签则）领取 →（仅业务码 10001 的多义形态、或 2xx 但响应无法解析时）回读一次状态；每个流程对签到端点至多 3 个请求，单请求超时 5 秒（同步单账号接口最坏情况 = 签到前刷新 + 状态 + 领取 + 回读 + 余额同步共 5 个请求，25 秒，落在管理通道 30 秒时限内）。请求头与对话、余额查询使用的身份画像完全一致，**不新增任何头**。
- **余额同步**：签到成功后对该账号做一次余额查询，让「剩余积分」及时更新；余额查询失败只记一条告警，不改变签到结果。
- **开关**：`autoCheckinEnabled`，默认开启。在页面「调度与会话 → 调度配置 → 自动签到」切换，即时生效、无需重启：关闭后尚未触发的当天排期取消、零自动请求（进行中的流程会完成并记录），手动签到不受影响。它只保存在插件数据目录，不是宿主配置项。

**业务码处理**（领取响应才是权威结果；状态查询的「今日已签」只用来省一次领取请求）

| 上游情形 | 归类 | 当天后续 | 页面 |
| --- | --- | --- | --- |
| 状态查询 `active=false`，或该区服没有此活动端点（404） | 活动未开放 | 当天不再自动发；手动可重查一次 | 「活动未开放」，不计失败 |
| 状态查询 `today_checked_in=true` | 已签（仅作短路） | 不发领取 | 「已签到」 |
| 领取 HTTP 2xx、`code=0` | 成功 | 不再发；触发一次余额同步 | 「已签到 +N」；`credit_delayed=true` 显示「已签到 · 待入账」 |
| 领取 `code=1001` | 已签（完成态，非失败） | 不再发 | 「已签到」 |
| 领取 `code=1002` | 无领取资格 | 不重试 | 「无领取资格」 |
| 领取 `code=1003` | 活动已结束 | 当天停发 | 「活动已结束」 |
| 领取 `code=10001` + HTTP 400 + 企业拒绝文案 | 不支持 | 当天停发 | 「企业账号不支持」 |
| 领取 `code=10001` + HTTP 5xx | 瞬时 | 退避后可重试一次 | 「失败 · 稍后自动重试」 |
| 领取 `code=10001` + 其它 | 回读状态：已签为真 → 已签；否则未确认 | 未确认 → 当天不再自动发 | 「结果未确认」 |
| 领取 `code=14001` | 失败（额度类） | 不重试；不触发网关额度冷却 | 「失败 · 业务码 14001」 |
| HTTP 401，或登录类业务码 / 文案 | 需重新授权 | 该账号自动签到停发 | 「需重新授权」 |
| 裸 HTTP 403（无登录类业务码） | 受限类失败 | 记当天失败、当天停发；不置「需重新授权」、不加网关冷却 | 「失败 · 受限」 |
| HTTP 429 | 限流 | 按 `Retry-After`（缺失则默认退避）后可重试一次；不触发网关限流冷却 | 「失败 · 被限流」 |
| 网络错误 / 超时 / HTTP 5xx | 瞬时 | 退避后可重试一次 | 「失败 · 稍后自动重试」 |
| 其它未列业务码（如 10000、41000、40901、11140、11–128） | 未知 | 不重试、不猜测 | 「失败 · 业务码 X」；11140 额外醒目提示「账号受限」 |

两条硬规则：**任何情况下都不会仅凭 `code=10001` 或 `code=14001` 记为已签到**（10001 必须结合 HTTP 状态、文案或回读状态判定；14001 在官方错误码里是额度用完，不是已签）；到账积分优先取本次响应的 `credit`，为 0 或缺失时取 `daily_credit + bonus_credit`，都没有则只显示「已签到」、积分为空，不写死 100。

**手动入口**

- 账号行「立即签到」：同步执行一次签到流程并返回结果。账号不存在 404；企业账号 400「企业账号不支持签到」；登录失效 409「账号需重新授权后才能签到」；已停用 409；当天已是成功 / 已签 / 无资格 / 活动结束 / 企业拒绝时直接 200 返回现状、不发请求；同一账号已有流程在途 409；距上次流程不足 2 秒 409。每账号每天手动至多 6 次（与自动的 2 次分开计数），超出返回 429「已达今日手动签到次数上限」。
- 工具栏「全部签到」：对全部符合条件的启用账号串行签到（间隔 2–5 秒），当天已签到或已是终态的账号跳过、不发请求；受理即返回，后台执行，刷新页面后仍能看到进行中与汇总（成功 / 已签 / 跳过 / 失败）。进行中再次调用 409；不受自动签到开关影响。
- 删除账号会一并取消其当天排期并删除签到记录。

**登录失效口径**（与对话接口一致）：签到上游返回 HTTP 401 或登录类业务码 / 文案时，账号置「需重新授权」并冷却 300 秒，该账号自动签到停发；签到前访问令牌临期时按「刷新账号信息」的同一口径先刷新一次。插件不做「401 → 刷新 → 重试」。恢复方式：重新 OAuth 授权 / 重新导入登录态，或在账号池点「重置状态」；恢复后自动签到**从下一个窗口起**恢复（当天不自动补发，可手动）。

**调度隔离**：签到不改变网关的调度、冷却、错误计数、请求统计、会话绑定与账号排序；签到遇到业务码 14001、429、裸 403 都不会触发网关的额度或限流冷却。签到结果只存在于签到记录与账号视图的 `checkin` 字段中。

**已知限制**：签到前若发生令牌刷新，刷新令牌会被上游轮换；进程若恰好在「上游刷新成功」与「新令牌落盘」之间被终止，该账号需要重新授权或重新导入（窗口极小，与手动「刷新账号信息」的既有风险相同）。国际版活动是否开放由上游动态决定，`active=false` 是常态而非故障。

## 依赖平台待接入（仍保留）

| 能力 | 当前状态 | 接入点 |
| --- | --- | --- |
| `X-Device-Token`（Turing SDK） | 不可用（依赖桌面端原生 SDK），当前优雅省略该头 | `src/upstream.js` |
| 国际版新账号自动注册/补地区/激活 Trial | 未实现（panel 有 `/console/login/account`、`/auth/realms/copilot/overseas/user/register` 等链路） | 待真实国际账号验证后补齐 |
| 成长任务 / 活动任务 / 活跃上报 | 暂缓；本期只做每日签到（见「每日签到」） | — |

**关于自动签到的口径变更（0.2.4）**：0.2.3 及之前的版本暂缓内置自动签到；自 0.2.4 起翻案——用户是账号持有者，对「模拟每日任务类行为」的风控与上游条款风险已知情并决定承担。插件把缓解措施做进默认行为（随机错开、串行间隔、每日限次、不跨日、活动结束即停、一键可关），风险告知与灰度建议见「风险与用户须知」。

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
| `autoRefresh` | select | `300` | 插件后台自动刷新间隔：`off`（关闭）/`60`/`300`/`900` 秒；插件进程按此间隔刷新启用且未登录失效账号的模型与积分（**页面关闭/未打开也生效**），页面侧只同步状态 |
| `publicBaseUrlOverride` | url | 空 | 经反向代理对外暴露网关时填写完整 Base URL（如 `https://域名/前缀/workbuddy-adapter/v1`）；未填写时按页面访问地址推算，仅影响展示 |

自动签到开关 `autoCheckinEnabled`（默认开启）**不是**宿主配置项：它只保存在插件数据目录的 `checkin-settings.json`，由页面「调度与会话 → 调度配置 → 自动签到」切换（唯一事实来源，即时生效、无需重启），不在上表中，也不要写进宿主配置。

## 风险与用户须知（请知情后使用）

- **账号风控与上游服务条款**：插件以桌面端/CLI 身份画像调用 WorkBuddy 非公开接口，账号池转 API 属上游服务条款灰色地带；封号/限流风险由账号持有者承担。默认对极小范围客户端系统提示词指纹做精确剥离（仅限已知会导致上游 400 的前缀，不重写其他消息内容）：system/developer 文本按 `\n\n` 分块，任一块以 `You are Claude Code`、`You are a Claude agent,`、`x-anthropic-billing-header:` 开头即整条移除并回退默认系统提示词（v0.2.7 起覆盖多块 system），不新增伪装身份。
- **Key 保管与泄露面**：本期不做按 Key 的用量账本、配额或速率限制；Key 泄露即账号池额度可被他人消耗。请妥善保管 `wbk_` Key，泄露时立即在「对外 API Key」页轮换或删除。宿主限流（每插件 600/分钟、并发 8）兜底。**v0.2.1 起 Key 明文加密落盘可恢复**：数据目录单独泄露不能恢复 Key（需凭据加密密钥），但完整宿主备份（含 `subdeck.db`、`secret.key`、`plugins-data/`）与凭据加密密钥持有者可恢复 Key 明文——**凭据加密密钥的保管等同于 Key 与账号登录态的保管**，建议 ≥16 位随机值；更换凭据加密密钥后所有 Key 明文不可重看（需轮换）。复制 Key 后请妥善保管剪贴板。
- **内容与日志**：请求内容（messages，含图片数据/URL）不落盘、不入日志；对外错误与 SSE 错误帧只含固定文案与 code；Key 与账号登录态不进入日志、错误帧、页面。图片段经白名单重建后转发上游（不缓存）；仅允许 `data:image/...;base64` 与 https 公网 URL，拒绝本机/内网字面量与带凭据 URL。
- **长请求建议用流式**：非流式请求需等上游完整返回，受宿主响应首包 60 秒与空闲 120 秒约束，长推理可能超时；建议客户端使用流式。
- **双计费提示**：上游 5xx 与流中错误在输出前可能在尝试上限内换号重试（单请求最多尝试 `maxAccountsPerRequest` 个账号），上游侧可能对已受理请求计费；输出后绝不重放。
- **真实协议保真度**：上游 `/v2/chat/completions` 协议按公开参考实现交叉研究实现（路径与业务码集中常量、未知码如实上报）；**真实上游帧保真度、流式经反向代理是否被缓冲，均未经真实账号验证**；首个真实请求前建议先用非流式小流量请求试用。
- **未启用字段**：账号级 `maxConcurrency`、`rpm` 可在账号编辑中填写并展示，但 **未强制生效**（单账号并发由宿主每插件并发 8 限制）。
- **升级提示（0.2.1）**：权限集合不变（无需重新逐项确认）、`dataVersion` 不变（无数据迁移）；升级前创建的存量 Key 查看时提示「创建于旧版，明文不可恢复」，轮换后即可随时查看；回滚到 0.2.0 后 Key 鉴权不受影响（旧版忽略密文字段），但密文仍留在数据目录——如需彻底消除明文可恢复性，回滚后删除并重建 Key。
- **自动签到（0.2.4 起）——请知情后使用**：每日签到功能会**模拟每日任务类行为**调用 WorkBuddy 的签到接口。窗口内的随机时刻**只是一种调度方式，不代表上游对自动化行为的授权，也不保证账号免于风控**；请求不携带官方桌面端的设备令牌（`X-Device-Token`，容器内无法获得），身份画像与对话请求完全一致（不新增头、不新增伪装）。
  - 默认缓解：每账号每天在窗口内只触发一次、账号间串行且随机间隔 2–5 秒、每账号每天自动至多 2 次（仅网络 / 超时 / 5xx / 429 这类瞬时失败才退避重试一次）、不跨日补签、活动结束或未开放当天即停、登录失效与受限类结果当天即停。
  - **灰度观察建议**：先让 1–2 个账号开启，观察 1–2 周。出现以下任一迹象时**立即在页面关闭自动签到**（即时生效，不必回滚）：账号行出现「业务码 11140 · 账号受限」或渠道拦截类业务码、裸 HTTP 403（「失败 · 受限」）增多、同一账号在网关侧的风控类冷却变多。
  - 本期对处于网关风控类冷却中的账号不做额外的签到过滤（仍参与自动签到），列入观察项。
- **登录失效需手动处理**：上游对话返回 401 或流内 auth 类错误时，账号被置为「需重新授权」（`authExpired:true`）并冷却；插件**不做**「401 触发一次 token 刷新重试」。解除方式：重新 OAuth 授权 / 重新导入登录态，或在账号池点击「重置状态」（`reset-state`，清除冷却与 `authExpired`）。
- **操作风险**：若直接用面板原生 API 修改客户端，请确保提交完整客户端字段（面板 update 为整体替换语义）；通过本插件编辑客户端已做完整字段提交。

## 数据文件（`PLUGIN_DATA_DIR`）

- `meta.json`：加密盐（非敏感）
- `accounts.json`：账号元数据 + `authCipher`（密文凭据）
- `api-keys.json`：对外 API Key 哈希、前缀与明文密文（`keyCipher`，凭据加密密钥派生 AES-256-GCM）
- `bindings.json`：会话亲和绑定与切换事件（会话标识只存哈希，不存原文）
- `checkin-records.json`（v0.2.4）：每日签到记录——按内部账号 id 与北京时间日期保存排程时刻、尝试次数、结果类别、业务码、到账积分与时间，以及最近 5 条「全部签到」批次记录；只保留近 3 天。**不含 uid、昵称、企业 ID、令牌与上游原始响应**。文件损坏时 fail-closed：自动与手动签到都停止并在页面提示；恢复方法是备份后删除该文件（插件会重建），期间已签到的账号由上游「今日已领取」幂等兜底，至多多领一次。
- `checkin-settings.json`（v0.2.4）：自动签到开关（`autoCheckinEnabled`）。文件缺失按开启；存在但无法读取 / 内容非法时按**关闭**处理（fail-closed），页面提示「状态读取异常，自动签到已暂停」，修复后自动恢复。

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
- 每日签到（v0.2.4，**仅管理通道**，持网关 `wbk_` Key 或经公共路由均不可达）：`POST /accounts/:id/checkin`（单账号，同步返回该账号签到视图）、`POST /checkin/run`（全部符合条件的启用账号串行签到，受理即返回 `{accepted, runId, total, skipped}`，后台执行；进行中再次调用 409）、`PUT /checkin/settings`（请求体恰为 `{"autoCheckinEnabled": boolean}`，其它字段 400）。`GET /meta` 新增 `checkin` 对象（开关状态、是否有全部签到在进行中、最近一次汇总），账号视图新增 `checkin` 对象（今日状态、明细类别、业务码、到账积分与待入账标记、最近时间、当日尝试次数、下次自动时间、跳过原因）

公共网关入口：`/plugin-http/workbuddy-adapter/v1/models`、`/plugin-http/workbuddy-adapter/v1/chat/completions`（经宿主 `handleHttp` 流式通道，不受 `/plugin-api` 1 MiB/30 秒限制）。

## 开发与测试

```bash
cd plugins/workbuddy-adapter
npm test

# 仓库根
npm run validate
npm run check
```

测试全部使用临时数据目录与模拟宿主/模拟上游（含 SSE 脚本 DSL、错误包络三形态、`host.http.stream` 假实现与取消信号；签到用例使用可注入的虚拟时钟 / 虚拟计时器 / 固定随机源，`test/checkin-fixture.mjs`），不需要真实 WorkBuddy 登录态与外网，也不会真实睡眠等待窗口或退避。

## 版本与回滚

- `version: 0.3.3`，兼容 `subdeck >=4.25.0`（宿主公共路由自 4.25.0 提供；4.25.0 起的公共路由加固在后续 4.26.x 未变更，故维持 4.25.0），`dataVersion: 1`（无数据迁移；新字段带默认值读取）。
- **升级提示（0.3.3）**：账号列表显示名内联备注——有备注时显示「名称（备注）」（如 `忙碌的咸鱼（陶洪）`），无备注只显示名称、不显示括号，原备注独立行移除；搜索仍可按备注匹配；签到按钮 `aria-label`、删除确认、页头批量刷新失败列表同步使用该显示名。仅 UI 展示变化，权限集合、`hostApi`、网络白名单、配置项、依赖、数据文件与 `dataVersion` 均不变。
- **升级提示（0.3.2）**：账号积分新增到期明细——余额查询解析各 credits 积分包的剩余量与到期时间（优先 `ExpiredTime`，其次 `CycleEndTime` 按北京时间，回退 `DeductionEndTime`），落盘/账号视图 `quota` 新增 `expiresAt` 与 `packages`；UI 积分列新增「到期 YYYY-MM-DD（剩余）」一行（同到期日合并，按到期日升序），悬停显示各积分包名称/余量/到期时间；签到后余额同步同样保留到期明细。**存量账号升级后需刷新一次模型与积分（或等后台自动刷新，默认 5 分钟）才有到期数据**；权限集合、`hostApi`、网络白名单、配置项、依赖与 `dataVersion` 均不变。
- **升级提示（0.3.1）**：`autoRefresh` 自动刷新改为**插件进程内后台定时执行**（页面关闭、从未打开页面也持续按间隔刷新；启用且未登录失效的账号，账号并发上限 2，单账号失败只记告警不阻断其他账号；`off` 不调度；插件停用/卸载后停止）。页面侧不再主动重复触发上游刷新，改为：进入页面/回到前台且数据过期时追加一次静默刷新，页面可见期间按间隔静默回读 `/meta` + `/accounts` 同步显示；页头「刷新」、行内刷新与添加账号后自动刷新不变。同账号并发刷新（后台 + 手动）合并为 single-flight。权限集合、`hostApi`、网络白名单、配置项、依赖、数据文件与 `dataVersion` 均不变；升级后即生效，无需重新配置。
- **升级提示（0.3.0）**：新增图片输入支持——`/v1/chat/completions` 的 `user` 消息接受 `image_url`（`data:image` base64 或 https 公网 URL，支持字符串简写归一化；单请求 ≤8 张、单张地址 ≤2 MiB、请求体 ≤4 MiB；仅 user 消息；其他非文本段仍 400）。模型目录同步保留 `supportsImages` 布尔值，带图请求跳过明确不支持的账号，`/v1/models` 对已知视觉模型透出 `supports_images` 与 `modalities`。上游图片错误（11133 带图 / 11135 / 图片格式文案）映射为 400 `invalid_request_error` 且不换号、不冷却。UI 状态卡文案更新。权限集合、`hostApi`、网络白名单、依赖、数据文件与 `dataVersion` 均不变；**存量账号升级后点一次「刷新」即可带回模型图片能力标记**（未刷新前能力未知，按上游错误兜底）。
- **升级提示（0.2.9）**：修复刷新体验——页头「刷新」改为逐个刷新全部账号的模型与积分（并发上限 2，单账号告警或失败逐个汇总，不再只是重读本地缓存）；添加账号（OAuth 授权 / 导入登录态）成功后自动刷新该账号模型与积分（刷新失败不影响账号加入，仅提示告警）；页面打开或回到前台时若积分已超过自动刷新间隔会静默刷新，页面可见期间按间隔链式自动刷新（停用与需重新授权账号跳过）；账号行内「刷新」行为不变。新增可选配置项 `autoRefresh`（`off`/`60`/`300`/`900` 秒，默认 `300`，`GET /meta` 新增 `config.autoRefresh` / `config.autoRefreshSec`）；权限集合、`hostApi`、网络白名单、依赖、数据文件与 `dataVersion` 均不变（**0.3.1 起改为插件后台定时刷新，页面侧只同步状态**）。
- **升级提示（0.2.8）**：修复上游文本回复末尾空壳 `tool_calls`（`{index:0,type:"function",function:{name:""}}`，无 id/函数名/参数）被透传为幽灵工具调用的缺陷——流式下转发为 `delta.tool_calls`，Anthropic 客户端会收到 `name:""` 的 `tool_use` 块并反复调用不存在的工具，下一轮历史带上空名工具调用后上游又会返回 400（`invalid_request_error`）。现于工具调用累积器忽略空壳项，流式帧过滤后保留 `finish_reason` / `usage`；非流式同样不聚合幽灵调用。权限集合、`hostApi`、网络白名单、`configSchema`、依赖与数据文件均不变。
- **升级提示（0.2.7）**：修复客户端系统提示词指纹剥离对多块 system 失效——Claude Code 2.1.346 sdk-cli 的 system 依次为 `x-anthropic-billing-header: ...; cc_entrypoint=sdk-cli;`、`You are a Claude agent, built on Anthropic's Claude Agent SDK.` 与行为指引三段，Anthropic→OpenAI 转换后拼接为一条字符串，首段不再是 `You are Claude Code`，旧规则未命中导致整条发往上游并触发业务码 `11128`（渠道校验，对外 400 `content_policy_violation`）。现改为按 `\n\n` 分块匹配已知指纹前缀，任一块命中即整条移除并回退默认系统提示词。仅影响 system/developer 消息处理，不碰 user 内容；权限集合、`hostApi`、网络白名单、`configSchema`、依赖与数据文件均不变。
- **升级提示（0.2.6）**：UI 账号池表格排版收敛——7 列并为 5 列（区服/域并入首列「账号 / 今日签到」，状态与统计合并为「状态 / 统计」），表格最小宽度 1197→968px，宿主内容框典型宽度（约 1000–1200px）不再横向滚动、行内操作按钮始终可见；数据面、权限集合、`hostApi`、网络白名单、`configSchema`、依赖与数据文件均不变。
- **升级提示（0.2.5）**：网关请求校验放宽——assistant 消息带 `tool_calls` 时 `content: null` 合法（OpenAI 标准形态），并向上游透传 `assistant.tool_calls` / `tool.tool_call_id`（白名单重建）；此前这类工具调用会话在网关层被判 400、聚合层按终态失败不再换号。权限集合、`hostApi`、网络白名单、`configSchema`、依赖与数据文件均不变。
- **升级提示（0.2.4）**：权限集合、`hostApi`、网络白名单与 `configSchema` 均不变（无需重新逐项确认），无依赖新增、无数据迁移。**升级后自动签到默认开启，下一个北京时间 08:00–10:00 窗口即对启用的个人账号发起请求**；如需先观察，升级后立即在页面关闭自动签到。
- **升级提示（0.2.1）**：新增 `permissions.publicHttp` 会触发管理员逐项权限确认（自动更新在 `publicHttpAdded` 时阻断，需手动确认）。
- **Key 查看的安全边界**：v0.2.1 起 Key 明文经 credentialKey 派生加密落盘，列表「查看」可随时复制；真正的边界是宿主短期插件 token 与管理员会话，UI 确认弹窗只是防误触不是安全边界。复制后请妥善保管剪贴板；数据目录单独泄露仍不可恢复 Key（credentialKey 不在数据目录），完整备份可恢复。
- **回滚**：插件管理页回滚到上一版本——`dataVersion` 不变，旧版本忽略 `checkin-records.json` 与 `checkin-settings.json`（无需清理），自动签到随旧版本停止，网关数据面不受影响；回滚到 0.2.x 后带图请求会被旧版校验以 400 拒绝，模型条目的 `supportsImages` 字段被忽略并可在下次刷新时自然丢弃；只想临时止损不必回滚，页面关闭自动签到即可。停用插件 → 公共路由随之 503/404，不影响 Subdeck 本体订阅与 AI 网关；卸载（输入插件名确认）默认保留插件数据目录（账号加密数据、Key 哈希、绑定），删除数据需确认；已被外部客户端使用的 Key 在停用/卸载后收到 503/404，需自行更新客户端配置；代码回滚 = 回退本任务 commit，`dataVersion` 未变无数据降级问题。
- 公开仓库前需脱敏：不保留真实域名、IP、账号标识与凭据。
