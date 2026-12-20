---
version: alpha
name: Subdeck
description: Subdeck 订阅聚合与 AI 聚合管理台的设计契约；深色 Graphite Cyan 为默认，浅色 Steel Cyan 为第二主题；2.6.3 起采用固定 100dvh 壳（外层不滚动）：浮动玻璃菜单卡 + 通栏顶栏品牌胶囊 + 右侧固定内容框（唯一内部滚动），无会话标签条。
status: current
owner: ui
updated: 2026-12-03
canonical_for: ["design"]
supersedes: []
colors:
  primary: "#35e4ff"
  primary-strong: "#7defff"
  on-primary: "#04161e"
  on-danger: "#1b120c"
  bg: "#0a1220"
  surface: "#0a1524"
  surface-raised: "#0e1c2e"
  surface-sunken: "#040a12"
  text: "#eff7ff"
  text-soft: "#bdc9d9"
  muted: "#8fa3bc"
  border-soft: "#223a58"
  border-control: "#56718f"
  info: "#6cb6ff"
  success: "#63d29a"
  warn: "#efc25c"
  danger: "#f2777f"
  danger-strong: "#ff5c66"
  focus: "#7defff"
  particle: "transparent"
  spotlight: "transparent"
typography:
  body: { fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif", fontSize: 15px, fontWeight: 400, lineHeight: 1.6 }
  body-lg: { fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif", fontSize: 16px, fontWeight: 400, lineHeight: 1.55 }
  title-sm: { fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif", fontSize: 18px, fontWeight: 600, lineHeight: 1.35 }
  meta: { fontFamily: "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace", fontSize: 13px, fontWeight: 400, lineHeight: 1.4 }
rounded:
  sm: 10px
  md: 12px
  lg: 18px
  xl: 20px
spacing:
  breakpoint-sm: 390px
  breakpoint-md: 720px
  breakpoint-lg: 900px
  breakpoint-xl: 1200px
  space-1: 4px
  space-2: 8px
  space-3: 12px
  space-4: 16px
  control-sm: 32px
  control-md: 36px
  control-lg: 44px
  control-mobile: 44px
  card-min-h: 260px
  card-min-h-md: 280px
  card-pad: 16px
  card-pad-md: 24px
  card-actions-h: 48px
  layout-sidebar: 260px
  layout-rail: 76px
components:
  page-hero:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.sm}"
    height: "{spacing.control-lg}"
    padding: "{spacing.space-3}"
  page-header:
    typography: "{typography.title-sm}"
    textColor: "{colors.text}"
    rounded: "{rounded.sm}"
  card:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "{spacing.card-pad}"
  card-actions:
    height: "{spacing.card-actions-h}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.sm}"
    height: "{spacing.control-md}"
    padding: "{spacing.space-3}"
  input:
    backgroundColor: "{colors.surface-sunken}"
    textColor: "{colors.text}"
    rounded: "{rounded.sm}"
    height: "{spacing.control-md}"
    padding: "{spacing.space-3}"
  badge:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    rounded: "{rounded.md}"
    padding: 6px
  dialog:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.text}"
    rounded: "{rounded.xl}"
  empty-state:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.muted}"
    rounded: "{rounded.lg}"
    padding: "{spacing.space-4}"
---

# Subdeck 设计契约

## Overview

Subdeck 是给技术用户长期使用的自托管订阅与 AI 聚合控制台：信息密度高、操作明确、状态可信。2.6.1 壳层 v4 参考 FastNet Stream Console 的「浮动菜单卡 + 右侧大面板，两者整体居中」：深色蓝黑画布 + 青蓝主色，浅色浅钢蓝画布 + 近白玻璃；菜单卡、顶栏、页脚使用玻璃 chrome，内容卡用渐变 + 描边 + 阴影；无会话标签条。颜色、字体、圆角、阴影、组件全部由 Subdeck 自有 token 与 React 19 + shadcn/Radix 实现；不引入 Vue/Element/若依/Yudao 的代码、组件、CSS、类名、iframe 或运行时依赖。

界面应让人感到整齐、安静、可预期：菜单卡固定位置、内容列宽度可预期、卡片同行等高；动效只做反馈，不承载信息；窄屏优先保证可读和可点。参考优秀后台的版式与密度，不做逐像素复刻。

## Colors

