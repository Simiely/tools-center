// lib/core/deploy.js - 唯一部署事务内核（zip 导入 / 在线导入 / AI 接口共用）
// 职责：校验路径与文件 → 暂存 → 保留数据文件(dataFiles/通用规则) → 原子替换 → 重扫 → 启动/等待健康。
// 也被 lib/core/ai-tools.js 的 deploy_tool / update_tool_files / read_tool_file 使用。
// 注意：zipToTool 的对外行为（降级 409、升级信息、数据保留）由本模块保持。
import fs from "node:fs";
import path from "node:path";
import { CONFIG, DIRS } from "./config.js";
import { scanTools, getTool, listTools, getByPort, validateManifest } from "./registry.js";
import { restoreTool } from "./lifecycle.js";
import * as manager from "./manager.js";
import { publicTool } from "./tool-view.js";
import { classifyDirFiles } from "./data-classify.js";
import { unzipAsync, findManifest, checkZipBuffer } from "./upload.js";

const MAX_DEPLOY_FILES = 500;
const MAX_DEPLOY_BYTES = 20 * 1024 * 1024; // 单次 AI 部署总文本体积上限 20MB
const MAX_READ_BYTES = 512 * 1024;

export function compareVersion(a, b) {
  const pa = String(a).replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/** 校验并规范化相对路径（拒绝绝对路径、..、空段、NUL） */
export function safeRelPath(p) {
  if (typeof p !== "string") throw new Error("文件路径需为字符串");
  const s = p.trim();
  if (!s) throw new Error("文件路径不能为空");
  if (s.includes("\0") || s.includes("\\") || s.startsWith("/") || /^[a-zA-Z]:/.test(s)) {
    throw new Error(`非法文件路径: ${p}`);
  }
  const segs = s.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") throw new Error(`非法文件路径: ${p}`);
  }
  return segs.join("/");
}

