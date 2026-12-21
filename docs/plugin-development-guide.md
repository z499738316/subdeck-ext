# Subdeck 插件开发规范（host.v1）

> 适用对象：在 `subdeck-ext` 仓库开发 L2 业务插件（`connector` / `ai-adapter` / `utility`）的开发者。
> 契约来源：Subdeck 主仓库 `docs/plugin-host.md` 与 `contracts/openapi.json`（L2 插件宿主）。本文与宿主契约冲突时，**以宿主契约为准**并修正本文。
> 注意：本文只覆盖 L2 插件宿主（`apiVersion: "host.v1"`）；主仓库的 L1 单文件规则转换插件是独立系统，规则不同，勿混用。

## 1. 快速开始

### 1.1 目录结构

单仓库多插件，每个插件一个独立目录，目录名与 manifest `id` 一致：

```text
plugins/<plugin-id>/
  plugin.json          # 必需：manifest
  package.json         # 必需：ESM；含 name/version/scripts（Node 26）
  package-lock.json    # 必需：提交锁文件（含生产依赖时宿主必须用它安装）
  src/ 或 dist/        # 运行入口；无构建插件可直接 src/index.js
  ui/                  # 可选：插件页面（ui.entry 必须位于 ui/ 下）
  test/                # 必需：自动化测试（Node 内置测试运行器）
  README.md            # 推荐：用途、配置项、权限说明
```

约定：

- **零构建优先**：插件直接以 ESM JavaScript 编写运行入口（如 `src/index.js`），`manifest.entry` 指向它。
- **使用 TypeScript 时**：源码写 `src/`，构建产物提交到 `dist/`，`manifest.entry` 指向 `dist/index.js`；不要把构建步骤放到插件运行时或 `postinstall`，宿主安装时只执行 `npm ci --omit=dev --ignore-scripts`。
- **依赖最小化**：能只用 Node 标准库和宿主 API 就不加依赖。新增生产依赖必须有 `package-lock.json`，且不能依赖生命周期脚本。
- **不提交** `node_modules/`、`.env`、日志、测试临时数据。

### 1.2 创建新插件

```bash
cd subdeck-ext
npm run new-plugin -- --id my-plugin --name "我的插件" --type connector
cd plugins/my-plugin
npm test
cd ../.. && npm run validate
```

`new-plugin` 从 `templates/plugin-template/` 复制并替换占位内容（`<plugin-id>`、`<Plugin Name>`、`<插件名称>`、`<描述>`）。

### 1.3 本地检查与测试

```bash
npm run validate         # 校验所有 plugins/*/plugin.json、入口、UI、锁文件与禁用模式
npm test                 # 运行所有 plugins/*/test/*.test.mjs
npm run check            # validate + test
```

插件目录内：

```bash
cd plugins/<id>
npm test                 # node --test test/*.test.mjs
```

### 1.4 安装到 Subdeck

宿主插件管理页支持两种来源：

1. **Git 仓库**：公开 GitHub / Gitee 仓库，填写仓库 URL、仓库内路径（如 `plugins/<id>`）、分支/Tag/Commit；推荐固定 Tag 或 Commit。
2. **本地上传**：zip 或 `.tar` / `.tar.gz` / `.tgz`。`plugin.json` 必须位于包根或唯一顶层目录；包内只放白名单文件（不含 `test/`、`node_modules/`、点文件、符号/硬链接）。从已提交的 commit 导出并组装：

```bash
set -euo pipefail
COMMIT=<commit-sha>; ID=<plugin-id>
WORK=$(mktemp -d); STAGE=$(mktemp -d)     # 每次全新目录
git archive --format=tar "$COMMIT" "plugins/$ID" | tar -xf - -C "$WORK"
# 按插件实际具备的文件取舍（如无 ui/ 或 package-lock.json 则去掉对应项）
cp -r "$WORK/plugins/$ID/plugin.json" "$WORK/plugins/$ID/package.json" "$WORK/plugins/$ID/package-lock.json" \
      "$WORK/plugins/$ID/README.md" "$WORK/plugins/$ID/src" "$WORK/plugins/$ID/ui" "$STAGE/"
tar -C "$STAGE" --sort=name --mtime='2026-01-01 00:00:00Z' --owner=0 --group=0 --numeric-owner \
    -c plugin.json package.json package-lock.json README.md src ui | gzip -n > "/tmp/$ID.tgz"
tar -tvzf "/tmp/$ID.tgz"                  # 核对条目；上传后把预览返回的 archiveSha256 与本地 sha256sum 逐字符比对
rm -rf "$WORK" "$STAGE"
```

不要直接上传 `tar -C plugins/<id> .` 或 `git archive … plugins/<id>` 的产物：前者会把 `test/`、本地依赖目录打进包，后者是两层嵌套（宿主判 `invalid_package`）。

上传包限制：压缩包 ≤20 MiB；解压后（不含依赖）≤100 MiB、≤2000 文件；含依赖安装后版本目录 ≤300 MiB、≤20000 文件；禁止符号链接、硬链接、路径穿越、隐藏文件依赖等。

推送到远端前必须用户明确确认；插件升级同样需要管理员在宿主确认权限变化。

## 2. Manifest（`plugin.json`）

`plugin.json` 位于包根（或压缩包唯一顶层目录），≤64 KiB；**未知字段直接拒绝**（`manifest_invalid`）。

### 2.1 顶层字段

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `apiVersion` | 是 | 固定 `"host.v1"` |
| `id` | 是 | `^[a-z][a-z0-9-]{0,38}[a-z0-9]$`（2–40 字符），安装后不可变 |
| `name` | 是 | 1–60 字符纯文本 |
| `version` | 是 | `x.y.z`（semver），1–20 字符 |
| `type` | 是 | `connector` \| `ai-adapter` \| `utility` |
| `entry` | 是 | 插件根内 `.js` / `.mjs` 相对路径；禁止绝对路径与 `..` |
| `description` | 否 | ≤200 字符纯文本 |
| `compatibility` | 是 | `{ "subdeck": ">=4.24.0" }`；支持精确版本或空格连接的 `>= > <= < =`，必须匹配当前 Subdeck |
| `permissions` | 否 | 缺省无权限；字段见 §2.2 |
| `ui` | 否 | `{ "entry": "ui/index.html" }`；只能位于 `ui/` 下 `.html` |
| `menu` | 否 | `{ "label": "≤20 字符", "icon": "内置图标名", "path": "/plugins/<id>" }`；声明 `menu` 必须同时声明 `ui` |
| `dataVersion` | 否 | ≥1 整数，默认 1；升级不得降低 |
| `configSchema` | 否 | ≤50 项，字段见 §2.3 |
| `configReload` | 否 | `"restart"`（默认）或 `"live"` |

