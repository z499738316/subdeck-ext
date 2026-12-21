# WorkBuddy 转 API：开源方案与账号池调研

- 日期：2026-12-18
- 状态：调研稿（未进入实现）
- 关联需求：`docs/plugin-system-requirements.md`（WorkBuddy 适配器，`ai-adapter`）
- 结论先行：
  1. 开源生态已经比较成熟，核心是「桌面端登录态/OAuth 账号 → 多账号池调度 → OpenAI/Anthropic/Responses 三协议网关」。
  2. 账号池不是简单的轮询，重点在：模型能力过滤、额度/优先级/LRU 调度、会话粘性、并发/RPM 抗碰撞、错误分类与冷却（账号级/模型级）、Token 刷新与失效修复、前置有效输出边界内换号重试。
  3. 这些项目多为非官方逆向/登录态复用方案，上游风控和封号风险明确（部分项目提到 2026-10-23 起收紧）；同时存在大量 fork、原仓库删库、默认弱口令、明文 Token、闭源改版窃取凭据、许可证差异（如 AGPL-3.0）等供应链风险。
  4. 按 2026-12-17 当时 Subdeck L2 `host.v1` 契约，插件不能启动外部进程、监听端口、做 SSE 流式转发，也没有写 AI 上游资源和流式出站 API；因此当时结论是「插件做控制面 + 外部 WorkBuddy 网关做数据面」。**后续更新（2026-12-21）**：宿主 4.25.0 起已提供公共插件路由 `/plugin-http/<id>/*`、`handleHttp` 流式响应与 `host.http.stream` 流式出站，workbuddy-adapter v0.2.0 已在插件内以纯 Node 实现 OpenAI 兼容网关数据面（本调研中「外部网关/流式出站 API」诉求已由宿主提供）。

## 1. 主流开源项目对比

| 项目 | 形态/语言 | 账号池与调度 | 协议与流式 | 存储/管理 | 备注与风险 |
| --- | --- | --- | --- | --- | --- |
| `hawklithm/workbuddy2api` | Python FastAPI + httpx，`uv` 启动，默认 `127.0.0.1:8787` | 多供应商（WorkBuddy/CodeBuddy、Trae CN、Loomy、Qoder、DuMate、CodeArts）；按模型路由；会话 ID（如 `X-Session-Id`）+模型绑定账号；可排除账号；配额耗尽/认证失败/访问限制时换号重试；临时限流可保留绑定；冷却/零余额例外；签到与成长任务默认关闭 | OpenAI Chat、Anthropic Messages、Responses；完整 SSE；工具调用/思考/历史修复；流式 idle/总时长上限 | 本地 `~/.workbuddy2api/accounts` 文件目录；`/admin` 管理页；默认不校验入站 API Key（警告勿公网） | 多供应商是差异化；部分集成标注离线/部分验证；文档提醒仅研究用途、遵守服务条款 |
| `weecliz/workbuddy2api` | Python FastAPI；统一进程默认 `:8790`，也可拆 converter `:8787` | 剩余额度优先或 LRU；失败最多换 3 个账号重试；错误分类冷却；防并发碰撞窗口；按账号 UID 确定性设备指纹；账号健康持久化 | OpenAI Chat、Responses、Anthropic Messages；支持 SSE（Responses 默认流式） | SQLite（默认）/MySQL/Db2 + Redis 配额缓存；池 Key（哈希存储、按 Key 配额、超额 402）与嵌入式 Key；管理后台上号/OAuth/定时任务/用量计费 | 依赖 Node（设备风控头生成）与 Redis；默认管理员口令需改；适合看「Key 分发 + 配额 + 记账」设计 |
| `yreidev/workbuddy2api-panel` | Go 单二进制 + React/HeroUI 面板，默认 `:7863` | 成本/余额/空闲时间加权，主备优先级；每账号并发（默认 3）、RPM、余额下限；会话粘性且换号时优先回访会话历史账号；冷却/熔断每 30 分钟探测；模型级限额；国内/国际域（`cn:`/`global:` 前缀与 `pool.cross_realm`）；每账号独立出口代理；HTTPDNS + 主备入口 | OpenAI Chat/Responses、Anthropic Messages、`/v1/models`、`/mcp`；Chat 支持流式/非流式/工具/图片/推理 | 文件存储 `auths/`、`data/`；面板含账号/冷却/额度/用量/任务/日志/Key/路由/代理/批量导出 | 对齐官方桌面端请求头/TLS 行为；自动签到/成长任务；**v1.4.0 起 AGPL-3.0**；凭证文件含明文 access/refresh token，需严格保护；`api_key` 为空会关闭鉴权 |
| `WHE2005/worbuddy-gateway2` | Go 单二进制（无 CGO/无 DB），API `:8317`，控制台 `:8316` | 凭据文件 `workbuddy*.json` 每 5 秒重扫热更新；跳禁用/冷却/额度耗尽；按历史成功/模型目录/探测证据匹配模型能力；同模型免费域优先；模型级冷却（如 `6004`、`14018`）；Token 每 5 分钟检查、提前刷新；**未描述会话粘性**（偏逐请求调度） | OpenAI Chat/Responses/Anthropic Messages；SSE 协议转换；工具链/推理历史修复；输出预算耗尽单独语义 | 本地 JSON（config/status/models/stats/checkin/logs），原子写、日志脱敏；管理台含账号/模型/统计/日志/任务/凭据/配置 | 轻量、适合参考单二进制本地运行；签到与扫描任务；文档明确反滥用/自用边界 |
| `CangShui/workbuddy-gateway` | Go 单二进制，CLI + Web；管理 `:8316`、API `:8317` | 多账号国内/国际；默认每账号/模型并发 4，支持全局上限；健康/限制/认证失败/告警/保活/签到/重置/模型统计模块；官方请求头 profile 可开 | OpenAI/Anthropic/Responses；output budget 语义；实验性空回复恢复默认关 | 本地 `config.json` + 账号凭据文件；CLI `login` + `serve -webui` | 偏向请求对齐与多 Harness 兼容；不同文件模块多，需读源码确认调度细节与许可 |
| 其他 | `ithtelab/workbuddy-manager`（账号池管理台）、`ShadowSmallBaby/ClawProxyHub`（round_robin/random/least_used/sticky、账号/组出口代理绑定）、`waygate-open`（npm）、`aimod-cc/Agent2API`（Rust，多客户端） | 功能大体同构，差异在调度策略、出口隔离、Key 分发与客户端适配范围 | 均主打 OpenAI/Anthropic/Responses | 多为本地文件/SQLite + Web 面板 | fork 多、来源与维护状态不一；最早一批仓库有删库/改名情况，选用前必须审计 |

