// manifest.rs - 工具声明解析(manifest.json,兼容 V1 tool.json)与归一化
use crate::capabilities::scopes::is_manifest_capability;
use crate::util::{get_bool, get_i64, get_string_map, js_string, truthy};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

#[derive(Clone, Debug)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub desc: String,
    pub group: String,
    pub icon: String,
    pub hidden: bool,
    pub runtime: String,
    pub capabilities: Vec<Value>,
    pub type_: String,
    pub site: String,
    pub entry: Option<String>,
    pub cmd: Vec<String>,
    pub cwd: String,
    pub port: Option<i64>,
    pub health: String,
    pub env: BTreeMap<String, String>,
    pub restart: String,
    pub link_url: String,
    pub url: String,
    pub data_files: Vec<String>,
    pub ai: Option<Value>,
    pub ai_present: bool,
    pub unknown_caps: Vec<String>,
}

impl Manifest {
    pub fn cap_strings(&self) -> Vec<String> {
        self.capabilities
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect()
    }
}

fn truthy_str(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(v) if truthy(v) && !matches!(v, Value::String(_)) => Some(js_string(v)),
        _ => None,
    }
}

/// 归一化后的工具声明(V2 形态,内部统一使用)
pub fn normalize_manifest(raw: Option<&Value>, fallback_id: &str) -> Manifest {
    let empty = Map::new();
    let r = raw.and_then(|v| v.as_object()).unwrap_or(&empty);
    let rv = Value::Object(r.clone());
    let is_v1 = matches!(r.get("type").and_then(|v| v.as_str()), Some("app") | Some("link"));
    let id = truthy_str(r.get("id")).unwrap_or_else(|| fallback_id.to_string());
    let name = truthy_str(r.get("name")).unwrap_or_else(|| fallback_id.to_string());
    let desc = r
        .get("desc")
        .filter(|v| truthy(v))
        .map(js_string)
        .unwrap_or_default();
    let group = truthy_str(r.get("group")).unwrap_or_else(|| "其他".to_string());
    let icon = truthy_str(r.get("icon")).unwrap_or_else(|| "🧰".to_string());
    let hidden = r.get("hidden").map(truthy).unwrap_or(false);
    let runtime = truthy_str(r.get("runtime")).unwrap_or_else(|| "node".to_string());
    let capabilities = match r.get("capabilities") {
        Some(Value::Array(a)) => a.clone(),
        _ => vec![],
    };
    let mut m = Manifest {
        id,
        name,
        desc,
        group,
        icon,
        hidden,
        runtime,
        capabilities,
        type_: "app".to_string(),
        site: "site".to_string(),
        entry: None,
        cmd: vec![],
        cwd: truthy_str(r.get("cwd")).unwrap_or_else(|| ".".to_string()),
        port: r.get("port").and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))),
        health: truthy_str(r.get("health")).unwrap_or_default(),
        env: get_string_map(&rv, "env"),
        restart: truthy_str(r.get("restart")).unwrap_or_else(|| "always".to_string()),
        link_url: truthy_str(r.get("linkUrl")).unwrap_or_default(),
        url: truthy_str(r.get("url")).unwrap_or_default(),
        data_files: match r.get("dataFiles") {
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|x| x.as_str().filter(|s| !s.trim().is_empty()).map(|s| s.to_string()))
                .collect(),
            _ => vec![],
        },
        ai: r.get("ai").cloned(),
        ai_present: r.contains_key("ai"),
        unknown_caps: vec![],
    };
    if is_v1 {
        m.type_ = r.get("type").and_then(|v| v.as_str()).unwrap_or("app").to_string();
        if m.type_ == "link" {
            m.link_url = truthy_str(r.get("url")).unwrap_or_default();
        } else {
            m.cmd = match r.get("cmd") {
                Some(Value::Array(a)) => a.iter().map(js_string).collect(),
                _ => vec![],
            };
            m.capabilities = vec![];
        }
    } else {
        if let Some(entry) = truthy_str(r.get("entry")) {
            let port_arg = if let Some(p) = m.port {
                if p != 0 {
                    Some(p.to_string())
                } else {
                    None
                }
            } else if let Some(Value::String(s)) = r.get("port") {
                if !s.is_empty() {
                    Some(s.clone())
                } else {
                    None
                }
            } else {
                None
            };
            if m.runtime == "rust" {
                // 原生可执行文件：入口即二进制，由平台直接 exec（端口作为 argv[1]）
                let exe = if entry.starts_with('/') || entry.starts_with("./") {
                    entry
                } else {
                    format!("./{}", entry)
                };
                let mut cmd = vec![exe];
                if let Some(p) = port_arg {
                    cmd.push(p);
                }
                m.cmd = cmd;
            } else {
                let run = if m.runtime == "node" { "node".to_string() } else { m.runtime.clone() };
                let mut cmd = vec![run, entry];
                if let Some(p) = port_arg {
                    cmd.push(p);
                }
                m.cmd = cmd;
            }
        }
        if r.get("type").and_then(|v| v.as_str()) == Some("link") {
            m.type_ = "link".to_string();
        }
        if r.get("type").and_then(|v| v.as_str()) == Some("static") {
            m.type_ = "static".to_string();
            m.cmd = vec![];
            m.port = None;
            m.health = String::new();
        }
        if let Some(u) = r.get("url") {
            if truthy(u) {
                m.link_url = js_string(u);
            }
        }
    }
    m.unknown_caps = m
        .capabilities
        .iter()
        .filter_map(|c| c.as_str())
        .filter(|c| !is_manifest_capability(c))
        .map(|c| c.to_string())
        .collect();
    m
}

