// capabilities/mod.rs - 能力注册表(内置 storage 目录能力 + browser 由 broker/worker 提供)
pub mod broker;
pub mod catalog;
pub mod grants;
pub mod policy;
pub mod runtime;
pub mod scopes;
pub mod tokens;

use crate::config::data_dir;
use crate::error::{AppError, AppResult};
use crate::safe_path::assert_tool_id;
use crate::util;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

pub const CAP_STATUS_IDLE: &str = "idle";
pub const CAP_STATUS_STARTING: &str = "starting";
pub const CAP_STATUS_RUNNING: &str = "running";
pub const CAP_STATUS_RECYCLING: &str = "recycling";
pub const CAP_STATUS_ERROR: &str = "error";

struct StorageState {
    state: String,
    last_error: String,
    epoch: u64,
}

static STORAGE: LazyLock<Mutex<StorageState>> = LazyLock::new(|| {
    Mutex::new(StorageState {
        state: CAP_STATUS_IDLE.to_string(),
        last_error: String::new(),
        epoch: 0,
    })
});
static EPOCH_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn storage_registered() -> bool {
    true
}

/// 单工具数据目录的权威路径(纯函数)
pub fn tool_data_dir(tool_id: &str) -> Result<PathBuf, String> {
    let safe = assert_tool_id(tool_id, "工具 id")?;
    Ok(data_dir().join("tools").join(safe))
}

/// 确保工具数据目录存在(幂等;0700)
pub fn ensure_tool_data_dir(tool_id: &str) -> Result<PathBuf, String> {
    let dir = tool_data_dir(tool_id)?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

pub fn storage_status() -> Value {
    let st = STORAGE.lock().unwrap();
    json!({"state": st.state, "error": st.last_error})
}

/// 懒加载触发:确保能力模块运行,返回能力入口信息
pub fn ensure_capability(name: &str) -> AppResult<Value> {
    if name != "storage" {
        return Err(AppError::bad_request(format!("能力未注册: {}", name)));
    }
    let epoch = EPOCH_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    {
        let mut st = STORAGE.lock().unwrap();
        st.state = CAP_STATUS_RUNNING.to_string();
        st.last_error = String::new();
        st.epoch = epoch;
    }
    // 空闲 10 分钟回收为 idle
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(600)).await;
        let mut st = STORAGE.lock().unwrap();
        if st.epoch == epoch && st.state == CAP_STATUS_RUNNING {
            st.state = CAP_STATUS_IDLE.to_string();
        }
    });
    Ok(json!({
        "name": "storage",
        "status": storage_status(),
        "base": crate::config::data_dir().to_string_lossy(),
    }))
}

/// 全部能力及其状态视图
pub fn capabilities_status() -> Vec<Value> {
    let st = STORAGE.lock().unwrap();
    let err = if st.last_error.is_empty() {
        Value::Null
    } else {
        Value::String(st.last_error.clone())
    };
    vec![json!({
        "name": "storage",
        "status": st.state,
        "error": if err.is_null() { Value::String(String::new()) } else { err },
    })]
}

pub fn _unused() {
    let _ = util::now_ms();
}
