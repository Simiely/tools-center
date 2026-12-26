// lib/core/ai-tokens.js - AI 接口访问令牌（平台内置生成）
// 设计：
//   - 令牌 = "tc_ai_" + 32 字节 CSPRNG(base64url)，约 49 字符；明文只在生成时返回一次
//   - 存储 data/ai-tokens.json 只存 SHA-256 哈希 + 前 12 位前缀（用于列表识别），不落明文
//   - 校验：对全部未吊销记录做哈希 + timingSafeEqual 常量时间比较；失败统一 401
//   - 多把令牌按名称区分（如 dsh-nas / 4070s-agent），可并存、可轮换、可吊销
//   - scope: "author"（默认：新建/更新自己创建的工具，不可删除/改人工工具）| "read"（只读）| "write"（管理员兼容）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DIRS } from "./config.js";
import { writeJsonAtomicSync } from "./atomic-file.js";
import { AI_SCOPES, normalizeAiScope } from "../ai/policy.js";

const TOKEN_PREFIX = "tc_ai_";
const FILE = path.join(DIRS.data, "ai-tokens.json");
export const AI_TOKEN_FILE = FILE;

function readAll() {
  try {
    const arr = JSON.parse(fs.readFileSync(FILE, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function writeAll(arr) {
  // 原子写：同目录临时文件 + fsync + rename，避免进程中断把 ai-tokens.json 写成半截
  writeJsonAtomicSync(FILE, arr, { mode: 0o600 });
}

const LAST_USE_WRITE_INTERVAL_MS = 60 * 1000;

function sha256hex(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function safeRecord(r) {
  return {
    id: r.id, name: r.name, prefix: r.prefix, scope: normalizeAiScope(r.scope),
    createdAt: r.createdAt, lastUsedAt: r.lastUsedAt || null, revokedAt: r.revokedAt || null,
  };
}

/** 列出令牌（不含哈希/明文，安全展示） */
export function listTokens() {
  return readAll().map(safeRecord);
}

/**
 * 生成一把新令牌（明文仅此一次返回）。
 * @param {{name?:string, scope?:string}} opts
 * @returns {{token:string, record:object}}
 */
export function createToken(opts = {}) {
  const name = String(opts.name || "").trim().slice(0, 60) || "default";
  const rawScope = opts.scope === undefined || opts.scope === null || opts.scope === "" ? "author" : String(opts.scope);
  if (!AI_SCOPES.includes(rawScope)) throw new Error("scope 仅支持 read / author / write");
  const scope = rawScope;
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString("base64url");
  const rec = {
    id: "tok-" + crypto.randomBytes(6).toString("hex"),
    name,
    prefix: token.slice(0, 12),
    sha256: sha256hex(token),
    scope,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    revokedAt: null,
  };
  const all = readAll();
  all.push(rec);
  writeAll(all);
  return { token, record: safeRecord(rec) };
}

/**
 * 校验原始令牌。有效返回安全记录（含 scope），无效/已吊销返回 null。
 * 常量时间比较：对全部未吊销记录逐一 timingSafeEqual。
 */
export function verifyToken(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || !s.startsWith(TOKEN_PREFIX) || s.length < 20) return null;
  const h = Buffer.from(sha256hex(s), "hex");
  const all = readAll();
  let hit = null;
  for (const r of all) {
    if (r.revokedAt) continue;
    if (typeof r.sha256 !== "string" || r.sha256.length !== 64) continue;
    const b = Buffer.from(r.sha256, "hex");
    if (b.length === h.length && crypto.timingSafeEqual(b, h)) { hit = r; break; }
  }
  if (!hit) return null;
  const now = Date.now();
  const prev = hit.lastUsedAt ? Date.parse(hit.lastUsedAt) : NaN;
  // 首次使用必落盘（列表立即可见）；后续 60s 内节流，避免每个请求同步重写令牌文件
  if (!Number.isFinite(prev) || now - prev >= LAST_USE_WRITE_INTERVAL_MS) {
    hit.lastUsedAt = new Date(now).toISOString();
    try { writeAll(all); } catch { /* 最近使用时间写入失败不影响鉴权 */ }
  }
  return safeRecord(hit);
}

/** 吊销令牌（保留记录，可从列表看到已吊销；返回 null=不存在） */
export function revokeToken(id) {
  const all = readAll();
  const r = all.find((x) => x.id === String(id || ""));
  if (!r) return null;
  if (!r.revokedAt) {
    r.revokedAt = new Date().toISOString();
    writeAll(all);
  }
  return safeRecord(r);
}

/** 从 Authorization 头提取 Bearer 令牌 */
export function bearerFromHeaders(headers) {
  const h = headers && (headers.authorization || headers.Authorization || "");
  const m = /^Bearer\s+(.+)$/i.exec(String(h || "").trim());
  return m ? m[1].trim() : "";
}