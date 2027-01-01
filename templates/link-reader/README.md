# link-reader（链接深读）

平台官方链接深读工具（`app` 型，`runtime: "rust"`，只声明 `browser:read`，不申请 `browser:interact`）。让 DSH / 小助手通过现有 `service-hub` 读取任意**公网**网页正文（含需要浏览器渲染的页面），无需为每个网站维护白名单，也不需要模型直接 `web_fetch` 内网地址。

## 实现说明

- 源码：`src/main.rs`（Rust 原生实现，仅依赖 `serde_json` 与 `url`，不依赖 Node / Python / 平台 `lib/`）。
- 入口：`bin/link-reader`（x86_64 Linux musl 静态可执行文件，由平台 `runtime: "rust"` 直接 exec，端口作为 `argv[1]`）。
- 监听：`127.0.0.1:<port>`；环境变量只读取平台注入的 `CAP_BROKER_URL` / `CAP_TOKEN`。
- 自包含：私网/保留地址判断、并发闸门（1 活跃 + 6 排队）、超时与错误码映射均在二进制内实现。

## 构建（x86_64 Linux musl 静态二进制）

首次准备：`rustup target add x86_64-unknown-linux-musl`。

```sh
cargo test --manifest-path templates/link-reader/Cargo.toml
cargo build --release --target x86_64-unknown-linux-musl --manifest-path templates/link-reader/Cargo.toml
mkdir -p templates/link-reader/bin
cp templates/link-reader/target/x86_64-unknown-linux-musl/release/link-reader templates/link-reader/bin/link-reader
```

Windows 本机交叉编译（无 musl-gcc 时用 Rust 自带 `rust-lld` + self-contained musl）：

```powershell
$lld = "$env:USERPROFILE\.rustup\toolchains\stable-x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\bin\rust-lld.exe"
$env:CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER = $lld
$env:CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS = "-C link-self-contained=yes"
cargo build --release --target x86_64-unknown-linux-musl --manifest-path templates/link-reader/Cargo.toml
```

## 部署与授权

1. 平台已开启 `allowPublicInternet: true`（在 `data/browser-policy.json` 设置，热生效）且 `browser-worker` 已升级到支持本地出站代理的版本。
2. 将 `manifest.json` 与 `bin/link-reader` 部署到 `/app/tools/link-reader/`（`bin/link-reader` 需可执行，平台以 `./bin/link-reader <port>` 托管；zip 导入时需保留可执行位）。
3. 部署后拿到该工具的 `revision`，由管理员调用 `POST /api/admin/capability-grants`（请求头 `X-Admin-Pass`，JSON 体 `{"toolId":"link-reader","scope":"browser:read","revision":"<可选，传入时须与当前一致>"}`）完成按 revision 绑定授权，再通过 `restart_tool` 或重启平台让 `link-reader` 子进程拿到含 `browser:read` 的 `CAP_TOKEN`。

## HTTP 接口（供 service-hub REST 调用）

- `GET /health` → `{ "ok": true, "tool": "link-reader" }`
- `GET /read?url=<http(s) URL>&max=<默认8000，上限20000>&settle=<毫秒0..3000，默认600>` →
  - 成功 `200`：`{ ok, title, url, requestedUrl, origin, text, chars, truncated, fetchedAt }`
  - 失败：`400 invalid_url` / `400 origin_denied`（内网/本机/保留地址策略拒绝，避免 `service-hub` 把 403 误判成令牌失效）/ `403 scope_denied`（未授权 `browser:read`）/ `429 busy|too_many_pages` / `503 browser_unavailable` / `504 timeout` / `502 read_failed`，均带 `{ ok:false, code, error }`
  - 并发：1 个活跃请求 + 最多 6 个排队，超出立即返回 `429 busy`
  - 无论成功或失败，只要已打开页面都会在返回前调用 broker `close` 释放页面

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

- 工具自身**绝不**对目标 URL 发起连接，所有网络访问都由浏览器 worker 发起。
- 开启公网模式后，目标 origin 无需命中 `allowedOrigins` 白名单，但字面私网/环回/CGNAT/链路本地/组播/保留 IP、`localhost`、userinfo、`file:` 等一律拒绝。
- 真实域名连接由浏览器 `browserContext` 独占挂载的本地出站代理（`127.0.0.1` 随机端口）做**全量 DNS 解析校验 + 固定已验证 IP 建连**，拦截重定向、子资源（XHR/图片/脚本）、WebSocket 对内网/元数据地址的访问（防 SSRF 与 DNS 重绑定）。
- Chromium 启动参数禁用 QUIC（`--disable-quic`）与 WebRTC 非代理 UDP，避免绕过 HTTP 代理。
- 平台内置 `capture_platform_page`（`subject === "platform"`）**不放宽** origin 白名单，始终只能截平台自身页面。
