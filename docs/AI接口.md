# Tools Center AI 接口（MCP + REST）

给部署在 NAS 上的其他 Docker 容器（如 DeepSeek Harness）或局域网内其他机器上的 agent 使用：
让 AI 自己创建、更新、托管展示类网页（静态页 / 前端交互页）和 app 型服务，用户随后在浏览器打开访问。

## 1. 端点与鉴权

| 用途 | 方法与地址 |
|---|---|
| MCP（Streamable HTTP，推荐给 agent） | `POST {BASE}/mcp` |
| REST 工具清单 | `GET {BASE}/api/ai/tools` |
| REST 调用工具 | `POST {BASE}/api/ai/tools/<工具名>/call`，请求体 = 该工具的 JSON 参数对象 |
| OpenAPI 3.1 文档 | `GET {BASE}/api/ai/openapi.json` |
| 接入规范（本文件） | MCP 工具 `get_guide` / MCP 资源 `tc://guide` |
| 统一能力目录 | MCP 工具 `get_capability_catalog` / MCP 资源 `tc://capabilities` |

- `{BASE}` = 平台对外地址（如 `http://192.168.2.1:2626`；平台设置里可配 `PUBLIC_BASE_URL`，影响返回的浏览器 URL）。
- **鉴权**：请求头 `Authorization: Bearer tc_ai_...`（在网页「功能 → AI 接口」生成；明文只显示一次）。
  - `scope=author`（**默认推荐给自建 agent**）：可调用只读工具，并可新建工具、更新/覆盖/重启**由同一令牌创建**的工具；不能删除工具，不能修改人工工具或其他令牌创建的工具（403）；新建成功后平台在 `data/tool-meta.json` 记录 `owner: "ai"` 与 `ownerTokenId`
  - `scope=write`：调用全部工具（管理员兼容；可管理人工工具与删除工具，慎用）
  - `scope=read`：只能调用只读工具（`get_guide`/`list_tools`/`get_capability_catalog`/`capture_platform_page`/`read_tool_file`/`read_tool_data`/`get_logs`）
  - `read` 与 `author` 令牌的 `read_tool_file` 不能读取 `manifest.json`、`tool.json`、`.env*` 与 `data/` 目录（防泄露 env 密钥/业务数据），并拒绝符号链接目标与硬链接（`nlink>1`）绕过；管理员 `write` 令牌保持原有读取能力；`read_tool_data` 只按工具声明的白名单数据源读取，不接收调用方路径/URL
  - 令牌默认作用域为 `author`；显式传入非法 scope 会被拒绝；历史/未知 scope 按 `read` fail-closed 处理
  - 可生成多把命名令牌（`dsh-nas`、`4070s-agent`）并存、轮换、吊销；吊销后立即 401
- **AI 配置里不要填管理员密码**，只用 AI 令牌。

### 网络地址怎么填

| 调用方位置 | MCP 地址 | 说明 |
|---|---|---|
| 与 tools-center 在**同一个 docker compose 网络** | `http://tools-center:2626/mcp` | compose 服务名即 DNS（容器端口 8080 映射到宿主 2626；同一 compose 网络内用服务名+宿主映射端口 2626） |
| 同一台 NAS、**不同 compose 项目/网络** | `http://<NAS局域网IP>:2626/mcp` | 或把两个容器接入同一个 user-defined 网络后用服务名 |
| 局域网内其他机器上的 agent | `http://<NAS局域网IP>:2626/mcp` | 平台已监听 0.0.0.0 |

- MCP 客户端（DeepSeek Harness、Claude、其他支持远程 MCP 的客户端）配置示例：
```json
{
  "mcpServers": {
    "tools-center": {
      "type": "http",
      "url": "http://192.168.2.1:2626/mcp",
      "headers": { "Authorization": "Bearer tc_ai_你的令牌" }
    }
  }
}
```
- 网页端「功能 → AI 接口」里的 **对外访问地址（PUBLIC_BASE_URL）** 填你浏览器能打开的 NAS 地址（如 `http://192.168.2.1:2626`）。`deploy_tool` 返回的 `url` 用它拼；不填时回退到请求的 Host（如果 AI 容器请求的是 `tools-center:2626`，用户浏览器打不开这个主机名）。

