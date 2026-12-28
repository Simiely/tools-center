# link-reader（链接深读）

平台官方链接深读工具（`app` 型，只声明 `browser:read`，不申请 `browser:interact`）。让 DSH / 小助手通过现有 `service-hub` 读取任意**公网**网页正文（含需要浏览器渲染的页面），无需为每个网站维护白名单，也不需要模型直接 `web_fetch` 内网地址。

## 部署与授权

1. 平台已开启 `allowPublicInternet: true`（在 `data/browser-policy.json` 设置，热生效）且 `browser-worker` 已升级到支持本地出站代理的版本。
2. 用管理员 AI 接口或平台 MCP `deploy_tool` 部署：
   - `id: "link-reader"`、`type: "app"`、`name: "链接深读"`、`capabilities: ["browser:read"]`
   - `files`：本目录的 `server.mjs`（部署到 `/app/tools/link-reader/server.mjs` 后，相对导入 `../../lib/core/outbound-http.js` 正好指向 `/app/lib/core/outbound-http.js`）
3. `deploy_tool` 返回后拿到该工具的 `revision`，由管理员在 `lib/capabilities/grants.js`（容器内路径 `/app/lib/capabilities/grants.js`，不在 `lib/core/` 下）执行 `grantScope("link-reader", "browser:read", revision, { by: "admin" })`（或走管理员 `POST /api/admin/capability-grants`），再通过 `restart_tool` 重启 `link-reader`，让子进程拿到含 `browser:read` 的 `CAP_TOKEN`。

## HTTP 接口（供 service-hub REST 调用）

- `GET /health` → `{ "ok": true }`
- `GET /read?url=<http(s) URL>&max=<默认8000，上限20000>&settle=<毫秒0..3000，默认600>` →
  - 成功 `200`：`{ ok, title, url, requestedUrl, origin, text, chars, truncated, fetchedAt }`
  - 失败：`400 invalid_url` / `400 origin_denied`（v0.20.2 起内网/本机/保留地址策略拒绝，避免 `service-hub` 把 403 误判成令牌失效）/ `403 scope_denied`（未授权 `browser:read`）/ `429 busy|too_many_pages` / `503 browser_unavailable` / `504 timeout` / `502 read_failed`，均带 `{ ok:false, code, error }`

`service-hub` 的 `config.json` 示例（放在用户凭据目录 `service-hub/link-reader/config.json`，权限 0600，工作区 `.service-hub/link-reader` 软链自动可见）：

```json
{
  "type": "rest",
  "baseUrl": "http://192.168.2.1:2626/tool/link-reader",
  "allowMethods": ["GET"],
  "allowPaths": ["/read", "/health"]
}
```

调用方式（`service_call`）：服务名 `link-reader`，`tool` 传 `/read?url=<URL编码后的链接>`（`allowPaths` 按不含 query 的路径前缀匹配 `/read`）。

## 安全边界

- 工具自身**绝不**对目标 URL 发起 `fetch`，所有网络访问都由浏览器 worker 发起。
- 开启公网模式后，目标 origin 无需命中 `allowedOrigins` 白名单，但字面私网/环回/CGNAT/链路本地/组播/保留 IP、`localhost`、userinfo、`file:` 等一律拒绝。
- 真实域名连接由浏览器 `browserContext` 独占挂载的本地出站代理（`127.0.0.1` 随机端口）做**全量 DNS 解析校验 + 固定已验证 IP 建连**，拦截重定向、子资源（XHR/图片/脚本）、WebSocket 对内网/元数据地址的访问（防 SSRF 与 DNS 重绑定）。
- Chromium 启动参数禁用 QUIC（`--disable-quic`）与 WebRTC 非代理 UDP，避免绕过 HTTP 代理。
- 平台内置 `capture_platform_page`（`subject === "platform"`）**不放宽** origin 白名单，始终只能截平台自身页面。
