# AGENTS.md — Subdeck Ext

Subdeck Ext 是 Subdeck 的插件扩展仓库，承载插件包（`plugins/<id>/`）、插件规范与后续连接器/适配器插件（如 3x-ui 管理、WorkBuddy 适配器）。本文件是所有 AI 工具的唯一入口；Claude Code 通过薄 `CLAUDE.md` 的 `@AGENTS.md` 读取本文件。

## 当前状态

- 插件宿主 L2（`host.v1`：安装、启停、升级、配置、日志、插件管理页、`/plugins/<id>` 内容框 iframe、`/plugin-api/<id>/*`、白名单宿主 API）由主仓库 Subdeck 实现；权威契约见 Subdeck 仓库 `docs/plugin-host.md`、`docs/api-reference.md`、`contracts/openapi.json`（宿主 4.26.0 已发布：HOST_API_TOKENS 共 11 个，含 `subscriptions.content.write`）。本仓库负责插件包、开发规范与模板工具。
- 已落地插件：`plugins/xui-connector/`（3x-ui 管理连接器，v0.4.1：订阅映射默认远程订阅（写入来源、地址与 noCache，远程订阅输出实时抓取面板），本地内容为回退模式）；`plugins/workbuddy-adapter/`（WorkBuddy 适配器 v0.2.0：账号池/加密存储/OAuth 与登录态导入/Token 刷新/积分与模型同步/调度与冷却/会话亲和/对外 API Key/UI，OpenAI 兼容网关数据面已接入（公共路由 `/plugin-http/workbuddy-adapter/v1` + `handleHttp` 流式 + `host.http.stream` 出站），见其 README）；`plugins/glm-quota/`（GLM Coding Plan 用量 v0.3.0：`utility` 类型、查询智谱 / Z.ai 用量接口（额度余量、重置倒计时、活跃度与用量明细），用户页内确认后可使用重置卡（唯一写操作、不可撤销；可用卡 ≥2 张时单选要消耗的卡；国际站只读），支持统计维度切换（当日 / 近 N 天 / 自选日期最长 90 天，活跃度默认近 7 天、明细默认近 3 天）与活跃度合并图，出站白名单仅两个区服域名，`hostApi` 仅 `config.read` / `http.request` / `log.write`，无持久化数据，见其 README）。
- 已知宿主边界：`host.v1` 订阅 API 已支持写入内容/来源（`subscriptions.content.write`，内容上限 4 MiB）；`subscriptions.triggerSync` 不主动抓取远程地址，只清空引用该订阅的聚合内容快照，不清除引擎侧按地址的远程抓取缓存（普通订阅公开输出在引擎缓存 TTL 内不反映面板变更；需写入 `noCache:true` 才实时抓取——xui-connector v0.4.1 据此对远程订阅写入 noCache）；宿主 4.25.0 起提供公共插件路由 `/plugin-http/<id>/*`（需 manifest `permissions.publicHttp: true`）、`handleHttp` 流式响应与 `host.http.stream` 流式出站；xui-connector 不声明 `publicHttp`，workbuddy-adapter 已声明并接入。
- 插件开发规范以 `docs/plugin-development-guide.md` 为准；`docs/plugin-system-requirements.md` 为产品需求基线，技术契约与宿主冲突时以宿主为准并同步修正本仓库文档。

## 插件包形态（约定）

```text
plugins/<plugin-id>/
  plugin.json          # manifest：apiVersion=host.v1 + id/name/version/type/entry/compatibility/permissions/ui/menu/dataVersion/configSchema/configReload
  package.json         # 插件包定义（ESM，Node.js 26）
  package-lock.json    # 必须提交；有生产依赖时宿主安装/升级执行一次性 npm ci --omit=dev --ignore-scripts
  src/index.js         # 无构建插件入口（manifest.entry 可指向 src/index.js 或 dist/index.js）
  ui/index.html        # 可选插件页面入口，嵌入 Subdeck 内容框 iframe
  test/                # 插件测试（node --test）
  README.md            # 推荐：用途、权限、配置、限制
```

## 常用命令

```bash
npm run validate       # 校验 plugins/*/plugin.json、入口、UI、锁文件、禁用模式（host.v1）
npm test               # 运行所有 plugins/*/test/*.test.mjs
npm run check          # validate + test（提交前最低门禁）
npm run new-plugin -- --id my-plugin --name "我的插件" --type connector [--desc "描述"] [--icon server]
```

插件目录内也可直接执行 `npm test`。模板在 `templates/plugin-template/`；脚手架与校验脚本在 `scripts/`。所有命令与测试结果必须如实报告，未执行不得写成通过。

## 硬约束（必须）