`menu.icon` 只能使用宿主内置图标（未知名称回退 `puzzle`）：
`puzzle`、`server`、`terminal`、`database`、`cloud`、`shield`、`link`、`bell`、`globe`、`activity`、`plug`、`settings`。

最小 manifest 示例：

```json
{
  "apiVersion": "host.v1",
  "id": "example-plugin",
  "name": "示例插件",
  "version": "1.0.0",
  "type": "utility",
  "description": "最小示例插件",
  "entry": "src/index.js",
  "compatibility": { "subdeck": ">=4.24.0" },
  "configReload": "live",
  "permissions": {
    "network": [],
    "allowPrivateNetwork": false,
    "hostApi": ["config.read", "log.write"]
  },
  "ui": { "entry": "ui/index.html" },
  "menu": { "label": "示例插件", "icon": "puzzle", "path": "/plugins/example-plugin" },
  "configSchema": []
}
```

### 2.2 权限（`permissions`）

权限必须显式声明、最小化；缺省没有任何权限。

| 字段 | 说明 |
| --- | --- |
| `network` | 出站域名白名单数组（≤50 项）。支持精确主机、`*.example.com` 后缀通配、`*`，可带 `:port`；禁止路径、凭据、查询串。大小写归一。 |
| `allowPrivateNetwork` | 布尔，默认 `false`。仅当确实需要访问内网/回环面板时显式 `true`，且此时 `network` 不能为空。`http://` 仅允许在 `allowPrivateNetwork=true` 且目标为私网地址时使用。云元数据地址始终拒绝。 |
| `publicHttp` | 布尔，默认 `false`。显式 `true` 后插件才可经公共路由 `/plugin-http/<id>/*` 对外提供 HTTP 接口（旧 manifest 无该字段按 false 兼容且不重确认；升级 false→true 触发管理员权限确认「公共 HTTP 路由」并阻断自动更新）。声明 `true` 时校验器要求：`compatibility.subdeck` 下限不低于 `4.25.0`，且入口源码静态可见 `handleHttp` 导出（校验器不 `import()` 插件入口）。 |
| `hostApi` | 只能从以下 11 个 token 中选择，不能重复：`config.read`、`storage.kv`、`http.request`、`subscriptions.read`、`subscriptions.write`、`subscriptions.content.write`、`aggregates.read`、`aggregates.write`、`resources.read`、`notifications.emit`、`log.write`。 |

多面板连接器（面板地址由用户动态填写）通常需要 `network: ["*"]` 与 `allowPrivateNetwork: true`，宿主预览时会给出通配/内网风险提示；这是预期行为，应在 README 说明。

### 2.3 `configSchema`

静态全局配置项，≤50 个；不适合存放会动态增减的实例列表（如多个面板），实例数据放 `storage.kv` 或 `PLUGIN_DATA_DIR`（见 §5）。

每个字段只允许：`key`、`label`、`type`、`required`、`default`、`placeholder`、`help`、`pattern`、`min`、`max`、`options`。

| 属性 | 规则 |
| --- | --- |
| `key` | `^[a-zA-Z][a-zA-Z0-9_]{0,63}$`，不重复 |
| `label` | 1–60 字符 |
| `type` | `string` \| `password` \| `url` \| `number` \| `boolean` \| `select` \| `list` |
| `required` | 布尔；必填缺失时插件派生 `needsConfig`，拒绝启用/启动 |
| `default` | 类型需匹配字段类型 |
| `placeholder` / `help` / `pattern` | 字符串；`help` ≤200；`pattern` 必须是安全子集正则（≤200，不支持前后查找/反向引用/嵌套量词） |
| `min` / `max` | 有限数值，`min <= max` |
| `options` | `select` 必填，1–100 项 `{value,label}` |

`password` 是**唯一**加密/掩码类型：宿主用 `secret.key` 派生的 AES-256-GCM 加密保存，**永不回显**；页面只显示「已设置/未设置」。保存语义：省略该字段 = 保留原值；`null` = 清除；非空字符串 = 设置（空字符串不修改）。

## 3. 插件入口与生命周期

`manifest.entry` 是 ESM 模块，按需命名导出：

```js
export async function activate(host) {}                      // 必填
export async function deactivate() {}                        // 可选
export async function migrate(host, { from, to }) {}         // dataVersion 提升时必需
export async function handleApi(request) {}                  // 可选：页面/外部调用插件 API
export async function handleHttp(request, response) {}       // 可选：公共路由 /plugin-http/<id>/*（需 permissions.publicHttp: true，见 §4.7）
export async function configChanged(host) {}                 // configReload: "live" 且配置变更时调用
```

### 3.1 启动流程

1. 宿主以独立 Node 子进程运行插件（`--permission` + 堆上限 128 MiB），工作目录为 `PLUGIN_DATA_DIR`。
2. 环境变量只有：`PLUGIN_ID`、`PLUGIN_VERSION`、`PLUGIN_DATA_DIR`、`PLUGIN_API_VERSION=host.v1`。
3. 若 `dataVersion` 提升，先调用 `migrate(host, {from, to})`；失败或缺少导出 → `data_migration_failed`（宿主恢复升级前快照并回滚）。
4. 调用 `activate(host)`；`activate` 完成后宿主标记 `ready`。启动超时 10 秒；未捕获异常/崩溃 → `crash`；堆超限/超时 → `error`/`memory_limit`。
5. 健康检查 30 秒周期、3 秒超时，连续 2 次失败转 `error`。`activate` 中不要做长耗时同步初始化（如全量面板网络同步），可先注册定时器/按需执行。
6. 自动重启默认关闭；开启后 10 分钟内最多 1 次。

