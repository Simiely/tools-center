# Tools Center · 轻量工具统一宿主

把你写的各种轻量小工具(积分仪表盘、购书工作台、脚本服务…)以 **"放目录 + 写 `manifest.json`"** 的方式统一挂载到一个入口,统一托管进程,常驻在你的 NAS 上。

> **当前状态:v0.20.3**——在 v0.20.2 基础上补充基础镜像依赖（Python3 / PyYAML / OpenSSH 客户端），并记录 NAS 上线验证与 `lattice-board` / `repo-gateway` 端口登记（8102 / 8103）。v0.20.2 在统一能力运行时与受控浏览器之上，新增可选 `allowPublicInternet` 公网直访策略（1 层 IP 筛选：公网 http/https 免白名单直访，内网/本机/保留地址拒绝），由 browser-worker 内嵌本地出站代理做全量 DNS 校验与固定 IP 建连（防 DNS 重绑定与子资源内网探测），平台内置截图仍严格限制在平台自身 origin；附官方链接深读模板 `templates/link-reader/`（只读 `browser:read`，供 DSH/`service-hub` 通用深读公网链接）。原有 `storage` 启动前目录保证、`browser:read`/`browser:interact` 按 `toolId + revision` 授权、`CAP_TOKEN` 动态签发与 origin 白名单（`allowPublicInternet=false` 默认）保持不变。详见 [`CHANGELOG.md`](CHANGELOG.md)、[`docs/AI接口.md`](docs/AI接口.md)、[`docs/capabilities/browser.md`](docs/capabilities/browser.md)、[`docs/security.md`](docs/security.md) 与 [`docs/架构梳理.md`](docs/架构梳理.md)。

## 核心特性

- **统一入口**:一个地址进首页,`/tool/<id>` 直达各工具(HTTP 反代 + WebSocket 升级)
- **声明式接入**:工具只写 `manifest.json` 声明需求(运行时/能力/入口),平台负责装配环境
- **三种工具类型**:`app`(托管进程)/ `link`(跳转)/ **`static`**(静态站点,零进程零端口,SPA 回退/ETag/Range/防路径穿越)
- **AI 接口(MCP + REST)**:`POST /mcp`(Streamable HTTP,DeepSeek Harness 等远程 MCP 客户端可直连)+ `/api/ai/*`;内置生成 256 位长密令(`tc_ai_…`,只显示一次,SHA-256 存哈希,可多把轮换/吊销,scope=author/read/write,默认 author),外部 AI 可自建/更新自己的工具、查日志；删除与人工工具管理需 write 管理员令牌;网页「功能 → AI 接口」管理令牌与 `PUBLIC_BASE_URL`
- **统一能力运行时(v0.20.2)**:app 工具默认只读 `catalog:read`/`tool-data:read`（统一能力目录 + 其他工具 `ai.read` 数据桥）；`storage` 声明即注入专属目录并在启动前由平台创建校验（`0700`）；受控浏览器分 `browser:read`/`browser:interact` 两档，管理员按 `toolId + revision` 授权，独立 headless Chromium sidecar + 默认 origin 白名单（可选 `allowPublicInternet` 公网直访 + 本地出站代理防 SSRF）+ 截图/审计，旧 CDP 链路不暴露给工具
- **进程托管**:崩溃自动拉起(退避 1s→30s)/ 健康检查 / 日志聚合(滚动+内存缓冲)
- **生命周期控制**:卡片上一键 ⏸ 暂停(不再自动拉起)/ ▶ 恢复 / ↻ 重启;点击卡片直接打开工具
- **内置存储管理**:顶栏「存储」— 磁盘残留(幽灵目录/无效配置/解除托管)分类可视,勾选批量清理,一键恢复托管
- **三种添加方式**:网页表单 / zip 上传(自动解压+炸弹防护) / Git 仓库导入;添加防重复提交
- **数据安全**:内置本地备份 + WebDAV 云同步;管理员密码可选(空 = 无密码;**设置后所有管理/备份/日志/控制接口统一校验**,前端密码仅内存缓存不落盘)
- **首页拖拽排序**:分组/卡片随意拖(组间排序、组内排序、跨组拖=改分组),FLIP 平滑动画 + 卡片跟手,顺序自动保存到 `data/ui-order.json`,刷新保持
- **轻量到底**:全 Rust 内核（主服务 + `tc-browser-worker` 均为 Rust 二进制，无平台侧 Node 运行时）、核心单容器（可选 `browser-worker` 受控浏览器 sidecar）、低资源占用;本机/Docker/NAS 三模式

