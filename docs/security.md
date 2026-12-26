# Tools Center 安全边界

本文档说明平台的**信任模型**与**权限边界**：平台能扫描什么、工具进程能访问什么、root 运行的取舍，以及未来的隔离方向。

---

## 1. 信任模型（最重要）

> **工具 = 你信任的代码。**

平台的设计目标是托管**你自己写的、你自己 clone 的工具**，因此信任边界建立在"工具都是自己的"之上，而**不是**强制沙箱。

- 平台**不做**文件系统沙箱（无 chroot / seccomp / cgroups）
- 工具进程是平台 spawn 的普通子进程，`cwd` 只是初始工作目录，**不是隔离边界**
- 因此：**只安装你信任的工具**。来源不明的工具不要装进平台

---

## 2. 扫描范围（已锁定）

平台的"识别/扫描"范围是**严格限定**的：

| 项目 | 现状 |
|---|---|
| 扫描目录 | 仅 `DIRS.tools`（容器内 = `/app/tools`） |
| 扫描深度 | 单层（`readdirSync` 只列一级子目录，不递归） |
| 识别条件 | 目录 + `tool.json`（manifest），其余忽略 |
| 扫描入口 | 代码里仅此一处（`lib/core/registry.js: scanTools`） |

代码**不存在**"扫描全盘"的路径——它不是"能扫全盘但克制"，而是**根本没有扫其他目录的代码**。想让它扫别处必须改代码。

### 部署时显式写死（v0.9+）

`lib/core/config.js` 支持环境变量覆盖目录：

```js
export const DIRS = {
  tools: process.env.TOOLS_DIR ? path.resolve(process.env.TOOLS_DIR) : path.join(ROOT, "tools"),
  data:  process.env.DATA_DIR  ? path.resolve(process.env.DATA_DIR)  : path.join(ROOT, "data"),
};
```

compose 里写死（**必须与 volumes 挂载目标一致**）：

```yaml
environment:
  - TOOLS_DIR=/app/tools
  - DATA_DIR=/app/data
```

效果：扫描范围在部署配置上**显式可见**，双层确认"只扫这一个目录"。

---

## 3. 工具进程的运行时权限（当前偏大，已知）

| 层面 | 隔离情况 |
|---|---|
| 识别/发现 | ✅ 限定 tools 目录 |
| 端口段 | ✅ 工具端口强制 8100-8199（registry 校验） |
| 进程工作目录 | ✅ 初始 cwd = 工具目录 |
| 文件系统 | ❌ 无沙箱；若容器 `user: root` 运行，可读容器内一切 |
| 网络 | ❌ 无限制（容器网络内全通） |

**与扫描的区别**：平台扫描是锁死的；但**工具代码**运行时的访问能力是宽松的。这是两件不同的事。

---

## 4. root 运行的取舍

镜像默认 `USER node`（UID 1000，非 root）。compose 里显式 `user: root` 是**为了挂载卷写权限**：

- Docker bind mount 的宿主目录若由引擎自动创建（`create_host_path`），属主为 **root**
- 容器内 `node` 用户（UID 1000）写不进 root 属主的挂载卷 → 保存密码/日志/工具数据都会失败
- 家庭内网部署用 `root` 运行最简单可靠

### 非 root 替代方案

```yaml
user: "1000:1000"
```

```bash
# 部署前执行一次，把挂载目录属主改为 UID 1000
chown -R 1000:1000 /mnt/usb2/Configs/tools-center /mnt/usb2/Configs/workbuddy-credits-tool
```

注意：chown 后 NAS 上其他账号直接编辑这些目录也会无权限，需自行权衡。

> 安全上：root 与否对"工具能否读容器内文件"影响不大（容器内路径非 root 也基本可读）。真正的风险点是工具代码本身，靠信任模型控制。

---

## 5. 目录自动创建行为

| 目录 | 自动创建？ | 说明 |
|---|---|---|
| `tools` / `data`（挂载卷） | ✅ Docker 自动建 | bind mount 宿主路径不存在时引擎自动创建（`create_host_path` 默认开启） |
| `data/logs` 等子目录 | ✅ 代码兜底 | `auth.js` 等用 `fs.mkdirSync(..., { recursive: true })` |
| `wb-credits`（独立仓库） | ❌ **必须手动 clone** | Docker 只会建空目录，**不会拉 git 代码**；先 `git clone` 再挂载 |

