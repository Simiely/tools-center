# Tools Center 部署指南

本指南覆盖家庭内网场景下的常见部署方式。平台本体是 Rust 单体二进制（无 Node 运行时依赖），可选 Docker / 直接运行 / NAS 套件三种方式。

## 0. 通用前提

- **Python 3**（运行 `runtime:python` 的 app 工具与看板 preflight；Docker 镜像已内置 `python3` / `PyYAML`）
- **平台端口**：2626（容器外/宿主访问端口）
- **工具端口段**：8100-8199（应用工具监听，由平台反代）
- **能力端口段**：8200-8299（能力模块内部端口，勿占用）
- **磁盘**：建议挂载 `tools/` `data/` 到独立目录（持久化 + 备份 + 跨升级保留）

## 1. Docker Compose（推荐：群晖/iStoreOS/OpenWrt/Windows）

**两种方式**：
- **方式 A · 本地构建（推荐，不依赖 GitHub 镜像）**：用仓库代码 `docker compose -f docker-compose.local.yml up -d --build` 一条命令完成构建+启动
- **方式 B · 拉取预构建镜像**：`docker compose up -d`（从 `ghcr.io/simiely/tools-center:main` 拉取，由 GitHub CI 自动构建）

> 方式 A 完全自足：本机/内网构建，不依赖外网拉镜像（构建时基础镜像 `rust:1-bookworm` / `debian:bookworm-slim` 需能访问 Docker Hub，可配镜像加速器）。本地一键脚本（Windows/NAS 通用）：
> ```bash
> bash deploy-local.sh up      # 构建并启动（http://localhost:2626）
> bash deploy-local.sh logs    # 查看日志
> bash deploy-local.sh update  # 拉代码+重建
> ```
> `deploy-local.sh` 为本地脚本（含本机路径），不在仓库内；通用方式见下方 compose 配置示例。

### 群晖 DSM（Container Manager）

1. Container Manager → 项目 → 新建
2. 路径：`/volume1/docker/tools-center`（自行创建）
3. 来源：`docker-compose.yml`（粘贴仓库内容）
4. 端口：`2626` 容器端口 `8080` 自动（平台默认）
5. 卷（路径映射到 NAS 共享）：
   - `docker/tools-center/tools` ↔ `/app/tools`
   - `docker/tools-center/data` ↔ `/app/data`
6. 环境变量：`PORT=8080`（默认即可）
7. 启动后访问：`http://<NAS-IP>:2626/`

### iStoreOS / OpenWrt（路由器）

```bash
# 路由器 SSH（确保已装 Docker）
cd /mnt/usb2/Configs/tools-center
wget https://raw.githubusercontent.com/Simiely/tools-center/main/docker-compose.yml
docker compose up -d
# 访问：http://192.168.1.1:2626
```

**关键**：iStoreOS 默认 fake-ip DNS 模式会让容器内部 `workbuddy.cn` 等外网域名解析失败（拿 198.18.x.x 假地址）。compose 已指定公共 DNS（223.5.5.5 / 119.29.29.29）绕过此问题。

### 完整 NAS 部署示例（隐私路径已用 xxx 占位）

> 这是个人 NAS 部署的完整 compose（字段含义见行内注释）。**替换 `xxx` 为你的实际路径/端口**后保存为 `docker-compose.yml` 使用。