## 2. 账号池机制拆解（可复用到 Subdeck 的设计）

### 2.1 账号模型

建议字段（加密后持久化）：

```text
account
  id, label, realm(cn|global), upstream_provider
  credentials: access_token / refresh_token / 设备指纹 / 必要 Cookie（加密）
  plan_type, model_allowlist / learned_capabilities
  quota: remaining_credits, total_credits, model_limits, reset_at, quota_updated_at
  limits: max_concurrency, rpm, credit_floor
  status: active | cooling | quota_exhausted | auth_expired | disabled | error
  cooldown: scope(account|model), model?, reason, until, last_probe_at
  proxy_binding?, last_used_at, last_error_category
  stats: 请求/Token/失败/延迟，按账号/模型聚合
```

关键点：
- **国内/国际域隔离**：账号与上游端点绑定，不自动跨域迁移；跨域合池必须显式配置模型前缀或池策略。
- **模型能力**：账号能用的模型不同（个人/企业/试用，企业号才可能有 Claude 等）；能力可来自模型目录、历史成功记录或人工白名单。
- **设备身份**：多项目会按账号 UID 确定性地生成设备指纹/请求头，使同一账号跨重启保持一致、账号间隔离；这是规避上游关联风控的核心，不应每次请求随机。
- **Token 生命周期**：定时检查剩余有效期并刷新（如提前 15 分钟）、失败重试/恢复探测；refresh 失败或 401 标记 `auth_expired`，要求重新登录/导入登录态。

### 2.2 调度算法（推荐分层）

每次请求按顺序：

