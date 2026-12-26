// lib/core/backup.js - 平台级备份/恢复(工具数据)
// 本地备份:data/backups/<ts>/ 下复制每个工具的 CAP_STORAGE_DIR(含 manifest 快照)
// WebDAV:备份目录逐文件上传到 <webdav>/tools-center/backup/<ts>/(含 manifest.json 快照)
// 恢复:从本地备份目录或 WebDAV 目录回拷 data/tools/<id>/（v0.16.x 起为锁内事务：先备份、停服、临时目录、原子交换、健康失败回滚）
import fs from "node:fs";
import path from "node:path";
import { CONFIG, DIRS } from "./config.js";
import { listTools, getTool } from "./registry.js";
import * as webdav from "./webdav.js";
import * as manager from "./manager.js";
import { withToolLock } from "./tool-lock.js";
import { assertToolId } from "./safe-path.js";
import { verifyToolHealthAfterRollback, attachRollbackResult } from "./tool-health.js";

export const BACKUPS_ROOT = path.join(DIRS.data, "backups");

function toolDataDir(toolId) { return path.join(DIRS.data, "tools", toolId); }
function randomTag() { return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6); }

/** 内部快照目录（pre-overwrite / pre-restore* 等）：不展示给用户，也不占用用户备份保留名额 */
export function isInternalBackupDir(name) {
  const n = String(name || "");
  return !n || n.startsWith(".") || n.startsWith("_") || n.startsWith("pre-overwrite") || n.startsWith("pre-restore");
}

/** 清理旧备份目录：用户备份与内部快照分组各自只保留最近 BACKUP_KEEP 份 */
function pruneBackups() {
  try {
    if (!fs.existsSync(BACKUPS_ROOT)) return;
    const all = fs.readdirSync(BACKUPS_ROOT).filter((n) => { try { return fs.statSync(path.join(BACKUPS_ROOT, n)).isDirectory(); } catch { return false; } });
    const userDirs = all.filter((n) => !isInternalBackupDir(n)).sort();
    const internalDirs = all.filter((n) => isInternalBackupDir(n)).sort();
    const prune = (list, keep) => {
      for (const d of list.slice(0, Math.max(0, list.length - keep))) {
        try { fs.rmSync(path.join(BACKUPS_ROOT, d), { recursive: true, force: true }); } catch {}
      }
    };
    prune(userDirs, CONFIG.BACKUP_KEEP);
    // 内部快照按类型分组各自保留（pre-overwrite / pre-restore* 互不挤占，也不占用户备份名额）
    const groups = new Map();
    for (const n of internalDirs) {
      const key = n.startsWith("pre-overwrite") ? "pre-overwrite" : (n.startsWith("pre-restore") ? "pre-restore" : "other");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(n);
    }
    for (const list of groups.values()) prune(list, CONFIG.BACKUP_KEEP);
  } catch {}
}

/** 递归收集目录下文件(相对路径列表) */
function walk(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const s = fs.statSync(p);
    if (s.isDirectory()) out.push(...walk(p, base));
    else out.push(path.relative(base, p));
  }
  return out;
}

function copyDirFiles(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const rel of walk(src)) {
    const from = path.join(src, rel);
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

/** 生成 manifest 快照(供恢复时校验工具存在) */
function snapshot() {
  return { ts: new Date().toISOString(), tools: listTools().map((t) => ({ id: t.id, name: t.name, capabilities: t.capabilities || [] })) };
}

/** 本地备份:复制 data/tools/* → data/backups/<ts>/,返回备份目录 */
export function localBackup() {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(BACKUPS_ROOT, ts);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "_manifest.json"), JSON.stringify(snapshot(), null, 2), "utf8");
  for (const t of listTools()) {
    const src = toolDataDir(t.id);
    if (!fs.existsSync(src)) continue;
    copyDirFiles(src, path.join(dest, t.id));
  }
  pruneBackups();
  return { ts, dir: dest, tools: listTools().map((t) => t.id) };
}

