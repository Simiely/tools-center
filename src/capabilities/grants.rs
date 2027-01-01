// capabilities/grants.rs - 管理员能力授权(按 toolId + revision 绑定)
use crate::capabilities::scopes::{scope_satisfies, GRANTABLE_SCOPES};
use crate::config::data_dir;
use crate::error::{AppError, AppResult};
use crate::util::{self, now_ms, read_json_file};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;

fn grants_file() -> PathBuf {
    data_dir().join("capability-grants.json")
}

fn empty_store() -> Value {
    json!({"version": 1, "tools": {}})
}

fn normalize_store(raw: Option<Value>) -> Value {
    let Some(v) = raw else { return empty_store() };
    if !v.is_object() {
        return empty_store();
    }
    let tools = match v.get("tools") {
        Some(Value::Object(m)) => Value::Object(m.clone()),
        _ => Value::Object(Map::new()),
    };
    json!({"version": 1, "tools": tools})
}

pub fn load_grants() -> Value {
    normalize_store(read_json_file(&grants_file()))
}

fn save_grants(store: &Value) {
    let file = grants_file();
    if let Some(dir) = file.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let tmp = file.with_file_name(format!(
        "capability-grants.json.tmp-{}-{}",
        std::process::id(),
        now_ms()
    ));
    let mut s = util::pretty(store);
    s.push('\n');
    if fs::write(&tmp, &s).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        let _ = fs::rename(&tmp, &file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&file, fs::Permissions::from_mode(0o600));
        }
    }
}

fn assert_grantable(scope: &str) -> AppResult<()> {
    if !GRANTABLE_SCOPES.contains(&scope) {
        return Err(AppError::bad_request(format!(
            "不可授权的 scope: {}（可用: {}）",
            scope,
            GRANTABLE_SCOPES.join(" / ")
        )));
    }
    Ok(())
}

/// 授权某工具某 scope 到指定 revision
pub fn grant_scope(tool_id: &str, scope: &str, revision: &str, by: Option<&str>) -> AppResult<Value> {
    let id = tool_id.trim();
    if id.is_empty() {
        return Err(AppError::bad_request("缺少工具 id"));
    }
    assert_grantable(scope)?;
    let rev = revision.trim();
    if rev.is_empty() {
        return Err(AppError::bad_request("授权必须绑定工具 revision"));
    }
    let mut store = load_grants();
    let tools = store.get_mut("tools").and_then(|v| v.as_object_mut());
    let Some(tools) = tools else {
        return Err(AppError::new(500, "授权存储损坏"));
    };
    let entry = tools
        .entry(id.to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    let grant = json!({
        "revision": rev,
        "grantedAt": util::iso_now(),
        "grantedBy": by.unwrap_or("admin"),
    });
    entry
        .as_object_mut()
        .unwrap()
        .insert(scope.to_string(), grant.clone());
    save_grants(&store);
    Ok(json!({
        "toolId": id,
        "scope": scope,
        "revision": rev,
        "grantedAt": grant.get("grantedAt").cloned().unwrap_or(Value::Null),
        "grantedBy": grant.get("grantedBy").cloned().unwrap_or(Value::Null),
    }))
}

/// 撤销某工具某 scope;返回是否确实撤销
pub fn revoke_scope(tool_id: &str, scope: &str) -> bool {
    let mut store = load_grants();
    let Some(tools) = store.get_mut("tools").and_then(|v| v.as_object_mut()) else {
        return false;
    };
    let removed = if let Some(Value::Object(rec)) = tools.get_mut(tool_id) {
        let r = rec.remove(scope).is_some();
        if rec.is_empty() {
            tools.remove(tool_id);
        }
        r
    } else {
        false
    };
    if removed {
        save_grants(&store);
    }
    removed
}

/// 撤销某工具全部浏览器授权
pub fn revoke_tool(tool_id: &str) -> bool {
    let mut store = load_grants();
    let removed = store
        .get_mut("tools")
        .and_then(|v| v.as_object_mut())
        .map(|tools| tools.remove(tool_id).is_some())
        .unwrap_or(false);
    if removed {
        save_grants(&store);
    }
    removed
}

pub fn list_grants() -> Value {
    load_grants()
}

fn valid_grant(grant: Option<&Value>, revision: &str) -> bool {
    let Some(g) = grant else { return false };
    if g.as_object().is_none() {
        return false;
    }
    if revision.is_empty() || g.get("revision").and_then(|v| v.as_str()) != Some(revision) {
        return false;
    }
    if let Some(exp) = g.get("expiresAt").and_then(|v| v.as_f64()) {
        if exp > 0.0 && now_ms() as f64 >= exp {
            return false;
        }
    }
    true
}

/// 工具在某 revision 下有效的浏览器授权 scope 列表
pub fn granted_browser_scopes(tool_id: &str, revision: &str) -> Vec<String> {
    let store = load_grants();
    let rec = store.get("tools").and_then(|t| t.get(tool_id));
    let mut out = Vec::new();
    for s in GRANTABLE_SCOPES {
        let g = rec.and_then(|r| r.get(*s));
        if valid_grant(g, revision) {
            out.push(s.to_string());
        }
    }
    out
}

/// 该授权 scope 是否覆盖工具声明需求(用于授权接口前置校验)
pub fn grant_covers_request(tool: &crate::registry::ToolSpec, scope: &str) -> bool {
    let caps = &tool.capabilities;
    if scope == "browser:interact" {
        return caps.iter().any(|c| c == "browser:interact");
    }
    if scope == "browser:read" {
        return caps.iter().any(|c| c == "browser:read" || c == "browser:interact");
    }
    scope_satisfies(scope, scope)
}

/// 计算工具实际生效的浏览器 scope:声明需求 ∩ 管理员授权(revision 匹配),取满足需求的最高档
pub fn effective_browser_scope(tool: &crate::registry::ToolSpec, revision: Option<&str>) -> String {
    let Some(rev) = revision else {
        return String::new();
    };
    if rev.is_empty() {
        return String::new();
    }
    let caps = &tool.capabilities;
    let req_interact = caps.iter().any(|c| c == "browser:interact");
    let req_read = req_interact || caps.iter().any(|c| c == "browser:read");
    if !req_read {
        return String::new();
    }
    let grants = granted_browser_scopes(&tool.id, rev);
    let has_interact = grants.iter().any(|g| g == "browser:interact");
    let has_read = has_interact || grants.iter().any(|g| g == "browser:read");
    if req_interact && has_interact {
        return "browser:interact".to_string();
    }
    if req_read && has_read {
        return "browser:read".to_string();
    }
    String::new()
}