- **Primary**：深色青蓝 `#35e4ff`，浅色深青 `#0a5f75`；只用于主操作、当前选中、关键强调。`primary-strong` 用于 hover/强调，`on-primary` 用于主色实底上的文字。主色实底按钮用 `accent-fill`（深 `#1fc8e6` / 浅 `#0e7490`）。
- **Info / Success / Warn / Danger**：语义状态色；`danger` 用于文字/描边，`danger-strong` 只用于实底危险按钮。`warn` 保留琥珀，只作语义警示，不得当作品牌色。状态不得只靠颜色，必须配文字或图标。
- **Surface 层级**：深色画布 `bg` 更深、卡片 `surface` 提亮、`surface-raised` 再提亮、`surface-sunken` 为凹层；浅色为浅钢蓝画布 + 近白卡片，不使用纯白大表面。
- **Border**：`border-soft`（深色=卡片细边、浅色=装饰边）用于普通分隔，`border-control` 用于输入/按钮边框；同一层级必须同 token。
- **侧栏玻璃卡**：`--color-sidebar-bg/border/text/muted/hover/active/active-text/accent` 两套主题各自定义；深色 `rgba(8,16,30,.88)`、浅色 `rgba(250,253,255,.80)`；文字/弱文字对实底 ≥4.5:1。
- **铜色禁用**：`#e2915f`/`#f3b58f`/`#9a6244`/`#fff3e8`/`rgba(226,145,95)` 不得出现在主题、组件、首帧。
- **旧特效 token**：`particle`/`spotlight` 深色与浅色均为 `transparent`，只作兼容保留；壳与页面不再消费。

### Theme Mapping

YAML `colors` 记录默认深色值；浅色覆盖如下，`docs:check` 校验与 `tokens.css` 一致。

| token | dark | light |
| --- | --- | --- |
| primary | #35e4ff | #0a5f75 |
| primary-strong | #7defff | #074c5e |
| on-primary | #04161e | #f2fdff |
| on-danger | #1b120c | #f4f9ff |
| bg | #0a1220 | #dbe8f2 |
| surface | #0a1524 | #f0f8ff |
| surface-raised | #0e1c2e | #f5faff |
| surface-sunken | #040a12 | #cfe0ee |
| text | #eff7ff | #10222f |
| text-soft | #bdc9d9 | #2a3f52 |
| muted | #8fa3bc | #435a6e |
| border-soft | #223a58 | #cfdfec |
| border-control | #56718f | #5d748b |
| info | #6cb6ff | #1d5f9e |
| success | #63d29a | #176743 |
| warn | #efc25c | #7a5200 |
| danger | #f2777f | #ae1f2d |
| danger-strong | #ff5c66 | #8d1622 |
| focus | #7defff | #0a5f75 |
| particle | transparent | transparent |
| spotlight | transparent | transparent |

## Branding

- **唯一图形源**：`web/public/favicon.svg`（200×200 卡片 + 播放缩略图，cyan→blue→purple）；`public/favicon.svg` 由 `npm run build:web` 复制，不手改。应用内一律 `<img src="import.meta.env.BASE_URL + 'favicon.svg'">` 引用同一资产，不内联、不重绘、不出现第二套图形；旧 CSS 三竖条标记（BrandMark/AuthMark/boot-mark）已移除，不保留兼容层；`BrandLogo` 只设 22% 圆角，不加边框/背景/阴影。
- **共享组件**：`BrandLogo` 五档 20/24/28/32/40（页脚 / 关于 / 顶栏·移动顶栏·错误·登录不可用 / 登录移动条·启动 / 登录桌面），固定宽高、`alt=""` + `aria-hidden`，可访问名来自链接 `subdeck 首页` 或相邻字标；`BrandWordmark` 六档 13/14/15/18/20/30，`sub`/`deck` 两段 span、无空白文本节点、可复制为 `subdeck`。
- **字标渐变**：深色 `#5ee7ff→#5c9cff` + `#5c9cff→#b49bff`；浅色 `#00566a→#1b46c8` + `#1b46c8→#5b21b6`；token `--sd-wordmark-*`，始终深底的登录品牌面用 `data-tone="dark"` 指回深色源色阶。正文级对比 ≥4.5:1（最差浅色顶栏胶囊约 5.3:1）；`::selection` 恢复实色，`forced-colors` 降级 `CanvasText`；不支持 `background-clip:text` 时降级段末实色。
- **浏览器层**：favicon 同 `favicon.svg`；窗口标题 `subdeck` / `${页面} · subdeck`（登录页 `登录 · subdeck`）；`application-name`/description 为 subdeck；`theme-color` 深 `#0a1220`、浅 `#dbe8f2`，静态 meta、首屏脚本、运行时切换三处一致。
- **品牌名**：UI 可见名统一小写 `subdeck`；包名、API、数据库、`subdeck:` 存储键、CSS 类名、header/env、公开链接与技术提示词不随品牌名改。

