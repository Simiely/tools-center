# 工具 SDK 文档（lib/sdk.js，v0.19.0）

平台提供给 app 工具的轻量能力客户端。工具进程启动时由平台注入 `CAP_BROKER_URL` 与一次性 `CAP_TOKEN`，SDK 统一经平台运行时 broker 调用能力；**不再直连浏览器端口或 CDP**。

> `static` / `link` 工具不注入任何能力环境变量；在平台外独立运行时这些函数会抛错（没有本地 8129/ensure 降级）。

## 快速开始

```js
// 工具入口 server.mjs（位于 platforms root 的 tools/<id>/ 下，按实际相对路径 import）
import { capStorageDir, capCatalog, capReadData, capBrowser } from "../../lib/sdk.js";

const dir = capStorageDir();            // storage 声明时：工具专属数据目录；否则 null
const catalog = await capCatalog();     // 统一能力目录（平台能力 + 其他工具只读数据源）
const metrics = await capReadData("nas-performance", "metrics"); // 读取已部署工具 ai.read 数据源
const browser = await capBrowser();     // 受控浏览器句柄（需管理员授权 browser:read / browser:interact）
```

## API

### `capStorageDir()`
返回工具专属数据目录（`CAP_STORAGE_DIR` 环境变量）。仅当 `manifest.capabilities` 包含 `"storage"` 时平台注入；未声明返回 `null`。**所有持久化数据写这里**——平台备份/恢复、WebDAV 同步以它为边界。

平台在启动工具进程前会创建并校验该目录（Linux/容器权限 `0700`，Windows 忽略 mode）；目录已被普通文件占用等准备失败时，工具会被拒绝启动并返回明确错误，不会带病运行。工具可以直接读写该目录，无需每次自行 `mkdir`；磁盘满、权限被外部修改等运行时写入错误仍由工具正常捕获处理。

### `capCatalog()`
`GET {CAP_BROKER_URL}/catalog`（`catalog:read`，所有 app 默认获得）。返回 `{ catalog, text }`：
- `catalog.platform`：`storage` 与 `browser` 的状态、scopes/actions；不暴露 worker 地址/内部端口/令牌。
- `catalog.tools`：已部署 app 的 `ai.read` 数据源摘要（id/title/description/format）与运行状态。
- `catalog.thisSubject`：当前令牌的主体、toolId、scopes 与运行时端点。

### `capReadData(tool, source)`
`POST {CAP_BROKER_URL}/data/read`（`tool-data:read`，所有 app 默认获得）。读取其他工具通过 `manifest.ai.read` 声明的只读数据源，复用平台唯一只读执行器（loopback-only、禁止重定向、5 秒超时、512KB 上限、Content-Type 白名单）。返回与 `read_tool_data` 一致的信封 `{ tool, source, title, format, data|text, fetchedAt }`。

### `capBrowser()` → 浏览器句柄
`POST {CAP_BROKER_URL}/browser/action`。需要工具声明 `browser:read` / `browser:interact` **且** 管理员按 `toolId + revision` 授权；否则返回 403 `scope_denied`。未启用 worker 时返回 503 `browser_disabled`/`browser_unavailable`。

| 方法 | 所需 scope | 说明 |
|---|---|---|
| `open(url, { viewport? })` | `browser:read` | 打开白名单页面，返回 `{ pageId, title, url, origin }` |
| `screenshot({ url? , pageId?, fullPage?, viewport? })` | `browser:read` | 返回 `{ capture: { url, urlPath, path, bytes, width, height, title, origin } }` |
| `title(pageId)` | `browser:read` | 返回 `{ title, url, origin }` |
| `text(pageId)` | `browser:read` | 返回 `{ text, truncated, url, origin }` |
| `close(pageId)` | `browser:read` | 关闭自己打开的页面 |
| `click(pageId, selector)` | `browser:interact` | 点击元素 |
| `fill(pageId, selector, text)` | `browser:interact` | 填写输入框并触发 input/change |
| `press(pageId, key)` | `browser:interact` | 向当前焦点元素发送按键事件 |
| `scroll(pageId, { selector?, y? })` | `browser:interact` | 滚动到元素或按像素滚动 |

不再提供 `status()` / `tabs()` / `eval()` / `cmd()` / `newtab()`；任意 JS 执行、CDP、新标签页、文件 URL 均不在工具能力面。

## 错误约定

broker 失败时 SDK 抛出 `Error`，附带 `code`（如 `unauthorized`、`token_invalid`、`token_stale`、`scope_denied`、`origin_denied`、`browser_disabled`、`browser_timeout`、`too_many_pages`、`text_too_large`、`screenshot_too_large`、`page_forbidden`、`page_not_found`）与 `status`。工具可捕获降级。

## 运行时环境变量（仅 app）

| 变量 | 说明 |
|---|---|
| `CAP_BROKER_URL` | 平台 broker 基址：`http://127.0.0.1:<平台端口>/api/capabilities/runtime` |
| `CAP_TOKEN` | 一次性运行时令牌（`tc_cap_...`）；进程停止/重启、代码 revision 变化、授权变化或撤销后立即失效。不要打印、落盘或转发 |
| `CAP_STORAGE_DIR` | 声明 `storage` 时的工具专属数据目录；平台在启动前创建并保证存在（新建目录 `0700`） |

平台启动子进程时会过滤 `*TOKEN*`/`*SECRET*`/`*PASSWORD*`/`*CREDENTIAL*` 等与 `CAP_*`/`BROWSER_*` 继承变量，但工具仍不应把 `CAP_TOKEN` 暴露到自身 HTTP 响应/日志中。

## manifest 声明示例

```json
{
  "id": "my-app",
  "name": "我的应用",
  "runtime": "node",
  "entry": "server.mjs",
  "port": 8101,
  "capabilities": ["storage", "browser:read"],
  "ai": { "version": 1, "read": [{ "id": "summary", "title": "摘要", "path": "/api/summary", "format": "json" }] }
}
```

`capabilities` 仅 app 型可声明；可用值 `storage` / `browser:read` / `browser:interact`。`browser` 两档还需管理员按 revision 授权，详见 [`docs/capabilities/browser.md`](capabilities/browser.md)。