/// 从工具目录加载并归一化声明;返回 None = 无声明文件
pub fn load_manifest(dir: &Path, fallback_id: &str) -> Option<Manifest> {
    let mf = dir.join("manifest.json");
    if mf.exists() {
        let raw = fs::read_to_string(&mf).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok());
        return Some(normalize_manifest(raw.as_ref(), fallback_id));
    }
    let tf = dir.join("tool.json");
    if tf.exists() {
        let raw = fs::read_to_string(&tf).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok());
        return Some(normalize_manifest(raw.as_ref(), fallback_id));
    }
    None
}

/// link 型跳转地址白名单:仅 http/https 且可解析出主机名
pub fn is_valid_link_url(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() {
        return false;
    }
    match url::Url::parse(s) {
        Ok(u) => (u.scheme() == "http" || u.scheme() == "https") && u.host_str().map(|h| !h.is_empty()).unwrap_or(false),
        Err(_) => false,
    }
}

/// 校验并返回规范化(去首尾空白) link URL
pub fn assert_link_url(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if !is_valid_link_url(s) {
        return Err("链接需 http(s):// 开头且为合法网址".to_string());
    }
    Ok(s.to_string())
}

fn caps_from_spec(spec: &Value) -> Option<Vec<String>> {
    match spec.get("capabilities") {
        None => None,
        Some(Value::Array(a)) => Some(a.iter().map(js_string).collect()),
        Some(_) => Some(vec!["<invalid>".to_string()]),
    }
}

