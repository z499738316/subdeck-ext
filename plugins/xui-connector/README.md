# 3x-ui 管理（`xui-connector`）

Subdeck L2 连接器插件（`apiVersion: host.v1`）：管理多个 3x-ui 面板，汇总节点（inbound）与客户端，把客户端映射为 Subdeck 代理订阅并同步订阅内容，支持在面板中创建/编辑节点与客户端。

## 功能

- **多面板管理**：添加/编辑/删除面板、测试连接（区分 3.x 与旧版 2.x API）、启用/停用、定时同步（关闭 / 5 / 15 / 60 分钟）；每个面板可选配置「订阅内容地址」（面板 web 端口与订阅端口分离时使用，0.3.0）；编辑客户端按 3.x 契约提交完整字段（0.3.1 修复）。
- **客户端与订阅**：按 `面板 + client email` 汇总跨节点流量（`up + down` 合并），展示掩码 `sub_id`、流量/额度、到期、绑定节点；手动创建/刷新 Subdeck 订阅映射（模式随面板，转换经显式「刷新映射」）；支持在面板中创建/编辑/删除客户端、重置流量（3.x）。
- **节点管理**：查看节点（VLESS + Reality / Hysteria2 / 其他协议），创建 VLESS + Reality（自动生成 X25519 密钥与 Short ID）与 Hysteria2 节点，编辑、启停、删除；端口冲突检查；删除前检查绑定客户端并要求确认。
- **同步与容错**：单面板失败不影响其他面板与已有缓存；客户端 `sub_id` 变化标记「待同步」（远程模式下订阅地址仍指向旧 `sub_id`，显式「刷新映射」后更新）；面板中消失的客户端映射标记「已孤立」，按配置停用对应 Subdeck 订阅；失败原因分类且不泄露凭据；单条刷新失败只影响该条，宿主限流时本轮停止、下一轮重试。
- **订阅映射（0.4.1：远程订阅默认 / 本地内容回退）**：建立/刷新映射时按面板「订阅模式」写入——远程模式写入「来源=远程 + 订阅地址 + `noCache:true`」（地址 = 订阅内容地址 + `/sub/<sub_id>`），**远程订阅输出实时抓取面板**：Subdeck 每次访问订阅都按地址向面板取数，内容严格跟随面板（不依赖 Subdeck 缓存策略），插件不代拉；同步周期与显式刷新仍对远程映射发起刷新请求（清空引用该订阅的聚合内容快照）；本地内容模式保持原行为（插件拉取内容写入，1 MiB 上限 + 形态校验 + 指纹比对）。拉取/刷新失败不阻塞映射，页面如实显示原因并可重试。
- **安全**：面板凭据使用插件配置中的「凭据加密密钥」+ scrypt + AES-256-GCM 加密后存入插件 KV；接口不回显凭据与完整 `sub_id`；日志脱敏；所有外部请求仅走宿主 `http.request`。

## 权限

| 权限 | 原因 |
| --- | --- |
| `network: ["*"]` | 面板地址由管理员在插件内动态配置，无法预先枚举域名 |
| `allowPrivateNetwork: true` | 支持内网/回环地址的 3x-ui 面板（含内网 `http://`） |
| `config.read` | 读取全局配置与凭据加密密钥 |
| `storage.kv` | 保存面板元数据（密文凭据）、订阅映射 |
| `http.request` | 访问 3x-ui 面板 API |
| `subscriptions.read` / `subscriptions.write` | 创建/更新/停用 Subdeck 订阅映射 |
| `subscriptions.content.write` | 写入代理订阅内容与来源：本地内容模式写入从面板拉取的订阅内容；远程模式写入订阅来源与地址（地址含 `sub_id`，由 Subdeck 引擎按地址获取内容）。订阅内容由面板决定，安装确认时请审慎（该权限可修改公开订阅输出） |
| `log.write` | 写插件日志（已脱敏） |

**残余风险（请知情接受，按订阅模式区分）**：