1. **硬过滤**：启用、未认证失效、未冷却、模型能力匹配、域匹配、配额/信用下限、并发/RPM 未满。
2. **会话粘性**：优先 `session/conversation_id + model` 上次绑定的账号（前提仍可用）；换号时优先回访该会话曾用过的账号；无粘性需求的协议可降级为无状态。
3. **排序**：优先级分层 → 剩余额度比例/信用 → 空闲时间（LRU）/最近使用 → 同层加权/轮询；可选「免费模型优先」。
4. **占用与防碰撞**：按账号记录在途请求数、短窗口防并发碰撞；满额则回退下一候选。
5. **执行与回写**：成功更新绑定、用量、健康与能力证据；失败按错误分类更新状态后视情况换号。

### 2.3 错误分类、冷却与重试边界

开源项目的共识（不同仓库错误码略有差异）：

| 上行结果 | 处理建议 |
| --- | --- |
| 401 / invalid token / 登录过期 | 先尝试刷新一次 Token；仍失败标记 `auth_expired`（禁用到重新登录），换号重试 |
| 402 / 余额不足 / 配额耗尽 / 特定额度码 | 冷却账号或该账号的指定模型（直到重置/额度刷新），换号重试；可按模型记录冷却 |
| 429 限流 | 短冷却（可保留会话绑定）并换号；避免立即重打同一账号 |
| 访问受限/风控码 | 冷却或禁用并告警；区分临时限流与永久限制 |
| 内容审核拒绝（如 `11128`） | 直接返回内容审核错误，**不换号、不冷却账号** |
| 连接失败/超时且尚未收到响应头 | 最多重试 2 次（退避），可换号或换入口 |
| 已收到响应头/已开始输出有效内容/流式中 | **禁止重放或换号**，避免重复计费与半截输出；返回协议对应错误 |
| 冷却恢复 | 定时探测（如 30 分钟）或到期自动恢复，健康可提前恢复 |

还有两个边界：
- **输出预算耗尽**不等同成功（Responses 返回 `incomplete`，Chat/Messages 无内容/工具调用时给出明确错误），且已产生费用不做自动重试。
- **工具调用/历史修复**在触达上游前完成；不可修复历史直接 422，不消耗账号额度。

### 2.4 客户端 Key、配额与计费

- 池 Key（分发给下游客户端）与嵌入式/管理员 Key 分离；Key 只存哈希、展示一次；按 Key 设置额度/请求/Token/信用上限、模型白名单、过期时间与账号组限制；超额可返回 402 或 429。
- 用量事件按账号/模型/时间聚合，额度缓存可用内存/Redis（进程内缓存重启清零可接受，但持久化统计需落 SQLite/JSON）。
- Subdeck AI 网关本身已经具备：目标优先级/权重、Key 轮换、冷却/故障转移、聚合/Key 级预算、RPM/TPM/并发、用量计费、流式 idle 超时。因此接入时**不要重复抛硬币**：建议 Subdeck 网关负责对外 Key/预算/模型映射，WorkBuddy 适配层负责账号池、上游协议与上游错误分类，避免两层重复重试导致重复扣费。

### 2.5 协议与流式

- 三协议：OpenAI Chat Completions、OpenAI Responses（Codex CLI）、Anthropic Messages（Claude Code）；`/v1/models` 聚合上游与静态目录。
- 流式是刚需：SSE 事件格式转换、`[DONE]`/`finish_reason` 判定、流式错误帧、idle/总时长保护；响应头发出后不重试。
- 常见兼容处理：工具调用序列修复、reasoning/thinking 映射、图片输入、reasoning effort 映射、模型名映射、请求头/UA/TLS 对齐官方桌面端、主备入口/HTTPDNS 回退。

### 2.6 管理与运维

- 账号导入：桌面登录态文件导入、浏览器 OAuth/扫码登录、批量导入；OAuth 流程需要浏览器/回调入口。
- 可观测：账号/模型额度、冷却原因、请求日志（脱敏）、用量/TTFT/延迟、模型能力学习。
- 自动化：每日签到、保活、活动/成长任务；默认应关闭，原因包括合规风险、上游改动与未知状态重复领取。
- 导出/备份：凭据批量导出敏感，必须加密且二次确认。

## 3. 对 Subdeck L2 插件（`host.v1`）的约束映射

当前宿主契约下，WorkBuddy 适配器插件（`type: ai-adapter`）的关键限制：