/// 字段校验,返回错误数组(空 = 通过)
pub fn validate(spec: &Value) -> Vec<String> {
    let mut errs = Vec::new();
    let Some(obj) = spec.as_object() else {
        return vec!["需要 tool.json/manifest 内容(JSON 对象)".to_string()];
    };
    let id = obj.get("id").map(js_string).unwrap_or_default();
    if !crate::safe_path::is_valid_tool_id(&id) {
        errs.push("id 需为 [a-z0-9-]".to_string());
    }
    let name = obj.get("name").map(js_string).unwrap_or_default();
    if name.trim().is_empty() {
        errs.push("缺少 name".to_string());
    }
    let type_ = match obj.get("type").and_then(|v| v.as_str()) {
        Some("link") => "link",
        Some("static") => "static",
        _ => "app",
    };
    if type_ == "link" {
        let u = obj
            .get("url")
            .filter(|v| truthy(v))
            .map(js_string)
            .or_else(|| obj.get("linkUrl").filter(|v| truthy(v)).map(js_string))
            .unwrap_or_default();
        if !is_valid_link_url(&u) {
            errs.push("link 型需 url(http(s):// 且为合法网址)".to_string());
        }
    } else if type_ == "static" {
        // static 型:无进程无端口
    } else {
        let has_cmd = matches!(obj.get("cmd"), Some(Value::Array(a)) if !a.is_empty());
        if !has_cmd {
            let has_runtime_entry = obj.get("runtime").map(truthy).unwrap_or(false)
                && obj.get("entry").map(truthy).unwrap_or(false);
            if !has_runtime_entry {
                errs.push("app 型需 cmd(命令数组) 或 runtime+entry".to_string());
            }
        }
        let port_ok = matches!(obj.get("port"), Some(Value::Number(n)) if n.as_i64().map(|p| (crate::config::TOOL_PORT_MIN..=crate::config::TOOL_PORT_MAX).contains(&p)).unwrap_or(false));
        if !port_ok {
            errs.push(format!(
                "port 需在 {}-{} 之间",
                crate::config::TOOL_PORT_MIN,
                crate::config::TOOL_PORT_MAX
            ));
        }
        let has_entry = obj.get("entry").map(truthy).unwrap_or(false);
        let has_runtime = obj.get("runtime").map(truthy).unwrap_or(false);
        if has_entry && !has_runtime {
            errs.push("有 entry 但缺 runtime".to_string());
        }
        if has_runtime {
            let rt = obj.get("runtime").map(js_string).unwrap_or_default();
            if !["node", "python", "deno", "bun", "rust"].contains(&rt.as_str()) {
                errs.push(format!("runtime 仅支持 node/python/deno/bun/rust(当前: {})", rt));
            }
            if rt == "rust" && !has_entry {
                errs.push("runtime=rust 需提供 entry(可执行文件相对路径)".to_string());
            }
        }
    }
    errs.extend(crate::capabilities::scopes::validate_capability_declaration(
        type_,
        obj.get("capabilities"),
    ));
    if type_ == "app" {
        if let Some(caps) = caps_from_spec(spec) {
            if !caps.is_empty() {
                let mut missing = Vec::new();
                for c in &caps {
                    if !is_manifest_capability(c) {
                        missing.push(c.clone());
                    } else if c == "storage" && !crate::capabilities::storage_registered() {
                        missing.push(c.clone());
                    }
                }
                if !missing.is_empty() {
                    errs.push(format!(
                        "能力未注册或声明不支持: {}(可用: {})",
                        missing.join(","),
                        crate::capabilities::scopes::MANIFEST_CAPABILITY_SCOPES.join("/")
                    ));
                }
            }
        }
    }
    errs
}

/// 在线校验:返回 { ok, errors, normalized }
pub fn validate_manifest(raw: &Value) -> Value {
    let errors = validate(raw);
    let ok = errors.is_empty();
    let normalized = if ok {
        let norm = normalize_manifest(Some(raw), "validate");
        let mut m = Map::new();
        m.insert("id".to_string(), Value::String(norm.id.clone()));
        m.insert("name".to_string(), Value::String(norm.name.clone()));
        m.insert("type".to_string(), Value::String(norm.type_.clone()));
        m.insert(
            "port".to_string(),
            norm.port.map(|p| Value::from(p)).unwrap_or(Value::Null),
        );
        m.insert("capabilities".to_string(), Value::Array(norm.capabilities.clone()));
        m.insert("runtime".to_string(), Value::String(norm.runtime.clone()));
        m.insert("entry".to_string(), Value::Null);
        m.insert(
            "cmd".to_string(),
            Value::Array(norm.cmd.iter().map(|s| Value::String(s.clone())).collect()),
        );
        if norm.ai_present {
            m.insert("ai".to_string(), norm.ai.clone().unwrap_or(Value::Null));
        }
        Value::Object(m)
    } else {
        Value::Null
    };
    json!({"ok": ok, "errors": errors, "normalized": normalized})
}

/// 5 位版本号比较(a>b 返回正)
pub fn compare_version(a: &str, b: &str) -> i32 {
    let parse = |s: &str| -> Vec<i64> {
        let t = s.trim_start_matches('v').trim_start_matches('V');
        t.split('.')
            .map(|x| x.parse::<i64>().unwrap_or(0))
            .collect()
    };
    let pa = parse(a);
    let pb = parse(b);
    for i in 0..pa.len().max(pb.len()) {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        if x != y {
            return (x - y) as i32;
        }
    }
    0
}

pub fn _unused_get_bool(v: &Value) -> bool {
    get_bool(v, "x")
}
pub fn _unused_get_i64(v: &Value) -> Option<i64> {
    get_i64(v, "x")
}
