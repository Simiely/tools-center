// ai/contract.rs - AI 只读数据声明契约(唯一校验与归一化入口)
use serde_json::{json, Map, Value};

pub const AI_CONTRACT_VERSION: i64 = 1;
pub const AI_READ_FORMATS: &[&str] = &["json", "text", "markdown"];
pub const AI_MAX_READ_SOURCES: usize = 20;
pub const AI_READ_TIMEOUT_MS: u64 = 5000;
pub const AI_READ_MAX_BYTES: usize = 512 * 1024;

#[derive(Clone, Debug)]
pub struct AiSource {
    pub id: String,
    pub title: String,
    pub description: String,
    pub path: String,
    pub format: String,
}

impl AiSource {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "title": self.title,
            "description": self.description,
            "path": self.path,
            "format": self.format,
        })
    }
}

#[derive(Clone, Debug)]
pub struct AiContract {
    pub version: i64,
    pub read: Vec<AiSource>,
}

impl AiContract {
    pub fn to_json(&self) -> Value {
        json!({
            "version": self.version,
            "read": self.read.iter().map(|s| s.to_json()).collect::<Vec<_>>(),
        })
    }
}

pub struct ContractResult {
    pub ok: bool,
    pub present: bool,
    pub ai: Option<AiContract>,
    pub errors: Vec<String>,
}

fn is_plain_object(v: &Value) -> bool {
    v.is_object()
}

fn validate_path(raw: Option<&Value>) -> Result<String, String> {
    let Some(Value::String(s)) = raw else {
        return Err("path 需为字符串".to_string());
    };
    let p = s.trim();
    if p.is_empty() {
        return Err("path 不能为空".to_string());
    }
    if p.chars().count() > 200 {
        return Err("path 过长（最多 200 字符）".to_string());
    }
    if !p.starts_with('/') {
        return Err("path 需以 / 开头".to_string());
    }
    if p.ends_with('/') {
        return Err("path 不能以 / 结尾".to_string());
    }
    let re = regex::Regex::new(r"^/[A-Za-z0-9._~\-/]*$").unwrap();
    if !re.is_match(p) {
        return Err("path 含不允许字符（仅允许字母、数字、._~- 与 /，拒绝 ? # % \\ 等）".to_string());
    }
    if p.contains("//") {
        return Err("path 不能包含连续斜杠".to_string());
    }
    let segs: Vec<&str> = p[1..].split('/').collect();
    if segs.iter().any(|s| s.is_empty() || *s == "." || *s == ".." || s.starts_with('.')) {
        return Err("path 不能包含空段、. / .. 或点开头隐藏段".to_string());
    }
    Ok(p.to_string())
}