运行限制：

- 不能向宿主或其他进程发信号（`process.kill`/`_kill`/`_debugProcess`/`_debugEnd` 被禁用），`process.send` 被隐藏；只能用 `host` 对象与宿主交互。
- 不能直接启动子进程、worker、加载原生 addon/FFI 或打开 inspector（Node 权限模型拒绝）。
- 只能读写 `PLUGIN_DATA_DIR`；插件代码目录只读；不能访问网络（除 `host.http.request`）、数据库或 `secret.key`。
- RSS ≈256 MiB 上限，IPC 负载 ≤1 MiB，并发宿主调用 ≤8。

### 3.2 停止与配置热更新

- `deactivate()`：清理定时器、释放内存状态；停止宽限 5 秒，之后宿主强制回收进程组。不要在 `deactivate` 中执行长耗时网络请求。
- `configChanged(host)`：仅在 `configReload: "live"` 且管理员保存配置后调用；重启定时器/重读配置。`configReload: "restart"` 时宿主重启插件，不调用该函数。

### 3.3 数据迁移

- 修改存储结构时提升 `dataVersion` 并提供 `migrate(host, {from, to})`；迁移必须**幂等**，可重复执行。
- 迁移失败不得损坏原数据：宿主会在升级前自动创建数据快照（`plugin-snapshots/`），失败时恢复快照并回滚旧版本。

### 3.4 `handleApi(request)`

插件页面通过 `/plugin-api/<id>/*`、请求经宿主转发到 `handleApi`。`request` 结构：

```js
{
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: '/clients',                 // 去掉 /plugin-api/<id> 前缀后的子路径
  query: { panelId: 'p1' },        // 仅字符串/数字/布尔值
  headers: { 'content-type': 'application/json', accept: '...' }, // 仅安全白名单
  body: '{"email":"a@b"}',          // 原始字符串，≤1 MiB
  contentType: 'application/json',  // 已去参数、小写
}
```

返回值必须为对象：

```js
{ status: 200, contentType: 'application/json', body: JSON.stringify(data) }
// contentType 仅允许 'application/json' 或 'text/plain'；body 也可以直接返回可序列化对象（is JSON 时）
```

限制：状态码 200–599；响应体 ≤1 MiB；超时 30 秒；任何异常会被宿主映射为固定安全错误（不暴露堆栈）。建议统一返回：

```js
function json(status, data) {
  return { status, contentType: 'application/json', body: JSON.stringify(data) };
}
function error(status, code, message, extra = {}) {
  return json(status, { error: { code, message, ...extra } });
}
```

不要依赖宿主注入请求头中的 Cookie；`/plugin-api` 只认短期插件 token。

宿主转发细节（实测）：无请求体的 GET/DELETE 在非 JSON `Content-Type` 下可能以字符串 `"[object Object]"` 传入 `request.body`。插件应忽略 GET/HEAD 的请求体，并在非 `application/json` content-type 时把该形式视为空请求体（参考 `plugins/xui-connector/src/service.js` 的 `parseRequestBody`）。

### 3.5 `handleHttp(request, response)`（公共路由；需 `permissions.publicHttp: true`）

插件入口导出 `async function handleHttp(request, response)` 后，宿主把 `/plugin-http/<id>/*` 的请求交给它（路径、方法、限额、响应头白名单、固定安全头与 CORS 由宿主负责；详见 `docs/plugin-host.md`「公共插件路由」「`handleHttp` 与 IPC 流式通道」）。语义要点：

- **可并发重入**：同一进程内会并发调用多个请求；请求态必须放在每次调用的闭包/局部变量中，不得放在模块级可变状态里（模块级只保留 `service` 之类只读引用）。
- `request`（只读）：`method`（大写）、`path`（解码后的子路径，`/` 开头）、`query`、`headers`（小写白名单，含宿主生成的 `x-request-id`；入站的 `authorization`/`x-api-key`/`x-session-id`/`user-agent` 等原样透传，但 `Cookie`/`Origin`/`X-Forwarded-*` 不转发）、`requestId`、`body`（`AsyncIterable<Uint8Array>`，块 ≤16 KiB，按需拉取；未消费时宿主丢弃剩余请求体）、`signal`（客户端断开/超时/停用/关闭时中止；中止后 `body` 迭代抛 `code:'aborted'`）。
- `response`：`status(200–599)`、`setHeader(name, value)`（仅发头前；白名单：`content-type`、`content-disposition`、`retry-after`、`www-authenticate`、`openai-processing-ms`、`x-ratelimit-*`；非法/禁止头抛 `invalid_response`）、`write(chunk)`（Promise；UTF-8/原始字节 ≤16 KiB；首次写自动发头；背压由宿主信用窗口控制；`end` 后 reject `closed`，取消后 reject `aborted`）、`end(chunk?)`、`json/text`、`signal`、只读 `writableEnded`。
- **发头前**可改状态码/响应头；**发头后**再改状态码或设置非白名单头会抛 `invalid_response`，已输出后抛异常等价于连接中止（不会补帧）。因此已输出后的错误必须自己写成协议内错误帧（如 SSE `data: {"error":...}`）再 `end()`。
- 宿主不解析/校验请求体与响应体内容：插件必须自管鉴权（`Authorization`/`X-API-Key`，不接受 query/请求体传 Key）、插件侧体量上限、脱敏、输出白名单，并捕获所有异常（宿主启动参数不含 `--unhandled-rejections`，未处理拒绝会退出进程；自动重启默认关闭）。
- 必须显式设置 `content-type`（宿主默认 `application/octet-stream`）；不要返回 `text/html`。
- 宿主对公共路由不写成功访问审计（仅宿主侧拒绝与出站流审计）；需要取证时插件经 `host.log.write` 写脱敏的结构化日志（每请求 ≤2 行、不含 Key/凭据/正文）。
- 路径/方法/`OPTIONS` 预检/405/路径穿越/非法 query/`pat_` 前缀拒绝/`Cookie` 不转发/限流/并发/响应总时长与体量上限/固定安全头与 CORS 均由宿主负责；不要重复实现，也不能依赖宿主未承诺的行为。
- 反向代理：`/plugin-http/` 前缀需单独配置 nginx location（关闭响应与请求缓冲、`client_max_body_size` ≥ 34m、`proxy_read_timeout`/`proxy_send_timeout` 1800s、关闭压缩缓存；不记录 `Authorization`/`X-API-Key` 与正文）。

