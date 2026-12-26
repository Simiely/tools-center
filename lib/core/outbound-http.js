// lib/core/outbound-http.js - 统一出站 HTTP 安全边界（零依赖）
// 规则（v0.16.x 安全复审）：
//   - 仅允许 http/https；拒绝内嵌私网/环回/链路本地/保留地址（IPv4 + IPv6，含 IPv4 映射/NAT64/6to4）
//   - DNS 用 lookup(all:true) 全量解析，任一地址命中私网即拒绝
//   - 请求连接固定到已校验 IP（防 DNS rebinding），HTTPS 证书始终校验证书链
//   - 不自动跟随重定向：逐跳重新校验，拒绝 https→http 降级，最多 3 跳
//   - 响应体大小与超时均有上限；支持 HTTPS_PROXY/HTTP_PROXY（CONNECT 固定 IP，不关闭证书校验）
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";

const dnsLookup = dns.promises.lookup;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** 解析 IPv4 为 32 位无符号整数；非法返回 null */
function parseIPv4(s) {
  const m = String(s || "").match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map((x) => {
    if (x.length > 1 && x.startsWith("0")) return NaN; // 拒绝八进制/前导零歧义
    return Number(x);
  });
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/** IPv4 是否属于私网/环回/链路本地/CGNAT/组播/保留地址 */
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

/** 解析 IPv6 为 8 个 16 位整数；支持 :: 省略与末尾内嵌 IPv4；非法返回 null */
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
export function isPrivateIp(ip) {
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

function normalizeHost(u) {
  return u.hostname.replace(/^\[|\]$/g, "");
}

/** 解析并校验目标：返回 { url, host, port, addresses, pinned }；任何私网/解析失败都抛错 */
export async function resolveOutbound(rawUrl, lookup = dnsLookup) {
  let u;
  try { u = new URL(String(rawUrl || "")); } catch { throw new Error("URL 无效"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("仅支持 http/https 地址");
  const host = normalizeHost(u);
  if (!host) throw new Error("URL 缺少主机名");
  const family = net.isIP(host);
  let addresses;
  if (family) {
    addresses = [host];
  } else {
    let res;
    try { res = await lookup(host, { all: true, verbatim: true }); }
    catch { throw new Error("域名解析失败: " + host); }
    addresses = (Array.isArray(res) ? res : [res]).map((x) => (typeof x === "string" ? x : x && x.address)).filter(Boolean);
  }
  if (!addresses.length) throw new Error("域名解析无地址: " + host);
  if (addresses.some((a) => isPrivateIp(a))) throw new Error("目标地址属于内网/保留地址，已拒绝");
  // 优先 IPv4（家庭网络双栈可达性更好）
  const pinned = addresses.find((a) => net.isIP(a) === 4) || addresses[0];
  const port = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
  return { url: u, host, port, addresses, pinned };
}

/** 兼容旧接口：仅校验目标 URL 是否可出站抓取 */
export async function safeTargetUrl(rawUrl, lookup = dnsLookup) {
  try { await resolveOutbound(rawUrl, lookup); return true; } catch { return false; }
}

function proxyFor(u) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || "";
  if (noProxy) {
    const host = normalizeHost(u).toLowerCase();
    for (const raw of noProxy.split(",")) {
      const p = raw.trim().toLowerCase().replace(/^\./, "");
      if (!p) continue;
      if (p === "*" || host === p || host.endsWith("." + p)) return null;
    }
  }
  const raw = (u.protocol === "https:" ? (process.env.HTTPS_PROXY || process.env.https_proxy) : "") ||
    process.env.HTTP_PROXY || process.env.http_proxy || "";
  if (!raw) return null;
  try {
    const p = new URL(raw);
    if (p.protocol !== "http:") return null;
    return { host: p.hostname, port: p.port ? Number(p.port) : 80 };
  } catch { return null; }
}

/** 通过代理 CONNECT 到已校验 IP（代理不再解析目标域名，防 rebinding） */
function connectViaProxy(proxy, pinned, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, sock) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve(sock); };
    const req = http.request({
      host: proxy.host, port: proxy.port, method: "CONNECT",
      path: `${pinned.includes(":") ? "[" + pinned + "]" : pinned}:${port}`,
      headers: { Host: `${pinned.includes(":") ? "[" + pinned + "]" : pinned}:${port}` },
    });
    const timer = setTimeout(() => { req.destroy(); done(new Error("代理 CONNECT 超时")); }, timeoutMs);
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return done(new Error("代理 CONNECT 失败 HTTP " + res.statusCode)); }
      done(null, socket);
    });
    req.on("error", (e) => done(e));
    req.end();
  });
}