## Typography

系统 UI 字体优先，中文回退 PingFang SC / Microsoft YaHei / Noto Sans CJK SC；等宽只用于路径、slug、标签和元信息。字号阶梯 10–36px：正文 15px/1.6，大正文 16px，卡片标题 18px/600，分区标题 22px/600，统计数值 32px（≥1200 36px）/600，元信息 13px，弱提示 12px；菜单标题 14px/600、分组标题 11px mono；品牌字标 `subdeck` 13–30px/600、字距 -0.02em、单行。

- 字重只保留 400/500/600；数字用 600，不用 700 装饰。同一视图最多 3 种字重。
- 页面只允许一个 `h1`；列表页 `h1` 仅 sr-only，编辑器/详情用可见 `PageHeader`。不恢复大号 PageHero 标题。
- 路径、公开地址、slug 单行截断并保留 `title`；卡片描述固定 2 行（不足也占位）。

## Layout

- 应用壳（≥900）：壳根固定 `100dvh`、`overflow:hidden`、flex 列；顶栏 64、body、页脚 48 在同一视口内，`html`/`body` 不出现滚动条（登录/启动/错误页不受影响）。`sd-shell-body` 把浮动菜单卡与内容列作为一个整体水平居中，`body-max = inset×2 + 卡宽 + gap 12 + 内容最大宽`（1920 / 收起 1736 / 编辑器 2080），视口更宽时左右留白均分；顶栏 64 与页脚 48 通栏，内部 `sd-shell-frame` 与 body 同宽同 inset。
- 菜单卡：固定壳层 body 行内卡（不再依赖 sticky），top = 顶栏 + 16、高 = 100dvh − 64 − 16 − 48 − 16，宽 260（收起 76，≥1200 可收起；900–1199 恒 rail）、圆角 16；内容列顶到顶栏下 16，无会话标签条。
- ≥1200：inset 24，菜单卡 260/76，内容左 296/112；900–1199：inset 16，恒 rail 76，内容左 104；<900：无菜单卡，body 无水平 padding，顶栏 64（+安全区）、内容框、常驻页脚 56–72（static）、底栏 64（fixed）；框在顶栏下 16 与页脚上 8 之间、框内唯一滚动；390×844 页脚 56 时框 8–382 × 80–716。
- 内容列包一层同语言内容框：桌面与菜单卡同顶底（1440：296–1416 × 80–836；2636：654–2254 × 80–1019），1px 边框 + 18 圆角 + 表面玻璃 + 软阴影；内边距 16 含 1px 边框（border 1 + padding 15），内容左右内缘与顶部 96 不变；<900 横向外留 8、内边距 8（含边框），内容仍从 16 开始。框固定高度、不随内容增长：`overflow:hidden`，内部唯一纵向滚动容器（`scrollbar-gutter:stable`）；短页由 flex 填满，长页在框内滚动；外层无滚动条。滚动条用原生细样式，位于框右侧内边距内，正文右缘 = 1400 − 滚动条槽（不覆盖正文）；sticky 页头在框内吸顶（相对容器 top 0，1440 视口 top 96）。
- 内容最大宽 1600px（列表页与编辑页一致，无编辑器专属宽度），正文 820px；聚合页搜索框固定 380px（<720 满宽）；页面 gutter 与上下 padding 统一 16px（390–1440）。
- 断点固定 `390 / 720 / 900 / 1200`；1440 是宽屏验收视口，不新增断点。390 单列，720 起双列，900 起三列/rail，1200 起三列封顶（不出现第 4 列）。
- 卡片统一 6 槽位（2026-11-30）：头部 44（徽标 ≤2 + 启停 40×40）→ 标识 44（图标 40 + 标题 24 + 路径 18）→ 描述 48（固定 2 行 × 24）→ 数据 56（固定 1 行 × 3 等分，缺项留空轨道）→ 状态 28 → 操作 48；槽位间距 8；内边距 16/24；总高 340（<720）/356（≥720）。同行等高由 grid `items-stretch` + 固定槽位共同保证，骨架严格 6 槽同高。
- 控件：桌面 32/36/44px，移动 44px；40/44px 是命中区验收底线。`--tap-min: 40px` 由 Button/Switch 消费（`<900` 的 40px 命中区）；命中区必须是可点击元素自身的盒子（伪元素不算），增大部分用等量负 margin 抵消。
- 界面间距只用 8 的倍数：8/16/24/32/40/48；12 只用于控件内部（图标与文字）。唯一布局例外：菜单卡与内容列栏间距 12（`--layout-shell-gap`，2.6.1 居中双栏贴合目标）。
- `z-sticky: 10`，页脚 15，菜单卡 20，顶栏 30，弹窗 60。
- 壳层几何由 `--layout-shell-inset/-width/-gap/-body-top/-body-max/-content-left/-content-right` 驱动；`sd-shell-body` 与顶栏/页脚 `sd-shell-frame` 共用 `--layout-shell-body-max`，子页 sticky 头相对框内滚动容器 `top 0`（视口 = 框内容顶 96），整包保存条用 content-left/right 对齐内容列；不写死 76/260；编辑页与列表页共用 `--layout-content-max`（1600），无编辑器专属宽度。菜单卡开合瞬时切换，不做宽度动画。

