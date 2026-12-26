// lib/core/toolbackup.js - 工具级备份/恢复(代码+数据全包 → zip)
// 与 backup.js(仅备份 data/tools/* 工具存储数据)不同:
// 本模块备份 tools/<id>/ 整个工具目录(代码 + tool.json + 运行数据如 wb-accounts.json),
// 删错工具后可整体还原。zip 存于 data/backups/tools-<ts>.zip。
import fs from "node:fs";
import path from "node:path";
import { CONFIG, DIRS } from "./config.js";
import { zipPackDirs, zipUnpack } from "./zip.js";
import { getTool, scanTools, validateToolDir } from "./registry.js";
import { restoreTool } from "./lifecycle.js";
import * as manager from "./manager.js";
import { assertToolId, toolDir } from "./safe-path.js";
import { withToolLock } from "./tool-lock.js";
import { verifyToolHealthAfterRollback, attachRollbackResult } from "./tool-health.js";
import { writeChecksumSidecar, verifyChecksumSidecar, mirrorFile, pruneMirror } from "./backup-mirror.js";

const BACKUPS_ROOT = path.join(DIRS.data, "backups");
const TOOLBACKUP_PREFIX = "tools-"; // 文件名前缀:tools-<ts>.zip

function safeId(id) {
  return assertToolId(id, "非法工具 id");
}

/** 清理旧工具备份 zip:只保留最近 BACKUP_KEEP 份(2026-08-13,防备份无限累积撑满磁盘) */
function pruneToolBackups() {
  try {
    const files = fs.existsSync(BACKUPS_ROOT)
      ? fs.readdirSync(BACKUPS_ROOT).filter((n) => n.startsWith(TOOLBACKUP_PREFIX) && n.endsWith(".zip")).sort()
      : [];
    for (const f of files.slice(0, Math.max(0, files.length - CONFIG.BACKUP_KEEP))) {
      for (const target of [f, f + ".sha256"]) {
        try { fs.unlinkSync(path.join(BACKUPS_ROOT, target)); } catch {}
      }
    }
  } catch {}
}

/**
 * 只备份单个工具目录 → data/backups/tools-<id>-<ts>.zip
 * 供删除前自动备份使用（避免为删一个工具打包整个 tools/ 目录）。
 * 目录不存在返回 null；打包/写盘失败向上抛（调用方应中止删除）。
 */
