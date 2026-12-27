// lib/capabilities/tokens.js - 运行时能力令牌（服务端内存态，不落盘）
// 设计：随机不透明令牌，平台只保存 sha256 哈希；工具进程启动时签发、停止/更新/撤销授权即失效。
// 不是长期静态密钥，也不写进 manifest / tool.env / 日志 / 审计。
import crypto from "node:crypto";

const tokens = new Map(); // tokenHash -> record

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token), "utf8").digest("hex");
}

function normalizeScopes(scopes) {
  return [...new Set((Array.isArray(scopes) ? scopes : []).filter((s) => typeof s === "string" && s))];
}

/**
 * 签发令牌。
 * @param {object} opts {subject, toolId?, revision?, scopes, ttlMs?, expiresAt?}
 * @returns {{token:string, record:object}}
 */
export function issueToken(opts = {}) {
  const subject = String(opts.subject || "").trim();
  if (!subject) throw new Error("令牌缺少 subject");
  const token = "tc_cap_" + crypto.randomBytes(32).toString("base64url");
  const now = Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? Math.floor(opts.ttlMs) : 0;
  const expiresAt = Number.isFinite(opts.expiresAt) ? Math.floor(opts.expiresAt) : (ttlMs ? now + ttlMs : 0);
  const record = {
    hash: hashToken(token),
    subject,
    toolId: opts.toolId ? String(opts.toolId) : "",
    revision: opts.revision ? String(opts.revision) : "",
    scopes: normalizeScopes(opts.scopes),
    issuedAt: now,
    expiresAt, // 0 = 不按时间过期（随进程/撤销失效）
  };
  tokens.set(record.hash, record);
  return { token, record: publicRecord(record) };
}

/** 校验令牌；不存在/过期一律返回 null（fail closed） */
export function verifyToken(token) {
  if (typeof token !== "string" || !token.startsWith("tc_cap_")) return null;
  const rec = tokens.get(hashToken(token));
  if (!rec) return null;
  if (rec.expiresAt && Date.now() >= rec.expiresAt) {
    tokens.delete(rec.hash);
    return null;
  }
  return rec;
}

/** 撤销单个原始令牌（需要哈希；一般用 revokeForTool） */
export function revokeToken(token) {
  if (typeof token !== "string" || !token) return 0;
  return tokens.delete(hashToken(token)) ? 1 : 0;
}

/** 按工具撤销全部令牌（停止/重启/删除/授权变更） */
export function revokeForTool(toolId) {
  const id = String(toolId || "");
  let n = 0;
  for (const [h, rec] of tokens) {
    if (rec.toolId === id) {
      tokens.delete(h);
      n++;
    }
  }
  return n;
}

/** 按 subject 撤销（如 platform 一次性令牌） */
export function revokeForSubject(subject) {
  const s = String(subject || "");
  let n = 0;
  for (const [h, rec] of tokens) {
    if (rec.subject === s) {
      tokens.delete(h);
      n++;
    }
  }
  return n;
}

/** 只读快照（不返回哈希/令牌） */
export function listActiveTokens() {
  const now = Date.now();
  const out = [];
  for (const rec of tokens.values()) {
    if (rec.expiresAt && now >= rec.expiresAt) continue;
    out.push(publicRecord(rec));
  }
  return out;
}

export function tokenCount() {
  return tokens.size;
}

/** 仅供测试清理 */
export function resetTokens() {
  tokens.clear();
}

function publicRecord(rec) {
  return {
    subject: rec.subject,
    toolId: rec.toolId,
    revision: rec.revision,
    scopes: [...rec.scopes],
    issuedAt: rec.issuedAt,
    expiresAt: rec.expiresAt,
  };
}