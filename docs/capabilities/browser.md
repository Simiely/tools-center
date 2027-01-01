# 能力模块 · browser（受控浏览器，v0.19.0）

> 平台通过「工具声明 → 管理员授权 → 运行时令牌 → 平台 broker → 独立 headless worker」五层边界提供浏览器能力。
> 工具永远不直接接触 worker 地址、worker 令牌或 CDP；平台后端（Rust）只暴露受控动作，不提供任意 `eval`/`cmd`；旧 JS 能力模块已随迁移删除。

## 能力档位（scope）

| scope | 声明方式（仅 app 型） | 允许动作 | 如何生效 |
|---|---|---|---|
| `browser:read` | `capabilities: ["browser:read"]` | `open` / `screenshot` / `title` / `text` / `close` | 管理员按 `toolId + revision` 授权后生效 |
| `browser:interact` | `capabilities: ["browser:interact"]` | 上面全部 + `click` / `fill` / `press` / `scroll`（仍限白名单 origin） | 管理员按 `toolId + revision` 授权后生效 |

- 旧声明 `"browser"` 会被校验拒绝，必须拆成 `browser:read` 或 `browser:interact`。
- `static` / `link` 不允许声明任何 `capabilities`，也不会获得运行时令牌。
- 同时声明两档时有效档位取管理员授予的最高档；`browser:interact` 蕴含 `browser:read`。
- **声明 ≠ 授权**：工具只写 `capabilities` 而没有管理员授权时，运行时令牌不含任何 `browser:*` scope。

## 架构与数据流

```
工具进程（app）
  │  CAP_BROKER_URL + CAP_TOKEN（每次进程启动平台动态签发）
  ▼
平台 /api/capabilities/runtime/browser/action    ← 校验令牌 + 工具 revision 新鲜度 + scope
  │  （平台 code 再校验 origin 白名单、页面归属、并发上限）
  ▼
独立 browser-worker sidecar（compose 内网，不映射宿主端口）
  │  BROWSER_WORKER_TOKEN Bearer；仅暴露受控动作，无任意 CDP/eval
  ▼
headless Chromium（每页独立 browserContext，临时 profile）
```

- 平台内置截图：`platformScreenshot()` / AI 工具 `capture_platform_page`，使用 `subject=platform`、固定 `browser:read`，只允许平台自身 origin。
- 工具页面按 subject（`tool:<id>`）隔离归属，不能 `title`/`text`/`screenshot`/`close`/交互其他工具的页面。

## 平台策略配置（env 或 `data/browser-policy.json`，env 优先）

| 变量 | 默认 | 说明 |
|---|---|---|
| `BROWSER_ENABLED` | `false`（编排文件显式传入） | 总开关 |
| `BROWSER_WORKER_URL` | 空 | worker 地址，如 `http://browser-worker:8201` |
| `BROWSER_WORKER_TOKEN` | 空 | 平台 ↔ worker 的共享 Bearer 令牌；不会下发给工具进程 |
| `BROWSER_ALLOWED_ORIGINS` | 空 | 工具可访问的 origin 白名单（逗号分隔）；平台内置截图只用平台自身 origin |
| `BROWSER_ALLOW_PUBLIC_INTERNET` | `false` | 可选公网直访开关（文件字段 `allowPublicInternet`），开启后普通工具页面公网 http/https 免白名单、内网默认拒绝；平台内置截图不受影响 |
| `BROWSER_TIMEOUT_MS` | `20000` | 单次 worker 调用超时 |
| `BROWSER_MAX_SCREENSHOT_BYTES` | `5242880` | 单张截图大小上限 |
| `BROWSER_MAX_CONTEXTS_PER_TOOL` | `2` | 单主体同时打开的页面数上限（直接按 URL 截图不占名额） |
| `BROWSER_MAX_PAGE_TEXT_BYTES` | `262144` | 页面正文读取上限（超限截断） |

未配置 worker 时 `get_capability_catalog` 中 `browser` 状态为 `disabled`/`unavailable`，平台其他功能不受影响。

### `allowPublicInternet`（公网直访、内网审核）模式（v0.20.0）