## 2. 工具清单（11 个）

| 工具 | 读写 | 作用 |
|---|---|---|
| `get_guide` | 只读 | 读取本规范 |
| `get_capability_catalog` | 只读 | 读取统一能力目录：平台能力（`storage`、`browser:read`/`browser:interact` 及运行状态）与已部署 app 工具的只读数据源；不暴露内部路径/端口/令牌 |
| `capture_platform_page` | 只读 | 用平台受控 headless 浏览器给平台自身页面截图（仅平台 origin；不执行任意 JS、不访问外部站点）；返回截图 URL 与尺寸/标题；需启用 browser worker |
| `list_tools` | 只读 | 列出已有工具（含浏览器访问 URL、运行状态、`revision` 与 `owner`）；声明了 `ai.read` 的工具附带 `dataSources`（`id/title/description/format`），非法声明附带 `aiError`；同时返回 `platformCapabilities` |
| `deploy_tool` | 写 | 创建/覆盖工具并返回浏览器 URL、`revision`、`owner`。展示网页用 `static`，需后端才用 `app`，外链用 `link`；app 型可带 `ai` 声明只读数据源、带 `capabilities` 声明平台能力需求；覆盖已有工具需 `expectedRevision`（`author` 必填；管理员可选） |
| `update_tool_files` | 写 | 增量写入 `put` / 删除 `remove` 文件；static 即时生效，app 自动重启并等健康检查；需带 `expectedRevision`（`author` 必填；管理员可选）并返回最新 `revision` |
| `read_tool_file` | 只读 | 读取工具文件（≤512KB；二进制返回 base64），迭代前确认现状；`read`/`author` 令牌禁读声明文件/`.env`/`data/`，拒绝符号链接/硬链接绕过 |
| `read_tool_data` | 只读 | 读取工具声明的只读业务数据源（`tool` + `source`）：固定 GET `127.0.0.1:<工具端口>` 的声明路径，返回稳定信封；见下文「AI 只读数据源」 |
| `get_logs` | 只读 | 读取 app 工具最近日志（默认 100 行，最多 500） |
| `restart_tool` | 写 | 重启 app 工具并等健康检查（受归属校验：`author` 仅能重启自己的工具） |
| `delete_tool` | 破坏性 | 删除/注销工具，必须传 `confirm: true`；受归属校验（`author` 不能删除，管理员 `write` 可选传 `expectedRevision`） |

### deploy_tool 参数

```jsonc
{
  "id": "my-page",            // 必填，[a-z0-9-]
  "type": "static",           // 必填：static | app | link
  "name": "我的页面",          // 可选，默认用 id
  "desc": "一句话描述",
  "icon": "🌐",               // 可选 emoji
  "group": "工具",             // 可选，默认 工具
  "overwrite": false,         // 覆盖已有工具时必须 true（覆盖前自动快照旧程序文件，数据文件保留）
  "expectedRevision": "sha256:...", // 覆盖已有工具时必填（author）/可选（write）：目标当前 revision；并发变化返回 409 revision_conflict
  "requestId": "req-20261226-001",   // 可选：写操作幂等键（同一令牌+工具+操作，10 分钟内重复调用回放首次结果，不重复执行）
  "files": [                  // static/app 必填
    { "path": "index.html", "content": "<!DOCTYPE html>..." },
    { "path": "assets/app.js", "content": "..." },
    { "path": "logo.png", "content": "<base64>", "encoding": "base64" }
  ],
  // app 专用：
  "runtime": "python",        // 默认 python；也支持 rust（需提供可执行文件 entry）
  "entry": "server.py",       // python 默认 server.py；rust 必填（如 bin/my-tool）
  "health": "/health",        // 默认 /health
  "capabilities": ["storage", "browser:read"], // 可选：平台能力需求（仅 app）。storage / browser:read / browser:interact；browser 两档需管理员按 revision 另授权
  "ai": {                     // 可选：AI 只读数据源声明（v1 仅 app 型）
    "version": 1,
    "read": [
      { "id": "metrics", "title": "系统指标", "description": "CPU、内存与 Docker 健康度", "path": "/api/metrics", "format": "json" }
    ]
  },
  // link 专用：
  "url": "https://example.com"
}
```

