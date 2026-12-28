// lib/capabilities/browser-broker.js - 平台受控浏览器 broker（唯一工具面入口）
// 职责：校验 scope/页归属/目标白名单 → 转发内部 worker（带 worker 令牌）→ 截图落盘 → 审计。
// 工具永远不知道 worker 地址/令牌；平台内置任务用 subject=platform 的只读短时权限。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DIRS } from "../core/config.js";
import { getPublicBaseUrl } from "../core/settings.js";
import { appendCapabilityAudit } from "../core/audit.js";
import {
  getBrowserPolicy,
  platformOrigins,
  isUrlAllowed,
  assertHttpUrl,
  safeUrlForAudit,
} from "./browser-policy.js";
import { browserActionAllowed, requiredScopeForBrowserAction } from "./scopes.js";

const CAPTURE_DIR = path.join(DIRS.data, "captures");
const pageOwners = new Map(); // pageId -> {subject, toolId}
const activeBySubject = new Map(); // subject -> count
const SUBJECT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

function subjectKey(ctx) {
  if (ctx.subject === "platform") return "platform";
  return ctx.toolId || ctx.subject.replace(/^tool:/, "");
}

function allowedOriginsFor(ctx) {
  // 平台内置截图：只允许平台自身 origin（比工具白名单更小，最小权限）
  if (ctx.subject === "platform") {
    const origins = new Set(platformOrigins());
    if (ctx.baseUrl) {
      try { origins.add(new URL(ctx.baseUrl).origin); } catch {}
    }
    return [...origins];
  }
  // 工具：只允许管理员配置的 origin 白名单
  return [...getBrowserPolicy().allowedOrigins];
}

/** 浏览器能力健康状态（目录使用；不抛错） */
export async function browserStatus() {
  const policy = getBrowserPolicy();
  if (!policy.enabled) return { state: "disabled", reason: "BROWSER_ENABLED=false" };
  if (!policy.workerUrl) return { state: "disabled", reason: "BROWSER_WORKER_URL 未配置" };
  if (!policy.workerToken) return { state: "unavailable", reason: "BROWSER_WORKER_TOKEN 未配置" };
  try {
    const r = await fetch(`${policy.workerUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return { state: "unavailable", reason: `worker HTTP ${r.status}` };
    const j = await r.json().catch(() => ({}));
    if (!j.connected) return { state: "unavailable", reason: "浏览器未连接" };
    return { state: "available", pages: Number(j.pages) || 0 };
  } catch (e) {
    return { state: "unavailable", reason: e && e.message ? e.message : "worker 不可达" };
  }
}

async function workerCall(action, body) {
  const policy = getBrowserPolicy();
  if (!policy.enabled) throw httpError(503, "浏览器能力已关闭", "browser_disabled");
  if (!policy.workerUrl) throw httpError(503, "浏览器 worker 未配置", "browser_unavailable");
  if (!policy.workerToken) throw httpError(503, "浏览器 worker 令牌未配置", "browser_unavailable");
  let res;
  try {
    res = await fetch(`${policy.workerUrl}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${policy.workerToken}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(policy.timeoutMs),
      redirect: "manual",
    });
  } catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) throw httpError(504, "浏览器操作超时", "browser_timeout");
    throw httpError(503, "浏览器 worker 不可达", "browser_unavailable");
  }
  let j;
  try { j = await res.json(); } catch { throw httpError(502, "浏览器 worker 返回非 JSON", "browser_worker_error"); }
  if (!res.ok || !j.ok) {
    const code = j.code || (res.status === 401 ? "browser_worker_error" : "browser_error");
    const status = res.status === 401 ? 502 : (res.status >= 400 && res.status < 500 ? res.status : 502);
    throw httpError(status, j.error || `浏览器 worker 失败（HTTP ${res.status}）`, code);
  }
  return j;
}

