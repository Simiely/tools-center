# CHANGELOG.md

## v0.20.3 (2026-12-28) · 平台基础镜像补齐 Python3 / PyYAML / OpenSSH 客户端

- 平台 `Dockerfile` 在 `unzip git` 基础上补装 `python3`、`python3-yaml`、`openssh-client`：`registry.js` 早已声明支持 `runtime: "python"`，lattice-board 的 `preflight_task`/`complete_task` 门禁依赖 Python3 + PyYAML 执行知识库 `preflight.py`；原镜像实测缺少 `python3` 导致门禁在容器内 fail-closed。`openssh-client` 原由 `git` 推荐依赖间接带入，现显式声明固定依赖。
- 部署与回滚：按 `docs/验收流程.md` 走 CI 构建；NAS 升级前打 `ghcr.io/simiely/tools-center:rollback-20261228-v0.20.2` 回滚标签，仅对 `web` 服务 `--no-deps` 重建，不动其它 compose 服务与挂载卷。

### 线上验收（NAS 2026-12-28 v0.20.3 实测）

- **平台升级**：CI run `52309883117` 完成后，NAS 拉取新镜像 digest `sha256:c44c6188…`，仅 `docker compose --env-file /dev/null up -d --no-deps web` 重建主容器；升级后 `/api/version` = `0.20.3`，容器 healthy，`PyYAML=6.0`、`git version 2.39.5`、`python3` 就绪；`net-collector`、`browser-worker`、`homeassistant`、`wechat` 等其它容器零重启。回滚 tag `ghcr.io/simiely/tools-center:rollback-20261228-v0.20.2` 已在 NAS 本地固化，compose 原文件已备份。
- **deploy_tool 托管 LBC / RG**：平台 MCP `deploy_tool` 成功创建 `lattice-board`（v0.5.1，分配内部端口 `8102`）与 `repo-gateway`（分配内部端口 `8103`），反代地址分别为 `http://192.168.2.1:2626/tool/lattice-board/` 与 `http://192.168.2.1:2626/tool/repo-gateway/`。原 KB（含 `.3` 操作规范）、6 个真实任务与 6 个真实等待点、原密令表完整迁移至持久卷；6 个真实等待点 SHA-256 与迁移前基线完全一致。
- **实机 E2E 24/24 通过**：外部客户端视角经平台反代验证静态资源与 `__BASE__`、MCP initialize/tools/list（17 工具）、`get_guide` 实时读到 `2026-12-28.3` 与新平台权威入口、真实任务 preflight 通过、命名认领 → decision 5 扩展字段写入 → open_wait → 看板 HTTP resolve 同源回答 → `await_wait` 立即唤醒 `answered` → `complete_task` 真 Python 门禁 PASS；恶意 Origin 403、平台 Origin 200；RG 用专用 SSH Deploy Key 成功读取私仓 `Simiely/knowledge-base`（`38a2b24`），非白名单仓库被拒 `FORBIDDEN`，直写 `main` 被拒 `BRANCH_FORBIDDEN`。测试临时任务与测试等待点已自动清理。
- **浏览器实机截图**：2560×1440 任务居中弹窗（1560×1280、2 栏、无横向溢出）与 390×844 移动端弹窗/首页（无横向溢出）均通过，0 JS 异常、0 失败请求。

## v0.20.2 (2026-12-28) · link-reader 目标策略拒绝改用 HTTP 400 避免触发重发令牌话术

- origin_denied（内网/本机/保留 IP 目标被拒）统一返回 HTTP 400 + code: origin_denied；invalid_url/invalid_scheme 本已是 400。原因：调用方 service-hub 把 401/403 统一包装为「服务令牌无效请重发密令」，URL 策略拒绝不是令牌问题；400 原样透出拒绝原因且 GET 不自动重试。真正缺 `browser:read` 授权的 scope_denied 仍返回 403。

### 线上验收（NAS 2026-12-28 实测通过）

- **版本与 CI**：`v0.20.2` commit `5f120c892110f2b66eea7f1d706bef0ceae24328` 推 GitHub `main`；`Build and Push Docker Image` run `52214855068` success（`repo-check` 仍因历史缺失 `tools/update-repo-kit.ps1` 未过，按既有规则记录、未改 `kit.lock.json`）。NAS `web` 以 `docker compose --env-file /dev/null up -d web` 升级至 `0.20.2` healthy，`/api/version` 返回 `{"ok":true,"version":"0.20.2","name":"tools-center"}`，镜像 revision 为 `5f120c89…`。
- **browser-worker fake-IP DNS 重建**：以 `--dns 223.5.5.5 --dns 119.29.29.29`（与原 compose `web` 一致）原地平滑重建 `tools-center-browser-worker`（保留原网络/别名/内存/`PORT`/`CHROME_PATH`/令牌环境变量，先 stop+rename 保底，新容器 healthy 后删旧），healthy 后 `resolveOutbound("https://example.com/")` 固定解析到真实公网 IP `104.20.23.154`（不再拿 `198.18.x.x` fake-IP）。仓库两份 compose 的 `browser-worker.dns` 已同步固化。
- **link-reader 部署与授权**：线上 `revision` 为 `sha256:be576d911a81ce7ea97d6b4c6837a1bdb8895fd610521feec17f7247c4a82cd0`，通过容器内 `/app/lib/capabilities/grants.js` 的 `grantScope("link-reader","browser:read",rev,...)` 授权后 `restart_tool`，`running`/`healthy`；`web` 容器重建后授权持久有效（`data/capability-grants.json`）。
- **公网放行 / 内网拒绝实测矩阵**：
  - `service-hub` REST 读 `https://example.com`：HTTP 200、`ok:true`，返回真实正文；
  - `service-hub` REST 读 `http://192.168.2.1:2626/api/version`：HTTP **400** `code:"origin_denied"`（干净返回拒绝原因，**不再**出现 service-hub 的「重发密令」提示）；未授 `browser:read` 的 `scope_denied` 仍返回 **403**；
  - 平台自身截图 `capture_platform_page`（参数 schema 仅 `{url, fullPage}`）对 `http://192.168.2.1:2626/` 返回成功：PNG `129361` 字节、`1440x900`、标题「软件工具集」，URL `http://192.168.2.1:2626/api/captures/platform/1798426999730-d43a8f11.png`。
- **回滚点**：平台镜像 tag `ghcr.io/simiely/tools-center:rollback-20261228-v0.19.1`（旧 ID `sha256:79dac19d…`）、worker 镜像 tag `ghcr.io/simiely/tools-center-browser-worker:rollback-20261228-ac07154`（旧 ID `sha256:2ed07691…`）；策略文件备份 `data/browser-policy.json.bak-pre-0.20.0-20261228-105611`；`web` 镜像版本回退可用 `v0.20.1`/`v0.19.1` tag。

## v0.20.1 (2026-12-28) · 补齐 browser-worker 公共 DNS 配置与 link-reader 错误码映射

### 实测根因修复（NAS iStoreOS/OpenClash fake-ip 环境实测）
- **根因**：NAS 路由器开启 Clash/OpenClash fake-IP 模式后，宿主的 DNS 返回 `198.18.x.x` 假 IP，且路由器只透明拦截 LAN 子网流量、不拦截 Docker 网桥（`172.22.0.x`）发往假 IP 的数据包。compose `web` 服务早已因同一问题配置了 `dns: [223.5.5.5, 119.29.29.29]`，但 `browser-worker` 手动部署时未带 `--dns`，容器内上游 DNS 落回 `127.0.0.1`（fake-IP），导致出站代理 `resolveOutbound` 把 `198.18.0.0/15` 假 IP 判为保留地址拒绝（`403`）。
- **修复**：在 `docker-compose.yml` 与 `docker-compose.nas.example.yml` 的 `browser-worker` 服务补齐 `dns: [223.5.5.5, 119.29.29.29]`（与 `web` 一致）；NAS 上 `browser-worker` 已按相同参数重建并验证解析真实公网 IP、公网深读恢复。文档补充说明手动 `docker run` 重建 worker 也必须带 `--dns`。
- `link-reader` 的 `mapError` 将浏览器侧 `invalid_url` 明确映射为 HTTP `400`（不再落到默认 502）。

## v0.20.0 (2026-12-28) · 公网直访策略（内网拒绝、外网不审）与出站防 SSRF 代理 + link-reader 模板

### 新增
- 浏览器策略新增可选开关 `allowPublicInternet`（env `BROWSER_ALLOW_PUBLIC_INTERNET` 或 `data/browser-policy.json` 字段，实时读取热生效，默认 `false` 保持原 `allowedOrigins` 白名单行为）：
  - 开启后，普通工具浏览器页面访问公网 http/https **不再要求 origin 命中白名单**（1 层 IP 维度筛选：外网自动放行、内网需白名单显式审核而默认拒绝）。
  - 字面私网/环回/链路本地/CGNAT/组播/保留/文档段/IPv6 映射/隧道地址、`localhost`/`*.localhost`、userinfo、非 http(s) 协议一律拒绝。
  - 平台内置 `capture_platform_page`（`subject === "platform"`）**永不放宽**白名单，始终只能截平台自身 origin（broker 强制传 `allowPublicInternet: false`）。
- 新增 `browser-worker/egress-proxy.mjs`：仅监听 `127.0.0.1` 随机端口的本地出站代理（HTTP + CONNECT + Upgrade），复用 `lib/core/outbound-http.js` 的 `resolveOutbound`（全量 DNS 答案校验 + 任一私网拒绝）与 `isPrivateIp`；TCP 建连**固定到已验证 IP**（覆盖 Agent 实例 `createConnection`），杜绝 DNS 重绑定 TOCTOU；浏览器跳转/子资源/XHR/WebSocket 全部经代理逐次校验，拦截内网与云元数据 `169.254.169.254`。
- `browser-worker/server.mjs`：公网模式为每个页面 browserContext 单独设置 `proxyServer` 与 `proxyBypassList: "<-loopback>"`（移除 Chromium 回环隐式直连绕过），不挂代理的普通白名单页面与平台截图互不干扰；代理不可用时公网模式拒绝开页（fail-closed）；Chrome 启动加 `--disable-quic` 与 `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` 防 UDP/QUIC 绕代理；主进程启动先起代理再启 Chrome，关闭时一并回收代理。
- 镜像与 CI：`browser-worker/Dockerfile` 构建上下文改为仓库根，直接拷入 `lib/core/outbound-http.js` 复用同一实现（不复制代码）；`.github/workflows/docker-build.yml` 的 `build-browser-worker` 同步改 `context: .`。`scripts/check.mjs` 纳入 `templates/` 语法检查。
- 新增官方模板工具 `templates/link-reader/`（`app` 型，仅声明 `browser:read`）：`GET /read?url=...` 通过受控浏览器读取公开网页正文，自带参数校验与 `isPrivateIp` 前置拒绝、并发排队上限、页面 `finally` 必关、`max`/`settle` 参数和错误码映射，供 DSH / `service-hub` REST 通用深读链接。

### 测试与门禁
- 新增 `tests/browser-egress-proxy.test.mjs`（私网字面/IPv6/变形 IPv4 拒绝且上游零命中；混合 DNS 拒绝；固定 IP 连接断言；CONNECT 隧道透传）、`tests/browser-public-policy.test.mjs`（热开关、内网拒绝、平台截图不放宽、回归原白名单）、`tests/link-reader.test.mjs`（参数与内网前置拒绝、成功读取与 `finally` close、错误码映射与失败也 close）。

## v0.19.1 (2026-12-27) · storage 数据目录启动前保证（根因修复）