返回示例：
```jsonc
{
  "ok": true,
  "created": true,
  "id": "my-page",
  "type": "static",
  "name": "我的页面",
  "url": "http://192.168.2.1:2626/tool/my-page/",  // 直接给用户在浏览器打开
  "healthy": null,   // app 型为 true/false（8 秒内是否探测到 health 200）
  "files": 2,
  "revision": "sha256:...", // 部署后的内容 revision（见下）
  "owner": "ai"              // human | ai
}
```

## 3. 什么时候用 static，什么时候用 app

| 需求 | 选择 |
|---|---|
| 纯展示页、落地页、报告页、图表页 | `static` |
| 前端交互（表单筛选、Tab、计算器、图表、localStorage/IndexedDB 保存偏好、读取同目录静态 JSON） | `static` |
| 需要服务端持久化给多端共享、调用外部 API、定时任务、登录态、WebSocket | `app` |
| 只是跳转到已有网站 | `link` |

**默认优先 static**：零进程、零端口、零资源占用、即时生效、无健康检查。

### static 约定

- `files[].path` 相对站点根，平台存到 `tools/<id>/site/`；**必须包含 `index.html`**。
- 页面内引用资源用**相对路径**：`./style.css`、`./assets/app.js`、`data/list.json`（不要用 `/app.js` 这种根路径，因为页面挂在 `/tool/<id>/` 子路径下）。
- 平台不注入 `window.__BASE__`；如需拼当前站点路径，用相对 URL 或 `new URL(".", location.href)`。
- 路由行为：
  - `/tool/<id>`（无尾斜杠）→ 301 到 `/tool/<id>/`（保留查询串，保证 `./app.js` 等相对资源正确）
  - `/tool/<id>/`、`/tool/<id>/dir/` → 对应 `index.html`，没有则回退根 `index.html`
  - 无扩展名路径未命中文件 → 回退根 `index.html`（SPA History 路由可直接用）
  - 带扩展名路径未命中 → 404（可放 `site/404.html` 自定义 404 页）
- 只支持 GET/HEAD（写操作请用 `update_tool_files`）；支持 ETag/304、Range/206、正确的 MIME；HTML `Cache-Control: no-cache`；自定义 404 页不参与 Range。
- 禁止访问点文件（`.env` 等）与越界路径；符号链接逃不出站点根目录。
- 资源大小限制：单次部署 ≤ 500 个文件且总内容 ≤ 20MB（base64 按解码后字节计）。

### app 约定

- Python 3（默认，镜像不包含 Node.js），入口默认 `server.py`，**必须监听 `127.0.0.1:sys.argv[1]`**，提供健康检查 `GET /health` 返回 200（可在 deploy 时用 `health` 改路径）；也支持 `runtime:"rust"` 直接执行入口二进制（端口作为 `argv[1]`）。
- `files[].path` 相对工具根（如 `server.py`、`public/index.html`）。
- 平台自动分配端口（8100–8199，覆盖已有工具保留旧端口），无需在文件里写死。
- 数据写在工作目录的 `data/` 下（默认 `dataFiles: ["data/**"]`，覆盖升级会保留数据；存储管理也会把 `data/` 识别为数据列）。
- 最小模板：

```python
# server.py
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port = int(sys.argv[1] if len(sys.argv) > 1 else "8100")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            body = json.dumps({"ok": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        body = b"<!DOCTYPE html><html><body><h1>Hello</h1></body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)


ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
```

