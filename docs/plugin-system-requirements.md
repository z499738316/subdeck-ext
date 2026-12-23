# Sub-Deck 插件系统与插件管理需求文档

- 日期：2026-12-17
- 状态：产品需求基线（工程实现以 Subdeck 主仓库 `docs/plugin-host.md` 的 `host.v1` 契约为准；开发规范见 `docs/plugin-development-guide.md`）
- 基线：Subdeck 插件宿主 L2（`host.v1`；宿主 4.26.0 已发布，HOST_API_TOKENS 共 11 个，含 `subscriptions.content.write`）
- 关联仓库：`subdeck-ext`（GitHub `z499738316/subdeck-ext` / Gitee `God-of-War/subdeck-ext`）
- 原型（早期设计稿，非当前规范；界面规范见 `DESIGN.md` 与 `docs/plugin-development-guide.md`）：
  - 插件管理页与 3x-ui 管理插件页面效果由 Subdeck 插件管理页与 `plugins/xui-connector/ui/` 实现承载

## 1. 背景与目标

Sub-Deck 目前是资源、聚合、AI 网关、监控与 MCP 的单实例自托管控制台。用户希望用插件扩展外部系统能力，首批典型场景：

1. **3x-ui 连接器**：管理一个或多个 3x-ui 面板，把 3x-ui 客户端（client）同步为 Subdeck 代理订阅，支持按客户端生成订阅、节点选择、流量与状态同步。
2. **WorkBuddy 适配器**：封装第三方 WorkBuddy 账号转 API 能力，在 Subdeck 里提供账号/配置界面，并接入 AI 网关——按宿主方案 B（`docs/plugin-host.md`「AI 适配器接入（阶段 B）」）：插件经公共路由 `/plugin-http/<id>/v1` 对外提供 OpenAI Chat / Models 兼容面（`GET /v1/models`、`POST /v1/chat/completions`，流式/非流式），插件自管 API Key；不改 `/ai/<slug>` 网关、不新增 `plugin:<id>` 上游。v0.2.0 已实现（插件内 Node 实现，不依赖外部 workbuddy2api 进程）。

除上述首批场景外，`plugins/glm-quota/` 提供智谱 / Z.ai GLM Coding Plan 用量的查询，并支持用户确认后使用重置卡（`utility` 类型，0.2.0 起唯一写操作；0.3.0 起支持可用卡单选自选、统计维度切换（当日 / 近 N 天 / 自选日期最长 90 天）与活跃度合并图；需求细节见其 README；不另立 FR）。

目标：

- 提供受控的插件宿主、插件生命周期管理与配置/数据存储；
- 插件可在 Subdeck 侧栏增加菜单，页面显示在 Subdeck 原有内容框内；
- 支持插件的添加、配置、启动、停止、重启、升级、回滚与卸载；
- 插件**不新建容器**，全部运行在 Subdeck 现有容器内；
- 保持 Subdeck 的单容器、单管理员、SQLite、最小运行时依赖与现有视觉风格。

## 2. 范围

### 2.1 本期范围（MVP）

- 插件 manifest 规范（Node 子进程/worker 运行）
- 插件管理页面（列表、状态、添加、升级、启停、配置、日志、卸载）
- 插件菜单与内容框页面（iframe 嵌入）
- 插件数据/配置/密钥存储与备份规则
- 宿主最小能力 API 与权限确认、审计
- 3x-ui 连接器插件需求（多面板、客户端→Subdeck 订阅）

### 2.2 非目标

- 不做每个插件独立容器、Docker 镜像拉取或容器编排
- 不做第三方插件市场、在线支付、评分体系
- 不做任意 React 组件/全局钩子注入前端
- 不做多租户、复杂 RBAC
- 不开放插件直接读写 Subdeck 主数据库或 `secret.key`
- 不做通用语言运行时（插件必须可运行于 Subdeck 容器的 Node 26 环境）

## 3. 术语与运行模型

| 术语 | 说明 |
| --- | --- |
| 插件（Plugin） | 带 `plugin.json` manifest 的 Node 包，提供连接器/适配器能力，可声明菜单与页面 |
| 插件宿主（Plugin Host） | Subdeck 主进程内的插件管理器：安装、校验、启停、健康检查、IPC 能力注入 |
| 插件运行时（Plugin Worker） | 每个插件对应的 Node `child_process.fork` 子进程（或 worker），与主进程通过 IPC 通信 |
| 插件页面（Plugin UI） | 插件包 `ui/` 下的静态页面，经 Subdeck `/plugin-ui/<id>/*` 提供，嵌入内容框 iframe |
| 插件数据目录 | `DATA_DIR/plugins-data/<plugin-id>/`，仅该插件可读写 |
| 插件能力 API | 宿主暴露给插件的白名单 RPC（订阅/聚合/通知/配置等） |

**关键决策（已确认）**：插件不创建新容器，作为 Subdeck 容器内的受信子进程运行；隔离依靠独立的子进程 + 宿主白名单 IPC + 目录约束 + 管理员确认，不承诺强沙箱安全边界。

## 4. 功能需求

### FR-1 插件包与 Manifest

- 插件包为 zip/tar 或 Git 仓库（固定 tag/commit），根目录含 `plugin.json`。
- `plugin.json` 字段：

```json
{
  "apiVersion": "host.v1",
  "id": "xui-connector",
  "name": "3x-ui 管理",
  "version": "0.2.0",
  "type": "connector",
  "description": "管理多个 3x-ui 面板、节点与客户端，并按客户端映射 Subdeck 代理订阅",
  "entry": "src/index.js",
  "ui": { "entry": "ui/index.html" },
  "compatibility": { "subdeck": ">=4.26.0" },
  "dataVersion": 1,
  "configReload": "live",
  "menu": { "label": "3x-ui 管理", "icon": "server", "path": "/plugins/xui-connector" },
  "permissions": {
    "network": ["*"],
    "allowPrivateNetwork": true,
    "hostApi": ["config.read", "storage.kv", "http.request", "subscriptions.read", "subscriptions.write", "subscriptions.content.write", "log.write"]
  },
  "configSchema": []
}
```