- 插件运行在 Subdeck 现有容器内的独立 Node 子进程，**不新建容器**；不做插件市场/商店。
- 插件只能通过宿主白名单 IPC API 与 Subdeck 交互；禁止直接 import 宿主机内部模块、读取 `subdeck.db`/`secret.key`、绕过宿主 API 直连宿主内部资源。
- 插件启动/运行时不执行 `npm install`/`npm ci`；依赖在安装/升级时由宿主按 `package-lock.json` 一次性执行 `npm ci --omit=dev --ignore-scripts`。默认不提交 `node_modules`；能不加依赖就不加，新增依赖需说明理由。
- `plugin.json` 权限必须显式声明、最小化；`permissions` 缺省无权限；`hostApi` 只能使用 11 个 host.v1 token（见开发规范）；内网访问必须显式 `allowPrivateNetwork` 并由管理员确认。
- 不提交、不输出、不写入日志/截图/群消息：密钥、token、App Secret、密码、私钥、真实公开 slug/链接、生产凭据；插件配置与密钥通过宿主配置保存，不硬编码。
- 插件页面只渲染内容区，不出现第二套侧栏/顶栏；主题通过宿主 query/postMessage 同步，样式使用 Subdeck design token（`DESIGN.md`、`docs/design-tokens.css`）；390px 无横向溢出、键盘可达、四态齐全。
- 插件 API 只能走 `/plugin-api/<id>/*` + 短期插件 token；页面不得依赖管理员 Cookie 或 `/api/v1`。
- 不自行 `git push`、不改标签、不做生产发布；推送/合并到远端分支需用户确认。
- 不手改构建产物；不 force-push；替代旧行为时在产物与汇报中列「不兼容变更（旧 → 新）」。
- 公开仓库前必须脱敏：不公开真实域名/IP/邮箱/内部路径/凭据路径。

## 仓库地图

| 路径 | 作用 |
| --- | --- |
| `plugins/<id>/` | 插件包源码、manifest、UI、测试（当前：`plugins/xui-connector/`、`plugins/workbuddy-adapter/`、`plugins/glm-quota/`） |
| `templates/plugin-template/` | 新插件模板（`npm run new-plugin`） |
| `scripts/` | `new-plugin` 脚手架、`validate-plugin` 校验、`test-all` 测试运行器 |
| `docs/README.md` | 文档索引与阅读顺序 |
| `docs/plugin-development-guide.md` | 插件开发规范（host.v1）：manifest、生命周期、宿主 API、UI 协议、安全、测试、发布 |
| `docs/plugin-system-requirements.md` | 插件系统与 3x-ui 插件产品需求基线 |
| `docs/architecture.md` | 仓库结构、运行模型与边界 |
| `docs/coding-standards.md` | 插件编码、测试与安全规范 |
| `DESIGN.md`、`docs/design-tokens.css` | 插件页面视觉契约与 token 参考 |
| 内部 AI 流水线配置 | 属于内部研发工具，不随公开仓库发布 |

## 文档地图与阅读顺序

1. 所有人：`AGENTS.md` → `docs/README.md` → `README.md`。
2. 插件作者：`docs/plugin-development-guide.md` → `templates/plugin-template/` → `plugins/xui-connector/`（参考实现）。
3. 产品：`docs/plugin-system-requirements.md` → `docs/architecture.md`。
4. UI：`DESIGN.md` → `docs/design-tokens.css` → `docs/plugin-development-guide.md` 第 6 章 → `docs/plugin-system-requirements.md` 界面规格。
5. 研发：`docs/plugin-development-guide.md` → `docs/architecture.md` → `docs/coding-standards.md` → `docs/plugin-system-requirements.md`。
6. 测试：`docs/coding-standards.md` 测试章节 → `docs/plugin-development-guide.md` 第 8 章 → `docs/plugin-system-requirements.md` 验收标准。
7. 部署：`docs/architecture.md` → `docs/plugin-system-requirements.md` 更新/回滚流程 → `docs/plugin-development-guide.md` 第 9 章。

规则：一条规则只有一个事实来源；发现文档互相矛盾，以宿主最终插件契约为准，并在当前任务中修正。

## 开发流程

- 功能变更先补测试，再跑相关门禁；提交前工作区干净、diff 只含预期文件。
- 插件发布/推送到远端必须用户明确确认；确认前停在待发布，回滚方案写在发布任务产物中。
- 不把“本地能跑”当“可发布”。

## 完成定义

- 代码/文档符合 `docs/coding-standards.md`；相关测试通过并有真实证据。
- 变更说明、测试证据、回滚方式齐全；无密钥/真实路径泄漏。
