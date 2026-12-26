// lib/ai/policy.js - AI 调用权限策略的唯一来源（REST / MCP 适配器不再各自复制规则）
// scope: read 只读；author 只可新建/更新自己创建的工具；write 保留管理员兼容。

import { getToolOwner } from "../core/tool-meta.js";

export const AI_SCOPES = ["read", "author", "write"];

export function normalizeAiScope(scope) {
  return AI_SCOPES.includes(scope) ? scope : "read";
}

function forbidden(message) {
  const e = new Error(message);
  e.status = 403;
  e.code = "forbidden";
  return e;
}

/** 调用级权限：只读令牌禁止写工具；author 令牌禁止删除工具（归属校验在写事务锁内完成） */
export function authorizeAiInvocation(token, def) {
  if (!token || !def) return;
  const scope = normalizeAiScope(token.scope);
  const readOnly = !!(def.annotations && def.annotations.readOnlyHint === true);
  if (scope === "read" && !readOnly) {
    throw forbidden("令牌为只读(scope=read)，不能调用写工具: " + def.name);
  }
  if (scope === "author" && def.name === "delete_tool") {
    throw forbidden("scope=author 不能删除工具；请使用管理员 scope=write 或在网页端操作");
  }
}
/**
 * 写操作归属校验（必须在 per-tool 锁内调用，避免 TOCTOU）。
 * - write：管理员兼容，放行
 * - read：禁止任何写操作
 * - author：只允许修改自己令牌创建的工具；新建工具在事务成功后登记归属；删除一律禁止
 */
export function assertToolMutationAllowed(token, { id, action }) {
  if (!token) return; // 内部/网页管理员路径
  const scope = normalizeAiScope(token.scope);
  if (scope === "write") return;
  if (scope !== "author") throw forbidden("只读令牌(scope=read)不能执行写操作");
  if (action === "create") return;
  if (action === "delete") {
    throw forbidden("scope=author 不能删除工具；请使用管理员 scope=write 或在网页端操作");
  }
  const meta = getToolOwner(id);
  if (meta.owner === "ai" && meta.ownerTokenId && meta.ownerTokenId === token.id) return;
  throw forbidden("scope=author 只能修改自己创建的工具；该工具归属人工或其他令牌，请在网页端或使用管理员 scope=write 操作");
}
