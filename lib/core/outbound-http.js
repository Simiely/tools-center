// lib/core/outbound-http.js - 过渡兼容层：仅保留旧工具依赖的 isPrivateIp（零依赖）
// 平台后端已迁移为 Rust（出站安全边界见 src/outbound.rs），本文件不再是平台实现的一部分。
// 保留原因：NAS 上已部署的 link-reader 旧副本直接 import ../../lib/core/outbound-http.js 的 isPrivateIp；
// Dockerfile 会将其拷入 /app/lib/core/outbound-http.js，新部署的 link-reader 模板已自包含、不再依赖本文件。
// 旧工具全部迁移后随 lib/ 一并删除。判断规则与旧 JS 实现一致：非法输入保守拦截。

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