- 平台反代会为 app 的 HTML 响应注入 `window.__BASE__="/tool/<id>"`，页面内请求自己的接口可用 `__BASE__ + "/api/..."`（或相对路径）。
- app 工具启动时平台注入 `CAP_BROKER_URL` 与一次性 `CAP_TOKEN`（每次进程启动重新签发，停止/更新/授权变化即失效）；`static`/`link` 不注入任何能力环境。平台后端为 Rust，**不再提供需要相对导入的平台 JS SDK 目录**：工具代码必须自包含，直接以 `Authorization: Bearer <CAP_TOKEN>` 调用 broker HTTP 接口——`GET {CAP_BROKER_URL}/catalog`（能力目录）、`POST {CAP_BROKER_URL}/data/read`（`{"tool","source"}` 读只读数据源）、`POST {CAP_BROKER_URL}/browser/action`（`{"action",...}` 受控浏览器动作，需管理员授权）；存储目录直接读 `CAP_STORAGE_DIR`。不要自行打印或持久化令牌。平台镜像不提供 `/app/lib` 或任何平台 JS SDK 兼容层，工具必须自包含。声明 `storage` 时，平台在启动前创建并校验 `CAP_STORAGE_DIR`（目录准备失败则拒绝启动并返回明确错误），工具直接读写即可。
- `update_tool_files` 更新 app 文件后自动重启并等待健康检查；启动失败用 `get_logs` 看日志修正后 `restart_tool`。
- **不能**通过 `update_tool_files` 修改 `tool.json` / `manifest.json`（防误删 env/dataFiles）；要改声明请用 `deploy_tool` + `overwrite: true`。

### AI 只读数据源（`manifest.ai` / `deploy_tool.ai`）

工具若希望被 AI 读取业务数据，在 `manifest.json` 声明 `ai`（或在 `deploy_tool` 传 `ai` 参数）：

```json
{
  "ai": {
    "version": 1,
    "read": [
      { "id": "metrics", "title": "系统指标", "description": "CPU、内存、存储、Docker 健康度等", "path": "/api/metrics", "format": "json" }
    ]
  }
}
```

- **v1 契约**：`ai.version` 必填且固定为 `1`；只允许 `ai.read`；每个数据源只允许 `id/title/description/path/format`，未知字段直接拒绝。
  - `id`：`[a-z0-9-]`，单工具内唯一；`title` 非空；`description` 可选。
  - `path`：必须以 `/` 开头，只允许站内普通路径；拒绝 `..`、`.`、点开头隐藏段、`?`、`#`、`%`、`\\`、协议/主机/端口与连续斜杠。
  - `format`：`json | text | markdown`，平台据此校验响应 `Content-Type` 并以对应 MIME 返回。
- **v1 范围**：仅支持 `app` 型工具通过本机 `http://127.0.0.1:<工具端口>` 提供只读数据；`static` 文件读取后端暂未实现，`link` 不支持。
- **读取行为**（`read_tool_data` / MCP 资源）：固定 `GET`、**禁止重定向**、超时 5 秒、响应上限 512KB、`Content-Type` 白名单；不转发调用方的 `Authorization`/`Cookie`；工具未运行时返回 503；任何声明/响应异常 fail closed。
- **返回信封**：
```jsonc
{
  "tool": "nas-performance",
  "source": "metrics",
  "title": "系统实时指标",
  "format": "json",
  "data": { "ok": true },      // format=json 时为 data；text/markdown 时为 text 字符串
  "fetchedAt": "2026-12-26T12:00:00.000Z"
}
```
- **MCP 资源**：`resources/list` 会按同一份 `ai.read` 目录列出 `tc://tools/<toolId>/data/<sourceId>`；`resources/read` 复用同一个只读执行器，资源内容为原始 JSON 文本或 Markdown/文本。不提供 Resource Template（避免把任意 URI 当通用代理）。
- 声明了 `ai` 但校验失败时：不会影响工具本身的托管与运行，只关闭该工具的 AI 数据读取，并在 `list_tools` 的 `aiError` 中给出诊断。