function findDeclFile(dir) {
  for (const n of ["manifest.json", "tool.json"]) {
    const f = path.join(dir, n);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function readDecl(dir) {
  const f = findDeclFile(dir);
  if (!f) return null;
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; }
}

function newToolPort() {
  for (let p = CONFIG.TOOL_PORT_MIN; p <= CONFIG.TOOL_PORT_MAX; p++) {
    if (!getByPort(p)) return p;
  }
  throw new Error(`工具端口段(${CONFIG.TOOL_PORT_MIN}-${CONFIG.TOOL_PORT_MAX})已满`);
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 轮询 app 工具健康检查（无 health 声明的 app 只等 300ms 视为启动） */
export async function waitHealthy(tool, timeoutMs = 8000) {
  if (!tool || tool.type !== "app") return true;
  if (!tool.health) { await sleep(300); return true; }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${tool.port}${tool.health}`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

/** 覆盖前快照：把旧工具的程序文件（非数据/垃圾/依赖）复制到 data/backups/pre-overwrite/<id>-<ts>/ */
function snapshotProgramFiles(target, oldDataFiles, id) {
  try {
    const cls = classifyDirFiles(target, oldDataFiles);
    const skip = new Set([...cls.data.map((x) => x.rel), ...cls.junk.map((x) => x.rel)]);
    const dest = path.join(DIRS.data, "backups", "pre-overwrite", `${id}-${Date.now().toString(36)}`);
    const walk = (cur, rel) => {
      for (const name of fs.readdirSync(cur)) {
        if (name === "node_modules" || name === ".git") continue;
        const full = path.join(cur, name);
        const relPath = rel ? rel + "/" + name : name;
        let st; try { st = fs.statSync(full); } catch { continue; }
        if (st.isDirectory()) { walk(full, relPath); continue; }
        if (!st.isFile() || skip.has(relPath)) continue;
        const dst = path.join(dest, relPath);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try { fs.copyFileSync(full, dst); } catch {}
      }
    };
    walk(target, "");
    return dest;
  } catch { return null; }
}

/**
 * 部署核心事务：把 stagedDir（已含声明文件）安装为 tools/<id>/。
 * - 旧工具为 app 时先停进程（避免 Windows 目录占用）
 * - 旧数据文件按旧声明的 dataFiles + 通用规则暂存并在替换后还原（升级不清数据）
 * - opts.snapshot=true 时覆盖前快照程序文件（AI 覆盖用）
 * - 安装后 restoreTool → scanTools → app 自动 restart + 等健康
 * @returns {{created:boolean, tool:object, healthy:boolean|null}}
 */
export async function installStagedTool({ id, stagedDir, opts = {} }) {
  const target = path.join(DIRS.tools, id);
  const oldDecl = fs.existsSync(target) ? readDecl(target) : null;
  const existed = !!(oldDecl || fs.existsSync(target));
  const oldDataFiles = Array.isArray(oldDecl && oldDecl.dataFiles) ? oldDecl.dataFiles : [];
  const oldTool = getTool(id);
  if (existed && oldTool && oldTool.type === "app") {
    try { await manager.stop(oldTool); } catch {}
  }
  // 暂存旧数据文件
  let stash = null;
  if (existed && fs.existsSync(target)) {
    try {
      const cls = classifyDirFiles(target, oldDataFiles);
      if (cls.data.length) {
        stash = path.join(DIRS.data, ".stash-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6));
        fs.mkdirSync(stash, { recursive: true });
        for (const f of cls.data) {
          const src = path.join(target, ...f.rel.split("/"));
          const dst = path.join(stash, f.rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          try { fs.copyFileSync(src, dst); } catch {}
        }
      }
    } catch { /* 暂存失败不阻塞（与旧行为一致） */ }
  }
  let snapshot = null;
  if (opts.snapshot && existed && fs.existsSync(target)) snapshot = snapshotProgramFiles(target, oldDataFiles, id);
  // 替换
  fs.mkdirSync(DIRS.tools, { recursive: true });
  if (existed) { try { fs.rmSync(target, { recursive: true, force: true }); } catch {} }
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(stagedDir, target, { recursive: true });
  // 还原数据
  if (stash) {
    try {
      const copyAll = (cur, rel) => {
        for (const n of fs.readdirSync(cur)) {
          const full = path.join(cur, n);
          const relPath = rel ? rel + "/" + n : n;
          const st = fs.statSync(full);
          if (st.isDirectory()) { copyAll(full, relPath); continue; }
          const dst = path.join(target, relPath);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          try { fs.copyFileSync(full, dst); } catch {}
        }
      };
      copyAll(stash, "");
    } catch {}
    try { fs.rmSync(stash, { recursive: true, force: true }); } catch {}
  }
  restoreTool(id);
  scanTools();
  const t = getTool(id);
  if (!t || !t.valid) {
    const e = new Error("工具配置无效: " + (t ? t.error : "未知"));
    e.code = 400;
    throw e;
  }
  let healthy = null;
  if (t.type === "app") {
    try { await manager.restart(t); } catch {}
    healthy = await waitHealthy(t);
  }
  manager.sync();
  return { created: !existed, tool: t, healthy, snapshot };
}

/**
 * 纯 zip 零输入：解压 → 读 tool.json/manifest.json → 校验 → 创建/覆盖工具 → 启动。
 * （原 lib/routes/tools-import.js 的 zipToTool 迁入此处，与 AI 部署共用唯一事务内核）
 * @returns {{code:number, body:object}}
 */
export async function deployFromZip(data, filename = "tool.zip", opts = {}) {
  checkZipBuffer(data);
  const tmp = path.join(DIRS.data, ".tmp-import-" + Date.now().toString(36));
  fs.mkdirSync(tmp, { recursive: true });
  const zipPath = path.join(tmp, "upload.zip");
  try {
    fs.writeFileSync(zipPath, data || Buffer.alloc(0));
    await unzipAsync(zipPath, tmp);
    const { manifestPath, toolRoot } = findManifest(tmp);
    if (!manifestPath) return { code: 400, body: { ok: false, error: "zip 内未找到 tool.json / manifest.json,无法自动创建" } };
    let spec;
    try { spec = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
    catch { return { code: 400, body: { ok: false, error: "tool.json 解析失败" } }; }
    const check = validateManifest(spec);
    if (!check.ok) return { code: 400, body: { ok: false, error: "tool.json 无效: " + check.errors.join("; ") } };
    const zipBase = (filename || "tool").replace(/\.zip$/i, "");
    const id = String(spec.id || zipBase || "tool").toLowerCase().replace(/[^a-z0-9-]/g, "-");
    if (!/^[a-z0-9-]+$/.test(id)) return { code: 400, body: { ok: false, error: "工具 id 无效: " + id } };
    const target = path.join(DIRS.tools, id);
    const oldDecl = fs.existsSync(target) ? readDecl(target) : null;
    const existed = !!(oldDecl || fs.existsSync(target));
    // static 型预检：解压内容需带 site/index.html
    if (spec.type === "static" && !fs.existsSync(path.join(toolRoot, "site", "index.html"))) {
      return { code: 400, body: { ok: false, error: "static 型 zip 需包含 site/index.html" } };
    }
    const oldVersion = oldDecl ? String(oldDecl.version || "").trim() : "";
    let upgrade;
    if (existed) {
      const newVersion = String(spec.version || "").trim();
      if (oldVersion && newVersion) {
        const c = compareVersion(newVersion, oldVersion);
        upgrade = { from: oldVersion, to: newVersion, direction: c > 0 ? "up" : c < 0 ? "down" : "same" };
      } else upgrade = { from: oldVersion, to: newVersion, direction: "unknown" };
    }
    if (existed && upgrade && upgrade.direction === "down" && !opts.confirm) {
      return { code: 409, body: { ok: false, error: "检测到版本回退,需确认后继续", needConfirm: true, upgrade } };
    }
    const r = await installStagedTool({ id, stagedDir: toolRoot });
    return { code: 201, body: { ok: true, created: r.created, tool: publicTool(r.tool), ...(upgrade ? { upgrade } : {}) } };
  } catch (e) {
    return { code: 400, body: { ok: false, error: e.message } };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/** 给用户点击的浏览器 URL（baseUrl 来自 PUBLIC_BASE_URL 或请求 Host；必须不是容器名） */
export function toolPublicUrl(tool, baseUrl) {
  if (tool.type === "link") return tool.url || "";
  const b = String(baseUrl || "").replace(/\/+$/, "");
  return `${b}/tool/${tool.id}/`;
}

function normalizeFileList(files) {
  if (!Array.isArray(files)) throw new Error("files 需为数组 [{path, content}]");
  if (files.length > MAX_DEPLOY_FILES) throw new Error(`文件数超限(>${MAX_DEPLOY_FILES})`);
  let total = 0;
  const out = [];
  for (const f of files) {
    if (!f || typeof f !== "object") throw new Error("files 每项需为 {path, content}");
    const rel = safeRelPath(f.path);
    if (typeof f.content !== "string") throw new Error(`文件内容需为字符串: ${rel}`);
    const buf = f.encoding === "base64" ? Buffer.from(f.content, "base64") : Buffer.from(f.content, "utf8");
    total += buf.length;
    if (total > MAX_DEPLOY_BYTES) throw new Error(`部署文件总大小超限(>${Math.round(MAX_DEPLOY_BYTES / 1024 / 1024)}MB)`);
    out.push({ rel, buf });
  }
  return out;
}

function writeFilesUnder(root, files) {
  for (const { rel, buf } of files) {
    const dst = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, buf);
  }
}

/**
 * AI 的 deploy_tool：创建（或 overwrite:true 覆盖）工具。
 * - static: files 相对站点根（放 tools/<id>/site/），必须包含 index.html
 * - app: files 相对工具根（如 server.mjs）；自动分配端口（覆盖时保留旧端口），自动生成 tool.json
 * - link: 仅需 url
 */
export async function deployAiTool(args = {}, ctx = {}) {
  const id = String(args.id || "").trim();
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error("id 需为 [a-z0-9-] 且非空");
  const type = args.type === undefined ? "static" : String(args.type);
  if (!["static", "app", "link"].includes(type)) throw new Error("type 仅支持 static / app / link");
  const target = path.join(DIRS.tools, id);
  const existed = fs.existsSync(target);
  if (existed && args.overwrite !== true) {
    throw new Error(`工具已存在: ${id}（覆盖请传 overwrite:true，覆盖前会自动快照旧程序文件）`);
  }
  const oldDecl = existed ? readDecl(target) : null;
  const name = String(args.name || (oldDecl && oldDecl.name) || id).trim();
  const desc = args.desc !== undefined ? String(args.desc) : String((oldDecl && oldDecl.desc) || "");
  const group = String(args.group || (oldDecl && oldDecl.group) || "工具");
  const icon = String(args.icon || (oldDecl && oldDecl.icon) || (type === "static" ? "🌐" : type === "app" ? "⚙️" : "🔗"));
  const staging = path.join(DIRS.data, ".tmp-deploy-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6));
  fs.mkdirSync(staging, { recursive: true });
  try {
    let spec;
    let declName = "tool.json";
    let fileCount = 0;
    if (type === "static") {
      const files = normalizeFileList(args.files);
      if (!files.some((f) => f.rel === "index.html")) throw new Error("static 型 files 必须包含站点根 index.html");
      writeFilesUnder(path.join(staging, "site"), files);
      fileCount = files.length;
      spec = { id, name, desc, group, icon, type: "static" };
    } else if (type === "app") {
      const files = normalizeFileList(args.files);
      const entry = safeRelPath(args.entry || "server.mjs");
      if (!files.some((f) => f.rel === entry)) throw new Error(`app 型 files 必须包含入口文件 ${entry}`);
      writeFilesUnder(staging, files);
      fileCount = files.length;
      // 覆盖时保留旧端口（保持访问地址不变），新工具自动分配
      const port = (oldDecl && Number.isInteger(oldDecl.port)) ? oldDecl.port : newToolPort();
      const health = String(args.health || (oldDecl && oldDecl.health) || "/health");
      // V2 manifest（不带 type，避免被当成 V1 而丢掉 capabilities/env/dataFiles）
      spec = existed && oldDecl ? { ...oldDecl } : {};
      delete spec.type; delete spec.cmd; delete spec.url;
      Object.assign(spec, { id, name, desc, group, icon, runtime: "node", entry, port, health });
      if (!Array.isArray(spec.dataFiles)) spec.dataFiles = ["data/**"];
      declName = "manifest.json";
    } else {
      const url = String(args.url || (oldDecl && oldDecl.url) || "").trim();
      if (!/^https?:\/\//.test(url)) throw new Error("link 型需提供 http(s):// 开头的 url");
      spec = { id, name, desc, group, icon, type: "link", url };
    }
    fs.writeFileSync(path.join(staging, declName), JSON.stringify(spec, null, 2) + "\n", "utf8");
    const r = await installStagedTool({ id, stagedDir: staging, opts: { snapshot: existed && args.overwrite === true } });
    return {
      ok: true,
      created: r.created,
      id,
      type: r.tool.type,
      name: r.tool.name,
      url: toolPublicUrl(r.tool, ctx.baseUrl),
      healthy: r.healthy,
      files: fileCount,
      ...(r.snapshot ? { snapshot: path.relative(DIRS.data, r.snapshot) } : {}),
    };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
  }
}

/** AI 的 update_tool_files：增量增/改/删文件（static 即时生效；app 自动重启并等健康） */
export async function updateToolFiles(args = {}) {
  const id = String(args.id || "").trim();
  const t = getTool(id);
  if (!t) throw new Error("工具不存在: " + id);
  if (t.type === "link") throw new Error("link 型不支持更新文件");
  const put = args.put === undefined ? [] : args.put;
  const remove = args.remove === undefined ? [] : args.remove;
  if (!Array.isArray(put) || !Array.isArray(remove)) throw new Error("put/remove 需为数组");
  if (!put.length && !remove.length) throw new Error("put 与 remove 至少提供一项");
  const isStatic = t.type === "static";
  const root = isStatic ? path.join(t.dir, "site") : t.dir;
  const files = normalizeFileList(put);
  if (!isStatic) {
    for (const f of files) {
      if (f.rel === "tool.json" || f.rel === "manifest.json") throw new Error("不允许通过 update_tool_files 修改声明文件(tool.json/manifest.json)");
    }
  }
  // 写入
  writeFilesUnder(root, files);
  // 删除
  const removed = [];
  for (const p of remove) {
    const rel = safeRelPath(p);
    if (!isStatic && (rel === "tool.json" || rel === "manifest.json")) throw new Error("不允许删除声明文件");
    const f = path.join(root, ...rel.split("/"));
    if (!fs.existsSync(f)) continue;
    const st = fs.statSync(f);
    if (!st.isFile()) throw new Error("remove 只接受文件: " + rel);
    fs.unlinkSync(f);
    removed.push(rel);
  }
  scanTools();
  const nt = getTool(id);
  if (!nt || !nt.valid) throw new Error("更新后工具配置无效: " + (nt ? nt.error : "未知"));
  let healthy = null;
  if (nt.type === "app") {
    try { await manager.restart(nt); } catch {}
    healthy = await waitHealthy(nt);
  }
  manager.sync();
  return { ok: true, id, type: nt.type, written: files.map((f) => f.rel), removed, healthy, url: toolPublicUrl(nt, args.baseUrl) };
}

/** AI 的 read_tool_file：读取 static 站点或 app 工具目录里的文本/二进制文件 */
export function readToolFile(args = {}) {
  const id = String(args.id || "").trim();
  const t = getTool(id);
  if (!t) throw new Error("工具不存在: " + id);
  if (t.type === "link") throw new Error("link 型没有文件");
  const rel = safeRelPath(args.path);
  const root = t.type === "static" ? path.join(t.dir, "site") : t.dir;
  const f = path.join(root, ...rel.split("/"));
  let realRoot, real;
  try { realRoot = fs.realpathSync(root); } catch { throw new Error("工具目录不存在"); }
  try { real = fs.realpathSync(f); } catch { throw new Error("文件不存在: " + rel); }
  if (!(real === realRoot || real.startsWith(realRoot + path.sep))) throw new Error("路径越界");
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error("不是文件: " + rel);
  if (st.size > MAX_READ_BYTES) throw new Error(`文件过大(>${Math.round(MAX_READ_BYTES / 1024)}KB): ${rel}`);
  const buf = fs.readFileSync(real);
  const binary = buf.subarray(0, Math.min(buf.length, 1024)).includes(0);
  return binary
    ? { ok: true, id, path: rel, encoding: "base64", size: buf.length, content: buf.toString("base64") }
    : { ok: true, id, path: rel, encoding: "utf8", size: buf.length, content: buf.toString("utf8") };
}

/** 列出工具（供 AI list_tools） */
export function listToolsForAi(baseUrl) {
  return listTools().map((t) => {
    const v = publicTool(t);
    return { ...v, url: toolPublicUrl(t, baseUrl) };
  });
}