- 必需字段（`host.v1` 精确规则）：`apiVersion`（固定 `host.v1`）、`id`（`^[a-z][a-z0-9-]{0,38}[a-z0-9]$`，唯一，安装后不可变）、`name`（1–60）、`version`（`x.y.z`）、`type`（`connector` / `ai-adapter` / `utility`）、`entry`（根内 `.js`/`.mjs` 相对路径）、`compatibility`（`{subdeck}` 约束，必须匹配当前 Subdeck）；可选 `description`、`ui`、`menu`、`dataVersion`、`configSchema`、`configReload`；未知字段拒绝。
- `permissions` 必须显式声明；缺省无权限；`hostApi` 只能从 11 个 token 选择（`config.read`、`storage.kv`、`http.request`、`subscriptions.read`、`subscriptions.write`、`subscriptions.content.write`、`aggregates.read`、`aggregates.write`、`resources.read`、`notifications.emit`、`log.write`）。
- manifest 仅声明，不作为强制沙箱；实际能力由宿主 API 调用时二次校验（Node 权限模型 + 独立子进程 + 白名单 IPC 纵深防御，不是内核级沙箱）。

### FR-2 添加/安装插件

- 入口：插件管理页「添加插件」。
- 来源：
  1. Git 仓库地址（GitHub / Gitee）+ 分支/tag/commit（推荐固定 tag 或 commit）；
  2. 上传插件包 zip/tar；
  3. 后续可选：内置推荐插件列表。
- 流程：
  1. 预览：解析 manifest，展示名称、版本、类型、描述、兼容性、权限、配置项预览、来源与校验信息；
  2. 管理员确认权限与风险；
  3. 下载/解压到版本目录 → 校验 manifest/checksum → 写入插件元数据 → 启动 → 健康检查；
  4. 失败时清理半安装文件并显示错误类别与日志入口，不留下「安装中」状态。
- 同一 `id` 已安装时按升级流程处理；同名不同 id 允许共存。
- 校验：支持包 SHA-256 校验；Git 来源记录 commit/tag 与来源 URL。
- 第三方依赖支持（**安装/升级时一次性 `npm ci`**）：
  - 插件目录包含 `package.json` + `package-lock.json`（默认不提交 `node_modules`）；
  - 仅在安装/升级阶段，在插件版本临时目录执行一次性 `npm ci --omit=dev --ignore-scripts`（不执行 `postinstall` 等生命周期脚本）；
  - 安装/升级流程：下载解压 → 校验 manifest/lockfile → 执行 npm ci（受控超时与体积上限，网络仅访问配置的 npm registry/镜像）→ 校验入口 → 切换版本 → 启动；失败不切换版本并清理临时目录；
  - 插件启动/运行时不执行 `npm install`/`npm ci`；
  - 记录 `package-lock.json` 哈希、包 SHA-256、来源 commit；旧版本目录连同已安装依赖保留，用于回滚；
  - 兼容已自带 `node_modules` 或 `dist/index.js` 的插件包（存在 `package-lock.json` 且声明需要安装时才执行 npm ci；否则按自带依赖直接启动）；
  - 限制包体积/文件数/解压后大小，禁止符号链接与路径穿越；依赖只能来自该插件版本目录。
- 更新源：GitHub 单仓库 `plugins/<id>/`；不做插件市场/商店/评分/远程一键装第三方商店。

### FR-3 生命周期管理

插件状态机：

`stopped → starting → running → stopping → stopped`，异常时进入 `error`；升级中为 `updating`。

- **启动**：fork 子进程，注入 `PLUGIN_ID`、`PLUGIN_DATA_DIR`、`PLUGIN_API_VERSION`，建立 IPC；等待健康检查（`ready` 消息或 `/health` 回调）通过后进入 `running`；超时失败进入 `error`。
- **停止**：发送 stop，等待宽限时间后终止；保留配置与数据；停用后隐藏菜单项和插件页面路由。
- **重启**：停止后启动，用于配置变更或异常恢复。
- **升级**：
  - 新版本解压到新版本目录，不覆盖旧版本；
  - 展示版本变更、权限变化、是否需要重启/数据迁移；
  - 新增权限必须管理员重新确认；
  - 停旧进程 → 切换 active version → 启新进程 → 健康检查；
  - 失败自动回滚到上一版本；支持手动「回滚到上一版本」；
  - 升级前可选备份插件数据目录（保留最近 2 份）。
- **卸载**：二次确认（要求确认插件名称）；停止进程；删除代码目录与元数据；弹窗选择是否同时删除插件数据；写审计。
- **异常处理**：子进程崩溃或健康检查失败 → 状态 `error`，记录最近错误摘要，提供重启/查看日志；不自动无限重启（可配置最多 1 次自动重启）。
- **禁用/启用**：启用开关控制菜单是否显示与路由是否可访问；停止状态保留。

### FR-4 插件管理页面

- 路由：`/plugins`，侧栏「扩展」分组固定入口。
- 页面顶部：标题「插件管理」、说明、`检查更新`、`添加插件`。
- 统计区：已安装、运行中、已停止/异常、可升级。
- 筛选与搜索：标签页（全部/运行中/已停止/异常/可升级）+ 搜索名称/描述。
- 插件卡片/表格：
  - 类型徽标、运行状态徽标、版本号、可升级版本提示；
  - 名称、描述（最多 2 行）、菜单入口路径、权限摘要；
  - 状态信息：健康检查时间、最近错误/运行时长；
  - 操作：`打开`（有菜单/页面时）、`启动/停止`、`重启`、`配置`、`更多`（检查更新、回滚、日志、详情、卸载）。