```yaml
services:
  web:
    # 预先构建并推送到镜像仓库的镜像（push main 自动构建，见 .github/workflows/docker-build.yml）。
    # 标签固定为 :main（随 main 分支更新）。
    image: ghcr.io/simiely/tools-center:main
    container_name: tools-center
    # Dockerfile 默认用非 root 用户 node，但挂载卷权限在 host mount 下可能报权限问题。
    # 家庭内网部署用 root 运行最简单可靠。
    user: root
    ports:
      # 主程序端口：http://<NAS-IP>:xxx（自定义，默认 2626）
      - "xxx:8080"
      # 如需直连工具端口段（如 wb-credits 8123），取消注释：
      # - "8123:8123"
    environment:
      # 主程序端口（容器内 8080，镜像默认值，无需改）
      - PORT=8080
      # 管理员密码：首次访问网页时设置（存储为 sha256，不落明文）。
      # 不设环境变量也行——首次打开页面会弹窗引导设置。
      # - ADMIN_PASSWORD=${ADMIN_PASSWORD:-}
    # 关键：绕过路由器上的 Clash fake-ip DNS（198.18.x.x 假地址）。
    # 若 iStoreOS/OpenWrt 开了 fake-ip 模式，容器默认 DNS 会拿到假 IP，
    # 容器直连假 IP 必然超时（workbuddy 查询 8s 超时即此因）。
    dns:
      - 223.5.5.5
      - 119.29.29.29
    volumes:
      # 工具目录：挂载后可手动新增工具（tools/<id>/ + manifest.json/tool.json），
      # 也可用网页「+ 添加」在线创建。xxx = NAS 上的实际路径，如 /mnt/usb2/Configs/tools-center/tools
      - xxx:/app/tools
      # 运行时数据：管理员密码 hash、日志、备份等
      - xxx:/app/data
      # （可选）独立工具仓库直接挂载：工具代码保持独立 git 维护，平台以 app 型托管
      # xxx = 工具仓库在 NAS 上的路径，如 /mnt/usb2/Configs/workbuddy-credits-tool
      # ⚠️ 警告（v0.11.2 实测教训）：独立仓库作为嵌套挂载点挂到 /app/tools/<id>，
      #   平台无法删除挂载点目录（Docker 层锁定，EBUSY），且无 manifest 时会显示为"幽灵目录"，
      #   出现"删了又出现"的现象（需在宿主机删挂载源 + 改 compose 才能彻底清除）。
      #   更推荐的接入方式：把工具 clone 到宿主 tools 主目录下作为普通子目录
      #   （git clone ... /mnt/usb2/Configs/tools-center/tools/wb-credits），
      #   平台可正常管理（热更新、删除、备份）。
      # - xxx:/app/tools/wb-credits
    restart: unless-stopped
    # Dpanel "更新" = restart，不加 pull_policy 不拉新镜像
    pull_policy: always
    healthcheck:
      test: ["CMD", "/usr/local/bin/tools-center", "--health"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
```

> **⚠️ 提示**：旧版示例里的 `init` 服务（构建时 clone wb-credits 内置到 tools/）**已废弃**——违反"工具独立仓库、独立部署"原则。正确做法：
> 1. 在 NAS 上 `git clone https://github.com/Simiely/workbuddy-credits-tool.git <路径>/wb-credits`
> 2. 在上方 compose 的 volumes 里挂载该路径到 `/app/tools/wb-credits`
> 3. 平台自动识别其 `tool.json`/`manifest.json` 并托管运行
> 或直接用网页「Git 导入」添加，无需改 compose。

### Windows（Docker Desktop）

```powershell
cd C:\Users\260803\ToolsCenter
# 写 docker-compose.yml（仓库内复制）
docker compose up -d
# 访问：http://localhost:2626
```

## 2. 直接运行（开发 / 测试）

适合不愿用 Docker 的开发场景（Windows / Linux / macOS）。

```bash
git clone https://github.com/Simiely/tools-center.git
cd tools-center
cargo build --release --locked --bins
./target/release/tools-center 8080
# 访问：http://127.0.0.1:8080
```

需 Rust 工具链(stable)构建一次,产物为单二进制。`tools/` 与 `data/` 首次启动自动创建。

## 3. 添加/管理工具

无论哪种部署方式，添加工具的流程一致：

### A. 网页在线添加
- 首页 →「+ 添加」→ 三种模式：
  - **托管进程**（zip 上传）
  - **外部跳转**（纯链接）
  - **Git 导入**（自动识别 manifest.json）

### B. Git 导入（推荐）
- 适合已有独立仓库的工具（积分仪表盘等）
- 工作台 API：`POST /api/tools/import {url, id?, branch?}`

### C. 直接放目录
```bash
# 在宿主挂载目录里：
git clone https://github.com/Simiely/workbuddy-credits-tool.git tools/wb-credits
# 平台自动识别 manifest.json 并托管运行
```

## 4. 持久化与备份

平台内置备份/恢复（无需第三方工具）：

```bash
# 本地备份（默认 data/backups/<ts>/）
curl -X POST http://localhost:2626/api/backup

# WebDAV 远程备份（先在网页配置 WebDAV）
curl -X POST http://localhost:2626/api/webdav/upload

# 查看备份列表
curl http://localhost:2626/api/backup
```

外网备份推荐 WebDAV（坚果云 / 阿里云盘 / 自建 Nextcloud 等）。

## 5. 受控浏览器能力（v0.19.0，独立 sidecar）

浏览器能力改为「平台 broker + 独立 headless worker 容器 + 按工具 revision 授权」，不再连接真实 Edge 或直连 CDP：