## 4. 宿主 API（`host`）

`host` 是唯一外部交互面，未列方法不可用。每次调用都经过权限二次校验、限流与错误映射；抛出错误时带有 `error.code`（如 `permission_denied`、`network_denied`、`rate_limited`、`invalid_params`、`revision_conflict`、`not_found`）。

限流（每插件）：读 600 次/分；写 60 次/分；`http.request` 120 次/分且并发 ≤8；`host.http.stream` 独立桶 120 次/分、并发每插件 ≤8；`notifications.emit` 30 次/分；`log.write` 600 次/分。超限返回 `rate_limited`。

### 4.1 `host.config.get()`

- 权限：`config.read`。
- 返回当前插件配置对象：普通字段值 + 已解密的 `password` 字段值（明文仅在本插件进程内存中）。
- 敏感值不要写日志或返回前端；不要把 `password` 字段作为多实例凭据容器（实例列表可能动态增长且需要按实例轮换）。

### 4.2 `host.storage.kv.*`

- 权限：`storage.kv`。
- 方法：`get(key)`、`set(key, value)`、`delete(key)`、`list(prefix?)`。
- 键：`^[a-zA-Z0-9._:-]{1,128}$`；值必须可 JSON 序列化且 ≤64 KiB；最多 1000 键、总量 ≤1 MiB；保存在 `plugins-data/<id>/kv.json`，随备份。`get` 不存在返回 `null`；`list` 返回 `{ keys: string[] }`（已排序）。
- 与 `PLUGIN_DATA_DIR` 文件相比：KV 由宿主统一原子写入，但**不加密**、单值 ≤64 KiB。大的缓存/日志/文件放 `PLUGIN_DATA_DIR` 下，用 `node:fs` 原子写（临时文件 + rename），不要读取目录外路径。

### 4.3 `host.http.request(req)`

- 权限：`http.request` + `network` 白名单匹配；内网/回环目标另需 `allowPrivateNetwork: true`。
- 参数：`{ url, method?, headers?, body?, timeoutMs? }`；仅 `GET/HEAD/POST/PUT/PATCH/DELETE`；请求体 ≤1 MiB 字符串；`timeoutMs` 100–30000（默认 10000）；URL 中不能带 `username:password`；不可设置逐跳头（`Host`、`Connection`、`Content-Length` 等）。
- 返回：`{ status, headers, body }`。`headers` 键为小写，`set-cookie` 合并为字符串（响应头 ≤100 个）；`body` 为 UTF-8 文本，≤5 MiB。
- 策略：
  - 每次请求与每次重定向（最多 3 跳）都重新 DNS 解析并校验协议/主机/端口/私网/白名单；连接固定已校验 IP，防止 DNS rebinding。
  - 默认只允许 HTTPS；`http://` 仅在 `allowPrivateNetwork=true` 且目标为私网（literal 或解析后全部私网）时允许。
  - 私网/回环/链路本地/组播/保留/CGNAT 默认拒绝；云元数据地址始终拒绝。
  - 禁止 HTTPS → HTTP 降级；跨主机重定向剥离 `Authorization`、`Cookie`、`Proxy-Authorization` 及含 token/secret/api-key/auth 字样的头（同主机重定向保留）。
  - 不支持关闭 TLS 校验；面板使用自签证书时需在 3x-ui 侧换用受信证书或前置反代。
  - 请求/响应正文、query、凭据不会写入宿主日志/审计；但插件仍应避免用 `log.write` 打印它们。
- 错误分类：`network_denied`（白名单/私网/元数据/DNS 失败/响应超限）、`rate_limited`、`invalid_params`、`internal`（超时等，检查 `error.code` / message 并做可读映射）。网络异常不要直接把原始错误文本返回给前端。

### 4.4 `host.subscriptions.*`

- 权限：`subscriptions.read` / `subscriptions.write`；内容/来源字段（`source`/`url`/`content` 等）另需 `subscriptions.content.write`（字段级权限：`create` 含内容字段需两者，`update` 按字段类别）。
- 方法：`list()`、`get(id)`、`create(input)`、`update(id, input, expectedRevision)`、`delete(id, expectedRevision)`、`triggerSync(id)`。
- 投影字段（严格 15 字段）：`{ id, name, displayName, remark, tag, enabled, source, mergeSources, host, urlCount, processCount, noCache, noFlow, revision, updatedAt }`（安全字段，绝不返回 `url`/`content`/`ua` 等正文）。`list()` 返回 `{ items: [...] }`。
- `create(input)`：`input` 允许 `{ name（必填，trim 1–128，不含 /）, displayName?, remark?, tag?, enabled?, source?, url?, content?, mergeSources?, ua?, subUserinfo?, noCache?, noFlow?, process? }`；`source` 缺省 `remote`，远程订阅必须带 URL；`source: 'local'` + `content` 为本地内容订阅；重名返回 `already_exists`。
- `update(id, input, expectedRevision)`：不接受 `name`（订阅名创建后不可变，同值也 `invalid_params`）；`expectedRevision` 必须是当前 `revision`（不透明字符串，`rev_` + 43 位 base64url）；冲突返回 `revision_conflict`，需重新读取再重试；同值更新幂等（不推进 revision/updatedAt）。
- `content` 上限 4 MiB（UTF-8 字节与字符数均计）且不含控制字符（允许 `\t`/`\n`/`\r`）；超 1 MiB 的写入走大调用通道（在途最多 2 个）。
- `delete(id, expectedRevision)`：需 `expectedRevision`；写操作均写宿主审计（只记 id/revision/结果，不含内容）。
- `triggerSync(id)`：清理引用聚合内容快照并执行待清理对账，不主动抓取远程 URL；返回 `{ok:true,id,synced:true}`。
- **订阅内容写入（宿主 4.26.0 起）**：具备 `subscriptions.content.write` 的插件可经 `create/update` 写入本地订阅内容；`permission_denied`、`rate_limited` 等失败须如实标注，不得绕过宿主直连数据库或改用其它出站通道。

