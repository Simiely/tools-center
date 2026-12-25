// lib/core/safe-path.js - 工具 id 与文件路径安全原语（唯一咽喉）
// 所有 "把 id/相对路径拼到磁盘目录" 的地方都走这里：
//   - assertToolId / toolDir：id 白名单 + 目录限定（防 removeTool 幽灵分支路径穿越）
//   - safeRelPath / resolveWritePath / writeFileSafe：相对路径校验 + 拒绝符号链接穿越
//   - realInside：读路径 realpath 包含校验（读写共用同一套边界）
import fs from "node:fs";
import path from "node:path";

export const TOOL_ID_RE = /^[a-z0-9-]+$/;

/** 校验工具 id（白名单：仅 [a-z0-9-] 且非空） */
export function assertToolId(id, label = "工具 id") {
  const s = String(id ?? "").trim();
  if (!TOOL_ID_RE.test(s)) throw new Error(`${label} 需为 [a-z0-9-] 且非空`);
  return s;
}

/** 校验并返回 tools 根下的工具目录（强制为 tools 的直接子目录） */
export function toolDir(root, id) {
  const base = path.resolve(root);
  const safe = assertToolId(id);
  const dir = path.resolve(base, safe);
  if (path.dirname(dir) !== base) throw new Error(`非法工具目录: ${id}`);
  return dir;
}

/** 校验相对路径：拒绝绝对路径、..、空段、反斜杠、NUL；返回 POSIX 风格 */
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

/** target 是否在 root 内（仅词法层面，resolve 后比较） */
export function isInside(root, target) {
  const base = path.resolve(root);
  const t = path.resolve(target);
  const rel = path.relative(base, t);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 读路径：realpath 后必须仍在 root 内（防符号链接逃逸） */
export function realInside(root, target) {
  const realRoot = fs.realpathSync(root);
  const real = fs.realpathSync(target);
  if (!(real === realRoot || real.startsWith(realRoot + path.sep))) throw new Error("路径越界");
  return real;
}

/**
 * 写路径：校验相对路径 + 逐段 lstat（拒绝任何符号链接 / 父级非目录），
 * 返回 root 内的绝对目标路径；不创建目录、不写文件。
 */
export function resolveWritePath(root, rel) {
  const base = path.resolve(root);
  const segs = safeRelPath(rel).split("/");
  let cur = base;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]);
    if (!isInside(base, cur)) throw new Error(`路径越界: ${rel}`);
    let st = null;
    try { st = fs.lstatSync(cur); } catch (e) { if (e.code !== "ENOENT") throw e; }
    if (!st) continue; // 尚未创建：后续段由 mkdir/write 创建
    if (st.isSymbolicLink()) throw new Error(`拒绝写入符号链接路径: ${rel}`);
    if (i < segs.length - 1 && !st.isDirectory()) throw new Error(`父路径不是目录: ${rel}`);
    if (i === segs.length - 1 && st.isDirectory()) throw new Error(`目标是目录: ${rel}`);
  }
  return cur;
}

/**
 * 安全写入文件：拒绝符号链接路径；若目标已存在先 unlink（避免硬链接共享 inode 被截断），
 * 再写入新内容。根目录本身必须已存在。
 */
export function writeFileSafe(root, rel, buf) {
  const base = path.resolve(root);
  const dst = resolveWritePath(base, rel);
  const parent = path.dirname(dst);
  fs.mkdirSync(parent, { recursive: true });
  // mkdir 后再次确认真实父目录仍在 root 内（防并发/遗留链接）
  const realRoot = fs.realpathSync(base);
  const realParent = fs.realpathSync(parent);
  if (!(realParent === realRoot || realParent.startsWith(realRoot + path.sep))) throw new Error(`路径越界: ${rel}`);
  try { fs.unlinkSync(dst); } catch (e) { if (e.code !== "ENOENT") throw e; }
  fs.writeFileSync(dst, buf);
  return dst;
}

/** 复制/硬链接单个文件：同名覆盖；优先硬链接（同盘零拷贝），失败回退复制；错误向上抛 */
export function copyFileOrLink(src, dst, { preferLink = true } = {}) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.rmSync(dst, { force: true }); } catch (e) { if (e.code !== "ENOENT") throw e; }
  if (preferLink) {
    try { fs.linkSync(src, dst); return; } catch { /* 跨盘/不支持硬链接 → 回退复制 */ }
  }
  fs.copyFileSync(src, dst);
}