### 根因与修复
- 修复 `capabilities: ["storage"]` 只注入 `CAP_STORAGE_DIR`、未创建目录导致 app 首次写文件 `ENOENT` 的缺陷。
- `lib/capabilities/storage/index.js` 新增权威导出 `toolDataDir(toolId)`（校验工具 id、纯路径生成）与 `ensureToolDataDir(toolId)`（幂等 `mkdirSync(..., { recursive: true, mode: 0o700 })`）。
- `lib/core/capability.js` 与 `lib/core/backup.js` 统一引用 `toolDataDir`，消除工具数据目录路径在多处硬编码的重复。
- `lib/core/manager.js` 在 `spawnChild()` 签发 `CAP_TOKEN`、启动进程前为声明 `storage` 的工具准备目录；目录被普通文件占用等失败场景拒绝启动，记录明确错误（`存储目录准备失败: ...`），不产生无令牌却运行的半成品。
- `lib/core/deploy.js` 部署健康失败消息附带 manager 真实失败原因，便于 AI/调用方定位。

### 测试与文档
- 新增 `tests/storage-dir.test.mjs`：覆盖路径纯函数、幂等创建、`0700` 权限、非法 id 拒绝、文件占位冲突失败。
- 扩展 `tests/capabilities.test.mjs`：覆盖真实写文件、目录权限、目录被删后重启重建、未声明 `storage` 不创建目录、准备失败拒绝启动并回滚。
- 更新 `docs/sdk.md`、`docs/AI接口.md`、`docs/ARCHITECTURE.md`、`docs/接入使用说明.md`、`templates/tool-template/README.md`、`templates/tool-template/server.mjs`，明确平台启动前目录保证与权限约定。
- `npm run check` 通过（78 文件）；`npm test` **195/195** 通过；`python3 tools/repo-kit/check_repo.py --root .` PASS；版本升至 `0.19.1`。

## v0.19.0 (2026-12-27) · 统一能力运行时与受控浏览器（按《The Pragmatic Programmer》/《Refactoring》复审落地）

### 统一能力目录与只读运行时桥
- 新增 scope 唯一事实源 `lib/capabilities/scopes.js`：`catalog:read`、`tool-data:read`（app 默认只读）、`storage`（声明即用）、`browser:read`、`browser:interact`；仅 app 可声明 `storage`/`browser:read`/`browser:interact`，旧 `"browser"` 与 `static`/`link` 声明均拒绝。
- 新增 `lib/capabilities/tokens.js`：内存态随机不透明 `CAP_TOKEN`（`tc_cap_…`，只存 sha256），按工具/主体撤销；`manager.spawnChild` 每次启动动态签发 `CAP_BROKER_URL` + `CAP_TOKEN`，停止/重启/崩溃/revision 变化/授权变化立即失效，不写入静态 `tool.env`。
- 新增 `lib/capabilities/catalog.js`：统一能力目录聚合平台能力状态与已部署工具 `ai.read` 只读源（不暴露内部路径/端口/令牌）。`get_capability_catalog` AI 工具与 MCP 资源 `tc://capabilities` 同源；`list_tools` 附带 `platformCapabilities`。
- 新增 `lib/capabilities/runtime.js` 与 `/api/capabilities/runtime/{catalog,data/read,browser/action}`：令牌鉴权 + 工具存在性/revision 新鲜度校验 + scope 校验；只读数据桥复用 `lib/ai/read.js` 唯一执行器；运行时令牌调浏览器动作时再次做动作→scope 映射。
- 新增 `lib/capabilities/grants.js`：管理员按 `toolId + revision` 授权（`GET/POST /api/admin/capability-grants`、`POST .../revoke`），授权文件 `data/capability-grants.json`（0600 原子写）；声明≠授权，代码更新后旧授权自动失效，授权/撤销会撤销旧令牌并重启运行中工具。
- 重写 `lib/sdk.js`：`capCatalog()`、`capReadData(tool, source)`、`capBrowser()`（仅 open/screenshot/title/text/close/click/fill/press/scroll）、`capStorageDir()`；移除旧 `ensure()` 与直连 CDP/eval/cmd/tabs/newtab。
- 安全冗余：`manager.childBaseEnv()` 过滤工具子进程继承的 `*TOKEN*`/`*SECRET*`/`*PASSWORD*`/`*CREDENTIAL*`/`*COOKIE*`/`*SESSION*` 与 `CAP_*`/`BROWSER_*`，防止工具拿到 worker 令牌等平台密钥；`lib/core/capability.js` 仅注入 `CAP_STORAGE_DIR`；`lib/capabilities/index.js` 只注册 storage，旧 browser 宿主不再注册。

### 受控浏览器（独立 sidecar）
- 新增 `browser-worker/server.mjs`（零依赖）与 `browser-worker/Dockerfile`（node:22-slim + Chromium + 中文字体）：独立 headless Chromium，除 `/health` 外全部要求 `BROWSER_WORKER_TOKEN`；每页独立 browserContext；仅受控动作，无任意 CDP/JS eval 暴露。
- 新增 `lib/capabilities/browser-policy.js` 与 `browser-broker.js`：`BROWSER_ENABLED`/`BROWSER_WORKER_URL`/`BROWSER_WORKER_TOKEN`/`BROWSER_ALLOWED_ORIGINS`/超时/大小/并发限制；origin 白名单（平台与 worker 双重校验）、危险地址拒绝、页面归属按 subject 隔离、截图 `data/captures/<subject>/` 经 `/api/captures/...` 读取、审计追加 `data/audit/capabilities.jsonl`（不含令牌/query）。
- 新增 AI 工具 `capture_platform_page`：平台自身页面只读截图（`subject=platform`、固定 `browser:read`，只允许平台 origin；不访问外部站点），用于平台自检与页面验收。
- 编排与 CI：`docker-compose.yml` / `docker-compose.nas.example.yml` 增加可选 `browser-worker` 服务（`profiles: ["browser"]`，默认不启动，不映射宿主端口）；GitHub Actions 增加 `build-browser-worker` 构建 `ghcr.io/simiely/tools-center-browser-worker`；`scripts/check.mjs` 纳入 `browser-worker/`。

### 测试、文档与版本
- 新增 `tests/capabilities.test.mjs`（scope 校验、令牌不落明文、目录、static/旧 browser 拒绝、动态令牌注入与撤销、revision 新鲜度、管理员授权/更新失效/撤销、数据桥、审计、环境秘密隔离）；新增 `tests/browser-broker.test.mjs`（假 worker 覆盖健康、open 上限、截图访问、origin 拒绝、页面归属、两档 scope、eval/cmd 拒绝、平台截图与审计）。
- 更新 `tests/mcp-e2e.test.mjs`（AI 工具 9→11）、`tests/manifest.test.mjs`、`tests/registry.test.mjs`、`tests/static.test.mjs` 断言。
- 用本机真实 Chromium 走平台 broker + worker 端到端实测 `capture_platform_page` 成功（PNG 79KB，中文标题正确）。
- `npm run check` 通过（78 文件）；`npm test` **193/193** 通过。
- 更新 `docs/AI接口.md`、`docs/capabilities/browser.md`、`docs/sdk.md`、`docs/security.md`、`docs/架构梳理.md`、`docs/ARCHITECTURE.md`、`docs/deploy-nas.md`、`docs/ROADMAP.md`、`README.md`、`templates/tool-template/README.md`；版本升至 `0.19.0`。

## v0.18.0 (2026-12-26) · 安全冗余与并发控制（按《Refactoring》第 2 版计划执行）

### 安全网 / 门禁
- `npm test` 从手工枚举文件改为自动发现 `node --test --test-concurrency=1 "tests/*.test.mjs"`，此前漏掉的 `tests/ai-data.test.mjs` 及后续新增测试自动纳入默认门禁。
- 全量检查：`npm run check` 通过；`npm test` **181/181** 通过（原 169 + 新增 tool-revision / ai-safety / backup-mirror / ai-write-safety）。

### 行为保持重构
- `runToolTransaction` 抽出 `restoreDeployState`（先行为保持，后增强回滚校验）。
- 新增 `lib/ai/policy.js` 统一 AI 调用策略（作用域/归属校验）；新增纯函数 `lib/core/tool-revision.js`（`sha256:` 程序文件 revision）；`lib/core/ai-tools.js` 移动为 `lib/ai/tools.js`，引用同步更新。

### 回滚结果可验证（不再假阳性）
- 新增 `lib/core/tool-health.js`：回滚后等待旧服务真实健康；`restoreDeployState` 返回 `attempted/rolledBack/rollbackHealthy/rollbackError/manualInterventionRequired`，失败保留 `.old-*`/快照现场；修复交换失败分支未换回旧目录的问题。
- `restoreFromZip` 与 `localRestore` 同样校验恢复后健康；REST 错误响应与 MCP `structuredContent` 附带回滚结果字段（502 带 `manualInterventionRequired`）。

### 权限边界（author 作用域 + 工具归属）
- `ai-tokens` scope 支持 `read|author|write`，缺省/空默认 `author`，非法显式 scope 返回 400；未知/历史 scope fail-closed 为 `read`。
- 新增 `lib/core/tool-meta.js`（`data/tool-meta.json` 原子写 sidecar，记录 AI 创建归属 `owner/ownerTokenId`，无记录默认 human）。
- `author`：只读 + 新建 + 更新/覆盖/重启自己令牌创建的工具；不能删除，不能改人工或其他令牌工具（403）。`write` 保留管理员兼容。`deployTool`/`updateToolFiles`/`deleteToolSafe`/`restartToolSafe` 在锁内校验归属；`read_tool_file` 对所有令牌均限制敏感路径。
- `publicTool`/`listToolsForAi`/部署/更新结果返回 `owner` 与 `revision`；前端令牌下拉默认 `author`，选项 `author/read/write`。

### 版本并发（revision / expectedRevision）
- `author` 对已有工具的覆盖/更新必须传 `expectedRevision`：缺失 `409 revision_required`，不等 `409 revision_conflict` + `currentRevision`，冲突在写盘前拒绝；`write` 管理员可选（提供时必须匹配）。`data/` 运行时数据变化不影响 revision。
- `delete_tool`/`deploy_tool`/`update_tool_files` schema 增加 `expectedRevision`；MCP 错误 `structuredContent` 含 `code/currentRevision`。

### 备份冗余与校验
- 新增 `lib/core/backup-mirror.js` 与 `CONFIG.BACKUP_MIRROR_DIR`（env `BACKUP_MIRROR_DIR`，可选）：备份 zip 写 `.sha256` sidecar，并镜像 zip 与覆盖前快照到离卷目录 `tool-backups/`、`pre-overwrite/`；离卷失败只进 warnings 不阻塞。
- `restoreFromZip` 恢复前校验 sidecar 完整性，失败 400 拒绝恢复；旧备份无 sidecar 兼容；delete 备份清理同步删除 sidecar 与镜像；返回 `sha256/mirror/mirrorFile/warnings`。

### 写审计 / 幂等 / 限流
- 新增 `lib/core/audit.js`：写工具调用追加 `data/audit/ai-writes.jsonl`（令牌、工具、`requestId`、成败、耗时、错误码、回滚字段、revision；不记文件内容）。
- `deploy_tool`/`update_tool_files`/`restart_tool`/`delete_tool` 支持可选 `requestId`（≤128）：同一令牌+工具+操作 10 分钟内回放首次结果（内存态，进程重启失效），回放不计限流。
- 每令牌写调用限流默认 120 次/分钟（env `AI_WRITE_RATE_LIMIT`），超限 `429 code=rate_limited`。