fn source_id_ok(id: &str) -> bool {
    if id.is_empty() || id.len() > 40 {
        return false;
    }
    let b = id.as_bytes();
    if !(b[0].is_ascii_lowercase() || b[0].is_ascii_digit()) {
        return false;
    }
    b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// 校验并归一化 ai 声明(raw=None 表示未声明)
pub fn validate_ai_contract(raw: Option<&Value>) -> ContractResult {
    let Some(raw) = raw else {
        return ContractResult {
            ok: true,
            present: false,
            ai: None,
            errors: vec![],
        };
    };
    if !is_plain_object(raw) {
        return ContractResult {
            ok: false,
            present: true,
            ai: None,
            errors: vec!["ai 需为对象".to_string()],
        };
    }
    let mut errors: Vec<String> = Vec::new();
    let obj = raw.as_object().unwrap();
    for k in obj.keys() {
        if k != "version" && k != "read" {
            errors.push(format!("ai.{} 不是 v1 允许的字段", k));
        }
    }
    let ver_ok = matches!(obj.get("version"), Some(Value::Number(n)) if n.as_i64() == Some(AI_CONTRACT_VERSION));
    if !ver_ok {
        let cur = obj.get("version").map(crate::util::js_string).unwrap_or_else(|| "undefined".to_string());
        errors.push(format!("ai.version 仅支持 {}（当前：{}）", AI_CONTRACT_VERSION, cur));
    }
    let mut read: Vec<AiSource> = Vec::new();
    match obj.get("read") {
        Some(Value::Array(arr)) => {
            if arr.len() > AI_MAX_READ_SOURCES {
                errors.push(format!("ai.read 最多 {} 个数据源", AI_MAX_READ_SOURCES));
            } else {
                let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
                for (i, item) in arr.iter().enumerate() {
                    let prefix = format!("ai.read[{}]", i);
                    let Some(iobj) = item.as_object() else {
                        errors.push(format!("{} 需为对象", prefix));
                        continue;
                    };
                    for k in iobj.keys() {
                        if !["id", "title", "description", "path", "format"].contains(&k.as_str()) {
                            errors.push(format!("{}.{} 不是 v1 允许的字段", prefix, k));
                        }
                    }
                    let id = match iobj.get("id") {
                        Some(Value::String(s)) => s.trim().to_string(),
                        _ => String::new(),
                    };
                    if !source_id_ok(&id) {
                        errors.push(format!("{}.id 需匹配 [a-z0-9-] 且不超过 40 字符", prefix));
                    } else if seen.contains(&id) {
                        errors.push(format!("{}.id 重复：{}", prefix, id));
                    } else {
                        seen.insert(id.clone());
                    }
                    let title = match iobj.get("title") {
                        Some(Value::String(s)) => s.trim().to_string(),
                        _ => String::new(),
                    };
                    if title.is_empty() {
                        errors.push(format!("{}.title 不能为空", prefix));
                    } else if title.chars().count() > 80 {
                        errors.push(format!("{}.title 过长（最多 80 字符）", prefix));
                    }
                    let mut description = String::new();
                    if let Some(d) = iobj.get("description") {
                        match d {
                            Value::String(s) => {
                                description = s.trim().to_string();
                                if description.chars().count() > 240 {
                                    errors.push(format!("{}.description 过长（最多 240 字符）", prefix));
                                }
                            }
                            _ => errors.push(format!("{}.description 需为字符串", prefix)),
                        }
                    }
                    let path_res = validate_path(iobj.get("path"));
                    if let Err(e) = &path_res {
                        errors.push(format!("{}.path {}", prefix, e));
                    }
                    let format = match iobj.get("format") {
                        Some(Value::String(s)) => s.clone(),
                        _ => String::new(),
                    };
                    let fmt_ok = AI_READ_FORMATS.contains(&format.as_str());
                    if !fmt_ok {
                        errors.push(format!("{}.format 仅支持 {}", prefix, AI_READ_FORMATS.join(" / ")));
                    }
                    if source_id_ok(&id) && !title.is_empty() && path_res.is_ok() && fmt_ok {
                        read.push(AiSource {
                            id,
                            title,
                            description,
                            path: path_res.unwrap(),
                            format,
                        });
                    }
                }
            }
        }
        _ => errors.push("ai.read 需为数组".to_string()),
    }
    if !errors.is_empty() {
        return ContractResult {
            ok: false,
            present: true,
            ai: None,
            errors,
        };
    }
    ContractResult {
        ok: true,
        present: true,
        ai: Some(AiContract {
            version: AI_CONTRACT_VERSION,
            read,
        }),
        errors: vec![],
    }
}

pub fn format_mime(format: &str) -> &'static str {
    match format {
        "json" => "application/json",
        "markdown" => "text/markdown",
        _ => "text/plain",
    }
}

/// 对外工具 schema
pub fn ai_contract_schema() -> Value {
    json!({
        "type": "object",
        "description": "可选：声明 AI 可只读访问的数据源（仅 app 型工具，v1 固定 version:1）。每个数据源只允许站内路径，平台只向 127.0.0.1:<工具端口> 发 GET。",
        "properties": {
            "version": {
                "type": "integer",
                "enum": [AI_CONTRACT_VERSION],
                "description": "契约版本，v1 固定为 1",
            },
            "read": {
                "type": "array",
                "description": format!("只读数据源列表（最多 {} 个）", AI_MAX_READ_SOURCES),
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string", "description": "数据源 id（[a-z0-9-]），工具内唯一"},
                        "title": {"type": "string", "description": "数据源显示名称（最多 80 字）"},
                        "description": {"type": "string", "description": "数据源说明（可选，最多 240 字）"},
                        "path": {"type": "string", "description": "站内只读路径，以 / 开头，如 /api/metrics；拒绝 ..、?、#、协议/主机/端口"},
                        "format": {"type": "string", "enum": AI_READ_FORMATS, "description": "返回格式"},
                    },
                    "required": ["id", "title", "path", "format"],
                    "additionalProperties": false,
                },
            },
        },
        "required": ["version", "read"],
        "additionalProperties": false,
    })
}

pub fn _unused() -> Map<String, Value> {
    Map::new()
}
