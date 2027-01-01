// capabilities/policy.rs - 受控 browser 策略(唯一来源)
use crate::config::{data_dir, port};
use crate::error::{AppError, AppResult};
use crate::settings::get_public_base_url;
use serde_json::{json, Value};
use std::collections::BTreeSet;

fn bool_env(name: &str, fallback: bool) -> bool {
    match std::env::var(name) {
        Ok(v) => {
            if v.is_empty() {
                fallback
            } else {
                !(v == "0" || v.to_lowercase() == "false")
            }
        }
        Err(_) => fallback,
    }
}

fn int_env(name: &str, fallback: i64) -> i64 {
    match std::env::var(name) {
        Ok(v) => {
            let s = v.trim();
            if s.is_empty() {
                return fallback;
            }
            match s.parse::<i64>() {
                Ok(n) if n > 0 => n,
                _ => fallback,
            }
        }
        Err(_) => fallback,
    }
}

fn parse_origins(raw: Option<&Value>) -> Vec<String> {
    let items: Vec<String> = match raw {
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                other => crate::util::js_string(other),
            })
            .collect(),
        Some(v) => crate::util::js_string(v).split(',').map(|s| s.to_string()).collect(),
        None => vec![],
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let s = item.trim();
        if s.is_empty() {
            continue;
        }
        if let Ok(u) = url::Url::parse(s) {
            if u.scheme() != "http" && u.scheme() != "https" {
                continue;
            }
            if u.host_str().map(|h| h.is_empty()).unwrap_or(true) {
                continue;
            }
            let o = u.origin().ascii_serialization();
            if !out.contains(&o) {
                out.push(o);
            }
        }
    }
    out
}

fn read_file_policy() -> Value {
    let p = data_dir().join("browser-policy.json");
    match crate::util::read_json_file(&p) {
        Some(v) if v.is_object() => v,
        _ => json!({}),
    }
}

#[derive(Clone, Debug)]
pub struct BrowserPolicy {
    pub enabled: bool,
    pub worker_url: String,
    pub worker_token: String,
    pub allowed_origins: Vec<String>,
    pub allow_public_internet: bool,
    pub timeout_ms: i64,
    pub max_screenshot_bytes: i64,
    pub max_contexts_per_tool: i64,
    pub max_page_text_bytes: i64,
}

/// 读取当前策略(env 优先于 data/browser-policy.json)
pub fn get_browser_policy() -> BrowserPolicy {
    let file = read_file_policy();
    let enabled = bool_env("BROWSER_ENABLED", file.get("enabled").map(|v| !(v == &Value::Bool(false))).unwrap_or(true));
    let worker_url = match std::env::var("BROWSER_WORKER_URL") {
        Ok(v) if !v.is_empty() => v,
        _ => file.get("workerUrl").map(crate::util::js_string).unwrap_or_default(),
    };
    let worker_url = worker_url.trim().trim_end_matches('/').to_string();
    let worker_token = match std::env::var("BROWSER_WORKER_TOKEN") {
        Ok(v) if !v.is_empty() => v,
        _ => file.get("workerToken").map(crate::util::js_string).unwrap_or_default(),
    };
    let allowed_origins = match std::env::var("BROWSER_ALLOWED_ORIGINS") {
        Ok(v) => parse_origins(Some(&Value::String(v))),
        Err(_) => parse_origins(file.get("allowedOrigins")),
    };
    let allow_public_internet = bool_env(
        "BROWSER_ALLOW_PUBLIC_INTERNET",
        file.get("allowPublicInternet") == Some(&Value::Bool(true)),
    );
    let num_or = |key: &str, env: &str, def: i64| -> i64 {
        let f = file.get(key).and_then(|v| v.as_f64()).filter(|n| n.is_finite()).map(|n| n as i64).unwrap_or(def);
        int_env(env, f)
    };
    BrowserPolicy {
        enabled,
        worker_url,
        worker_token,
        allowed_origins,
        allow_public_internet,
        timeout_ms: num_or("timeoutMs", "BROWSER_TIMEOUT_MS", 20000),
        max_screenshot_bytes: num_or(
            "maxScreenshotBytes",
            "BROWSER_MAX_SCREENSHOT_BYTES",
            5 * 1024 * 1024,
        ),
        max_contexts_per_tool: num_or("maxContextsPerTool", "BROWSER_MAX_CONTEXTS_PER_TOOL", 2),
        max_page_text_bytes: num_or("maxPageTextBytes", "BROWSER_MAX_PAGE_TEXT_BYTES", 256 * 1024),
    }
}

/// 平台自身页面 origin
pub fn platform_origins() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let pub_url = get_public_base_url();
    if !pub_url.is_empty() {
        if let Ok(u) = url::Url::parse(&pub_url) {
            out.push(u.origin().ascii_serialization());
        }
    }
    for o in [
        format!("http://127.0.0.1:{}", port()),
        format!("http://localhost:{}", port()),
    ] {
        if !out.contains(&o) {
            out.push(o);
        }
    }
    out
}

/// 规范化 URL;仅 http/https 且合法 hostname,否则 400
pub fn assert_http_url(raw: &Value) -> AppResult<url::Url> {
    let s = crate::util::js_string(raw).trim().to_string();
    let u = url::Url::parse(&s).map_err(|_| AppError::bad_request("URL 无效").with_code("invalid_url"))?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(AppError::bad_request("仅允许 http/https URL").with_code("invalid_url"));
    }
    if u.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return Err(AppError::bad_request("URL 缺少 hostname").with_code("invalid_url"));
    }
    Ok(u)
}

/// 危险地址(云元数据/链路本地);环回由白名单决定
pub fn is_dangerous_host(hostname: &str) -> bool {
    let h = hostname
        .to_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    if h.is_empty() {
        return true;
    }
    if h == "169.254.169.254" || h == "metadata.google.internal" {
        return true;
    }
    if h == "::1" || h == "0:0:0:0:0:0:0:1" {
        return false;
    }
    if h.starts_with("fe80:") {
        return true;
    }
    if h.starts_with("169.254.") {
        return true;
    }
    false
}

/// 校验工具目标 URL 是否可打开
pub fn is_url_allowed(raw_url: &str, allowed_origins: &[String], allow_public_internet: bool) -> bool {
    let Ok(u) = assert_http_url(&Value::String(raw_url.to_string())) else {
        return false;
    };
    if allow_public_internet {
        if u.username() != "" || u.password().is_some() {
            return false;
        }
        let h = u.host_str().unwrap_or("").to_lowercase().trim_start_matches('[').trim_end_matches(']').to_string();
        if h.is_empty() || h == "localhost" || h.ends_with(".localhost") {
            return false;
        }
        if let Ok(ip) = h.parse::<std::net::IpAddr>() {
            if crate::outbound::is_private_ip(ip) {
                return false;
            }
        }
        return true;
    }
    if is_dangerous_host(u.host_str().unwrap_or("")) {
        return false;
    }
    allowed_origins.contains(&u.origin().ascii_serialization())
}

/// 审计用安全 URL(仅 origin + pathname,不记 query/hash)
pub fn safe_url_for_audit(raw_url: &str) -> String {
    match url::Url::parse(raw_url) {
        Ok(u) => format!("{}{}", u.origin().ascii_serialization(), u.path()),
        Err(_) => String::new(),
    }
}

pub fn _unused_set() -> BTreeSet<String> {
    BTreeSet::new()
}
