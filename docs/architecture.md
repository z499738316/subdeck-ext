# 架构

## 仓库结构（约定）

Subdeck Ext 采用单仓库多插件：每个插件独立目录 `plugins/<id>/`，目录名与 manifest `id` 一致。插件包是 `apiVersion: "host.v1"` 的 L2 插件，运行于 Subdeck 主仓库实现的插件宿主中。

| 路径 | 作用 |
| --- | --- |
| `plugins/<id>/plugin.json` | 插件 manifest（apiVersion/id/name/version/type/entry/compatibility/permissions/ui/menu/dataVersion/configSchema/configReload） |
| `plugins/<id>/src/index.js`（或 `dist/index.js`） | 插件运行时入口（Node 26 ESM，由 `entry` 指定；无构建插件直接用 `src/index.js`） |
| `plugins/<id>/ui/` | 插件页面静态资源（`ui.entry`，由宿主 `/plugin-ui/<id>/*` 提供） |
| `plugins/<id>/test/` | 插件自动化测试（Node 内置测试运行器） |
| `templates/plugin-template/` | 新插件模板，供 `npm run new-plugin` 复制 |
| `scripts/` | `new-plugin.mjs`、`validate-plugin.mjs`、`test-all.mjs` |

## 运行模型

- **插件宿主（Subdeck 主仓库）**负责：安装/校验/启停/健康检查/升级回滚/配置加密/日志审计/iframe 路由/短期 token/`/plugin-api` 转发/受控出站 HTTP。权威契约见主仓库 `docs/plugin-host.md`、`docs/api-reference.md`、`contracts/openapi.json`。
- 每个插件运行在 Subdeck 现有容器内的独立 Node 子进程（`--permission` 权限模型、堆上限 128 MiB、RSS 256 MiB），通过 IPC 与宿主通信；**不新建容器**。
- 入口导出：`activate(host)`（必填）、`deactivate()`、`migrate(host,{from,to})`、`handleApi(request)`、`handleHttp(request, response)`（可选；声明 `permissions.publicHttp: true` 时必需）、`configChanged(host)`（`configReload: "live"`）。
- 隔离边界：环境变量仅 `PLUGIN_ID`/`PLUGIN_VERSION`/`PLUGIN_DATA_DIR`/`PLUGIN_API_VERSION`；只可读写 `PLUGIN_DATA_DIR`；不能直接联网、启动子进程/worker、加载原生 addon、访问主库或 `secret.key`。
- 宿主 API（`host` 对象，按 manifest `permissions` 与白名单二次校验并限流）：
  - `config.get`（`config.read`）
  - `storage.kv.get/set/delete/list`（`storage.kv`；键 `^[a-zA-Z0-9._:-]{1,128}$`，单值 ≤64 KiB，≤1000 键，总量 ≤1 MiB）
  - `http.request`（`http.request` + `network` 白名单；内网需 `allowPrivateNetwork`；120 次/分且并发 ≤8；响应 ≤5 MiB；每次重定向重新校验）
  - `http.stream`（`host.http.stream`，沿用 `http.request` 权限；流式出站返回 `{status,headers,body,abort}`；首响应头 60 秒、idle 120 秒、总 1800 秒、响应 ≤128 MiB、请求体 ≤32 MiB；独立限流 120 次/分、并发每插件 ≤8）
  - `subscriptions.list/get/create/update/delete/triggerSync`（`subscriptions.read`/`subscriptions.write`；按字段级权限：元数据字段需 `subscriptions.write`，内容/来源字段（`source`/`url`/`content` 等）另需 `subscriptions.content.write`；内容上限 4 MiB，`update` 不接受 `name`（订阅名创建后不可变），同值更新幂等；`triggerSync` 只清引用该订阅的聚合内容快照、不主动抓取远程地址、不清引擎侧按地址的远程抓取缓存——实时抓取需写 `noCache:true`）
  - `aggregates.list/get/update`、`resources.list/get`、`notifications.emit`、`log.write`