- 卡片/表格操作必须显示 loading/disabled，防重复提交；失败 Toast + 状态刷新。
- 空态：说明 + 「添加插件」+ 推荐示例（3x-ui 连接器、WorkBuddy 适配器）。
- 加载态：骨架；错误态：可重试；升级中/安装中：进度与禁用操作。
- 响应式：≥1200 三列卡片；900–1199 两列；<900 单列卡片 + 原有移动端壳层/底栏；390px 无横向溢出。
- 主题：深色/浅色使用 Subdeck 现有 token；键盘可达、焦点可见、a11y 满足现有门禁标准。
- **页面结构明细（对应 `plugin-manager-mockup.html`）**：
  - 标题行：`插件管理` + 一行说明「连接外部面板与 AI 服务，扩展 Subdeck 的能力」；右侧按钮 `检查更新`、`添加插件`（主按钮）。
  - 统计条 4 卡：已安装、运行中、已停止、可升级；每卡含图标、数值、提示（共 N 个插件 / 健康检查通过 / 保留配置与数据 / 有新版本可用）。
  - 筛选工具栏：标签页 `全部 / 运行中 / 已停止 / 可升级 / 异常` + 搜索框 + 刷新按钮。
  - 插件卡片 6 槽位：顶部徽标（类型 + 运行状态）与启用开关；图标 + 名称 + 菜单路径；两行描述；3 列事实（版本 / 菜单 / 权限等）；状态元信息（健康检查时间 / 可升级提示 / 停止保留数据），底部固定操作区：`打开`、`更新到 vX.Y.Z`、`配置`，以及停止/重启/日志/更多图标按钮。
  - 底部提示条：说明插件运行在 Subdeck 容器内（独立 Node 子进程），不创建新容器；插件页面嵌入内容框；配置密钥加密保存在主库。
- **添加插件弹窗**：
  - 标题「添加插件」+ 说明「从 Git 仓库或本地插件包安装；插件不会创建新容器」；
  - 来源切换：`Git 仓库` / `上传插件包`；
  - 字段：仓库地址（如 `https://github.com/z499738316/subdeck-ext`）、分支/Tag/Commit、插件 ID（解析后只读）；
  - manifest 预览：图标、名称、版本、类型、兼容 Subdeck 版本、校验状态；
  - 权限列表（出站网络 / 访问内网面板 / 代理订阅读写 / 发送通知等，每项带勾选图标）；
  - 风险提示条：明确插件运行于容器内独立 Node 子进程、不创建新容器、仅安装可信插件、新增「访问内网面板」等权限需确认；
  - 底部按钮：`取消`、`安装并启动`。
- **升级弹窗**：当前版本 → 目标版本、更新说明、权限差异（新增权限需重新确认）、是否需要重启/数据迁移、失败自动回滚提示。
- **配置 / 日志 / 详情**：配置按 schema 表单（密钥字段掩码，保存并重启选项）；日志按级别筛选、复制/下载、脱敏；详情展示来源、版本、运行时长、权限、数据目录占用、最近错误。

### FR-5 插件菜单与内容框页面

- 插件启用且 `menu` 有效时，在侧栏「扩展」分组中显示菜单项；停用/卸载/卸载中/异常不可打开（仍可在管理页定位）。
- 插件菜单项必须与 Subdeck 其他一级菜单项完全一致：44px 高、34px 圆角图标座、14px/600 字体、相同 hover/active 渐变与左侧 3px accent 条；不使用小号子项、独立圆点或不同字号。插件图标由 manifest 的 `icon` 从内置图标集映射，缺失时使用统一 puzzle 图标，渲染在同一 34px 图标座内。
- 点击菜单进入 `/plugins/<plugin-id>`：
  - 外层完全复用 Subdeck 壳层（顶栏、侧栏、面包屑、内容框）；
  - 内容框内渲染一个 iframe，`src=/plugin-ui/<id>/<ui.entry>`，iframe 填满内容区并独立滚动；
  - 插件页面不得渲染自己的顶栏/侧栏，不得 `position: fixed` 全屏覆盖；
  - Subdeck 通过 query 参数和 `postMessage` 传入 `theme`（dark/light）、`lang`、`pluginId`、`basePath`、`embedded=1`；主题切换时实时通知 iframe；
  - 插件页面应遵循深浅色、390px 响应式、字号/间距与 Subdeck 风格一致。
- 接口请求：插件页面访问 `/plugin-api/<plugin-id>/*`，由宿主转发到插件 IPC；使用短时效插件 token（不暴露管理员 Cookie），插件 token 仅限该插件自己的 API。
- 安全：iframe 使用 `sandbox="allow-scripts allow-forms allow-modals allow-downloads"`；如插件页面同源，禁止 `allow-same-origin`，避免读取 Subdeck 会话。
- 插件页面静态资源由宿主静态文件服务提供，禁止路径穿越；只允许读取该插件包 `ui/` 目录。
- 插件菜单排序：按插件 id/名称稳定排序，可后续支持 manifest `order`。

### FR-6 配置与密钥

- 插件配置由 manifest 的 `configSchema` 声明（字段类型：string/password/url/number/boolean/select/list；校验：required/pattern/min/max/options/help）。
- 管理页「配置」以 Drawer/弹窗渲染表单：
  - 密码/密钥字段不回显，只显示「已设置 / 未设置」，可显式清除；
  - 表单校验错误定位到字段；
  - 保存后按 manifest 提示「立即生效」或「需要重启」（可保存并重启）。
