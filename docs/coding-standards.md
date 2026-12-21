# 插件编码规范

> 完整开发指南见 [`plugin-development-guide.md`](plugin-development-guide.md)；本文是必须遵守的编码、安全与测试基线。宿主契约冲突时以 Subdeck 主仓库 `docs/plugin-host.md` 为准。

## 运行时与包

- Node.js 26（ESM）；`manifest.entry` 必须是插件根内 `.js`/`.mjs` 相对路径（默认约定 `src/index.js`；使用 TypeScript 等构建流程时产物放 `dist/index.js` 并提交，构建不在宿主安装/运行时执行）。
- 每个插件目录包含 `plugin.json`、`package.json`（`"type": "module"`、`scripts.test`）、`package-lock.json`（必须提交）、`README.md`（推荐）与 `test/`。
- 依赖最小化：优先 Node 标准库与宿主 API；新增生产依赖必须提交锁文件，且安装只由宿主在安装/升级时执行 `npm ci --omit=dev --ignore-scripts`。不依赖 `postinstall` 等生命周期脚本；不在启动/运行时安装依赖或动态下载代码。
- 不提交 `node_modules/`、`.env`、日志、测试临时数据、真实密钥/凭据。

## Manifest 与权限（`host.v1`）

- 顶层字段仅允许：`apiVersion`（固定 `host.v1`）、`id`（`^[a-z][a-z0-9-]{0,38}[a-z0-9]$`，与目录名一致，安装后不可变）、`name`（1–60）、`version`（`x.y.z`）、`type`（`connector`/`ai-adapter`/`utility`）、`entry`、`description`（≤200）、`compatibility`（`{subdeck:"..."}`，必须匹配当前 Subdeck）、`permissions`、`ui`、`menu`、`dataVersion`、`configSchema`、`configReload`；未知字段直接拒绝。
- `ui.entry` 必须是 `ui/` 下 `.html`；`menu` 必填 `label`（1–20），`icon` 使用 12 个内置图标之一，`path` 只能是 `/plugins/<id>` 或省略；声明 `menu` 必须同时声明 `ui`。
- `permissions` 显式声明、最小化、缺省无权限：
  - `network`：精确主机、`*.` 后缀通配或 `*`，可带 `:port`，≤50 项；禁止路径/凭据/查询串。
  - `allowPrivateNetwork`：布尔，默认 `false`；为 `true` 时 `network` 不能为空，仅内网面板等确需场景使用。
  - `hostApi` 仅允许：`config.read`、`storage.kv`、`http.request`、`subscriptions.read`、`subscriptions.write`、`aggregates.read`、`aggregates.write`、`resources.read`、`notifications.emit`、`log.write`。
- `configSchema` ≤50 项，字段仅允许 `key/label/type/required/default/placeholder/help/pattern/min/max/options`；`type` 为 `string|password|url|number|boolean|select|list`；`password` 是唯一加密/掩码类型，永不回显；`pattern` 使用宿主接受的安全子集正则。动态实例列表不放进 `configSchema`，放 KV 或 `PLUGIN_DATA_DIR`。
- `configReload` 为 `restart`（默认）或 `live`；`live` 时实现 `configChanged(host)` 并清理/重建定时器与内存状态。
- `dataVersion` 提升时提供幂等 `migrate(host,{from,to})`；迁移失败不得损坏原数据。

## 生命周期与宿主 API