export function backupTool(id) {
  const safe = safeId(String(id));
  const dir = toolDir(DIRS.tools, safe);
  if (!fs.existsSync(dir)) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(BACKUPS_ROOT, `${TOOLBACKUP_PREFIX}${safe}-${ts}.zip`);
  fs.mkdirSync(BACKUPS_ROOT, { recursive: true });
  const buf = zipPackDirs([{ dir, prefix: "tools/" + safe }]);
  fs.writeFileSync(file, buf);
  const warnings = [];
  let sha256 = null;
  try { sha256 = writeChecksumSidecar(file); }
  catch (e) { warnings.push("本地校验文件写入失败: " + (e.message || String(e))); }
  const m = mirrorFile("tool-backups", file, path.basename(file));
  if (!m.ok) warnings.push("离卷备份失败: " + (m.error || "未知错误"));
  pruneToolBackups();
  pruneMirror("tool-backups", TOOLBACKUP_PREFIX, ".zip", CONFIG.BACKUP_KEEP);
  return {
    ts, file: path.basename(file), size: buf.length, tools: [safe],
    ...(sha256 ? { sha256 } : {}),
    ...(!m.skipped && m.ok ? { mirror: true, mirrorFile: path.basename(file) } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * 备份所有工具目录 → data/backups/tools-<ts>.zip
 * zip 内结构:tools/<工具id>/...(每个工具一个顶层目录,前缀 tools/ 便于恢复时定位)
 * 注意:直接扫 DIRS.tools 一级子目录(不依赖注册表,挂载型/未注册目录也备份)
 * @returns {{ts: string, file: string, size: number, tools: string[]}}
 */
export function backupTools() {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(BACKUPS_ROOT, TOOLBACKUP_PREFIX + ts + ".zip");
  fs.mkdirSync(BACKUPS_ROOT, { recursive: true });

  const toolIds = fs.existsSync(DIRS.tools)
    ? fs.readdirSync(DIRS.tools).filter((n) => {
      if (n.startsWith(".") || n.includes(".pre-restore-")) return false; // 事务临时/旧目录/恢复前快照不备份
      try { return fs.statSync(path.join(DIRS.tools, n)).isDirectory(); } catch { return false; }
    })
    : [];
  // 合并所有工具文件到同一个 zip(zipPackDirs 一次打包,合法单 zip)
  const roots = toolIds.map((id) => ({ dir: path.join(DIRS.tools, id), prefix: "tools/" + id }));
  const buf = zipPackDirs(roots);
  fs.writeFileSync(file, buf);
  const warnings = [];
  let sha256 = null;
  try { sha256 = writeChecksumSidecar(file); }
  catch (e) { warnings.push("本地校验文件写入失败: " + (e.message || String(e))); }
  const m = mirrorFile("tool-backups", file, path.basename(file));
  if (!m.ok) warnings.push("离卷备份失败: " + (m.error || "未知错误"));
  pruneToolBackups(); // 只保留最近 N 份(2026-08-13)
  pruneMirror("tool-backups", TOOLBACKUP_PREFIX, ".zip", CONFIG.BACKUP_KEEP);
  return {
    ts, file: path.basename(file), size: buf.length, tools: toolIds,
    ...(sha256 ? { sha256 } : {}),
    ...(!m.skipped && m.ok ? { mirror: true, mirrorFile: path.basename(file) } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * 列出所有工具备份:每个含 {ts, file, size, tools[]}(tools 从 zip 内 tools/ 顶层目录名解析)
 */
export function listToolBackups() {
  if (!fs.existsSync(BACKUPS_ROOT)) return [];
  const out = [];
  for (const name of fs.readdirSync(BACKUPS_ROOT)) {
    if (!name.startsWith(TOOLBACKUP_PREFIX) || !name.endsWith(".zip")) continue;
    const file = path.join(BACKUPS_ROOT, name);
    const st = fs.statSync(file);
    if (!st.isFile()) continue;
    let tools = [];
    try { tools = readZipToolIds(file); } catch { /* 损坏备份跳过详情 */ }
    out.push({ ts: name.slice(TOOLBACKUP_PREFIX.length, -4), file: name, size: st.size, tools });
  }
  return out.sort((a, b) => b.ts.localeCompare(a.ts)); // 新的在前
}

/** 读取 zip 内 tools/ 顶层目录名(工具 id 列表),轻量:只解析中央目录,不落盘 */
export function readZipToolIds(file) {
  const buf = fs.readFileSync(file);
  const entries = zipUnpack(buf);
  const ids = new Set();
  for (const e of entries) {
    const m = e.name.match(/^tools\/([^/]+)\//);
    if (m) ids.add(m[1]);
  }
  return [...ids];
}

/**
 * 删除指定备份 zip。
 * 安全:仅允许 data/backups/ 下的 tools-*.zip(防路径穿越),文件不存在视为已删(幂等)。
 * @param {string} name 备份文件名(如 tools-2026-08-04T...-zip)
 * @returns {{deleted: boolean}}
 */
export function deleteToolBackup(name) {
  const n = String(name || "").trim();
  if (!n || !n.startsWith(TOOLBACKUP_PREFIX) || !n.endsWith(".zip") || n.includes("/") || n.includes("\\") || n !== path.basename(n)) {
    throw new Error("非法备份文件名");
  }
  const file = path.join(BACKUPS_ROOT, n);
  if (!fs.existsSync(file)) return { deleted: false }; // 幂等:不存在视为已删
  fs.unlinkSync(file);
  try { fs.unlinkSync(file + ".sha256"); } catch {}
  return { deleted: true };
}

/** 清理 tools/ 下同 id 的旧 .pre-restore-* 残留目录(2026-08-13:多次恢复会堆积无 manifest 的幽灵目录) */
function cleanPreRestoreDirs(id) {
  try {
    if (!fs.existsSync(DIRS.tools)) return;
    const prefix = id + ".pre-restore-";
    for (const name of fs.readdirSync(DIRS.tools)) {
      if (name.startsWith(prefix)) {
        try { fs.rmSync(path.join(DIRS.tools, name), { recursive: true, force: true }); } catch {}
      }
    }
  } catch {}
}

function randomTag() { return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6); }

/**
 * 从备份 zip 恢复指定工具(可多个，逐个工具在 per-tool 锁内事务执行)。
 * 每工具流程：解包候选目录 → 校验声明/入口/端口 → 停旧进程 → 旧目录改名 <id>.pre-restore-<ts> →
 * 原子换入候选 → 重扫 → app 激活并等健康；健康/校验失败自动停新进程、换回旧目录并重启旧服务。
 * @param {string} zipName 备份文件名(如 tools-2026-08-04T...-zip 或完整路径)
 * @param {string[]} ids 要恢复的工具 id 列表
 * @returns {Promise<{restored: string[], skipped: string[]}>}
 */
export async function restoreFromZip(zipName, ids) {
  const file = path.resolve(BACKUPS_ROOT, path.basename(String(zipName || "")));
  if (!fs.existsSync(file)) throw new Error("备份不存在: " + zipName);
  try { verifyChecksumSidecar(file); }
  catch (e) { throw Object.assign(new Error("备份校验失败: " + (e.message || String(e))), { status: 400 }); }
  if (!Array.isArray(ids) || !ids.length) throw new Error("未指定要恢复的工具");

  const restoreIds = [...new Set(ids.map((i) => String(i)))];
  restoreIds.forEach(safeId);

  const buf = fs.readFileSync(file);
  const entries = zipUnpack(buf);
  const byTool = new Map();
  for (const e of entries) {
    const m = e.name.match(/^tools\/([^/]+)\/(.*)$/);
    if (!m) continue;
    const id = m[1];
    const rel = m[2];
    if (!rel) continue;
    if (!byTool.has(id)) byTool.set(id, []);
    byTool.get(id).push({ rel, data: e.data });
  }

  const restored = [];
  const skipped = [];
  for (const id of restoreIds) {
    const files = byTool.get(id);
    if (!files || !files.length) { skipped.push(id); continue; }

    await withToolLock(id, async () => {
      const tool = getTool(id);
      const dest = toolDir(DIRS.tools, id);
      const cand = path.join(DIRS.tools, `.tmp-restore-${id}-${randomTag()}`);
      const oldPath = path.join(DIRS.tools, id + ".pre-restore-" + randomTag());
      let oldMoved = false;
      let swapped = false;
      let stoppedOld = false;
      try {
        // 1) 解包到临时候选目录（逐文件写入防穿越）
        fs.mkdirSync(cand, { recursive: true });
        const candAbs = path.resolve(cand);
        for (const f of files) {
          const target = path.resolve(cand, f.rel);
          if (!target.startsWith(candAbs + path.sep)) throw new Error("路径越界: " + f.rel);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, f.data);
        }
        // 2) 候选校验（声明 id/字段/入口/端口冲突）
        try { validateToolDir(id, cand, "恢复失败: "); }
        catch (e) { const err = new Error(e.message || String(e)); err.status = 400; throw err; }

        // 3) 停旧进程
        if (tool && tool.type === "app") { await manager.stop(tool); stoppedOld = true; }

        // 4) 旧目录改名保留（先清理同 id 更早残留，扫描时内部目录会被忽略）
        if (fs.existsSync(dest)) {
          cleanPreRestoreDirs(id);
          fs.renameSync(dest, oldPath);
          oldMoved = true;
        }
        // 5) 原子换入
        fs.renameSync(cand, dest);
        swapped = true;
        restoreTool(id);
        scanTools();
        const nt = getTool(id);
        if (!nt || !nt.valid) {
          const e = new Error("恢复后工具配置无效: " + (nt ? nt.error : "未知"));
          e.status = 400;
          throw e;
        }
        // 6) app 激活并等待健康；失败回滚旧版本
        if (nt.type === "app" && !nt.paused) {
          const rr = await manager.reconcile(nt);
          if (!rr || !rr.healthy) {
            const e = new Error(`恢复后健康检查未通过: ${id}`);
            e.status = 502; e.code = "health_check_failed";
            throw e;
          }
        }
        restored.push(id);
      } catch (e) {
        // 回滚：停新进程 → 删新目录 → 换回旧目录 → 重扫 → 重启旧服务并验证健康
        if (swapped || oldMoved || stoppedOld) {
          let restoredOk = true;
          const errors = [];
          let handledOld = false;
          if (swapped) {
            const active = getTool(id);
            if (active && active.type === "app") { try { await manager.stop(active); } catch {} }
            try { fs.rmSync(dest, { recursive: true, force: true }); }
            catch (re) { restoredOk = false; errors.push("清理新版本目录失败: " + (re.message || String(re))); }
            if (oldMoved) {
              handledOld = true;
              if (restoredOk) {
                try { fs.renameSync(oldPath, dest); oldMoved = false; }
                catch (re) { restoredOk = false; errors.push("换回旧目录失败: " + (re.message || String(re))); }
              } else errors.push("旧目录仍保留在 " + path.basename(oldPath));
            }
            swapped = false;
          }
          // 新目录尚未换入但旧目录已移走的分支
          if (oldMoved && !handledOld) {
            try { fs.renameSync(oldPath, dest); oldMoved = false; }
            catch (re) { restoredOk = false; errors.push("换回旧目录失败: " + (re.message || String(re))); }
          }
          if (restoredOk) {
            try { restoreTool(id); scanTools(); }
            catch (re) { restoredOk = false; errors.push("重扫工具失败: " + (re.message || String(re))); }
          } else {
            try { scanTools(); } catch {}
          }
          const ot = getTool(id);
          let healthy = true;
          if (ot) {
            const h = await verifyToolHealthAfterRollback(ot);
            healthy = h.healthy;
            if (!h.healthy) errors.push(h.error || "回滚后旧版本健康检查未通过");
          } else if (tool) {
            healthy = false;
            errors.push("回滚后未找到旧工具");
          }
          const ok = restoredOk && healthy;
          attachRollbackResult(e, {
            attempted: true, rolledBack: ok, rollbackHealthy: healthy,
            rollbackError: errors.filter(Boolean).join("; "), manualInterventionRequired: !ok,
          }, { oldExisted: !!tool, healthFailure: e && e.code === "health_check_failed" });
        }
        throw e;
      } finally {
        try { fs.rmSync(cand, { recursive: true, force: true }); } catch {}
      }
    });
  }
  return { restored, skipped };
}