### 平台能力与运行时桥（v0.19.0，`manifest.capabilities`）

工具能力分为「声明需求」与「实际授权」两层：`manifest.capabilities` / `deploy_tool.capabilities` 只声明需要什么，声明本身不等于授权。

| scope | 声明方式 | 权限与动作 | 如何生效 |
|---|---|---|---|
| `catalog:read` | 自动获得（所有 app） | 读取能力目录 | 进程启动时自动注入 |
| `tool-data:read` | 自动获得（所有 app） | 读取其他工具 `ai.read` 只读数据源 | 进程启动时自动注入 |
| `storage` | `capabilities: ["storage"]` | 工具专属数据目录 `CAP_STORAGE_DIR`（平台启动前创建并保证存在，新建目录 `0700`） | 声明即生效 |
| `browser:read` | `capabilities: ["browser:read"]` | `open` / `screenshot` / `title` / `text` / `close` | 管理员按工具 id + revision 授权后生效 |
| `browser:interact` | `capabilities: ["browser:interact"]` | 在 `browser:read` 基础上增加 `click` / `fill` / `press` / `scroll` | 管理员按工具 id + revision 授权后生效 |

- **仅 app 型可声明能力**：`static`/`link` 声明任何 `capabilities` 都会被拒绝；旧声明 `"browser"` 不再接受，需拆成 `browser:read` 或 `browser:interact`。
- **运行时令牌不落盘**：平台内存保存令牌 sha256，工具进程每次启动时动态下发 `CAP_TOKEN`；工具停止、代码 revision 变化、授权变更/撤销都会使旧令牌立即失效（运行中的工具会被重启以领取新 scope）。平台同时过滤子进程继承的环境变量（`*TOKEN*`/`*SECRET*`/`*PASSWORD*` 等与 `CAP_*`/`BROWSER_*`），避免工具拿到平台密钥或 worker 令牌。
- **浏览器隔离**：浏览器能力由独立 sidecar worker（`browser-worker/`，headless Chromium）承载，不向工具暴露 CDP、任意 JS `eval`、`cmd`、`newtab`，也不向公网映射端口。默认平台要求目标 URL 命中 origin 白名单（`BROWSER_ALLOWED_ORIGINS` 或 `data/browser-policy.json`）；可选 `allowPublicInternet: true` 开启「公网直访、内网拒绝」模式（公网 http/https 免白名单，本地出站代理逐次做全量 DNS 校验并固定已验证 IP 建连防重绑定，平台内置截图 `capture_platform_page` 仍严格限平台自身 origin）；默认单主体最多同时打开 2 个页面、截图 ≤5MB、文本 ≤256KB。工具页面互相隔离归属，不能操作其他工具打开的页面。
- **截图与审计**：截图写入 `data/captures/<subject>/`，经 `GET {BASE}/api/captures/<subject>/<file>.png` 读取；所有能力目录/数据读取/浏览器动作追加到 `data/audit/capabilities.jsonl`（不记录令牌明文、不记录 query 串）。
- **平台内置截图**：`capture_platform_page` 使用 `subject=platform` 的只读通道（`browser:read`），只允许平台自身 origin（`PUBLIC_BASE_URL` 或 `127.0.0.1/localhost:<PORT>`），不受工具 origin 白名单影响。
- **管理员授权 API**（需要管理员密码，通过 `X-Admin-Pass` 头或 body `pass`；AI 令牌不能自行授权）：
  ```bash
  # 查看可授权工具、当前 revision 与生效 scope
  curl -s http://192.168.2.1:2626/api/admin/capability-grants -H "X-Admin-Pass: 管理员密码"
  # 授权（revision 可选；传入时若与当前不一致返回 409）
  curl -s -X POST http://192.168.2.1:2626/api/admin/capability-grants \
    -H "X-Admin-Pass: 管理员密码" -H "Content-Type: application/json" \
    -d '{"toolId":"my-app","scope":"browser:read","revision":"sha256:..."}'
  # 撤销某档或全部
  curl -s -X POST http://192.168.2.1:2626/api/admin/capability-grants/revoke \
    -H "X-Admin-Pass: 管理员密码" -H "Content-Type: application/json" \
    -d '{"toolId":"my-app","scope":"browser:read"}'
  ```
  授权绑定工具当前 revision：工具代码更新后旧授权自动失效，需管理员重新授权；授权文件 `data/capability-grants.json` 以 0600 保存。
