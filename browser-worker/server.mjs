// browser-worker/server.mjs - 独立 headless Chromium worker（零第三方依赖）
// 边界：只监听容器内部网络；除 /health 外全部要求 BROWSER_WORKER_TOKEN；
// 只暴露受控动作（open/screenshot/title/text/close/interact），不暴露任意 CDP / JS eval 给外部。
// 每个页面使用独立 browserContext + 临时 profile；主文档 origin 必须命中 allowOrigins。
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { isPrivateIp } from "../lib/core/outbound-http.js";
import { startEgressProxy } from "./egress-proxy.mjs";

const PORT = parseInt(process.env.PORT || "8201", 10);
const WORKER_TOKEN = String(process.env.BROWSER_WORKER_TOKEN || "");
const CHROME_PATH = process.env.CHROME_PATH || findChrome();
const DEBUG_PORT = parseInt(process.env.BROWSER_DEBUG_PORT || "0", 10);
const MAX_PAGES = intEnv("BROWSER_WORKER_MAX_PAGES", 32);
const MAX_SCREENSHOT_BYTES = intEnv("BROWSER_MAX_SCREENSHOT_BYTES", 5 * 1024 * 1024);
const MAX_TEXT_BYTES = intEnv("BROWSER_MAX_PAGE_TEXT_BYTES", 256 * 1024);
const CDP_TIMEOUT_MS = intEnv("BROWSER_CDP_TIMEOUT_MS", 20000);

const PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tc-browser-worker-"));
let chromeProc = null;
let egressProxy = null; // 本地受控公网出站代理句柄（主程序启动时拉起）
let browserWs = null;
let wsReady = null;
let cdpId = 0;
const pending = new Map(); // id -> {resolve,reject,timer}
const pages = new Map(); // pageId -> {targetId, browserContextId, sessionId, createdAt}
let pageSeq = 0;

function intEnv(name, fallback) {
  const n = parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function findChrome() {
  const candidates = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/local/bin/chromium",
    "/usr/local/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return candidates[0];
}

function log(...args) { console.log("[browser-worker]", ...args); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function constantTimeEqual(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch { return false; }
}

function normalizeOrigins(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of arr) {
    try {
      const u = new URL(String(item));
      if (u.protocol === "http:" || u.protocol === "https:") out.push(u.origin);
    } catch {}
  }
  return [...new Set(out)];
}

function assertAllowedUrl(raw, allowOrigins, allowPublicInternet = false) {
  let u;
  try { u = new URL(String(raw || "").trim()); }
  catch { throw Object.assign(new Error("URL 无效"), { status: 400, code: "invalid_url" }); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw Object.assign(new Error("仅允许 http/https URL"), { status: 400, code: "invalid_url" });
  }
  const bareHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (allowPublicInternet) {
    // 公网直访模式：不要求命中 origin 白名单，但字面内网/环回/保留地址、localhost、userinfo 一律拒绝；
    // 域名解析后的真实连接 IP 由该页面独立 browserContext 挂载的本地出站代理强制校验并固定连接。
    if (u.username || u.password || bareHost === "localhost" || bareHost.endsWith(".localhost") ||
        (net.isIP(bareHost) && isPrivateIp(bareHost))) {
      throw Object.assign(new Error("目标地址不允许（非公网地址）"), { status: 403, code: "origin_denied" });
    }
    return u;
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "169.254.169.254" || host === "metadata.google.internal" || host.startsWith("169.254.") || host.startsWith("fe80:")) {
    throw Object.assign(new Error("目标地址不允许"), { status: 403, code: "origin_denied" });
  }
  if (!allowOrigins.includes(u.origin)) {
    throw Object.assign(new Error("目标 origin 不在白名单: " + u.origin), { status: 403, code: "origin_denied" });
  }
  return u;
}

function startChrome() {
  if (!CHROME_PATH || !fs.existsSync(CHROME_PATH)) throw new Error("找不到 Chromium（CHROME_PATH=" + CHROME_PATH + "）");
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    // 强制公网模式页面只能经 HTTP 代理出站：关闭绕过 HTTP 代理的 QUIC/UDP，以及 WebRTC 非代理 UDP
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    "about:blank",
  ];
  chromeProc = spawn(CHROME_PATH, args, { stdio: ["ignore", "ignore", "pipe"] });
  chromeProc.stderr.on("data", (d) => {
    const s = String(d).trim();
    if (s) console.error("[browser-worker:chromium]", s.slice(0, 500));
  });
  chromeProc.on("exit", (code) => { log("chromium exited", code); });
}