- 工具在 `manifest.json` / `deploy_tool` 声明 `capabilities: ["browser:read"]` 或 `["browser:interact"]`（仅 app 型）。
- 管理员通过 `/api/admin/capability-grants`（管理员密码）按 `toolId + revision` 授权；工具代码更新后旧授权自动失效。
- 工具只能打开 `BROWSER_ALLOWED_ORIGINS` 白名单内的 http/https origin；平台内置截图 `capture_platform_page` 只允许平台自身 origin。
- worker 只暴露在 compose 内部网络，不映射宿主端口；未启用时平台与其他工具完全不受影响。

在 `.env` 或 compose 环境里启用（NAS 部署建议）：

```yaml
# .env（权限 600，不要提交到仓库）
BROWSER_ENABLED=true
BROWSER_WORKER_TOKEN=至少32位随机串（如 openssl rand -hex 24）
BROWSER_ALLOWED_ORIGINS=http://192.168.2.1:2626
```

```bash
docker compose --profile browser up -d   # 启动 web + browser-worker
```

`BROWSER_WORKER_TOKEN` 同时注入 web 与 browser-worker，但不会下发给 app 工具进程。`docker-compose.yml` 与 `docker-compose.nas.example.yml` 已包含 `browser-worker` 服务（`profiles: ["browser"]`，默认不启动）。未启用时 `get_capability_catalog` 返回 `browser: disabled/unavailable`。

## 6. 升级

### 平台自身升级（必须拉镜像 + 重启容器）

```bash
cd /path/to/tools-center  # 或 NAS 共享目录
docker compose pull && docker compose up -d --force-recreate   # 一条连着执行:拉镜像 + 重建容器
```

> ⚠️ **⚠️ 常见坑（反复出现，务必注意）：`docker compose pull` 之后忘了 `up -d`** ——
> 镜像虽然拉下来了，但**容器还在跑旧版本**，前端/后端全是旧代码，新功能"像没更新一样"（升级后页面底部版本号不变、新按钮/新逻辑不出现）。
> **`pull` 和 `up -d` 必须连着执行**；用 `--force-recreate` 强制重建容器（防止 compose 误判"配置没变"而跳过重建）。
> **确认生效**：页面底部显示 `Tools Center vX.Y.Z`（v0.11.1+），升级后版本号变化即确认生效。

> **为什么不能"热更新"？** Docker 镜像层不可变，平台代码（`/app/lib`、`/app/public`）在构建时焊死，更新平台必须重拉镜像 + 重建容器（中断约 10-30 秒）。这是所有容器化应用的通用机制。
> **升级确认**：页面底部显示版本号（`Tools Center vX.Y.Z`，v0.11.1+），升级后版本号变化即确认生效。

### 工具升级（热更新，无需动容器）

工具代码在**挂载卷**（不在镜像内），改文件即生效：
- 网页「+ 添加」/ Git 导入 / 上传 zip → 平台自动重扫 + 重启工具进程
- 手动 `git pull` 到宿主 `tools/<id>/` 目录 → 刷新页面自动生效
- **工具代码独立维护的不受影响**

## 7. 故障排查

| 症状 | 检查 |
|---|---|
| 启动后无工具 | `ls tools/` 是否挂载成功；权限是否正确（容器默认 root） |
| 健康检查失败 | `curl http://localhost:2626/api/tools` 看响应 |
| 添加 Git 工具失败 | 看 `/tmp/tc.log` 错误；本地路径用 `C:/...` 而非 `/c/...` |
| 浏览器能力不可用 | 是否设置 `BROWSER_ENABLED=true`、`BROWSER_WORKER_TOKEN` 与 `BROWSER_WORKER_URL`；是否用 `--profile browser` 启动 worker；`get_capability_catalog` 查看 browser 状态与原因；`docker logs tools-center-browser-worker` |
| 外网超时 | DNS 配置（compose 已加公共 DNS）；路由器 fake-ip 是否干扰 |

## 8. 安全建议

- **必设管理员密码**：首次打开页面会弹窗引导，否则删除工具等敏感操作不受密码保护
- **不暴露公网**：本平台是家庭内网工具，不要直接对外
- **数据卷备份**：WebDAV / 定期本地备份（平台自带）

---