## Elevation & Depth

用层叠表面 + 克制阴影表达层级；玻璃（backdrop blur）只用于壳层 chrome（菜单卡 18px、内容框 18px、顶栏/页脚 12px），内容卡不使用模糊。`surface-sunken` 是凹层（表头/输入/代码），壳面板 18px 用渐变 + 1px 描边 + `shadow-panel-deep`，内容卡 12px 用顶光渐变 + `shadow-card`，内嵌井 10px 用半透明底 + 细边、无阴影。卡片 hover 上浮 2px 并换 `shadow-card-hover`；下拉/气泡用 `shadow-pop`，弹窗用 `shadow-modal`。

shadow-panel: inset 0 1px 0 rgba(236, 245, 255, 0.05), 0 1px 2px rgba(0, 0, 0, 0.45)
shadow-modal: 0 32px 88px rgba(0, 0, 0, 0.7)

浅色覆盖：`shadow-panel` = `inset 0 1px 0 rgba(255, 255, 255, 0.65), 0 1px 2px rgba(20, 55, 85, 0.06)`；`shadow-modal` = `0 32px 88px rgba(15, 32, 52, 0.22), 0 10px 28px rgba(15, 32, 52, 0.12)`。

- 菜单卡使用 `shadow-shell`；内容框用 `--sd-content-shadow`（大半径、低 alpha，弱于内容卡）；页面左上青蓝 `--sd-halo` 与右上蓝 `--sd-glow` 双径向光晕为静态背景。
- 不使用发光、彩色阴影、大面积 accent 渐变；悬停只在 `@media (hover:hover)` 生效，`prefers-reduced-motion` 关闭位移与过渡。
- 不支持 `backdrop-filter` 时菜单卡用 `--sd-shell-solid`、内容框用 `--sd-content-solid`、chrome 用 `--sd-chrome-solid`，阴影保留、模糊关闭。

## Shapes

- 控件/Badge 小圆角 8–10px（`radius-xs`/`radius-sm`），卡片/筛选卡 12px（`radius-md`），壳面板/内容框/空态 18px（`radius-lg`），弹窗 20px（`radius-xl`），浮动菜单卡 16px（`radius-shell`），内嵌井 10px。
- 同一视图最多三种圆角语义：壳卡/面板大圆角、内容卡中圆角、控件/井小圆角。

## Components