### DSH 插件 / 文档 / 部署
- `dsh-plugin-tools-center` 0.3.0 对齐：默认引导 `scope=author`；`list` 返回 `revision/owner`；写前自动取最新 revision 并带 `expectedRevision`；409 revision 冲突只报错不自动重试；403/429/502 提示更新；`verify.mjs` 28 项通过。
- 更新 `docs/AI接口.md`、`docs/security.md`、`docs/架构梳理.md`、`README.md`、`docs/deploy-nas.md`、`docker-compose.nas.example.yml`；Docker 工作流在 `v*` tag 时产出 semver 镜像标签，NAS 部署建议固定镜像 tag/digest 并保留上一个已知可用版本回滚。
- 新增 `docs/接入使用说明.md` 并在 README 文档索引置顶：一页写清 MCP / REST 接入、令牌作用域、9 个工具、static/app/link 约定、写安全与并发、NAS 升级与回滚，方便以后接手接入。

## v0.17.0 (2026-12-26) · AI 只读数据源（manifest.ai + read_tool_data + MCP Resources）

### 新增
- **版本化 AI 只读契约（`lib/ai/contract.js`）**：`manifest.json` 增加 `ai: { version: 1, read: [...] }`，v1 封闭字段集（`id/title/description/path/format`），严格校验版本、id 唯一、路径安全（拒绝 `..`、`?`、`#`、`%`、协议/主机/端口、点开头隐藏段与连续斜杠）与格式白名单（`json|text|markdown`）；未知字段直接拒绝（Crash Early）。
- **目录聚合（`lib/ai/catalog.js`）**：从注册表与 `manifest.ai` 派生 `list_tools.dataSources` 摘要（不暴露内部 path）；非法声明只关闭该工具的 AI 读取并返回 `aiError`，不影响工具托管；v1 仅 app 型。
- **只读执行器（`lib/ai/read.js`）**：仅访问 `http://127.0.0.1:<工具端口>` 的声明路径，固定 GET、禁止重定向、5 秒超时、512KB 上限、`Content-Type` 白名单，不转发调用方 `Authorization`/`Cookie`；工具未运行/健康失败/响应异常 fail closed。
- **AI 工具（9 个）**：新增 `read_tool_data({ tool, source })`（只读令牌可调用，返回稳定信封 `{ tool, source, title, format, data|text, fetchedAt }`）；`deploy_tool` 增加可选 `ai` 参数（v1 仅 app）；`list_tools` 附带 `dataSources`/`aiError`。
- **MCP Resources**：`resources/list` 按同一份目录列出 `tc://tools/<toolId>/data/<sourceId>`；`resources/read` 复用同一只读执行器，不提供 Resource Template；modern `2026-07-28` 响应补 `resultType/ttlMs/cacheScope`（`resources/list` 30 秒、数据读取 `ttlMs:0`）。
- **工具声明**：`nas-performance` 声明 `metrics`（`/api/metrics`，json）与 `storage`（`/api/storage`，json）；文档记录 `trae-credits` 只开放 `report`（`/api/export.md`，markdown），不开放含 cookie/账号/管理后台/大响应的接口。

### 测试与文档
- 新增 `tests/ai-data.test.mjs`（契约、目录聚合、只读执行器：正常 JSON/Markdown/文本、非 200、重定向、错误 Content-Type、非法 JSON、超大、超时、网络错误、未运行 503）；扩展 `tests/deploy.test.mjs`、`tests/mcp-e2e.test.mjs`、`tests/manifest.test.mjs` 覆盖 `ai` 写入/覆盖保留/static 与非法声明拒绝、`read_tool_data`、REST 同源、MCP Resources 与 modern 缓存字段。
- `npm run check` 通过；`npm test` **164/164** 通过。
- 更新 `docs/AI接口.md`、`docs/security.md`、`docs/架构梳理.md` 与 `README.md`；版本升至 `0.17.0`。

## v0.16.2 (2026-12-26) · 镜像打包修复（AI 接入规范随镜像发布）

### 缺陷修复
- **`get_guide` / MCP `tc://guide` 在容器内返回“规范缺失”占位文本**：根因是 `.dockerignore` 排除了整个 `docs/`，且 Dockerfile 未复制 `docs/AI接口.md`，运行时 `readGuide()` 读不到 `/app/docs/AI接口.md` 后静默降级为占位文本
- **`.dockerignore`**：`docs/` 改为 `docs/*` + `!docs/AI接口.md`，只放行接入规范一个文件，其余文档仍不进入构建上下文
- **`Dockerfile`**：新增 `COPY docs/AI接口.md ./docs/AI接口.md` 与 `RUN test -s ./docs/AI接口.md`；缺失或空文件时在 CI 构建期直接失败，不再等到运行时才发现
- **回归测试**：新增 `tests/docker-packaging.test.mjs`，校验 Dockerfile 复制/自检规则、`.dockerignore` 放行顺序与规范正文非空

### 验证
- `npm run check`；`npm test`（含新增打包回归测试）
- GitHub Actions 构建并推送 `ghcr.io/simiely/tools-center:main` 后，NAS 拉取新镜像复验 `get_guide` / `tc://guide` 返回完整规范
- 版本升至 `0.16.2`

## v0.16.1 (2026-12-26) · scenario-walkthrough 复审修复（进程监督 / 出站安全 / 恢复事务）

### 安全与一致性
- **出站 HTTP 统一安全边界（`lib/core/outbound-http.js`）**：favicon 抓取与在线导入下载统一走 `fetchOutbound/downloadOutbound`——IPv4/IPv6 私网、环回、链路本地、CGNAT、组播、保留地址（含 IPv4-mapped / NAT64 / 6to4 / Teredo）全拦截；DNS 全量解析任一私网即拒；连接固定已验证 IP 防 DNS rebinding；逐跳校验重定向（最多 3 跳，拒绝 HTTPS→HTTP 降级）；超时与最大字节上限；HTTPS 代理不再跳过证书校验。`/api/favicon` 加入管理员密码门，前端改走 `X-Admin-Pass`
- **读权限加固**：`read_tool_file` 在请求路径与 realpath 双检 `data`/`.env*`/声明文件，只读令牌遇符号链接目标、硬链接拒绝（防绕过读取敏感文件）
- **link URL 白名单**：`registry.isValidLinkUrl/assertLinkUrl` 统一校验仅 `http/https` 且有 hostname，创建/更新/部署/AI 接口共用；前端 `openToolTarget` 新窗口统一 `noopener,noreferrer`
- **清理旧旁路**：`POST /api/files` 仅保留「multipart 零输入 zip 部署」；JSON 直写、带 `path` 直写一律返回 `410` 并指引用统一事务入口
- **防 zip 炸弹预检**：解压前读取中央目录，拒绝超限条目数/解压体积、绝对路径、`..`、符号链接、加密与 ZIP64

### 进程监督与恢复事务
- **进程监督/对账器（`lib/core/manager.js`）**：统一 `reconcile/reconcileAll/sync/startAll/waitHealthy/probeHealth`；配置指纹比对（端口/cmd/cwd/env/健康配置）、generation 防旧回调误判、停止等待真正退出、健康结果立即写回、崩溃指数退避有上限、连续失败标记 `error` 停止拉起；pause/resume/restart/reload 全部串行生效不重复拉起。per-tool 锁改为 `AsyncLocalStorage` 可重入异步锁（`lib/core/tool-lock.js`），避免事务内核自锁
- **部署/更新事务（`lib/core/deploy.js runToolTransaction`）**：健康检查失败抛 `502` 并自动停新进程、换回旧目录、重启旧服务；更新前快照；删除先备份再停服
- **备份/恢复事务**：`restoreFromZip` 校验候选后原子换入、失败回滚；`localRestore` 先快照再换入、恢复后重启 app 等健康、失败换回旧数据并恢复旧服务；`listBackups` 不混入内部快照，`pruneBackups` 用户备份与各类内部快照分开保留；`scanTools/scanDisk` 跳过 `.pre-restore-*`
- **Git 导入**：改用统一事务内核校验/落位/健康/回滚，导入后排除 `.git`；`Dockerfile` 补充 `unzip git`
- **磁盘清理**：按目录名或声明 id 查找，成功/失败双清 removed/paused，清理/恢复路由 await 监督器

### 测试与文档
- 新增 `tests/security-supervisor.test.mjs`（13 项）：出站私网拦截、监督器状态机、部署/备份/数据恢复回滚、read_tool_file 越权、link URL、zip 预检、`/api/files` 410、Git 导入
- `npm run check` 61 文件通过；`npm test` **159/159** 通过；`check_repo.py` PASS
- 更新 `README.md`、`AGENTS.md`、`DEVELOPMENT.md`、`docs/security.md`、`docs/ARCHITECTURE.md`、`docs/使用指南.md`、`docs/AI接口.md`、`rules/常见坑.md`；版本升至 `0.16.1`


## v0.16.0 (2026-12-25) · 管理接口密码门收紧 + 复制令牌修复 + 只读令牌限制

### 安全收紧
- **统一管理密码门（`lib/routes/helpers.js requireAdmin`）**：设置管理员密码后，以下接口未携带 `X-Admin-Pass` 请求头或 `body.pass`（兼容 `adminPass`）统一返回 `403 {ok:false,needAuth:true}`：
  - `GET /api/admin/settings`、`GET /api/admin/disk`、`GET /api/admin/ai-tokens` 及其写接口
  - 备份全家族：`/api/backup`、`/api/restore`、`/api/tools/backup`、`/api/tools/backup/restore`、`GET /api/tools/backup/download`（原先可直接下载含代码+数据的 zip）
  - 应用管理/维护：`/api/admin/disk/clean|clean-data|restore`、`/api/tools/meta`、`/api/tools/restore`、`/api/reload`
  - 运行时控制：`POST /api/tools/<id>/restart|pause|resume`、`POST /api/capabilities/<name>/ensure`
  - WebDAV：`/api/webdav` 及 `test|upload|download`
  - 其他：`GET /api/logs/<id>`、`POST /api/ui-order`、`GET /api/tools/import/status/<id>`
- **新增公开只读 `GET /api/public-config`**：仅返回 `{ok:true, modules}` 供首页决定入口显隐，避免首页加载模块开关也需要密码；完整 settings（含 `publicBaseUrl`）仍需密码
- **前端密码仅内存缓存**：`public/js/api.js` 新增 `adminJson/adminFetch/adminPassFor`，统一发送 `X-Admin-Pass` 头；不写 localStorage/sessionStorage/Cookie，刷新即清空，避免同源静态页借用 Cookie；同步修复设置保存、AI 令牌管理、备份下载/恢复/删除、磁盘恢复、应用编辑、导入轮询、重启/暂停、日志读取、拖拽排序等此前在设密后必然 403 的前端调用
- **备份下载改为 fetch+blob**：带密码头下载，替代无法带头的 `<a href>` 直链
- **认证细节**：`checkPass` 摘要比较改用 `crypto.timingSafeEqual`；`saveAdminPass` 改原子写（0600）；`passOk` 支持 `body.pass`/`body.adminPass`/`X-Admin-Pass`；`auth` 模块关闭时按模块说明放行
- **AI 只读令牌限制**：`read_tool_file` 在 `scope=read` 时拒绝读取 `manifest.json`、`tool.json`、`.env*` 与 `data/` 目录（可能含 env 密钥/业务数据），写令牌不受影响

### 缺陷修复
- **复制令牌按钮失效**：内网 `http://192.168.x.x` 属于非安全上下文，`navigator.clipboard` 为 `undefined`。`aiCopyToken` 改为优先 Clipboard API，失败回退隐藏 textarea + `document.execCommand("copy")`，仍失败则自动全选令牌并提示手动复制；令牌文本加 `user-select:all`
- 修复 `apiToolBackup.create/list/restore/del`、`apiDisk.restore`、`apiToolMeta.update`、`apiCreate`、`apiRestart/apiPause`、`apiLogs`、`apiUiOrder.save` 在设置密码后缺少凭证的问题