async function discoverBrowserWs() {
  const portFile = path.join(PROFILE_DIR, "DevToolsActivePort");
  let port = DEBUG_PORT;
  for (let i = 0; i < 120; i++) {
    try {
      const lines = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
      if (lines[0]) port = parseInt(lines[0], 10) || port;
      if (port) {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) {
          const j = await r.json();
          if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
        }
      }
    } catch {}
    await sleep(100);
  }
  throw new Error("Chromium 调试端口未就绪");
}

function connectBrowser(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let opened = false;
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("CDP 连接超时")); }, CDP_TIMEOUT_MS);
    ws.onopen = () => { opened = true; clearTimeout(timer); browserWs = ws; log("CDP connected"); resolve(); };
    ws.onerror = (e) => { if (!opened) { clearTimeout(timer); reject(new Error("CDP 连接失败")); } };
    ws.onclose = () => {
      browserWs = null;
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error("CDP 连接已关闭")); }
      pending.clear();
      pages.clear();
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
        else p.resolve(msg.result || {});
      }
    };
  });
}

function cdp(method, params = {}, sessionId = undefined, timeoutMs = CDP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!browserWs || browserWs.readyState !== 1) return reject(new Error("CDP 未连接"));
    const id = ++cdpId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("CDP 超时: " + method)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    const msg = sessionId ? { id, method, params, sessionId } : { id, method, params };
    try { browserWs.send(JSON.stringify(msg)); }
    catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
  });
}

async function evalInPage(page, expression) {
  const r = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, page.sessionId);
  if (r.exceptionDetails) {
    const desc = (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || "JS 执行失败";
    throw Object.assign(new Error(desc), { status: 400, code: "page_eval_failed" });
  }
  return r.result ? r.result.value : undefined;
}

async function waitReady(page, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const state = await evalInPage(page, "document.readyState");
      if (state === "interactive" || state === "complete") { await sleep(150); return; }
    } catch {}
    await sleep(120);
  }
  throw Object.assign(new Error("页面加载超时"), { status: 504, code: "page_timeout" });
}

async function assertFinalOrigin(page, allowOrigins, allowPublicInternet = false) {
  const href = await evalInPage(page, "location.href");
  const u = assertAllowedUrl(href, allowOrigins, allowPublicInternet);
  page.origin = u.origin;
  return { href, origin: u.origin };
}

async function createPage({ url, viewport, allowOrigins, allowPublicInternet = false }) {
  if (pages.size >= MAX_PAGES) throw Object.assign(new Error("浏览器页面数已达上限"), { status: 429, code: "too_many_pages" });
  const targetUrl = assertAllowedUrl(url, allowOrigins, allowPublicInternet);
  if (allowPublicInternet && !egressProxy) {
    throw Object.assign(new Error("公网出站代理未就绪"), { status: 503, code: "browser_unavailable" });
  }
  let browserContextId = "";
  let targetId = "";
  let sessionId = "";
  const pageId = "p" + (++pageSeq);
  try {
    // 公网模式按浏览器上下文挂代理：不影响平台内置截图与普通白名单页面；<-loopback> 移除隐式环回直连绕过
    const ctxParams = { disposeOnDetach: true };
    if (allowPublicInternet) {
      ctxParams.proxyServer = egressProxy.url;
      ctxParams.proxyBypassList = "<-loopback>";
    }
    const ctx = await cdp("Target.createBrowserContext", ctxParams);
    browserContextId = ctx.browserContextId;
    const target = await cdp("Target.createTarget", { url: "about:blank", browserContextId });
    targetId = target.targetId;
    const att = await cdp("Target.attachToTarget", { targetId, flatten: true });
    sessionId = att.sessionId;
    const page = { pageId, targetId, browserContextId, sessionId, origin: targetUrl.origin, createdAt: Date.now() };
    pages.set(pageId, page);
    await cdp("Page.enable", {}, sessionId);
    await cdp("Runtime.enable", {}, sessionId);
    const w = Math.max(200, Math.min(4096, parseInt(viewport && viewport.width, 10) || 1440));
    const h = Math.max(200, Math.min(4096, parseInt(viewport && viewport.height, 10) || 900));
    await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId);
    page.viewport = { width: w, height: h };
    await cdp("Page.navigate", { url: targetUrl.href }, sessionId);
    await waitReady(page);
    const finalInfo = await assertFinalOrigin(page, allowOrigins, allowPublicInternet);
    page.url = finalInfo.href;
    const title = await evalInPage(page, "document.title || ''");
    return { page, title: String(title || ""), url: finalInfo.href, origin: finalInfo.origin };
  } catch (e) {
    try { if (targetId) await cdp("Target.closeTarget", { targetId }); } catch {}
    try { if (browserContextId) await cdp("Target.disposeBrowserContext", { browserContextId }); } catch {}
    throw e;
  }
}