## 快速开始

```bash
# 开发环境
cargo run --bin tools-center  # http://127.0.0.1:8080

# Docker
docker compose up -d           # http://localhost:2626
```

**添加工具**(3 种方式):
- 网页:首页「+ 添加」→ 三种模式(托管进程 + zip / 外部跳转 / Git 导入)
- 手动:`tools/<id>/` 放目录 + 写 `manifest.json`(或 V1 `tool.json`) → 刷新
- Git:粘贴仓库地址,自动识别 manifest 并托管

## 文档索引

| 文档 | 给谁看 | 内容 |
|---|---|---|
| [`docs/接入使用说明.md`](docs/接入使用说明.md) | 以后接入的 AI / Agent / 开发者 | **先看这份**：MCP / REST 快速接入、令牌权限、11 个工具、部署与写安全、NAS 升级回滚 |
| [`docs/验收流程.md`](docs/验收流程.md) | 开发者 / 部署者 | **发布与线上验收清单**：本地检查、推送与镜像构建、NAS 部署、线上冒烟、变更行为测试、回滚与收尾 |
| [`docs/AI接口.md`](docs/AI接口.md) | 外部 AI / 部署者 | **AI 接口规范**:MCP/REST 端点、令牌、网络拓扑、static/app 约定与示例 |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 开发者 | **当前架构主线**:主逻辑四条链路 + 支线辅助面 + 模块职责表 + 数据流 + API |
| [`docs/架构梳理.md`](docs/架构梳理.md) | 开发者 | **主干框架 vs 附加模块**:简单清晰的模块划分、生命周期数据流、已识别简化点 |
| [`docs/security.md`](docs/security.md) | 部署者/开发者 | **安全边界**:信任模型、扫描范围、root 取舍、隔离方向 |
| [`docs/使用指南.md`](docs/使用指南.md) | 用户 | **接入你的小工具**(app/static/link、在线添加、字段速查) |
| [`docs/deploy-nas.md`](docs/deploy-nas.md) | 部署者 | **部署指南**(群晖/iStoreOS/Windows/Docker) + 故障排查 |
| [`docker-compose.nas.example.yml`](docker-compose.nas.example.yml) | 部署者 | **NAS 完整部署配置模板**(隐私路径 `/path/to/xxxx` 占位,复制替换即用) |
| [`docs/sdk.md`](docs/sdk.md) | 工具作者 | **工具 SDK**（capCatalog/capReadData/capBrowser/capStorageDir 与运行时 broker） |
| [`docs/capabilities/browser.md`](docs/capabilities/browser.md) | 工具作者/部署者 | **受控浏览器**（两档 scope、按 revision 授权、sidecar 与安全边界） |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | 所有人 | **未来规划**:工具隔离、能力强制拦截、测试补强等已确认方向 |
| [`docs/drag-drop.md`](docs/drag-drop.md) | 前端/未来的你 | **拖拽排序方案**:SortableJS 接入全记录 + 跟手调试踩坑(可复用) |
| [`templates/tool-template/`](templates/tool-template/) | 工具作者 | **最小可运行 app 模板**(manifest + server.mjs + README) |
| [`templates/static-template/`](templates/static-template/) | 工具作者 | **最小 static 站点模板**(manifest + site/index.html + README) |
| [`AGENTS.md`](AGENTS.md) | AI / 未来的你 | 技术栈、关键坑、约定、常用命令 |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | 开发者 | 项目概览、历史架构说明 |
| [`CHANGELOG.md`](CHANGELOG.md) | 所有人 | 版本变更记录 |
| [`PLAN-V2.md`](PLAN-V2.md) | 所有人 | **V2 重构规划**(已完成) |