### 测试与文档
- 新增 `tests/admin-auth.test.mjs`：端到端验证设置密码后公开接口可用、管理 GET/POST 未认证 403、密码头/body 兼容、只读 AI 令牌禁读声明文件与 data
- 更新 `README.md`、`docs/security.md`、`docs/AI接口.md`；版本升至 `0.16.0`

## v0.15.0 (2026-12-25) · 安全/事务/并发加固 + MCP 双时代协议

### 安全与一致性
- **工具 id / 路径统一白名单（`lib/core/safe-path.js`）**：修复 `removeTool` 幽灵分支 `path.join(DIRS.tools, id)` 的路径穿越（`DELETE /api/tools` 与 MCP `delete_tool` 均可达）；扫描/备份/磁盘管理跳过 `.tmp-*`/`.old-*` 内部目录；写入逐段 lstat 拒绝符号链接穿越
- **部署事务化（`lib/core/deploy.js` 重写）**：同一工具 id 经 `withToolLock` 串行；候选目录建在 `tools/` 同盘 → 携带旧数据（失败向上抛，不再空 catch 吞错）→ 替换前校验声明/站点入口/端口冲突 → 覆盖前快照 → 旧目录改名交换（失败回滚）→ 启动等健康；校验失败旧站/旧进程保持原样；临时/旧目录清理不残留
- **删除自动备份**：`deleteToolSafe` 在删除前生成单工具备份 `data/backups/tools-<id>-<ts>.zip`，备份失败中止删除；网页删除与 AI `delete_tool` 共用
- **参数校验**：`invokeAiTool` 按 `inputSchema` 做零依赖校验（必填/类型/枚举/范围/`additionalProperties:false`）；`deploy_tool` 不再在缺 `type` 时默认 `static`，防覆盖误伤
- **令牌文件原子写**：`ai-tokens.json` 改用同目录临时文件 + fsync + rename；`lastUsedAt` 首次使用必落盘、后续 60s 节流，避免每次鉴权同步重写
- **静态托管修正**：自定义 404 页不再套用 Range/206（无 `Content-Range`）；`/tool/<id>` 无尾斜杠 301 保留查询串（已有路由，回归覆盖）
- **REST 错误映射**：AI 接口按 `status` 返回 400/403/404/409/500（fs 系统错误 500），OpenAPI 补全错误响应说明
- **UI/死代码**：应用管理磁盘卡片 `static` 类型正确显示为 `static`；`restart/pause/resume` 文案改为「只有 app 型工具…」；移除 `MCP_TOOL_COUNT` 死代码与未用 import

### MCP 双时代协议
- **legacy**：`initialize` 只回显受支持版本（`2025-06-18` / `2025-11-25`），不支持的请求回落到 `2025-11-25`，不再原样回显任意字符串
- **modern（2026-07-28）**：支持 `MCP-Protocol-Version: 2026-07-28` 请求头与 `_meta["io.modelcontextprotocol/protocolVersion"]`；新增 `server/discover`（`resultType/supportedVersions/capabilities/_meta/instructions/ttlMs/cacheScope`）
- 请求头携带不支持的版本 → HTTP 400 + JSON-RPC `-32022`（`data.supported/requested`）；`_meta` 不支持同样 `-32022`；无请求头的旧客户端行为保持兼容

### CI / 测试
- `docker-build.yml` 的 lint 作业改为 Node 22 + `npm run check` + `npm test`（覆盖 `lib/mcp/*.js` 并跑全量测试）
- 新增 `tests/hardening.test.mjs`；扩展 `tests/mcp-e2e.test.mjs` 覆盖路径穿越、事务回滚、并发锁、缺字段拒绝、删除备份、原子写/节流、MCP 版本协商与 discover、静态 301/404 Range、REST 错误状态；全量 `npm test` **143/143** 通过
- 版本升至 `0.15.0`

## v0.14.0 (2026-12-25) · AI 接口（MCP + REST）+ `static` 静态站点托管

### 功能
- **新增工具类型 `static`**：`tools/<id>/site/index.html`，平台直接托管 `/tool/<id>/`，零进程、零端口、无健康检查
  - SPA 回退（无扩展名未命中 → 根 index.html；带扩展名未命中 → 404，可放 `site/404.html`）、MIME、ETag/304、Range/206、HEAD、HTML `no-cache`
  - 路径解码后 realpath 校验不越出 site 根；禁点文件/反斜杠/符号链接逃逸；不注入 `window.__BASE__`
  - 未改动 app/link 代码路径（`tool.json`/`manifest.json` 旧声明兼容不变）
- **AI 接口（MCP + REST，薄适配层）**：`POST /mcp`（Streamable HTTP，无状态 JSON-RPC：initialize/ping/tools/list/tools/call/resources/list/resources/read，Origin 校验）+ `/api/ai/tools`、`POST /api/ai/tools/<name>/call`、`GET /api/ai/openapi.json`
- **AI 工具声明表（唯一来源，8 个）**：`get_guide`、`list_tools`、`deploy_tool`（static/app/link，返回浏览器可打开 URL）、`update_tool_files`、`read_tool_file`、`get_logs`、`restart_tool`、`delete_tool`（需 `confirm:true`）
- **内置令牌**：`tc_ai_` + 32 字节 CSPRNG（base64url，约 49 字符）；`data/ai-tokens.json` 仅存 SHA-256 哈希与前缀；只显示一次；`timingSafeEqual` 校验；多把命名令牌并存/轮换/吊销；`scope=write|read`；`lastUsedAt`
- **设置页「AI 接口」面板**：生成/吊销令牌、一次性显示+复制、`PUBLIC_BASE_URL`（对外访问地址，用于返回用户浏览器 URL；未设回退请求 Host）
- **唯一部署事务内核 `lib/core/deploy.js`**：`zipToTool`（zip 导入）与 AI `deploy_tool`/`update_tool_files` 共用；覆盖（AI 需 `overwrite:true`）前快照旧程序文件到 `data/backups/pre-overwrite/`，旧 `env`/`capabilities`/`dataFiles` 与数据文件保留；app 部署/更新后自动重启并等健康检查（8s）
- 模块开关新增 `ai`（默认开启；关闭后 `/mcp`、`/api/ai/*`、令牌管理均 404）
- 接入规范单一来源 `docs/AI接口.md`（`get_guide` 工具与 MCP 资源 `tc://guide` 同源读取）+ `templates/static-template/`

### 清理 / 精简
- 移除从未实现的 `network` 空壳能力（`KNOWN_CAPABILITIES`、capabilities 注册、UI 标签、模板/文档）；校验文案改为从 `KNOWN_CAPABILITIES` 派生
- 删除 `docs/ROADMAP.md` 第 1 节（过时的「DeepSeek API 内置路线 B」及不合理的 key sha256 设计）
- 对外视图 `publicTool` 抽到 `lib/core/tool-view.js`（路由与 AI 接口共用）
- `docs/ports.md` 8134 `family-calendar` 标记为「已注销，端口已释放」（NAS 上平台已注销该工具）

### 验证
- 新增 `tests/ai-tokens.test.mjs`、`tests/static.test.mjs`、`tests/deploy.test.mjs`、`tests/mcp-e2e.test.mjs`（真实启动 `server.mjs` 跑通令牌、MCP、REST、静态托管全链路）；全量 `npm test` 133/133
- 回归：仅改 `zipToTool` 落点（迁入 `deploy.js`），保持降级 409/升级信息/数据保留行为；旧工具声明（V1/V2）无需任何改动

## 2026-12-25 · 标注已关闭的接入工具

- 「接入的工具」表：**家庭日历**（`item-expiry-reminder`，app，端口 8134）标注 **已关闭**
- 「接入的工具」表：**家庭告警推送**（`ntfy-alert`，link）标注 **已关闭**
- `docs/ports.md`：8134 `family-calendar`、8151 `ntfy-admin` 状态改为「已关闭」，端口按 30 天冷却期规则暂不释放

## 2026-11-18 · 接入 repo-kit 机器层（link-only）

- `schema/taxonomy.json` + `schema/kit.lock.json`（kit `2.9.0` / 规范 `2.1.4` / `link-only`）+ `tools/repo-kit/check_repo.py`
- `.github/workflows/repo-check.yml`：md / `schema/**` / `tools/**` 变更时跑链接与锚点检查 + 锁哈希校验
- 只改文档基建，不动产品代码；验收 `REPO CHECK: PASS`（ERROR=0、WARN=0）、`KIT LOCK: PASS`
## 2026-10-09 · README 接入工具表补充

- 「接入的工具」表新增一行 **家庭告警推送**（`ntfy-alert`，私藏仓库）—— 以 link 卡片接入
- 「接入的工具」表新增一行 **家庭日历**（`item-expiry-reminder`，私藏仓库）—— `platform/` 子目录挂载，平台托管进程（app，端口 8134）


> 版本变更记录。按版本分节,不拆分。

## v0.13.1 (2026-08-13) · 首页卡片分组拖拽排序 + 自动保存

### 功能
- **分组/卡片拖拽排序**:拖动分组标题重排分组顺序;拖动卡片组内排序;卡片拖到其他分组 = 修改工具分组(复用 `POST /api/tools/meta`,写回 tool.json,应用管理/分类 tab 同步)
- **自动保存**:拖动结束防抖 500ms 自动 `POST /api/ui-order` 持久化到 `data/ui-order.json`,刷新页面顺序保持
- 顺序数据与工具声明解耦:UI 偏好存平台数据目录,不写回 tool.json(拖动不触发工具重扫)
- 新组/新工具自动排后;删工具后渲染忽略失效 id,不崩
- **窄屏适配**(≤500px):顶栏 flex-wrap 换行、能力指示器/logo 副标题隐藏,366px 不再挤成竖排单字

### 实现
- 后端:`lib/core/ui-order.js`(load/save/校验,容量上限 64KB)+ `lib/routes/ui-order.js`(GET/POST,主干免密——UI 偏好低危+拖动高频,与"密码只保护敏感写面"原则一致)
- 前端:**SortableJS v1.15.7 引擎**(`public/js/vendor/sortable.min.js`,MIT,45KB,零依赖单文件,vendor 目录豁免零第三方铁律,注释标注来源/版本/许可);`public/js/dnd.js` ~99 行接入
- 拖拽体验:组间拖动(handle 标题)、同组排序、跨组拖=改分组(group:"tools" 共享组)、FLIP 让位动画(animation:100)、卡片本体跟手(forceFallback 半透明,`transition:none` 防滞后)
- 空组可拖入:`.grid:empty` 96px 虚线占位区 + 占位文案;groupOrder 记录的空组刷新后保留
- cards.js 渲染应用顺序(组按 groupOrder、组内按 toolOrder);api.js 加 apiUiOrder;app.js 加载时拉取
- 顶部分类 tab 顺序与分组顺序同源(都读 groupOrder),拖组后 tab 同步

### 验证
- 新增 tests/ui-order.test.mjs(7 例:规整/过滤/往返/超限/损坏容错);全量 104/104
- 端到端:GET 空 → POST 保存 → 回读一致;playwright 真实鼠标序列验证组拖/卡拖/跨组 + 刷新保持
- 拖拽实现细节与踩坑(transition 拖慢拖图、scale 位移偏差、空组落点)见 [`docs/drag-drop.md`](docs/drag-drop.md)

## v0.13.0 (2026-08-13) · 安全加固 + 架构收敛 + 卫生项修复

### 安全
- **POST /api/tools 加密码门**(passOk):设置密码后无凭证创建工具返回 403,封堵"任意 cmd 数组 = RCE"面(此前仅 import/files 有门)
- **密码哈希升级**:无盐 sha256 → scrypt + 16B 随机盐(OWASP 要求);旧 {hash:sha256} 记录校验通过自动升级为 v:2 格式,零手动迁移
- **favicon SSRF 防护**:抓取前 DNS 校验目标 IP,拦截私网/环回/链路本地/云 metadata/保留地址(CWE-918);新增 isPrivateIp/safeTargetUrl

