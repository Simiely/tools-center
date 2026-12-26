// lib/ai/policy.js - AI 调用权限策略的唯一来源（REST / MCP 适配器不再各自复制规则）
// 说明：第一阶段行为保持——仅收口既有只读令牌限制；author 作用域与工具归属校验在后续阶段接入。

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