- **本地内容模式（插件栈）**：`network: ["*"]` + 内网放行 + 宿主 `http.request` 自动跟随重定向（≤3 跳，插件无法关闭）意味着恶意或被劫持的面板可借 30x 让插件读取内网 HTTP 响应，并在对应订阅已发布时经公开订阅端点外显。缓解：订阅拉取 URL 只由插件按「面板地址或管理员配置的订阅内容地址 + `/sub/` + 白名单 `sub_id`」集中构造（两个地址同为管理员配置、写入前已校验，不取面板返回的任何地址）、拉取不带任何面板凭据、非订阅形态响应不写入；这些是缓解而非消除。
- **远程订阅模式（Subdeck 引擎栈）**：内容由 Subdeck 引擎（第三方 substore bundle 子进程）直接从订阅地址抓取，插件侧 1 MiB 上限与形态校验不适用；引擎的重定向跳数、私网 / 云元数据策略、HTTPS→HTTP 降级、体积与超时上限、UA 由宿主与引擎自身决定（宿主 url 校验不做 DNS 解析，公网域名解析到内网可通过；公网明文 http 地址属宿主允许范围，建议管理员使用 https）。**实时抓取（`noCache:true`）的代价**：每次订阅访问都会向面板订阅地址发起一次请求，高频或大量客户端访问会放大面板负载（个人规模可忽略）；如需回到「按 Subdeck 缓存策略刷新」，把面板改为本地内容模式或由 Subdeck 侧关闭该订阅的 noCache。引擎仍为黑盒，以上按最坏假设登记，冒烟以「识别出节点 / 面板变更后下一次访问即反映」黑盒验证为准。
- **共同固有面**：内容由面板决定——面板被攻破或被劫持时订阅内容可被投毒并经 Subdeck 分发；疑似投毒时在 Subdeck 订阅管理页停用/删除对应订阅。

## 配置项

| key | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `credentialKey` | password | 必填 | 用于加密面板凭据；**更换后已有面板凭据无法解密**，需恢复原密钥或重新录入面板 |
| `syncInterval` | select | `off` | 自动同步周期：`off` / `5m` / `15m` / `60m` |
| `defaultTimeoutMs` | number | `10000` | 面板请求超时（1000–30000 ms） |
| `offlineClientPolicy` | select | `disable` | 客户端在面板中停用/消失时：`disable` 自动停用已映射订阅，`keep` 仅标记孤立 |
| `autoCreateSubscription` | boolean | `true` | 通过本插件新建客户端后自动创建订阅映射 |

## 安装

1. 在 Subdeck 插件管理页选择 Git 仓库：本仓库 + 路径 `plugins/xui-connector` + 分支/Tag/Commit；或上传打包文件。打包必须从**已提交的 commit** 导出并按白名单组装，使 `plugin.json` 位于**包根**（宿主只接受包根或唯一顶层目录），且不含 `test/`、`node_modules/`、点文件、符号/硬链接：

```bash
set -euo pipefail
COMMIT=<commit-sha>                      # 已通过 npm run check 的本地提交
WORK=$(mktemp -d); STAGE=$(mktemp -d)     # 每次全新目录，避免残留文件混入
git archive --format=tar "$COMMIT" plugins/xui-connector | tar -xf - -C "$WORK"
cp -r "$WORK/plugins/xui-connector/plugin.json" "$WORK/plugins/xui-connector/package.json" \
      "$WORK/plugins/xui-connector/package-lock.json" "$WORK/plugins/xui-connector/README.md" \
      "$WORK/plugins/xui-connector/src" "$WORK/plugins/xui-connector/ui" "$STAGE/"
tar -C "$STAGE" --sort=name --mtime='2026-01-01 00:00:00Z' --owner=0 --group=0 --numeric-owner \
    -c plugin.json package.json package-lock.json README.md src ui | gzip -n > /tmp/xui-connector.tgz
tar -tvzf /tmp/xui-connector.tgz          # 核对：plugin.json 在包根，仅白名单条目
sha256sum /tmp/xui-connector.tgz          # 与管理页预览返回的 archiveSha256 逐字符比对后再安装
rm -rf "$WORK" "$STAGE"
```

注意：`git archive … plugins/xui-connector` 直接产出的包是 `plugins/xui-connector/…` **两层嵌套**且含 `test/`，宿主会判 `invalid_package`，不要直接上传。

