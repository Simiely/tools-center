// lib/capabilities/runtime.js - 工具能力运行时 broker 业务层
// 统一处理：令牌校验（新鲜度）→ scope → 目录/只读工具数据/受控 browser → 审计。
import { getTool } from "../core/registry.js";
import { revisionOfTool } from "../core/tool-revision.js";
import { appendCapabilityAudit } from "../core/audit.js";
import { readToolData } from "../ai/read.js";
import { verifyToken, revokeForTool } from "./tokens.js";
import { scopeSatisfies, requiredScopeForBrowserAction } from "./scopes.js";
import { buildCatalogForToken, catalogText } from "./catalog.js";
import { browserAction } from "./browser-broker.js";

function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

/** 从 Authorization 头解析并校验运行时令牌；失败抛 401 */
export function authenticateRuntimeRequest(req) {
  const h = String((req.headers && req.headers.authorization) || "");
  if (!h.startsWith("Bearer ")) throw httpError(401, "需要能力运行时令牌（Authorization: Bearer <CAP_TOKEN>）", "unauthorized");
  const rec = verifyToken(h.slice(7).trim());
  if (!rec) throw httpError(401, "能力令牌无效或已失效", "token_invalid");
  // 额外新鲜度校验：工具已删除/代码 revision 已变化 → 立即作废
  if (rec.toolId && rec.subject === `tool:${rec.toolId}`) {
    const tool = getTool(rec.toolId);
    if (!tool || !tool.valid) {
      revokeForTool(rec.toolId);
      throw httpError(401, "工具已不存在或配置无效，令牌已作废", "token_stale");
    }
    const rev = revisionOfTool(tool);
    if (rec.revision && rev !== rec.revision) {
      revokeForTool(rec.toolId);
      throw httpError(401, "工具代码已更新，旧令牌已作废", "token_stale");
    }
  }
  return rec;
}

function requireTokenScope(record, required) {
  const scopes = Array.isArray(record.scopes) ? record.scopes : [];
  if (!scopes.some((s) => scopeSatisfies(s, required))) {
    throw httpError(403, `当前令牌不包含 ${required}`, "scope_denied");
  }
}

/** 运行时能力目录 */
export async function runtimeCatalog(record) {
  requireTokenScope(record, "catalog:read");
  const started = Date.now();
  try {
    const catalog = await buildCatalogForToken(record);
    appendCapabilityAudit({
      ts: new Date().toISOString(), kind: "catalog", subject: record.subject,
      toolId: record.toolId || "", action: "catalog", ok: true, durationMs: Date.now() - started,
    });
    return { catalog, text: catalogText(catalog) };
  } catch (e) {
    appendCapabilityAudit({
      ts: new Date().toISOString(), kind: "catalog", subject: record.subject,
      toolId: record.toolId || "", action: "catalog", ok: false, errorCode: e.code || "", error: e.message || String(e),
      durationMs: Date.now() - started,
    });
    throw e;
  }
}

/** 运行时只读工具数据（复用 lib/ai/read.js 的唯一安全执行器） */
export async function runtimeReadData(record, args = {}) {
  requireTokenScope(record, "tool-data:read");
  const toolId = String(args.tool || "").trim();
  const sourceId = String(args.source || "").trim();
  if (!toolId || !sourceId) throw httpError(400, "需要 tool 与 source", "invalid_args");
  const started = Date.now();
  try {
    // caller 用 tool:xxx / platform 主体，不记录令牌片段
    const result = await readToolData(toolId, sourceId, { caller: record.subject });
    appendCapabilityAudit({
      ts: new Date().toISOString(), kind: "tool-data", subject: record.subject,
      toolId: record.toolId || "", action: "read", targetTool: toolId, source: sourceId,
      ok: true, durationMs: Date.now() - started,
    });
    return result;
  } catch (e) {
    appendCapabilityAudit({
      ts: new Date().toISOString(), kind: "tool-data", subject: record.subject,
      toolId: record.toolId || "", action: "read", targetTool: toolId, source: sourceId,
      ok: false, errorCode: e.code || "", error: e.message || String(e), durationMs: Date.now() - started,
    });
    throw e;
  }
}

/** 运行时 browser 动作（browser broker 自身会做 scope/白名单/审计） */
export async function runtimeBrowserAction(record, args = {}, opts = {}) {
  const action = String(args.action || "").trim();
  if (!action) throw httpError(400, "缺少 action", "invalid_args");
  const need = requiredScopeForBrowserAction(action);
  if (!need) throw httpError(400, "不支持的浏览器动作: " + action, "invalid_action");
  requireTokenScope(record, need);
  const { action: _omit, ...params } = args;
  return browserAction(action, params, {
    subject: record.subject,
    toolId: record.toolId || "",
    scope: (record.scopes || []).includes("browser:interact")
      ? "browser:interact"
      : ((record.scopes || []).includes("browser:read") ? "browser:read" : ""),
    baseUrl: opts.baseUrl || "",
  });
}