### 4.5 其他 API

| API | 权限 | 说明 |
| --- | --- | --- |
| `host.aggregates.list()` / `get(id)` | `aggregates.read` | 安全投影 `{id,name,kind,enabled,revision,updatedAt}` |
| `host.aggregates.update(id, input, expectedRevision)` | `aggregates.write` | `input` 仅 `{name?, enabled?}`，CAS |
| `host.resources.list(filter?)` / `get(id)` | `resources.read` | 只读投影 `{id,name,kind,ruleType,format,enabled,revision,updatedAt}`；`filter` 仅 `{kind?, enabled?}` |
| `host.notifications.emit({title,message,level?})` | `notifications.emit` | title ≤100，message ≤2000，level `info/warn/error`；宿主向已配渠道分发 |
| `host.log.write({level,message,meta?})` | `log.write` | level `debug/info/warn/error`；message ≤8 KiB；meta 序列化后 ≤4 KiB；宿主会替换已知配置密码值与常见凭据形态，但插件仍必须自行脱敏 |

### 4.6 `host.http.stream(req)` 流式出站

权限沿用 `http.request`（`hostApi` 含 `http.request` 且 `network` 非空；`allowPrivateNetwork` 同样适用；无新 token）。`req` 字段：`url`（≤2000，http/https，无 userinfo/控制字符）、`method`（缺省 GET）、`headers`（≤50，名/值同 `http.request`，拒绝逐跳头/`host`/`content-length`）、`body`（`string | Uint8Array | AsyncIterable<Uint8Array>`，GET/HEAD 不允许，≤32 MiB，经流式 IPC 传输）、`signal`（可选 `AbortSignal`，中止上游并释放）。返回 `{status, headers, body(AsyncIterable<Uint8Array>), abort(reason?)}`：`status` 为最终非重定向状态码；`headers` 小写过滤；`body` 为拉取驱动的异步迭代（块 ≤16 KiB；`break`/`return()`/`abort()`/`signal` 中止并释放；响应头后断流/idle/stall/超字节抛固定 `code:'network_denied'`）。

- 安全边界与 `http.request` 相同：仅 http/https、每跳 DNS+私网+白名单校验并固定已校验 IP、重定向 ≤3 跳（301/302/303/307/308）、禁 HTTPS→HTTP 降级、跨主机剥离敏感头、云元数据始终拒绝、系统证书校验；不读取代理环境变量；URL/头/正文不写日志/审计。
- 与 `http.request` 的差异：响应体是流（可边读边写，适合转发 SSE），默认 5 MiB/10 秒/30 秒的 `http.request` 约束不适用；流式限额为首响应头 60 秒、流式 idle 120 秒、消费者停滞 120 秒、总时长 1800 秒、响应总字节 ≤128 MiB、请求体 idle 15 秒/总 300 秒/≤32 MiB。响应头前失败按 `error.code`（`permission_denied`/`network_denied`/`rate_limited`/`invalid_params`/`internal`）抛出；收到响应头后运行期失败以 `code:'network_denied'`（文案「出站响应中断」）从 `body` 迭代抛出。
- 流式调用必须处理消费者取消（`signal` 或 `abort()`）并在 `finally` 中释放；每条流式调用写 `plugin_host.http_stream` 审计（只含白名单字段）。

### 4.7 公共插件路由 `/plugin-http/<id>/*`