- **启用 browser worker（可选 sidecar）**：在部署环境设置 `BROWSER_ENABLED=true`、`BROWSER_WORKER_URL=http://browser-worker:8201`、双方一致的强随机 `BROWSER_WORKER_TOKEN`，并运行 `docker compose --profile browser up -d`。未配置 worker 时目录返回 `browser: disabled/unavailable`，平台其他功能不受影响。

## 4. 推荐工作流

1. `get_guide` → 了解约定（或直接看 MCP 资源 `tc://guide`）
2. `get_capability_catalog` → 查看平台能力状态与已部署工具只读数据源（或 MCP 资源 `tc://capabilities`）
3. `list_tools` → 避免和已有 id 冲突；查看已有工具的 `dataSources`/`revision`
4. 调用 `deploy_tool`（type=static，files 含 `index.html`；需要读业务数据时 type=app 并声明 `ai.read`；需要 storage/browser 时声明 `capabilities`）→ 拿到 `url`
5. 把 `url` 给用户打开；需要浏览器验证平台页面时调用 `capture_platform_page`；后续修改用 `update_tool_files`（改哪些文件传哪些，不必整包重传）
6. 读取工具业务数据：`read_tool_data { tool, source }`（或 MCP `resources/read tc://tools/<tool>/data/<source>`）
7. 删除用 `delete_tool` + `confirm: true`

## 5. MCP 请求示例

```bash
# 1) initialize
curl -s http://192.168.2.1:2626/mcp \
  -H "Authorization: Bearer tc_ai_xxx" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"demo","version":"1.0"}}}'

# 2) tools/list
curl -s http://192.168.2.1:2626/mcp \
  -H "Authorization: Bearer tc_ai_xxx" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# 3) tools/call deploy_tool
curl -s http://192.168.2.1:2626/mcp \
  -H "Authorization: Bearer tc_ai_xxx" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"deploy_tool","arguments":{"id":"demo","type":"static","name":"演示页","files":[{"path":"index.html","content":"<!DOCTYPE html><html><body><h1>Hello</h1></body></html>"}]}}}'
```

协议说明：无状态 Streamable HTTP（单 POST 端点、不依赖 `Mcp-Session-Id`）；`notifications/*` 返回 202；请求带 `Origin` 时会校验来源（同 Host 或 `PUBLIC_BASE_URL`），非浏览器客户端不带 `Origin` 直接放行。

### MCP 双时代版本协商

- **legacy（`2025-06-18` / `2025-11-25`）**：沿用 `initialize`；`protocolVersion` 只回显服务端支持的版本（请求不支持时回落 `2025-11-25`，不会原样回显任意值）。后续请求可省略 `MCP-Protocol-Version` 头。
- **modern（`2026-07-28`）**：请求头带 `MCP-Protocol-Version: 2026-07-28`，或在请求 `params._meta["io.modelcontextprotocol/protocolVersion"]` 声明版本；可调用 `server/discover` 获取 `resultType/supportedVersions/capabilities/_meta/instructions/ttlMs/cacheScope`。
- **modern 兼容边界**：当前实现 `server/discover`、`_meta` 版本声明、`resultType` 与 `ttlMs`/`cacheScope`；**未强制校验** `Mcp-Method` / `Mcp-Name` 头与 body 一致性，缺失这些头的 modern 请求仍按可用处理（属已知部分兼容，待有真实 modern 客户端需求再补齐）。
- 请求头或 `_meta` 携带不支持的版本：返回 JSON-RPC 错误 `-32022`（`data.supported` / `data.requested`）；请求头场景 HTTP 状态为 `400`。
- `tools/list`、`tools/call`、`resources/*` 在 legacy 与 modern 下均可使用；没有版本头的旧客户端行为不变。modern 下这些结果附带 `resultType: "complete"`；列表带短 TTL（`resources/list` 30 秒），`tools/call` 与 `resources/read` 数据读取为 `ttlMs: 0`（不长期缓存）。