- 入口 ESM 模块导出：`activate(host)`（必填）、`deactivate()`、`migrate`、`handleApi(request)`、`configChanged(host)`。
- `activate` 10 秒内完成且不阻塞；`deactivate` 清理定时器与内存状态；不无限自动重启；健康检查失败不影响宿主主进程。
- 插件只能通过 `host` 对象与 Subdeck 交互：不 import 宿主机内部模块，不读取 `subdeck.db`/`secret.key`，不越过 `PLUGIN_DATA_DIR` 读写文件，不尝试直接联网或启动子进程/worker。
- 遵守宿主限额：KV 键格式与 64 KiB/1000 键/1 MiB 限制；IPC 负载 ≤1 MiB；宿主 API 读 600/分、写 60/分、`http.request` 120/分且并发 ≤8、`log.write` 600/分、`notifications.emit` 30/分；调用失败按 `error.code` 映射为可读错误。
- `http.request`：遵守 `network`/`allowPrivateNetwork`；显式设置超时（默认 10 秒，最大 30 秒）与合理并发；不依赖关闭 TLS 校验；URL 不带凭据；不将敏感头带到跨主机重定向；响应 ≤5 MiB；不把原始错误/响应体直接回显前端。
- `subscriptions.*`：读取投影严格 15 字段（`id`、`name`、`displayName`、`remark`、`tag`、`enabled`、`source`、`mergeSources`、`host`、`urlCount`、`processCount`、`noCache`、`noFlow`、`revision`、`updatedAt`；`kind` 已移除），绝不返回 `url`/`content` 正文；`update/delete` 必须带最新字符串 `expectedRevision`（CAS，冲突 `revision_conflict` 后重新读取重试）；订阅内容/来源可经 `subscriptions.content.write` 写入（内容上限 4 MiB；`update` 不接受 `name`，订阅名创建后不可变；同值更新幂等）。连接器写入失败时如实标注 `contentSynced=false` 与固定原因；内容不落盘、不入日志、不回显。
- `handleApi` 返回 `{status, contentType, body}`，`contentType` 仅 `application/json` 或 `text/plain`，响应 ≤1 MiB，状态码 200–599；统一错误体 `{error:{code,message,fieldErrors?,details?}}`，不泄露堆栈、路径或凭据。

## 公共路由与流式出站（`publicHttp` / `handleHttp` / `host.http.stream`）

- 仅当确有对外 HTTP 接口需求时声明 `permissions.publicHttp: true`；声明后 `compatibility.subdeck` 下限 ≥4.25.0 且入口必须导出 `handleHttp(request, response)`（校验器静态检查）。
- 插件自管鉴权：只接受 `Authorization: Bearer` / `X-API-Key` 等显式头，不接受 query/请求体传 Key；缺失/无效/停用/已删除统一同一 401 文案；鉴权先于请求体读取；存储异常 fail-closed 503。
- 客户端可控数据设插件级上界（体量、消息/工具数量、嵌套深度、会话标识长度、SSE 帧与聚合字节），不得依赖宿主 32 MiB/64 MiB 等传输上限。
- 发头后不可改状态码/头；已输出后的错误必须自写协议内错误帧并结束，不重放、不换号、不补 `[DONE]`；顶层捕获全部异常（宿主无 `--unhandled-rejections`，未处理拒绝会退出进程），`finally` 释放定时器/并发计数/上游句柄。
- 入站头与客户端输入不拼进上游请求（出站头与缓存标识由插件派生）；对外错误与日志只含固定文案与 code，不含上游原始错误/业务码细节/账号标识/Key。
- 凭证/状态写入用锁内读-改-写（不整条回写鉴权或选号时读到的快照），防复活已删账号或已轮换 Key。
- 显式设置 `content-type`（SSE 用 `text/event-stream; charset=utf-8`，JSON 用 `application/json; charset=utf-8`），不返回 `text/html`；只使用宿主响应头白名单。
- 流式出站只用 `host.http.stream`（沿用 `http.request` 权限）；处理消费者取消（`signal`/`abort()`）并等待/释放；宿主 API 级失败不计业务账号结果、不换号。
- 公共路由宿主不写成功访问审计；需要取证时经 `host.log.write` 写每请求一条脱敏结构化日志（不含 Key/凭据/正文）。

## 安全与存储