## 附录 A：HTTP API 速查

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | /api/tools | 工具列表（含状态、能力） |
| POST | /api/tools | 创建工具（app/link/V2 manifest） |
| POST | /api/tools/validate | 在线校验 manifest |
| POST | /api/tools/import | Git 导入 |
| DELETE | /api/tools | 删除工具（需 admin 密码） |
| POST | /api/tools/<id>/restart | 重启工具 |
| GET | /api/capabilities | 能力状态列表 |
| POST | /api/capabilities/<name>/ensure | 仅管理员：能力 ensure（storage 等） |
| GET | /api/capabilities/runtime/catalog | 工具运行时能力目录（Bearer `CAP_TOKEN`） |
| POST | /api/capabilities/runtime/data/read | 工具运行时只读数据桥（Bearer `CAP_TOKEN`） |
| POST | /api/capabilities/runtime/browser/action | 工具运行时受控浏览器动作（Bearer `CAP_TOKEN` + scope） |
| GET | /api/captures/<subject>/<file>.png | 受控浏览器截图读取 |
| GET/POST | /api/admin/capability-grants | 管理员：查看/授予浏览器能力（按 toolId + revision） |
| POST | /api/admin/capability-grants/revoke | 管理员：撤销授权 |
| GET | /api/logs/<id> | 工具日志（最近 200 行） |
| POST | /api/backup | 立即本地备份 |
| POST | /api/webdav/upload | WebDAV 远程备份 |
| GET | /tool/<id>/... | 工具反代入口 |

## 附录 B：环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8080 | 主程序端口 |
| `BROWSER_ENABLED` | false | 受控浏览器总开关 |
| `BROWSER_WORKER_URL` | 空 | worker 内网地址（如 `http://browser-worker:8201`） |
| `BROWSER_WORKER_TOKEN` | 空 | 平台 ↔ worker 共享令牌（不要下发给工具） |
| `BROWSER_ALLOWED_ORIGINS` | 空 | 工具可访问的 origin 白名单（逗号分隔） |
| `BROWSER_MAX_CONTEXTS_PER_TOOL` | 2 | 单工具同时打开页面上限 |
| `BROWSER_MAX_SCREENSHOT_BYTES` | 5242880 | 单张截图大小上限 |
| `BROWSER_MAX_PAGE_TEXT_BYTES` | 262144 | 页面文本读取上限 |
| `CHROME_PATH`（worker 容器） | `/usr/bin/chromium` | worker 内 Chromium 路径 |

---

## 附录 C：v0.18.0 安全冗余相关环境变量与镜像固定建议

- `BACKUP_MIRROR_DIR`（可选）：离卷备份镜像目录（如 `/mnt/usb3/tools-center-backup`）；设置后备份 zip 与覆盖前快照会镜像到其下 `tool-backups/`、`pre-overwrite/`，离卷失败只返回 warning 不阻塞本地备份。
- `AI_WRITE_RATE_LIMIT`（可选，默认 `120`）：每个 AI 令牌每分钟允许的写工具调用次数，超出返回 `429 rate_limited`。
- **NAS 升级安全**：
  1. 生产 compose 不建议长期使用漂移的 `:main`，可固定到发布 tag（工作流在推送 `v*` tag 时产出 semver 标签）或镜像 digest（`ghcr.io/simiely/tools-center@sha256:<digest>`）。
  2. 升级前保留当前已知可用镜像 tag/digest，并确认 `tools`、`data` 两个卷已挂载且 `BACKUP_MIRROR_DIR`（若配置）位于不同物理卷。
  3. 升级后先验证 `GET /api/version`、网页正常、已有工具健康；如异常可用旧 tag/digest 回滚镜像，`data/` 中的 `tool-meta.json`、`audit/`、`backups/` 为向后兼容新增文件。
  4. 恢复演练：在非高峰时段对单个测试工具执行「删除（自动备份 + sha256/离卷镜像）→ 从备份恢复 → 校验健康」，确认 `rollbackHealthy`/恢复结果真实后再用于生产。


---

## 附录 D：v0.19.0 统一能力运行时与浏览器 sidecar

- `BROWSER_ENABLED` / `BROWSER_WORKER_URL` / `BROWSER_WORKER_TOKEN` / `BROWSER_ALLOWED_ORIGINS`：控制受控浏览器 sidecar；默认关闭。
- 启动：`docker compose --profile browser up -d`；升级 worker 单独拉 `ghcr.io/simiely/tools-center-browser-worker:main`。
- 管理授权：`curl -s -X POST http://NAS:2626/api/admin/capability-grants -H "X-Admin-Pass: 管理员密码" -H "Content-Type: application/json" -d '{"toolId":"my-app","scope":"browser:read"}'`；工具代码更新后需重新授权。
- AI 只读令牌可用 `get_capability_catalog`（或 MCP `tc://capabilities`）查看能力状态；`capture_platform_page` 只能截平台自身页面。
- 能力审计位于 `data/audit/capabilities.jsonl`，截图位于 `data/captures/`（均在挂载的 `data/` 卷中）。
