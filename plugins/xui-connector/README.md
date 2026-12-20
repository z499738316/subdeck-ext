# 3x-ui 管理（`xui-connector`）

Subdeck L2 连接器插件（`apiVersion: host.v1`）：管理多个 3x-ui 面板，汇总节点（inbound）与客户端，把客户端映射为 Subdeck 代理订阅并同步订阅内容，支持在面板中创建/编辑节点与客户端。

## 功能

- **多面板管理**：添加/编辑/删除面板、测试连接（区分 3.x 与旧版 2.x API）、启用/停用、定时同步（关闭 / 5 / 15 / 60 分钟）。
- **客户端与订阅**：按 `面板 + client email` 汇总跨节点流量（`up + down` 合并），展示掩码 `sub_id`、流量/额度、到期、绑定节点；手动创建/刷新 Subdeck 订阅映射并同步订阅内容；支持在面板中创建/编辑/删除客户端、重置流量（3.x）。
- **节点管理**：查看节点（VLESS + Reality / Hysteria2 / 其他协议），创建 VLESS + Reality（自动生成 X25519 密钥与 Short ID）与 Hysteria2 节点，编辑、启停、删除；端口冲突检查；删除前检查绑定客户端并要求确认。
- **同步与容错**：单面板失败不影响其他面板与已有缓存；客户端 `sub_id` 变化标记「待同步」；面板中消失的客户端映射标记「已孤立」，按配置停用对应 Subdeck 订阅；失败原因分类且不泄露凭据。
- **订阅内容同步（0.2.0）**：建立/刷新映射时从面板订阅内容端点拉取该客户端的订阅内容，经宿主写入 Subdeck 本地内容订阅；内容变化才写入（SHA-256 指纹比对）；拉取失败不阻塞映射，页面如实显示「内容未同步 + 原因」并可重试。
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
| `subscriptions.content.write` | 写入代理订阅内容与来源：映射建立/刷新时把从面板拉取的订阅内容写入 Subdeck 本地订阅。订阅内容由面板决定，安装确认时请审慎（该权限可修改公开订阅输出） |
| `log.write` | 写插件日志（已脱敏） |

## 配置项

| key | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `credentialKey` | password | 必填 | 用于加密面板凭据；**更换后已有面板凭据无法解密**，需恢复原密钥或重新录入面板 |
| `syncInterval` | select | `off` | 自动同步周期：`off` / `5m` / `15m` / `60m` |
| `defaultTimeoutMs` | number | `10000` | 面板请求超时（1000–30000 ms） |
| `offlineClientPolicy` | select | `disable` | 客户端在面板中停用/消失时：`disable` 自动停用已映射订阅，`keep` 仅标记孤立 |
| `autoCreateSubscription` | boolean | `true` | 通过本插件新建客户端后自动创建订阅映射 |

## 安装

1. 在 Subdeck 插件管理页选择 Git 仓库：本仓库 + 路径 `plugins/xui-connector` + 分支/Tag/Commit；或上传打包文件（从已提交的 git commit 导出，避免把测试/临时文件打进包）：

```bash
git archive --format=tar.gz -o /tmp/xui-connector.tgz <commit> plugins/xui-connector
```

2. 确认权限（含访问内网面板，以及新增的「写入代理订阅内容与来源」）并安装启动。
3. 在插件配置中设置「凭据加密密钥」。
4. 打开「3x-ui 管理」添加面板并测试连接 → 同步 → 管理客户端/节点。

## 面板认证

- **API Token（推荐，3.x）**：3x-ui 设置 → 安全 → API Token，需要 `admin` 作用域（读写操作）。
- **用户名 + 密码**：插件调用 `POST /login` 获取 `3x-ui` 会话 Cookie；3.x 不安全请求自动使用 `/csrf-token`。会话仅保存在插件进程内存。
- 面板地址支持带路径（如 `https://host:2053/base`）；不支持带账号密码、查询串或片段；宿主出站客户端不支持跳过 TLS 校验，自签证书面板请更换受信证书或使用反代。

## 已知限制（重要）

- **订阅内容写入（0.2.0）**：建立/刷新映射时从面板订阅内容端点拉取订阅内容并写入 Subdeck 本地内容订阅（`source: 'local'`），拉取失败不阻塞映射并如实标注 `contentSynced=false` 与固定原因；插件侧写入上限 1 MiB（UTF-8 字节，达到即不写入）；内容只在宿主写入 Subdeck 订阅，不在插件侧存储、记录或回显；订阅端点路径固定为面板 base + `/sub/<sub_id>`，不使用面板返回的订阅地址（自定义订阅路径的面板会拉取失败并如实标注）。
- **Hysteria2**：3x-ui 的 Hysteria2（`protocol: hysteria` + `version: 2`）需要面板所在服务器可用的 TLS 证书/私钥路径；字段与协议参数以 3x-ui 版本校验为准。旧版 2.x 的客户端管理通过 `inbounds/update` 写回 `settings.clients`，建议优先使用 3.x + API Token。
- **删除面板**：删除面板会清理插件配置、缓存与映射，但不会删除 Subdeck 中已创建的订阅；如需清理请先在对应映射中勾选删除订阅或到 Subdeck 手动处理。
- 3x-ui 面板返回的订阅链接/完整 `sub_id` 不展示、不落盘（缓存只存 `sub_id` 哈希与掩码，完整 `sub_id` 仅在同步周期内存中用于拉取订阅内容）；订阅内容仅经宿主 `subscriptions.create/update` 写入 Subdeck 订阅，不在插件侧存储、记录或回显。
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

- `version: 0.2.0`，兼容 `subdeck >=4.26.0`，`dataVersion: 1`（`migrate` 幂等空实现；旧记录缺内容字段按「未同步」读取，不提供 0.1.0 → 0.2.0 原地升级数据迁移承诺）。
- 升级到新版本由宿主自动保留旧版本目录；升级失败自动回滚。手动回滚到上一版本由 Subdeck 插件管理页执行；回滚不会改变插件数据目录。
- 发布前检查：`npm run check`、工作区仅含预期文件、更新 README/版本、确认权限无新增（若新增需管理员重新确认）。