- 凭据与敏感数据：不写入源码、日志、错误消息、URL、前端响应；多实例凭据使用独立随机盐 + `scrypt` 派生密钥 + AES-256-GCM 加密后存储（参考 `plugins/xui-connector/src/crypto.js`、`storage.js`），密钥来自 `configSchema.password`；换密钥后明确提示重新录入。
- 缓存等大对象写 `PLUGIN_DATA_DIR` 下，使用临时文件 + rename 原子写，限制体积，防止符号链接/路径穿越；缓存不保存完整订阅源密钥与客户端凭据。
- 日志：统一走 `host.log.write`，只记录操作/面板 ID/结果类别/计数；不打印请求/响应正文、Cookie、Authorization、API Token、面板密码、完整 `sub_id`。
- 输入校验：严格校验类型/长度/范围/URL；拒绝原型污染键（`__proto__`/`constructor`/`prototype`）；JSON 解析失败返回 400；路径分段解码后拒绝 `..`。
- HTML/DOM：不可信数据（面板名、客户端名、错误消息）必须转义后再插入；优先 `textContent`/安全 DOM 构造（`ui/app.js` 的 `h()`），禁止 `innerHTML` 拼接用户数据。
- 外部写操作（创建/编辑/删除节点/客户端、重置流量）默认需前端确认，删除节点前检查绑定客户端；失败时尽量回滚已执行的部分并返回可读类别。

## 插件 UI

- 静态资源位于 `ui/`，入口 `ui.entry`；只绘制内容区，不绘制第二套侧栏/顶栏/面包屑，不用 `position: fixed` 覆盖宿主壳层（弹窗/提示只能覆盖 iframe 内容区）。
- 宿主 iframe 为 opaque origin：禁止依赖 Cookie/localStorage/sessionStorage；禁止访问 `window.top`、顶层导航或弹窗。
- 握手与 token：页面加载后发 `{source:'plugin',type:'subdeck:ready'}`；监听 `subdeck:init`/`subdeck:theme`/`subdeck:token`；必要时发 `subdeck:token-request`/`subdeck:theme-request`；token 仅内存保存，请求用 `Authorization: Bearer` 调 `/plugin-api/<id>/*`，不写 URL/存储/日志，401 时重新请求 token（仅重试一次）。
- 视觉：遵循 `DESIGN.md` 与 `docs/design-tokens.css`；同时支持深浅色；字号/间距/圆角/状态色一致；状态不只靠颜色区分。
- 响应式与可访问性：1440/900/390 宽度无页面级横向溢出（表格在容器内滚动或转卡片）；表单有 label、图标按钮有 `aria-label`、`:focus-visible` 可见、键盘操作可达；加载/空/错误/成功四态齐全；危险操作二次确认。

## 测试

- 每个插件提供 `npm test`（Node 内置测试运行器 `node --test test/*.test.mjs`）；根目录 `npm run check` 执行 `validate-plugin` + 全部插件测试。
- 测试用临时目录作为 `PLUGIN_DATA_DIR`、内存替身实现 `host` 与外部面板，不接触真实数据或生产面板。
- 覆盖要求：manifest/配置校验、核心业务（映射/合并/冲突/状态机/加密存储）、宿主 API 错误分支（权限/网络/限流/冲突/超时）、外部协议适配（3.x 与旧版、认证失败、字段缺失/字符串 settings）、旧版/新版客户端与节点写操作、幂等/回滚、路径与原型污染防护、UI 静态约束（握手、token 不落存储、无 innerHTML、响应式与 fixed 限制）。
- 真实面板/真实 key 验证必须用户明确授权：不输出/不入库/不提交密钥；不写既有生产数据；测试写操作限授权前缀并清理；不真实外发通知；不部署/重启生产。缺凭据如实写「环境阻塞」。
- 交付报告只写实际运行的命令与结果；未运行的测试不得写成通过。

## 提交流程

- 开发角色不自行 `git commit/push`；由助理在阶段完成后整理提交；推送远端/发布需用户确认。
- 不修改与任务无关的文件；不提交密钥、日志、临时目录、`node_modules`、`.claude/`；提交前工作区只含预期文件，`npm run check` 通过。
- 升级/回滚：版本号遵循 semver；权限新增需管理员重新确认；发布说明列「不兼容变更（旧 → 新）」与回滚方式。
