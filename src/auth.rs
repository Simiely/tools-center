// auth.rs - 管理员密码(摘要存储,不落明文;scrypt + 随机盐,兼容旧 sha256)
use crate::config::data_dir;
use crate::settings;
use crate::util;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;

const SCRYPT_LOG_N: u8 = 15;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
const SCRYPT_KEYLEN: usize = 32;
const SALT_BYTES: usize = 16;

fn pass_file() -> PathBuf {
    data_dir().join("admin-pass.json")
}

/// scrypt 摘要(确定性:同 pass+同 salt 同输出)
pub fn scrypt_hash(pass: &str, salt: &str) -> String {
    let params = scrypt::Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN).expect("scrypt params");
    let mut out = [0u8; SCRYPT_KEYLEN];
    scrypt::scrypt(pass.as_bytes(), salt.as_bytes(), &params, &mut out).expect("scrypt");
    out.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn load_admin_pass() -> Option<Value> {
    let raw = util::read_json_file(&pass_file())?;
    let obj = raw.as_object()?;
    let hash = obj.get("hash")?;
    if !util::truthy(hash) {
        return None;
    }
    Some(raw)
}

/// 设置密码:写 scrypt(v2) 格式;空密码 = 清除
pub fn save_admin_pass(pass: &str) {
    if pass.trim().is_empty() {
        let _ = fs::remove_file(pass_file());
        return;
    }
    let salt = util::random_hex(SALT_BYTES);
    let rec = json!({
        "v": 2,
        "salt": salt,
        "hash": scrypt_hash(pass, &salt),
    });
    let _ = util::write_json_atomic(&pass_file(), &rec, Some(0o600));
}

/// 旧格式摘要(sha256 无盐)
pub fn hash_pass(pass: &str) -> String {
    let mut h = Sha256::new();
    h.update(pass.as_bytes());
    h.finalize().iter().map(|b| format!("{:02x}", b)).collect()
}

fn decode_hex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let hi = (bytes[i] as char).to_digit(16)?;
        let lo = (bytes[i + 1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
        i += 2;
    }
    Some(out)
}

fn safe_equal_hex(a: &str, b: &str) -> bool {
    let (Some(ba), Some(bb)) = (decode_hex(a), decode_hex(b)) else {
        return false;
    };
    if ba.is_empty() || ba.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..ba.len() {
        diff |= ba[i] ^ bb[i];
    }
    diff == 0
}

/// 校验密码是否匹配;未设置密码时任何输入都通过;旧格式通过后自动升级为新格式
pub fn check_pass(pass: &str) -> bool {
    let Some(rec) = load_admin_pass() else {
        return true;
    };
    let hash = rec.get("hash").and_then(|v| v.as_str()).unwrap_or("");
    let v = rec.get("v").and_then(|v| v.as_i64()).unwrap_or(0);
    let salt = rec.get("salt").and_then(|v| v.as_str()).unwrap_or("");
    if v == 2 && !salt.is_empty() {
        return safe_equal_hex(&scrypt_hash(pass, salt), hash);
    }
    if safe_equal_hex(&hash_pass(pass), hash) {
        save_admin_pass(pass);
        return true;
    }
    false
}

/// 已设置密码时,请求必须携带有效密码(body.pass / body.adminPass / X-Admin-Pass 头)
pub fn pass_ok(body: Option<&Value>, headers: &http::HeaderMap) -> bool {
    if !settings::module_on("auth") {
        return true;
    }
    if load_admin_pass().is_none() {
        return true;
    }
    let body_pass: Option<Value> = body.and_then(|b| {
        if let Some(p) = b.get("pass") {
            if !p.is_null() {
                return Some(p.clone());
            }
        }
        b.get("adminPass").cloned()
    });
    let header_pass = headers
        .get("x-admin-pass")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let p = match body_pass {
        Some(Value::Null) | None => header_pass.to_string(),
        Some(Value::String(s)) if s.is_empty() => header_pass.to_string(),
        Some(other) => util::js_string(&other),
    };
    check_pass(&p)
}

pub struct ChangeResult {
    pub ok: bool,
    pub error: Option<String>,
}

/// 设置/修改密码:校验旧密码(仅当已有密码时) → 写入新密码摘要
pub fn change_admin_pass(old_pass: &str, new_pass: &str) -> ChangeResult {
    if load_admin_pass().is_some() && !check_pass(old_pass) {
        return ChangeResult {
            ok: false,
            error: Some("旧密码错误".to_string()),
        };
    }
    save_admin_pass(new_pass);
    ChangeResult { ok: true, error: None }
}
