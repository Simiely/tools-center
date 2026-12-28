# 端口分配登记表

> **本文件是 tools-center 平台所有工具端口的唯一真源（Single Source of Truth）。**
> 任何工具仓库在写 `manifest.json` / `tool.json` 的 `port` 字段前，**必须先查这张表**。
> 改端口 = 改这张表 + 改对应仓库的声明文件，两处同步，缺一不可。

最后更新：2026-12-28

---

## 一、端口段划分

| 端口段 | 用途 | 谁在用 | 能否手动占用 |
|---|---|---|---|
| `8080` | 平台主程序（`PORT` 环境变量可改） | tools-center 自身 | — |
| `8100 – 8189` | **工具端口段** | 所有 app 型工具 | ✅ 需登记 |
| `8190 – 8199` | **临时/测试保留区** | 冒烟测试、mock 服务、临时调试 | ❌ 禁止作为工具端口 |
| `8200 – 8299` | 能力模块端口段（`CAP_PORT_MIN/MAX`） | browser / storage | ❌ 平台自用 |

> **为什么单留 8190–8199**：测试进程（如 clipboard 的 mock-webdav）与工具进程可能同机并存，
> 测试端口若落在工具段内，跑测试时会撞掉正在运行的工具。划出独立保留区后互不影响。

---

## 二、已分配端口