function requestOnce(resolved, opts = {}) {
  const { url: u, host, port, pinned } = resolved;
  const method = String(opts.method || "GET").toUpperCase();
  const headers = { "User-Agent": "tools-center", ...(opts.headers || {}) };
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes === undefined ? DEFAULT_MAX_BYTES : opts.maxBytes;
  const onProgress = opts.onProgress || null;
  const isHttps = u.protocol === "https:";
  const addressFamily = net.isIP(pinned) || 4;

  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let overall = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (overall) clearTimeout(overall);
      if (err) { try { req && req.destroy(); } catch {} reject(err); } else resolve(val);
    };
    const handleResponse = (res) => {
      const statusCode = res.statusCode || 0;
      if (statusCode >= 300 && statusCode < 400 && res.headers.location) {
        res.resume();
        return finish(null, { statusCode, headers: res.headers, body: Buffer.alloc(0), url: u.href });
      }
      const chunks = [];
      let received = 0;
      res.on("data", (c) => {
        received += c.length;
        if (received > maxBytes) {
          res.destroy();
          return finish(new Error(`响应体超过上限(${Math.round(maxBytes / 1024 / 1024) || 1}MB)`));
        }
        chunks.push(c);
        if (onProgress) { try { onProgress(received); } catch {} }
      });
      res.on("end", () => finish(null, { statusCode, headers: res.headers, body: Buffer.concat(chunks), url: u.href }));
      res.on("error", (e) => finish(e));
    };

    const sendDirect = () => {
      const lookupPinned = (hostname, options, cb) => {
        if (typeof options === "function") { cb = options; options = {}; }
        if (options && options.all) return cb(null, [{ address: pinned, family: addressFamily }]);
        return cb(null, pinned, addressFamily);
      };
      const reqOpts = {
        method, headers, lookup: lookupPinned, agent: false,
        ...(u.username ? { auth: `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || "")}` } : {}),
      };
      req = (isHttps ? https : http).request(u, reqOpts, handleResponse);
      req.setTimeout(timeoutMs, () => req.destroy(new Error("请求超时")));
      req.on("error", (e) => finish(e));
      req.end();
    };

    const sendViaProxy = (proxy) => {
      connectViaProxy(proxy, pinned, port, timeoutMs).then((rawSocket) => {
        if (settled) { try { rawSocket.destroy(); } catch {} return; }
        let socket = rawSocket;
        if (isHttps) {
          const servername = net.isIP(host) ? undefined : host;
          // 注意：不设 rejectUnauthorized:false，始终校验证书链与主机名（SNI=目标域名）
          socket = tls.connect({ socket: rawSocket, servername, rejectUnauthorized: true, host });
        }
        req = http.request({
          host, port, method, path: u.pathname + u.search, headers: { Host: u.host, ...headers },
          agent: false, createConnection: () => socket,
        }, handleResponse);
        req.setTimeout(timeoutMs, () => req.destroy(new Error("请求超时")));
        req.on("error", (e) => finish(e));
        req.end();
      }).catch((e) => finish(e));
    };

    overall = setTimeout(() => finish(new Error("请求超时")), timeoutMs + 1000);
    const proxy = opts.proxy === false ? null : (opts.proxy || proxyFor(u));
    if (proxy) sendViaProxy(proxy); else sendDirect();
  });
}

/**
 * 执行受控出站请求（不自动跟随重定向，本函数内部逐跳校验）。
 * @returns {Promise<{statusCode:number, headers:object, body:Buffer, url:string}>}
 */
export async function fetchOutbound(rawUrl, opts = {}) {
  const maxRedirects = opts.maxRedirects === undefined ? MAX_REDIRECTS : opts.maxRedirects;
  let currentUrl = String(rawUrl || "");
  let method = String(opts.method || "GET").toUpperCase();
  let redirects = 0;
  for (;;) {
    const resolved = await resolveOutbound(currentUrl, opts.lookup || dnsLookup);
    const res = await requestOnce(resolved, { ...opts, method });
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      if (redirects >= maxRedirects) throw new Error("重定向次数超限");
      let next;
      try { next = new URL(res.headers.location, resolved.url); } catch { throw new Error("重定向地址无效"); }
      if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error("重定向仅支持 http/https");
      if (resolved.url.protocol === "https:" && next.protocol === "http:") throw new Error("拒绝 HTTPS→HTTP 降级重定向");
      if (res.statusCode === 303) method = "GET";
      currentUrl = next.href;
      redirects += 1;
      continue;
    }
    return res;
  }
}

/** 下载为 Buffer（要求最终 HTTP 200；供 zip 链接导入） */
export async function downloadOutbound(rawUrl, opts = {}) {
  const r = await fetchOutbound(rawUrl, opts);
  if (r.statusCode !== 200) throw new Error("HTTP " + r.statusCode);
  return r;
}