- 配置保存在 Subdeck SQLite 插件配置表，敏感字段使用 `secret.key` 派生的加密方式加密保存。
- 插件启动后通过宿主 RPC `config.get()` 获取本插件配置；不得通过环境变量/命令行/URL/日志传递密钥。
- 插件配置更新写操作日志（敏感值不记录）。

### FR-7 插件数据、日志与备份

- 目录布局：

```text
DATA_DIR/
  subdeck.db
  secret.key
  plugins/
    <plugin-id>/
      versions/<version>/     # 代码 + plugin.json + ui/
      current -> versions/<version>
  plugins-data/
    <plugin-id>/
      ...                     # 插件私有数据（JSON/SQLite/缓存）
      logs/                   # 插件日志
      tmp/                    # 临时文件，不备份
```

- 宿主注入 `PLUGIN_DATA_DIR`，插件仅对该目录有写权限；插件代码目录只读。
- 插件日志由宿主接管（插件 stdout/stderr + 插件 API 日志），保留最近 N 天/上限，日志页面可筛选/复制/下载，自动脱敏。
- 备份：
  - `plugins/`、`plugins-data/` 位于 `DATA_DIR`，随 Subdeck 数据备份与恢复；
  - 插件元数据与加密配置随 `subdeck.db` 备份；`secret.key` 必须一起备份；
  - 升级前可选备份数据目录，保留最近 2 份。
- 插件 `dataVersion` 与启动迁移：
  - 升级到更高 dataVersion 时，插件在启动阶段执行幂等迁移；
  - 迁移失败不得损坏原数据（宿主恢复升级前数据快照，回滚旧版本）。
- 卸载时默认保留数据目录由管理员在确认弹窗选择；删除数据需二次确认。

### FR-8 权限、宿主 API 与安全

- 插件只能通过宿主 IPC API 与 Subdeck 交互，禁止直接 import 内部模块或访问主数据库/`secret.key`。
- `host.v1` 宿主 API（已实现，按需扩展）：

| 能力 | 权限 | 说明 |
| --- | --- | --- |
| `config.get()` | `config.read` | 返回本插件解密配置（`password` 字段由主库加密保存） |
| `storage.kv.get/set/delete/list` | `storage.kv` | 小体积 KV（单值 ≤64 KiB、≤1000 键、总量 ≤1 MiB，不加密） |
| `http.request` | `http.request` + `network` | 受控出站 HTTP（每次请求/重定向 DNS 校验、私网策略、超时 10–30 秒、响应 ≤5 MiB、120 次/分且并发 ≤8） |
| `http.stream` | `http.request`（沿用） | 受控流式出站（返回 `{status,headers,body,abort}`；首响应头 60 秒、idle 120 秒、总 1800 秒、响应 ≤128 MiB；独立限流 120 次/分、并发 ≤8） |
| 公共路由 `/plugin-http/<id>/*` + `handleHttp` | manifest `permissions.publicHttp: true` | 插件对外 HTTP 接口（宿主负责路径/方法/头校验、限流、并发、流式响应、响应头白名单、固定安全头与 CORS、审计；入口导出 `handleHttp(request, response)`；`pat_` 前缀由宿主 401 拒绝） |
| `subscriptions.list/get/create/update/delete/triggerSync` | `subscriptions.read`/`subscriptions.write`（内容/来源字段另需 `subscriptions.content.write`） | 代理订阅安全投影读写（严格 15 字段，不含内容正文）；`update/delete` 需字符串 `expectedRevision` CAS；支持写入订阅内容/来源（内容上限 4 MiB；`update` 不接受 `name`，订阅名创建后不可变；同值更新幂等） |
| `aggregates.list/get/update` | `aggregates.read`/`aggregates.write` | 聚合安全投影读取/更新（CAS） |
| `resources.list/get` | `resources.read` | 资源只读投影 |
| `notifications.emit` | `notifications.emit` | 向通知渠道发送插件事件（30 次/分/插件） |
| `log.write` | `log.write` | 写插件日志（宿主统一收集脱敏，600 次/分/插件） |

- 插件页面 token 由宿主管理页经 `postMessage` 下发（TTL 300 秒，仅内存，`/plugin-api/<id>/*` 使用 Bearer，不接受管理员 Cookie/PAT），不属于插件 `host` API 方法。
- 权限声明包括：
  - `network`（出站域名白名单；`allowPrivateNetwork` 需单独勾选确认且在 `network` 非空时可用）；
  - `hostApi`（上述 11 个 token）；
  - 插件默认仅可读写自身 `plugins-data/<id>/` 数据目录与宿主 KV，代码目录只读。
- 网络：所有出站必须走 `host.http.request`（内置 DNS 固定、SSRF 校验、重定向逐跳校验、跨主机剥离敏感头）；内网面板访问必须显式勾选 `allowPrivateNetwork` 并提示风险；宿主不支持跳过 TLS 校验，自签证书面板需在面板侧更换受信证书或前置反代。
- 隔离与进程限制：
  - 子进程环境变量最小化；工作目录为插件数据目录；
  - 资源限制：单插件内存/CPU/启动与健康检查超时；插件崩溃不影响主进程；
  - Node 权限模型/目录权限尽量限制文件访问（同容器同用户下以约定+评审+权限模型降低风险）。
- 安全提示：同容器子进程不是强沙箱；只安装可信插件；安装/升级需管理员确认权限；所有生命周期与配置写操作写审计；插件包记录来源、commit/tag/SHA-256。
- 插件页面与 API token：
  - 短期 token（如 5 分钟）由管理页打开 iframe 时签发，仅允许该插件 `/plugin-api/<id>/*`；
  - 插件页面不可访问 `/api/v1` 管理 API；不可读取 Subdeck Cookie。

### FR-9 3x-ui 管理插件（首个参考插件）

#### 9.1 面板管理（多 3x-ui）