- 配置保存在 Subdeck SQLite，`password` 字段用 `secret.key` 派生的 AES-256-GCM 加密，永不回显；`configSchema` 是静态全局配置，多实例连接器把实例列表放在 KV / `PLUGIN_DATA_DIR`，实例凭据用配置中的密钥自行加密。
- 插件页面经 `/plugin-ui/<id>/*` 嵌入 Subdeck 内容框 iframe（sandbox 无 `allow-same-origin`，opaque origin）；页面只通过 `postMessage` 握手获取短期 token（TTL 300 秒、仅内存；4.26.x 握手：`load` 后带 URL `nonce` 的 `ready` → `init` 下发文档级 `sessionKey` → 带 `nonce+sessionKey` 的 `token-request`），经 `/plugin-api/<id>/*` + `Authorization: Bearer` 调用插件 `handleApi`，不暴露管理员 Cookie/PAT，不访问 `/api/v1`。
- 公共插件路由：声明 `permissions.publicHttp: true` 的插件经 `/plugin-http/<id>/*` 对外提供服务（宿主负责路径/方法/头校验、限流、并发、流式响应与审计；入口导出 `handleHttp(request, response)` 处理请求，`Cookie` 永不转发、`pat_` 前缀由宿主 401 拒绝；宿主对公共路由不写成功访问审计）。
- 插件数据目录：`DATA_DIR/plugins/<id>/versions/<version>/`（代码/依赖，只读）、`DATA_DIR/plugins-data/<id>/`（KV、缓存、日志、tmp；插件唯一可写）；升级前数据快照 `DATA_DIR/plugin-snapshots/<id>/`（保留最近 2 份）；备份包含 `plugins/`（排除临时目录）与 `plugins-data/`（排除 `tmp/`、`logs/`）。

## 更新与发布模型

- 插件来源：公开 GitHub/Gitee 仓库的仓库内路径（推荐固定 Tag/Commit）或管理员上传 zip/tar 包；宿主记录 repo/path/ref/commit、lockfile SHA-256、包 SHA-256。
- 升级：新版本先在临时目录完成下载/解压/校验/依赖安装，再切换启动；失败自动回滚旧版本；权限新增需管理员重新确认；`dataVersion` 提升必须先执行幂等 `migrate`，失败恢复数据快照并回滚。
- 依赖：仅安装/升级阶段执行一次 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`，运行时不安装；零依赖插件不执行 npm。禁止生命周期脚本与不受控依赖来源。
- 不做插件市场/商店；插件页面与 API 只在已安装、启用且运行中时暴露。
- 本仓库不运行生产服务；插件发版 = 可被 Subdeck 插件管理器按 manifest 安装/升级的 Git 提交。实际推送到远端与生产升级需用户确认。

## 当前插件

| 插件 id | 目录 | 说明 | 状态 |
| --- | --- | --- | --- |
| `xui-connector` | `plugins/xui-connector/` | 3x-ui 管理连接器（多面板、客户端/节点管理、订阅映射与订阅内容同步） | 0.4.1；订阅映射远程模式默认（noCache 实时抓取）、本地内容回退（兼容 >=4.26.0） |
| `workbuddy-adapter` | `plugins/workbuddy-adapter/` | WorkBuddy 适配器（账号池、OAuth/导入、Token 刷新、额度/模型同步、调度/冷却/会话亲和、对外 API Key、OpenAI 兼容网关数据面） | 0.2.0；OpenAI 兼容网关已接入（公共路由 `/plugin-http/workbuddy-adapter/v1`、流式 SSE + `host.http.stream`；兼容 >=4.25.0） |
| `glm-quota` | `plugins/glm-quota/` | GLM Coding Plan 用量（`utility`，查询 + 确认后使用重置卡：额度余量与重置倒计时、MCP 月额度、重置卡或多卡单选自选、统计维度切换（活跃度默认近 7 天 / 明细默认近 3 天 / 当日 / 自选最长 90 天）、活跃度合并图；出站白名单仅两个区服域名（见 manifest），无持久化数据） | 0.3.0；`hostApi` 仅 `config.read` / `http.request` / `log.write`（兼容 >=4.26.2） |

WorkBuddy 相关调研见 `docs/workbuddy-adapter-research.md`。

## 宿主契约同步

- 宿主契约来源：Subdeck 主仓库 `docs/plugin-host.md`、`docs/api-reference.md`、`contracts/openapi.json`。
- 本仓库文档与宿主冲突时，以宿主契约为准，并在同一任务中修正本仓库文档与校验脚本（`scripts/validate-plugin.mjs`）。
- 已知宿主能力缺口：无（`host.v1` 订阅内容/来源写入已于宿主 4.26.0 提供，连接器插件已接入）。