| 能力 | `host.v1` 现状 | 对 WorkBuddy 的影响 |
| --- | --- | --- |
| 运行形态 | Node 26 ESM 子进程，权限模型禁止子进程/worker/监听端口 | 不能内置运行 Python/Go `workbuddy2api` 二进制；不能自己起 HTTP/SSE 网关端口 |
| 出站 HTTP | `host.http.request` 为非流式，响应 ≤5 MiB、超时 ≤30 秒、≤120 次/分、并发 ≤8 | 不能代理 SSE 流式对话；长编码请求/长上下文体/推理容易超限；账号池并发上限受宿主限流约束 |
| 页面 API | `/plugin-api/<id>/*` 请求/响应 ≤1 MiB、超时 30 秒、非流式 | 只适合插件管理 UI 的配置/列表/状态查询，不能当 AI 数据面 |
| AI 网关接入 | 插件只有 `resources.read`，无 AI 上游写入 API；宿主无「插件 AI 适配器」回调契约 | 插件不能自动注册成 `/ai/<slug>` 上游；需宿主扩展契约或人工配置外部网关 URL |
| 存储 | KV 单值 ≤64 KiB、总量 1 MiB；`plugins-data/<id>/` 可写文件但不加密，随备份（日志/tmp 除外） | 账号 Token 必须自行加密（配置中的 password 作为主密钥 + AES-GCM）存数据目录或小记录；大量用量日志要落文件并自行轮转，注意备份体积 |
| OAuth/浏览器登录 | iframe sandbox 无 `allow-same-origin`/`allow-popups`/顶层导航，只在 opaque origin | 无法在插件页内完成带回调的 OAuth；需外部网关完成登录后导入，或宿主提供受控回调/设备码能力 |
| 网络权限 | `network` 需声明域名白名单；`allowPrivateNetwork` 仅内网服务 | 外部 WorkBuddy 网关可用内网地址 + 显式内网权限；官方上游域名可白名单，但同容器权限模型仍禁止直连 |

结论：**在 `host.v1` 不改宿主的前提下，无法做「纯插件内置的完整 WorkBuddy OpenAI/Anthropic 流式网关」**。可行的拆分是「插件 = 控制面/管理台，外部网关 = 数据面」，或者先扩展宿主再纯 Node 实现。

## 4. 推荐路线

### 路线 A（短期可落地，推荐先做）：插件管理外部 WorkBuddy 网关

- 选型：优先评估维护活跃、单二进制/本地存储、文档透明、许可证可接受的项目（Go 单二进制适合自托管；若关注 AGPL 传染性则选许可证更宽松或被允许的内部集成；Python 项目适合作为协议/调度参考）。
- 部署：WorkBuddy 网关作为用户自管服务运行（本机其他目录/局域网主机/已有容器），**Subdeck 插件不创建容器、不启动进程**；只通过 `host.http.request` 调它的管理 API（账号列表/导入、健康、额度、调度配置、模型目录、用量）。
- 插件提供：
  - 插件配置：网关地址（支持内网）、管理员 Key（`password` 加密）、主密钥；
  - 页面：账号池状态/额度/冷却、模型路由、Key 配额、健康检查、用量概览，操作经管理 API 代理；
  - Subdeck AI 接入：把外部网关的 OpenAI/Anthropic base URL 与池 Key 配到 Subdeck AI 模型资源/聚合（第一阶段可提示用户手工配置；扩展宿主 `ai.*` API 后自动创建/更新）。
- AI 请求流：客户端 → Subdeck `/ai/<slug>`（鉴权、预算、Key 配额、计费、协议入口）→ 外部 WorkBuddy 网关（账号池、上游协议、SSE）→ WorkBuddy 上游。Subdeck 插件不经过数据面。
- 优点：不违反当前 L2 权限模型；可复用成熟项目；Subdeck AI 网关已有流式/预算/计费直接复用。
- 缺点/待确认：需要维护外部服务（是否允许已有容器/主机部署需用户确认）；外部网关管理 API 需要开启管理端口并做好鉴权；账号登录/OAuth 在外部网关完成。

### 路线 B（长期纯单容器）：宿主扩展 + Node 原生账号池适配器

需要主仓库补充插件能力（建议作为 `host.v2` 或 `host.v1` 增量权限）：

