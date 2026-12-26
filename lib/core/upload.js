// lib/core/upload.js - 文件上传与解压(平台零依赖,手写最小 multipart 解析)
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "./config.js";

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 上传体积上限 100MB
export const MAX_EXTRACT_BYTES = 500 * 1024 * 1024; // 解压后总体积上限 500MB(zip 炸弹防护)
const MAX_ZIP_ENTRIES = 10000;

function findEocd(buf) {
  const n = (buf && buf.length) || 0;
  if (n < 22) return -1;
  const tailStart = Math.max(0, n - 22 - 65535);
  for (let i = n - 22; i >= tailStart; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) return i;
  }
  return -1;
}

/** 校验 zip 缓冲(魔数 + EOCD 完整性),下载截断/文件损坏/网络劫持时给出明确原因,而非笼统"解压失败"。
 *  标准 zip:开头 PK\x03\x04(空 zip PK\x05\x06 / 分卷 PK\x07\x08),末尾 22 字节内必有 EOCD(PK\x05\x06,可带最长 64KB 注释)。 */
export function checkZipBuffer(buf) {
  const n = (buf && buf.length) || 0;
  if (n < 22) throw new Error(`上传/下载内容无效(仅 ${n} 字节),可能文件损坏或传输中断`);
  const pk = buf[0] === 0x50 && buf[1] === 0x4b;
  const sigOk = pk && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07) && buf[3] === 0x04;
  if (!sigOk) throw new Error(`上传/下载内容不是 zip 文件(开头魔数 ${buf.subarray(0, 4).toString("hex")},可能文件损坏或传成了网页/其他格式)`);
  if (findEocd(buf) < 0) throw new Error(`上传/下载的 zip 不完整(缺少末尾目录,共 ${n} 字节,疑似被截断)`);
}

/**
 * 解压前预检 zip 中央目录：条目数、解压后总体积、加密/不支持压缩方式、路径穿越、符号链接。
 * 关键：在调用 unzip 落盘前就拦截 zip 炸弹与恶意条目，避免"先解压再统计体积"。
 */
export function precheckZipBuffer(buf, { maxBytes = MAX_EXTRACT_BYTES, maxEntries = MAX_ZIP_ENTRIES } = {}) {
  checkZipBuffer(buf);
  const eocd = findEocd(buf);
  if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0) throw new Error("不支持分卷 zip");
  const entries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error("不支持 ZIP64 格式");
  if (entries > maxEntries) throw new Error(`zip 条目数超限(${entries}>${maxEntries}),疑似 zip 炸弹`);
  if (cdOffset + cdSize > buf.length) throw new Error("zip 中央目录损坏(偏移越界)");
  let pos = cdOffset;
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) throw new Error("zip 中央目录损坏");
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttrs = buf.readUInt32LE(pos + 38);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > buf.length) throw new Error("zip 中央目录损坏(条目越界)");
    if (flags & 0x0001) throw new Error("不支持加密 zip");
    if (method !== 0 && method !== 8) throw new Error("不支持的压缩方式: " + method);
    if (uncompSize === 0xffffffff) throw new Error("不支持 ZIP64 格式");
    const name = buf.subarray(pos + 46, nameEnd).toString("utf8");
    const norm = name.replace(/\\/g, "/");
    if (!norm || norm.includes("\0") || norm.startsWith("/") || /^[a-zA-Z]:/.test(norm)) {
      throw new Error(`zip 条目非法(绝对路径): ${name}`);
    }
    if (norm.split("/").some((seg) => seg === "..")) throw new Error(`zip 条目非法(路径穿越): ${name}`);
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000) throw new Error(`zip 条目非法(符号链接): ${name}`);
    total += uncompSize;
    if (total > maxBytes) throw new Error(`解压体积超限(>${Math.round(maxBytes / 1024 / 1024)}MB),已中止`);
    pos = nameEnd + extraLen + commentLen;
  }
}

/** 递归统计目录总体积 */
function dirSize(dir) {
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const s = fs.statSync(p);
      total += s.isDirectory() ? dirSize(p) : s.size;
      if (total > MAX_EXTRACT_BYTES) break; // 提前退出,防超大目录卡死
    }
  } catch {}
  return total;
}

/** unzip 退出码语义(Info-ZIP):0=成功;1=警告但已解压完成(反斜杠路径分隔符等);>=2=真错误。
 *  2026-08-06 实测:gh-release-center 的 zip 用反斜杠打包,Linux unzip 解压成功但 exit=1。 */