| 端口 | 工具 id | 名称 | 仓库 | 状态 |
|---|---|---|---|---|
| `8100` | `nas-performance` | NAS 性能监控 | [nas-performance](https://github.com/Simiely/nas-performance) | 在用（2026-12-26 新增） |
| `8101` | `link-reader` | 链接深读（平台内置模板） | [templates/link-reader](https://github.com/Simiely/tools-center/tree/main/templates/link-reader) | 在用（2026-12-28 核对线上 `/api/tools`；`capabilities: ["browser:read"]`，无 `/mcp`） |
| `8123` | `wb-credits` | 积分仪表盘（旧） | [workbuddy-credits-tool](https://github.com/Simiely/workbuddy-credits-tool) | 当前未部署（2026-12-28 核对线上 `/api/tools` 无此工具；端口保留） |
| `8102` | `lattice-board` | Lattice 任务进度看板（平台动态分配端口） | [lattice-board](https://github.com/Simiely/lattice-board)（独立仓库） | 在用（2026-12-28 通过平台 MCP `deploy_tool` 部署于 NAS，MCP：`http://192.168.2.1:2626/tool/lattice-board/mcp`） |
| `8103` | `repo-gateway` | 私仓仓库网关（平台动态分配端口） | [repo-gateway](https://github.com/Simiely/repo-gateway)（独立仓库） | 在用（2026-12-28 通过平台 MCP `deploy_tool` 部署于 NAS，MCP：`http://192.168.2.1:2626/tool/repo-gateway/mcp`） |
| `8129` | `wb-edge-daemon` | 积分工具浏览器守护进程 | 同上（`legacy/edge-daemon.mjs`，接入时占用） | 保留（当前未随 `wb-credits` 部署；2026-12-28 核对线上无此工具） |
| `8130` | `clipboard` | 剪贴板 | [clipboard-tool](https://github.com/Simiely/clipboard-tool) | 当前未部署（2026-12-28 核对线上无此工具；端口保留） |
| `8132` | `gh-release-center` | 软件下载中心 | [gh-release-center](https://github.com/Simiely/gh-release-center) | 当前未部署（2026-12-28 核对线上无此工具；端口保留） |
| `8133` | `trae-credits` | TRAE/WorkBuddy 积分仪表盘 | [MultiSwitch/trae-credits-tool](https://github.com/Simiely/MultiSwitch)（`trae-credits-tool` 子目录） | 在用（2026-09-11 自 8123 迁入，让位 wb-credits） |
| `8134` | `family-calendar` | 家庭日历 | [item-expiry-reminder](https://github.com/Simiely/item-expiry-reminder) (`platform/` 子目录) | 已注销（2026-09-26 新增，2026-12-25 关闭并注销，端口已释放） |
| `8135` | `weread-budget` | 微信读书购书工作台 | [weread-budget-extension](https://github.com/Simiely/weread-budget-extension)（`platform/` 子目录） | 当前未部署（2026-12-28 核对线上无此工具；端口保留） |
| `8140` | `ha-hub` | 智能家居（Home Assistant 面板/REST/MCP） | [ha-hub](https://github.com/Simiely/ha-hub)（私有仓库） | 在用（2026-12-27 新增，已部署 NAS；2026-12-28 源码推送 GitHub 并升级 v0.6.1） |
| `8141` | `lattice-board` | Lattice 任务进度看板（本机开发声明端口） | [lattice-board](https://github.com/Simiely/lattice-board)（独立仓库） | 保留给 `lattice-board` 本机开发声明（仓库 `manifest.json` 默认端口；线上权威实例走 NAS 平台 8102，勿与平台实例同时写同一 KB） |
| `8142` | `repo-gateway` | 私仓仓库网关（本机开发声明端口） | [repo-gateway](https://github.com/Simiely/repo-gateway)（独立仓库） | 保留给 `repo-gateway` 本机开发声明（仓库 `manifest.json` 默认端口；线上实例走 NAS 平台 8103） |
| `8151` | `ntfy-admin` | ntfy 管家 | [ntfy-alert](https://github.com/Simiely/ntfy-alert)（`ntfy-admin/` 子目录） | 已关闭（2026-09-26 新增，2026-12-25 关闭，端口冷却中） |
| `8136 – 8139` | — | **待分配** | — | 空闲 |
| `8143 – 8189` | — | **待分配** | — | 空闲（其余端口；8140–8142 已分别分配给 ha-hub / lattice-board / repo-gateway） |

> **static 型工具不占端口**：当前线上 `daily-spark`（微光 · 每日一句）为 `static`，由平台直接托管 `site/`，不在此表登记端口（历史 `minimal-clock` 已不在线上，见 README 历史记录）。

### 测试端口（同一台机器上跑测试时占用，非工具端口）

| 端口 | 归属 | 用途 | 备注 |
|---|---|---|---|
| `8131` | `clipboard` | 冒烟/集成测试实例（`TEST_PORT`） | **历史铁律，不动**：AGENTS.md v0.6.14 起「测试禁止连 8130」，该约定由 2026-08-27 数据清空事故换来。已占用工具段内端口，登记在册禁止再分配 |
| `8180` | `clipboard` | mock WebDAV 服务 | ⚠️ 落在工具段内，建议迁 `8191`（见第六节） |
| `8190 – 8199` | — | 临时/测试保留区 | 空闲 |

### 已废弃 / 历史记录

| 端口 | 曾用于 | 废弃原因 | 日期 |
|---|---|---|---|
| `8130` | `gh-release-center` | 与 `clipboard` 硬冲突（本表登记在册者优先） | 2026-08-29 |
| `8150` | `my-tool`（模板示例） | 模板占位端口，实际部署必须改 | 2026-08-29 |

---

## 三、分配规则

1. **在册者优先**：端口以本表登记顺序为准，后到者让位。冲突时改后到者，不动已稳定运行的一方。
2. **一个端口一个工具**：平台 `registry.scanTools` 检测到重复时，后扫到的工具被标记 invalid。
3. **⚠️ 冲突表现是随机的**：`scanTools` 用 `fs.readdirSync` 遍历目录，Linux/overlayfs（Docker 环境）**不保证字母序**，
   所以两个撞车工具谁被标 invalid 取决于文件系统返回顺序——可能重启容器后"挂掉的那个"换人了。
   排查时不要凭"上次是 A 挂"下结论，直接看卡片报错或 `GET /api/tools`。
4. **端口随 id 走，不随仓库走**：工具改名/改 id 不释放端口；工具下线后端口进入**冷却期 30 天**再释放
   （避免残留实例或旧备份重新上线时撞车）。
5. **不要用"看起来没人的"端口**：`8190–8199`、`8200–8299` 是保留段，即使当前空着也不分配。
6. **测试端口单独约定**：新工具的测试脚本一律用 `8190–8199`，禁止占用工具段。
   clipboard 的 `8131` / `8180` 是历史遗留，已在本表登记保护，不再分配给任何工具。

---

## 四、新工具接入流程

1. 查本表第二节，从 `8136 – 8189` 范围内挑一个未登记的空闲端口（注意避开已分配的 `8100`–`8103`、`8140`–`8142`）
2. 在**本表第二节新增一行**（端口 + 工具 id + 名称 + 仓库链接）
3. 在工具仓库写 `manifest.json` / `tool.json`，`port` 填同一个值
4. 工具仓库 README 加「平台版」说明段（见 [仓库内端口标记规范](./仓库内端口标记规范.md)）
5. 部署后验证：平台首页卡片无「端口冲突」红标，健康检查通过

> 改端口时必须同步的位置，见 [端口改动清单](./仓库内端口标记规范.md)。

---

## 五、冲突发生时的处理

平台当前行为：`registry.scanTools` 发现两工具同端口 → 后扫到的标记 invalid，卡片显示
`端口 XXXX 与 <id> 冲突`，该工具不启动。

处理步骤：
1. 查本表确认谁是在册方（在册者不动）
2. 让位方按 [端口改动清单](./仓库内端口标记规范.md) 改掉所有位置
3. 重新打包发布，平台刷新重扫
4. 回本表更新端口记录

---

## 六、待办

- [ ] `clipboard` 的 mock WebDAV 端口 `8180` → `8191`（落在工具段内，未来新工具分配到 8180 会撞测试）
  - 涉及：`README.md` 测试段、`AGENTS.md` 常用命令段、`scripts/mock-webdav.mjs` 调用处
  - 优先级：低（当前无冲突，仅防患）

---

## 七、平台侧对应代码位置

| 关注点 | 文件 | 说明 |
|---|---|---|
| 端口段常量 | `lib/core/config.js` | `TOOL_PORT_MIN` / `TOOL_PORT_MAX` / `CAP_PORT_MIN` / `CAP_PORT_MAX` |
| 端口冲突检测 | `lib/core/registry.js` → `scanTools()` | 同段内重复 → 标记 invalid |
| 端口范围校验 | `lib/core/registry.js` → `validate()` | 不在段内 → 报错 |
| 自动分配空闲端口 | `lib/core/registry.js` → `createTool()` | 取段内最小空闲 |
| 健康探测 | `lib/core/manager.js` → `healthCheck()` | `GET http://127.0.0.1:<port><health>` |