1. **流式出站 API**：如 `http.stream`（SSE/二进制、长连接 idle 超时、背压、可中止、响应大小不计入 5 MiB 缓冲限制、独立限流）。
2. **AI 适配器注册合同**：插件可声明 `ai-adapter` 处理入口（OpenAI Chat/Responses、Anthropic Messages），宿主的 `/ai/<slug>` 或新路由把请求转给插件流式 handler；或宿主 API `ai.upsertUpstream` 自动创建上游资源。
3. **较长超时与专用限流**：编码代理请求普遍 60–600 秒、长流式；插件 IPC 负载与并发限制需配套。
4. **OAuth 回调/设备码**：宿主提供受控回调路径或插件用设备码流程；不能在 sandbox iframe 内做。
5. 可选：宿主加密存储插件多实例凭据（比 KV 明文 + 自加密更稳）。

插件内部模块（Node 原生）：
- `account-store`：加密账号/Token/设备指纹/额度，主密钥来自 config password；支持导入与刷新。
- `scheduler`：分层过滤、会话粘性、额度/LRU/优先级、并发/RPM 抗碰撞、失败换号与冷却恢复。
- `upstream-client`：官方请求头/设备头对齐、主备入口/HTTPDNS、SSE 解析、超时/idle 控制。
- `protocol-adapter`：OpenAI Chat/Responses ↔ Anthropic Messages 转换，工具调用/历史修复，usage 归一。
- `usage/keys`：如果 Subdeck 网关已做对外 Key/预算，则插件只需账号级用量；否则再实现池 Key/配额。
- `automation`（默认关）：签到/保活/活动任务，需显式开关与告警。

### 不建议

- 把 Python/Go 二进制或 `node_modules` 打包塞进 L2 插件再起子进程：违反权限模型且无法监听/流式。
- 在插件进程内直接调用 WorkBuddy 非公开接口：权限模型禁止直连网络，且设备指纹/风控/协议维护成本高、封号风险集中。
- 在两层同时做无限重试/故障转移：容易重复扣费；需明确「哪层负责重试与计费」。

## 5. MVP 范围建议（若按路线 A 立项）

1. 插件 `workbuddy-adapter`（`type: ai-adapter`）：
   - manifest 权限：`config.read`、`storage.kv`、`http.request`、`log.write`（按需 `notifications.emit`），`allowPrivateNetwork: true` 仅访问内网网关；`network` 尽量精确到网关主机或 `*`（用户动态配置实例时需说明风险）。
   - 配置：外部网关地址、管理员 Key（password）、主密钥、超时；不做自动签到/成长任务（默认禁止，后续评估）。
   - UI：账号池概览（启用/冷却/额度/模型能力）、Key/配额、模型路由、用量、健康探测、操作日志；样式沿用 Subdeck token。
   - API：经插件 `handleApi` 代理外部网关管理 API，统一脱敏，不返回 Token/完整 Key。
2. 与 Subdeck AI 网关打通：
   - 短期：插件页面展示推荐上游配置（base URL、Key 名称/掩码、协议端点），用户创建 AI 模型资源与聚合；
   - 后续：宿主增加 `ai.upsertUpstream`/资源绑定能力后自动创建/更新。
3. 验收重点：
   - 账号轮换/冷却/会话粘性/失败换号（在上游网关侧验证）；
   - 外部网关不可达时 Subdeck 侧可读错误、不泄露 Key；
   - 插件日志/页面不出现 Token/完整 Key；
   - 上游 402/429/401/审核错误的可读分类。

## 6. 待确认问题

1. **部署形态**：是否接受外部 WorkBuddy 网关服务（可运行在本机已有环境/局域网，不算 Subdeck 插件新建容器）？还是坚持纯单容器、等宿主 v2 流式/适配器能力？
2. **上游范围**：仅 WorkBuddy 国内版/国际版，还是也接 CodeBuddy/Trae/Qoder 等？是否需要企业号 Claude 模型？
3. **账号来源与登录**：手工导入桌面登录态、OAuth、扫码/浏览器登录；由外部网关完成还是希望 Subdeck 页面发起？
4. **Key/额度归属**：对外 API Key、预算、计费由 Subdeck AI 网关统一负责，还是 WorkBuddy 适配层也要独立发 Key/配额？
5. **自动化**：签到/保活/成长任务是否需要？上游条款与封号风险需确认，建议默认关闭。
6. **开源选型与许可**：是否允许集成 AGPL-3.0 项目（网络分发有源码义务）？还是只借鉴设计、自行实现 Node 原生版本/选择许可证宽松的网关？

