# WorkBuddy 适配器（`workbuddy-adapter`）

Subdeck L2 插件（`type: ai-adapter`，`apiVersion: host.v1`）的**预研半成品**：先在当前 `host.v1` 能提供的范围内实现账号池、登录态加密存储、OAuth/导入、Token 刷新、积分/模型同步、调度/冷却/会话绑定、对外 API Key 管理与 UI；对外 OpenAI 兼容网关的数据面（公共路由/SSE 流式/`host.http.stream`）以及完整 WorkBuddy Chat 上游转换留作接口与占位，待宿主平台补齐能力后接入。

## 当前已实现（当前 host.v1 可运行）

- **账号加密存储**：账号元数据存 `plugins-data/workbuddy-adapter/accounts.json`；登录态 `auth/account` JSON 使用配置项 `credentialKey`（`password`，宿主加密）经 scrypt + AES-256-GCM 加密后存储；不回显、不写日志。
- **账号接入**：
  - OAuth 链接授权（对齐 WorkBuddy 桌面端/panel）：
    - 国内版 `POST https://www.workbuddy.cn/v2/plugin/auth/state?platform=workbuddy`；国际版 `POST https://www.workbuddy.ai/v2/plugin/auth/state?platform=workbuddy-ai`；body `{}`；真实 `state` 只存在服务端内存，不落前端/日志/磁盘；
    - 授权链接追加 `version=<客户端版本>`（国内版 5.13.1、国际版 5.12.5）；国内版另加 `traceparent`、`loginSessionId`、`login_owner_id`；请求带 `X-Product: SaaS`、`X-Client-Version/Platform/Product`、`X-Request-ID`、登录 trace 头；国内版 auth/state 另带 `X-Custom-Channel-Id`、`X-Device-Id/Channel-Device-Id`、`X-Device-Name`；
    - 轮询 `GET <域>/v2/plugin/auth/token?state=...`（pending 码 `11217`，其余业务码按错误终止）；成功后取账号：国内版 `GET <域>/v2/plugin/account`，国际版 `GET <域>/v2/plugin/login/account?state=...`（pending 码 `12151`，并顺带请求一次 `/v2/plugin/accounts` 快照）；
    - 授权错误码 `12005`（席位已满）、`11212`（授权已过期）、`11216`（试用已过期）、`11140`（受限/风控）、`12153`（会话失效）给出可读提示；
    - 登录态按桌面端 `.info` 形状（含 tokenType、部门全名/oneidAccountId/idp 等身份字段）加密入库。
  - 登录态导入：粘贴或选择桌面端 `.info` JSON；按 `domain` 识别国内/国际区服，支持覆盖同 UID 账号。
- **Token 刷新**：调用 `/v2/plugin/auth/token/refresh`（`X-Refresh-Token`、`X-Auth-Refresh-Source: plugin`），刷新失败标记 `auth_expired`，需要重新授权/导入。
- **模型与额度**：刷新 `/v2/enterprises/{personal|enterpriseId}/models`（兼容 `models[]` 与 `agents[].models`）与 `/v2/billing/meter/get-user-resource`（credits 包 `CapacitySize` / `CycleCapacityRemain` 汇总）；单字段失败返回告警，不丢另一项成功结果。
- **上游请求头**：对齐桌面端/CLI 身份画像——`User-Agent`（国内 `WorkBuddy/5.13.1 WorkBuddy/5.13.1 CLI/2.185.0`、国际 `workbuddy-ai/...`/`WorkBuddy/...` 按请求类型）、`X-Product: SaaS`、`X-Client-Version/Platform/Product`、`X-Request-ID`、`X-Requested-With`、`X-User-Id`/`X-Enterprise-Id`/`X-Tenant-Id`/`X-Department-Info`/`X-Domain`；不再发送旧实现的 `X-Machine-ID`/`X-Session-ID`。
- **账号池调度（纯逻辑已实现并测试）**：
  - 健康过滤：启用、未冷却、未 `auth_expired`、余额 >0、区服/模型白名单/已同步模型匹配、排除已尝试；
  - 排序：优先级 → 剩余额度 → LRU（最近使用最早）→ 实时压力 → 绑定负载；
  - 防撞号：100ms 内尽量不重复选同一账号（无其他候选时兜底）；
  - 会话亲和：`租户 scope + session + model` 绑定账号，持久化在 `bindings.json`，TTL 30 天；绑定账号不可用则解绑重绑；60 秒内同会话同模型最多切换 3 次；
  - 错误分类与冷却：WorkBuddy 业务码 `11128`（内容审核，不换号/不冷却）、`6004`（quota_window）、`14018`（quota）、`11140`（restricted）、HTTP 401/402/429/5xx、网络层；支持 `Retry-After` 与错误消息重置时间解析；5xx 在 5 分钟窗口内累计 5 次冷却 60 秒；网络层/审核不累计错误；
  - 状态计算与脱敏视图。
- **对外 API Key**：生成（`wbk_` + 256bit 随机，仅存 SHA-256 哈希与前缀）、列表、轮换、删除；明文只在创建/轮换弹窗显示一次。
- **预写 OpenAI 入口骨架**（`src/gateway.js`，尚未挂到宿主路由）：提取 `Authorization: Bearer` / `X-API-Key`、校验插件 Key、`GET /v1/models` 聚合账号模型、`POST /v1/chat/completions` 请求校验；合法请求当前返回 `501 platform_capability_missing`。
- **UI**：账号池（筛选/搜索/刷新/编辑/重置状态/删除/添加账号 OAuth 与导入）、对外 API Key（Base URL 提示、生成/轮换/删除、复制）、调度与会话（配置摘要、能力占位、绑定列表与清空）；深浅色、390px 响应式、四态、无第二套壳层、无外部存储/token 落盘。