- **浮动菜单卡（ShellCard）**：固定壳层 body 行内卡（不随滚动移动）、宽/高/圆角/内边距走 token，玻璃 18 + `shadow-shell`；内含导航滚动区与 40 高版本条。品牌不在卡内。
- **菜单项（NavItem）**：44 高、10 圆角、图标方块 34、标题 14/600、计数 chip 22×18；每项只留名称（无说明小字）；激活为渐变底 + 1px 青边 + 3px 左侧青条 + 图标/文字变色；rail 只留 34 图标与计数圆点 + tooltip（tooltip 只含名称 · 计数）。
- **顶栏**：64 高通栏玻璃头 + 内部居中 `sd-shell-frame`，底部 1px 渐变淡出分隔；左侧品牌胶囊 44 高（28 `BrandLogo` + 15 单行渐变 `subdeck`，与菜单卡同左缘，`aria-label="subdeck 首页"`），随后折叠、面包屑、主题/账号（40 命中）。移动顶栏为 28 logo + 当前页名（40×40 命中区、无字标）。
- **页脚**：≥900 壳底行 48 通栏玻璃底（视觉固定、`position:static`）+ 内部 `sd-shell-frame`（20 logo + 13 渐变字标 + 版本 + 本地部署说明左、备案右，与 body 同 inset）；<900 常驻底栏上方 static 56–72，说明 `truncate`、字标不压缩。
- **ContentFrame（内容列框）**：包住右内容列的唯一壳层装饰容器；1px 边框 + 18 圆角 + 表面玻璃（`--sd-content-bg/-border/-shadow/-solid`，blur 18）+ 软阴影。桌面与菜单卡同顶底、内边距 16 含边框；<900 横向外留 8 + 内边距 8 含边框。`overflow:hidden`；内部唯一纵向滚动容器（无 landmark/焦点，不是 Tab 停靠点）；滚动条可见、不隐藏；max-w 由壳层给（列表与编辑页统一 1600），框不参与路由入场动画。
- **PageHero**：紧凑操作栏（2026-11-27 用户反馈）。不渲染 eyebrow、IconPod、大标题、描述或 `sd-hero` 背景卡；保留 sr-only `h1#page-title`，右侧放操作（新建/刷新）与可选 meta（版本 chip）。
- **PageHeader**：30/34 标题 + 一行说明 + 右侧操作；详情/编辑器用 `back` 返回链接，类型徽标与状态 chip 放 `titleAddon`。
- **CardShell**：资源/聚合/MCP 列表卡唯一外框，12 圆角 + 顶光渐变 + `shadow-card`，自动高度 + 最小高 260/280 + 同行等高；内部槽位 `CardHead` / `CardTitle` / `CardPath` / `CardDesc` / `CardFacts` / `CardMeta` / `CardActions`；图标座 28–56、状态 chip 28、事实区 2–3 项（缺项省略，每项为 10 井）。
- **StatStrip**：4 卡（390 2×2）；tile 为 10 井 + 顶部 2px tone 线 + label 13 + 数值 32/36 + hint 12；跨类型标签与有无图标/hint 统一最小高（`--stat-tile-min-h`，min-height 兜底、不裁剪内容）；`variant="plain"` 置于面板内去边去阴影。
- **PageToolbar / FilterBar**：12 卡、顶光渐变、1px 边框、16 padding，收拢搜索/筛选 chips/视图切换/刷新/结果数；聚合页搜索框固定 `--layout-search-w`（380px），9 个类型页签一致，<720 占满一行。
- **PageTabs**：路由类型页签（`nav` + `aria-current`），44 高、项 40、图标 18、计数 chip；390 横向滚动。
- **DataTable**：18 壳面板、表头 48 sunken、行 48（dense 44）、正文 15（dense 14）、单元格 12×16；<900 卡片化或横滚；`caption`/`aria-sort`。
- **SectionPanel / SectionNav**：18 壳面板（渐变 + `sd-panel-border` + 深阴影）、header 64（dense 52）用 `sd-panel-header`、标题 22、body 24（dense 16）；SectionNav ≥1200 竖排 240、项 44。
- **Button**：主按钮实底 `accent-fill` + `on-accent`；次按钮表面底 + 边框；危险操作默认红字/红边，实底危险按钮用 `danger-strong`。高度 32/36/44/44 四档。
- **Switch**：轨道 40×22；根节点 = 命中区；卡片内 `hitArea="card"` 在所有宽度为 40×40；焦点环画在轨道上。
- **Input**：凹面底、1px 边框、10 圆角；聚焦用 `focus` 色 2px 轮廓；错误态用 danger 边框 + 文字，不只变色。
- **Badge / StatusChip**：Badge 8px 方角、`text-meta`、中文类型名；StatusChip 28 高、dot 6、soft 底 + 28% 边、文本必填；单卡徽标 ≤2，单行胶囊 ≤3。
- **Dialog**：raised 面、20px 圆角、modal 阴影；sm 480 / md 640 / lg 840 / xl 1080 / full 1240；header/body/footer 72/24/72；移动端全屏 + 安全区。
- **空态**：18 面板 max 560、padding 48/32、IconPod 56 + 标题 20 + 一句说明 + 一个动作；列表空态不再放新建按钮，创建入口统一在页头。
- **例外**：AI 助手内嵌 `AiCardShell`（14 圆角、左侧 2px accent）与 MCP server 卡不复用列表卡外框；内容卡不套内容卡。

