// templates/link-reader/server.mjs - 链接深读（公网网页正文读取）工具
// 只通过平台 broker 的受控浏览器读取网页（browser:read），自身不发起任何目标站请求。
// 出站网络边界由 broker + browser-worker 本地出站代理统一把关：公网直访，内网/本机/保留地址拒绝。
// 单文件自包含：不依赖平台内部 lib/ 目录（私网 IP 判断内联在下方），可独立部署。
import http from "node:http";
import net from "node:net";
import { pathToFileURL } from "node:url";

function parseIPv4(s) {
  const m = String(s || "").match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map((x) => (x.length > 1 && x.startsWith("0") ? NaN : Number(x)));
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isPrivateV4(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return true;
  const a = (n >>> 24) & 255, b = (n >>> 16) & 255, c = (n >>> 8) & 255;
  if (a === 0) return true;                                  // 0.0.0.0/8
  if (a === 10) return true;                                 // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;         // 100.64.0.0/10 CGNAT
  if (a === 127) return true;                                // 127.0.0.0/8
  if (a === 169 && b === 254) return true;                   // 169.254.0.0/16 链路本地/云 metadata
  if (a === 172 && b >= 16 && b <= 31) return true;          // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 / 192.0.2.0/24
  if (a === 192 && b === 88 && c === 99) return true;        // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true;                   // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true;      // 198.18.0.0/15 基准测试
  if (a === 198 && b === 51 && c === 100) return true;       // 198.51.100.0/24 文档
  if (a === 203 && b === 0 && c === 113) return true;        // 203.0.113.0/24 文档
  if (a >= 224) return true;                                 // 224/4 组播 + 240/4 保留 + 广播
  return false;
}

function parseIPv6(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^\[|\]$/g, "").split("%")[0];
  if (!s.includes(":")) return null;
  const lastColon = s.lastIndexOf(":");
  if (lastColon >= 0 && s.slice(lastColon + 1).includes(".")) {
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    s = s.slice(0, lastColon + 1) + ((v4 >>> 16) & 0xffff).toString(16) + ":" + (v4 & 0xffff).toString(16);
  }
  let head, tail;
  if (s.includes("::")) {
    const idx = s.indexOf("::");
    if (s.indexOf("::", idx + 2) !== -1) return null;
    head = s.slice(0, idx) ? s.slice(0, idx).split(":") : [];
    tail = s.slice(idx + 2) ? s.slice(idx + 2).split(":") : [];
  } else {
    head = s.split(":");
    tail = [];
  }
  const need = 8 - head.length - tail.length;
  if (need < 0) return null;
  const all = [...head, ...Array(need).fill("0"), ...tail];
  if (all.length !== 8) return null;
  const out = [];
  for (const h of all) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    out.push(parseInt(h, 16));
  }
  return out;
}

/** 判断 IP 字符串是否为私网/环回/链路本地/保留地址；非法输入保守拦截 */
function isPrivateIp(ip) {
  const s = String(ip || "").trim().replace(/^\[|\]$/g, "");
  if (!s) return true;
  if (!s.includes(":")) {
    const v4 = parseIPv4(s);
    return v4 === null ? true : isPrivateV4(v4);
  }
  const h = parseIPv6(s);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
  if (h.every((x) => x === 0)) return true;                       // ::
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) return true; // ::1
  // IPv4 映射 ::ffff:0:0/96
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isPrivateV4(((h6 << 16) | h7) >>> 0);
  }
  // IPv4 兼容 ::/96（已废弃但可能被滥用）
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isPrivateV4(((h6 << 16) | h7) >>> 0);
  }
  // NAT64 64:ff9b::/96（内嵌 IPv4）；本地 NAT64 64:ff9b:1::/48 直接拦截
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isPrivateV4(((h6 << 16) | h7) >>> 0);
  }
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 1) return true;
  if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // 100::/64 discard
  if (h0 === 0x2001 && h1 === 0x0db8) return true;                  // 文档 2001:db8::/32
  if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0) return true;      // 基准测试 2001:2::/48
  if (h0 === 0x2001 && h1 === 0x0000) return true;                  // Teredo 2001::/32
  if (h0 === 0x2002) return isPrivateV4(((h1 << 16) | h2) >>> 0);   // 6to4 内嵌 IPv4
  if ((h0 & 0xffc0) === 0xfe80) return true;                        // 链路本地 fe80::/10
  if ((h0 & 0xffc0) === 0xfec0) return true;                        // 站点本地 fec0::/10（已废弃）
  if ((h0 & 0xfe00) === 0xfc00) return true;                        // ULA fc00::/7
  if ((h0 & 0xff00) === 0xff00) return true;                        // 组播 ff00::/8
  return false;
}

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