2. 确认权限（含访问内网面板，以及新增的「写入代理订阅内容与来源」）并安装启动。
3. 在插件配置中设置「凭据加密密钥」。
4. 打开「3x-ui 管理」添加面板并测试连接 → 同步 → 管理客户端/节点。若面板的订阅内容在独立端口/域名提供（面板端口访问订阅路径返回 404），在面板配置的「订阅内容地址（选填）」填写订阅地址（如 `https://<订阅域名>:<订阅端口>`），插件将改从该地址拉取订阅内容；面板 API 仍使用面板地址。

## 面板认证

- **API Token（推荐，3.x）**：3x-ui 设置 → 安全 → API Token，需要 `admin` 作用域（读写操作）。
- **用户名 + 密码**：插件调用 `POST /login` 获取 `3x-ui` 会话 Cookie；3.x 不安全请求自动使用 `/csrf-token`。会话仅保存在插件进程内存。
- 面板地址支持带路径（如 `https://host:2053/base`）；不支持带账号密码、查询串或片段；宿主出站客户端不支持跳过 TLS 校验，自签证书面板请更换受信证书或使用反代。
- **订阅模式（`subscriptionMode`，0.4.0）**：`remote`（远程订阅，默认）/ `local`（本地内容回退）。远程模式下插件不代拉内容，映射写入「来源=远程 + 订阅地址」；本地内容模式行为与 v0.3.1 相同。映射的模式在「创建订阅」时取面板当前模式，后台同步不改动；改模式后对已有映射逐条点「刷新映射」即可转换（转远程会清空旧本地内容，转本地会移除含 `sub_id` 的地址）。
- **订阅内容地址（`subscriptionBaseUrl`）**：远程模式下**必填**——订阅地址只由该地址构造，未配置即如实失败（不回退面板地址、不探测）；本地内容模式选填（留空回退面板地址）。Subdeck 会校验写入的订阅地址（仅 http/https、禁账号密码、拒绝本地域名与私网/回环地址字面量）：内网面板在远程模式下会被拒绝并返回固定原因「Subdeck 拒绝该订阅地址」，请改用本地内容模式。校验规格与面板地址相同（http/https、允许路径，禁凭据/查询串/片段/非 http 协议）。该地址由管理员配置（与面板地址同信任级）；同步、探测、登录与所有面板 API 调用仍走面板地址。

## 已知限制（重要）

- **订阅映射双模式（0.4.1）**：远程模式（默认）映射写入「来源=远程 + 订阅地址 + `noCache:true`」（地址 = 订阅内容地址 + `/sub/<sub_id>`，不使用面板返回的任何地址），不写本地内容、对 `/sub/` 零请求；**远程订阅输出实时抓取面板**（每次访问按地址取数，内容严格跟随面板），插件无法感知引擎抓取结果，节点是否可用以 Subdeck 订阅管理页为准。0.4.0 建立的远程订阅不带 `noCache`（按引擎缓存策略刷新，生产实证缓存 TTL 可达十几分钟以上），对这些映射点一次「刷新映射」即升级为实时抓取。本地内容模式与 0.3.1 行为完全一致（拉取 + 写 content、1 MiB 上限、形态校验、指纹比对、失败不阻塞映射）。`contentSynced` 在远程模式表示「订阅地址已写入且最近一次刷新请求成功」，不代表 Subdeck 已抓取到内容。模式互转经显式「刷新映射」单次完成：转远程显式清空旧本地内容并置 `noCache:true`，转本地显式移除含 `sub_id` 的地址并把 `noCache` 写回 `false`；转换失败保持原模式与原状态。面板修改订阅内容地址后，存量远程映射标「待同步（地址待更新）」，需逐条「刷新映射」更新地址。
- **同名订阅重建**：Subdeck 订阅 ID 由名称派生。若管理员删除本插件建立的订阅后，在 Subdeck 以**相同名称**手工重建订阅，插件映射仍指向同一 ID——本地内容模式会在下一次内容变化时覆盖其内容；远程模式会在显式「刷新映射」时覆盖其来源与地址。需要避免时请先在插件中删除对应映射。
- **编辑客户端 / 节点绑定只刷新内容**：编辑客户端或变更节点绑定后，插件只对「映射正常、客户端与订阅均启用、订阅未删除」的映射刷新内容；不会自动接受面板侧 `sub_id` 变化（保持「待同步」）、不会改动订阅启停、不会重建已删除的订阅（页面显示「内容未同步：订阅已不存在」）。需要重建或接受变化时请显式点击「刷新映射 / 创建订阅」。
- **Hysteria2**：3x-ui 的 Hysteria2（`protocol: hysteria` + `version: 2`）需要面板所在服务器可用的 TLS 证书/私钥路径；字段与协议参数以 3x-ui 版本校验为准。旧版 2.x 的客户端管理通过 `inbounds/update` 写回 `settings.clients`，建议优先使用 3.x + API Token。
- **删除面板**：删除面板会清理插件配置、缓存与映射，但不会删除 Subdeck 中已创建的订阅；如需清理请先在对应映射中勾选删除订阅或到 Subdeck 手动处理。
- 3x-ui 面板返回的订阅链接/完整 `sub_id` 不展示、不落盘（缓存只存 `sub_id` 哈希与掩码；完整 `sub_id` 仅在本地内容模式的同步周期内存中使用）。**远程模式例外（用户已裁决）**：完整 `sub_id` 作为订阅地址的组成部分持久化在 Subdeck 订阅引擎记录（可见面 = Subdeck 订阅管理页管理员、引擎数据目录及冷备份、引擎出站请求；宿主审计与插件侧仍不含）。订阅地址/域名/主机名不进插件日志、映射记录与页面。
- 自动同步仅在插件进程运行期间生效；插件停止或 Subdeck 重启后按宿主恢复策略继续。