### 错误状态

- REST `/api/ai/tools/<name>/call`：参数/业务校验失败 `400`、作用域/归属不允许 `403`、工具/文件不存在 `404`、版本/并发冲突 `409`、写限流 `429`、文件系统等内部错误 `500`、写后回滚不健康等 `502`（带 `manualInterventionRequired`）；响应体统一 `{ ok:false, error, code? , currentRevision?, rolledBack?, rollbackHealthy?, rollbackError?, manualInterventionRequired? }`。
  - `409` 的 `code`：`revision_required`（`author` 对已有工具覆盖/更新时未传 `expectedRevision`）或 `revision_conflict`（传入的 revision 已过期，附 `currentRevision`）；客户端应先重新 `list_tools` 获取最新 revision，人工核对后重试，**不要自动重试**。
  - `429` 的 `code` 为 `rate_limited`：每个令牌写调用默认 120 次/分钟（可用 `AI_WRITE_RATE_LIMIT` 调整），`requestId` 回放不重复计数。
  - `502` 的 `manualInterventionRequired: true` 表示自动回滚未完全成功，需要人工介入检查保留的 `.old-*` 目录/快照。
- MCP 工具执行错误在结果里以 `isError: true` 返回；`structuredContent` 同样携带 `code/currentRevision/rolledBack/rollbackHealthy/rollbackError/manualInterventionRequired` 等字段（协议层错误仍按 JSON-RPC error）。
- **并发控制与 revision**：`revision` 是工具程序文件（manifest、`tool.json`、代码；排除 `data/`、`.git`、`node_modules` 等）的 `sha256:` 摘要，写入后返回；`data/` 运行时数据变化不影响 revision。`author` 对已有工具的 `deploy_tool(overwrite:true)` 与 `update_tool_files` 必须带 `expectedRevision`；`write` 令牌可选（提供时必须匹配）；冲突时不落盘。
- **写审计与幂等**：写工具调用会向 `data/audit/ai-writes.jsonl` 追加一行 JSON（令牌 id/scope、工具、`requestId`、成败、耗时、错误码、回滚字段、revision 等；不记录文件内容）；写操作支持可选 `requestId`（最长 128），同一令牌+工具+操作的相同 `requestId` 10 分钟内回放首次结果（内存态；进程重启后失效）。
- **回滚结果可验证**：部署/恢复失败时只有旧程序目录成功恢复且旧服务重新健康（或无需运行）才报告 `rolledBack:true`；否则返回 `rolledBack:false`、`rollbackHealthy:false`、`manualInterventionRequired:true` 并保留 `.old-*`/快照现场。

## 6. 安全与限制