`data/browser-policy.json` 每次读取都实时生效（改文件即热生效，无需重启平台）。默认 `false` 时保持严格的 `allowedOrigins` 白名单模式。设为 `true` 后：

- **筛选维度只有一层：目标 IP 是否公网**。公网 `http`/`https` 不要求命中 `allowedOrigins`；`localhost`/`*.localhost`、userinfo、非 http(s) 协议、字面私网/环回/链路本地/CGNAT/组播/保留 IP 一律拒绝，域名连接的真实目标 IP 也必须是公网（`allowedOrigins` 在此模式下不再放宽内网）。若需要精确放行特定内网站点，关闭 `allowPublicInternet` 回到默认白名单模式即可。
- **域名解析与 DNS 重绑定防护**：broker/worker 只做第一层预检，真正连 IP 由 worker 内嵌的本地出站代理（Rust 实现 `src/worker.rs` 的 egress proxy，只监听 `127.0.0.1` 随机端口）负责：对每次主文档/重定向/子资源请求或 CONNECT 隧道复用 `src/outbound.rs` 的私网校验（`is_private_ip`，含全量 DNS 答案校验，任一答案私网即拒），并用已验证的那个 IP 直接建 TCP 连接（固定 IP，不再二次解析域名）。
- **按浏览器上下文隔离代理**：仅公网模式页面的 `browserContext` 传 `proxyServer` 和 `proxyBypassList: "<-loopback>"`；普通白名单页面与平台内置截图页面不挂代理、不受影响；公网代理未就绪时公网模式拒绝开页（fail-closed）。
- **禁止绕过 HTTP 代理的通道**：Chromium 启动参数禁用 QUIC（`--disable-quic`）与 WebRTC 非代理 UDP（`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`）。
- **平台截图永不放宽**：`subject === "platform"`（`capture_platform_page` / `platformScreenshot`）强制 `allowPublicInternet: false`，只能访问平台自身 origin。

### 部署注意：路由器 fake-IP DNS（v0.20.1 实测）

若家庭路由器（iStoreOS / OpenWrt + OpenClash 等）开启 fake-IP 模式，宿主 DNS 会返回 `198.18.0.0/15` 假 IP，而路由器通常只透明代理 LAN 子网、不接管 Docker 网桥（`172.22.x.x`）到假 IP 的连接。`docker-compose.yml` 已为 `web` 和 `browser-worker` 都配置 `dns: [223.5.5.5, 119.29.29.29]` 让容器解析到真实公网 IP。**手动 `docker run` 重建 `browser-worker` 时必须同样带上 `--dns 223.5.5.5 --dns 119.29.29.29`**，否则代理会把解析到的假 IP 当保留地址拒绝（`403`）。

### 官方模板：link-reader（公网链接深读）

`templates/link-reader/` 提供开箱即用的 `app` 型只读工具（只申请 `browser:read`），暴露 `GET /read?url=...`，供外部 AI / DSH 通过 `service-hub` REST 读取公网网页正文。v0.20.2 起目标策略拒绝返回 HTTP `400`（`code: origin_denied`），避免 `service-hub` 把 401/403 统一包装成「请重发密令」；真正缺 `browser:read` 授权的 `scope_denied` 仍为 403。部署、授权路径（管理员 `POST /api/admin/capability-grants`，见下节）与 `service-hub` 配置见 [`templates/link-reader/README.md`](../../templates/link-reader/README.md)。

## 管理员授权（按 revision 绑定）

```bash
# 查看工具 revision / 声明 / 当前生效 scope
curl -s http://192.168.2.1:2626/api/admin/capability-grants -H "X-Admin-Pass: 管理员密码"

# 授权（revision 可选；传了但与当前不一致返回 409 revision_conflict）
curl -s -X POST http://192.168.2.1:2626/api/admin/capability-grants \
  -H "X-Admin-Pass: 管理员密码" -H "Content-Type: application/json" \
  -d '{"toolId":"my-app","scope":"browser:read"}'

# 撤销（带 scope 只撤销该档；不带则撤销该工具全部浏览器授权）
curl -s -X POST http://192.168.2.1:2626/api/admin/capability-grants/revoke \
  -H "X-Admin-Pass: 管理员密码" -H "Content-Type: application/json" \
  -d '{"toolId":"my-app","scope":"browser:read"}'
```

