@AGENTS.md

# Claude Code 约定

项目事实、命令、硬约束、文档地图以 `AGENTS.md` 为准。

- 内部 AI 研发流水线配置（角色、技能、任务产物）属于内部工具，不随公开仓库发布。
- 插件发布/推送与生产 Subdeck 插件升级必须用户明确确认；回滚方案随发布记录。
- 长驻命令后台运行，前台验证用 `timeout`；不要绕过 hooks。
- 文档只读 `docs/README.md` 标记的 `current`；`docs/archive/` 不作为规范。
