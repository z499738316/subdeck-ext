# subdeck-ext

Sub-Deck 扩展与插件仓库，用于承载：

- 插件开发规范、模板与校验脚手架
- 外部服务连接器（如 3x-ui 管理）
- 第三方 AI 服务适配（如 WorkBuddy 账号转 API 等）

主仓库：
- GitHub: https://github.com/z499738316/subdeck
- Gitee: https://gitee.com/God-of-War/subdeck

## 当前内容

| 路径 | 说明 |
| --- | --- |
| `docs/plugin-development-guide.md` | 插件开发规范（`host.v1`：manifest、生命周期、宿主 API、UI 协议、安全、测试、发布、检查清单） |
| `docs/plugin-system-requirements.md` | 插件系统与 3x-ui 插件产品需求基线 |
| `docs/architecture.md` | 仓库结构、运行模型与边界 |
| `docs/coding-standards.md` | 插件编码、安全与测试规范 |
| `templates/plugin-template/` | 新插件模板 |
| `scripts/` | 插件脚手架、manifest 校验、全量测试运行器 |
| `plugins/xui-connector/` | 3x-ui 管理连接器插件（0.4.1，多面板/节点/客户端/订阅映射：远程订阅默认（实时抓取）、本地内容回退） |
| `plugins/workbuddy-adapter/` | WorkBuddy 适配器插件（0.2.0：账号池/OAuth/额度/调度/对外 Key；OpenAI 兼容网关数据面（公共路由 + 流式）已接入） |
| `plugins/glm-quota/` | GLM Coding Plan 用量插件（0.3.0，查询 + 确认后使用重置卡：智谱 / Z.ai 的 5 小时与周额度、MCP 月额度、重置倒计时、重置卡单选自选与使用、统计维度切换（当日 / 近 N 天 / 自选日期最长 90 天，活跃度默认近 7 天、明细默认近 3 天）与活跃度合并图；零运行时依赖） |

## 命令

```bash
npm run validate       # 校验所有插件包（manifest/入口/UI/锁文件）
npm test               # 运行所有插件测试
npm run check          # validate + test
npm run new-plugin -- --id my-plugin --name "我的插件" --type connector
```

## 插件安装

在 Subdeck 插件管理页从 Git 仓库（本仓库 + 路径 `plugins/<id>` + 分支/Tag/Commit）或上传打包文件安装。插件运行在 Subdeck 现有容器内的独立 Node 子进程，不新建容器；权限、配置、日志与更新由宿主统一管理。

宿主能力说明：宿主 4.26.0 起 `host.v1` 订阅 API 支持写入订阅内容/来源（`subscriptions.content.write`）；`plugins/xui-connector` v0.4.0 起订阅映射默认远程订阅（插件写入来源与地址，内容由 Subdeck 按地址获取；v0.4.1 起写入 noCache 实时抓取），本地内容为回退模式。