- 支持配置**多个 3x-ui 面板**，每个面板独立字段：名称/标签（如「日本 · server-zouter」「美国 · server-cc」）、地址（域名或 IP，可带端口/路径）、认证凭据（API Token 或账号密码会话）、启用状态、地区/备注；请求超时由插件全局配置（`host.v1` 不支持关闭 TLS 校验，自签证书需更换受信证书或反代）。
- 实现约定（`host.v1` `configSchema` 为静态全局配置，无法承载动态多实例字段）：多面板元数据存插件 KV `panel:<id>`；凭据用配置项 `credentialKey`（`password`，宿主加密）经 scrypt 派生密钥 + AES-256-GCM 加密后存 KV；列表不回显明文，只显示「已设置」/掩码，可轮换/清除（换密钥需重新录入凭据）。
- 面板列表展示：名称、地址、3x-ui 版本、在线状态、客户端数、入站数、最近同步时间、最近错误。
- 面板操作：添加面板、编辑配置、测试连接、立即同步、启用/停用、删除（确认）。
- 测试连接失败按类别提示（连接超时/DNS/证书/认证失败/版本不兼容/权限不足），不显示凭据或敏感响应原文。
- 支持跨面板筛选与统一操作（同步全部面板）。

#### 9.2 客户端与 Subdeck 订阅映射

- 读取每个面板的客户端与入站信息：
  - 客户端：`id`、`email`、`sub_id`、`enable`、`total_gb`、`expiry_time`、`up`/`down`、`reset`/重置日、绑定 inbound 列表；
  - 入站：`inbound id`、`remark`、`protocol`、`port`、`enable`。
- **核心映射规则：一个 3x-ui 面板的一个 client → Subdeck 一条代理订阅**：
  - 订阅名默认 `<面板名>-<client email>`（重名时追加短后缀或面板 id，规则固定可预期）；
  - 一个 client 绑定多个 inbound 时，该订阅自然包含多个节点；
  - 多个 3x-ui 面板的多个 client 各自对应多条 Subdeck 订阅；需要合并时由用户在 Subdeck 聚合中勾选组合；
  - 用户如跨多个面板，每个面板各有对应 client，映射关系稳定记录，不按数组下标匹配。
- 内容来源：
  - 现行形态（0.4.0 起，2026-12-20 用户裁决；0.4.1 起实时抓取）：映射默认**远程订阅**——插件写入「来源=远程 + 订阅地址 + `noCache:true`」（地址 = 面板订阅内容地址 + `/sub/<sub_id>`），远程订阅输出实时抓取面板、内容严格跟随面板（`triggerSync` 只清引用内容快照，不负责新鲜度）；插件不再代拉内容。**本地内容为回退模式**（内网面板被宿主地址校验拒绝时由管理员选择），行为同 0.2.0～0.3.1（插件拉取后写 content，1 MiB 上限、失败不阻塞映射）；
  - 失败不阻塞映射：拉取失败（连接/超时/非 200/空内容/宿主网络策略拒绝）时映射照常建立，`contentSynced=false` 附固定原因与时间，可手动或下一轮同步重试；
  - 插件侧写入上限 1 MiB（UTF-8 字节）：达到或超过上限不发起写入并标注「订阅内容超过上限」（宿主硬上限为 4 MiB，1 MiB 仅为通道分界）；
  - 不保存完整 `sub_id` 到公开日志、前端提示或任何落盘存储（缓存仅保存哈希与掩码；完整 `sub_id` 仅存在于同步周期内存中）；订阅内容不落盘、不入日志、不回显；订阅源凭据按敏感信息处理。
- 订阅同步模式：
  - 手动：单客户端同步 / 单面板同步 / 全部同步；
  - 自动：插件配置定时同步周期（如 5 分钟 / 15 分钟 / 1 小时 / 关闭），面板异步轮询，互不阻塞；
  - 新增客户端：在 Subdeck 创建对应订阅；
  - 客户端改动：更新对应订阅内容或来源并触发 Subdeck 刷新缓存/ETag；
  - 客户端停用/到期/删除：按明确策略停用或删除对应 Subdeck 订阅（默认停用并保留，删除需显式策略配置）；
  - 客户端 `sub_id` 变化：识别并更新映射，不重复创建订阅；
  - 面板离线：保留上次同步状态并标「同步失败/面板离线」，不影响其他面板和其他订阅；恢复后重试。
- 客户端列表必须展示：客户端名、所属面板、节点数、流量（已用/限额）、到期时间、对应 Subdeck 订阅名/状态、最近同步时间；支持按面板、同步状态、关键词筛选与搜索。
- 每行操作：打开 Subdeck 订阅（跳转订阅编辑/详情）、立即同步、更多（查看入站节点、停用/删除映射）。

#### 9.3 页面结构与交互（对应 `3xui-plugin-mockup.html`）

