// capabilities/scopes.rs - 能力作用域唯一事实源
use serde_json::{json, Value};

pub const MANIFEST_CAPABILITY_SCOPES: &[&str] = &["storage", "browser:read", "browser:interact"];
pub const GRANTABLE_SCOPES: &[&str] = &["browser:read", "browser:interact"];
pub const BASE_RUNTIME_SCOPES: &[&str] = &["catalog:read", "tool-data:read"];
pub const ALL_SCOPES: &[&str] = &[
    "catalog:read",
    "tool-data:read",
    "storage",
    "browser:read",
    "browser:interact",
];
pub const BROWSER_READ_ACTIONS: &[&str] = &["open", "screenshot", "title", "text", "close"];
pub const BROWSER_INTERACT_ACTIONS: &[&str] = &["click", "fill", "press", "scroll"];

pub fn is_scope(scope: &str) -> bool {
    ALL_SCOPES.contains(&scope)
}

pub fn is_browser_scope(scope: &str) -> bool {
    scope == "browser:read" || scope == "browser:interact"
}

pub fn is_manifest_capability(scope: &str) -> bool {
    MANIFEST_CAPABILITY_SCOPES.contains(&scope)
}

/// scope A 是否覆盖 required scope(browser:interact 蕴含 browser:read)
pub fn scope_satisfies(granted: &str, required: &str) -> bool {
    if !is_scope(granted) || !is_scope(required) {
        return false;
    }
    if granted == required {
        return true;
    }
    if granted == "browser:interact" && required == "browser:read" {
        return true;
    }
    false
}

/// 浏览器动作所需的最小 scope;未知动作返回 None(fail closed)
pub fn required_scope_for_browser_action(action: &str) -> Option<&'static str> {
    if BROWSER_READ_ACTIONS.contains(&action) {
        Some("browser:read")
    } else if BROWSER_INTERACT_ACTIONS.contains(&action) {
        Some("browser:interact")
    } else {
        None
    }
}

/// 给定已授予的最高浏览器 scope,返回该动作是否允许
pub fn browser_action_allowed(granted_scope: &str, action: &str) -> bool {
    match required_scope_for_browser_action(action) {
        Some(need) => scope_satisfies(granted_scope, need),
        None => false,
    }
}

/// 校验 manifest/deploy 声明的 capabilities;返回错误数组(空 = 通过)
pub fn validate_capability_declaration(type_: &str, capabilities: Option<&Value>) -> Vec<String> {
    let Some(caps) = capabilities else {
        return vec![];
    };
    let Value::Array(arr) = caps else {
        return vec!["capabilities 需为数组".to_string()];
    };
    if type_ != "app" && !arr.is_empty() {
        return vec!["capabilities 仅支持 app 型工具".to_string()];
    }
    let mut errs = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for c in arr {
        let s = match c {
            Value::String(s) => s,
            _ => {
                errs.push("capabilities 每项需为非空字符串".to_string());
                continue;
            }
        };
        if s.trim().is_empty() {
            errs.push("capabilities 每项需为非空字符串".to_string());
            continue;
        }
        if !is_manifest_capability(s) {
            let hint = if s == "browser" {
                "旧 browser 已拆分为 browser:read / browser:interact".to_string()
            } else {
                format!("可用: {}", MANIFEST_CAPABILITY_SCOPES.join(" / "))
            };
            errs.push(format!("能力声明不支持: {}（{}）", s, hint));
        }
        if !seen.insert(s.clone()) {
            errs.push(format!("capabilities 重复: {}", s));
        }
    }
    errs
}

/// 平台能力目录元数据(供统一目录展示;不含运行状态)
pub fn platform_capability_defs() -> Vec<Value> {
    vec![
        json!({
            "id": "storage",
            "title": "工具存储目录",
            "description": "app 工具专属数据目录；声明即可使用，平台不授予跨工具目录访问。",
            "scopes": ["storage"],
            "actions": ["storage"],
        }),
        json!({
            "id": "browser",
            "title": "受控浏览器",
            "description": "独立 headless worker；按工具授权 scope 与 revision，禁止原始 CDP/JS 执行。",
            "scopes": ["browser:read", "browser:interact"],
            "actions": {
                "browser:read": BROWSER_READ_ACTIONS,
                "browser:interact": BROWSER_INTERACT_ACTIONS,
            },
        }),
    ]
}