/** 数据恢复前快照（内部目录，不列入 listBackups；独立保留名额清理） */
function snapshotDataForRestore(ids) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(BACKUPS_ROOT, `pre-restore-data-${ts}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "_manifest.json"), JSON.stringify({ ts: new Date().toISOString(), kind: "pre-restore-data", tools: ids }, null, 2), "utf8");
  for (const id of ids) {
    const src = toolDataDir(id);
    if (fs.existsSync(src)) copyDirFiles(src, path.join(dest, id));
  }
  return { ts, dir: dest };
}

/** 本地恢复数据目录（异步事务）：
 *  锁内先快照当前数据 → 全量停目标 app → 临时目录复制备份 → 原子交换 data/tools/<id> →
 *  wasRunning 的 app 重启并等健康；健康失败自动换回旧数据并恢复旧服务。
 *  backupDir 支持备份目录名（位于 data/backups/ 下）或 BACKUPS_ROOT 内绝对路径。
 */
export async function localRestore(backupDir) {
  const root = path.resolve(BACKUPS_ROOT);
  const raw = String(backupDir || "").trim();
  if (!raw) throw new Error("缺少备份标识");
  const src = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  if (!src.startsWith(root + path.sep)) throw new Error("非法备份路径");
  if (!fs.existsSync(path.join(src, "_manifest.json"))) throw new Error("不是有效备份(缺 _manifest.json)");
  if (isInternalBackupDir(path.basename(src))) {
    // 允许内部快照仅用于手动回滚时也可；但不要把内部目录当成用户备份展示
  }
  const names = fs.readdirSync(src).filter((name) => {
    if (name === "_manifest.json" || name.startsWith("_")) return false;
    try { return fs.statSync(path.join(src, name)).isDirectory(); } catch { return false; }
  });
  const ids = [];
  for (const name of names) {
    if (isInternalBackupDir(name)) continue;
    ids.push(assertToolId(name));
  }
  if (!ids.length) return { restored: [], snapshot: null };

  // 先备份当前数据（在停服前完成；快照保留供人工回滚，按内部快照分组清理）
  const snap = snapshotDataForRestore(ids);
  pruneBackups();

  const restored = [];
  const dataRoot = path.join(DIRS.data, "tools");
  fs.mkdirSync(dataRoot, { recursive: true });

  for (const id of ids) {
    const fromDir = path.join(src, id);
    const target = toolDataDir(id);
    await withToolLock(id, async () => {
      const tool = getTool(id);
      const isApp = !!(tool && tool.type === "app");
      const wasRunning = isApp && !tool.paused && manager.statusOf(tool).status === "running";
      const tmpNew = path.join(dataRoot, `.tmp-restore-${id}-${randomTag()}`);
      const oldTmp = path.join(dataRoot, `.old-data-${id}-${randomTag()}`);
      let stopped = false;
      let oldMoved = false;
      let swapped = false;
      try {
        copyDirFiles(fromDir, tmpNew);
        if (isApp) { await manager.stop(tool); stopped = true; }
        if (fs.existsSync(target)) { fs.renameSync(target, oldTmp); oldMoved = true; }
        fs.renameSync(tmpNew, target);
        swapped = true;
        if (wasRunning) {
          const rr = await manager.restart(tool);
          stopped = false;
          if (!rr || !rr.healthy) {
            const e = new Error(`恢复后健康检查未通过: ${id}`);
            e.status = 502; e.code = "health_check_failed";
            throw e;
          }
        }
        if (oldMoved) { try { fs.rmSync(oldTmp, { recursive: true, force: true }); } catch {} oldMoved = false; }
        restored.push(id);
      } catch (e) {
        // 原子换回旧数据并恢复旧服务，确认旧服务真正健康后才算回滚成功
        if (swapped || oldMoved || stopped) {
          let restoredOk = true;
          const errors = [];
          let handledOld = false;
          if (swapped) {
            if (isApp) { try { await manager.stop(tool); } catch {} }
            try { fs.rmSync(target, { recursive: true, force: true }); }
            catch (re) { restoredOk = false; errors.push("清理新数据目录失败: " + (re.message || String(re))); }
            if (oldMoved) {
              handledOld = true;
              if (restoredOk) {
                if (fs.existsSync(oldTmp)) {
                  try { fs.renameSync(oldTmp, target); oldMoved = false; }
                  catch (re) { restoredOk = false; errors.push("换回旧数据失败: " + (re.message || String(re))); }
                } else { restoredOk = false; errors.push("旧数据快照不存在"); }
              } else errors.push("旧数据仍保留在 " + path.basename(oldTmp));
            }
            swapped = false;
          }
          if (oldMoved && !handledOld) {
            if (fs.existsSync(oldTmp)) {
              try { fs.renameSync(oldTmp, target); oldMoved = false; }
              catch (re) { restoredOk = false; errors.push("换回旧数据失败: " + (re.message || String(re))); }
            } else { restoredOk = false; errors.push("旧数据快照不存在"); }
          }
          let healthy = true;
          if (wasRunning && isApp) {
            const h = await verifyToolHealthAfterRollback(getTool(id) || tool);
            healthy = h.healthy;
            if (!h.healthy) errors.push(h.error || "回滚后旧版本健康检查未通过");
          }
          const ok = restoredOk && healthy;
          attachRollbackResult(e, {
            attempted: true, rolledBack: ok, rollbackHealthy: healthy,
            rollbackError: errors.filter(Boolean).join("; "), manualInterventionRequired: !ok,
          }, { oldExisted: true, healthFailure: e && e.code === "health_check_failed" });
        }
        throw e;
      } finally {
        try { fs.rmSync(tmpNew, { recursive: true, force: true }); } catch {}
      }
    });
  }
  return { restored, snapshot: path.basename(snap.dir) };
}

/** 列出本地备份（只返回用户时间戳备份，不含内部快照） */
export function listBackups() {
  if (!fs.existsSync(BACKUPS_ROOT)) return [];
  return fs.readdirSync(BACKUPS_ROOT).filter((n) => {
    if (isInternalBackupDir(n)) return false;
    try { return fs.statSync(path.join(BACKUPS_ROOT, n)).isDirectory(); } catch { return false; }
  });
}

/** WebDAV 上传整个本地备份目录(先写 _filelist.json 供下载列举) */
export async function webdavUpload(cfg, backupDir) {
  const { url, user, pass } = cfg;
  const ts = path.basename(backupDir);
  const dir = `${webdav.BACKUP_DIR}/${ts}`;
  const filelist = {};
  for (const name of fs.readdirSync(backupDir)) {
    if (name === "_manifest.json") continue;
    const tdir = path.join(backupDir, name);
    if (fs.statSync(tdir).isDirectory()) filelist[name] = walk(tdir);
  }
  await webdav.uploadFile(url, user, pass, dir, "_filelist.json", JSON.stringify(filelist));
  await webdav.uploadFile(url, user, pass, dir, "_manifest.json", fs.readFileSync(path.join(backupDir, "_manifest.json"), "utf8"));
  for (const [toolId, files] of Object.entries(filelist)) {
    const tdir = path.join(backupDir, toolId);
    for (const rel of files) {
      await webdav.uploadFile(url, user, pass, `${dir}/${toolId}`, rel, fs.readFileSync(path.join(tdir, rel)));
    }
  }
  return { ts, uploaded: true };
}

/** 路径穿越防护:把 parts 安全 join 到 root 内;结果逃逸 root 或含非法段返回 null(2026-08-06 审计加固) */
function safeJoin(root, ...parts) {
  const r = path.resolve(root);
  const dest = path.resolve(r, ...parts);
  if (dest !== r && !dest.startsWith(r + path.sep)) return null;
  return dest;
}

/** WebDAV 下载备份目录 → 本地恢复点 */
export async function webdavDownload(cfg, remoteTs) {
  const { url, user, pass } = cfg;
  const ts = String(remoteTs || "").trim();
  if (!/^\d{10,14}$/.test(ts)) throw new Error("备份标识无效: " + remoteTs);
  const dir = `${webdav.BACKUP_DIR}/${ts}`;
  const manifestRaw = await webdav.downloadFile(url, user, pass, dir, "_manifest.json");
  if (!manifestRaw) throw new Error("云端无该备份: " + remoteTs);
  const manifest = JSON.parse(manifestRaw);
  const dest = safeJoin(BACKUPS_ROOT, ts);
  if (!dest) throw new Error("备份标识越界");
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "_manifest.json"), manifestRaw, "utf8");
  for (const t of manifest.tools || []) {
    const tid = String(t.id || "");
    const tdir = safeJoin(dest, tid);
    if (!tdir || tdir === path.resolve(dest)) { throw new Error("备份清单含非法工具路径: " + tid); }
    fs.mkdirSync(tdir, { recursive: true });
    const files = await webdavListFiles(url, user, pass, `${dir}/${tid}`);
    for (const rel of files) {
      const content = await webdav.downloadFile(url, user, pass, `${dir}/${tid}`, rel);
      if (content === null) continue;
      const to = safeJoin(tdir, String(rel || ""));
      if (!to) throw new Error("备份清单含非法文件路径: " + rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, content);
    }
  }
  return { ts, dir: dest, tools: manifest.tools || [] };
}

/** 简单列出 WebDAV 目录文件:读上传时记录的 _filelist.json(见 webdavUpload,免 PROPFIND/XML) */
export async function webdavListFiles(base, user, pass, dir) {
  const raw = await webdav.downloadFile(base, user, pass, dir, "_filelist.json");
  if (raw) { try { return JSON.parse(raw); } catch {} }
  return [];
}