- 平台信任模型：**工具是可执行的代码**（无 OS 沙箱；能力 broker 是权限边界而不是进程隔离）。请只在家庭内网使用，令牌泄露后立即在网页「功能 → AI 接口」吊销。推荐给 AI 的令牌使用 `scope=author`（只可新建/更新自己创建的工具，不能删除或改人工工具）；`scope=write` 仅作为管理员兼容权限。
- **能力权限冗余**：工具的 `capabilities` 声明只表示需求；`browser:read`/`browser:interact` 必须由管理员按 `toolId + revision` 显式授权，AI 令牌无法调用授权接口；代码更新或撤销后旧令牌立即 401；`static`/`link` 不注入能力环境；工具子进程不继承平台密钥与 worker 令牌。浏览器 worker 与平台分容器、仅 compose 内网可达，不映射宿主端口。
- **原子性**：同一工具 id 的部署/覆盖/更新文件/删除/重启/暂停经进程内串行锁排队；部署/更新在 `tools/` 同盘候选目录完成并校验通过后才原子替换，失败自动回滚旧目录与旧进程；临时目录（`.tmp-*`/`.old-*`）不会被扫描成工具或纳入磁盘清理。
- **参数校验**：`deploy_tool` 必须显式传 `type`，所有工具参数按 `inputSchema` 校验（未知字段拒绝）；`deploy_tool` 覆盖已有工具必须显式 `overwrite: true`，且覆盖前会把旧程序文件快照到 `data/backups/pre-overwrite/`；旧数据文件（`dataFiles` 声明 + 通用数据规则）保留。
- **删除备份**：`delete_tool`（以及网页删除）必须 `confirm: true`，删除前自动生成单工具备份 `data/backups/tools-<id>-<ts>.zip` 及同名 `.sha256` 校验文件（备份失败则中止删除）；备份保留份数遵循 `BACKUP_KEEP`。
- **备份冗余**：若配置 `BACKUP_MIRROR_DIR`，备份 zip 与覆盖前快照会镜像到该离卷目录（`tool-backups/`、`pre-overwrite/`）；离卷失败只产生 warning 不阻塞主流程。恢复时若存在 `.sha256` sidecar 会先校验完整性，校验失败拒绝恢复；旧版备份无 sidecar 仍可恢复（向后兼容）。
- **归属记录**：`data/tool-meta.json`（sidecar，原子写）只记录 AI 创建的工具归属；无记录视为 `human`。人工网页端删除/新建工具不登记 AI 归属，删除时会清理 sidecar 记录。
- **令牌存储**：`data/ai-tokens.json` 仅存 SHA-256 哈希与前缀，采用同目录临时文件 + fsync + rename 原子写；`lastUsedAt` 首次使用落盘、后续 60 秒节流。
- 请勿用 AI 接口覆盖你不希望 AI 改动的现有工具（如带密钥 env 的积分仪表盘等）；覆盖会保留旧 `env`/`capabilities`/`dataFiles`，但会替换程序代码。

## 7. 已挂载服务怎么读（给以后接入）

- 先 `list_tools`：返回每个工具的 `id/type/status/url/revision/owner`；声明了 `ai.read` 的 app 还会带 `dataSources`（`id/title/description/format`）。
- 每个 app 的挂载目录内都放有 `README.md` 使用说明，直接用 `read_tool_file { id, path: "README.md" }` 读取（只读，不会暴露 `.env`/`data/`）；如需字段口径、页面操作和数据边界，先读它。
- **`nas-performance`（NAS 性能监控）**：页面 `http://192.168.2.1:2626/tool/nas-performance/`；已声明只读数据源 `metrics`（`/api/metrics`，json：CPU/内存/网络/温度/Docker/工具/提醒）与 `storage`（`/api/storage`，json：外挂硬盘容量与挂载状态）。用 `read_tool_data { tool: "nas-performance", source: "metrics" | "storage" }` 读取。
- **`trae-credits`（积分仪表盘）**：页面 `http://192.168.2.1:2626/tool/trae-credits/`；已声明只读数据源 `summary`（`/api/ai/summary`，json：全账号剩余积分、今日消耗/到账、签到状态与到期统计的紧凑摘要，不含趋势/礼包明细），用 `read_tool_data { tool: "trae-credits", source: "summary" }` 读取。其他内网只读接口：`/tool/trae-credits/api/status`、`/api/accounts`、`/api/dashboard/all`（约 387KB，接近 512KB 上限，不建议整包高频给模型）、`/api/credits?account=<序号|id|uin>`、`/api/checkin/status`、`/api/scheduler/status`；具体见其 `README.md`。
- 只读工具对 `metrics`/`storage` 等数据源只做本机 GET、禁止重定向、5 秒超时、512KB 上限，不转发调用方令牌；不要把包含登录态/凭据的接口声明成数据源。