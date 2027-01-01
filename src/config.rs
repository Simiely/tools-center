// config.rs - 全局常量与路径(集中在此,便于调整)
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const APP_NAME: &str = "tools-center";

pub const TOOL_PORT_MIN: i64 = 8100;
pub const TOOL_PORT_MAX: i64 = 8199;
pub const CAP_PORT_MIN: u16 = 8200;
pub const CAP_PORT_MAX: u16 = 8299;

pub const HEALTH_INTERVAL_MS: u64 = 30000;
pub const PROXY_TIMEOUT_MS: u64 = 60000;
pub const LOG_KEEP_DAYS: i64 = 7;
pub const LOG_MEM_LINES: usize = 200;
pub const BACKUP_KEEP: usize = 10;
pub const RESTART_BACKOFF_BASE_MS: u64 = 1000;
pub const RESTART_BACKOFF_MAX_MS: u64 = 30000;
pub const RESTART_MAX_FAILS: u32 = 5;
pub const SIGTERM_GRACE_MS: u64 = 5000;
pub const HEALTH_TIMEOUT_MS: u64 = 3000;
pub const HEALTH_WAIT_MS: u64 = 8000;

#[derive(Clone, Debug)]
pub struct Config {
    pub root: PathBuf,
    pub tools_dir: PathBuf,
    pub data_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub public_dir: PathBuf,
    pub port: u16,
    pub backup_mirror_dir: PathBuf,
}

static CFG: OnceLock<Config> = OnceLock::new();

fn env_path(key: &str) -> Option<PathBuf> {
    match std::env::var(key) {
        Ok(v) if !v.trim().is_empty() => Some(PathBuf::from(v)),
        _ => None,
    }
}

pub fn init(root: PathBuf, port: u16) {
    let data_dir = env_path("DATA_DIR").unwrap_or_else(|| root.join("data"));
    let tools_dir = env_path("TOOLS_DIR").unwrap_or_else(|| root.join("tools"));
    let logs_dir = data_dir.join("logs");
    let public_dir = root.join("public");
    let backup_mirror_dir = env_path("BACKUP_MIRROR_DIR").unwrap_or_default();
    let _ = CFG.set(Config {
        root,
        tools_dir,
        data_dir,
        logs_dir,
        public_dir,
        port,
        backup_mirror_dir,
    });
}

pub fn cfg() -> &'static Config {
    if let Some(c) = CFG.get() {
        return c;
    }
    let _ = CFG.set(Config {
        root: PathBuf::from("."),
        tools_dir: PathBuf::from("tools"),
        data_dir: PathBuf::from("data"),
        logs_dir: PathBuf::from("data/logs"),
        public_dir: PathBuf::from("public"),
        port: 8080,
        backup_mirror_dir: PathBuf::new(),
    });
    CFG.get().unwrap()
}

pub fn root() -> &'static Path {
    &cfg().root
}
pub fn tools_dir() -> &'static Path {
    &cfg().tools_dir
}
pub fn data_dir() -> &'static Path {
    &cfg().data_dir
}
pub fn logs_dir() -> &'static Path {
    &cfg().logs_dir
}
pub fn public_dir() -> &'static Path {
    &cfg().public_dir
}
pub fn port() -> u16 {
    cfg().port
}
