// lib/core/atomic-file.js - 原子写文件（同目录临时文件 + fsync + rename）
// 用于令牌/设置等状态 JSON：避免 writeFileSync 截断写到一半崩溃导致文件损坏。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/**
 * 原子写文件：在目标同目录用唯一临时文件（O_EXCL）写完、fsync 后 rename 覆盖。
 * rename 仅在同一文件系统内原子，因此临时文件必须与目标同目录。
 */
export function writeFileAtomicSync(file, data, { encoding = "utf8", mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", mode);
    fs.writeFileSync(fd, data, typeof data === "string" ? { encoding } : undefined);
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync，不阻塞 */ }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/** 原子写 JSON（2 空格缩进 + 末尾换行） */
export function writeJsonAtomicSync(file, obj, opts = {}) {
  writeFileAtomicSync(file, JSON.stringify(obj, null, 2) + "\n", opts);
}