## Feature Contracts (2.6.6)

- **聚合第一行到期标识**：卡片头部仍最多 2 个徽标。类型徽标恒为第一个；有到期表现时第二个为到期徽标（未到期 `warn` 倒计时，已到期 `danger`「到期停止」），文件格式徽标让位到数据区，「受保护」压缩为类型徽标内 12px 钥匙图标 + `sr-only`「受保护」。文件聚合即使没有到期徽标（第二徽标位是格式徽标），受保护同样压缩进类型徽标（钥匙图标 + `sr-only`），不新增第三个徽标。倒计时文案 `N 天后到期` / `N 小时后到期` / `1 小时内到期`，向上取整；头部 44 与开关 40×40 不变。
- **聚合卡数据区**：代理订阅「订阅/格式/到期」、规则「资源数/规则数/到期」、TVBox 回退「源/资源/到期」；「到期」格永久显示「永久」，否则 `YYYY/MM/DD`（`font-mono` 13px、`tabular-nums`）。状态行不再出现缓存文案，启用聚合只显示「已发布 + 更新于 …」。
- **密钥状态标签**：`StatusChip` 三态「启用 / 停用 / 冷却 · 剩 N 分钟（秒）」，优先级「停用 > 冷却 > 启用」；行内「测试」结果槽 `role="status"`，只显示「测试中… / 通过 · N ms / 失败 · 状态码或固定原因」，不含密钥与上游地址。
- **改密确认框**：`AlertDialog`，标题「修改密码？」，说明所有会话（含当前）立即失效；「取消」为安全默认且初始焦点，「确认修改」使用 danger；确认必须 gate 表单提交（点击、Enter、requestSubmit 都一样），取消保留输入并把焦点还给保存按钮。
- **有效期字段**：可换行 chip 组（永久/7/30/90/365 天/自定义）+ 原生日期输入；预览 `role="status"`，错误 `role="alert"`；390 下 4+2 两行，不横向溢出。

### Monitor（监控页，02-ui §5/§6）

- **导航与路由**：6 项一级导航第 4 项为「监控」（`RadioTower`，`to=/monitor`）；`/monitor` 打开主机 tab 并 `replace` 到 `/monitor/hosts`，`/monitor/services` 为服务 tab；tab 切换 push 历史。旧 `/services*`、`/hosts` 不注册、不做兼容。
- **页面壳例外**：`PageHero` 只渲染 sr-only `h1` 与面包屑，不渲染可见操作行；两个 tab 各自独立查询、错误与空态，未激活 tab 不请求。创建入口固定在工具条最右；空数据时工具条常驻、创建可用，空态面板不放创建按钮。
- **主机汇总**：4 张单行卡（在线/平均 CPU 与内存/下行与上行/离线与待接入），固定高 56；≥900 四列、<900 2×2；不使用图标、圆点、进度或顶部色线。
- **主机卡**：固定高 480/440，六段槽位 A 40 / B 44（移动 42）/ C 108（移动 100）/ D 68（移动 60）/ E 64（移动 58）/ F 66；所有状态同高，指标 2×2，块状刻度条 8 高，网络展示实时上下行与累计出站/入站（无曲线、无图例）；系统信息第 2 行末尾显示 `agent {版本}`，低版本为 `agent {当前} · 可升级 {最新}`（warn 文本，无独立徽标），缺失/非法/待接入 `agent —`；标签行末尾只读显示 `自动升级 开/关`（开启且最近失败追加 `· 失败`，warn 600；无开关、不新增行、不改高度、不进 Tab，title 补充最近结果但不含 token/URL）；底部为复制短命令/接入/更多图标操作（32×32，<900 40×40，图标 16，组内 gap 4，与聚合卡同规格）：复制图标默认生成并复制 30 分钟一次性兼容短命令（root 直接执行、非 root 有 sudo 用 sudo，POSIX sh；生成中 spinner/禁用/`aria-busy`，成功 Check 1.6s，失败打开可重试的失败对话框，剪贴板被拒走手动面板；非 HTTPS 禁用并提示需要 HTTPS），更多菜单收复制完整命令/编辑/轮换 token/删除主机；延迟/丢包缺失显示「—」，不显示 0。主机表单 480。
- **接入信息 · 自动升级**（2.9.0，升级提示之后、快捷接入之前）：1px `border-border-soft` + 10 圆角 + `bg-surface` + p-3 面板，不套 CardShell；状态行 13/600 `text-soft`，最近结果 12 `text-muted`（失败用 warn 文本，单行省略 + title，不含 token/URL/原始错误），提示/风险 12 `text-dim`；开关为 Radix Switch 默认形态（≥900 40×22、<900 40×40），`aria-labelledby` 指向 sr-only「自动升级」，更新中 `role=status`「更新中…」，切换失败 `role=alert`；off→on 复用统一 AlertDialog（远程二进制替换 root、HTTPS 同源、SHA-256/Ed25519、失败保留旧版、Subdeck 被控风险、不提供远程命令；取消为初始焦点），on→off 立即提交；旧采集器（<2.9.0）提示先手动升级一次；非 HTTPS 只提示不禁用。编辑主机编辑态追加同样的开关行 + 一行风险，保存时 off→on 二次确认，取消整单不提交；创建态不显示。不提供「立即升级/全部升级/批量开启/升级 URL/远程命令/重试升级」，无卡片开关。
- **接入信息**：核心区只保留升级提示（有新版时）、快捷接入（短命令 root `| sh`/sudo `| sudo sh` 两版 + 兼容说明与选择说明、下载 `.sh`、离线包）、token 只读行（只读文本块 + 查看/复制 + 行内「轮换」）与「高级」入口；完整安装命令、卸载命令、支持范围与安装失败处理（含 noexec/无 sudo 两条）、延迟探测收进默认收起的「高级」；安全必需信息保留一行短句；390 单列无横向溢出，深浅色与键盘可达。
- **服务 tab**：汇总计数条桌面 44 单行、移动 64 两行；监控行固定高 88 / 96 / 128 / 256（≥1200 / 900–1199 / 720–899 / <720），行内展开不改变行高；心跳条高 22（详情 32）、最近 50 次；响应曲线 180（<720 150），无数据不插值。
- **状态页**：公开 `/status/<slug>` 无应用壳、跟随系统深浅色；只展示名称/分组/状态/可用率/心跳/最近检查，4.10.0 起追加进行中/已恢复事件与维护横幅、条目「维护中」标签；不展示目标、响应、HTTP 状态码、错误详情、证书、维护备注或管理入口。

