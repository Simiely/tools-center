// lib/capabilities/grants.js - 管理员能力授权（按 toolId + revision 绑定）
// 权限模型：manifest 声明需求，管理员在 data/capability-grants.json 授权；两者交集才签发浏览器令牌。
// 任何代码更新导致 revision 变化，旧授权自动失效（必须重新授权）。
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "../core/config.js";
import { GRANTABLE_SCOPES, isBrowserScope, scopeSatisfies } from "./scopes.js";

const FILE = path.join(DIRS.data, "capability-grants.json");

function emptyStore() {
  return { version: 1, tools: {} };
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyStore();
  const tools = raw.tools && typeof raw.tools === "object" && !Array.isArray(raw.tools) ? raw.tools : {};
  return { version: 1, tools };
}

export function loadGrants() {
  try {
    return normalizeStore(JSON.parse(fs.readFileSync(FILE, "utf8")));
  } catch {
    return emptyStore();
  }
}

function saveGrants(store) {
  const dir = path.dirname(FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${FILE}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, FILE);
  try { fs.chmodSync(FILE, 0o600); } catch {}
}

function assertGrantable(scope) {
  if (!GRANTABLE_SCOPES.includes(scope) || !isBrowserScope(scope)) {
    throw Object.assign(new Error(`不可授权的 scope: ${scope}（可用: ${GRANTABLE_SCOPES.join(" / ")}）`), { status: 400 });
  }
}

function assertRevision(revision) {
  const r = String(revision || "").trim();
  if (!r) throw Object.assign(new Error("授权必须绑定工具 revision"), { status: 400 });
  return r;
}

/** 授权某工具某 scope 到指定 revision */
export function grantScope(toolId, scope, revision, opts = {}) {
  const id = String(toolId || "").trim();
  if (!id) throw Object.assign(new Error("缺少工具 id"), { status: 400 });
  assertGrantable(scope);
  const rev = assertRevision(revision);
  const store = loadGrants();
  if (!store.tools[id] || typeof store.tools[id] !== "object") store.tools[id] = {};
  store.tools[id][scope] = {
    revision: rev,
    grantedAt: new Date().toISOString(),
    grantedBy: opts.by ? String(opts.by) : "admin",
    ...(Number.isFinite(opts.expiresAt) ? { expiresAt: Math.floor(opts.expiresAt) } : {}),
  };
  saveGrants(store);
  return { toolId: id, scope, revision: rev, ...store.tools[id][scope] };
}

/** 撤销某工具某 scope；返回是否确实撤销 */
export function revokeScope(toolId, scope) {
  const id = String(toolId || "");
  const store = loadGrants();
  if (!store.tools[id] || !store.tools[id][scope]) return false;
  delete store.tools[id][scope];
  if (!Object.keys(store.tools[id]).length) delete store.tools[id];
  saveGrants(store);
  return true;
}

/** 撤销某工具全部浏览器授权 */
export function revokeTool(toolId) {
  const id = String(toolId || "");
  const store = loadGrants();
  if (!store.tools[id]) return false;
  delete store.tools[id];
  saveGrants(store);
  return true;
}

export function listGrants() {
  return loadGrants();
}

function validGrant(grant, revision, now = Date.now()) {
  if (!grant || typeof grant !== "object") return false;
  if (!revision || grant.revision !== revision) return false;
  if (grant.expiresAt && now >= grant.expiresAt) return false;
  return true;
}

/** 工具在某 revision 下有效的浏览器授权 scope 列表 */
export function grantedBrowserScopes(toolId, revision) {
  const id = String(toolId || "");
  const store = loadGrants();
  const rec = store.tools[id] || {};
  return GRANTABLE_SCOPES.filter((s) => validGrant(rec[s], revision));
}

/** 已声明能力是否包含某 scope（browser:interact 声明蕴含 browser:read 需求） */
export function toolRequestsScope(tool, scope) {
  const caps = Array.isArray(tool && tool.capabilities) ? tool.capabilities : [];
  if (scope === "browser:read") {
    return caps.includes("browser:read") || caps.includes("browser:interact");
  }
  return caps.includes(scope);
}

/**
 * 计算工具实际生效的浏览器 scope：
 * 需要 = manifest 声明；允许 = 管理员授权且 revision 匹配；
 * 取满足声明需求的最高授权档位（无则返回空串 = 无浏览器权限）。
 */
export function effectiveBrowserScope(tool, revision) {
  if (!tool || !tool.id || !revision) return "";
  const caps = Array.isArray(tool.capabilities) ? tool.capabilities : [];
  const reqInteract = caps.includes("browser:interact");
  const reqRead = reqInteract || caps.includes("browser:read");
  if (!reqRead) return "";
  const grants = grantedBrowserScopes(tool.id, revision);
  const hasInteract = grants.includes("browser:interact");
  const hasRead = hasInteract || grants.includes("browser:read");
  if (reqInteract && hasInteract) return "browser:interact";
  if (reqRead && hasRead) return "browser:read";
  return "";
}

/** 该授权 scope 是否覆盖工具声明需求（用于授权接口前置校验） */
export function grantCoversRequest(tool, scope) {
  const caps = Array.isArray(tool && tool.capabilities) ? tool.capabilities : [];
  if (scope === "browser:interact") return caps.includes("browser:interact");
  if (scope === "browser:read") return caps.includes("browser:read") || caps.includes("browser:interact");
  return scopeSatisfies(scope, scope);
}