## 7. 参考来源

- [hawklithm/workbuddy2api](https://github.com/hawklithm/workbuddy2api)（含 [README_zh](https://raw.githubusercontent.com/hawklithm/workbuddy2api/main/README_zh.md)）
- [weecliz/workbuddy2api](https://github.com/weecliz/workbuddy2api)
- [yreidev/workbuddy2api-panel](https://github.com/yreidev/workbuddy2api-panel)
- [WHE2005/worbuddy-gateway2](https://github.com/WHE2005/worbuddy-gateway2)
- [CangShui/workbuddy-gateway](https://github.com/CangShui/workbuddy-gateway)
- [ithtelab/workbuddy-manager](https://github.com/ithtelab/workbuddy-manager)
- [workbuddy2api on PyPI](https://pypi.org/project/workbuddy2api/)

## 8. 源码级补充：两个 `workbuddy2api` 实现（2026-12-18 只读分析）

拉取了 `hawklithm/workbuddy2api`（Python，MIT，主干 2.0.9）与 `weecliz/workbuddy2api`（Python，MIT）源码，重点看账号池/调度实现。两者核心理念一致，但细节可直接借鉴。

### 8.1 `hawklithm/workbuddy2api`：会话绑定 + 模型级可用性

源码关键模块：`session_routing.py`、`model_routing.py`、`model_failover.py`、`account_manager.py`、`provider_policies.py`、`__main__.py`。

**账号与会话绑定（SQLite `session-routing.sqlite3`）**

- 表结构：
  - `bindings(session, model, provider, account, updated)`：会话+模型 → 账号，绑定 TTL 30 天；
  - `availability(model, provider, account, failures, blocked_until, reason, failure_window_start)`：按「模型+账号」记失败与冷却；
  - `assignment_exclusions(model, provider, account)`：不参与自动分配的账号；
  - `switch_events(session, model, changed)`：会话切换频率限制。
- session key 来源优先级：`metadata.conversation_id` / `conversationId` / `session_id` / `X-Session-Id` 等请求头 / `prompt_cache_key`；SHA-256 后存哈希，不落原始会话 ID；自动分配要求稳定 session ID（缺失报错）。
- 绑定复用条件：绑定账号仍在候选内且未冷却/未排除/未在本次已尝试列表；若模型目录不完整且绑定账号目录不可用，宁可报错也不静默换号。
- 新账号选择排序键：
  `(实时压力 pressure, 最近 5 分钟该账号绑定数, 显式 switch_order 排名, 非 WorkBuddy 供应商靠后, 账号 ID)`
  - `pressure = inflight + min(recent_429, 2)`；
  - 切换限流：同一 session+model 在 60 秒内最多切换 3 次，超限报错。
- `account_manager.handle_rate_limit`：
  - 429 冷却按「账号+模型」记录（模型缺失的计费接口不影响聊天路由）；`Retry-After` 解析失败回退默认冷却；
  - 运行时冷却落盘（`account_manager` 运行态 JSON），重启保留；
  - 只有开启 `auto_switch_on_429` 且当前账号未被人为切走时才自动换号，且候选需同 backend/endpoint（域隔离）且可用认证；
  - 账号列表快照返回 `model_cooldowns`（`rate_limited`、剩余秒数、来源、最后限流时间）。

**错误分类与冷却（`model_failover.py` / `model_routing.py`）**

| 结果类别 | 触发示例 | 默认冷却 |
| --- | --- | --- |
| `quota` / `quota_window` | WorkBuddy 业务码 `6004`、`14018`、额度/积分不足文案、频率限制文案 | 优先 `Retry-After` 或解析消息内重置时间；否则 3600s（临时限流最低 10s、最高 86400s） |
| `restricted` | WorkBuddy 业务码 `11140` | 86400s |
| `auth` | 401/认证失效类 | 300s（清除认证后可提前恢复） |
| `temporary` | 其他明确临时限流（如 429 + Retry-After） | `max(10, min(retry_after 或 10, 86400))` |
| `error` | 5xx/网络等 | 300s 窗口内累计 5 次后冷却 60s |
| `success` | 成功 | 清零失败计数 |

- 每请求最多尝试账号数默认 3（`CODEBUDDY_MAX_REQUEST_ACCOUNTS=3`）；失败窗口 300s、阈值 5、会话切换窗口 60s/3 次、供应商熔断 120s 窗口/3 个失败账号/30s 冷却，均为环境变量可调。
- 内容审核类错误不在换号分类中（不应因模型审核换号重放）。

**流式预检（很值得借鉴的边界实现）**

- `preflight_stream` 在向客户端输出前**最多缓存 64 KiB SSE**：
  - 若在首个有效内容前遇到明确 quota/auth/restricted/temporary 错误，关闭上游、允许本次请求换号重试；
  - 一旦出现有效内容（choices/delta/非角色字段、`response.created` 之外的实质输出、`[DONE]` 或超 64 KiB），提交输出，后续不再重放；
  - 预检失败时返回 429/403 等错误响应。
- 响应成功但模型名不同时，会改写 SSE/JSON 中 `model` 字段为公开模型名；`observe_response` 观测流内错误并记录 `model_route_*` 诊断事件（不含正文/完整头/原始 session）。
- 管理面：`/admin/api` 仅回环访问，写操作要求 `X-Account-Manager: 1`；自动切换/自动分配按模型默认关闭，需显式开启；`provider-error-policies` 支持按 provider + HTTP 状态/业务码/错误类型配置规则（最多 100 条），可设重试次数/间隔/等待上限/耗尽动作。

**注意**：源码依赖独立包 `buddy-agent-auth`（账号存储/刷新/OAuth）与 `DailyCheckin`；主干 2.0.9 与 PyPI 2.0.8 功能有差异，部分认证/签到细节不在本仓库内。

### 8.2 `weecliz/workbuddy2api`：余额优先 + 轻量状态机

源码关键模块：`admin/models.py`、`admin/affinity.py`、`admin/routers/proxy.py`、`admin/routers/keys.py`、`docs/ARCHITECTURE.md`。

**数据模型（SQLAlchemy）**

- `Account`：`id/name/uid/enterprise_id/domain/auth_json`（原始 `.info`，**明文存库，生产需加密**）、`status(active|disabled)`、`balance_total/balance_remain`、`streak_days`、`last_sync_at`、`last_used_at`、`err_count`、`cool_until`、`cool_kind(hard_credit|soft_rate|error_threshold|not_found)`、`last_err_at/last_err_msg`、`last_picked_at`。
- `ApiKey`：`key_hash`（SHA-256）、`key_prefix`、`key_full`（base64，管理页可查看原值）、`credit_limit/credit_used`、`unlimited`、`status(active|revoked)`。
- `UsageLog`：`api_key_id/account_id/model/credits/prompt_tokens/completion_tokens/total_tokens/cached_tokens/client_ip/use_case/seq/ttfb_ms/latency_ms/error_kind/created_at`。
- `ModelConfig`：模型级启用、`credit_multiplier`、原始 `credits_raw`；`Schedule` 管理签到/成长任务。

**选号与冷却（`admin/routers/proxy.py`）**

- `_classify_error`：402/412 或余额不足关键词 → `hard_credit`；session 死亡标记 → `session_dead`；429 → `soft_rate`；404 → `not_found`；>=500 → `server`；其他 4xx → `client`；无响应/网络 → `transport`。
- `_apply_account_policy`：
  - `hard_credit`：冷却到**次日 04:00（本地时区）**，清零错误计数；
  - `soft_rate`：冷却 60s；
  - `session_dead`：三振机制（连续 3 次禁用）；未达阈值先冷却 10 分钟；成功清零；
  - `not_found`：短冷却 60s，不计错误；
  - `server/5xx`：累计错误达 5 次冷却 10 分钟；
  - `transport`：仅记录，不计错误；其他 4xx 只换号不累计。
- `_select_account`：
  - 健康条件：`status=active`、`balance_remain > 0`（`min_balance` 默认 1）、不在 `exclude_ids`、不在冷却期；
  - 会话亲和优先（见下），绑定账号不可用则解绑重选；
  - **防撞号**：优先跳过 `last_picked_at` 距今 <100ms 的账号，全部刚用过则兜底；
  - 策略：默认 `balance_remain` 降序（剩余最多优先），可配置为 `lru`（`last_used_at` 升序）；
  - 选中后更新 `last_picked_at` 并绑定亲和键。
- `_proxy_loop`：
  - 外层候选模型（`auto` 模式免费→付费，最多 8 个；显式模型不静默切换），内层每模型上游最多 3 次选号（`tried_ids` 防重复）；
  - 每次尝试前刷新 Token；错误分类 + 策略更新；可重试类别继续换号，客户端错误直接返回合法协议错误帧；
  - **流式交付边界**：`att.delivered` 一旦置真（已向客户端发出任何内容），出错只能中止，禁止换号；成功清零 `err_count`，记录 TTFB/延迟/Token/积分；全部耗尽返回 503/no_model 或协议错误帧。
  - `/v1/chat/completions` 对上游始终请求 `stream: true`（哪怕客户端非流式），转发 SSE。
- 会话亲和（`admin/affinity.py`）：
  - 键由「对话前两条消息（system + 首轮 user）的稳定前缀 + API Key/租户 scope」哈希生成；滑动 TTL 7200s、上限 5000 条、进程内表（多 worker 各自独立）；绑定账号不可用时解绑重选。
- Key/配额：
  - Key 生成 `sk-` + 256bit 随机；库存哈希 + 明文展示（老版本可再次查看，安全上不推荐照搬）；
  - 创建/修改限额，`credit_limit/credit_used/unlimited`，超额返回 `402 {"error":{"type":"quota_exceeded"}}`；流式记账在 `finally` 提交，高并发下非严格原子（源码文档已承认）。
- OAuth 加号：调用上游 `/v2/plugin/auth/state` 获取 `state+authUrl`，无 PKCE/client_secret/device_code，前端轮询 `token`/`login/account`；pending 业务码明确为 `11217`、`12151`，其余非 0 视为致命；`state` 只存服务端内存，浏览器只拿一次性 `login_id`。
- 出站身份：按账号 UID 确定性设备指纹（三头）+ 可选 Node `turing_helper.js` 生成 `X-Device-Token`，UA 对齐官方客户端版本。

### 8.3 对 Subdeck WorkBuddy 插件的直接结论

可直接借鉴：
1. **数据模型与状态机**：`account` 字段、`cool_kind`/`cool_until`/`err_count`、余额/额度缓存、模型能力与 Key 配额表结构。
2. **调度器**：健康过滤 → 会话亲和 → 余额/LRU/压力排序 → 防撞号窗口 → 回写；建议把 `anti-collision window`、失败窗口阈值、换号上限做成配置。
3. **会话亲和**：优先使用客户端稳定 session ID/请求头；缺失时可退化为「system+首轮 user 前缀哈希 + 租户 scope」，避免跨租户串号。Subdeck 侧 scope 应包含聚合 ID/访问密钥 ID。
4. **流式预检**：在输出任何内容前缓冲有限字节（如 64 KiB）以识别可换号的明确拒绝；一旦已交付内容严格禁止重放。Subdeck 宿主要支持流式转发才能实现该语义。
5. **错误分类**：按 WorkBuddy 业务码（如 6004/14018/11140）与 HTTP 状态分层处理；内容审核类错误直接返回不换号；具体业务码可能随上游版本变化，需集中可配置映射并监控日志。
6. **MIT 许可**：这两个 `workbuddy2api` 仓库均为 MIT，比 `yreidev/workbuddy2api-panel`（AGPL-3.0）更适合借鉴/移植；但仍需保留许可与第三方声明，且认证/签到依赖包要单独核对。

不要照搬/需要改进的点：
- 明文存储 `auth_json` / 可逆 `key_full`：Subdeck 插件必须用配置密钥加密；管理界面只展示掩码，提供轮换/重新授权。
- 默认关闭入站鉴权、默认管理员口令 `admin/admin123`：Subdeck 插件/外部网关必须强制鉴权、禁止空 Key。
- 固定冷却（60s/10min/次日 4 点）与硬编码业务码：应配置化并按上游错误分类统计；跨时区/重置窗口需谨慎。
- 配额扣减非原子、进程内亲和表多 worker 不一致：插件单进程 Node 可用单线程顺序 + 原子文件写，但外部网关需 Redis/DB 事务。
- 设备指纹/请求头/Turing Token 高度依赖官方客户端版本，上游升级会破坏；必须设计可更新配置与灰度验证，不要硬编码在插件核心。
