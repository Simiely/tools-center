# 能力模块 · browser（受控浏览器，v0.19.0）

> 平台通过「工具声明 → 管理员授权 → 运行时令牌 → 平台 broker → 独立 headless worker」五层边界提供浏览器能力。
> 工具永远不直接接触 worker 地址、worker 令牌或 CDP；旧 `lib/capabilities/browser/`（Edge/headless daemon、任意 `eval`/`cmd`）已不注册、不向工具暴露，仅保留历史代码参考。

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
| `BROWSER_TIMEOUT_MS` | `20000` | 单次 worker 调用超时 |
| `BROWSER_MAX_SCREENSHOT_BYTES` | `5242880` | 单张截图大小上限 |
| `BROWSER_MAX_CONTEXTS_PER_TOOL` | `2` | 单主体同时打开的页面数上限（直接按 URL 截图不占名额） |
| `BROWSER_MAX_PAGE_TEXT_BYTES` | `262144` | 页面正文读取上限（超限截断） |

未配置 worker 时 `get_capability_catalog` 中 `browser` 状态为 `disabled`/`unavailable`，平台其他功能不受影响。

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

## 工具内使用（SDK）

```js
import { capBrowser } from "../../lib/sdk.js";

const b = await capBrowser();
const page = await b.open("http://192.168.2.1:2626/");   // 需 browser:read
const text = await b.text(page.pageId);                   // { text, truncated, url, origin }
const shot = await b.screenshot({ pageId: page.pageId, fullPage: true }); // { capture }
await b.close(page.pageId);                               // 需 browser:read
// 仅 browser:interact 可用：
await b.click(page.pageId, "#submit");
await b.fill(page.pageId, "#name", "abc");
await b.press(page.pageId, "Enter");
await b.scroll(page.pageId, { y: 600 });
```

- 直接按 URL 截图：`b.screenshot({ url: "http://..." })`（平台与 worker 仍校验 origin 白名单）。
- 返回 `capture`：`{ url, urlPath, path, bytes, width, height, title, origin }`；截图落盘 `data/captures/<subject>/`，经 `GET /api/captures/<subject>/<file>.png` 读取。
- 不再提供 `status()` / `tabs()` / `eval()` / `cmd()` / `newtab()`。

## 内部 worker 协议（仅平台 ↔ worker，工具不可直接访问）

`POST /open` `{url, viewport?, allowOrigins}` → `{pageId,title,url,origin}`；`POST /screenshot` `{url|pageId, fullPage?, allowOrigins}`；`POST /title|text|close` `{pageId, allowOrigins}`；`POST /interact` `{pageId, action, selector?, text?, key?, y?, allowOrigins}`；`GET /health` 仅返回 `{ok,connected,pages}`。除 `/health` 外全部要求 `Authorization: Bearer <BROWSER_WORKER_TOKEN>`。

## 安全边界

- 仅 `http/https`；拒绝 `file/data/javascript/chrome`；平台与 worker 双重校验 origin 白名单与危险地址（云元数据、链路本地、`169.254.*` 等）。
- worker 仅 compose 内网可达、不映射宿主端口；工具进程不继承 `BROWSER_*` 环境变量（`manager.childBaseEnv()` 过滤）。
- 所有动作审计写入 `data/audit/capabilities.jsonl`：记录 subject/toolId/action/scope/origin/pathname/成败/错误码/耗时；不记录令牌、worker 令牌、query/hash。
- 这是应用层权限边界，不是 OS 沙箱；仅在内网/受控网关后使用，不暴露公网。
