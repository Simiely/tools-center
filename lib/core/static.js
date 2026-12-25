// lib/core/static.js - 静态托管原语（type:"static" 工具）
// 职责：把 tools/<id>/site/ 下的文件以 /tool/<id>/ 暴露出来（零进程、零端口、无健康检查）。
// 特性：仅 GET/HEAD；目录 index.html；SPA 回退（无扩展名未命中 → 根 index.html）；
//       带扩展名未命中 → 404（有 404.html 则返回它）；MIME；ETag/304；Range/206；
//       路径解码后 realpath 校验不越出 site 根；禁止点文件与符号链接逃逸；HTML no-cache。
// 不注入 window.__BASE__（纯相对路径，页内用 ./app.js 引用资源即可）。
import fs from "node:fs";
import path from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml; charset=utf-8", ".csv": "text/csv; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8", ".yml": "text/yaml; charset=utf-8",
  ".wasm": "application/wasm", ".pdf": "application/pdf", ".zip": "application/zip",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4",
  ".webm": "video/webm", ".mov": "video/quicktime",
};

/** 按扩展名取 Content-Type（未知 → application/octet-stream） */
export function staticContentType(file) {
  return MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
}

/** 解析工具站点根目录（固定 <toolDir>/site，realpath 后用于越界校验） */
export function staticSiteRoot(tool) {
  try { return fs.realpathSync(path.join(tool.dir, "site")); } catch { return null; }
}

/**
 * 把请求相对路径解析为 site 内的真实文件路径。
 * @returns {{file:string|null, status:number, rel:string}}
 *   status: 200=命中文件；404=未命中；403=越界/非法
 */
export function resolveStaticFile(tool, urlPath) {
  const root = staticSiteRoot(tool);
  if (!root) return { file: null, status: 404, rel: "" };
  let raw;
  try { raw = decodeURIComponent(String(urlPath || "")); } catch { return { file: null, status: 400, rel: "" }; }
  if (raw.includes("\0") || raw.includes("\\")) return { file: null, status: 403, rel: "" };
  // 去掉前导 /，统一为 POSIX 风格相对路径
  const rel = raw.replace(/^\/+/, "");
  const trailing = rel.endsWith("/") || rel === "";
  const segs = rel.split("/").filter((s) => s.length > 0);
  // 拒绝 . / .. / 点文件（.git、.env 等）
  for (const s of segs) {
    if (s === "." || s === ".." || s.startsWith(".")) return { file: null, status: 403, rel };
  }
  const hasExt = path.posix.extname(segs[segs.length - 1] || "") !== "";
  const base = path.join(root, ...segs);

  // 判断是否落在 root 内（用 realpath 防符号链接逃逸）
  const inRoot = (p) => {
    try {
      const real = fs.realpathSync(p);
      return real === root || real.startsWith(root + path.sep) ? real : null;
    } catch { return null; }
  };
  const asFile = (p) => {
    const real = inRoot(p);
    if (!real) return null;
    try { return fs.statSync(real).isFile() ? real : null; } catch { return null; }
  };

  // 1) 目录 / 根路径 → index.html
  if (trailing) {
    const idx = asFile(path.join(base, "index.html"));
    if (idx) return { file: idx, status: 200, rel };
    const fallback = asFile(path.join(root, "index.html"));
    if (fallback) return { file: fallback, status: 200, rel };
    return { file: null, status: 404, rel };
  }
  // 2) 精确文件（或目录 index.html）
  const exact = asFile(base);
  if (exact) return { file: exact, status: 200, rel };
  const dirIdx = asFile(path.join(base, "index.html"));
  if (dirIdx) return { file: dirIdx, status: 200, rel };
  // 3) 无扩展名 → SPA 回退到根 index.html
  if (!hasExt) {
    const fallback = asFile(path.join(root, "index.html"));
    if (fallback) return { file: fallback, status: 200, rel };
  }
  // 4) 带扩展名缺失 → 404（有自定义 404.html 一并返回给调用方）
  return { file: null, status: 404, rel };
}