## 依赖平台待接入（已留接口/占位）

| 能力 | 当前状态 | 接入点 |
| --- | --- | --- |
| 公共插件路由 `/plugin-http/<id>/*` | 宿主未提供；插件 UI 显示预留 Base URL 与警告 | `src/gateway.js`、`GATEWAY_SPEC` |
| 流式响应 `handleHttp`（SSE/背压/取消） | 未接线 | `src/gateway.js` 的 `handle()` 返回 501 占位 |
| `host.http.stream` 流式出站 | 未提供；上游目前仅用 `host.http.request` 做非流式元数据/额度/OAuth 调用 | `src/upstream.js` |
| OpenAI Chat 上游转换与账号池执行循环 | 未实现（调度/分类/冷却已就绪） | 待平台流式就绪后在 `gateway.js` 接入 `selectAccount/applyOutcome` + 上游 `/v2/chat/completions` SSE 转换 |
| `X-Device-Token`（Turing SDK） | 不可用（依赖桌面端原生 SDK），当前优雅省略该头 | `src/upstream.js` |
| 国际版新账号自动注册/补地区/激活 Trial | 未实现（panel 有 `/console/login/account`、`/auth/realms/copilot/overseas/user/register` 等链路） | 待真实国际账号验证后补齐 |
| 自动签到/成长任务 | 不做 | — |

**对外协议范围**：仅 OpenAI 类型（`POST /v1/chat/completions`、`GET /v1/models`）；不实现 Anthropic Messages 或 OpenAI Responses。

## 权限

| 权限 | 用途 |
| --- | --- |
| `network`: `copilot.tencent.com`、`*.codebuddy.cn`、`*.workbuddy.cn`、`*.workbuddy.ai`、`*.codebuddy.ai` | OAuth/Token 刷新/模型/额度上游 |
| `allowPrivateNetwork: false` | 仅访问公网 WorkBuddy/CodeBuddy 域名 |
| `config.read` / `http.request` / `log.write` | 读取全局配置、非流式上游调用、写插件日志 |

不申请 `storage.kv`：账号/密钥/绑定全部落在插件数据目录的原子 JSON 文件中（备份随 `plugins-data/`，日志脱敏由宿主统一处理）。

## 配置项

| key | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `credentialKey` | password | 必填 | 加密账号登录态的主密钥；更换后已有账号需重新导入/授权 |
| `defaultRealm` | select | `cn` | 默认区服：`cn` 国内版 / `global` 国际版 |
| `cnBackend` | url | `https://www.workbuddy.cn` | 国内版上游地址（须在白名单内） |
| `globalBackend` | url | `https://www.workbuddy.ai` | 国际版上游地址（须在白名单内） |
| `sessionAffinity` | boolean | `true` | 启用会话亲和 |
| `autoSwitchOn429` | boolean | `true` | 额度不足/限流时自动换号（输出有效内容后不会重放） |
| `maxAccountsPerRequest` | number | `3` | 单请求最多尝试账号数（1–10） |
| `defaultCooldownSeconds` | number | `300` | 额度类冷却默认秒数（10–86400） |
| `publicBaseUrlOverride` | url | 空 | 平台公共入口接入后可填；当前仅展示 |

## 数据文件（`PLUGIN_DATA_DIR`）

- `meta.json`：加密盐（非敏感）
- `accounts.json`：账号元数据 + `authCipher`（密文凭据）
- `api-keys.json`：对外 API Key 哈希与前缀（不存明文）
- `bindings.json`：会话亲和绑定与切换事件

OAuth 待完成会话仅保存在进程内存（TTL 10 分钟），不落盘。

## 插件 API（`/plugin-api/workbuddy-adapter/*`）

- `GET /meta`
- `GET /accounts`（`realm`/`status`/`q`）
- `POST /accounts/import`、`PUT /accounts/:id`、`DELETE /accounts/:id`
- `POST /accounts/:id/refresh`、`POST /accounts/:id/reset-state`
- `POST /accounts/oauth/start`（`realm: cn|global`）、`GET /accounts/oauth/:loginId`（轮询 pending/ready/error）、`POST /accounts/oauth/:loginId/commit`、`DELETE /accounts/oauth/:loginId`
- `GET/POST /keys`、`POST /keys/:id/rotate`、`DELETE /keys/:id`
- `GET/DELETE /bindings`

## 开发与测试

```bash
cd plugins/workbuddy-adapter
npm test

# 仓库根
npm run validate
npm test
```

测试全部使用临时数据目录与模拟上游（OAuth/刷新/模型/额度/错误码），不需要真实 WorkBuddy 登录态；尚未用真实账号做受控验证。

## 后续接入步骤

1. 主仓库插件宿主：新增 `/plugin-http/<id>/*` 公共路由、`handleHttp` 流式响应（SSE/背压/取消/超时/限流/审计）与 `host.http.stream`；
2. 插件：把 `src/gateway.js` 接到宿主公共路由，使用已实现的账号池调度/错误冷却/会话亲和执行请求；
3. 实现 WorkBuddy `/v2/chat/completions` SSE → OpenAI Chat SSE 转换（含工具调用/推理字段兼容）；
4. 评估 `X-Device-Token` 与风控策略、真实账号受控验证；上游协议/业务码随版本变化需集中配置与灰度。