- 插件页面作为 iframe 嵌入 Subdeck 内容框，外层壳层/侧栏/顶栏/面包屑由 Subdeck 提供；页面本身不绘制第二套壳层。
- 页面标题行：`3x-ui 管理` + 说明「管理多个 3x-ui 面板、节点与客户端，并按客户端同步为 Subdeck 代理订阅」；右侧操作 `同步全部`、`+ 添加面板`。
- 统计条 4 卡：面板（在线数）、客户端（启用数/待同步数）、节点（VLESS / Hysteria2 数量）、最近同步时间（自动同步状态）。
- 页内标签：`面板` / `客户端与订阅` / `节点管理` 三个 tab 排在同一行，默认打开 `客户端与订阅`；共用上方统计条，切换标签不改变页面标题与顶部操作。
- 面板 tab（对应 `3xui-plugin-panels.png`）：标题「面板管理」+ 说明；工具栏 `全部 / 在线 / 离线` 筛选 + 搜索 + 刷新 + `添加面板`；表格列：面板（名称 + 版本）、地址、节点数、客户端数、最近同步、状态、操作（测试连接 / 配置 / 更多）；表格固定高度内部滚动，8–10 个面板只在本 tab 内滚动，不占用「客户端与订阅」「节点管理」首屏空间；离线面板提供重试连接。
- 客户端与订阅区：
  - 标题「客户端与 Subdeck 订阅」+ 说明「一个 3x-ui 客户端对应一条 Subdeck 代理订阅」；
  - 工具栏：筛选 `全部 / 已同步 / 待同步` + 搜索 + 刷新 + `+ 添加客户端`；
  - 数据表格列：客户端（名称 + 掩码 sub_id）、所属面板、绑定节点、流量/额度（含进度条）、到期、Subdeck 订阅（链接/状态）、同步状态/时间、操作；
  - 待同步行提供 `创建订阅` / `重试同步` 操作；异常行给出可读原因（无凭据泄露）。
- 节点管理区：
  - 标题「节点管理」+ 说明「在 3x-ui 面板创建 VLESS / Hysteria2 节点，并绑定到客户端」；
  - 工具栏：面板筛选 + 搜索 + 刷新 + `+ 创建节点`；
  - 数据表格列：节点（名称 + inbound #）、所属面板、协议徽标（VLESS + Reality / Hysteria2）、端口、绑定客户端 chips、状态、操作（绑定客户端 / 编辑 / 更多）；
  - 节点即 3x-ui inbound；绑定客户端后才会进入对应订阅。
- 添加客户端弹窗（`3xui-plugin-add-client.png` 对应）：所属面板、客户端名称/email、绑定节点多选（VLESS/HY2 卡片，选中高亮）、流量额度、到期时间、重置周期、并发 IP 限制、Subdeck 订阅名、执行说明与风险提示；提交 `创建并同步`。
- 创建节点弹窗（`3xui-plugin-create-node.png` 对应）：所属面板、节点类型切换（VLESS + Reality / Hysteria2）、节点名称、监听端口、SNI/伪装域名、Flow、Reality/TLS 参数（Public/Private Key、Short ID、Fingerprint）、端口冲突提示与写操作确认；提交 `创建节点`。
- 底部提示条：
  - 客户端 tab：同步规则与流量口径说明（3x-ui `up + down` vs VPS 双向计费约 2 倍，限额请按实际口径设置）；
  - 节点 tab：说明节点即 inbound、绑定客户端后才进入订阅、删除/解绑需检查受影响订阅并确认。
- 空态：未添加面板 → 说明 + `添加面板`；无客户端/无节点 → 各自说明；加载/错误态可重试。
- 响应式：390px 单列、表格可改为卡片行或横向滚动（不溢出视口）；深浅色与原内容框风格一致。

#### 9.4 流量与计费口径

- 展示 3x-ui 客户端的 `up`、`down` 与合计 `up + down`（分别展示或汇总均可，需标明口径），限额取 `total_gb`（bytes 换算统一按 GiB 或 GB 并注明）。
- 显示到期时间、重置周期/重置日、启用/停用状态；到期/超限可在列表标出。
- 明确提示：3x-ui 统计的是客户端↔VPS 单段流量；若 VPS 服务商按双向（上行+下行）计费，服务商侧约是 3x-ui `up + down` 的 2 倍，限额设置需按实际口径换算；可提供只读说明文案，不在首版自动换算。
- 流量数据只读展示为主；首版不要求插件代理计费/扣费；如需禁用/重置等 3x-ui 写操作，默认需管理员确认并写审计。

#### 9.5 节点（inbound）创建与管理

- 插件支持在已配置的 3x-ui 面板中通过 3x-ui API 创建/编辑/启停/删除节点（inbound）：
  - 协议模板：VLESS + Reality、Hysteria2（后续可扩展其他原生协议）；
  - VLESS + Reality 字段：节点名称、监听端口、SNI/伪装域名、Flow（默认 `xtls-rprx-vision`）、Reality Public/Private Key、Short ID、Client Fingerprint、传输方式；
  - Hysteria2 字段：节点名称、监听端口（UDP）、TLS 证书/SNI、认证密码、上下行限速（如支持）；
  - 创建前检查同面板端口/tag/名称冲突；参数由 3x-ui 校验，失败返回可读原因；
  - 创建成功后在节点列表展示，可绑定到客户端；创建节点本身不自动重启面板；
  - 删除节点前检查绑定客户端/受影响订阅，要求确认并写审计；不静默删除在用节点。
- 节点列表展示：节点名/备注、inbound id、所属面板、协议徽标、端口、绑定客户端、启用状态、最近同步/错误；支持按面板筛选与搜索。
- 节点操作：创建节点、编辑配置、绑定客户端、启停、删除；所有写操作写审计。
- 远程 3x-ui 节点（3.x `nodes` 表）如通过面板 API 管理，按同一节点视图展示；在一台全新服务器安装 3x-ui 不属于插件功能范围。

#### 9.6 客户端创建与节点绑定

- 插件支持在 3x-ui 面板中创建客户端（client），并自动在 Subdeck 创建对应代理订阅：
  - 字段：所属面板、客户端名称/email（面板内唯一）、绑定节点（多选该面板 inbound）、流量额度 `total_gb`、到期时间、重置周期/重置日、并发 IP/设备限制、启用状态、Subdeck 订阅名（默认 `<面板名>-<email>`）；
  - 绑定多个节点时，该客户端订阅自动包含多个节点；同一客户端在多个节点上的流量按 3x-ui 同 email 合并计入同一额度；
  - 3x-ui 生成唯一 `sub_id` 与凭据；插件记录 `面板 + client + sub_id ↔ Subdeck 订阅` 稳定映射，不按数组下标；
  - 执行顺序：3x-ui 创建 client 并绑定节点 → Subdeck 创建/更新代理订阅 → 记录映射 → 触发订阅刷新；任一步失败保留「待同步」可重试，幂等且不重复创建 client/订阅；
  - 支持编辑客户端（额度/到期/节点绑定/启停）、重置流量、停用/启用、删除；删除客户端需确认并明确对应 Subdeck 订阅停用或保留；变更后同步刷新订阅。
