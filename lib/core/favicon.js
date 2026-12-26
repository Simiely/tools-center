// lib/core/favicon.js - 网站图标抓取(v0.12.6:添加 link 快捷方式时自动抓取目标站 favicon)
// 零依赖：统一走 lib/core/outbound-http.js 的出站安全边界（私网拦截、DNS 全解析、固定 IP、逐跳重定向校验、大小/超时上限）。
// 不阻塞创建——抓不到返回 null，前端静默降级。
import { URL } from "node:url";
import { isPrivateIp, safeTargetUrl, fetchOutbound } from "./outbound-http.js";

const TIMEOUT_MS = 4000;
const MAX_BODY = 256 * 1024; // 只读 HTML 头 256KB(防大页面拖慢)

export { isPrivateIp, safeTargetUrl };

/** 从 HTML 提取 favicon 绝对 URL(纯函数,可单测)。
 *  匹配顺序:rel="icon" / shortcut icon / apple-touch-icon;取第一个命中。
 *  相对路径(href="/favicon.ico"、"favicon.ico")按 baseUrl 拼成绝对 URL。
 *  @param {string} html 目标站首页 HTML
 *  @param {string} baseUrl 目标站 URL(如 https://example.com:8443)
 *  @returns {string|null} 绝对 favicon URL 或 null */
export function extractFaviconUrl(html, baseUrl) {
  if (!html) return null;
  const base = safeBase(baseUrl);
  if (!base) return null;
  const re = /<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]*>/gi;
  const m = html.match(re);
  for (const tag of m || []) {
    const href = tag.match(/href\s*=\s*["']([^"']+)["']/i);
    if (href && href[1]) {
      try { return new URL(href[1], base).href; } catch { /* 忽略坏 URL,继续 */ }
    }
  }
  return null;
}

/** 解析目标 URL 的 origin 作为抓取基准;非法输入返回 null */
export function safeBase(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch { return null; }
}

/** 抓取目标站 favicon:① 首页 HTML 解析 <link rel="icon">;② 兜底 /favicon.ico(HEAD 校验存在)。
 *  SSRF 防护统一由 outbound-http 完成：目标私网/保留地址、重定向降级、超限响应都会被拒绝。
 *  @param {string} targetUrl link 型工具的跳转目标
 *  @returns {Promise<string|null>} 可用的 favicon 绝对 URL;失败/被拦截返回 null(不抛错) */
export async function fetchFavicon(targetUrl) {
  const base = safeBase(targetUrl);
  if (!base) return null;
  if (!(await safeTargetUrl(targetUrl))) return null;
  // ① 首页 HTML → 解析 link rel=icon
  try {
    const r = await fetchOutbound(base + "/", { timeoutMs: TIMEOUT_MS, maxBytes: MAX_BODY });
    if (r.statusCode >= 200 && r.statusCode < 300) {
      const ct = String(r.headers["content-type"] || "");
      if (ct.includes("html") || !ct) {
        const html = r.body.toString("utf8").slice(0, MAX_BODY);
        const icon = extractFaviconUrl(html, base);
        if (icon) return icon;
      }
    }
  } catch { /* 超时/网络失败/超限 → 走兜底 */ }

  // ② 兜底:根 /favicon.ico 存在性 HEAD
  try {
    const r = await fetchOutbound(base + "/favicon.ico", { method: "HEAD", timeoutMs: TIMEOUT_MS, maxBytes: 0 });
    if (r.statusCode >= 200 && r.statusCode < 300 && /^image\//.test(String(r.headers["content-type"] || ""))) {
      return base + "/favicon.ico";
    }
  } catch {}
  return null;
}