### 架构
- 路由按职责拆分:tools-files(上传)/ tools-import(在线导入)/ tools-logs(日志)
- **/api/logs 独立为主干组**:关闭 import 模块后日志读取不再 404(此前被整组连带过滤)
- healthCheck 改 Promise.all 并行:N 个 down 工具最坏耗时 3s(原 N×3s)
- 删除 enabledModules() 死代码

### 卫生
- 备份保留策略 CONFIG.BACKUP_KEEP=10:数据备份目录与工具备份 zip 各自只留最近 10 份
- restoreFromZip 恢复前清理同 id 旧 .pre-restore-* 残留目录(防幽灵目录堆积)

### 验证
- 测试 89 → 97(新增 auth scrypt 4 例 + favicon SSRF 4 例);端到端 ②③⑦⑨⑩ 全绿

## v0.12.7 (2026-08-09) · icon 支持图片 + link 自动抓取网站图标

### 功能
- **icon 支持图片**(v0.12.7):icon 字段识别 `http(s)://` / `data:image/` 开头 → 卡片/详情渲染 `<img>`(圆角容器,emoji 兼容);`iconHtml()` 统一入口(ui.js),XSS 走 esc
- **link 快捷方式自动抓图标**:添加 link 时未手填图标 → 自动调 `GET /api/favicon?url=`,抓取目标站 favicon(① 解析首页 `<link rel=icon>` ② 兜底 `/favicon.ico` HEAD 校验),失败静默降级(仍创建)
- 后端新增 `lib/core/favicon.js`(`fetchFavicon`/`extractFaviconUrl`/`safeBase`,Node 原生 fetch + 4s 超时,零依赖)

### 修复(场景走查 2026-08-09)
- **P-1 目录名≠id 工具编辑失败**:scanDisk 按目录名查注册表(id 索引),手动放置且目录名≠id 的工具被误标 invalid、应用管理编辑报「工具不存在」——新增 byDir 目录名索引 + getToolByDir,scanDisk 双通道查询,前端编辑提交用 i.id
- **P-2 favicon 死链**:extractFaviconUrl 无 icon 声明恒返回 /favicon.ico,致 fetchFavicon ② HEAD 校验死代码——改为无声明返回 null,存在性由 HEAD 校验决定

### 验证
- 新增 tests/favicon.test.mjs(8 例:origin 解析/绝对/相对/相对协议/兜底/非法);全量 88/88 通过
- 端到端:GitHub → fluidicon.png(HTML 解析),Baidu → /favicon.ico(兜底);非法 url 400

## v0.12.6 (2026-08-09) · link 型快捷方式支持修改链接