- 客户端创建弹窗交互（对应 `3xui-plugin-add-client.png`）：多选节点卡片、额度/到期/重置/IP 限制、Subdeck 订阅名、执行说明与风险提示；按钮 `创建并同步`。
- 节点绑定也可在节点管理页从节点侧选择客户端，或客户端编辑页从客户端侧多选节点，二者结果一致并写审计。

#### 9.7 安全、错误与审计

- 不直接读写 Subdeck 主库：通过宿主 API 创建/更新/停用/删除代理订阅，并触发订阅同步/缓存刷新。
- 面板凭据、客户端 sub_id 等敏感信息不进入日志、错误提示、页面 URL、公开响应或审计详情。
- 所有写操作（添加/编辑/删除面板、创建/编辑/删除节点、创建/编辑/删除客户端、节点绑定变更、同步创建/停用/删除订阅、3x-ui 写操作）写审计，记录插件 id、面板、节点/客户端标识（非敏感）、结果摘要。
- 网络失败、认证失败、3x-ui 版本不兼容、sub_id 冲突、订阅创建失败等均需可读错误类别；重试幂等，不重复创建订阅。
- 多面板并发同步设置上限与超时，单个面板慢/失败不阻塞其他面板。

### FR-10 审计与可观测

- 审计事件：`plugin.install`、`plugin.start`、`plugin.stop`、`plugin.restart`、`plugin.upgrade`、`plugin.rollback`、`plugin.uninstall`、`plugin.config_update`、`plugin.token_issue`、`plugin.api_denied` 等；记录插件 id/版本/来源摘要/操作结果，不记录密钥。
- 日志：插件日志保留与脱敏规则、下载/复制；插件崩溃错误摘要展示。
- 健康检查：插件提供 `ready` 消息或健康检查回调；管理页显示最近健康时间/错误。
- 统计：插件数量、运行状态、资源占用（数据目录大小/进程内存可选）。

## 5. 数据模型（草案）

```sql
-- plugins
id TEXT PRIMARY KEY,
name TEXT NOT NULL,
version TEXT NOT NULL,
type TEXT NOT NULL,
source_kind TEXT NOT NULL,        -- repo | upload
source_url TEXT,
source_ref TEXT,                  -- tag/commit
checksum TEXT,
manifest_json TEXT NOT NULL,
permissions_json TEXT NOT NULL,
status TEXT NOT NULL,             -- stopped|starting|running|stopping|error|updating
enabled INTEGER NOT NULL DEFAULT 1,
menu_json TEXT,
active_version TEXT,
last_error TEXT,
installed_at TEXT NOT NULL,
updated_at TEXT NOT NULL;

-- plugin_configs
plugin_id TEXT PRIMARY KEY,
config_encrypted TEXT NOT NULL,   -- AES-256-GCM
updated_at TEXT NOT NULL;
```

插件业务数据不建主库表，由插件在 `plugins-data/<id>/` 内自管。

## 6. 管理 API（草案）

| 方法/路径 | 说明 |
| --- | --- |
| `GET /api/v1/plugins` | 插件列表、状态、健康、可升级信息 |
| `POST /api/v1/plugins/preview` | 解析 Git 仓库或上传包，返回 manifest/权限/校验信息 |
| `POST /api/v1/plugins/install` | 安装并启动 |
| `POST /api/v1/plugins/:id/start\|stop\|restart` | 生命周期操作 |
| `POST /api/v1/plugins/:id/upgrade` | 升级（可选 version/ref） |
| `POST /api/v1/plugins/:id/rollback` | 回滚上一版本 |
| `DELETE /api/v1/plugins/:id` | 卸载（query/body: deleteData） |
| `GET/PUT /api/v1/plugins/:id/config` | 读取（脱敏）/保存配置 |
| `GET /api/v1/plugins/:id/logs` | 日志查询/下载 |
| `POST /api/v1/plugins/check-updates` | 检查更新 |
| `GET /api/v1/plugins/:id/ui-token` | 短期插件页面 token |

所有写接口：管理员会话 + CSRF；写审计；插件 API 走独立 `/plugin-api/:id/*` 路由与插件 token（不开放 `/api/v1`）。

## 7. 界面与交互规格

- 管理页使用 Subdeck 原生组件风格，遵循 `DESIGN.md` 与 `tokens.css`：
  - 深色 Graphite Cyan / 浅色 Steel Cyan；浮动玻璃侧栏 + 顶栏 + 内容框；
  - 内容卡 12px 圆角、顶光渐变、`shadow-card`；状态 chip 28 高；操作按钮 32/36/40/44 高、移动端命中 ≥40；
  - 间距使用 8 的倍数；页面标题 22/600，卡片标题 18/600，正文 15/1.6，元信息 13，提示 12；
  - 内容框固定高度，内部唯一滚动；
  - 390px 单列、无横向溢出；深浅色对比达标；键盘顺序与视觉一致。
- 管理页布局：
  - 页头：标题 + 一行说明 + 右侧 `检查更新`、`添加插件`（主按钮 accent）；
  - 统计条 4 卡（已安装/运行中/已停止/可升级）；
  - 筛选标签 + 搜索框；
  - 插件卡片网格（3 列桌面 / 2 列中屏 / 1 列移动）；
  - 卡片操作区固定，主操作「打开」+ 启停/重启/配置/更多。
