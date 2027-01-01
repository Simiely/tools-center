// util.rs - 通用工具函数(时间/随机/JSON/原子写/JS 语义辅助)
use base64::Engine;
use chrono::{Local, TimeZone, Utc};
use rand::RngCore;
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::path::Path;

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn iso_now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn iso_from_ms(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// 文件名时间戳: ISO 去掉 ':' 与 '.'
pub fn ts_filename() -> String {
    iso_now().replace([':', '.'], "-")
}

pub fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn random_base64url(n: usize) -> String {
    let mut buf = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

pub fn base36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".to_string();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap()
}

pub fn random_tag() -> String {
    format!("{}-{}", base36(now_ms() as u64), &random_hex(2))
}

/// JS 真值判断(JSON 值)
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// JS String(v) 的近似实现
pub fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else {
                let f = n.as_f64().unwrap_or(0.0);
                if f.fract() == 0.0 {
                    format!("{}", f as i64)
                } else {
                    format!("{}", f)
                }
            }
        }
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

pub fn js_string_or_empty(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(v),
    }
}

pub fn get_str(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => js_string(other),
    }
}

pub fn get_bool(v: &Value, key: &str) -> bool {
    v.get(key).map(truthy).unwrap_or(false)
}

pub fn get_i64(v: &Value, key: &str) -> Option<i64> {
    let val = v.get(key)?;
    if let Some(i) = val.as_i64() {
        return Some(i);
    }
    if let Some(f) = val.as_f64() {
        if f.is_finite() {
            return Some(f as i64);
        }
    }
    None
}

pub fn get_string_map(v: &Value, key: &str) -> std::collections::BTreeMap<String, String> {
    let mut out = std::collections::BTreeMap::new();
    if let Some(Value::Object(m)) = v.get(key) {
        for (k, val) in m {
            out.insert(k.clone(), js_string(val));
        }
    }
    out
}

pub fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_else(|_| "null".to_string())
}

/// 原子写文件: 同目录临时文件 + fsync + rename
pub fn write_file_atomic(file: &Path, data: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    let dir = file.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir)?;
    let tmp_name = format!(
        ".{}.{}.{}.{}.tmp",
        file.file_name().and_then(|s| s.to_str()).unwrap_or("f"),
        std::process::id(),
        base36(now_ms() as u64),
        random_hex(4)
    );
    let tmp = dir.join(tmp_name);
    let res = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            if let Some(m) = mode {
                opts.mode(m);
            }
        }
        let _ = mode;
        let mut f = opts.open(&tmp)?;
        f.write_all(data)?;
        let _ = f.sync_all();
        drop(f);
        fs::rename(&tmp, file)?;
        Ok(())
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

pub fn write_json_atomic(file: &Path, obj: &Value, mode: Option<u32>) -> std::io::Result<()> {
    let mut s = serde_json::to_string_pretty(obj).unwrap_or_else(|_| "null".to_string());
    s.push('\n');
    write_file_atomic(file, s.as_bytes(), mode)
}

pub fn read_json_file(file: &Path) -> Option<Value> {
    let text = fs::read_to_string(file).ok()?;
    serde_json::from_str(&text).ok()
}

/// 模拟 Node path.resolve 的简单规范化(处理 . 与 ..)
pub fn normalize_path(p: &Path) -> std::path::PathBuf {
    use std::path::Component;
    let mut out = std::path::PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

pub fn local_date_ymd(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%Y-%m-%d").to_string(),
        None => String::new(),
    }
}

pub fn local_time_hms(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%H:%M:%S").to_string(),
        None => String::new(),
    }
}
