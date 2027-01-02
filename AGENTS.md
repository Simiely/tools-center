# AGENTS.md · 项目规则

> 📌 **文档基线**：2026-12-28（v0.20.3）文档与线上工具清单/架构说明同步（含 v0.20.3 基础镜像 Python3/PyYAML/OpenSSH 与 NAS 上线验证；`allowPublicInternet` 公网直访、出站代理与 worker fake-IP DNS 配置）
> 给 AI 与"未来的你"看的精简规则。核心约束尽量短,细节放 `rules/` 按需 @引用。
>
> **架构定位先看**:[`docs/架构梳理.md`](docs/架构梳理.md)——主干框架(9 文件,去掉无法托管)vs 附加模块(接入/存储/备份/安全/能力)。改代码前先判断动的是主干还是附加,主干改动必须跑全量测试。

## 技术栈

- Rust(stable,edition 2021),**单一 Cargo 工程双 bin**:`tools-center`(主服务)+ `tc-browser-worker`(受控浏览器 worker);平台侧不再使用 Node 运行时
- 被托管工具运行时:Python 3（默认模板/在线示例 `templates/tool-template/server.py`，`runtime:"python"` 映射为 `python3`）、Rust 静态二进制（`runtime:"rust"`，入口即可执行文件）；运行镜像已移除 Node.js
- 前端:原生 HTML/CSS/JS,无框架;深色淡雅极简主题「雾墨」(样式在 `public/js/theme.css`:石墨青灰底 + 苔灰绿强调 `#a9c3b6`);入口 `public/index.html`,模块 `ui.js / api.js / tools.js / pages.js / app.js`;移动端底部 TabBar
- 部署:单容器(Rust 多阶段构建,运行镜像 debian:bookworm-slim,包含 Python3/PyYAML/git/openssh-client,默认用户 tcuser),工具以子进程托管在同一容器内
- 磁盘数据与接口字段保持与旧 JS 版兼容(`data/settings.json`、`data/ai-tokens.json`、`data/capability-grants.json`、备份 zip 等)

## 关键坑(摘要,详情见 @rules/常见坑.md)

1. **工具接入契约**:以声明文件 `manifest.json` 为准（兼容旧 `tool.json`）；`type: app` 托管子进程，`type: static` 直接托管 `site/`（零进程零端口，必须有 `site/index.html`），`type: link` 只做卡片跳转（302）不托管；**放目录 + 声明文件 → 刷新页面即自动发现并启动**（`GET /api/tools` 访问即重扫）
2. **端口规划**:主程序 8080，工具段 8100~8199（其中 `8190–8199` 为测试保留区，能力模块 `8200–8299`），以 `docs/ports.md` 为唯一真源；启动时校验冲突，冲突工具标记 error 跳过
3. **崩溃拉起必须退避**:指数退避 1s→30s 封顶,连续失败标记 error,防"崩溃风暴";**运行状态存 manager 内部与 spec 解耦**(重扫不丢状态)
4. **数据全在挂载卷**:`tools/`、`data/` 必须挂载,容器无状态(升级镜像不丢凭证/Key)
5. NAS 部署记得 `PUID/PGID` + `TZ=Asia/Shanghai`(否则容器 root 写卷会 EACCES 权限错)
6. **子路径挂载**:反代 HTML 自动注入 `window.__BASE__="/tool/<id>"`;`/tool/<id>` 无尾斜杠 301 到带斜杠(相对路径才正确)——改 proxy/server 时别破坏这两条
7. **删除运行中工具**:必须先 stop 子进程再删目录(Windows EBUSY);新增页面工具需遵守「子路径挂载约定」(相对路径 + `__BASE__` 前缀)
8. **拖拽排序(v0.13.1,SortableJS)**:引擎在 `public/js/vendor/sortable.min.js`(零依赖单文件,MIT,铁律唯一豁免口);改 `tools.js` 拖拽时记住——①被拖元素若有 `transition` 必须 `.s-fallback{transition:none!important}`(否则拖图慢半拍)②**不要给拖图加 scale**(与 Sortable 的 translate 定位叠加产生位移偏差)③平台概览块通过 `filter: ".platform-block"` 排除,不参与分组拖拽 ④拖后本地重渲染,不要调 `loadTools()`(防抖 POST 未发出,GET 会读到旧顺序弹回原位)。完整方案见 docs/drag-drop.md
9. **安全基线(v0.20.0)**:出站请求统一走 `src/outbound.rs`（禁止裸请求抓用户 URL；worker 出站代理复用同一 IP 校验逻辑）；`/api/files` 旧 path/JSON 直写已 410；工具进程生命周期统一走 `manager.reconcile`（可重入锁）；zip 解压前先预检，恢复保留 `.pre-restore-*` 且扫描忽略；app 工具运行时只使用动态签发的 `CAP_TOKEN`/`CAP_BROKER_URL`（不继承平台密钥），`browser:read`/`browser:interact` 经独立 `browser-worker` sidecar 与 broker，不向工具暴露任意 CDP/eval；`allowPublicInternet` 默认 false，开启时公网免白名单但走本地出站代理校验并固定 IP，平台截图（`subject=platform`）永不放宽白名单；详见 `docs/security.md` 与 `rules/常见坑.md` 12-14

## 约定

- **依赖克制**:新增 crate 必须论证必要性;业务逻辑进 `src/` 对应模块,`src/main.rs` 只做组装与启动。**唯一豁免**:`public/js/vendor/` 允许放单文件第三方库(如 sortable.min.js),必须注释来源/版本/许可证
- 注释、UI、文档全部中文;模块命名英文
- 平台与工具**解耦**:工具代码在各自仓库,部署时拷入挂载卷;平台不感知工具内部实现
- gitignore 注释必须独立成行(行尾 `#` 不生效,会把注释并入 pattern)

## 机器层（repo-kit · link-only）

- `schema/taxonomy.json` + `schema/kit.lock.json`（kit `2.9.0` / 规范 `2.1.4` / `link-only`）+ `tools/repo-kit/check_repo.py`
- 校验：`python tools/repo-kit/check_repo.py --root .`；锁哈希：`pwsh tools/update-repo-kit.ps1 -Check`
- 只查**链接与锚点**：全仓 md 豁免 frontmatter（本仓 docs 不套知识库 schema）
- `schema/kit.lock.json` **不要手改**，升级只能跑 `tools/update-repo-kit.ps1`

## 常用命令

```bash
# 启动(开发)
cargo run --bin tools-center           # http://127.0.0.1:8080

# 构建双二进制
cargo build --release --locked --bins  # target/release/tools-center + tc-browser-worker

# 测试(改动后必跑)
cargo test --locked --all-targets

# 假工具自测:复制 fixtures 到 TOOLS_DIR 后启动
#   test/fixtures/fake-tool(app)+ link-demo(link)

# API 快速验证
curl http://127.0.0.1:8080/api/tools
curl -X POST http://127.0.0.1:8080/api/reload
```

# 发版与线上验收清单(本地检查/推送构建/NAS部署/冒烟/回滚):docs/验收流程.md
## 详细规则(按需 @引用)

- @rules/技术栈.md  @rules/常见坑.md
