# 文档索引

> 本索引是当前文档的唯一入口；`docs/archive/`（如有）不作为规范。

## current

| 文档 | 内容 | 主要读者 |
| --- | --- | --- |
| `../AGENTS.md` | 项目事实、硬约束、仓库地图、流程 | 所有人 |
| `../README.md` | 仓库简介与插件列表 | 所有人 |
| `plugin-development-guide.md` | 插件开发规范与指南（host.v1 契约、manifest、生命周期、宿主 API、UI 协议、安全、测试、发布、模板与检查清单） | 插件作者/产品/UI/研发/测试 |
| `plugin-system-requirements.md` | 插件系统产品需求基线（实现以宿主契约为准） | 产品/UI/研发/测试 |
| `workbuddy-adapter-research.md` | WorkBuddy 转 API 开源方案与账号池调研（含 workbuddy2api 源码级分析，调研稿） | 产品/研发 |
| `architecture.md` | 仓库结构、插件运行模型与边界、更新源 | 所有人 |
| `coding-standards.md` | 插件编码、依赖、安全、测试规范 | 研发/测试 |
| `../DESIGN.md` | 插件页面视觉契约（继承 Subdeck 设计语言） | UI/研发 |
| `../templates/plugin-template/` | 新插件模板（`npm run new-plugin` 使用） | 插件作者 |
| `design-tokens.css` | Subdeck 运行时 token 参考（插件通过宿主桥接同步主题） | UI/研发 |

## 维护规则

- 一条规则只有一个事实来源；新增文档必须登记到本索引。
- 宿主插件契约以 Subdeck 主仓库发布版本为准；本仓库文档与其冲突时，以宿主契约为准并修正本仓库文档。
- 不在文档写入真实域名、IP、邮箱、凭据路径、App Secret 或真实公开订阅链接。
