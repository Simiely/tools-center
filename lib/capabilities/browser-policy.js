// lib/capabilities/browser-policy.js - 受控 browser 策略（唯一来源）
// 默认：未配置 worker 即 disabled；目标必须命中管理员配置的 origin 白名单；
// 只允许 http/https，拒绝 file/data/javascript/chrome 等协议。
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { DIRS, CONFIG } from "../core/config.js";
import { getPublicBaseUrl } from "../core/settings.js";
import { isPrivateIp } from "../core/outbound-http.js";

const FILE = path.join(DIRS.data, "browser-policy.json");

function boolEnv(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return !(v === "0" || v.toLowerCase() === "false");
}

function intEnv(name, fallback) {
  const n = parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseOrigins(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(",");
  const out = [];
  for (const item of arr) {
    const s = String(item || "").trim();
    if (!s) continue;
    try {
      const u = new URL(s);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (!u.hostname) continue;
      out.push(u.origin);
    } catch {}
  }
  return [...new Set(out)];
}

function readFilePolicy() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

/** 读取当前策略（env 优先于 data/browser-policy.json 的常规字段） */
export function getBrowserPolicy() {
  const file = readFilePolicy();
  const enabled = boolEnv("BROWSER_ENABLED", file.enabled !== false);
  const workerUrl = String(process.env.BROWSER_WORKER_URL || file.workerUrl || "").trim().replace(/\/+$/, "");
  const workerToken = String(process.env.BROWSER_WORKER_TOKEN || file.workerToken || "");
  const allowedOrigins = process.env.BROWSER_ALLOWED_ORIGINS !== undefined
    ? parseOrigins(process.env.BROWSER_ALLOWED_ORIGINS)
    : parseOrigins(file.allowedOrigins);
  const allowPublicInternet = boolEnv("BROWSER_ALLOW_PUBLIC_INTERNET", file.allowPublicInternet === true);
  return {
    enabled,
    workerUrl,
    workerToken,
    allowedOrigins,
    allowPublicInternet,
    timeoutMs: intEnv("BROWSER_TIMEOUT_MS", Number.isFinite(file.timeoutMs) ? file.timeoutMs : 20000),
    maxScreenshotBytes: intEnv("BROWSER_MAX_SCREENSHOT_BYTES", Number.isFinite(file.maxScreenshotBytes) ? file.maxScreenshotBytes : 5 * 1024 * 1024),
    maxContextsPerTool: intEnv("BROWSER_MAX_CONTEXTS_PER_TOOL", Number.isFinite(file.maxContextsPerTool) ? file.maxContextsPerTool : 2),
    maxPageTextBytes: intEnv("BROWSER_MAX_PAGE_TEXT_BYTES", Number.isFinite(file.maxPageTextBytes) ? file.maxPageTextBytes : 256 * 1024),
  };
}

/** 平台自身页面 origin（仅 subject=platform 时可附加到白名单） */
export function platformOrigins() {
  const out = new Set();
  const pub = getPublicBaseUrl();
  if (pub) {
    try { out.add(new URL(pub).origin); } catch {}
  }
  out.add(`http://127.0.0.1:${CONFIG.PORT}`);
  out.add(`http://localhost:${CONFIG.PORT}`);
  return [...out];
}

/** 规范化 URL；仅 http/https 且合法 hostname，否则抛 400 */
export function assertHttpUrl(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); }
  catch { throw Object.assign(new Error("URL 无效"), { status: 400, code: "invalid_url" }); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw Object.assign(new Error("仅允许 http/https URL"), { status: 400, code: "invalid_url" });
  }
  if (!u.hostname) throw Object.assign(new Error("URL 缺少 hostname"), { status: 400, code: "invalid_url" });
  return u;
}

/** 是否为危险地址（云元数据/链路本地/环回）；支持显式白名单时仍建议拒绝元数据地址 */
export function isDangerousHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "169.254.169.254" || h === "metadata.google.internal") return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return false; // 环回由白名单决定（平台自身在 127.0.0.1）
  if (h.startsWith("fe80:")) return true;
  if (/^169\.254\./.test(h)) return true;
  return false;
}

/**
 * 校验工具目标 URL 是否可打开。
 * allowPublicInternet=false：仅放行管理员精确白名单内的 origin（平台内置截图始终走此分支）。
 * allowPublicInternet=true：公网网址直接放行，不要求在 allowedOrigins 内；但字面内网/环回/链路本地/保留 IP、
 * localhost、userinfo 一律拒绝，且非 IP 域名的真实连接由 worker 本地出站代理在连接层做全量 DNS 公网校验。
 */
export function isUrlAllowed(rawUrl, allowedOrigins, allowPublicInternet = false) {
  let u;
  try { u = assertHttpUrl(rawUrl); } catch { return false; }
  if (allowPublicInternet) {
    if (u.username || u.password) return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!h || h === "localhost" || h.endsWith(".localhost")) return false;
    if (net.isIP(h) && isPrivateIp(h)) return false;
    return true;
  }
  if (isDangerousHost(u.hostname)) return false;
  return Array.isArray(allowedOrigins) && allowedOrigins.includes(u.origin);
}

/** 审计用安全 URL 描述：只保留 origin + pathname，不记 query/hash（可能含令牌） */
export function safeUrlForAudit(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    return u.origin + u.pathname;
  } catch { return ""; }
}