---

## 6. 未来隔离方向（未实现，仅记录）

当需要托管**来源不明或相互不信任**的工具时，按成本递增：

1. **能力强制拦截**：`capabilities`（browser/storage）目前只是声明，未做强制；可改为工具进程权限校验
2. **工具级容器隔离**：每个工具独立容器，只挂自己目录、只开自己端口，平台经网络访问——真正的沙箱
3. **只读挂载 + 独立数据卷**：工具目录只读挂载，写操作全部走平台能力层（storage）中转

当前阶段（个人工具宿主、工具都是自己的），上述项**无需实施**，保持文档记录即可。

---

## 7. 管理员密码

- 存储：`data/admin-pass.json`，scrypt + 随机盐摘要（兼容旧 sha256 并自动升级），**不落明文**；原子写、文件权限 0600
- 首次访问：不强制弹窗；未设置密码 = 无密码状态，可在顶栏「密码」设置（`POST /api/admin/pass`）
- 修改：`POST /api/admin/pass/change`（需旧密码，前端顶栏「密码」入口）
- 遗忘：无找回机制，删除 `data/admin-pass.json` 后重启容器可重新设置
- **v0.16.0 管理接口密码门**：设置密码后，以下接口必须携带 `X-Admin-Pass: <密码>` 请求头或 `body.pass`（兼容旧字段 `adminPass`），否则 `403 {ok:false,needAuth:true}`：
  - `GET /api/admin/settings`、`GET /api/admin/disk`、`GET /api/admin/ai-tokens`、`GET /api/favicon` 及对应写接口
  - 备份全家族：`/api/backup`、`/api/restore`、`/api/tools/backup`、`/api/tools/backup/restore`、`/api/tools/backup/download`
  - 应用管理：`/api/admin/disk/clean|clean-data|restore`、`/api/tools/meta`、`/api/tools/restore`、`/api/reload`
  - 运行时控制：`POST /api/tools/<id>/restart|pause|resume`、`POST /api/capabilities/<name>/ensure`
  - WebDAV：`/api/webdav` 及 `test|upload|download`
  - 其他：`GET /api/logs/<id>`、`POST /api/ui-order`、`GET /api/tools/import/status/<id>`
  - 公开保持：首页所需的 `GET /api/public-config`（仅模块开关 bool）、`GET /api/tools`、`GET /api/tools/<id>`、`GET /api/ui-order`、`GET /api/capabilities`、`GET /api/version`、`POST /api/tools/validate`、静态页与 `/tool/<id>/`
- **前端不落盘**：网页把密码仅保存在内存变量中，通过 `X-Admin-Pass` 头发送；不写 localStorage/sessionStorage/Cookie，刷新页面即失效。这样同源静态工具页无法借用浏览器的自动 Cookie 调用管理接口。
- **残余风险**：密码尝试暂无速率限制（scrypt 本身约 60ms/次）；静态工具页与主站仍同源，可读取公开工具列表/模块开关，但无法读写管理接口；如需更强隔离，可把静态站点放到独立端口/域名。
- AI 只读令牌（`scope=read`）调用 `read_tool_file` 时禁止读取 `manifest.json`、`tool.json`、`.env*` 与 `data/` 目录，避免泄露声明文件中的 env 密钥与业务数据。


---

## 8. 出站请求与恢复事务（2026-12-26 复审加固）