- 授权文件 `data/capability-grants.json`（0600，同目录临时文件 + rename 原子写）。
- 代码更新导致工具 revision 变化后旧授权自动失效；授权/撤销会撤销旧令牌，运行中的工具会被重启以领取新 scope。
- AI 令牌无权调用授权接口，`deploy_tool` 只能声明需求不能自我授权。

## 工具内使用（自包含调用 broker）

平台后端为 Rust，**新工具不要相对导入平台内部目录**（`../../lib/sdk.js` 等）：工具应自包含地读取 `CAP_BROKER_URL` + `CAP_TOKEN`，直接调用 broker HTTP 接口（镜像内 `/app/lib/sdk.js` 仅为已部署旧工具的过渡兼容文件，旧工具全部迁移后移除）：

```js
async function browserAction(action, params = {}) {
  const base = String(process.env.CAP_BROKER_URL || "").replace(/\/+$/, "");
  const token = String(process.env.CAP_TOKEN || "");
  if (!base || !token) throw new Error("能力运行时未注入（缺少 CAP_BROKER_URL / CAP_TOKEN）");
  const r = await fetch(base + "/browser/action", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...params }),
    signal: AbortSignal.timeout(45000),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.ok) {
    throw Object.assign(new Error((j && j.error) || `能力调用失败（HTTP ${r.status}）`), { code: (j && j.code) || "", status: r.status });
  }
  return j.result;
}

const page = await browserAction("open", { url: "http://192.168.2.1:2626/" });      // 需 browser:read
const text = await browserAction("text", { pageId: page.pageId });                   // { text, truncated, url, origin }
const shot = await browserAction("screenshot", { pageId: page.pageId, fullPage: true }); // { capture }
await browserAction("close", { pageId: page.pageId });                               // 需 browser:read
// 仅 browser:interact 可用：
await browserAction("click", { pageId: page.pageId, selector: "#submit" });
await browserAction("fill", { pageId: page.pageId, selector: "#name", text: "abc" });
await browserAction("press", { pageId: page.pageId, key: "Enter" });
await browserAction("scroll", { pageId: page.pageId, y: 600 });
```

- 旧工具若仍在使用 `/app/lib/sdk.js`（过渡兼容层），`capBrowser()` 返回同样动作的句柄：`open/screenshot/title/text/close/click/fill/press/scroll`，内部只是对 `POST {CAP_BROKER_URL}/browser/action` 的薄封装。
- 直接按 URL 截图：`browserAction("screenshot", { url: "http://..." })`（平台与 worker 仍校验 origin 白名单）。
- 返回 `capture`：`{ url, urlPath, path, bytes, width, height, title, origin }`；截图落盘 `data/captures/<subject>/`，经 `GET /api/captures/<subject>/<file>.png` 读取。
- 不再提供 `status()` / `tabs()` / `eval()` / `cmd()` / `newtab()`。

## 内部 worker 协议（仅平台 ↔ worker，工具不可直接访问）

`POST /open` `{url, viewport?, allowOrigins}` → `{pageId,title,url,origin}`；`POST /screenshot` `{url|pageId, fullPage?, allowOrigins}`；`POST /title|text|close` `{pageId, allowOrigins}`；`POST /interact` `{pageId, action, selector?, text?, key?, y?, allowOrigins}`；`GET /health` 仅返回 `{ok,connected,pages}`。除 `/health` 外全部要求 `Authorization: Bearer <BROWSER_WORKER_TOKEN>`。

## 安全边界

- 仅 `http/https`；拒绝 `file/data/javascript/chrome`；平台与 worker 双重校验 origin 白名单与危险地址（云元数据、链路本地、`169.254.*` 等）。
- worker 仅 compose 内网可达、不映射宿主端口；工具进程不继承 `BROWSER_*` 环境变量（`manager.childBaseEnv()` 过滤）。
- 所有动作审计写入 `data/audit/capabilities.jsonl`：记录 subject/toolId/action/scope/origin/pathname/成败/错误码/耗时；不记录令牌、worker 令牌、query/hash。
- 这是应用层权限边界，不是 OS 沙箱；仅在内网/受控网关后使用，不暴露公网。
