// ai/tokens.rs - AI 接口访问令牌(data/ai-tokens.json 只存 SHA-256 哈希 + 前缀)
use crate::ai::policy::{normalize_ai_scope, AI_SCOPES};
use crate::config::data_dir;
use crate::util::{self, iso_now, now_ms, random_base64url, random_hex};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::OnceLock;

const TOKEN_PREFIX: &str = "tc_ai_";
const LAST_USE_WRITE_INTERVAL_MS: i64 = 60 * 1000;

#[derive(Clone, Debug)]
pub struct AiToken {
    pub id: String,
    pub name: String,
    pub scope: String,
}

impl AiToken {
    pub fn to_safe_json(&self) -> Value {
        json!({"id": self.id, "name": self.name, "scope": self.scope})
    }
}

fn tokens_file() -> PathBuf {
    data_dir().join("ai-tokens.json")
}

fn lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

fn sha256hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

fn read_all() -> Vec<Value> {
    match util::read_json_file(&tokens_file()) {
        Some(Value::Array(a)) => a,
        _ => vec![],
    }
}

fn write_all(arr: &[Value]) {
    let v = Value::Array(arr.to_vec());
    let _ = util::write_json_atomic(&tokens_file(), &v, Some(0o600));
}

fn safe_record(r: &Value) -> Value {
    let scope = normalize_ai_scope(r.get("scope").and_then(|v| v.as_str()).unwrap_or(""));
    json!({
        "id": r.get("id").cloned().unwrap_or(Value::Null),
        "name": r.get("name").cloned().unwrap_or(Value::Null),
        "prefix": r.get("prefix").cloned().unwrap_or(Value::Null),
        "scope": scope,
        "createdAt": r.get("createdAt").cloned().unwrap_or(Value::Null),
        "lastUsedAt": match r.get("lastUsedAt") {
            Some(v) if !v.is_null() => v.clone(),
            _ => Value::Null,
        },
        "revokedAt": match r.get("revokedAt") {
            Some(v) if !v.is_null() => v.clone(),
            _ => Value::Null,
        },
    })
}

pub fn list_tokens() -> Vec<Value> {
    let _g = lock().lock().unwrap();
    read_all().iter().map(safe_record).collect()
}

/// 生成新令牌;明文仅此一次返回
pub fn create_token(name: Option<&Value>, scope: Option<&Value>) -> Result<(String, Value), String> {
    let name_raw = match name {
        Some(Value::String(s)) => s.clone(),
        Some(v) if !v.is_null() => util::js_string(v),
        _ => String::new(),
    };
    let mut name: String = name_raw.trim().chars().take(60).collect();
    if name.is_empty() {
        name = "default".to_string();
    }
    let raw_scope = match scope {
        None | Some(Value::Null) => "author".to_string(),
        Some(Value::String(s)) if s.is_empty() => "author".to_string(),
        Some(v) => util::js_string(v),
    };
    if !AI_SCOPES.contains(&raw_scope.as_str()) {
        return Err("scope 仅支持 read / author / write".to_string());
    }
    let token = format!("{}{}", TOKEN_PREFIX, random_base64url(32));
    let rec = json!({
        "id": format!("tok-{}", random_hex(6)),
        "name": name,
        "prefix": token.chars().take(12).collect::<String>(),
        "sha256": sha256hex(&token),
        "scope": raw_scope,
        "createdAt": iso_now(),
        "lastUsedAt": Value::Null,
        "revokedAt": Value::Null,
    });
    let _g = lock().lock().unwrap();
    let mut all = read_all();
    let safe = safe_record(&rec);
    all.push(rec);
    write_all(&all);
    Ok((token, safe))
}

fn decode_hex(s: &str) -> Option<Vec<u8>> {
    if s.len() != 64 {
        return None;
    }
    let mut out = Vec::with_capacity(32);
    let b = s.as_bytes();
    let mut i = 0;
    while i < 64 {
        let hi = (b[i] as char).to_digit(16)?;
        let lo = (b[i + 1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
        i += 2;
    }
    Some(out)
}

fn timing_safe_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

/// 校验原始令牌;有效返回安全记录(含 scope)
pub fn verify_token(raw: &str) -> Option<AiToken> {
    let s = raw.trim();
    if s.is_empty() || !s.starts_with(TOKEN_PREFIX) || s.len() < 20 {
        return None;
    }
    let h = decode_hex(&sha256hex(s))?;
    let _g = lock().lock().unwrap();
    let mut all = read_all();
    let mut hit_idx: Option<usize> = None;
    for (i, r) in all.iter().enumerate() {
        if r.get("revokedAt").map(|v| !v.is_null() && util::truthy(v)).unwrap_or(false) {
            continue;
        }
        let sha = match r.get("sha256").and_then(|v| v.as_str()) {
            Some(s) if s.len() == 64 => s,
            _ => continue,
        };
        if let Some(b) = decode_hex(sha) {
            if timing_safe_eq(&b, &h) {
                hit_idx = Some(i);
                break;
            }
        }
    }
    let idx = hit_idx?;
    let now = now_ms();
    let prev = all[idx]
        .get("lastUsedAt")
        .and_then(|v| v.as_str())
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis());
    let need_write = match prev {
        None => true,
        Some(p) => now - p >= LAST_USE_WRITE_INTERVAL_MS,
    };
    if need_write {
        if let Some(obj) = all[idx].as_object_mut() {
            obj.insert("lastUsedAt".into(), Value::String(iso_now()));
        }
        write_all(&all);
    }
    let safe = safe_record(&all[idx]);
    Some(AiToken {
        id: safe.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        name: safe.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        scope: safe.get("scope").and_then(|v| v.as_str()).unwrap_or("read").to_string(),
    })
}

/// 吊销令牌(保留记录)
pub fn revoke_token(id: &str) -> Option<Value> {
    let _g = lock().lock().unwrap();
    let mut all = read_all();
    let idx = all.iter().position(|r| r.get("id").and_then(|v| v.as_str()) == Some(id))?;
    let already = all[idx]
        .get("revokedAt")
        .map(|v| !v.is_null() && util::truthy(v))
        .unwrap_or(false);
    if !already {
        if let Some(obj) = all[idx].as_object_mut() {
            obj.insert("revokedAt".into(), Value::String(iso_now()));
        }
        write_all(&all);
    }
    Some(safe_record(&all[idx]))
}

/// 从 Authorization 头提取 Bearer 令牌
pub fn bearer_from_headers(headers: &http::HeaderMap) -> String {
    let h = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string();
    let re = regex::RegexBuilder::new(r"^Bearer\s+(.+)$").case_insensitive(true).build().unwrap();
    match re.captures(&h) {
        Some(c) => c.get(1).map(|m| m.as_str().trim().to_string()).unwrap_or_default(),
        None => String::new(),
    }
}
