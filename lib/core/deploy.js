// lib/core/deploy.js - 工具部署/更新/删除的唯一事务内核（zip 导入 / AI 接口共用）
// 职责：校验参数/路径 → 在 tools/ 内建候选目录（同盘，可原子 rename）→ 携带旧数据 →
//       替换前校验候选 → 覆盖前快照 → 旧目录改名交换（失败回滚）→ 重扫/启动/等健康。
// 安全与一致性：
//   - 所有 id/相对路径走 safe-path.js（白名单 + 拒绝符号链接穿越）
//   - 同一工具 id 的 stop/替换/重启/删除经 withToolLock 串行，避免并发交错
//   - 任何复制/改名/校验失败都向上抛，旧目录保持不动；不再空 catch 吞掉数据错误
import fs from "node:fs";
import path from "node:path";
import { CONFIG, DIRS } from "./config.js";
import { scanTools, getTool, listTools, getByPort, validateManifest, validateToolDir, assertLinkUrl, removeTool } from "./registry.js";
import { restoreTool } from "./lifecycle.js";
import * as manager from "./manager.js";
import * as toolbackup from "./toolbackup.js";
import { publicTool } from "./tool-view.js";
import { classifyDirFiles } from "./data-classify.js";
import { verifyToolHealthAfterRollback, attachRollbackResult } from "./tool-health.js";
import { unzipAsync, findManifest, checkZipBuffer } from "./upload.js";
import {
  assertToolId, toolDir, safeRelPath, isInside, realInside, writeFileSafe, copyFileOrLink,
} from "./safe-path.js";
import { withToolLock } from "./tool-lock.js";
import { validateAiContract } from "../ai/contract.js";
import { assertToolMutationAllowed, normalizeAiScope } from "../ai/policy.js";
import { setToolOwner, clearToolOwner, getToolOwner } from "./tool-meta.js";
import { toolRevision, revisionOfTool } from "./tool-revision.js";
import { validateCapabilityDeclaration } from "../capabilities/scopes.js";
import { mirrorDir } from "./backup-mirror.js";

export { safeRelPath };

const MAX_DEPLOY_FILES = 500;
const MAX_DEPLOY_BYTES = 20 * 1024 * 1024; // 单次 AI 部署总文本体积上限 20MB
const MAX_READ_BYTES = 512 * 1024;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** 乐观并发控制：有 expectedRevision 时必须与当前一致；author 令牌强制要求提供 */
function checkExpectedRevision(expected, current, { required = false, action = "修改" } = {}) {
  const exp = typeof expected === "string" ? expected.trim() : "";
  if (!exp) {
    if (required) {
      const e = httpError(409, `${action}需要提供 expectedRevision（请先调用 list_tools 获取当前 revision）`);
      e.code = "revision_required";
      e.currentRevision = current || null;
      throw e;
    }
    return;
  }
  if (!current || exp !== current) {
    const e = httpError(409, `版本冲突: ${action}被拒绝，工具已被其他人或请求修改；请重新调用 list_tools 获取最新 revision 后再操作（当前 revision: ${current || "null"}）`);
    e.code = "revision_conflict";
    e.currentRevision = current || null;
    throw e;
  }
}

export function compareVersion(a, b) {
  const pa = String(a).replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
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
  throw httpError(400, `工具端口段(${CONFIG.TOOL_PORT_MIN}-${CONFIG.TOOL_PORT_MAX})已满`);
}

/** 等待 app 工具健康（统一委托 manager 监督器；无 health 声明的 app 也检查进程仍存活） */
export async function waitHealthy(tool, timeoutMs = 8000) {
  if (!tool || tool.type !== "app") return true;
  return manager.waitHealthy(tool, timeoutMs);
}

/** 在 tools/ 下创建与目标同盘的唯一临时目录（供原子 rename 交换） */
function makeTempDir(prefix) {
  fs.mkdirSync(DIRS.tools, { recursive: true });
  return fs.mkdtempSync(path.join(DIRS.tools, prefix));
}

