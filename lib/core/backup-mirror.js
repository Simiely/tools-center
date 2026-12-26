// lib/core/backup-mirror.js - 备份完整性与离卷冗余（本地失败中止写入；离卷失败仅告警不阻塞）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CONFIG } from "./config.js";

export function sha256File(file) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest("hex");
}

/** 写 <file>.sha256 校验文件；返回 sha256 十六进制 */
export function writeChecksumSidecar(file) {
  const h = sha256File(file);
  fs.writeFileSync(file + ".sha256", `${h}  ${path.basename(file)}\n`, "utf8");
  return h;
}

/** 若存在 sidecar 则校验文件完整性；不一致抛错 */
export function verifyChecksumSidecar(file) {
  const sidecar = file + ".sha256";
  if (!fs.existsSync(sidecar)) return true;
  const expected = String(fs.readFileSync(sidecar, "utf8")).trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/i.test(expected)) throw new Error("校验文件格式无效");
  const actual = sha256File(file);
  if (actual !== expected.toLowerCase()) throw new Error(`文件内容与校验值不一致（expected ${expected.slice(0, 12)}…, actual ${actual.slice(0, 12)}…）`);
  return true;
}

function mirrorBase(kind) {
  if (!CONFIG.BACKUP_MIRROR_DIR) return "";
  return path.join(CONFIG.BACKUP_MIRROR_DIR, kind);
}

/** 复制单个文件（及其 .sha256 sidecar）到离卷目录；未配置时 skipped */
export function mirrorFile(kind, srcFile, name = path.basename(srcFile)) {
  const base = mirrorBase(kind);
  if (!base) return { ok: true, skipped: true, dir: null };
  try {
    fs.mkdirSync(base, { recursive: true });
    const dest = path.join(base, name);
    fs.copyFileSync(srcFile, dest);
    if (fs.existsSync(srcFile + ".sha256")) fs.copyFileSync(srcFile + ".sha256", dest + ".sha256");
    return { ok: true, skipped: false, dir: dest };
  } catch (e) {
    return { ok: false, skipped: false, dir: null, error: e && e.message ? e.message : String(e) };
  }
}

/** 递归复制目录到离卷目录；未配置时 skipped */
export function mirrorDir(kind, srcDir, name = path.basename(srcDir)) {
  const base = mirrorBase(kind);
  if (!base) return { ok: true, skipped: true, dir: null };
  try {
    fs.mkdirSync(base, { recursive: true });
    const dest = path.join(base, name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(srcDir, dest, { recursive: true });
    return { ok: true, skipped: false, dir: dest };
  } catch (e) {
    return { ok: false, skipped: false, dir: null, error: e && e.message ? e.message : String(e) };
  }
}

/** 清理离卷目录里超额的旧备份文件（只处理指定前缀/后缀，避免误删同目录其他文件） */
export function pruneMirror(kind, prefix, suffix, keep) {
  const base = mirrorBase(kind);
  if (!base || !fs.existsSync(base)) return;
  try {
    const files = fs.readdirSync(base).filter((n) => n.startsWith(prefix) && n.endsWith(suffix)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      for (const target of [f, f + ".sha256"]) {
        try { fs.unlinkSync(path.join(base, target)); } catch {}
      }
    }
  } catch { /* 离卷清理失败不影响本地备份 */ }
}
