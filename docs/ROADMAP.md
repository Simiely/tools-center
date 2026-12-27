# Tools Center · 未来规划(ROADMAP)

> 前瞻性规划存档:记录"已确认方向但未实施"的功能项。
> 已实现的能力见 [`ARCHITECTURE.md`](ARCHITECTURE.md) / [`CHANGELOG.md`](../CHANGELOG.md) / [`AI接口.md`](AI接口.md)。
> 每项含:方向、改造点、依赖前置、触发条件。**未实施前不改代码,只维护本文档。**

---

## 1. 工具级隔离(真沙箱)

> 状态:已记录方向(见 docs/security.md 第 6 节),暂缓

- 每个工具独立容器,只挂自己目录、只开自己端口
- 触发条件:需要托管来源不明或相互不信任的工具时

---

## 2. 能力强制拦截

> 状态:已记录方向(见 docs/security.md 第 6 节),暂缓

- `capabilities`（v0.19.0 起）：storage 声明即用；browser 两档按工具 revision 授权、经 broker + 独立 sidecar 强校验（旧 CDP 链路已关闭）
- 改为工具进程权限校验

---

## 3. 测试补强

> 状态:待办

- `manager.js`(进程托管)专属单元测试
- `proxy.js`(反向代理)专属单元测试
- 当前这两块主要靠 e2e 验证,补单测价值高

---

## 4. 路由域再细分(仅当需要)

> 状态:按需

- `lib/routes/tools.js`(180 行,最大路由域)若继续膨胀,可拆 `tools-main.js` + `tools-files.js`
- 触发条件:工具 API 端点继续增加,单文件超过 ~250 行

---

## 实施纪律

- 本文档只记录**方向与改造点**,不锁死细节
- 实施时以当时的最新架构为准(如路由域拆分已到位,新增 API 按域加文件)
- 每完成一项:更新 CHANGELOG + 本文档标记 ✅