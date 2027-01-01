// capabilities/runtime.rs - 工具能力运行时 broker 业务层
use crate::ai::read::read_tool_data;
use crate::audit::append_capability_audit;
use crate::capabilities::broker::{browser_action, BrowserCtx};
use crate::capabilities::catalog::{build_catalog_for_token, catalog_text};
use crate::capabilities::scopes::{required_scope_for_browser_action, scope_satisfies};
use crate::capabilities::tokens::{revoke_for_tool, verify_token, TokenRec};
use crate::error::{AppError, AppResult};
use crate::registry::get_tool;
use crate::revision::revision_of_tool;
use crate::util::{iso_now, js_string, now_ms, truthy};
use serde_json::{json, Map, Value};

/// 从 Authorization 头解析并校验运行时令牌;失败 401
pub fn authenticate_runtime_request(headers: &http::HeaderMap) -> AppResult<TokenRec> {
    let h = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if !h.starts_with("Bearer ") {
        return Err(AppError::new(401, "需要能力运行时令牌（Authorization: Bearer <CAP_TOKEN>）").with_code("unauthorized"));
    }
    let token = h[7..].trim();
    let Some(rec) = verify_token(token) else {
        return Err(AppError::new(401, "能力令牌无效或已失效").with_code("token_invalid"));
    };
    if !rec.tool_id.is_empty() && rec.subject == format!("tool:{}", rec.tool_id) {
        let Some(tool) = get_tool(&rec.tool_id) else {
            revoke_for_tool(&rec.tool_id);
            return Err(AppError::new(401, "工具已不存在或配置无效，令牌已作废").with_code("token_stale"));
        };
        if !tool.valid {
            revoke_for_tool(&rec.tool_id);
            return Err(AppError::new(401, "工具已不存在或配置无效，令牌已作废").with_code("token_stale"));
        }
        let rev = revision_of_tool(&tool);
        if !rec.revision.is_empty() && rev.as_deref() != Some(rec.revision.as_str()) {
            revoke_for_tool(&rec.tool_id);
            return Err(AppError::new(401, "工具代码已更新，旧令牌已作废").with_code("token_stale"));
        }
    }
    Ok(rec)
}

fn require_token_scope(record: &TokenRec, required: &str) -> AppResult<()> {
    if record.scopes.iter().any(|s| scope_satisfies(s, required)) {
        Ok(())
    } else {
        Err(AppError::new(403, format!("当前令牌不包含 {}", required)).with_code("scope_denied"))
    }
}

/// 运行时能力目录
pub async fn runtime_catalog(record: &TokenRec) -> AppResult<Value> {
    require_token_scope(record, "catalog:read")?;
    let started = now_ms();
    let catalog = build_catalog_for_token(record).await;
    let text = catalog_text(&catalog);
    append_capability_audit(&json!({
        "ts": iso_now(), "kind": "catalog", "subject": record.subject,
        "toolId": record.tool_id, "action": "catalog", "ok": true,
        "durationMs": now_ms() - started,
    }));
    Ok(json!({"catalog": catalog, "text": text}))
}

/// 运行时只读工具数据
pub async fn runtime_read_data(record: &TokenRec, args: &Value) -> AppResult<Value> {
    require_token_scope(record, "tool-data:read")?;
    let tool_id = args.get("tool").map(|v| if v.is_null() { String::new() } else { js_string(v) }).unwrap_or_default();
    let tool_id = if tool_id.trim().is_empty() {
        String::new()
    } else {
        tool_id.trim().to_string()
    };
    let source_id = args.get("source").map(|v| if v.is_null() { String::new() } else { js_string(v) }).unwrap_or_default();
    let source_id = if source_id.trim().is_empty() {
        String::new()
    } else {
        source_id.trim().to_string()
    };
    if tool_id.is_empty() || source_id.is_empty() {
        return Err(AppError::bad_request("需要 tool 与 source").with_code("invalid_args"));
    }
    let started = now_ms();
    match read_tool_data(&tool_id, &source_id, &record.subject).await {
        Ok(result) => {
            append_capability_audit(&json!({
                "ts": iso_now(), "kind": "tool-data", "subject": record.subject,
                "toolId": record.tool_id, "action": "read", "targetTool": tool_id,
                "source": source_id, "ok": true, "durationMs": now_ms() - started,
            }));
            Ok(result)
        }
        Err(e) => {
            append_capability_audit(&json!({
                "ts": iso_now(), "kind": "tool-data", "subject": record.subject,
                "toolId": record.tool_id, "action": "read", "targetTool": tool_id,
                "source": source_id, "ok": false,
                "errorCode": e.code.clone().unwrap_or_default(), "error": e.message,
                "durationMs": now_ms() - started,
            }));
            Err(e)
        }
    }
}

/// 运行时 browser 动作
pub async fn runtime_browser_action(record: &TokenRec, args: &Value, base_url: &str) -> AppResult<Value> {
    let action = args
        .get("action")
        .map(|v| if v.is_null() { String::new() } else { js_string(v) })
        .unwrap_or_default();
    let action = action.trim().to_string();
    if action.is_empty() {
        return Err(AppError::bad_request("缺少 action").with_code("invalid_args"));
    }
    let Some(need) = required_scope_for_browser_action(&action) else {
        return Err(AppError::bad_request(format!("不支持的浏览器动作: {}", action)).with_code("invalid_action"));
    };
    require_token_scope(record, need)?;
    let mut params = Map::new();
    if let Some(obj) = args.as_object() {
        for (k, v) in obj {
            if k != "action" {
                params.insert(k.clone(), v.clone());
            }
        }
    }
    let scope = if record.scopes.iter().any(|s| s == "browser:interact") {
        "browser:interact"
    } else if record.scopes.iter().any(|s| s == "browser:read") {
        "browser:read"
    } else {
        ""
    };
    let ctx = BrowserCtx {
        subject: record.subject.clone(),
        tool_id: record.tool_id.clone(),
        scope: scope.to_string(),
        base_url: base_url.to_string(),
    };
    browser_action(&action, &Value::Object(params), &ctx).await
}

pub fn _unused() -> bool {
    truthy(&Value::Null)
}