export function isUnzipOk(code) {
  return code === 0 || code === 1;
}

export async function unzipAsync(zipPath, destDir) {
  // 先做中央目录预检：超限/穿越/符号链接/加密在落盘前就拒绝
  precheckZipBuffer(fs.readFileSync(zipPath));
  const before = dirSize(destDir); // 解压前目录体积(可能已有文件,差值即解压增量)
  const cmd = process.platform === "win32" ? "powershell" : "unzip";
  const args = process.platform === "win32"
    ? ["-NoProfile", "-Command", `Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force`]
    : ["-o", "-q", zipPath, "-d", destDir];
  await new Promise((resolve, reject) => {
    let stderr = "";
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (isUnzipOk(code)) resolve();
      else reject(new Error(`解压失败 exit=${code}${stderr ? ": " + stderr.trim().split("\n").pop() : ""}`));
    });
  });
  // 兜底二次校验解压增量（防止工具实现与预检不一致）
  const after = dirSize(destDir);
  if (after - before > MAX_EXTRACT_BYTES) {
    throw new Error(`解压体积超限(>${Math.round(MAX_EXTRACT_BYTES / 1024 / 1024)}MB),已中止`);
  }
}

/** 解析相对路径到 tools/ 或 data/ 根(仅这两个数据根合法),防目录穿越;非法返回 null。
 *  注意：v0.16.x 起旧的 /api/files 任意路径直写旁路已移除，本函数保留仅供兼容引用。 */
export function resolveWithinRoot(rel) {
  const dest = path.resolve(DIRS.tools, "..", rel);
  const roots = [path.resolve(DIRS.tools), path.resolve(DIRS.data)];
  if (!roots.some((r) => dest === r || dest.startsWith(r + path.sep))) return null;
  return dest;
}

/**
 * 在解压目录内定位工具声明文件(tool.json / manifest.json)。
 * 规则:优先顶层;否则在子目录里找(限一层,兼容"zip 带顶层文件夹"的常见打包方式)。
 */
export function findManifest(dir) {
  const names = ["tool.json", "manifest.json"];
  for (const n of names) {
    const p = path.join(dir, n);
    if (fs.existsSync(p)) return { manifestPath: p, toolRoot: dir };
  }
  let sub = null;
  try {
    sub = fs.readdirSync(dir).find((name) => {
      const p = path.join(dir, name);
      return fs.statSync(p).isDirectory();
    });
  } catch {}
  if (sub) {
    for (const n of names) {
      const p = path.join(dir, sub, n);
      if (fs.existsSync(p)) return { manifestPath: p, toolRoot: path.join(dir, sub) };
    }
  }
  return { manifestPath: null, toolRoot: null };
}

/** 收集请求体(字节流,带体积上限) */
export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      chunks.push(c);
      total += c.length;
      if (total > MAX_UPLOAD_BYTES) { reject(new Error("请求体过大(>100MB)")); req.destroy(); }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * 解析 multipart/form-data(最小实现,兼容带引号 boundary)。
 * @returns {Promise<{fields: Object<string,string>, files: Array<{name,filename,data:Buffer}>}>}
 */
export async function parseMultipart(req, contentType) {
  const bm = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundary = "--" + (bm ? (bm[1] || bm[2] || "").trim() : "");
  if (!boundary || boundary === "--") throw new Error("缺少 boundary");
  const buf = await readBody(req);
  const sep = Buffer.from(boundary);
  const parts = [];
  let idx = buf.indexOf(sep);
  while (idx !== -1) {
    const next = buf.indexOf(sep, idx + sep.length);
    if (next === -1) break;
    parts.push(buf.subarray(idx + sep.length, next));
    idx = next;
  }
  const fields = {};
  const files = [];
  for (const part of parts) {
    const headEnd = part.indexOf("\r\n\r\n");
    if (headEnd === -1) continue;
    const header = part.subarray(0, headEnd).toString("utf8");
    const body = part.subarray(headEnd + 4);
    const nm = header.match(/name="([^"]+)"/);
    if (!nm) continue;
    const fm = header.match(/filename="([^"]*)"/);
    if (fm) files.push({ name: nm[1], filename: fm[1], data: body });
    else fields[nm[1]] = body.toString("utf8").trim();
  }
  return { fields, files };
}