## 接入的工具

> **独立性原则**:各工具保持独立仓库/目录、独立部署,tools-center 只做统一入口(挂载代码 / static 托管 / link 跳转)。
> **当前线上工具**（2026-12-28 通过 `GET /api/tools` 核对，共 7 个，全部 `health=ok`；机器可读清单见 [`docs/tools.registry.json`](docs/tools.registry.json)）：

| 工具 | 类型 | 说明 |
|---|---|---|
| 智能家居 | app | [ha-hub](https://github.com/Simiely/ha-hub)（私有仓库）平台托管进程（端口 8140，`capabilities: ["storage"]`）；Home Assistant 房间级面板 + Agent REST/MCP（`/mcp`），主入口 `/tool/ha-hub/` |
| 链接深读 | app | `link-reader`（平台内置模板 `templates/link-reader/` 部署，端口 8101，`capabilities: ["browser:read"]`）；只读深读公网链接渲染正文，拒绝内网与本机地址，无 `/mcp` |
| NAS 性能监控 | app | [nas-performance](https://github.com/Simiely/nas-performance) 独立仓库挂载，平台托管进程（端口 8100，Apple HIG 暗色仪表盘） |
| 积分仪表盘 | app | [trae-credits-tool](https://github.com/Simiely/MultiSwitch)（`trae-credits-tool` 子目录）平台托管进程（端口 8133，声明 `ai.read` 数据源 `summary`） |
| 任务进度看板 | app | [lattice-board](https://github.com/Simiely/lattice-board) 独立仓库（owner=ai），平台托管进程（端口 8102，`capabilities: ["storage"]`，MCP `/tool/lattice-board/mcp`） |
| 私仓仓库网关 | app | [repo-gateway](https://github.com/Simiely/repo-gateway) 独立仓库（owner=ai），平台托管进程（端口 8103，`capabilities: ["storage"]`，MCP `/tool/repo-gateway/mcp`；GitHub 私仓只读/受控提交） |
| 微光 · 每日一句 | static | `daily-spark`，平台 `static` 托管（零进程零端口；页面由 AI 接口 `deploy_tool(type=static)` 部署，无独立仓库） |

> **历史记录**（当前不在线上注册表，端口/注销信息见 [`docs/ports.md`](docs/ports.md)）：极简时钟 `minimal-clock` 当前线上无此工具（2026-12-28 核对）；家庭日历 `family-calendar` 已注销（2026-12-25）；家庭告警推送 `ntfy-admin` 已关闭（2026-12-25）；`wb-credits`、`clipboard`、`gh-release-center`、`weread-budget` 等当前线上无此工具，端口暂保留不释放。
>
> **📌 接入参考**：`workbuddy-credits-tool`（旧 `wb-credits`，端口 8123）保留了完整的工具侧接入文档：`docs/tools-center部署.md`（接入规范/目录结构/字段对照/数据目录/升级）与 `docs/发布规范.md`（发包 = 平台版 zip + exe 版），可作为历史接入示例参考；**当前线上积分仪表盘是 `trae-credits`（端口 8133）**，不是 `wb-credits`。

## 测试

```bash
cargo test --locked --all-targets   # 核心逻辑单元测试
cargo check --all-targets           # 全工程编译检查
```

## 技术栈

Rust(单 crate 双 bin:tools-center + tc-browser-worker) · 原生 HTML/CSS/JS 门户 UI · Docker Compose · GitHub Actions(自动构建+cargo test)