/** 覆盖前快照：把旧工具的程序文件（非数据/垃圾/依赖）复制到 data/backups/pre-overwrite/<id>-<ts>/ */
function snapshotProgramFiles(target, oldDataFiles, id) {
  const cls = classifyDirFiles(target, oldDataFiles);
  const skip = new Set([...cls.data.map((x) => x.rel), ...cls.junk.map((x) => x.rel)]);
  const dest = path.join(DIRS.data, "backups", "pre-overwrite", `${id}-${Date.now().toString(36)}`);
  try {
    const walk = (cur, rel) => {
      for (const name of fs.readdirSync(cur)) {
        if (name === "node_modules" || name === ".git") continue;
        const full = path.join(cur, name);
        const relPath = rel ? rel + "/" + name : name;
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) { walk(full, relPath); continue; }
        if (!st.isFile() || skip.has(relPath)) continue;
        const dst = path.join(dest, relPath);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(full, dst);
      }
    };
    walk(target, "");
    const m = mirrorDir("pre-overwrite", dest, path.basename(dest));
    return { dir: dest, mirrorError: m.ok ? "" : (m.error || "未知错误") };
  } catch (e) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
    throw new Error("覆盖前快照失败(已取消覆盖): " + (e.message || String(e)));
  }
}

/** 把旧工具的数据文件（dataFiles + 通用规则）带进候选目录；失败向上抛（不再吞错） */
function carryOldDataFiles(target, candidateDir, oldDataFiles) {
  const cls = classifyDirFiles(target, oldDataFiles);
  for (const f of cls.data) {
    const src = path.join(target, ...f.rel.split("/"));
    const dst = path.resolve(candidateDir, ...f.rel.split("/"));
    if (!isInside(candidateDir, dst)) throw new Error("数据路径越界: " + f.rel);
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) continue; // 不搬运符号链接，避免把逃逸目标带入新目录
    if (!st.isFile()) continue;
    copyFileOrLink(src, dst);
  }
}

/** 深拷贝目录树到候选（硬链接优先，后续写入会先 unlink 再写，避免共享 inode 被截断） */
function cloneTree(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) cloneTree(path.join(src, name), path.join(dst, name));
    return;
  }
  if (st.isSymbolicLink()) {
    const link = fs.readlinkSync(src);
    try { fs.symlinkSync(link, dst); return; } catch { /* Windows 无 symlink 权限时回退复制内容 */ }
  }
  if (!st.isFile()) throw new Error("不支持的文件类型: " + src);
  copyFileOrLink(src, dst);
}

/**
 * 恢复 deploy 事务中已被停止/交换的旧工具，并验证旧 app 真正恢复健康。
 * 只有旧目录恢复成功且旧服务健康（或无 app 需要运行）才算 rolledBack=true；
 * 否则标记 manualInterventionRequired 并保留 oldBackup / 现场供人工介入。
 */
async function restoreDeployState({ safeId, target, existed, oldBackup, state }) {
  const errors = [];
  let restored = true;
  let handledOld = false;
  if (state.swapped) {
    const active = getTool(safeId);
    if (active && active.type === "app") { try { await manager.stop(active); } catch {} }
    try { fs.rmSync(target, { recursive: true, force: true }); }
    catch (e) { restored = false; errors.push("清理新版本目录失败: " + (e.message || String(e))); }
    if (state.oldMoved) {
      handledOld = true;
      if (restored) {
        try { fs.renameSync(oldBackup, target); state.oldMoved = false; }
        catch (e) { restored = false; errors.push("换回旧目录失败: " + (e.message || String(e))); }
      } else {
        errors.push("旧目录仍保留在 " + path.basename(oldBackup));
      }
    }
    state.swapped = false;
    if (restored) { restoreTool(safeId); scanTools(); }
    else { try { scanTools(); } catch {} }
  }
  // 交换失败但新目录尚未就位的分支：oldBackup 仍留在旁边，补一次换回
  if (state.oldMoved && !handledOld) {
    try { fs.renameSync(oldBackup, target); state.oldMoved = false; restoreTool(safeId); scanTools(); }
    catch (e) { restored = false; errors.push("换回旧目录失败: " + (e.message || String(e))); }
  }
  let healthy = true;
  if (existed || state.oldMoved || state.stoppedOld) {
    const ot = getTool(safeId);
    if (existed && !ot) {
      healthy = false;
      errors.push("回滚后未找到旧工具");
    } else if (ot) {
      const h = await verifyToolHealthAfterRollback(ot);
      healthy = h.healthy;
      if (!h.healthy) errors.push(h.error || "回滚后旧版本健康检查未通过");
    }
    state.stoppedOld = false;
  }
  const rolledBack = restored && healthy;
  return {
    attempted: true,
    rolledBack,
    rollbackHealthy: healthy,
    rollbackError: errors.filter(Boolean).join("; "),
    manualInterventionRequired: !rolledBack,
  };
}

