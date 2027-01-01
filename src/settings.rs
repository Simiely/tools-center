// settings.rs - 功能开关配置 + 对外访问基址
use crate::util::{read_json_file, truthy};
use crate::{config::data_dir, util};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub const MODULES: &[(&str, &str, &str, bool)] = &[
    ("storage", "存储管理", "大弹窗:程序/数据分列、清理、残留回收", true),
    ("backup", "备份", "工具全量备份 zip 与平台数据备份(可还原)", true),
    ("webdav", "WebDAV 云同步", "备份上传/下载到 WebDAV", true),
    ("auth", "管理密码", "密码设置与修改;关闭后所有管理操作免密码", true),
    ("capabilities", "能力模块", "工具可选能力(storage 存储 / browser:read 浏览器只读 / browser:interact 浏览器交互)", true),
    ("import", "在线导入", "拖 zip / Git 仓库 / Release zip 链接导入工具", true),
    ("ai", "AI 接口", "MCP + REST 接口:外部 AI 用令牌创建/更新/托管工具(静态页与 app)", true),
];

pub fn module_keys() -> Vec<&'static str> {
    MODULES.iter().map(|m| m.0).collect()
}

pub fn module_defaults() -> BTreeMap<&'static str, bool> {
    MODULES.iter().map(|m| (m.0, m.3)).collect()
}

/// 前端设置页展示信息(key -> {name, desc})
pub fn module_info() -> Value {
    let mut map = Map::new();
    for (key, name, desc, _) in MODULES {
        map.insert(key.to_string(), json!({"name": name, "desc": desc}));
    }
    Value::Object(map)
}

fn file_path() -> PathBuf {
    data_dir().join("settings.json")
}

fn load_raw() -> Value {
    match read_json_file(&file_path()) {
        Some(v) if v.is_object() => v,
        _ => Value::Object(Map::new()),
    }
}

fn save_raw(raw: &Value) {
    let _ = util::write_file_atomic(
        &file_path(),
        format!("{}\n", util::pretty(raw)).as_bytes(),
        None,
    );
}

/// 对外访问基址(环境变量 PUBLIC_BASE_URL > settings.json 的 publicBaseUrl > 空串)
pub fn get_public_base_url() -> String {
    if let Ok(env) = std::env::var("PUBLIC_BASE_URL") {
        let v = env.trim().trim_end_matches('/').to_string();
        if !v.is_empty() {
            return v;
        }
    }
    let raw = load_raw();
    match raw.get("publicBaseUrl") {
        Some(Value::String(s)) => s.trim().trim_end_matches('/').to_string(),
        _ => String::new(),
    }
}

/// 保存对外访问基址(空串 = 清除;需 http(s):// 开头)
pub fn set_public_base_url(url: &Value) -> Result<String, String> {
    let v = util::js_string_or_empty(Some(url)).trim().trim_end_matches('/').to_string();
    let lower = v.to_lowercase();
    if !v.is_empty() && !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("对外访问地址需 http(s):// 开头".to_string());
    }
    let mut raw = load_raw();
    if !raw.is_object() {
        raw = Value::Object(Map::new());
    }
    if let Value::Object(m) = &mut raw {
        m.insert("publicBaseUrl".to_string(), Value::String(v.clone()));
    }
    save_raw(&raw);
    Ok(v)
}

/// 读取当前模块开关(env 优先 > settings.json > 默认)
pub fn get_modules() -> BTreeMap<String, bool> {
    let raw = load_raw();
    let stored = raw.get("modules").cloned().unwrap_or(Value::Object(Map::new()));
    let mut out = BTreeMap::new();
    for (key, _, _, def) in MODULES {
        let env_key = format!("MODULES_{}", key.to_uppercase());
        if let Ok(env) = std::env::var(&env_key) {
            let on = env != "0" && env.to_lowercase() != "false";
            out.insert(key.to_string(), on);
        } else {
            let v = stored.get(*key);
            let on = match v {
                Some(v) => truthy(v),
                None => *def,
            };
            out.insert(key.to_string(), on);
        }
    }
    out
}

pub fn modules_json() -> Value {
    let mut m = Map::new();
    for (k, v) in get_modules() {
        m.insert(k, Value::Bool(v));
    }
    Value::Object(m)
}

pub fn module_on(key: &str) -> bool {
    get_modules().get(key).copied().unwrap_or(true)
}

/// 更新模块开关(仅接受注册表内的模块;未提供的沿用现值)并落盘
pub fn set_modules(next: Option<&Value>) -> BTreeMap<String, bool> {
    let mut raw = load_raw();
    if !raw.is_object() {
        raw = Value::Object(Map::new());
    }
    let cur = raw.get("modules").cloned().unwrap_or(Value::Object(Map::new()));
    let mut merged = Map::new();
    let mut out = BTreeMap::new();
    for (key, _, _, def) in MODULES {
        let val = match next.and_then(|n| n.get(*key)) {
            Some(v) => truthy(v),
            None => match cur.get(*key) {
                Some(v) => truthy(v),
                None => *def,
            },
        };
        merged.insert(key.to_string(), Value::Bool(val));
        out.insert(key.to_string(), val);
    }
    if let Value::Object(m) = &mut raw {
        m.insert("modules".to_string(), Value::Object(merged));
    }
    save_raw(&raw);
    out
}

pub fn modules_map_json(map: &BTreeMap<String, bool>) -> Value {
    let mut m = Map::new();
    for (k, v) in map {
        m.insert(k.clone(), Value::Bool(*v));
    }
    Value::Object(m)
}

/// 当前请求的对外基址:PUBLIC_BASE_URL / settings > 请求 Host
pub fn request_base_url(headers: &http::HeaderMap) -> String {
    let configured = get_public_base_url();
    if !configured.is_empty() {
        return configured;
    }
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or("").trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http".to_string());
    let host_raw = headers
        .get("x-forwarded-host")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
        .or_else(|| headers.get("host").and_then(|v| v.to_str().ok()).map(|s| s.to_string()))
        .unwrap_or_default();
    let host = host_raw.split(',').next().unwrap_or("").trim().to_string();
    if host.is_empty() {
        String::new()
    } else {
        format!("{}://{}", proto, host)
    }
}