- **出站 HTTP**：favicon 抓取与 URL/ Git zip 导入统一经 `lib/core/outbound-http.js`（`fetchOutbound/downloadOutbound`）。默认拒绝私网/环回/链路本地/CGNAT/组播/保留地址（IPv4/IPv6 及映射、NAT64、6to4、Teredo），DNS 返回中任一私网地址即拒绝，连接固定解析后的已验证 IP 防 rebinding；重定向逐跳校验（≤3 跳，拒绝 HTTPS→HTTP 降级）；超时/大小上限；HTTPS 代理校验证书。`GET /api/favicon` 需管理员密码
- **只读/author 令牌**：`read_tool_file` 请求路径与 realpath 双检 `data/`、`.env*`、`manifest.json/tool.json`；`read` 与 `author` 令牌拒绝符号链接目标与硬链接（`nlink>1`）；管理员 `write` 令牌保持原有读取能力
- **link 工具**：仅允许 `http/https` 且 hostname 非空的 URL；前端打开外链统一 `noopener,noreferrer`
- **文件写入**：`POST /api/files` 旧 JSON/`path` 直写旁路返回 `410`，只保留零输入 zip 导入；zip 解压前预检中央目录（条目数/解压体积/路径/符号链接/加密/ZIP64）
- **恢复事务**：`restoreFromZip` 与 `localRestore` 均「候选校验 → 停旧进程 → 快照/原子换入 → 重启并等健康 → 失败换回旧版并恢复服务」；恢复保留 `*.pre-restore-*` 目录（扫描忽略），内部快照不在备份列表展示且不挤占用户备份保留数
- **AI 只读数据源（v0.17）**：`read_tool_data` / MCP `tc://tools/<id>/data/<source>` 只读取 `manifest.ai.read` 白名单声明，不接收调用方 URL/路径；路径校验拒绝 `..`、`?`、`#`、`%`、点开头隐藏段、协议/主机/端口与连续斜杠；执行器仅访问 `127.0.0.1:<工具端口>`，固定 GET、禁止重定向、5 秒超时、512KB 上限、`Content-Type` 白名单，不转发调用方 `Authorization`/`Cookie`；非法/静态/未运行声明 fail closed，非法声明只关闭该工具 AI 读取并返回 `aiError`，不影响工具托管
- **合规边界**：上述措施只降低越权与误操作风险；工具代码仍在同一容器内以同一用户运行（见第 1、3 节），信任模型不变

---

## 9. AI 写路径安全冗余（v0.18.0，2026-12-26）

按 Fowler《Refactoring》第 2 版的安全网方法补齐「AI 误操作不破坏已有程序」的边界：

- **令牌作用域与归属**：新令牌默认 `scope=author`，语义是「只读 + 新建 + 更新/覆盖/重启自己令牌创建的工具」，不能删除、不能改人工或其他令牌的工具（403）。`scope=write` 仅作为管理员兼容权限；`scope=read` 仍仅只读。归属记录在 `data/tool-meta.json`（`owner: human|ai`，无记录默认 human），在部署/更新/删除/重启的锁内 `check` 阶段校验，不在锁外 TOCTOU。
- **乐观并发控制**：`revision` 是程序文件（manifest/tool.json/代码，排除 `data/` 等）的 `sha256:` 摘要；`author` 对已有工具的覆盖/更新必须带 `expectedRevision`（缺 `409 revision_required`，过期 `409 revision_conflict` 并附 `currentRevision`）。冲突时在写入任何文件前拒绝，避免盲目覆盖并发修改。`write` 令牌可选但提供时必须匹配。
- **回滚结果可验证**：`restoreDeployState` 返回真实结果（`attempted/rolledBack/rollbackHealthy/rollbackError/manualInterventionRequired`）；只有旧目录恢复成功且旧服务重新健康（或无需运行）才算回滚成功，失败保留 `.old-*`/快照现场并要求人工介入，错误响应/MCP `structuredContent` 携带这些字段，不提前写“已回滚旧版本”。
- **备份冗余与校验**：备份 zip 写 `<zip>.sha256` sidecar；若配置 `BACKUP_MIRROR_DIR`，备份 zip 与覆盖前快照镜像到离卷目录（`tool-backups/`、`pre-overwrite/`），离卷失败只告警不阻塞本地备份。恢复时若存在 sidecar 先校验完整性，篡改/损坏拒绝恢复（无 sidecar 的旧备份兼容）。
- **写审计/幂等/限流**：写工具调用写入 `data/audit/ai-writes.jsonl`（不记录文件内容）；支持 `requestId` 幂等（同一令牌+工具+操作 10 分钟内回放首次结果，内存态）；每令牌写调用默认 120 次/分钟（`AI_WRITE_RATE_LIMIT` 可调），超限 `429 rate_limited`。
- **测试安全网**：`npm test` 改为自动发现 `tests/*.test.mjs`，新增 `tool-revision`、`ai-safety`、`backup-mirror`、`ai-write-safety` 测试，全量 181 项通过（其中安全/回滚/备份/并发相关用真实 server 与故障注入验证）。
- **边界**：上述是应用层防误操作冗余，不是沙箱；`scope=write` 令牌或管理员仍可操作全部工具，工具代码仍以同容器用户运行。平台继续仅内网使用，不暴露公网。
