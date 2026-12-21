# <插件名称>（`<plugin-id>`）

## 用途

<描述>

## 权限

- `network`: 无
- `allowPrivateNetwork`: 否
- `hostApi`: `config.read`、`log.write`
- `publicHttp`: 否（可选，模板不声明；仅当插件需经宿主公共路由 `/plugin-http/<id>/*` 对外提供服务时声明 `true`，届时入口须导出 `handleHttp(request, response)` 且 `compatibility.subdeck` 下限 ≥4.25.0，见 `docs/plugin-development-guide.md` §3.5/§4.7）

## 配置项

| key | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `greeting` | string | 是 | 示例配置项 |

## 开发与测试

```bash
npm test
npm run validate   # 在仓库根目录执行
```

## 已知限制

- 本插件为模板示例，请按实际功能补充。
