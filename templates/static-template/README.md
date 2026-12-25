# 静态站点模板（type: "static"）

零进程、零端口，平台直接托管 `site/` 目录。

## 使用

1. 把本目录复制为 `tools/<你的-id>/`
2. 把 `manifest.json` 的 `id/name/desc/icon` 改成你的
3. 站点文件全部放在 `site/` 下，入口必须是 `site/index.html`
4. 刷新平台首页 → 卡片「静态」→ 点击打开 `/tool/<id>/`

## 约定

- 页面内引用资源用相对路径：`./style.css`、`./app.js`、`assets/logo.png`
- 无扩展名路径未命中文件时回退到根 `index.html`（SPA 路由可直接用 History API）
- 带扩展名的资源不存在返回 404（可选 `site/404.html` 自定义）
- 前端交互可用 localStorage / IndexedDB / 相对路径 JSON；需要服务端持久化、外调 API、定时任务时改用 `type: "app"`