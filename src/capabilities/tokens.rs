// capabilities/tokens.rs - 运行时能力令牌(服务端内存态,不落盘)
use crate::util::{now_ms, random_base64url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

#[derive(Clone, Debug)]
pub struct TokenRec {
    pub hash: String,
    pub subject: String,
    pub tool_id: String,
    pub revision: String,
    pub scopes: Vec<String>,
    pub issued_at: i64,
    pub expires_at: i64,
}

static TOKENS: LazyLock<Mutex<HashMap<String, TokenRec>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn hash_token(token: &str) -> String {
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

fn normalize_scopes(scopes: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for s in scopes {
        if !s.is_empty() && !out.contains(s) {
            out.push(s.clone());
        }
    }
    out
}

pub struct IssueOpts {
    pub subject: String,
    pub tool_id: String,
    pub revision: String,
    pub scopes: Vec<String>,
    pub ttl_ms: Option<i64>,
    pub expires_at: Option<i64>,
}

/// 签发令牌;返回 (token, 记录 JSON)
pub fn issue_token(opts: IssueOpts) -> Result<(String, Value), String> {
    let subject = opts.subject.trim().to_string();
    if subject.is_empty() {
        return Err("令牌缺少 subject".to_string());
    }
    let token = format!("tc_cap_{}", random_base64url(32));
    let now = now_ms();
    let ttl_ms = opts.ttl_ms.filter(|v| *v > 0).unwrap_or(0);
    let expires_at = opts.expires_at.unwrap_or_else(|| if ttl_ms > 0 { now + ttl_ms } else { 0 });
    let rec = TokenRec {
        hash: hash_token(&token),
        subject,
        tool_id: opts.tool_id,
        revision: opts.revision,
        scopes: normalize_scopes(&opts.scopes),
        issued_at: now,
        expires_at,
    };
    let pubrec = public_record(&rec);
    TOKENS.lock().unwrap().insert(rec.hash.clone(), rec);
    Ok((token, pubrec))
}

pub fn verify_token(token: &str) -> Option<TokenRec> {
    if !token.starts_with("tc_cap_") {
        return None;
    }
    let h = hash_token(token);
    let mut map = TOKENS.lock().unwrap();
    let rec = map.get(&h).cloned()?;
    if rec.expires_at != 0 && now_ms() >= rec.expires_at {
        map.remove(&h);
        return None;
    }
    Some(rec)
}

pub fn revoke_token(token: &str) -> usize {
    if token.is_empty() {
        return 0;
    }
    let h = hash_token(token);
    if TOKENS.lock().unwrap().remove(&h).is_some() { 1 } else { 0 }
}

pub fn revoke_for_tool(tool_id: &str) -> usize {
    let mut map = TOKENS.lock().unwrap();
    let keys: Vec<String> = map.iter().filter(|(_, r)| r.tool_id == tool_id).map(|(k, _)| k.clone()).collect();
    for k in &keys {
        map.remove(k);
    }
    keys.len()
}

pub fn revoke_for_subject(subject: &str) -> usize {
    let mut map = TOKENS.lock().unwrap();
    let keys: Vec<String> = map.iter().filter(|(_, r)| r.subject == subject).map(|(k, _)| k.clone()).collect();
    for k in &keys {
        map.remove(k);
    }
    keys.len()
}

pub fn list_active_tokens() -> Vec<Value> {
    let now = now_ms();
    let map = TOKENS.lock().unwrap();
    map.values()
        .filter(|r| !(r.expires_at != 0 && now >= r.expires_at))
        .map(public_record)
        .collect()
}

pub fn token_count() -> usize {
    TOKENS.lock().unwrap().len()
}

pub fn reset_tokens() {
    TOKENS.lock().unwrap().clear();
}

fn public_record(rec: &TokenRec) -> Value {
    json!({
        "subject": rec.subject,
        "toolId": rec.tool_id,
        "revision": rec.revision,
        "scopes": rec.scopes,
        "issuedAt": rec.issued_at,
        "expiresAt": rec.expires_at,
    })
}
