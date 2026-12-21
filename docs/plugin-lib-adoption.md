---
status: draft
owner: dev
updated: 2026-12-21
canonical_for: []
supersedes: []
---

# 插件 `lib/` 共享目录采用方案——subdeck-ext 侧（提案，未实施）

> 依赖：宿主方案 `subdeck 仓库 docs/plugin-ui-lib-serving.md`(暂定 **4.27.0** 提供 `/plugin-ui/<id>/lib/**` 静态服务)。**触发条件:宿主 4.27.0 发布并覆盖生产后,本文件升级 current 并立任务实施;在此之前不动代码。**

## 1. 背景

workbuddy-adapter v0.2.1 事故(2026-12-21):UI import `../src/model-diff.js` 被宿主静态服务拒绝(只服务 `ui/`),模块图 404 → 页面空白;临时以「实现移入 `ui/` + `src/` 转出口」垫片(v0.2.2)。宿主提供 `lib/` 后迁移到正式分层,垫片删除。

最终分层(契约见宿主方案 §3.1):

| 目录 | 角色 | 可 import |
| --- | --- | --- |
| `lib/` | 同构纯逻辑(纯函数/常量/校验/归一化),唯一实现所在地 | 仅 `lib/` 内相对路径;禁 `node:`、npm 包、URL、副作用 |
| `src/` | Node 后端 | `lib/`、`src/`;禁 `ui/` |
| `ui/` | 浏览器页面(无构建 ESM) | `ui/`、`lib/`;禁 `src/` |

## 2. 校验器新规则(`scripts/validate-plugin.mjs`)

对每个插件包(存在 `lib/` 才检查;`ui/` 规则同步收紧):

1. **lib/ 文件类型**:仅 `.js/.mjs`(与 ui/ 现状一致;.json 暂不放行,需要时另议);
2. **lib/ 导入全量扫描**(static import / export-from / 动态 `import()`):specifier 必须是相对路径且解析后仍落在 `lib/` 内;`node:`、bare specifier、URL/`data:`、指向 `lib/` 外 → error;
3. **lib/ 顶层副作用**:非常量声明表达式语句、顶层 `await` → error(保证浏览器/Node 双端安全);
4. **ui/ 越界检查**(锁死 v0.2.1 事故类缺陷):ui/ 内相对 import 解析后必须仍在 `ui/` 或 `lib/` 内,越界 → error;
5. **src/ 反向依赖**:`src/` 内 import `ui/` → error。

测试:lib 合法/违规导入矩阵、ui 越界矩阵、无 lib/ 插件零影响回归。

## 3. workbuddy-adapter 0.3.0 迁移清单

1. `ui/model-diff.js` → `lib/model-diff.js`(唯一实现,内容不变);
2. `ui/app.js` import 改 `'../lib/model-diff.js'`;
3. 删除 `src/model-diff.js` 垫片;`src/service.js` import 改 `'../lib/model-diff.js'`;
4. `plugin.json`:`compatibility.subdeck` → `>=4.27.0`;version → `0.3.0`(不兼容变更:UI 静态资源依赖宿主新端点,旧宿主上页面空白——发布说明须写「旧宿主请勿升级本插件版本」);
5. 打包配方(发布物白名单)`ui` 旁增 `lib`;
6. 测试:既有 141 条回归(model-sync/key-reveal 等 import 路径更新),新增「lib/ 迁移后模块解析」headless 用例;
7. 发布验收:**headless GUI 冒烟必做**(iframe 探针:动态区有子节点、console 无 error、无 4xx 网络请求)——写入发布清单,缺此步不得发布(事故制度化)。

## 4. 其他插件与模板

- `xui-connector`:无 lib/ 需求,零改动(校验器 ui/ 越界检查对其为负向回归);
- `templates/plugin-template`:不预置 lib/(可选目录),开发指南说明即可;
- `docs/plugin-development-guide.md`:第 2 章包结构增 `lib/`;第 6 章增分层规则表与「UI import 必须落在 ui/∪lib/」;第 8 章发布验收增 headless GUI 冒烟条款;README(仓库)「插件包形态」同步。

## 5. 发布顺序与回滚配对

1. 宿主 4.27.0 发布并覆盖生产(自动升级)→ **确认生产 /plugin-ui/<id>/lib/ 探针可用**(临时建一个含 lib/ 的测试包或直接随 workbuddy 0.3.0 验证);
2. 发 workbuddy 0.3.0(哈希锚定 + headless 冒烟);
3. 版本配对写进两个发布记录:宿主 ≥4.27.0 ↔ workbuddy ≥0.3.0;宿主降级 <4.27.0 前必须先回滚 workbuddy(否则页面空白);
4. 回滚:workbuddy 0.3.0 → 0.2.2(管理页,数据兼容已验证)。

## 6. 验收

- `npm run check` 全绿(workbuddy + xui 计数持平);
- 校验器正反例矩阵全过;
- 生产升级 0.3.0 running + headless 探针通过(截图/JSON 证据入部署产物);
- UI 页面各页签(账号池/Key/调度与会话/资源同步辅助)在 headless 下逐一渲染非空。
