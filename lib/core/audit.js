// lib/core/audit.js - AI 写操作审计日志（JSONL 追加，失败不影响主事务）
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "./config.js";

export const AI_AUDIT_FILE = path.join(DIRS.data, "audit", "ai-writes.jsonl");
export const CAPABILITY_AUDIT_FILE = path.join(DIRS.data, "audit", "capabilities.jsonl");

/** 追加一条审计记录；任何失败都吞掉，避免因为日志影响部署/回滚主流程 */
export function appendAiAudit(entry) {
  try {
    fs.mkdirSync(path.dirname(AI_AUDIT_FILE), { recursive: true });
    fs.appendFileSync(AI_AUDIT_FILE, JSON.stringify(entry) + "\n", "utf8");
    return true;
  } catch { return false; }
}

/** 能力运行时审计（目录/工具数据/浏览器）：JSONL 追加，失败不影响主流程；不记录令牌与 URL query */
export function appendCapabilityAudit(entry) {
  try {
    fs.mkdirSync(path.dirname(CAPABILITY_AUDIT_FILE), { recursive: true });
    fs.appendFileSync(CAPABILITY_AUDIT_FILE, JSON.stringify(entry) + "\n", "utf8");
    return true;
  } catch { return false; }
}