/** 解析单段 Range（bytes=start-end / bytes=start- / bytes=-suffix）；返回 null=无/多段忽略，{invalid:true}=416 */
function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return { invalid: true };
  let start, end;
  if (m[1] === "" && m[2] === "") return { invalid: true };
  if (m[1] === "") { // 后缀范围：最后 N 字节
    const n = parseInt(m[2], 10);
    if (!Number.isFinite(n) || n <= 0) return { invalid: true };
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === "" ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return { invalid: true };
  return { start, end };
}

/**
 * 处理 /tool/<id>/... 的静态请求（由 proxy.js 调用）。
 * @param {object} req
 * @param {object} res
 * @param {object} tool ToolSpec（type:"static"）
 * @param {URL} url 已解析的请求 URL
 */
export function serveStatic(req, res, tool, url) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "application/json; charset=utf-8", Allow: "GET, HEAD", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: false, error: "method not allowed" }));
  }
  const base = `/tool/${encodeURIComponent(tool.id)}/`;
  const rawPath = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : url.pathname.replace(/^\/tool\/[^/]+\/?/, "");
  const hit = resolveStaticFile(tool, rawPath);
  if (hit.status === 400) {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: false, error: "bad request path" }));
  }
  if (hit.status === 403) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: false, error: "forbidden" }));
  }
  let file = hit.file;
  let status = 200;
  if (!file) {
    status = 404;
    // 自定义 404 页面（可选）
    const root = staticSiteRoot(tool);
    if (root) {
      try {
        const f = path.join(root, "404.html");
        const real = fs.realpathSync(f);
        if ((real === root || real.startsWith(root + path.sep)) && fs.statSync(real).isFile()) file = real;
      } catch {}
    }
    if (!file) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ ok: false, error: "not found" }));
    }
  }
  let st;
  try { st = fs.statSync(file); } catch {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: false, error: "not found" }));
  }
  const isHtml = path.extname(file).toLowerCase() === ".html" || path.extname(file).toLowerCase() === ".htm";
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const lastMod = st.mtime.toUTCString();
  const headers = {
    "Content-Type": staticContentType(file),
    "Cache-Control": isHtml ? "no-cache" : "public, max-age=0, must-revalidate",
    "ETag": etag,
    "Last-Modified": lastMod,
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  };
  // 条件请求：If-None-Match 优先，其次 If-Modified-Since（仅 200 路径）
  if (status === 200) {
    const inm = req.headers["if-none-match"];
    if (inm && String(inm).split(",").map((s) => s.trim()).includes(etag)) {
      res.writeHead(304, { ETag: etag, "Last-Modified": lastMod, "Cache-Control": headers["Cache-Control"] });
      return res.end();
    }
    const ims = req.headers["if-modified-since"];
    if (ims) {
      const t = Date.parse(ims);
      if (Number.isFinite(t) && Math.floor(st.mtimeMs / 1000) * 1000 <= t) {
        res.writeHead(304, { ETag: etag, "Last-Modified": lastMod, "Cache-Control": headers["Cache-Control"] });
        return res.end();
      }
    }
  }
  // Range 只对 200 正常文件生效；自定义 404 页不参与 Range（避免 404 带 Content-Range/206）
  const range = status === 200 ? parseRange(req.headers.range, st.size) : null;
  if (range && range.invalid) {
    res.writeHead(416, { "Content-Type": "application/json; charset=utf-8", "Content-Range": `bytes */${st.size}`, "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ ok: false, error: "range not satisfiable" }));
  }
  let bodyStart = 0, bodyEnd = st.size - 1;
  if (range) {
    bodyStart = range.start; bodyEnd = range.end;
    status = 206;
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${st.size}`;
  }
  const len = st.size === 0 ? 0 : bodyEnd - bodyStart + 1;
  headers["Content-Length"] = len;
  res.writeHead(status, headers);
  if (req.method === "HEAD" || len === 0) return res.end();
  const stream = fs.createReadStream(file, { start: bodyStart, end: bodyEnd });
  stream.on("error", () => { try { res.destroy(); } catch {} });
  stream.pipe(res);
}