async function closePage(pageId) {
  const page = pages.get(pageId);
  if (!page) return { closed: false };
  pages.delete(pageId);
  try { await cdp("Target.disposeBrowserContext", { browserContextId: page.browserContextId }); }
  catch { try { await cdp("Target.closeTarget", { targetId: page.targetId }); } catch {} }
  return { closed: true };
}

async function capture(page, { fullPage = false } = {}) {
  const params = { format: "png", fromSurface: true };
  if (fullPage) {
    const metrics = await cdp("Page.getLayoutMetrics", {}, page.sessionId);
    const size = metrics.cssContentSize || metrics.contentSize || { width: page.viewport.width, height: page.viewport.height };
    const width = Math.max(1, Math.min(10000, Math.ceil(Number(size.width) || page.viewport.width)));
    const height = Math.max(1, Math.min(10000, Math.ceil(Number(size.height) || page.viewport.height)));
    params.captureBeyondViewport = true;
    params.clip = { x: 0, y: 0, width, height, scale: 1 };
  }
  const r = await cdp("Page.captureScreenshot", params, page.sessionId, 30000);
  const data = String(r.data || "");
  const buf = Buffer.from(data, "base64");
  if (!buf.length) throw Object.assign(new Error("截图结果为空"), { status: 502, code: "screenshot_failed" });
  if (buf.length > MAX_SCREENSHOT_BYTES) throw Object.assign(new Error("截图超过大小上限"), { status: 413, code: "screenshot_too_large" });
  const title = String(await evalInPage(page, "document.title || ''") || "");
  return { data: data, bytes: buf.length, title, url: page.url, origin: page.origin, width: page.viewport.width, height: page.viewport.height };
}

function pageOrThrow(pageId) {
  const p = pages.get(String(pageId || ""));
  if (!p) throw Object.assign(new Error("页面不存在或已关闭: " + pageId), { status: 404, code: "page_not_found" });
  return p;
}

