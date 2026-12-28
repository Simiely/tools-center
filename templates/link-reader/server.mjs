// templates/link-reader/server.mjs - 链接深读（公网网页正文读取）工具
// 只通过平台 broker 的受控浏览器读取网页（browser:read），自身不发起任何目标站请求。
// 出站网络边界由 broker + browser-worker 本地出站代理统一把关：公网直访，内网/本机/保留地址拒绝。
import http from "node:http";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { isPrivateIp } from "../../lib/core/outbound-http.js";

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>链接深读 link-reader</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;margin:0;padding:24px;background:#111;color:#eee;max-width:860px;margin-inline:auto}
h1{font-size:20px;font-weight:600}p{color:#aaa;font-size:13px;line-height:1.6}
form{display:flex;gap:8px;margin:16px 0}input{flex:1;padding:10px 12px;border-radius:8px;border:1px solid #333;background:#1c1c1e;color:#eee;font-size:14px}
button{padding:10px 16px;border:0;border-radius:8px;background:#0a84ff;color:#fff;font-size:14px;cursor:pointer;min-height:44px}
pre{white-space:pre-wrap;word-break:break-word;background:#1c1c1e;padding:14px;border-radius:10px;font-size:13px;line-height:1.6;color:#ddd;max-height:70vh;overflow:auto}
</style></head><body>
<h1>🔗 链接深读（link-reader）</h1>
<p>通过平台受控浏览器读取公开网页正文；公网直访、内网/本机地址拒绝。接口：<code>GET /tool/link-reader/read?url=...</code>（参数：<code>url</code> 必填，<code>max</code> 最大字符数默认 8000/上限 20000，<code>settle</code> 渲染等待毫秒 0–3000 默认 600）。</p>
<form id="f"><input id="u" type="url" placeholder="https://example.com/article" required><button type="submit">读取</button></form>
<pre id="out">输入公开网页链接后点击读取。</pre>
<script>document.getElementById("f").onsubmit=async(e)=>{e.preventDefault();const out=document.getElementById("out");out.textContent="读取中…";try{const r=await fetch("read?url="+encodeURIComponent(document.getElementById("u").value));const j=await r.json();out.textContent=j.ok?(j.title+"\\n"+j.url+"\\n\\n"+j.text+(j.truncated?"\\n…（已截断）":"")):JSON.stringify(j,null,2);}catch(err){out.textContent=String(err);}};</script>
</body></html>`;

function sendJson(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(s);
}

function validateTarget(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > 2048) return { error: "请提供有效的 url 参数（不超过 2048 字符）", status: 400, code: "invalid_url" };
  let u;
  try { u = new URL(s); } catch { return { error: "url 不是合法 URL", status: 400, code: "invalid_url" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "仅支持 http/https 链接", status: 400, code: "invalid_scheme" };
  if (u.username || u.password) return { error: "不支持带账号密码的 URL", status: 400, code: "invalid_url" };
  const bare = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare.endsWith(".localhost")) return { error: "禁止访问本机地址", status: 400, code: "origin_denied" };
  if (net.isIP(bare) && isPrivateIp(bare)) return { error: "禁止直接访问内网/保留 IP 字面地址", status: 400, code: "origin_denied" };
  return { url: u.href };
}

async function defaultBrowserFactory() {
  const base = String(process.env.CAP_BROKER_URL || "").replace(/\/+$/, "");
  const token = String(process.env.CAP_TOKEN || "");
  if (!base || !token) throw Object.assign(new Error("能力运行时未注入（缺少 CAP_BROKER_URL / CAP_TOKEN）"), { status: 503, code: "browser_unavailable" });
  async function call(action, params = {}) {
    const r = await fetch(base + "/browser/action", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...params }),
      signal: AbortSignal.timeout(45000),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !j.ok) {
      throw Object.assign(new Error((j && (j.error || j.message)) || `能力调用失败（HTTP ${r.status}）`), {
        code: (j && j.code) || "broker_error", status: r.status,
      });
    }
    return j.result;
  }
  return {
    open: (url) => call("open", { url }),
    text: (pageId) => call("text", { pageId }),
    close: (pageId) => call("close", { pageId }),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mapError(e) {
  const code = String(e && e.code || "");
  const msg = String(e && e.message || e || "读取失败");
  if (code === "invalid_url") return { status: 400, code, error: msg };
  if (code === "scope_denied") return { status: 403, code, error: "link-reader 未获得 browser:read 授权（需管理员按当前 revision 授权后重启工具）" };
  // URL 目标策略拒绝用 400（非 403）：调用方 service-hub 会把 401/403 包装成「重发令牌」，400 能原样透出 origin_denied 原因且不自动重试
  if (code === "origin_denied") return { status: 400, code, error: msg || "目标地址被浏览器安全策略拒绝" };
  if (code === "browser_disabled" || code === "browser_unavailable" || (e && e.status === 503)) return { status: 503, code: code || "browser_unavailable", error: msg };
  if (code === "too_many_pages" || (e && e.status === 429)) return { status: 429, code: "too_many_pages", error: "浏览器页面数已达上限，请稍后再试" };
  if (code === "browser_timeout" || (e && (e.name === "TimeoutError" || e.name === "AbortError")) || /超时|timeout/i.test(msg)) {
    return { status: 504, code: "timeout", error: "页面加载或读取超时" };
  }
  return { status: 502, code: code || "read_failed", error: msg };
}

export function createLinkReaderServer({ browserFactory = defaultBrowserFactory, maxActive = 1, maxQueued = 6 } = {}) {
  let active = 0;
  let queued = 0;

  return http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/health") return sendJson(res, 200, { ok: true, tool: "link-reader" });
    if (u.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(PAGE_HTML);
    }
    if (u.pathname !== "/read") return sendJson(res, 404, { ok: false, code: "not_found", error: "接口不存在" });
    if (req.method !== "GET" && req.method !== "POST") return sendJson(res, 405, { ok: false, code: "method_not_allowed", error: "仅支持 GET" });

    const target = validateTarget(u.searchParams.get("url"));
    if (target.error) return sendJson(res, target.status, { ok: false, code: target.code, error: target.error });
    const maxChars = Math.max(50, Math.min(20000, parseInt(u.searchParams.get("max") || "8000", 10) || 8000));
    const settleMs = Math.max(0, Math.min(3000, parseInt(u.searchParams.get("settle") || "600", 10) || 0));

    if (active >= maxActive && queued >= maxQueued) {
      return sendJson(res, 429, { ok: false, code: "busy", error: "当前深读请求排队已满，请稍后重试" });
    }
    active++;
    try {
      const browser = await browserFactory();
      let pageId = "";
      try {
        const page = await browser.open(target.url);
        pageId = String(page.pageId || "");
        if (!pageId) throw new Error("浏览器未返回 pageId");
        if (settleMs > 0) await sleep(settleMs);
        const t = await browser.text(pageId);
        const raw = String(t && t.text || "");
        const text = raw.length > maxChars ? raw.slice(0, maxChars) : raw;
        const finalUrl = String((t && t.url) || page.url || target.url);
        return sendJson(res, 200, {
          ok: true,
          title: String(page.title || ""),
          url: finalUrl,
          requestedUrl: target.url,
          origin: page.origin || "",
          text,
          chars: text.length,
          truncated: !!(t && t.truncated) || raw.length > maxChars,
          fetchedAt: new Date().toISOString(),
        });
      } catch (e) {
        const m = mapError(e);
        return sendJson(res, m.status, { ok: false, code: m.code, error: m.error, requestedUrl: target.url });
      } finally {
        if (pageId) { try { await browser.close(pageId); } catch {} }
      }
    } finally {
      active--;
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = parseInt(process.argv[2] || process.env.PORT || "8150", 10);
  createLinkReaderServer().listen(port, "127.0.0.1", () => {
    console.log(`link-reader listening on 127.0.0.1:${port}`);
  });
}