### AI 用量导出、预测与采样（4.11.0）

- **导出按钮**：「预算与限额」「渠道与模型明细」标题栏右侧各一个 `secondary/sm` 按钮（<900 40 高），文案「导出 CSV」；加载中或报表为空禁用，空报表在面板 `meta` 追加「· 当前筛选没有可导出的数据」；导出中 `loadingLabel="导出中"`；成功后直接下载、不弹成功提示，截断时 warn toast「导出达到 20,000 行上限，文件只含前 20,000 行」；429 显示秒数。390 与 chips/下拉同容器 `flex-wrap`，不横向溢出。
- **预测列**：预算表使用率之后新增「预测」列，主值 13px mono 600、明细 12px `text-dim`；允许 >100%，仅表达风险、不改变状态 chip；不可用/已耗尽/无适用限额用固定文案，不显示猜测值。`title` 标注「线性外推，仅供参考」。
- **三档刻度**：使用率单元格保留 6px 进度条，叠加 50%、软阈值（50–95，默认 80）、100% 三个 10px 刻度与行内图例；达到档位用 accent/warn/danger 实心刻度 + 文本 tone + `sr-only`「（到达）」，不只靠颜色。软阈值 = 50 时合并为「50% 软告警 · 100% 硬限额」。刻度/图例只影响视觉，不改状态、不发通知。
- **AI 采样标签**：日志页 6 个标签，「AI 采样」位于「AI 用量」之后、访问日志之前；配置卡（开关即时保存、数值 1–100/1–1000/1–72、固定总量 20,000、清空二次确认）与列表/详情同页；关闭态只显示配置卡与「采样未开启，不会记录请求摘要」，保留期内历史样本默认折叠、可展开只读列表；列表 11 列、50/页、筛选与分页写 URL；详情右侧抽屉（<720 全屏）只展示白名单字段，不出现正文/工具/密钥/IP/UA/URL；390 卡片化无横向溢出。

## Motion & Effects

