// lib/core/tool-meta.js - 平台侧工具归属 sidecar（不写入工具自己的 manifest/tool.json，避免被工具/备份覆盖）
// 无记录的工具一律视为 human 所有：存量工具不会被 AI author 令牌接管。
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "./config.js";
import { writeJsonAtomicSync } from "./atomic-file.js";

export const TOOL_META_FILE = path.join(DIRS.data, "tool-meta.json");

function emptyMeta() { return { version: 1, tools: {} }; }

function readMeta() {
  try {
    const raw = JSON.parse(fs.readFileSync(TOOL_META_FILE, "utf8"));
    if (raw && typeof raw === "object" && raw.tools && typeof raw.tools === "object" && !Array.isArray(raw.tools)) {
      return { version: 1, tools: { ...raw.tools } };
    }
  } catch { /* 文件不存在或损坏：按空归属处理，默认 human */ }
  return emptyMeta();
}

function writeMeta(meta) {
  fs.mkdirSync(path.dirname(TOOL_META_FILE), { recursive: true });
  writeJsonAtomicSync(TOOL_META_FILE, { version: 1, tools: meta.tools || {} });
}

/** 查询工具归属；无记录默认 human */
export function getToolOwner(id) {
  const meta = readMeta();
  const rec = meta.tools[id];
  if (!rec || rec.owner !== "ai") return { owner: "human", ownerTokenId: null };
  return { owner: "ai", ownerTokenId: rec.ownerTokenId || null, createdAt: rec.createdAt || null, updatedAt: rec.updatedAt || null };
}

/** 设置归属；owner=human 时清除 sidecar 记录（默认即 human） */
export function setToolOwner(id, { owner = "human", ownerTokenId = null } = {}) {
  const meta = readMeta();
  const now = new Date().toISOString();
  if (owner !== "ai") { delete meta.tools[id]; writeMeta(meta); return { owner: "human", ownerTokenId: null }; }
  const prev = meta.tools[id];
  meta.tools[id] = {
    owner: "ai",
    ownerTokenId: ownerTokenId || null,
    createdAt: prev && prev.createdAt ? prev.createdAt : now,
    updatedAt: now,
  };
  writeMeta(meta);
  return getToolOwner(id);
}

/** 删除工具后清理归属 */
export function clearToolOwner(id) {
  const meta = readMeta();
  if (!Object.prototype.hasOwnProperty.call(meta.tools, id)) return false;
  delete meta.tools[id];
  writeMeta(meta);
  return true;
}