async function interact(page, body, allowOrigins, allowPublicInternet = false) {
  await assertFinalOrigin(page, allowOrigins, allowPublicInternet);
  const action = String(body.action || "");
  const selector = String(body.selector || "");
  if (["click", "fill"].includes(action) && !selector) throw Object.assign(new Error("缺少 selector"), { status: 400, code: "invalid_args" });
  if (selector.length > 500) throw Object.assign(new Error("selector 过长"), { status: 400, code: "invalid_args" });
  const sel = JSON.stringify(selector);
  let expr;
  if (action === "click") {
    expr = `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("元素不存在"); el.click(); return true; })()`;
  } else if (action === "fill") {
    const text = JSON.stringify(String(body.text ?? ""));
    expr = `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("元素不存在"); el.focus(); const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set; if (setter) setter.call(el, ${text}); else el.value = ${text}; el.dispatchEvent(new Event("input", {bubbles:true})); el.dispatchEvent(new Event("change", {bubbles:true})); return true; })()`;
  } else if (action === "press") {
    const key = JSON.stringify(String(body.key || "Enter"));
    expr = `(() => { const el = document.activeElement || document.body; el.dispatchEvent(new KeyboardEvent("keydown", {key:${key}, bubbles:true})); el.dispatchEvent(new KeyboardEvent("keyup", {key:${key}, bubbles:true})); return true; })()`;
  } else if (action === "scroll") {
    const y = Number.isFinite(Number(body.y)) ? Math.max(-100000, Math.min(100000, Math.floor(Number(body.y)))) : 600;
    if (selector) expr = `(() => { const el = document.querySelector(${sel}); if (!el) throw new Error("元素不存在"); el.scrollIntoView({block:"center"}); return true; })()`;
    else expr = `(() => { window.scrollBy(0, ${y}); return true; })()`;
  } else {
    throw Object.assign(new Error("不支持的交互动作: " + action), { status: 400, code: "invalid_action" });
  }
  const ok = await evalInPage(page, expr);
  await sleep(120);
  const finalInfo = await assertFinalOrigin(page, allowOrigins, allowPublicInternet);
  page.url = finalInfo.href;
  return { ok: !!ok, action, url: finalInfo.href, origin: finalInfo.origin };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (c) => {
      total += c.length;
      if (total > 2 * 1024 * 1024) { reject(Object.assign(new Error("请求体过大"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

function authOk(req) {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Bearer ")) return false;
  return constantTimeEqual(h.slice(7), WORKER_TOKEN);
}

function defaultOrigins() {
  const raw = process.env.BROWSER_ALLOWED_ORIGINS || "";
  return normalizeOrigins(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

async function route(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, connected: !!browserWs, pages: pages.size });
  }
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, code: "method_not_allowed", error: "仅支持 POST" });
  if (!WORKER_TOKEN || !authOk(req)) return sendJson(res, 401, { ok: false, code: "unauthorized", error: "unauthorized" });
  let body = {};
  try { body = JSON.parse((await readBody(req)) || "{}"); }
  catch (e) { return sendJson(res, e.status || 400, { ok: false, code: "invalid_json", error: e.message || "JSON 解析失败" }); }

  const allowOrigins = Array.isArray(body.allowOrigins) ? normalizeOrigins(body.allowOrigins) : defaultOrigins();
  const allowPublicInternet = body.allowPublicInternet === true;
  const action = url.pathname.replace(/^\/+/, "");
  try {
    if (action === "open") {
      const { page, title, url: finalUrl, origin } = await createPage({ url: body.url, viewport: body.viewport, allowOrigins, allowPublicInternet });
      return sendJson(res, 200, { ok: true, pageId: page.pageId, title, url: finalUrl, origin });
    }
    if (action === "screenshot") {
      if (body.url) {
        const opened = await createPage({ url: body.url, viewport: body.viewport, allowOrigins, allowPublicInternet });
        try {
          const shot = await capture(opened.page, { fullPage: !!body.fullPage });
          return sendJson(res, 200, { ok: true, ...shot });
        } finally {
          await closePage(opened.page.pageId);
        }
      }
      const page = pageOrThrow(body.pageId);
      await assertFinalOrigin(page, allowOrigins, allowPublicInternet);
      const shot = await capture(page, { fullPage: !!body.fullPage });
      return sendJson(res, 200, { ok: true, ...shot });
    }
    if (action === "title") {
      const page = pageOrThrow(body.pageId);
      const finalInfo = await assertFinalOrigin(page, allowOrigins, allowPublicInternet);
      const title = String(await evalInPage(page, "document.title || ''") || "");
      return sendJson(res, 200, { ok: true, title, url: finalInfo.href, origin: finalInfo.origin });
    }
    if (action === "text") {
      const page = pageOrThrow(body.pageId);
      const finalInfo = await assertFinalOrigin(page, allowOrigins, allowPublicInternet);
      const raw = String(await evalInPage(page, "document.body ? document.body.innerText : ''") || "");
      const buf = Buffer.from(raw, "utf8");
      const truncated = buf.length > MAX_TEXT_BYTES;
      const text = truncated ? buf.subarray(0, MAX_TEXT_BYTES).toString("utf8") : raw;
      return sendJson(res, 200, { ok: true, text, truncated, url: finalInfo.href, origin: finalInfo.origin });
    }
    if (action === "close") {
      return sendJson(res, 200, { ok: true, ...(await closePage(String(body.pageId || ""))) });
    }
    if (action === "interact") {
      const page = pageOrThrow(body.pageId);
      const r = await interact(page, body, allowOrigins, allowPublicInternet);
      return sendJson(res, 200, { ok: true, ...r });
    }
    return sendJson(res, 404, { ok: false, code: "unknown_action", error: "未知动作: " + action });
  } catch (e) {
    return sendJson(res, e.status || 500, { ok: false, code: e.code || "browser_error", error: e.message || String(e) });
  }
}

async function main() {
  if (!WORKER_TOKEN) throw new Error("BROWSER_WORKER_TOKEN 不能为空");
  // 先起本地受控出站代理再启动 Chromium：公网模式页面按 context 绑定此代理，代理不可用则不开页面
  egressProxy = await startEgressProxy();
  log("egress proxy listening on", egressProxy.url);
  startChrome();
  const wsUrl = await discoverBrowserWs();
  await connectBrowser(wsUrl);
  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      try { sendJson(res, 500, { ok: false, code: "browser_error", error: e.message || String(e) }); } catch {}
    });
  });
  server.listen(PORT, "0.0.0.0", () => log(`listening on :${PORT}, chrome=${CHROME_PATH}`));
  const shutdown = async () => {
    try { server.close(); } catch {}
    try { if (egressProxy) await egressProxy.close(); } catch {}
    try { browserWs?.close(); } catch {}
    try { chromeProc?.kill("SIGTERM"); } catch {}
    await sleep(200);
    try { chromeProc?.kill("SIGKILL"); } catch {}
    try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch {}
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e) => {
  console.error("[browser-worker] 启动失败:", e && e.message ? e.message : e);
  try { chromeProc?.kill("SIGKILL"); } catch {}
  try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch {}
  process.exit(1);
});