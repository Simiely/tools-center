// lib/sdk.js - 工具 SDK（供旧工具代码引用）
// 能力调用统一经平台 broker：工具只读 CAP_BROKER_URL + CAP_TOKEN（每次进程启动由平台注入），
// 不再感知浏览器端口/CDP/ensure；静态页不注入这些变量。
// 令牌按 scope 校验：catalog:read / tool-data:read 为 app 默认可读；browser 两档需管理员授权。
//
// 过渡兼容层（v0.20.3）：平台后端已迁移为 Rust，本文件仅为 NAS 上已部署的旧 JS 工具保留，
// 由 Dockerfile 拷入 /app/lib/sdk.js（本地开发时相对导入 ../../lib/sdk.js 解析到仓库根 lib/）。
// 新工具请勿相对导入平台内部目录，应自包含实现能力调用（见 docs/sdk.md）；旧工具全部迁移后移除本文件。

function brokerConfig() {
  const base = String(process.env.CAP_BROKER_URL || "").replace(/\/+$/, "");
  const token = String(process.env.CAP_TOKEN || "");
  if (!base) throw new Error("能力运行时未配置（缺少 CAP_BROKER_URL）");
  if (!token) throw new Error("能力令牌缺失（平台未注入 CAP_TOKEN 或工具为 static）");
  return { base, token };
}

async function brokerCall(path, { method = "POST", body } = {}) {
  const { base, token } = brokerConfig();
  let r;
  try {
    r = await fetch(base + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) throw new Error("能力调用超时: " + path);
    throw new Error("能力调用失败: " + (e && e.message ? e.message : String(e)));
  }
  let j;
  try { j = await r.json(); } catch { throw new Error(`能力接口返回非 JSON（HTTP ${r.status}）`); }
  if (!r.ok || !j.ok) {
    const err = new Error(j.error || `能力调用失败（HTTP ${r.status}）`);
    err.code = j.code || "";
    err.status = r.status;
    throw err;
  }
  return j.result;
}

/** 读取统一能力目录（平台能力 + 已部署工具只读数据源 + 当前工具 scope） */
export async function capCatalog() {
  return brokerCall("/catalog", { method: "GET" });
}

/** 读取已部署工具声明的 ai.read 只读数据源 */
export async function capReadData(tool, source) {
  return brokerCall("/data/read", { body: { tool: String(tool || ""), source: String(source || "") } });
}

async function browserAction(action, params = {}) {
  return brokerCall("/browser/action", { body: { action, ...params } });
}

/**
 * 受控浏览器句柄。仅暴露 platform broker 允许的动作：
 * 基础只读：open / screenshot / title / text / close
 * 高级交互：click / fill / press / scroll（需 browser:interact）
 * 不再提供 eval / cmd / tabs / newtab / 任意 CDP。
 */
export async function capBrowser() {
  return {
    open: (url, opts = {}) => browserAction("open", { url, ...(opts.viewport ? { viewport: opts.viewport } : {}) }),
    screenshot: (opts = {}) => browserAction("screenshot", {
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.pageId ? { pageId: opts.pageId } : {}),
      ...(opts.fullPage ? { fullPage: true } : {}),
      ...(opts.viewport ? { viewport: opts.viewport } : {}),
    }),
    title: (pageId) => browserAction("title", { pageId }),
    text: (pageId) => browserAction("text", { pageId }),
    close: (pageId) => browserAction("close", { pageId }),
    click: (pageId, selector) => browserAction("click", { pageId, selector }),
    fill: (pageId, selector, text) => browserAction("fill", { pageId, selector, text }),
    press: (pageId, key) => browserAction("press", { pageId, key }),
    scroll: (pageId, opts = {}) => browserAction("scroll", { pageId, ...opts }),
  };
}

/** 存储能力：返回工具专属数据目录（平台注入 CAP_STORAGE_DIR） */
export function capStorageDir() {
  return process.env.CAP_STORAGE_DIR || null;
}