- 仅当「已安装 + `enabled=true` + `permissions.publicHttp=true` + 运行中 + 入口导出 `handleHttp`」时分发；否则固定 404/503 且不泄露存在/版本/原因。方法支持 `GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS`；`OPTIONS` 由宿主 204 预检，不触达插件；其他方法 405 + `Allow`。
- 路径/query 严格校验（禁止 `\`、控制字符、`//`、`.`/`..`（含编码）、`%2f`/`%5c`/`%00`、非法 `%`、含 `#`）；原始 target ≤8192 字节、子路径 ≤2048、query 原始 ≤8192；失败 400 `invalid_path`/`invalid_query`。
- 认证隔离：不执行管理员 Cookie/CSRF/PAT 通道，`Cookie` 永不转发；`Authorization: Bearer pat_...` / `X-API-Key: pat_...` 由宿主 401 `invalid_credential`；仅转发白名单请求头（`content-type`、`accept`、`accept-language`、`authorization`、`x-api-key`、`user-agent`、`anthropic-version`、`anthropic-beta`、`openai-organization`、`openai-project`、`idempotency-key`、`x-session-id` 及宿主覆盖的 `x-request-id`）；单值 ≤4096、总数 ≤32、总 ≤16 KiB；超限 400 `invalid_headers`。
- 请求体经 IPC 流式转发（≤32 MiB，超限 413 `payload_too_large`；idle 15 秒/总 300 秒 → 408 `request_timeout`；非 identity `Content-Encoding` 415）；响应流：首包 60 秒、idle 120 秒、总 1800 秒、响应总字节 ≤64 MiB；单块 ≤16 KiB 与信用窗口背压；宿主不自动重试已开始的流。
- 响应头白名单 + 固定安全头（`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、CORS `Access-Control-Allow-Origin: *` 且永不 `Access-Control-Allow-Credentials`、不 `Set-Cookie`）；插件非法响应头在发头前 → 500 `plugin_error`，已发头 → 中止连接。
- 限流：全局每 IP 300、每插件+IP 120、每插件 600（每 60 秒），并发流每插件 8、全局 64；超限 429 `rate_limited`/`plugin_busy` + `Retry-After`。
- 宿主对公共路由不写成功访问审计，只写宿主侧拒绝（`plugin_host.api_denied`）与出站流审计（`plugin_host.http_stream`）；错误体为宿主固定形状 `{"error":{"message","type":"plugin_http_error","param":null,"code"}}`，插件自答的 4xx/5xx 状态与体原样透传。
- 反向代理：`/plugin-http/` 前缀需单独 nginx location（关闭缓冲与压缩、34m 请求体、1800s 读写超时），反代不得记录 `Authorization`/`X-API-Key`/正文。

## 5. 数据存储与配置模式

### 5.1 数据位置

| 位置 | 用途 | 限制/注意 |
| --- | --- | --- |
| `host.config.get()` | 静态全局配置 | 由宿主配置 schema 管理；`password` 加密 |
| `host.storage.kv` | 小体积结构化数据（面板元数据、映射记录） | 单值 ≤64 KiB，总计 ≤1 MiB，最多 1000 键；不加密 |
| `PLUGIN_DATA_DIR`（`process.env.PLUGIN_DATA_DIR`） | 缓存、大 JSON、自定义文件 | 插件唯一可写目录；代码目录只读；`tmp/`、`logs/` 不进备份；不要写符号链接 |
| `process.cwd()` 不保证稳定 | 不要依赖 | 工作目录是数据目录，但请显式使用 `PLUGIN_DATA_DIR` 拼接路径 |

### 5.2 多实例连接器的推荐模式（如 3x-ui 多个面板）

1. **全局配置**（`configSchema`）只放全局参数和凭据加密主密钥，例如：
   - `credentialKey`（`password`，必填）：用于在插件存储中加密实例凭据；
   - 同步周期、超时、默认策略等。
2. **实例列表**存 KV（每个实例一个键，如 `panel:<id>`），键为插件生成的安全 ID（`^[a-z0-9_-]+$`，不要直接用用户输入）。
3. **实例凭据**独立加密后再入 KV/数据目录：
   - 用 Node 标准库 `node:crypto`：`scryptSync(credentialKey, randomSalt, 32)` 派生密钥 → AES-256-GCM（随机 IV）加密 `{apiToken | username,password}`；
   - 只把密文（salt/iv/tag/ciphertext）写入存储；读取时按需解密到内存，不返回前端、不写日志；
   - 更换 `credentialKey` 会导致旧密文无法解密：在 `configChanged` 中检测并明确提示需重新录入实例凭据。
4. **缓存大对象**放 `PLUGIN_DATA_DIR/cache/*.json`，原子写入，限制大小，读取失败时按缓存失效处理。
5. **映射记录**键不能包含 `@`、`/` 等 KV 非法字符：用 `sha256(email)` 等稳定哈希生成键，值里保存标识；不要把完整凭据/订阅源密钥明文写入前端响应或日志。

## 6. 插件页面（UI）规范

### 6.1 嵌入方式与安全约束

- 页面入口 `ui.entry`（`ui/` 下 `.html` 文件），由宿主在内容框 iframe 中加载：`/plugin-ui/<id>/<ui.entry>`。
- 宿主响应头：`Content-Security-Policy: sandbox allow-scripts allow-forms allow-modals allow-downloads; ...`；**没有** `allow-same-origin`、`allow-top-navigation`、`allow-popups`。
  - iframe 处于 opaque origin：`localStorage`/`sessionStorage`/`document.cookie` 不可用；
  - 不能访问 `window.top` 的 DOM、不能导航顶层页面或弹窗；
  - 只能加载该插件 `ui/` 下静态资源（`script-src 'self' 'unsafe-inline'`）；`connect-src 'self'` 仅允许请求宿主同源 API。
  - `ui/` 静态资源支持 `<script type="module">` 加载：宿主对 `/plugin-ui/<id>/*` 仅在请求带 `Origin: null`（沙箱 iframe）时反射 `Access-Control-Allow-Origin: null`（宿主 4.26.1 及更早缺该头，模块脚本会整页不执行、页面无响应，需随宿主修复后使用）。`/plugin-api/<id>/*` 的 `fetch` 同样只对 `Origin: null` 放行，均不带凭据。
- 页面**只渲染内容区**：不绘制第二套侧栏/顶栏/面包屑，不使用 `position: fixed` 全屏覆盖；内容框内独立滚动。

### 6.2 宿主 ↔ iframe 协议（宿主 4.26.x 契约：nonce + 文档级 sessionKey + load 后 ready）

宿主 → iframe（`postMessage`）：

```js
{ source: 'subdeck', type: 'subdeck:init',   payload: { theme, lang, pluginId, basePath, embedded: true, sessionKey } }
{ source: 'subdeck', type: 'subdeck:theme',  payload: { theme: 'dark' | 'light' } }
{ source: 'subdeck', type: 'subdeck:token',  payload: { token, expiresAt } }
```

iframe → 宿主（`window.parent.postMessage(msg, '*')`；只接受 `event.source === window.parent`）：

```js
{ source: 'plugin', type: 'subdeck:ready',         nonce }                 // 必须在页面 load 后发送；DOM 解析期的 ready 被忽略
{ source: 'plugin', type: 'subdeck:token-request', nonce, sessionKey }     // 必须同时携带 URL nonce 与 init 下发的 sessionKey
{ source: 'plugin', type: 'subdeck:theme-request', nonce, sessionKey }     // 可选
```

握手时序：

1. 宿主打开 iframe 时在 URL query 传一次性 `nonce`（32 位十六进制，不是 token）；页面从 `location.search` 读取并只存内存。
2. 页面 `load` 后发一次带 `nonce` 的 `subdeck:ready`；宿主据此发 `subdeck:init`（含一次性文档级 `sessionKey`，只经 `postMessage` 下发）与 `subdeck:theme`。宿主**不在 `ready` 时交付 token**。
3. 页面保存 `sessionKey` 后发带 `nonce + sessionKey` 的 `subdeck:token-request`；宿主校验通过才签发并发送 `subdeck:token`。
4. 缺 `nonce`/`sessionKey` 或不匹配的消息一律被宿主忽略；iframe 文档导航（第二次 `load`）后会话锁定并清除 `sessionKey`/token（需重新打开页面）。监听器必须校验 `event.source === window.parent` 且 `data.source === 'subdeck'`。
5. 页面也可从 URL query 读取 `theme`、`lang`、`pluginId`、`basePath`、`embedded=1` 作为兜底（token 永远不会出现在 URL；`nonce` 不是凭据但同样不应写入存储或日志）。

Token 规则：

- 短期 token（TTL 300 秒）只保存在内存变量；**禁止**写入 URL、localStorage、日志或 DOM。`sessionKey`、`nonce` 同样只存内存。
- 调用 `/plugin-api/<id>/...` 时带 `Authorization: Bearer <token>`；请求不带 Cookie。
- 宿主忽略管理员 Cookie/PAT；token 绑定当前插件与运行代际，插件重启/升级/停止后立即失效。收到 401 时重发 `subdeck:token-request`（带 `nonce + sessionKey`）重新获取（仅重试一次）。
- 宿主只转发 `Content-Type` 与 `Accept` 头；CORS 只允许 `Origin: null` 或无 Origin，且不返回 `Access-Control-Allow-Credentials`。

最小握手代码（完整参考见 `plugins/xui-connector/ui/app.js`）：

```js
const handshake = {
  nonce: new URLSearchParams(location.search).get('nonce') || '',
  sessionKey: '',
};
let readySent = false;
function sendReady() {
  if (readySent || !handshake.nonce) return;
  readySent = true;
  window.parent.postMessage({ source: 'plugin', type: 'subdeck:ready', nonce: handshake.nonce }, '*');
}
if (document.readyState === 'complete') sendReady();
else window.addEventListener('load', sendReady);

let token = null;
window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  const data = event.data;
  if (!data || data.source !== 'subdeck') return;
  if (data.type === 'subdeck:init') {
    applyTheme(data.payload?.theme);
    if (data.payload?.sessionKey && !handshake.sessionKey) {
      handshake.sessionKey = data.payload.sessionKey;
      window.parent.postMessage(
        { source: 'plugin', type: 'subdeck:token-request', nonce: handshake.nonce, sessionKey: handshake.sessionKey },
        '*',
      );
    }
  } else if (data.type === 'subdeck:theme') {
    applyTheme(data.payload?.theme);
  } else if (data.type === 'subdeck:token') {
    token = data.payload?.token;
    loadData();
  }
});
async function api(method, path, body) {
  const res = await fetch(`/plugin-api/<id>${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `请求失败 (${res.status})`);
  return data;
}
```

### 6.3 视觉与交互

- 视觉契约：继承 Subdeck 设计语言（`DESIGN.md`、`docs/design-tokens.css`）。页面自定义变量并同时支持 `data-theme="dark"` / `"light"`（或 `:root` 默认深色），优先映射宿主 token：
  - 主色 `#35e4ff`（浅色 `#0a5f75` 或使用宿主变量）、背景 `#0a1220` / 浅色 `#dbe8f2`、卡片 `#0e1c2e`、边框 `#223a58`、正文 `#eff7ff`、弱化 `#8fa3bc`、成功 `#63d29a`、警告 `#efc25c`、危险 `#f2777f`。
  - 若宿主在 `postMessage`/query 外还注入了 CSS 变量（如 `--color-bg` 等），优先使用 `var(--color-..., fallback)`。
- 页头：标题 + 一行说明 + 右侧主次操作；不使用全屏 Hero；卡片圆角 12px，间距为 8 的倍数；按钮/输入在移动端命中高度 ≥40px。
- 状态齐全：加载（骨架/禁用）、空态（说明 + 主操作）、错误态（可读原因 + 重试）、成功反馈（toast/行内状态）。危险操作（删除面板、删除节点/客户端）二次确认。
- 响应式：390px 宽无横向溢出（表格可转卡片或容器内横向滚动，但页面本身不溢出）；1440/900/390 均可用。
- 可访问性：表单控件有 `label`，图标按钮有 `aria-label`，键盘 Tab 顺序与视觉一致，`:focus-visible` 可见；状态不只靠颜色区分。
- 不可信数据（客户端名、面板名、错误消息）必须转义后再插入 DOM（优先 `textContent` / 安全 DOM 构造，避免 `innerHTML` 拼接用户数据）。
- 不展示凭据密文、完整 `sub_id`、token、Cookie；`sub_id` 显示掩码（如前 2 后 2 位）。
- 写操作防重复提交（按钮 loading/disabled），失败恢复可重试。

## 7. 安全与脱敏

- 不在源码、日志、错误消息、页面 URL、HTML、测试夹具中写入真实密钥、token、面板密码、Cookie、完整订阅链接。
- 面板凭据、客户端 `sub_id`、订阅源凭据按敏感信息处理：
  - 凭据只存加密密文（见 §5.2），内存中只在请求期间解密；
  - 日志用 `host.log.write`，只记录面板 ID/名称、操作、结果类别，不记录请求头/响应体/URL 查询串；
  - 错误返回前端前先映射为可读类别（`auth_failed`、`timeout`、`tls_error`、`network_denied`、`version_incompatible` 等）。
- 出站请求仅走 `host.http.request`，不要尝试绕过（也无法在权限模型下直接联网）。
- 外部输入严格校验：URL 只接受 `http/https` 且无凭据；ID 用白名单字符；数字范围；避免原型污染键（`__proto__`/`constructor`/`prototype`）；JSON 解析失败返回 400/422。
- 不在插件中执行 shell/子进程/动态 `import()` 外部文件；HTML 转义防 XSS。
- 升级增加权限（`network`/`allowPrivateNetwork`/`hostApi`）时必须由管理员再次确认；模块不要申请当前功能用不到的权限。

## 8. 测试规范

- 每个插件必须有 `test/` 与 `npm test`，使用 Node 内置测试运行器（`node --test`）；不引入测试框架依赖为佳。
- 测试使用临时目录作为 `PLUGIN_DATA_DIR`，用内存/替身实现 `host` 接口，不接触真实 Subdeck 数据或生产面板。
- 必须覆盖：
  1. manifest 与配置校验（可通过 `npm run validate` 及单元测试）；
  2. 核心业务逻辑（映射、流量口径、合并、冲突检测、状态机）；
  3. 宿主 API 权限/错误分支（`permission_denied`、`network_denied`、`rate_limited`、`revision_conflict`、超时）；
  4. 外部服务适配层：模拟 3x-ui 响应/错误（认证失败、超时、版本不兼容、字段缺失、旧版 JSON 字符串 settings）；
  5. 数据迁移幂等（有 `dataVersion` 提升时）；
  6. 页面静态检查（握手消息、token 不落 localStorage/URL、无第二套壳层、无固定全屏覆盖、无未转义 `innerHTML` 风险等）。
- 真实面板/真实 key 的验证必须用户明确授权并遵守红线：不输出/不入库/不提交密钥；不写入既有生产数据；测试写操作只限授权前缀并及时清理；不真实外发通知；不部署/重启生产。缺凭据如实写「环境阻塞」。
- 交付报告只写实际执行的命令与结果；未运行的测试不得写成通过。`npm run validate` 与 `npm test` 是最低门禁。

## 9. 版本、升级与发布

- 语义化版本 `x.y.z`；破坏性行为或权限变化提升 minor/major 并在 README/变更说明中列出「不兼容变更（旧 → 新）」。
- `dataVersion` 只在持久数据不兼容变化时提升，并提供幂等 `migrate`；升级前宿主自动快照（保留最近 2 份）。
- 发布 = 提交到本仓库 `main`（或指定 Tag/Commit）；宿主插件管理页按 Git 仓库路径 `plugins/<id>` + ref 安装/升级，或管理员上传打包文件。
- 推送到 GitHub/Gitee、生产 Subdeck 插件升级必须用户明确确认；发布前执行：
  1. `npm run check`（validate + 全部测试）；
  2. `git status` 确认工作区只含预期文件、无密钥/临时文件；
  3. 更新插件 `README.md` 与版本号；如权限变化，写清原因；
  4. 准备回滚方案（回退 commit / 宿主升级失败自动回滚 / 手动回滚到上一版本）。
- 回滚：宿主支持升级失败自动回滚、手动回滚到上一已安装版本；`dataVersion` 降低需管理员确认数据丢失风险并恢复升级前快照。插件自身也应保证 `deactivate`/`activate` 可在重启后恢复。

## 10. 发布前检查清单

- [ ] `apiVersion: "host.v1"`、`id` 合法且与目录一致、`version` 符合 semver
- [ ] `permissions` 最小化且与实际调用一致（无未用权限）
- [ ] `plugin.json` 无未知字段；`compatibility.subdeck` 兼容目标版本
- [ ] 入口文件存在且导出 `activate`；`deactivate` 清理资源
- [ ] 有 UI 时：`ui/` 下静态资源、协议握手正确（`load` 后带 `nonce` 的 ready、`init` 下发 `sessionKey` 后再发带 `nonce+sessionKey` 的 token-request、监听校验 `event.source === window.parent`）、无 token 持久化、无第二套壳层、390px 无横向溢出、四态完整
- [ ] 声明 `permissions.publicHttp: true` 时：入口导出 `handleHttp`、`compatibility.subdeck` 下限 ≥4.25.0、插件自管鉴权（不接受 query/请求体传 Key）、请求体与聚合有界、发头后错误自写协议内错误帧、顶层捕获全部异常、显式 `content-type`、不返回 `text/html`、`deactivate` 清理运行态
- [ ] 敏感数据已加密/脱敏；日志不输出凭据/token/Cookie/sub_id
- [ ] 所有输入校验、错误分类可读；写操作防重复、删除有确认
- [ ] `npm run validate`、`npm test` 通过；报告真实命令与结果
- [ ] README 写清用途、权限、配置项、限制与回滚方式
- [ ] 无 `node_modules/`、密钥、日志、临时文件；改动范围只含预期文件

## 11. 错误码与常见问题

| 场景 | 宿主/插件错误码 | 处理建议 |
| --- | --- | --- |
| 未声明权限调用宿主 API | `permission_denied` | 检查 `permissions.hostApi`，或去掉该调用 |
| 目标域名/内网被拒 | `network_denied` | 检查 `network` 白名单；内网需 `allowPrivateNetwork`；不要用 `http://` 访问公网 |
| 调用过于频繁 | `rate_limited` | 降低同步并发/频率；`http.request` ≤120/分且并发 ≤8 |
| 订阅/聚合更新冲突 | `revision_conflict` | 重新 `get` 获取最新 `revision` 后再 `update` |
| 缺必填配置 | `config_required`（宿主） | 提示管理员在插件管理页配置，`activate` 中不要假设必有配置 |
| 页面 401 | `invalid_token` | 重新请求 `subdeck:token`；token 只在内存 |
| 页面 403 | `permission_denied` | 检查请求 token 是否属于当前插件/是否过期 |
| 启动失败 `crash` | 导出缺失或 `activate` 抛错 | `activate` 内捕获可预期错误并写日志，不阻塞启动 |
| 数据迁移失败 | `data_migration_failed` | 保证 `migrate` 幂等；宿主会回滚快照和版本 |
| 公共路由 404/503 | 宿主 `not_found` / `plugin_unavailable` | 检查 `permissions.publicHttp`、入口是否导出 `handleHttp`、插件是否运行中 |
| 公共路由 400 `invalid_response` | `setHeader` 非白名单头/发头后改状态 | 只用白名单响应头；发头前设好状态与头 |
| 公共路由 413/408/429 | 宿主 `payload_too_large`/`request_timeout`/`rate_limited` | 插件侧自设更小上限；遵守限流与背压 |
| `host.http.stream` 响应头后中断 | `network_denied`（「出站响应中断」） | 已输出后只写协议内错误帧并结束，不重放 |
| `host.http.stream` 首响应头前失败 | `permission_denied`/`network_denied`/`rate_limited` | 按 `error.code` 分类；不记入业务账号冷却（宿主级失败不计账号结果） |

## 12. 参考

- 宿主契约（权威）：Subdeck 主仓库 `docs/plugin-host.md`、`docs/api-reference.md`、`contracts/openapi.json`
- 视觉契约：本仓库 `DESIGN.md`、`docs/design-tokens.css`
- 编码与安全规范：本仓库 `docs/coding-standards.md`
- 模板与脚手架：`templates/plugin-template/`、`scripts/new-plugin.mjs`、`scripts/validate-plugin.mjs`
- 参考插件：`plugins/xui-connector/`（3x-ui 连接器，多实例 + 外部 API + UI 完整示例）