/**
 * 事务总管：同 id 串行 → 检查 → 停旧进程 → 构建候选 → 带数据 → 校验 → 快照 → 交换（失败回滚）→ 激活等健康。
 * 健康失败（含进程启动失败）必须回滚：停止新进程、换回旧目录、重启旧服务，且不删除 oldBackup。
 * @param {{id:string,errorPrefix?:string,snapshot?:boolean,carryOldData?:boolean,requireExisting?:boolean,
 *          check?:Function,build:Function}} p
 */
export async function runToolTransaction({
  id, errorPrefix = "工具配置无效: ", snapshot = false, carryOldData = false,
  requireExisting = false, check, build,
}) {
  const safeId = assertToolId(id);
  return withToolLock(safeId, async () => {
    const target = toolDir(DIRS.tools, safeId);
    const existed = fs.existsSync(target);
    const oldDecl = existed ? readDecl(target) : null;
    const oldDataFiles = Array.isArray(oldDecl && oldDecl.dataFiles) ? oldDecl.dataFiles : [];
    const oldTool = getTool(safeId);
    if (requireExisting && (!existed || !oldTool)) throw httpError(404, "工具不存在: " + safeId);
    if (check) await check({ target, existed, oldDecl, oldTool, oldDataFiles });

    let candidateDir = null;
    const rollbackState = { stoppedOld: false, oldMoved: false, swapped: false };
    const oldBackup = path.join(DIRS.tools, `.old-${safeId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
    const rollback = () => restoreDeployState({
      safeId, target, existed, oldBackup, state: rollbackState,
    });

    try {
      if (existed && oldTool && oldTool.type === "app" && !oldTool.paused) {
        await manager.stop(oldTool);
        rollbackState.stoppedOld = true;
      }
      candidateDir = await build({ target, existed, oldDecl, oldTool, oldDataFiles });
      if (!candidateDir) throw new Error("内部错误: 候选目录未生成");
      if (carryOldData && existed) carryOldDataFiles(target, candidateDir, oldDataFiles);
      try {
        validateToolDir(safeId, candidateDir, errorPrefix);
      } catch (e) {
        throw httpError(400, e.message || String(e));
      }
      const warnings = [];
      let snapshotDir = null;
      if (snapshot && existed) {
        const snap = snapshotProgramFiles(target, oldDataFiles, safeId);
        snapshotDir = snap.dir;
        if (snap.mirrorError) warnings.push("覆盖前快照离卷复制失败: " + snap.mirrorError);
      }

      // 原子交换：旧目录先改名保留，候选 rename 到正式位置；任何一步失败都恢复旧目录
      if (existed) { fs.renameSync(target, oldBackup); rollbackState.oldMoved = true; }
      try {
        fs.renameSync(candidateDir, target);
        candidateDir = null;
        rollbackState.swapped = true;
      } catch (e) {
        if (rollbackState.oldMoved) { try { fs.renameSync(oldBackup, target); rollbackState.oldMoved = false; } catch {} }
        throw e;
      }
      restoreTool(safeId);
      scanTools();
      const t = getTool(safeId);
      if (!t || !t.valid) throw httpError(400, `${errorPrefix}${t ? t.error : "未知"}`);

      let healthy = null;
      if (t.type === "app" && !t.paused) {
        const rr = await manager.reconcile(t);
        healthy = !!(rr && rr.healthy);
        if (!healthy) {
          const reason = rr && rr.error ? rr.error : "健康检查未通过";
          warnings.push(reason);
          const e = httpError(502, `${errorPrefix}新版本健康检查未通过: ${reason}`);
          e.code = "health_check_failed";
          throw e;
        }
      }
      if (rollbackState.oldMoved) {
        try { fs.rmSync(oldBackup, { recursive: true, force: true }); rollbackState.oldMoved = false; }
        catch (e) { warnings.push("清理旧目录失败: " + (e.message || String(e))); }
      }
      return { created: !existed, tool: t, healthy, snapshot: snapshotDir, warnings };
    } catch (e) {
      if (rollbackState.swapped || rollbackState.oldMoved || rollbackState.stoppedOld) {
        let rb;
        try { rb = await rollback(); }
        catch (re) {
          rb = { attempted: true, rolledBack: false, rollbackHealthy: false, rollbackError: re.message || String(re), manualInterventionRequired: true };
        }
        attachRollbackResult(e, rb, { oldExisted: existed, healthFailure: e && e.code === "health_check_failed" });
      }
      throw e;
    } finally {
      if (candidateDir) { try { fs.rmSync(candidateDir, { recursive: true, force: true }); } catch {} }
    }
  });
}

/**
 * 纯 zip 零输入：解压 → 读 tool.json/manifest.json → 校验 → 候选目录（tools/ 同盘）→ 事务安装 → 启动。
 * @returns {{code:number, body:object}}
 */
export async function deployFromZip(data, filename = "tool.zip", opts = {}) {
  checkZipBuffer(data);
  const tmp = makeTempDir(".tmp-import-");
  const extractDir = path.join(tmp, "x");
  const zipPath = path.join(tmp, "upload.zip");
  try {
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(zipPath, data || Buffer.alloc(0));
    await unzipAsync(zipPath, extractDir);
    const { manifestPath, toolRoot } = findManifest(extractDir);
    if (!manifestPath) return { code: 400, body: { ok: false, error: "zip 内未找到 tool.json / manifest.json,无法自动创建" } };
    let spec;
    try { spec = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
    catch { return { code: 400, body: { ok: false, error: "tool.json 解析失败" } }; }
    const check = validateManifest(spec);
    if (!check.ok) return { code: 400, body: { ok: false, error: "tool.json 无效: " + check.errors.join("; ") } };
    const zipBase = (filename || "tool").replace(/\.zip$/i, "");
    const id = String(spec.id || zipBase || "tool").toLowerCase().replace(/[^a-z0-9-]/g, "-");
    if (!/^[a-z0-9-]+$/.test(id)) return { code: 400, body: { ok: false, error: "工具 id 无效: " + id } };
    if (spec.type === "static" && !fs.existsSync(path.join(toolRoot, "site", "index.html"))) {
      return { code: 400, body: { ok: false, error: "static 型 zip 需包含 site/index.html" } };
    }
    let upgrade;
    const r = await runToolTransaction({
      id,
      errorPrefix: "工具配置无效: ",
      snapshot: true,
      carryOldData: true,
      check: ({ existed, oldDecl }) => {
        if (!existed) return;
        const oldVersion = oldDecl ? String(oldDecl.version || "").trim() : "";
        const newVersion = String(spec.version || "").trim();
        if (oldVersion && newVersion) {
          const c = compareVersion(newVersion, oldVersion);
          upgrade = { from: oldVersion, to: newVersion, direction: c > 0 ? "up" : c < 0 ? "down" : "same" };
        } else upgrade = { from: oldVersion, to: newVersion, direction: "unknown" };
        if (upgrade.direction === "down" && !opts.confirm) {
          const e = httpError(409, "检测到版本回退,需确认后继续");
          e.upgrade = upgrade;
          e.needConfirm = true;
          throw e;
        }
      },
      build: async () => toolRoot,
    });
    return {
      code: 201,
      body: {
        ok: true, created: r.created, tool: publicTool(r.tool),
        ...(upgrade ? { upgrade } : {}),
        ...(r.warnings && r.warnings.length ? { warnings: r.warnings } : {}),
      },
    };
  } catch (e) {
    if (e && e.status === 409 && e.needConfirm) {
      return { code: 409, body: { ok: false, error: e.message, needConfirm: true, upgrade: e.upgrade } };
    }
    return { code: Number.isInteger(e && e.status) ? e.status : 400, body: { ok: false, error: e.message || String(e) } };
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
  if (!Array.isArray(files)) throw httpError(400, "files 需为数组 [{path, content}]");
  if (files.length > MAX_DEPLOY_FILES) throw httpError(400, `文件数超限(>${MAX_DEPLOY_FILES})`);
  let total = 0;
  const out = [];
  for (const f of files) {
    if (!f || typeof f !== "object") throw httpError(400, "files 每项需为 {path, content}");
    const rel = safeRelPath(f.path);
    if (typeof f.content !== "string") throw httpError(400, `文件内容需为字符串: ${rel}`);
    const buf = f.encoding === "base64" ? Buffer.from(f.content, "base64") : Buffer.from(f.content, "utf8");
    total += buf.length;
    if (total > MAX_DEPLOY_BYTES) throw httpError(400, `部署文件总大小超限(>${Math.round(MAX_DEPLOY_BYTES / 1024 / 1024)}MB)`);
    out.push({ rel, buf });
  }
  return out;
}

function writeFilesUnder(root, files) {
  for (const { rel, buf } of files) writeFileSafe(root, rel, buf);
}

/**
 * AI 的 deploy_tool：创建（或 overwrite:true 覆盖）工具。
 * - static: files 相对站点根（放 tools/<id>/site/），必须包含 index.html
 * - app: files 相对工具根（如 server.mjs）；自动分配端口（覆盖时保留旧端口），自动生成 tool.json
 * - link: 仅需 url
 */
export async function deployAiTool(args = {}, ctx = {}) {
  const id = assertToolId(args.id);
  const type = String(args.type ?? "");
  if (!["static", "app", "link"].includes(type)) throw httpError(400, "type 仅支持 static / app / link");
  // 能力声明（仅 app 型；scope 白名单校验；声明 ≠ 授权，browser 仍需管理员按 revision 授权）
  let capabilitiesDecl;
  if (args.capabilities !== undefined) {
    if (type !== "app") throw httpError(400, "capabilities 仅支持 app 型工具");
    const capErrs = validateCapabilityDeclaration(type, args.capabilities);
    if (capErrs.length) throw httpError(400, "capabilities 声明无效: " + capErrs.join("; "));
    capabilitiesDecl = [...new Set(args.capabilities)];
  }
  // AI 只读数据源声明（v1 仅 app 型；整段先校验，非法声明不进入事务）
  let aiDecl = null;
  if (args.ai !== undefined) {
    if (type !== "app") throw httpError(400, "ai 只读数据源声明在 v1 仅支持 app 型工具（static 读取后端尚未实现）");
    const check = validateAiContract(args.ai);
    if (!check.ok) throw httpError(400, "ai 声明无效: " + check.errors.join("; "));
    aiDecl = check.ai;
  }
  // 参数/路径先整体校验，避免进入事务后才发现非法
  let files = [];
  let entry = "";
  if (type === "static" || type === "app") {
    files = normalizeFileList(args.files);
    if (type === "static" && !files.some((f) => f.rel === "index.html")) {
      throw httpError(400, "static 型 files 必须包含站点根 index.html");
    }
    if (type === "app") {
      entry = safeRelPath(args.entry || "server.mjs");
      if (!files.some((f) => f.rel === entry)) throw httpError(400, `app 型 files 必须包含入口文件 ${entry}`);
    }
  }
  let staging = null;
  try {
    const r = await runToolTransaction({
      id,
      errorPrefix: "工具配置无效: ",
      snapshot: true,
      carryOldData: true,
      check: ({ target, existed, oldDataFiles }) => {
        if (existed) {
          if (args.overwrite !== true) {
            throw httpError(409, `工具已存在: ${id}（覆盖请传 overwrite:true，覆盖前会自动快照旧程序文件）`);
          }
          assertToolMutationAllowed(ctx.token, { id, action: "overwrite" });
          const isAuthor = !!(ctx.token && normalizeAiScope(ctx.token.scope) === "author");
          checkExpectedRevision(args.expectedRevision, toolRevision(target, oldDataFiles), { required: isAuthor, action: "覆盖工具" });
        }
      },
      build: ({ existed, oldDecl }) => {
        staging = makeTempDir(".tmp-deploy-");
        let spec;
        let declName = "tool.json";
        if (type === "static") {
          writeFilesUnder(path.join(staging, "site"), files);
          spec = {
            id,
            name: String(args.name || (oldDecl && oldDecl.name) || id).trim(),
            desc: args.desc !== undefined ? String(args.desc) : String((oldDecl && oldDecl.desc) || ""),
            group: String(args.group || (oldDecl && oldDecl.group) || "工具"),
            icon: String(args.icon || (oldDecl && oldDecl.icon) || "🌐"),
            type: "static",
          };
        } else if (type === "app") {
          writeFilesUnder(staging, files);
          const port = (oldDecl && Number.isInteger(oldDecl.port)) ? oldDecl.port : newToolPort();
          const health = String(args.health || (oldDecl && oldDecl.health) || "/health");
          // V2 manifest（不带 type，避免被当成 V1 而丢掉 capabilities/env/dataFiles）
          spec = existed && oldDecl ? { ...oldDecl } : {};
          delete spec.type; delete spec.cmd; delete spec.url;
          Object.assign(spec, {
            id,
            name: String(args.name || (oldDecl && oldDecl.name) || id).trim(),
            desc: args.desc !== undefined ? String(args.desc) : String((oldDecl && oldDecl.desc) || ""),
            group: String(args.group || (oldDecl && oldDecl.group) || "工具"),
            icon: String(args.icon || (oldDecl && oldDecl.icon) || "⚙️"),
            runtime: "node", entry, port, health,
          });
          if (capabilitiesDecl !== undefined) spec.capabilities = capabilitiesDecl;
          if (aiDecl) spec.ai = aiDecl;
          if (!Array.isArray(spec.dataFiles)) spec.dataFiles = ["data/**"];
          declName = "manifest.json";
        } else {
          let url;
          try { url = assertLinkUrl(args.url || (oldDecl && oldDecl.url) || ""); }
          catch (e) { throw httpError(400, e.message); }
          spec = {
            id,
            name: String(args.name || (oldDecl && oldDecl.name) || id).trim(),
            desc: args.desc !== undefined ? String(args.desc) : String((oldDecl && oldDecl.desc) || ""),
            group: String(args.group || (oldDecl && oldDecl.group) || "工具"),
            icon: String(args.icon || (oldDecl && oldDecl.icon) || "🔗"),
            type: "link", url,
          };
        }
        fs.writeFileSync(path.join(staging, declName), JSON.stringify(spec, null, 2) + "\n", "utf8");
        return staging;
      },
    });
    if (r.created && ctx.token) {
      setToolOwner(id, { owner: "ai", ownerTokenId: ctx.token.id });
    }
    return {
      ok: true,
      created: r.created,
      id,
      type: r.tool.type,
      name: r.tool.name,
      url: toolPublicUrl(r.tool, ctx.baseUrl),
      healthy: r.healthy,
      files: files.length,
      revision: revisionOfTool(r.tool),
      owner: getToolOwner(id).owner,
      ...(r.snapshot ? { snapshot: path.relative(DIRS.data, r.snapshot) } : {}),
      ...(r.warnings && r.warnings.length ? { warnings: r.warnings } : {}),
    };
  } finally {
    if (staging && fs.existsSync(staging)) { try { fs.rmSync(staging, { recursive: true, force: true }); } catch {} }
  }
}

/** AI 的 update_tool_files：增量增/改/删文件（候选目录克隆 → 应用补丁 → 校验 → 原子交换） */
export async function updateToolFiles(args = {}, ctx = {}) {
  const id = assertToolId(args.id);
  const put = args.put === undefined ? [] : args.put;
  const remove = args.remove === undefined ? [] : args.remove;
  if (!Array.isArray(put) || !Array.isArray(remove)) throw httpError(400, "put/remove 需为数组");
  if (!put.length && !remove.length) throw httpError(400, "put 与 remove 至少提供一项");
  const files = normalizeFileList(put);
  const removeRels = remove.map((p) => safeRelPath(p));
  const removed = [];

  const r = await runToolTransaction({
    id,
    errorPrefix: "更新后工具配置无效: ",
    snapshot: true,
    requireExisting: true,
    check: ({ target, oldTool, oldDataFiles }) => {
      assertToolMutationAllowed(ctx.token, { id, action: "update" });
      const isAuthor = !!(ctx.token && normalizeAiScope(ctx.token.scope) === "author");
      checkExpectedRevision(args.expectedRevision, toolRevision(target, oldDataFiles), { required: isAuthor, action: "更新工具" });
      if (oldTool.type === "link") throw httpError(400, "link 型不支持更新文件");
      if (oldTool.type !== "static") {
        for (const f of files) {
          if (f.rel === "tool.json" || f.rel === "manifest.json") {
            throw httpError(400, "不允许通过 update_tool_files 修改声明文件(tool.json/manifest.json)");
          }
        }
        for (const rel of removeRels) {
          if (rel === "tool.json" || rel === "manifest.json") throw httpError(400, "不允许删除声明文件");
        }
      }
    },
    build: ({ target, oldTool }) => {
      const cand = makeTempDir(".tmp-update-");
      try {
        cloneTree(target, cand);
        const isStatic = oldTool.type === "static";
        const root = isStatic ? path.join(cand, "site") : cand;
        for (const f of files) writeFileSafe(root, f.rel, f.buf);
        for (const rel of removeRels) {
          const f = path.join(root, ...rel.split("/"));
          if (!isInside(root, f)) throw new Error("路径越界: " + rel);
          let st;
          try { st = fs.lstatSync(f); } catch (e) { if (e.code === "ENOENT") continue; throw e; }
          if (st.isDirectory()) throw httpError(400, "remove 只接受文件: " + rel);
          if (st.isSymbolicLink()) throw httpError(400, "remove 不接受符号链接: " + rel);
          fs.unlinkSync(f);
          removed.push(rel);
        }
        return cand;
      } catch (e) {
        try { fs.rmSync(cand, { recursive: true, force: true }); } catch {}
        throw e;
      }
    },
  });
  return {
    ok: true,
    id: r.tool.id,
    type: r.tool.type,
    written: files.map((f) => f.rel),
    removed,
    healthy: r.healthy,
    url: toolPublicUrl(r.tool, ctx.baseUrl),
    revision: revisionOfTool(r.tool),
    owner: getToolOwner(id).owner,
    ...(r.warnings && r.warnings.length ? { warnings: r.warnings } : {}),
  };
}

/** 删除工具（带锁 + 归属校验 + 删除前单工具备份 + 停进程），供 AI delete_tool 与网页 DELETE 共用 */
export async function deleteToolSafe(id, ctx = {}) {
  const safeId = assertToolId(id);
  return withToolLock(safeId, async () => {
    const target = toolDir(DIRS.tools, safeId);
    const t = getTool(safeId);
    assertToolMutationAllowed(ctx.token, { id: safeId, action: "delete" });
    const current = fs.existsSync(target) ? toolRevision(target, t && Array.isArray(t.dataFiles) ? t.dataFiles : []) : null;
    checkExpectedRevision(ctx.expectedRevision, current, { required: false, action: "删除工具" });
    let backup = null;
    // 先备份：备份失败直接抛错，旧进程保持运行、目录不动
    if (fs.existsSync(target)) backup = toolbackup.backupTool(safeId);
    if (t && t.type === "app") await manager.stop(t);
    const r = removeTool(safeId);
    clearToolOwner(safeId);
    await manager.sync();
    const warnings = [];
    if (backup && Array.isArray(backup.warnings)) warnings.push(...backup.warnings);
    return { ...r, ghost: !!r.ghost, backup: backup ? backup.file : null, ...(warnings.length ? { warnings } : {}) };
  });
}

/** 重启 app 工具（锁内归属校验 + 等待健康），供 AI restart_tool 使用 */
export async function restartToolSafe(id, ctx = {}) {
  const safeId = assertToolId(id);
  return withToolLock(safeId, async () => {
    const t = getTool(safeId);
    if (!t) throw httpError(404, "工具不存在: " + safeId);
    if (t.type !== "app") throw httpError(400, "只有 app 型工具支持重启");
    assertToolMutationAllowed(ctx.token, { id: safeId, action: "restart" });
    const r = await manager.restart(t);
    return { ok: true, id: t.id, healthy: !!r.healthy, status: r.status || undefined };
  });
}

/** 敏感路径判定：任一路径段为 data（大小写不敏感），或文件名是 .env、.env.*、manifest.json、tool.json */
function isSensitiveRelPath(rel) {
  const norm = String(rel || "").replace(/\\/g, "/");
  const segs = norm.split("/").filter(Boolean);
  if (!segs.length) return false;
  if (segs.some((s) => s.toLowerCase() === "data")) return true;
  const base = segs[segs.length - 1].toLowerCase();
  return base === ".env" || base.startsWith(".env.") || base === "manifest.json" || base === "tool.json";
}

/** AI 的 read_tool_file：读取 static 站点或 app 工具目录里的文本/二进制文件
 *  opts.readOnly=true（只读令牌）：请求路径与 realpath 相对路径双检敏感路径；拒绝 nlink>1 硬链接读取 */
export function readToolFile(args = {}, opts = {}) {
  const restricted = !!(opts.readOnly || opts.restricted);
  const who = opts.label || "只读令牌";
  const id = assertToolId(args.id);
  const t = getTool(id);
  if (!t) throw httpError(404, "工具不存在: " + id);
  if (t.type === "link") throw httpError(400, "link 型没有文件");
  const rel = safeRelPath(args.path);
  // 先按请求路径做敏感拦截（不暴露文件是否存在）：只读令牌不得探测声明文件/.env/data
  if (restricted && isSensitiveRelPath(rel)) {
    throw httpError(403, `${who}不能读取工具声明文件、.env 或 data 目录（可能含密钥/数据）`);
  }
  const root = t.type === "static" ? path.join(t.dir, "site") : t.dir;
  const f = path.join(root, ...rel.split("/"));
  let real;
  try {
    if (!fs.existsSync(root)) throw new Error("root missing");
    real = realInside(root, f);
  } catch (e) {
    if (String(e.message || "").includes("路径越界")) throw httpError(403, "路径越界");
    throw httpError(404, "文件不存在: " + rel);
  }
  let realRel = "";
  try { realRel = path.relative(fs.realpathSync(root), real).split(path.sep).join("/"); } catch {}
  if (restricted) {
    if (isSensitiveRelPath(rel) || isSensitiveRelPath(realRel)) {
      throw httpError(403, `${who}不能读取工具声明文件、.env 或 data 目录（可能含密钥/数据）`);
    }
  }
  const st = fs.statSync(real);
  if (!st.isFile()) throw httpError(400, "不是文件: " + rel);
  if (restricted && st.nlink > 1) {
    throw httpError(403, `${who}不能读取硬链接文件（可能泄露其他文件内容）`);
  }
  if (st.size > MAX_READ_BYTES) throw httpError(400, `文件过大(>${Math.round(MAX_READ_BYTES / 1024)}KB): ${rel}`);
  const buf = fs.readFileSync(real);
  const binary = buf.subarray(0, Math.min(buf.length, 1024)).includes(0);
  return binary
    ? { ok: true, id, path: rel, encoding: "base64", size: buf.length, content: buf.toString("base64") }
    : { ok: true, id, path: rel, encoding: "utf8", size: buf.length, content: buf.toString("utf8") };
}

/** 列出工具（供 AI list_tools）；按 id 稳定排序，dataSources 由 lib/ai/catalog 附加 */
export function listToolsForAi(baseUrl) {
  return listTools()
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((t) => {
      const v = publicTool(t);
      return { ...v, url: toolPublicUrl(t, baseUrl), revision: revisionOfTool(t), owner: getToolOwner(t.id).owner };
    });
}