## 开发与测试

```bash
cd plugins/xui-connector
npm test

# 仓库根
npm run validate
npm test
```

测试使用 Node 内置测试运行器与内存 Host API/模拟 3x-ui 后端，不需要真实面板或凭据。

## 文件结构

```text
plugins/xui-connector/
  plugin.json
  package.json / package-lock.json
  src/index.js        host.v1 生命周期入口
  src/service.js      业务与 API 路由
  src/xui.js          3x-ui 协议/解析/payload
  src/storage.js      KV / 缓存 / 凭据加密存储
  src/crypto.js       scrypt + AES-256-GCM、X25519、脱敏
  src/errors.js       错误分类
  src/constants.js
  ui/index.html / app.js / styles.css
  test/*.test.mjs
```

## 版本与回滚

- `version: 0.4.1`，兼容 `subdeck >=4.26.0`，`dataVersion: 2`（升级强制创建数据快照；`migrate` 幂等，只给存量映射补「本地内容」模式；迁移失败宿主自动恢复快照并回滚到 0.3.1）。0.4.0 → 0.4.1：远程订阅输出由「按 Subdeck 缓存策略刷新」改为「实时抓取面板（`noCache:true`）」；修复远程映射显式刷新不对齐订阅启停的问题（客户端恢复启用后需显式刷新才能再启用）。0.3.0 新增面板可选字段 `subscriptionBaseUrl`；0.3.1 修复 3.x 编辑客户端契约（请求体补 `email` 并完整提交）。0.3.1 → 0.4.0：面板新增「订阅模式」（缺字段读作远程），映射记录新增模式字段（存量迁移标本地内容），权限集合不变（7 个 token），宿主升级无需权限重确认。
- **回滚须知**：回滚到 0.3.1 需在插件管理页确认数据丢失（恢复升级前快照，升级后的面板配置/映射/模式变更丢失）；已转为远程的订阅不会被改回——0.3.1 会把这些映射标为「订阅已被外部修改」且不再跟随 `sub_id`，Subdeck 侧远程订阅继续可用；停用/卸载/删除映射/删除面板都不撤回宿主里的远程订阅，含 `sub_id` 的地址继续留在宿主订阅记录，需清除时在 Subdeck 订阅管理页删除。
- 升级到新版本由宿主自动保留旧版本目录；升级失败自动回滚。手动回滚到上一版本由 Subdeck 插件管理页执行；回滚不会改变插件数据目录。
- 发布前检查：`npm run check`、工作区仅含预期文件、更新 README/版本、确认权限无新增（若新增需管理员重新确认）。