- 壳与页面不再运行粒子、聚光、漂移、视差、canvas、rAF 循环；背景光晕与玻璃为静态。
- 保留：press 100ms、hover/fast 120ms、base 160ms、enter 200ms、exit 160ms、route-progress 320ms；只动 `transform`/`opacity`。
- 菜单 hover/激活 120–160ms 背景/边框/颜色，不做位移；侧栏展开/收起瞬时；卡片 hover 160ms；页面进入 `sd-page-enter` 200ms（<720 160ms）；弹窗/Toast 200/160ms。
- `prefers-reduced-motion: reduce`：所有过渡/动画 0ms；卡片不位移；骨架改为静态色块。

## Accessibility

- 正文对比度 ≥4.5:1，大字 ≥3:1；两套主题都测。深色实底 danger 按钮用 `--color-on-danger`。
- 所有图标按钮有 `aria-label`（含对象名）；卡片用 `article` + `aria-label`；错误 `role="alert"`；骨架 `role="status"`/`aria-busy`。
- 键盘顺序与视觉一致：Skip → 顶栏品牌（`subdeck 首页`）→ 折叠（≥1200）→ 面包屑 → 主题 → 账号 → 菜单项 → 主内容（`main#main-content`，`aria-label`=页面名）→ 页脚；焦点环 ≥2px、不被裁切；`<900` 命中区 ≥40×40，桌面图标按钮 ≥28×28。内容框仅装饰、滚动容器不是 Tab 停靠点：不产生 landmark、焦点或键盘顺序变化。键盘 PageDown/方向键在框内滚动；Skip Link 聚焦 main 时焦点环画在框外缘、≥2px 不被裁；Ctrl+F 可在框内定位。
- 状态不只靠颜色：状态 chip 有文字，健康条旁有“健康 X/Y”，菜单激活有左条 + 底色 + 图标 + 文字。
- 动效不承载信息；`prefers-reduced-motion` 下无环境循环；闪烁不超过 3Hz。

## Breakpoints & Viewports (Extension)

| 视口 | 壳 | 列表 | 编辑器/表单 | 弹窗/表格 |
| --- | --- | --- | --- | --- |
| 390 | 固定壳：顶栏 64 + body-top 16 + 常驻页脚 56–72 + 底栏 64；无菜单卡；框 8 外留、框内唯一滚动（页脚 56 时框 8–382 × 80–716） | 单列；卡片 340；统计 2×2 | 全屏；单列 | 全屏；footer 固定 |
| 720 | 同 390；框 8 外留、框内唯一滚动 | 2 列；卡片 356 | 全屏或近全屏；字段 2 列 | 居中弹窗；表格可横滚 |
| 900 | body 居中（inset 16、gap 12）：rail 卡 76（x=16、top 80、h=视口−144）+ 内容左 104；内容框 104–884、与 rail 卡同顶底；顶栏 64；框内唯一滚动 | 2 列；统计 4 列 | 框内 sticky 头（视口 96） | 弹窗 840/1080 |
| 1200 | 菜单卡 260（可收起 76，x=24）；内容左 296/112；内容框与菜单卡同顶底；框内唯一滚动；编辑页与列表统一 1600 | 3 列；数值 36 | 两栏字段；设置双栏（右栏唯一滚动） | full 1240；编辑器 1600 |
| 1440 | 同 1200，双栏整体居中；内容 296→1416（1120），内容框 296–1416 × 80–836，卡片 312–(1400−滚动条槽) | 3 列（不出现第 4 列） | 编辑器与列表同宽 | full 1240 |

框内容盒 312–1400 固定；正文盒右缘按滚动条槽扣减（Chromium 10px，overlay 平台 0），短/长页一致。

1440 不是断点，是宽屏验收视口；1200 与 1440 信息密度一致，不出现横向溢出。

## Tooling & Limitations (Extension)

- 用 `@google/design.md@0.4.0` lint；alpha 工具不进入 `dependencies`/`devDependencies`，只通过 `npx` 运行；离线时显式 skipped，不伪装通过。
- 能表达：颜色/字体/字号/间距/圆角/组件 token、实色对比度警告、结构 lint。
- 不能表达：双主题（深色 YAML + 本节外的 Theme Mapping 表）、阴影/层级（单行 `shadow-*`）、断点（`spacing` + 视口表）、侧栏/玻璃/表面分级变量、卡片自动高度/同行等高/`overflow: clip`。
- 本地规则：`docs:check` 校验 DESIGN 声明的 token 映射与 `tokens.css` 零差异；`npm run design:lint` 必须 0 errors。
- 不运行 `export` 生成 Tailwind/CSS 变量替换 `tokens.css`；DESIGN 是契约子集，不是运行时值来源。
