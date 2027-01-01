// audit.rs - AI 写操作 / 能力运行时审计日志(JSONL 追加,失败不影响主事务)
use crate::config::data_dir;
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

pub fn ai_audit_file() -> PathBuf {
    data_dir().join("audit").join("ai-writes.jsonl")
}

pub fn capability_audit_file() -> PathBuf {
    data_dir().join("audit").join("capabilities.jsonl")
}

fn append_line(file: &PathBuf, entry: &Value) -> bool {
    let Some(dir) = file.parent() else { return false };
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let Ok(mut f) = OpenOptions::new().create(true).append(true).open(file) else {
        return false;
    };
    let line = format!("{}\n", serde_json::to_string(entry).unwrap_or_else(|_| "null".to_string()));
    f.write_all(line.as_bytes()).is_ok()
}

pub fn append_ai_audit(entry: &Value) -> bool {
    append_line(&ai_audit_file(), entry)
}

pub fn append_capability_audit(entry: &Value) -> bool {
    append_line(&capability_audit_file(), entry)
}