### 功能
- **应用管理编辑弹窗:link 型新增「链接」输入框**(v0.12.6):编辑快捷方式时可直接修改跳转目标 url,保存即写回 tool.json;app 型不显示该行
- 后端  白名单新增 (仅 link 型接受,校验 http(s):// 前缀,app 型传 url 报错)
-  返回 link 型  字段供编辑弹窗回填

### 验证
- 新增 tests/meta-link.test.mjs(4 例:改 url 写回/非法 url 拦截/app 型拒绝/scanDisk 回填)
- 全量 80/80 通过;端到端:创建 link → 编辑 url → 写回确认 → 非法 url 400 拦截

## v0.12.5 (2026-08-08) · 单能力 Tab 自动隐藏(能力是环境需求,不是业务分类)

### 界面
- **能力 Tab 单能力时自动隐藏**(2026-08-08):顶部筛选 Tab 由「全部 + 分类 + 能力」构成——当所有工具只声明同一种能力(如都声明 `storage`)时,能力 Tab 只剩 1 个、与「全部」冗余且失去筛选意义;现仅当能力种类 ≥2 时才渲染能力 Tab;同时重置已选中的能力筛选
- 工具卡片/详情弹层的能力徽标(`cap-chip`/`capLabel`)**不受影响**,仍照常显示
- 参考场景:gh-release-center 等工具统一声明 `capabilities:["storage"]` 后,顶部不再出现孤立的「💾 存储」Tab

## v0.12.4 (2026-08-06) · 二轮审计加固(import/files 密码门 + git/logger/zip 清理)

### 安全
- **import + /api/files 密码门**(2026-08-06 二轮审计:两接口此前免鉴权,导入即拉起进程/可写 tools、data 路径 = RCE 面):设置密码后必须携带有效密码(`body.pass` 或 `X-Admin-Pass`),否则 403;未设置密码仍开放(内网单用户默认)。前端 `apiImport`/`apiUploadZipAuto` 设密后自动弹密码框随请求发送。实测:未设密放行 → 设密后无 pass 403、带 pass 放行
- `auth.js` 新增 `passOk(body, headers)` 统一校验入口

### 加固
- **git.js 临时目录 finally 清理**:克隆/识别/落位所有退出路径(含"未找到 manifest""目录冲突"抛错)统一清理 `.import-*`,不再残留 tools/
- **logger.js 写流安全**:detachLog 已 end 的流被子进程残留输出写入时静默(防 ERR_STREAM_WRITE_AFTER_END 崩进程)
- **zip.js zip 炸弹防护**:条目数 >10000 或解压总体积 >200MB 直接拒绝

### 验证
- 76/76 测试全过;import 密码门三态(未设密/设密无pass 403/带pass 放行)与 /api/files 密码门、CORS 跨源拦截均本地实测

## v0.12.3 (2026-08-06) · 全量代码审计修复(高危 RCE + 路径穿越 + 前端健壮性)

### 安全(高危)
- **修复 RCE:resolveWithinRoot 根错位**(upload.js)——旧实现 root=DIRS.tools 的父级(项目根),`POST /api/files` 无鉴权 + 任意 path(如 `lib/core/auth.js`)可写项目根任意文件 → 任意代码执行;**实测写入 lib/ 目录证实**。已收紧:结果必须落在 `tools/` 或 `data/` 下,恶意路径报"路径越界"(实测拦截),正常路径放行
- **修复 webdavDownload 路径穿越**(core/backup.js)——`remoteTs`(用户参数)只允许纯数字时间戳;`t.id`/`rel`(云端 manifest 可控)经 `safeJoin` 校验必须落在恢复目录内(实测 `../../etc`/`abc123` 全部拦截)

### 修复
- **manager 暂停→恢复后 stopped 标记残留**:该进程崩溃后 exit 回调直接 return → 不再自动拉起(restart:always 失效);start() 启动时重置 `rec.stopped=false`
- **前端应用管理内联 onclick 改事件委托**(disk-page.js):参数走 `data-dir`/`data-name` 属性而非 `esc()` 塞单引号字符串——名称含单引号不再导致删除按钮 JS 崩溃(改名功能使 name 用户可控);实测"O'Brien"类名称正常
- **Esc 补全**:passMask/cfmMask 此前点击空白可关但 Esc 关不了,行为不一致,已补齐
- **删除 disk-page.js 顶层 `diskRefresh()` 副作用**:违背"仅 app.js 有启动副作用"约定且加载即发请求(openDisk 已刷新)

### 清理
- 死代码:disk-page.js `fmtTime`、api.js `apiLogs`/`apiUploadZip`(无调用)、app.js 重复 JSDoc 注释块

### 验证
- 76/76 测试全过;RCE / webdav 穿越本地实测拦截;应用管理编辑(含特殊字符名称)端到端正常

## v0.12.2 (2026-08-06) · 应用管理(存储管理更名)+ 应用显示信息可编辑

### 存储管理 → 应用管理
- 顶栏按钮「存储」→「**应用**」(title 改为"应用管理(编辑应用显示信息/存储清理,大弹窗)")
- 大弹窗标题/说明/刷新文案同步更名「应用管理」;程序/数据分列、删除/清理/备份/恢复托管能力全部保留

### 应用显示信息编辑(新增)
- 每个**托管中**应用的程序列新增「✏️ 编辑」按钮 → 弹窗修改 **名称/图标/分组/描述**(即首页卡片上显示的内容)
- 保存即写回 `tool.json`(或 `manifest.json`,与 loadManifest 读取优先级一致),**不动 cmd/端口等运行配置**,进程无需重启(实测 health 保持 ok)
- 保存后应用管理列表 + 首页卡片/分类 tab 同步刷新;分组改了首页分类立即变化
- 校验:名称必填(空报"名称不能为空")、未知 id 报错;图标默认 🧰、分组默认「工具」
- 后端:`POST /api/tools/meta`(registry.updateToolMeta 白名单字段 + 写回 + 重扫);`scanDisk` 返回 icon/group/desc 供编辑表单预填
- 弹窗交互沿用现有规范:点击空白处/Esc/✕ 关闭
- 验证:76/76 测试全过;本地端到端——改名/改图标/改分组后 GET /api/tools 与 tool.json 均更新、工具保持运行

## v0.12.1 (2026-08-06) · zip 导入兼容修复(反斜杠打包根治 + 下载内容校验)

### 修复:Linux unzip 对反斜杠打包的 zip 误报"解压失败"
- **根因(2026-08-06 数据实证 + 资料佐证)**:gh-release-center 等发布 zip 用 **反斜杠 `\` 作目录分隔符**打包(Windows 风格,违反 zip 规范 APPNOTE「条目分隔符必须为 `/`」)。Info-ZIP unzip 6.0(NAS/Debian 容器默认)检测到反斜杠时发出警告 `appears to use backslashes as path separators`,**文件全部正常解出(自动转 `/`)但退出码返回 1**;平台旧逻辑 `code===0 才成功` 把警告级 exit=1 误判为失败 → 报"解压失败 exit=1"
- 现象闭环:同一 zip 本地 Windows 解压/上传成功(解压器宽容)、python/busybox 正常,唯独 NAS Docker 失败;解压后重新打包(7-Zip 生成正斜杠)即成功;workbuddy-credits-tool 平台版(v1.4.42)一直正斜杠所以从未出问题
- **修复**:`unzipAsync` 退出码放宽为 `isUnzipOk(code)` = 0/1 均成功(1=警告但已解压),≥2 才失败并附 unzip stderr 末行便于定位;新增单测 5 项(isUnzipOk:0/1 成功、2/3/null 失败)
- 真实 zipA(gh-release-center-v0.2.0.zip,反斜杠包)本地端到端上传验证:HTTP 201 安装成功

### 改进:zip 下载/上传内容校验(checkZipBuffer)
- 上传/链接导入的 zip 先校验魔数(PK 头)+ EOCD 完整性:空/过小报「仅 X 字节,可能损坏或传输中断」、非 zip 报「不是 zip 文件(魔数 ...)」、截断报「不完整(缺少末尾目录)」——不再笼统"解压失败",网络截断/文件损坏一眼可定位
- 新增 6 项单元测试(标准/空/非zip/截断/isUnzipOk),76/76 全过

## v0.12.0 (2026-08-06) · UI 重构(粉+磨砂玻璃) + 导入体验完善 + 弹浏览器修复

### 视觉(按 DESIGN.md 规范)
- **UI 重构**:主粉 `#ff9292` + 深色基底 `#141419`,完整色阶/辅助色/语义色 tokens;保留变量名映射新色值,组件零改动换肤
- **磨砂玻璃**:背景三色光斑层(粉/青/紫)、顶栏中玻璃(blur16+saturate140)、卡片轻玻璃(粉描边 hover 上浮)、弹窗重玻璃(blur20)、遮罩磨砂;`@supports` 降级
- **对比度修正**:主按钮亮底深字 `#2d1414`(9.78:1,原白字 FAIL);hover/active 走色阶;硬编码色清理;disk.html 同步

### 导入/覆盖
- **版本提醒**:覆盖导入对比新旧 tool.json `version`,返回 up/down/same/unknown 四态,前端 toast 区分
- **降级确认**:旧版覆盖新版默认 409 拒绝,前端 `confirm` 确认后才执行(拖 zip 与链接导入统一)
- **zip 链接导入修复**:removed 标记(解除托管残留)导致 scanTools 跳过 → 报"工具配置无效:未知";导入前 `restoreTool` 清除标记
- **单分类 tab 自动隐藏**:所有工具同分类时只留「全部」

### 交互
- **弹窗点击空白关闭**(8 个弹窗统一;密码确认框点空白=取消)
- **存储管理改大弹窗**(modal-xl 96vw×92vh,独立页改回弹窗,复用 disk-page.js)
- **刷新按钮交互**:点击旋转 + 防连点 + 动作说明 toast;顶栏「设置」→「功能」

### 修复
- **Windows 平台自动弹浏览器**:平台托管工具强制注入 `WB_COLLECTOR=file`(工具进程在 Windows 默认按桌面版 edge 运行导致自动 `cmd start`);工具侧 `scheme!==file` 判断保留(双保险)
- **存储弹窗函数重名**:disk-page.js `cardHtml` → `diskCardHtml`(覆盖 cards.js 首页卡片渲染的 bug)

## v0.11.11 (2026-08-06) · 弹窗点击空白关闭 + 存储管理改大弹窗

- **点击弹窗空白处(遮罩层)关闭**:所有 mask 弹窗(添加/详情/能力/密码/备份/设置/存储)统一事件委托,`e.target` 为遮罩层本体才关闭,点内容不关;密码确认框点空白 = 取消
- **存储管理独立页改回大弹窗**:首页「存储」不再新窗口打开 `/disk.html`,改为 `modal-xl` 大弹窗(96vw × 92vh,内容区独立滚动),复用 disk-page.js 渲染零改动;弹窗内置 刷新/备份全部/✕ 关闭
- 密码确认框 `cfmMask` 提升 z-index(130),避免被大弹窗盖住
- Esc 关闭补全 closeCap/closeDisk
- 验证:前端仿真 17/17(6 JS 无报错/开合/点空白关闭/点内容不关/Esc)+ 69/69 回归

## v0.11.10 (2026-08-06) · 添加工具统一入口(单输入自动识别)

- **去掉三个类型 tab,统一为一个智能输入框**:粘贴即识别——输入时实时显示类型标签(绿=Git 导入/蓝=zip 链接/灰=外部跳转/橙=托管进程),git 模式自动展开分支输入
- **自动识别规则**(前端检测,后端零改动):
  - `.zip` 结尾 URL → zip 链接导入(apiImport)
  - GitHub/GitLab/Gitee/GitCode 等域名或 `.git` 结尾 → Git 导入(apiImport,可填分支)
  - 其他 http(s) URL → 外部跳转卡片(apiCreate type=link)
  - 留空/普通文本 → 命名创建空白模板;拖 zip → zip 自动创建(优先级最高)
- 保留:名称可留空、高级设置、配置校验、进度条;import 模块关闭时禁止 zip/git 识别并隐藏拖拽区
- 前端仿真 12/12(识别规则 9 场景 + link/zip/空表单分发);后端零改动

## v0.11.9 (2026-08-06) · 密码保护补齐 + 设置即时生效(零重启)

- **密码保护补齐**(此前改密/WebDAV/恢复无保护):
  - `POST /api/admin/pass` 已有密码时必须提供正确旧密码(防未授权改密)
  - `POST /api/webdav` 保存配置需密码(写敏感凭据)
  - `POST /api/restore`、`/api/tools/backup/restore`、`DELETE /api/tools/backup` 需密码(破坏性写操作);创建/列表/下载仍免密(读操作)
- **设置即时生效(零重启)**:`lib/routes/index.js` 路由表改 `let` + `rebuildRoutes()`;保存功能开关后动态重建路由(ESM live binding 自动生效),不再需要重启——服务零中断,工具进程不受影响;前端文案改「保存即生效」并即时刷新入口
- 测试 +1(rebuild 动态生效)→ 69/69;实测:关 storage 保存后 disk 接口立即 404/恢复立即 200

## v0.11.8 (2026-08-06) · 架构收敛:模块注册表 + 数据识别公共层

- **模块注册表 `lib/core/modules.js`(单一事实来源)**:模块清单/默认开关/展示信息集中一处,settings(开关)与 routes(挂载)共用;新增模块只改 1 处注册
- **数据识别抽公共层 `lib/core/data-classify.js`**:classifyDirFiles 从 disk-ops 抽出,disk-ops(存储)与 tools-files(接入)共用——消除"接入模块依赖管理模块"的反向耦合;附加模块之间禁止直接 import,公共能力一律下沉 `lib/core/`
- **扩展点文档化**:架构梳理新增「如何新增一个附加模块(4 步)」——注册/实现/挂载/前端入口,主干零改动;微内核插件注册表成形
- 测试引用同步(settings/disk-ops),68/68 全过;代码净减(disk-ops 去重约 90 行)

## v0.11.7 (2026-08-06) · 整体功能开关(附加模块可启停)

- **功能开关中心**:新增 `lib/core/settings.js`——`data/settings.json` 持久化 + 环境变量覆盖(`MODULES_STORAGE=0` 等);6 个附加模块(storage 存储/backup 备份/webdav 云同步/auth 密码/capabilities 能力/import 在线导入)默认全开
- **路由级过滤**:`lib/routes/index.js` 按开关构建路由——关闭的模块整组不注册,后端接口 404(前端入口同步隐藏);主干(CRUD/反代/静态/设置)恒注册
- **import 模块归位**:在线导入路由(Git/zip 链接)从 tools-crud 迁入 tools-files,统一"导入"模块;cap.js 拆能力(可关)与静态(主干)
- **设置 UI**:首页顶栏「设置」弹窗,模块开关列表(名称+说明),保存需密码(auth 开启时);`/api/admin/settings` 为主干路由,关掉 auth 后仍能开回
- 测试 +7(settings 读写/env 覆盖/路由过滤/主干恒在)→ 68/68;使用指南新增「功能开关」章节

## v0.11.6 (2026-08-06) · 存储管理两列化(程序/数据/垃圾分列 + 独立页)

- **数据识别引擎**:`classifyDirFiles` 三分类(程序/数据/垃圾)——通用规则(`*.db*` SQLite 三件套连带、`data/ logs/ uploads/` 目录、`.env` 等)+ 工具 `tool.json` `dataFiles` 声明(glob)叠加;`tool.json/manifest.json/package.json` 等程序核心**硬保护永不归数据**;`upload.zip`/`.tmp-*` 归垃圾
- **scanDisk 扩展**:每项输出 程序/数据/垃圾 体积(递归统计)+ 数据文件清单 + `dataAlone` 残留标注(程序已删数据仍在)
- **独立页 `/disk.html`**(新窗口):两列卡片(程序列 | 数据列),数据明细、残留可回收统计、一键「备份全部」;首页「存储」按钮改新窗口,旧弹窗退役(disk.js 删除)
- **安全**:删除工具/清理目录/**清理数据**前自动备份(toolbackup → `data/backups/`,可还原);清理数据前二次确认列出文件;托管中工具清理数据自动"停进程→删→重启"
- **zip 覆盖升级保留数据**:升级工具时数据文件先暂存、程序替换后放回(升级不清数据)
- 新 API:`POST /api/admin/disk/clean-data`(只删数据,密码保护)
- 测试 +6(三分类/声明叠加/dataAlone/cleanDataFiles/防穿越/升级保留),全量 61/61;积分工具 tool.json 声明 dataFiles

## v0.11.5 (2026-08-06) · 导入进度条(异步任务化,不再干等)

- `POST /api/tools/import` 异步化:zip 链接 / Git 仓库导入立即返回 `202 + taskId`(不再阻塞请求数十秒),后台执行 下载→解压/克隆→创建→启动
- 新增 `GET /api/tools/import/status/<taskId>`:返回阶段/进度百分比/下载字节(状态机 queued→downloading→extracting|cloning→starting→done|error),任务 1 小时后自动清理
- 前端进度条:点「保存并启用」后按钮禁用变「⏳ 导入中…」+ 顶部进度条实时显示阶段与百分比(下载中→解压创建→启动→完成/红色报错);关闭弹窗自动清理
- 下载进度:downloadUrl 支持字节回调(大文件进度可见),下载超时 60s→180s
- 全链路仿真验证:202 秒回 5.8ms、轮询 6 次阶段回调、提交成功 UI 恢复;55/55 测试过

## v0.11.4 (2026-08-06) · 填 zip 链接导入(Release 资产直连创建)

- `POST /api/tools/import`:`url` 以 `.zip` 结尾 → 自动走链接导入:下载 → 解压 → 从 `tool.json` 自动创建/更新工具(与拖 zip 上传同链路),同一 id 再导=覆盖升级
- 下载支持 `HTTPS_PROXY`/`HTTP_PROXY` 环境变量(CONNECT 隧道 + TLS);兼容代理把响应包成 multipart 的解包
- 前端「Git 导入」提示改:"仓库地址 **或 Release 的 .zip 链接**"
- **名称放宽**:Git 模式(仓库或 .zip 链接)名称可留空——后端本就从 URL/tool.json 推导 id 与名称,不再强制前端填写;保存按钮/名称框标注"可留空从 zip 自动识别"
- 场景:工具 Release 附平台版 zip 资产 → 粘贴资产链接即自动托管,零输入

## v0.11.3 (2026-08-06) · 零输入 zip 上传(纯 zip 自动创建工具)

### 新能力

- **纯 zip 上传即创建工具**:`POST /api/files` 不带 `path` 字段时,平台自动解压 zip → 从 zip 内 `tool.json` / `manifest.json`(顶层或单层子目录)读取配置 → 校验 → 创建/更新 `tools/<id>/` → 自动启动
  - 同一 id 再次上传 = 覆盖更新(升级工具);无需先填名称、无需指定 path
  - 前端「+ 添加」支持:不填任何字段,直接拖入带 tool.json 的 zip 即可(零输入)
- 新增 `lib/core/upload.js#findManifest()`(zip 解压目录内定位声明文件)

### 使用

```
网页「+ 添加」→ 直接把 zip 拖进弹窗 → 平台自动创建并启动
curl -F "file=@tool.zip" http://<host>/api/files
```

### 配套

- `docs/使用指南.md` 第四节标注零输入上传;积分仪表盘部署包(zip 内已预填 wb-sync.json)上传后零配置可用

## v0.11.2 (2026-08-06) · 清理功能根因修复(删了又出现)

### 根因(核心 bug)

- `cleanupDisk`(存储管理清理)与 `removeTool`(删除工具)对"删除失败"的处理**语义相反**:
  - `removeTool` 失败 → `markRemoved`(保留标记,下次扫描跳过)
  - `cleanupDisk` 失败 → `restoreTool`(清除标记,下次扫描**又识别回来**)
- 后果:挂载点/占用目录删除失败后,平台把标记清掉,幽灵目录反复出现("删了又出现"),用户被迫手动清数据

### 修复(语义统一)

- `cleanupDisk` 删除失败 → **保留 removed 标记 + 返回具体错误**(与 removeTool 一致);EBUSY/EPERM 转为可操作提示「目录被占用或为 Docker 挂载点,需在宿主机处理(删除挂载源或改 compose)」
- 删除成功 → 彻底清 removed/paused 记录(行为不变)
- 前端清理结果:失败项**逐个列出目录+原因**(不再笼统"已转解除托管")
- `scanDisk` 新增 `mount` 字段(st_dev 设备号检测挂载点),挂载点幽灵提示「需在宿主机处理」
  - 注:Windows Docker Desktop 的 bind mount 在容器内 st_dev 相同,故 EBUSY 错误码兜底识别挂载点(全平台有效)

### 验证

- 测试 52 → 55(删除失败保留标记 / 幂等清理 / 挂载点不误报)
- Docker 容器实测嵌套挂载场景(wb-credits 式独立挂载):清理返回明确提示,再次扫描 ghost → removed,不再反复识别

## v0.11.1 (2026-08-05) · 密码交互修复 + 备份删除 + 版本号

### 修复

- **密码智能弹窗**:顶栏「密码」打开时探测密码状态,自动切换模式——
  - 无密码 → 「设置管理员密码」,输入**两次新密码**(一致才生效),不再要求旧密码
  - 有密码 → 「修改管理员密码」,旧密码 + 新密码(留空新密码 = 清除)
- **备份支持删除**:`DELETE /api/tools/backup`(toolbackup.js 加 deleteToolBackup,文件名安全校验防穿越,幂等删除);备份弹窗每条新增「删除」按钮
- 测试 50 → 52(备份删除 2 用例)

### 新增

- **底部版本号**:首页底部 fixed 显示 `Tools Center vX.Y.Z`(读 `GET /api/version` 镜像内 package.json),**更新成功与否一眼可辨**

### 验证

- 52/52 测试全过 + 密码全流程端到端(无密码设置/修改/旧密码拒绝/清除)实测通过

## v0.11.0 (2026-08-05) · 存储管理 + 生命周期控制 + 全局模块化重构

### 新增功能

- **内置「存储管理」工具**(顶栏「存储」按钮):列出 `tools/` 目录**所有**内容并分类——托管中 / 无效配置 / 已解除托管 / 幽灵目录(无 manifest)
  - 每项都有复选框可**批量清理**(需管理员密码),托管中工具先停进程再删
  - 已解除托管/无效配置可一键**恢复托管**;右侧状态词(运行中/已暂停/不可用/残留/幽灵)+ 分类说明图例
  - 后端 `lib/core/disk-ops.js`(scanDisk/cleanupDisk/cleanWithStop)+ `lib/routes/disk.js`;防路径穿越
- **工具暂停/恢复**:暂停 = 停止进程且**不再自动拉起**(持久化 `data/paused-tools.json`),恢复 = 重新运行
  - 卡片左上角 ⏸/▶ + ↻ 快捷按钮;详情弹窗同样可操作;卡片状态显示「⏸ 已暂停」
- **卡片交互优化**:点击卡片**直接打开工具**(不再弹详情);详情弹窗改为左下角 ⓘ 按钮触发
- **添加工具防重复**:保存按钮提交锁(连点不会创建多个副本)
- **密码可选**:设置密码可为空(= 无密码状态,空密码删除 admin-pass.json);初次登录不强制设置;修改可覆盖
- **幽灵删除兜底**:前端有卡片、后端查无此人的"幽灵工具"——删除前探测接口判定,确认弹窗明示「残留卡片」;后端幂等删除(ghost:true 标记)

### 重构(模块化)

- **抽 `lib/core/lifecycle.js`**:removedSet/pausedSet 状态管理独立(不依赖 registry,避免循环依赖);restoreTool 只清标记,扫描由调用方负责
- **拆 `lib/routes/tools.js`(189 行)→ 4 域**:`tools-proxy`(反代) / `tools-crud`(增删查+导入+校验) / `tools-files`(日志+上传) / `tools-prefix`(单工具控制)
- **拆前端 `public/js/ui.js`(294 行)→ 4 文件**:`ui.js`(基础/能力) + `cards.js`(渲染) + `detail.js`(详情弹层) + `disk.js`(存储管理)
- **registry.js 瘦身**:327 → 256 行,只保留注册表核心

### 测试与基建

- **补 manager/proxy 单元测试**(各 6 用例):进程托管(启动/停止/暂停联动/无效跳过) + 反代(link 302/404/500/__BASE__ 注入/上游 502)
- **测试总数 38 → 50**;全模块语法检查 32 → 39 文件
- **修测试基建**:Windows 下 `node --test` 并发子进程偶发 DLL 初始化失败 → 串行(`--test-concurrency=1`)+ 显式文件列表
- **Dockerfile**:apt 源换清华镜像(容器内构建提速,官方源国内 8 分钟下不完 → 9.7s);移除冗余 `VOLUME` 声明(避免匿名卷挂载风险)

### 验证

- 50/50 测试全过 + 39 文件语法全过 + 端到端(列表/存储清理/暂停恢复/反代/日志/幽灵删除/磁盘清理)全部通过

## v0.10.1 (2026-08-04) · 路由按域拆分(前瞻性模块化)

- **server.mjs 瘦身**:456 行 → 48 行(启动序列 + createServer + upgrade + listen)
- **lib/routes/ 按域拆分**:
  - `helpers.js`:sendJson/jsonBody/publicTool/refreshTools/serveIndex 共享工具
  - `tools.js`(工具/反代/日志/上传) + `backup.js`(备份恢复) + `webdav.js` + `admin.js`(密码) + `cap.js`(能力+静态)
  - `index.js`:合并各域路由 + matchRoute;顺序敏感段处理(backup 的 /api/tools/backup* 先于 tools 通配前缀)
- **死代码清理**:移除从未引用的 MIME 表
- 验证:29 测试全过 + 全域 API 冒烟(6 域全 OK)+ 真实容器 e2e(反代/备份/前端正常)

## v0.10.0 (2026-08-04) · 工具级备份/恢复

- **lib/core/zip.js**:零依赖 zip 打包/解包(Node 内置 zlib.crc32+deflateRaw),多目录合并打包、CRC 校验、防 zip-slip 路径穿越
- **lib/core/toolbackup.js**:工具级备份(`tools/<id>/` 代码+数据全包 → `data/backups/tools-<ts>.zip`);勾选单/多工具恢复;目标已存在自动备份为 `<id>.pre-restore-*`;重扫自动重启
- **API**:`POST/GET /api/tools/backup`(备份/列表)、`POST /api/tools/backup/restore`(恢复)、`GET /api/tools/backup/download`(下载 zip)
- **前端**:顶栏「备份」按钮 + 弹窗(立即备份/备份列表含工具勾选/恢复所选/下载);api.js 封装 `apiToolBackup`
- **文档**:docs/使用指南.md 新增「七·五 备份/恢复工具」章节
- 测试:tests/zip.test.mjs(4)+tests/toolbackup.test.mjs(5),全量 29 用例通过
- 端到端验证:备份 1MB→删除→恢复→工具重新运行+账号数据完整

## v0.9.0 (2026-08-04) · 安全边界 + 结构重构

- **目录环境变量化**:`TOOLS_DIR`/`DATA_DIR` 覆盖默认目录(部署时显式写死扫描范围),compose 三件套同步更新
- **修改密码接口**:`POST /api/admin/pass/change`(旧密码校验),前端顶栏新增「密码」入口,解决"设过一次就锁死"
- **docs/security.md**:信任模型、扫描范围锁定、root 取舍、目录自动创建、未来隔离方向
- **路由表重构**:`server.mjs` if/else 链 → `{ p/prefix/re, m, handler }` 注册表 + `matchRoute()`,行为完全一致
- **前端模块化拆分**:`index.html` 内联 JS → `public/js/{api,ui,app}.js` 三文件(零依赖保持),新增 `/js/` 静态路由(防路径穿越)
- 行为兼容:未设 env 时目录回退 `<root>/tools`、`<root>/data`(与历史一致)

## v0.8.2 (2026-08-04) · 架构文档 + 加固

- **docs/ARCHITECTURE.md**:基于当前实现的架构文档(主逻辑四条链路 + 支线辅助面 + 模块职责表 + 数据流 + API + 开发指南)
- **README 重构**:更新到 v0.8 现状,文档索引补全(ARCHITECTURE/deploy-nas/sdk/template/PLAN-V2)
- 加固:`manager.start()` cmd 防御(坏工具不中断 startAll)+ spawn 异常捕获
- 加固:日志句柄释放(`detachLog`,删除工具时回收文件流与内存缓冲)

## v0.8.1 (2026-08-04) · 遗留修复(WebSocket/测试/CI)

- **WebSocket 反代**:`proxyUpgrade()` 支持 /tool/<id>/ 升级双向转发(工具可实时推送)
- **单元测试**:tests/ 四组(node:test 零依赖)20 用例,`npm test` 运行
- **CI lint**:push 自动语法检查(后端全模块 + 前端内联 JS)
- MIME 扩展(图片/字体/文档/wasm 等 20+ 类型)
- Git 导入传 exists 回调(防覆盖已托管工具)

## v0.8.0 (2026-08-04) · 二轮审核安全修复

- **前端 XSS 修复**:工具名/描述/图标/分组全量转义;delTool 改 data 属性事件委托
- **zip 炸弹防护**:解压后校验体积增量(>500MB 中止)
- browser daemon:连接重置清 sessions、/cmd 请求体上限 1MB

## v0.7.0 (2026-08-04) · V2 内核重构(M0-M5 完成)

### 架构
- **三层结构**:`lib/core/`(内核 12 模块) + `lib/capabilities/`(能力层) + `server.mjs`(入口薄层)
- **声明式接入**:manifest.json(V1 tool.json 自动映射),runtime/capabilities/entry 声明
- **能力懒加载**:idle→starting→running→回收 状态机,600s 空闲回收

### 能力模块
- **browser**:浏览器桥平台化(CDP 代理,dev 真实 Edge / headless Chromium 双后端)
- **storage**:数据目录(CAP_STORAGE_DIR)+ 平台级 WebDAV 备份/恢复

### 功能
- Git 仓库导入工具(浅克隆+自动识别 manifest)
- manifest 在线校验 API
- 门户 UI v2:能力徽标 / 详情弹层(日志/重启) / 能力筛选 Tab / 能力健康指示器
- 模板项目 templates/tool-template + 工具 SDK lib/sdk.js

### 重构清理
- 解分层倒置(webdav 提升到内核层)、server.mjs 瘦身、能力名单单一来源、死代码清理

## v0.6.1 (2026-08-04) · 集成 wb-credits v1.3.3

- 镜像构建时 clone 的 wb-credits 升级到 **v1.3.3**(确认弹窗修复/WebDAV 下载恢复/自动刷新免闪屏/计算收敛到后端)
- 上传 zip 后自动 `scanTools + restart` 生效(v0.6.0 已含)

## v0.6.0 (2026-08-03) · UI 重构(App Store 风格)

### 界面重构
- **全新首页**:大图标卡片网格(App Store 风格),深色主题
- **顶栏置顶**:Logo + 统计 + 刷新/添加入口,滚动不消失
- **分类标签**:顶部横向滑动标签按分组筛选,工具多时自动生成
- **手机适配**:小屏固定 3 列大卡片,描述自动隐藏,触控友好
- 卡片悬停高亮,异常工具红框标识,删除按钮悬停浮现

### 功能增强
- **zip 上传跨平台解压**:Windows 用 PowerShell Expand-Archive,Linux 用 unzip(Docker 预装)
- 上传 path 支持目录写法(`tools/<id>/` 自动拼接文件名)
- 删除 zip 失败不再阻塞响应(只读卷 zip 残留无害)
- 首次设置管理员密码(单输入框,至少 4 位)

### 修复
- 分类名含特殊字符导致 onclick 失效(改用 dataset)
- multipart 上传到目录路径时 EISDIR 报错

## v0.5.0 (2026-08-03) · 上传增强 + CI 构建

### 新增
- **通用文件上传** `POST /api/files`:支持 multipart 和 JSON 两种模式,路径限定在 tools/data 目录
- **zip 自动解压**:上传 .zip 包自动 `unzip` 到目标目录后删除压缩包
- **GitHub Actions CI**:推 main 自动构建 Docker 镜像推送到 `ghcr.io/simiely/tools-center`
- Docker 镜像预装 `unzip` + 预置 `wb-credits` 积分工具(构建时 clone)

### 变更
- `docker-compose.yml` 指向 ghcr.io 远程镜像(不再依赖本地 build)
- 文档:README 补 Docker 拉取说明,使用指南补 `/api/files` 接口 + zip 上传说明

## v0.4.7 (2026-08-03) · 子路径 301 规范化
## v0.4.7 (2026-08-03) · /tool/<id> 无尾斜杠 301 规范化

**修复:从首页卡片打开工具(无尾斜杠)后 JS/资源 404、按钮失效。**

### 变更
- `server.mjs`:`/tool/<id>`(恰好一段、无尾斜杠)→ **301 重定向**到 `/tool/<id>/`(link 型同样适用)
- 首页卡片点击直接打开带尾斜杠的 `/tool/<id>/`(双保险)
- 原因:无尾斜杠时页面内相对路径 `./app.js` 解析到 `/tool/app.js`(404);带斜杠才解析到 `/tool/<id>/app.js`
- 验证:无斜杠 301 ✓ / 带斜杠 200 ✓ / 子路径不受影响 ✓ / 无头浏览器从无斜杠进入 JS 完整渲染(hero/卡片/按钮)✓

## v0.4.6 (2026-08-03) · 反代自动注入 __BASE__(子路径挂载修复)

**解决:带页面的工具挂载到 /tool/<id>/ 后 JS/API 全 404(按钮无效)。**

### 变更
- `lib/proxy.js`:app 型工具 **HTML 响应自动注入** `<script>window.__BASE__="/tool/<id>"></script>`(仅 text/html,重算 content-length,去 content-encoding;API/非 HTML 不受影响)
- 工具页面 JS 用 `__BASE__ + "/api/.."` 访问自己的接口 → 子路径下一切正常
- 使用指南新增「子路径挂载约定」:资源用相对路径、API 用 `__BASE__` 前缀(附错误/正确对照表)

### 验证
- 积分仪表盘挂载:`/tool/wb-credits-tool/` 注入成功;无头浏览器实测 hero 28623、6 卡片、刷新按钮就绪、无报错;8080 独立运行不受影响

## v0.4.5 (2026-08-03) · 放目录即出工具 + 规范文档

**接入方式收敛为两条:放目录(核心)/ 网页在线添加。确定不做 handler 型(零端口挂载)。**

### 变更
- `GET /api/tools` 改为**访问即自动重扫 `tools/` 目录 + 增量同步**:放好目录+`tool.json` 后刷新页面,新工具自动出现并启动;删目录刷新即消失(复用 manager.sync 增量逻辑,幂等安全)
- 清理 registry.js 中 handler 型半成品(validate/scanTools/createTool 恢复纯 app/link 双类型),保持代码干净
- 首页 meta 提示"把工具目录放进 tools/ 后点刷新即自动发现"
- **docs/使用指南.md 重写为规范版**:目录结构规范(核心)、tool.json 字段速查与校验规则、**API 参考完整清单**、放目录/网页两种接入、更新/删除、NAS 部署、FAQ

### 验证
- 放目录 → 刷新 → 自动发现 + `running + health ok`;反代通;删目录(平台 API)→ 自动消失 + 子进程停止 + 端口释放

## v0.4.4 (2026-08-03) · 整目录上传

**多文件/子目录的工具(如积分仪表盘的 lib/)也能网页一键接入。**

### 新增
- 「📂 选择文件夹」按钮(`webkitdirectory`):整目录上传,**保留子目录结构**(如 `lib/accounts.js`)
- 后端 upload 支持子路径:自动建目录 + 路径安全校验(规范化后必须仍在工具目录内,防逃逸)

### 验证(通过)
- 上传 `lib/accounts.js` → 子目录自动创建 ✓;`../escape.mjs` 被拒 ✓

## v0.4.3 (2026-08-03) · 创建时直接传文件

**添加工具一步到位:填名称 → 选代码文件 → 保存,创建与上传合并。**

### 变更
- 「＋ 添加工具」弹窗 app 型内新增「📁 选择文件」(可多选),保存时**创建 + 上传 + 启动**一气呵成
- 卡片 ⬆ 上传按钮保留(后续补传文件用)

### 验证(端到端通过)
- 创建(极简)→ 上传 `server.mjs` → 重启 → 反代验证上传代码生效 → 删除;全程 API 串行,与前端弹窗逻辑一致

## v0.4.2 (2026-08-03) · 网页上传代码

**"填名字 → 上传自己的代码"完整闭环,全程网页操作,不碰服务器文件系统。**

### 新增
- 卡片 **⬆ 上传** 按钮:选择本地代码文件(多选)→ `POST /api/tools/<id>/upload` 写入工具目录 → 自动重启生效
- 后端上传接口:`{name, content}` JSON 写入 `tools/<id>/`;**路径逃逸防护**(`../`、`/` 均拒绝)

### 验证(通过)
- 极简创建 → 上传 `main.mjs` → 目录落盘 → 重启生效;`../../evil.mjs` 被拒 ✓

## v0.4.1 (2026-08-03) · 添加工具极简化

**添加工具从"填 10 个字段"降到"填 1 个名称",全自动。**

### 新增
- **极简创建**:网页「＋ 添加工具」只填名称即可保存——后端自动生成 id、自动分配空闲端口、**自动生成可运行示例代码**(`server.mjs`)、自动写 `tool.json`、立即启动
- 弹窗重构:必填仅"名称"(link 型加地址);id/描述/分组/图标/命令/端口/健康检查全部收进**「▸ 高级设置」折叠**
- 后端 `createTool` 增强:app 型未指定端口→自动分配;目录为空且未给 cmd→生成示例并默认 `["node","server.mjs",<port>]`

### 验证(通过)
- 只填 `{name}` 创建 app → id/端口 8100/示例 server.mjs/cmd 全自动 → running → 反代可访问
- 只填 `{name,url}` 创建 link → 自动 id ✓;删除测试工具正常

## v0.4.0 (2026-08-03) · 自助接入 + Docker 化

**程序完整化:用户可以自己在线添加/删除工具,并可容器化部署。**

### 新增
- **工具管理 API**:`POST /api/tools`(在线创建,校验+建目录+写 tool.json+启用)、`DELETE /api/tools/<id>`(停进程+删目录)
- **首页在线添加**:「＋ 添加工具」弹窗表单(app/link 切换、字段、实时 tool.json 预览、保存即启用);卡片 🗑 删除按钮(confirm)
- **Docker 化**:`Dockerfile`(node:22-slim,USER node)、`docker-compose.yml`(8080、tools/data 挂载卷、TZ)、`.dockerignore`
- **接入指南** [`docs/使用指南.md`](docs/使用指南.md):app/link 两种接入、在线添加/手动文件、字段速查、NAS 部署、常见问题

### 修复
- **进程状态与配置解耦**:manager 运行时状态改存内部 `run` Map,不再写 `ToolSpec`(`scanTools` 重建 spec 不再丢状态——此前出现"进程在跑但状态显示 stopped")
- **删除运行中工具 EBUSY**:Windows 下子进程占用目录导致 rmdir 失败 → DELETE 先 `manager.stop` 再删
- `manager.stop` 导出缺失

### 验证(全通过)
- 在线创建 app/link → 首页出现 → 放代码 → restart → running+ok → 删除成功
- 重复创建/非法 id 正确报错;创建删除后其他工具状态稳定(running 不丢)
- wb-credits 全程 running + health ok;反代正常

## v0.3.0 (2026-08-03) · M2 接入积分仪表盘

**第一个真实工具接入,平台跑通完整闭环。**

### 新增
- `tools/wb-credits/`:接入 `workbuddy-credits-tool`(积分仪表盘),`tool.json` 声明为 `app` 型(端口 8123,健康检查 `/api/status`)
- 账号池/历史/缓存数据随副本带入(6 个账号,工具中心内即可刷新/看明细/看趋势)

### 变更
- 移除 M1 测试工具 `fake-tool`(为真实工具让出 8123 端口);保留 `link-demo` 作为 link 型示例

### 验证(M2 验收通过)
- 首页出现"积分仪表盘"卡片(监控分组)✓
- `/tool/wb-credits` 反代正常:页面渲染 ✓、`/api/status` ✓、`/api/all` 返回 **6 账号真实数据** ✓
- 工具日志被工具中心聚合(启动日志可见)✓
- edge-daemon(添加账号辅助)初期手动启,M5 计划 `sidecars` 纳入托管

## v0.2.0 (2026-08-03) · M1 平台骨架

**工具中心可运行:扫描注册表 → 托管子进程 → 统一入口。**

### 新增
- `lib/` 五模块:
  - `config.js`:常量集中(端口/端口段/超时/退避/日志保留)
  - `registry.js`:扫描 `tools/*/tool.json` → 注册表;校验 id/type/url/cmd/port、端口段、**端口冲突检测**
  - `manager.js`:进程托管(app 型)——spawn、崩溃**指数退避自动拉起**(1s→30s,连败 5 次停)、优雅停止(SIGTERM→5s→SIGKILL)、健康检查轮询
  - `proxy.js`:零依赖反向代理(`/tool/<id>/*`,流式透传,60s 超时);link 型 **302 跳转**
  - `logger.js`:子进程 stdout/stderr → 文件(按天滚动,保留 7 天)+ 内存 200 行
- `server.mjs` 入口:路由分发(首页 / `/tool/*` / `/api/tools` / `/api/reload` / `/api/logs` / restart)
- `public/index.html` 首页:分组卡片网格、状态点(健康/异常)、托管/链接标记、30s 轮询
- `package.json`(ESM 零依赖)+ 测试夹具 `test/fixtures/`(fake-tool / link-demo)

### 修复
- 子进程 `cmd[0]==="node"` 时用中心自身的 `process.execPath`(避免依赖 PATH 导致 ENOENT 反复重启)

### 验证(M1 验收全通过)
- 注册表:app/link 双类型、端口冲突标记无效工具 ✓
- 托管:fake-tool `running + health ok` ✓;**杀掉进程 2.5s 内自动拉回** ✓
- 反代 `/tool/fake-tool/*` ✓;link 302 ✓;404 ✓;日志聚合 ✓;首页渲染 ✓

## v0.1.0 (2026-08-03) · 规划阶段

**首版,建立项目基础。**

### 新增
- 仓库初始化:`Simiely/tools-center`(public)
- 单项目规范文档 4 件套:README / AGENTS / DEVELOPMENT / CHANGELOG + `rules/`
- `DESIGN.md`:完整架构设计
  - 模块化 `lib/` 五模块(registry / manager / proxy / logger / config)
  - `tool.json` 声明规范(`type: app | link`)
  - Docker 化方案(Dockerfile + compose + 群晖部署要点)
  - 安全考虑(内网 + 可选 token + Tailscale)
- `PLAN.md`:完整路线图
  - 里程碑 M0~M5(M0 已完成,其余待开发)
  - 首批工具矩阵(积分仪表盘 / 微信读书服务化 / link 导航)
  - 任务分解、风险、验收标准
- `.gitignore`:排除 `data/`、工具凭证、日志

### 调研结论(支撑规划)
- 微信读书官方 Agent 网关可用(`POST i.weread.qq.com/api/agent/gateway` + `Bearer wrk-xxx`)→ 扩展可服务化且零依赖
- 群晖 Container Manager 部署要点:PUID/PGID、TZ、数据卷惯例、restart 策略

### 规划
- **M1 平台骨架**(下一里程碑):lib 五模块 + 首页 + tool.json 扫描(含 link 型)
- M2 接入积分仪表盘 → M3 微信读书服务化 → M4 NAS 部署上线 → M5 增强