function saveCapture(subject, result, baseUrl) {
  const safeSubject = subject === "platform" ? "platform" : subject;
  if (!SUBJECT_RE.test(safeSubject)) throw httpError(500, "截图主体标识非法", "invalid_subject");
  const dir = path.join(CAPTURE_DIR, safeSubject);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.png`;
  const file = path.join(dir, name);
  const buf = Buffer.from(String(result.data || ""), "base64");
  if (!buf.length) throw httpError(502, "浏览器返回空截图", "screenshot_failed");
  const policy = getBrowserPolicy();
  if (buf.length > policy.maxScreenshotBytes) throw httpError(413, `截图超过大小上限（${policy.maxScreenshotBytes} 字节）`, "screenshot_too_large");
  fs.writeFileSync(file, buf);
  const rel = path.relative(DIRS.data, file).split(path.sep).join("/");
  const urlPath = `/api/captures/${safeSubject}/${name}`;
  const base = String(baseUrl || getPublicBaseUrl() || "").replace(/\/+$/, "");
  return {
    url: base ? base + urlPath : urlPath,
    urlPath,
    path: rel,
    bytes: buf.length,
    width: result.width,
    height: result.height,
    title: result.title || "",
    origin: result.origin || "",
  };
}

function checkOwnership(ctx, pageId, action) {
  const owner = pageOwners.get(pageId);
  if (!owner) throw httpError(404, "页面不存在或已关闭", "page_not_found");
  if (owner.subject !== ctx.subject) throw httpError(403, "无权操作其他主体的浏览器页面", "page_forbidden");
  return owner;
}

/**
 * 统一浏览器动作。ctx: {subject, toolId?, scope, baseUrl?}
 * 工具请求的 ctx 来自运行时令牌；平台内置请求由平台代码传 subject=platform、scope=browser:read。
 */
export async function browserAction(action, params = {}, ctx = {}) {
  const started = Date.now();
  const subject = String(ctx.subject || "");
  const scope = String(ctx.scope || "");
  const policy = getBrowserPolicy();
  const allowedOrigins = allowedOriginsFor(ctx);
  // 平台内置截图（subject=platform）永不启用公网直访，保持只允许平台自身 origin
  const allowPublicInternet = ctx.subject !== "platform" && policy.allowPublicInternet === true;
  const auditBase = {
    ts: new Date().toISOString(),
    kind: "browser",
    subject,
    toolId: ctx.toolId || "",
    action,
    scope,
  };
  let auditExtra = {};
  try {
    const need = requiredScopeForBrowserAction(action);
    if (!need) throw httpError(400, "不支持的浏览器动作: " + action, "invalid_action");
    if (!subject) throw httpError(500, "缺少主体", "invalid_subject");
    if (!browserActionAllowed(scope, action)) {
      throw httpError(403, `当前授权不包含 ${action}（需要 ${need}）`, "scope_denied");
    }
    if (!policy.enabled) throw httpError(503, "浏览器能力已关闭", "browser_disabled");

    const body = { ...params, allowOrigins: allowedOrigins, allowPublicInternet };
    let result;

    if (action === "open") {
      const u = assertHttpUrl(params.url);
      if (!isUrlAllowed(u.href, allowedOrigins, allowPublicInternet)) throw httpError(403, allowPublicInternet ? "目标地址不允许（非公网 http/https）" : "目标 origin 不在白名单: " + u.origin, "origin_denied");
      const subjectId = subjectKey(ctx);
      const max = policy.maxContextsPerTool;
      if ((activeBySubject.get(subjectId) || 0) >= max) throw httpError(429, `同时打开的页面数已达上限（${max}）`, "too_many_pages");
      result = await workerCall("open", { url: u.href, viewport: params.viewport, allowOrigins: allowedOrigins, allowPublicInternet });
      pageOwners.set(result.pageId, { subject, toolId: ctx.toolId || "" });
      activeBySubject.set(subjectId, (activeBySubject.get(subjectId) || 0) + 1);
      auditExtra = { origin: result.origin, url: safeUrlForAudit(result.url) };
      return { pageId: result.pageId, title: result.title || "", url: result.url, origin: result.origin };
    }

    if (action === "screenshot") {
      if (params.url) {
        const u = assertHttpUrl(params.url);
        if (!isUrlAllowed(u.href, allowedOrigins, allowPublicInternet)) throw httpError(403, allowPublicInternet ? "目标地址不允许（非公网 http/https）" : "目标 origin 不在白名单: " + u.origin, "origin_denied");
        result = await workerCall("screenshot", { url: u.href, fullPage: !!params.fullPage, viewport: params.viewport, allowOrigins: allowedOrigins, allowPublicInternet });
      } else {
        const pageId = String(params.pageId || "");
        if (!pageId) throw httpError(400, "需要 url 或 pageId", "invalid_args");
        checkOwnership(ctx, pageId, action);
        result = await workerCall("screenshot", { pageId, fullPage: !!params.fullPage, allowOrigins: allowedOrigins, allowPublicInternet });
      }
      const capture = saveCapture(subjectKey(ctx), result, ctx.baseUrl);
      auditExtra = { origin: result.origin, url: safeUrlForAudit(result.url), bytes: capture.bytes };
      return { capture };
    }

    if (action === "title" || action === "text") {
      const pageId = String(params.pageId || "");
      if (!pageId) throw httpError(400, "缺少 pageId", "invalid_args");
      checkOwnership(ctx, pageId, action);
      result = await workerCall(action, { pageId, allowOrigins: allowedOrigins, allowPublicInternet });
      if (action === "text") {
        const buf = Buffer.from(String(result.text || ""), "utf8");
        if (buf.length > policy.maxPageTextBytes) {
          throw httpError(413, "页面文本超过上限", "text_too_large");
        }
      }
      auditExtra = { origin: result.origin, url: safeUrlForAudit(result.url) };
      return action === "title"
        ? { title: result.title || "", url: result.url, origin: result.origin }
        : { text: result.text || "", truncated: !!result.truncated, url: result.url, origin: result.origin };
    }

    if (action === "close") {
      const pageId = String(params.pageId || "");
      if (!pageId) throw httpError(400, "缺少 pageId", "invalid_args");
      const owner = checkOwnership(ctx, pageId, action);
      const subjectId = subjectKey(ctx);
      result = await workerCall("close", { pageId, allowOrigins: allowedOrigins, allowPublicInternet });
      pageOwners.delete(pageId);
      const cur = activeBySubject.get(subjectId) || 0;
      if (cur <= 1) activeBySubject.delete(subjectId); else activeBySubject.set(subjectId, cur - 1);
      auditExtra = { closed: true };
      return { closed: !!result.closed };
    }

    if (action === "click" || action === "fill" || action === "press" || action === "scroll") {
      const pageId = String(params.pageId || "");
      if (!pageId) throw httpError(400, "缺少 pageId", "invalid_args");
      checkOwnership(ctx, pageId, action);
      const payload = { pageId, action };
      if (params.selector !== undefined) payload.selector = String(params.selector).slice(0, 500);
      if (params.text !== undefined) payload.text = String(params.text).slice(0, 10000);
      if (params.key !== undefined) payload.key = String(params.key).slice(0, 64);
      if (params.y !== undefined) payload.y = Number(params.y);
      result = await workerCall("interact", { ...payload, allowOrigins: allowedOrigins, allowPublicInternet });
      auditExtra = { origin: result.origin, url: safeUrlForAudit(result.url) };
      return { ok: !!result.ok, action, url: result.url, origin: result.origin };
    }

    throw httpError(400, "不支持的浏览器动作: " + action, "invalid_action");
  } catch (e) {
    auditExtra = { ...auditExtra, error: e.message || String(e), errorCode: e.code || "" };
    throw e;
  } finally {
    appendCapabilityAudit({
      ...auditBase,
      ...auditExtra,
      ok: !auditExtra.error,
      durationMs: Date.now() - started,
    });
  }
}

/** 平台内置受控截图（subject=platform；只给只读 scope；仍走白名单/worker/审计） */
export async function platformScreenshot(params = {}, opts = {}) {
  return browserAction("screenshot", params, {
    subject: "platform",
    toolId: "",
    scope: "browser:read",
    baseUrl: opts.baseUrl || "",
  });
}

/** 测试辅助：清理页归属计数（不对外暴露路由） */
export function resetBrowserBrokerState() {
  pageOwners.clear();
  activeBySubject.clear();
}