- 添加插件弹窗：来源切换（Git 仓库 / 上传包）→ 预览 manifest 与权限确认 → 安装进度/结果。
- 升级确认弹窗：版本 old→new、更新说明、权限差异、数据迁移/回滚提示。
- 配置弹窗：按 schema 渲染，密码字段掩码，保存后提示生效方式。
- 插件页面：内容框内 iframe，不出现第二套侧栏/顶栏；提供加载失败/插件未启动/无权限的内容框错误态。

## 8. 非功能需求

- 性能：插件管理列表 < 200ms（本地 SQLite）；启停操作异步反馈，健康检查超时默认 10s；插件通信不阻塞主事件循环。
- 稳定性：单个插件崩溃/卡死不影响 Subdeck 其他页面；服务关闭时先停插件子进程并等待预算（复用关闭预算机制）。
- 可维护性：宿主 API 版本化；插件不依赖 Subdeck 内部源码；插件管理页与插件页面解耦。
- 数据安全：密钥只存加密配置；日志/错误/审计不出现明文 token/密码/Cookie；插件数据目录按插件隔离。
- 兼容性：旧版本 Subdeck 不加载未知插件；升级/回滚兼容检查；`dataVersion` 迁移幂等。
- 依赖：Subdeck 镜像不新增运行时依赖；插件依赖在安装/升级时按 `package-lock.json` 一次性执行 `npm ci --omit=dev --ignore-scripts`，启动/运行时不安装；不做插件市场。

## 9. 验收标准

1. 可上传插件包或输入 Git 仓库完成安装；manifest 解析、权限确认、安装路径/版本目录、校验与失败清理正确。
2. 插件列表显示安装数/运行/停止/可升级状态；添加、启动、停止、重启、升级、回滚、卸载均可用并写审计。
3. 启用的插件在侧栏「扩展」分组出现菜单；点击进入 `/plugins/<id>`，内容框内 iframe 正常显示，顶栏/侧栏仍为 Subdeck；主题切换同步；停用后菜单隐藏。
4. 插件配置表单按 schema 渲染，密钥字段加密保存、不回显；配置变更后按需重启生效。
5. 插件数据写入 `plugins-data/<id>/`，日志独立保存且脱敏；Subdeck 备份/恢复包含插件代码、配置、数据；升级失败可回滚。
6. 插件只能调用声明的宿主 API；未授权调用被拒绝并写审计；插件页面 token 不能访问管理 API/Cookie。
7. 3x-ui 管理插件：
   - 可添加/编辑/测试/启停/删除多个 3x-ui 面板，凭据加密保存不回显；
   - 可创建/编辑/删除 VLESS + Reality、Hysteria2 节点（inbound），检查端口冲突，删除前检查受影响客户端并要求确认；
   - 可创建客户端并多选绑定节点、设置独立流量额度/到期/重置/IP 限制，并自动在 Subdeck 创建对应订阅映射；编辑客户端/节点绑定后更新映射（订阅内容写入已接入：`contentSynced` 真实反映写入结果与失败原因，见 9.2 内容来源）；
   - 页面包含「客户端与订阅」「节点管理」两个 tab；读取 client/inbound 并展示客户端名、面板、绑定节点、流量 up/down/额度、到期、Subdeck 订阅映射、同步状态；
   - 按「一个 3x-ui 客户端 → 一条 Subdeck 代理订阅」手动与定时同步，新增/更新/停用/删除/离线/重试幂等且不重复建订阅；
   - 内网 3x-ui 通过 `allowPrivateNetwork` + 宿主统一出站客户端访问；本地 content 订阅同步按 9.2 内容来源规则验收（成功写入、失败不阻塞映射、1 MiB 上限）；
   - 页面在 Subdeck 内容框内 iframe 展示，深浅色/390px 正常，不出现第二套壳层；
   - 流量口径与 VPS 双向计费差异有清晰提示。
8. 页面在 1440/900/390 宽度与深/浅主题下布局正确、无横向溢出、键盘可达；空态/加载/错误态齐全。
9. `npm run gate:dev`/`gate:test`、`docs:check`、`licenses:check`、`public:check` 通过（实现阶段适用）。

## 10. 里程碑

- **M1 需求与原型确认**：本需求文档 + HTML 效果图确认。
- **M2 插件宿主 MVP**：manifest、子进程运行、安装/启停/配置/日志、管理页、内容框路由。
- **M3 3x-ui 连接器插件**：多面板配置、节点/客户端管理、client→Subdeck 订阅映射与订阅内容同步（0.2.0 已落地；兼容 >=4.26.0）。
- **M4 升级/回滚/备份完善 + WorkBuddy 适配器封装**：插件侧 OpenAI 兼容网关已随 v0.2.0 落地（公共路由 + 流式 SSE + `host.http.stream` 出站）；升级/回滚/备份完善为后续迭代。

## 11. 风险与待确认

- 插件无强沙箱：需确认只安装受信任插件；是否启用 Node 权限限制参数。
- WorkBuddy2api 运行语言/形态：已关闭——在插件内以 Node（零运行时依赖）实现，不经外部可执行文件或外部服务。
- 3x-ui 订阅内容获取方式：2026-12-20 用户再裁决为「远程订阅为默认」（插件写入来源与地址，内容由 Subdeck 引擎按地址获取；本地内容为回退模式）；宿主 `subscriptions.content.write` 已于 4.26.0 提供，插件 0.4.0 已实现。
- 3x-ui 流量口径：`up + down` 与 VPS 双向计费约 2 倍差异，需要在 UI/文档提示。
- 插件页面视觉与 a11y：需要提供 Subdeck CSS 变量/主题契约，复杂第三方页面由插件自行负责适配。
