// ai/policy.rs - AI 调用权限策略的唯一来源
use crate::tool_meta::get_tool_owner;
use serde_json::Value;

pub const AI_SCOPES: &[&str] = &["read", "author", "write"];

pub fn normalize_ai_scope(scope: &str) -> String {
    if AI_SCOPES.contains(&scope) {
        scope.to_string()
    } else {
        "read".to_string()
    }
}

fn forbidden(message: impl Into<String>) -> crate::error::AppError {
    crate::error::AppError::new(403, message).with_code("forbidden")
}

/// 调用级权限:只读令牌禁止写工具;author 令牌禁止删除工具
pub fn authorize_ai_invocation(token: Option<&crate::ai::tokens::AiToken>, def: Option<&Value>) -> Result<(), crate::error::AppError> {
    let (Some(token), Some(def)) = (token, def) else {
        return Ok(());
    };
    let scope = normalize_ai_scope(&token.scope);
    let name = def.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let read_only = def
        .get("annotations")
        .and_then(|a| a.get("readOnlyHint"))
        .map(|v| v == &Value::Bool(true))
        .unwrap_or(false);
    if scope == "read" && !read_only {
        return Err(forbidden(format!("令牌为只读(scope=read)，不能调用写工具: {}", name)));
    }
    if scope == "author" && name == "delete_tool" {
        return Err(forbidden("scope=author 不能删除工具；请使用管理员 scope=write 或在网页端操作"));
    }
    Ok(())
}

/// 写操作归属校验(必须在 per-tool 锁内调用)
pub fn assert_tool_mutation_allowed(
    token: Option<&crate::ai::tokens::AiToken>,
    id: &str,
    action: &str,
) -> Result<(), crate::error::AppError> {
    let Some(token) = token else { return Ok(()) };
    let scope = normalize_ai_scope(&token.scope);
    if scope == "write" {
        return Ok(());
    }
    if scope != "author" {
        return Err(forbidden("只读令牌(scope=read)不能执行写操作"));
    }
    if action == "create" {
        return Ok(());
    }
    if action == "delete" {
        return Err(forbidden("scope=author 不能删除工具；请使用管理员 scope=write 或在网页端操作"));
    }
    let meta = get_tool_owner(id);
    if meta.owner == "ai" && meta.owner_token_id.as_deref() == Some(token.id.as_str()) {
        return Ok(());
    }
    Err(forbidden(
        "scope=author 只能修改自己创建的工具；该工具归属人工或其他令牌，请在网页端或使用管理员 scope=write 操作",
    ))
}
