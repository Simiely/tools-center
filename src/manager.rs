// manager.rs - 进程监督/对账器(仅 app 型)
// 唯一对账入口 reconcile/reconcile_locked:比较配置指纹与真实进程,串行于 per-tool 锁内。
// 命名约定: *_locked 表示调用方已持有该工具的 per-tool 锁(避免重入死锁)。
use crate::capabilities::grants::effective_browser_scope;
use crate::capabilities::scopes::BASE_RUNTIME_SCOPES;
use crate::capabilities::ensure_tool_data_dir;
use crate::capabilities::tokens::{issue_token, revoke_for_tool, IssueOpts};
use crate::config::{
    HEALTH_INTERVAL_MS, HEALTH_TIMEOUT_MS, HEALTH_WAIT_MS, RESTART_BACKOFF_BASE_MS, RESTART_BACKOFF_MAX_MS,
    RESTART_MAX_FAILS, SIGTERM_GRACE_MS,
};
use crate::lifecycle::is_paused;
use crate::logger::{attach_log_stdout, detach_log};
use crate::registry::{get_tool, list_tools, ToolSpec};
use crate::revision::revision_of_tool;
use crate::util::{now_ms, truthy};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex as TokioMutex, OwnedMutexGuard};

const RETRIES_STABLE_MS: i64 = 3000;

struct RunRec {
    child: Option<tokio::process::Child>,
    pid: Option<u32>,
    gen: u64,
    retries: u32,
    restarting: bool,
    stopped: bool,
    status: String,
    health: String,
    error: String,
    fingerprint: String,
    started_at: i64,
    tool_id: String,
}

impl RunRec {
    fn new() -> Self {
        Self {
            child: None,
            pid: None,
            gen: 0,
            retries: 0,
            restarting: false,
            stopped: true,
            status: "stopped".to_string(),
            health: "unknown".to_string(),
            error: String::new(),
            fingerprint: String::new(),
            started_at: 0,
            tool_id: String::new(),
        }
    }
}

static RUNS: LazyLock<TokioMutex<HashMap<String, RunRec>>> =
    LazyLock::new(|| TokioMutex::new(HashMap::new()));
static LOCKS: LazyLock<StdMutex<HashMap<String, Arc<TokioMutex<()>>>>> =
    LazyLock::new(|| StdMutex::new(HashMap::new()));

/// 获取某工具的串行锁(与 JS withToolLock 对应;调用方持有守卫期间串行)
pub async fn lock_tool(id: &str) -> OwnedMutexGuard<()> {
    let m = {
        let mut map = LOCKS.lock().unwrap();
        map.entry(id.to_string())
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    };
    m.lock_owned().await
}

fn sorted_env(env: &std::collections::BTreeMap<String, String>) -> Vec<Value> {
    env.iter().map(|(k, v)| json!([k, v])).collect()
}

/// 归一化配置指纹:决定是否需要重启进程
fn fingerprint(tool: &ToolSpec) -> String {
    let v = json!({
        "type": tool.type_,
        "dir": tool.dir.to_string_lossy(),
        "cmd": tool.cmd,
        "cwd": tool.cwd,
        "env": sorted_env(&tool.env),
        "port": tool.port,
        "health": tool.health,
        "restart": tool.restart,
        "paused": tool.paused,
        "valid": tool.valid,
    });
    serde_json::to_string(&v).unwrap_or_default()
}

fn is_healthy_state(tool: &ToolSpec, rec: &RunRec) -> bool {
    if rec.child.is_none() || rec.status != "running" {
        return false;
    }
    if tool.health.is_empty() {
        return true;
    }
    rec.health == "ok"
}

/// 子进程基础环境:过滤平台自身密钥/内部配置
fn child_base_env() -> HashMap<String, String> {
    let re = regex::Regex::new(r"(?i)TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION").unwrap();
    let mut env = HashMap::new();
    for (k, v) in std::env::vars() {
        if re.is_match(&k) || k.starts_with("CAP_") || k.starts_with("BROWSER_") {
            continue;
        }
        env.insert(k, v);
    }
    env
}

fn runtime_capability_env(tool: &ToolSpec) -> Result<HashMap<String, String>, String> {
    let revision = revision_of_tool(tool).unwrap_or_default();
    let mut scopes: Vec<String> = BASE_RUNTIME_SCOPES.iter().map(|s| s.to_string()).collect();
    if tool.capabilities.iter().any(|c| c == "storage") {
        scopes.push("storage".to_string());
    }
    let browser_scope = effective_browser_scope(tool, if revision.is_empty() { None } else { Some(&revision) });
    if !browser_scope.is_empty() {
        scopes.push(browser_scope);
    }
    revoke_for_tool(&tool.id);
    let (token, _rec) = issue_token(IssueOpts {
        subject: format!("tool:{}", tool.id),
        tool_id: tool.id.clone(),
        revision,
        scopes,
        ttl_ms: None,
        expires_at: None,
    })?;
    let mut env = HashMap::new();
    env.insert(
        "CAP_BROKER_URL".to_string(),
        format!("http://127.0.0.1:{}/api/capabilities/runtime", crate::config::port()),
    );
    env.insert("CAP_TOKEN".to_string(), token);
    Ok(env)
}

async fn set_rec_error(id: &str, gen: u64, message: String, health: &str) {
    let mut m = RUNS.lock().await;
    if let Some(rec) = m.get_mut(id) {
        if rec.gen == gen {
            rec.status = "error".to_string();
            rec.error = message;
            rec.health = health.to_string();
        }
    }
}

/// 拉起一个子进程;失败返回 false(rec.status=error)
async fn spawn_child(tool: &ToolSpec, fp: &str, reset_retries: bool) -> bool {
    {
        let mut m = RUNS.lock().await;
        let rec = m.entry(tool.id.clone()).or_insert_with(RunRec::new);
        rec.restarting = false;
        if reset_retries {
            rec.retries = 0;
        }
        rec.stopped = false;
        rec.error.clear();
        rec.status = "starting".to_string();
        rec.health = "unknown".to_string();
        rec.fingerprint = fp.to_string();
        rec.started_at = now_ms();
        rec.tool_id = tool.id.clone();
    }
    if tool.cmd.is_empty() || tool.cmd[0].trim().is_empty() {
        set_rec_error(&tool.id, u64::MAX, "cmd 配置无效".to_string(), "unknown").await;
        let mut m = RUNS.lock().await;
        if let Some(rec) = m.get_mut(&tool.id) {
            rec.status = "error".to_string();
            rec.error = "cmd 配置无效".to_string();
        }
        return false;
    }
    if tool.capabilities.iter().any(|c| c == "storage") {
        if let Err(e) = ensure_tool_data_dir(&tool.id) {
            let mut m = RUNS.lock().await;
            if let Some(rec) = m.get_mut(&tool.id) {
                rec.status = "error".to_string();
                rec.health = "down".to_string();
                rec.error = format!("存储目录准备失败: {}", e);
            }
            return false;
        }
    }
    let cap_env = match runtime_capability_env(tool) {
        Ok(e) => e,
        Err(e) => {
            revoke_for_tool(&tool.id);
            let mut m = RUNS.lock().await;
            if let Some(rec) = m.get_mut(&tool.id) {
                rec.status = "error".to_string();
                rec.health = "down".to_string();
                rec.error = format!("能力令牌签发失败: {}", e);
            }
            return false;
        }
    };
    let mut env = child_base_env();
    env.insert("WB_COLLECTOR".to_string(), "file".to_string());
    for (k, v) in &tool.env {
        env.insert(k.clone(), v.clone());
    }
    for (k, v) in cap_env {
        env.insert(k, v);
    }
    let cwd = tool.dir.join(&tool.cwd);
    let mut cmd = tokio::process::Command::new(&tool.cmd[0]);
    cmd.args(&tool.cmd[1..]);
    cmd.current_dir(&cwd);
    cmd.env_clear();
    cmd.envs(&env);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.kill_on_drop(false);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            revoke_for_tool(&tool.id);
            let mut m = RUNS.lock().await;
            if let Some(rec) = m.get_mut(&tool.id) {
                rec.status = "error".to_string();
                rec.health = "unknown".to_string();
                rec.error = e.to_string();
            }
            return false;
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let pid = child.id();
    let gen = {
        let mut m = RUNS.lock().await;
        let rec = m.entry(tool.id.clone()).or_insert_with(RunRec::new);
        rec.gen += 1;
        let gen = rec.gen;
        rec.child = Some(child);
        rec.pid = pid;
        rec.status = "running".to_string();
        rec.health = "unknown".to_string();
        rec.restarting = false;
        gen
    };
    if let Some(so) = stdout {
        attach_log_stdout(tool.id.clone(), so);
    }
    if let Some(se) = stderr {
        attach_log_stdout(tool.id.clone(), se);
    }
    let id_for_mon = tool.id.clone();
    tokio::spawn(monitor_fut(id_for_mon, gen));
    // 稳定计时器:运行足够久且健康后清零崩溃计数
    let id_for_stable = tool.id.clone();
    let has_health = !tool.health.is_empty();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(RETRIES_STABLE_MS as u64)).await;
        let mut m = RUNS.lock().await;
        if let Some(rec) = m.get_mut(&id_for_stable) {
            if rec.gen == gen && rec.status == "running" && (!has_health || rec.health == "ok") {
                rec.retries = 0;
            }
        }
    });
    true
}

fn monitor_fut(id: String, gen: u64) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        monitor_child(id, gen).await;
    })
}

fn restart_reconcile_fut(id: String) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(async move {
        let _ = reconcile(&id).await;
    })
}

async fn monitor_child(id: String, gen: u64) {
    loop {
        tokio::time::sleep(Duration::from_millis(120)).await;
        let state = {
            let mut m = RUNS.lock().await;
            match m.get_mut(&id) {
                None => return,
                Some(rec) => {
                    if rec.gen != gen {
                        return;
                    }
                    let Some(child) = rec.child.as_mut() else {
                        return;
                    };
                    match child.try_wait() {
                        Ok(Some(st)) => Some((st.code(), None)),
                        Ok(None) => None,
                        Err(e) => Some((None, Some(e.to_string()))),
                    }
                }
            }
        };
        if let Some((code, err)) = state {
            handle_exit(&id, gen, code, err).await;
            return;
        }
    }
}

async fn handle_exit(id: &str, gen: u64, code: Option<i32>, err: Option<String>) {
    let mut m = RUNS.lock().await;
    let Some(rec) = m.get_mut(id) else { return };
    if rec.gen != gen {
        return;
    }
    let tool_id = rec.tool_id.clone();
    if !tool_id.is_empty() {
        revoke_for_tool(&tool_id);
    }
    rec.child.take();
    rec.pid = None;
    rec.gen += 1;
    let new_gen = rec.gen;
    rec.restarting = false;
    if let Some(e) = err {
        rec.status = "error".to_string();
        rec.error = e;
        rec.health = "down".to_string();
        return;
    }
    if rec.stopped {
        rec.status = "stopped".to_string();
        rec.health = "unknown".to_string();
        return;
    }
    let Some(latest) = get_tool(id) else {
        rec.status = "stopped".to_string();
        rec.health = "unknown".to_string();
        return;
    };
    if latest.paused || is_paused(id) {
        rec.status = "stopped".to_string();
        rec.health = "unknown".to_string();
        return;
    }
    let code = code.unwrap_or(-1);
    let should_restart = latest.restart == "always" || (latest.restart == "on-failure" && code != 0);
    if !should_restart {
        rec.status = "stopped".to_string();
        rec.health = "down".to_string();
        return;
    }
    rec.retries += 1;
    if rec.retries > RESTART_MAX_FAILS {
        rec.status = "error".to_string();
        rec.error = format!("连续启动失败 {} 次,已停止拉起", rec.retries);
        rec.health = "down".to_string();
        return;
    }
    let delay = (RESTART_BACKOFF_BASE_MS * 2u64.pow(rec.retries - 1)).min(RESTART_BACKOFF_MAX_MS);
    rec.status = format!("restarting({})", rec.retries);
    rec.health = "down".to_string();
    rec.restarting = true;
    drop(m);
    let id = id.to_string();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        let proceed = {
            let mut m = RUNS.lock().await;
            match m.get_mut(&id) {
                Some(rec) if rec.gen == new_gen && !rec.stopped && rec.restarting => {
                    rec.restarting = false;
                    true
                }
                _ => false,
            }
        };
        if proceed {
            restart_reconcile_fut(id).await;
        }
    });
}

async fn check_exited(id: &str, gen0: u64) -> bool {
    let mut m = RUNS.lock().await;
    let Some(rec) = m.get_mut(id) else { return true };
    if rec.gen != gen0 {
        return true;
    }
    let Some(child) = rec.child.as_mut() else { return true };
    matches!(child.try_wait(), Ok(Some(_)) | Err(_))
}

/// 停止子进程并等待退出:SIGTERM → grace 后 SIGKILL → 再等 1s
pub async fn stop_locked(id: &str) {
    let (has_child, gen0, pid) = {
        let mut m = RUNS.lock().await;
        let Some(rec) = m.get_mut(id) else { return };
        rec.stopped = true;
        rec.restarting = false;
        if !rec.tool_id.is_empty() {
            revoke_for_tool(&rec.tool_id);
        }
        (rec.child.is_some(), rec.gen, rec.pid)
    };
    if !has_child {
        let mut m = RUNS.lock().await;
        if let Some(rec) = m.get_mut(id) {
            if rec.gen == gen0 {
                rec.status = "stopped".to_string();
                rec.health = "unknown".to_string();
            }
        }
        return;
    }
    {
        let mut m = RUNS.lock().await;
        if let Some(rec) = m.get_mut(id) {
            if rec.gen == gen0 {
                rec.status = "stopping".to_string();
            }
        }
    }
    #[cfg(unix)]
    {
        if let Some(p) = pid {
            unsafe {
                libc::kill(p as i32, libc::SIGTERM);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let mut m = RUNS.lock().await;
        if let Some(rec) = m.get_mut(id) {
            if rec.gen == gen0 {
                if let Some(c) = rec.child.as_mut() {
                    let _ = c.start_kill();
                }
            }
        }
    }
    let grace_deadline = Instant::now() + Duration::from_millis(SIGTERM_GRACE_MS);
    loop {
        if check_exited(id, gen0).await {
            break;
        }
        if Instant::now() >= grace_deadline {
            {
                let mut m = RUNS.lock().await;
                if let Some(rec) = m.get_mut(id) {
                    if rec.gen == gen0 {
                        if let Some(c) = rec.child.as_mut() {
                            let _ = c.start_kill();
                        }
                    }
                }
            }
            let hard = Instant::now() + Duration::from_millis(1000);
            loop {
                if check_exited(id, gen0).await {
                    break;
                }
                if Instant::now() >= hard {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    {
        let mut m = RUNS.lock().await;
        if let Some(rec) = m.get_mut(id) {
            if rec.gen == gen0 {
                rec.child.take();
                rec.pid = None;
                rec.gen += 1;
                rec.status = "stopped".to_string();
                rec.health = "unknown".to_string();
                rec.restarting = false;
            }
        }
    }
}

/// 对外停止(获取 per-tool 锁)
pub async fn stop(id: &str) {
    let _g = lock_tool(id).await;
    stop_locked(id).await;
}

/// 单次健康探测:立即写回 rec.health;健康且已稳定运行才清零 retries
async fn probe_health_internal(tool: &ToolSpec, id: &str, gen: u64) -> bool {
    {
        let m = RUNS.lock().await;
        match m.get(id) {
            Some(rec) if rec.gen == gen && rec.child.is_some() => {}
            _ => return false,
        }
    }
    if tool.health.is_empty() {
        let ok = {
            let mut m = RUNS.lock().await;
            match m.get_mut(id) {
                Some(rec) if rec.gen == gen && rec.child.is_some() => {
                    let ok = rec.status == "running";
                    rec.health = if ok { "ok".to_string() } else { "down".to_string() };
                    if ok && now_ms() - rec.started_at >= RETRIES_STABLE_MS {
                        rec.retries = 0;
                    }
                    ok
                }
                _ => return false,
            }
        };
        return ok;
    }
    let Some(port) = tool.port else { return false };
    let url = format!("http://127.0.0.1:{}{}", port, tool.health);
    let ok = match reqwest::Client::builder()
        .timeout(Duration::from_millis(HEALTH_TIMEOUT_MS))
        .no_proxy()
        .build()
    {
        Ok(client) => matches!(client.get(&url).send().await, Ok(r) if r.status().is_success()),
        Err(_) => false,
    };
    let mut m = RUNS.lock().await;
    if let Some(rec) = m.get_mut(id) {
        if rec.gen == gen && rec.child.is_some() {
            rec.health = if ok { "ok".to_string() } else { "down".to_string() };
            if ok && rec.status == "running" && now_ms() - rec.started_at >= RETRIES_STABLE_MS {
                rec.retries = 0;
            }
        }
    }
    ok
}

async fn wait_healthy_for(tool: &ToolSpec, id: &str, gen: u64, timeout_ms: u64) -> bool {
    if tool.health.is_empty() {
        tokio::time::sleep(Duration::from_millis(300)).await;
        let mut m = RUNS.lock().await;
        if let Some(rec) = m.get_mut(id) {
            if rec.gen == gen && rec.child.is_some() && rec.status == "running" {
                rec.health = "ok".to_string();
                return true;
            }
        }
        return false;
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        {
            let m = RUNS.lock().await;
            match m.get(id) {
                Some(rec) if rec.gen == gen && rec.child.is_some() && rec.status != "error" => {}
                _ => return false,
            }
        }
        if probe_health_internal(tool, id, gen).await {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

pub async fn probe_health(tool: &ToolSpec) -> bool {
    if tool.type_ != "app" {
        return false;
    }
    let gen = {
        let m = RUNS.lock().await;
        match m.get(&tool.id) {
            Some(rec) if rec.child.is_some() => rec.gen,
            _ => return false,
        }
    };
    probe_health_internal(tool, &tool.id, gen).await
}

pub async fn wait_healthy(tool: &ToolSpec, timeout_ms: u64) -> bool {
    if tool.type_ != "app" {
        return true;
    }
    let gen = {
        let m = RUNS.lock().await;
        m.get(&tool.id).and_then(|r| if r.child.is_some() { Some(r.gen) } else { None })
    };
    if let Some(g) = gen {
        return wait_healthy_for(tool, &tool.id, g, timeout_ms).await;
    }
    match reconcile(&tool.id).await {
        Some(r) => r.healthy,
        None => false,
    }
}

/// 对外:对当前运行中的 app 工具做一次健康探测
pub async fn probe_health_by_tool(tool: &ToolSpec) -> bool {
    probe_health(tool).await
}

#[derive(Clone, Debug)]
pub struct ReconcileResult {
    pub changed: bool,
    pub started: bool,
    pub healthy: bool,
    pub ok: bool,
    pub paused: bool,
    pub status: String,
    pub health: String,
    pub error: String,
}

async fn snapshot_rec(id: &str) -> Option<(String, String, String, bool, bool)> {
    let m = RUNS.lock().await;
    m.get(id).map(|r| {
        (
            r.status.clone(),
            r.health.clone(),
            r.error.clone(),
            r.stopped,
            r.restarting,
        )
    })
}

/// 对账单个 app 工具(调用方持有 per-tool 锁)
pub async fn reconcile_locked(id: &str) -> Option<ReconcileResult> {
    let tool = get_tool(id);
    let Some(tool) = tool else {
        stop_locked(id).await;
        {
            let mut m = RUNS.lock().await;
            m.remove(id);
        }
        detach_log(id);
        return None;
    };
    if tool.type_ != "app" || !tool.valid {
        stop_locked(id).await;
        {
            let mut m = RUNS.lock().await;
            m.remove(id);
        }
        detach_log(id);
        return None;
    }
    let fp = fingerprint(&tool);
    {
        let mut m = RUNS.lock().await;
        let rec = m.entry(id.to_string()).or_insert_with(RunRec::new);
        rec.tool_id = tool.id.clone();
    }
    if tool.paused || is_paused(id) {
        let has_child = {
            let mut m = RUNS.lock().await;
            if let Some(rec) = m.get_mut(id) {
                rec.fingerprint = fp;
                rec.restarting = false;
                rec.status = "stopped".to_string();
                rec.health = "unknown".to_string();
                rec.child.is_some()
            } else {
                false
            }
        };
        if has_child {
            stop_locked(id).await;
        }
        let (status, health, error) = snapshot_rec(id)
            .await
            .map(|(s, h, e, _, _)| (s, h, e))
            .unwrap_or(("stopped".into(), "unknown".into(), String::new()));
        return Some(ReconcileResult {
            changed: true,
            started: false,
            healthy: false,
            ok: true,
            paused: true,
            status,
            health,
            error,
        });
    }
    let (has_child, fp_changed, waiting, was_error, snap) = {
        let mut m = RUNS.lock().await;
        let rec = m.entry(id.to_string()).or_insert_with(RunRec::new);
        rec.tool_id = tool.id.clone();
        let fp_changed = rec.fingerprint != fp;
        (
            rec.child.is_some(),
            fp_changed,
            rec.restarting && rec.child.is_none(),
            !fp_changed && rec.status == "error" && rec.child.is_none(),
            (
                rec.status.clone(),
                rec.health.clone(),
                rec.error.clone(),
                rec.gen,
            ),
        )
    };
    if has_child {
        if !fp_changed {
            let mut m = RUNS.lock().await;
            let rec = m.get(id).unwrap();
            let healthy = is_healthy_state(&tool, rec);
            return Some(ReconcileResult {
                changed: false,
                started: false,
                healthy,
                ok: true,
                paused: false,
                status: snap.0,
                health: snap.1,
                error: snap.2,
            });
        }
        stop_locked(id).await;
    } else if waiting {
        return Some(ReconcileResult {
            changed: false,
            started: false,
            healthy: false,
            ok: true,
            paused: false,
            status: snap.0,
            health: snap.1,
            error: snap.2,
        });
    } else if was_error {
        return Some(ReconcileResult {
            changed: false,
            started: false,
            healthy: false,
            ok: false,
            paused: false,
            status: snap.0,
            health: snap.1,
            error: snap.2,
        });
    }
    if fp_changed {
        let mut m = RUNS.lock().await;
        if let Some(rec) = m.get_mut(id) {
            rec.retries = 0;
        }
    }
    if !spawn_child(&tool, &fp, fp_changed).await {
        let (status, health, error) = snapshot_rec(id)
            .await
            .map(|(s, h, e, _, _)| (s, h, e))
            .unwrap_or(("error".into(), "unknown".into(), String::new()));
        return Some(ReconcileResult {
            changed: true,
            started: false,
            healthy: false,
            ok: false,
            paused: false,
            status,
            health,
            error,
        });
    }
    // 读取最新 gen
    let gen = {
        let m = RUNS.lock().await;
        m.get(id).map(|r| r.gen).unwrap_or(0)
    };
    let healthy = wait_healthy_for(&tool, id, gen, HEALTH_WAIT_MS).await;
    let (status, health, error) = snapshot_rec(id)
        .await
        .map(|(s, h, e, _, _)| (s, h, e))
        .unwrap_or(("running".into(), "unknown".into(), String::new()));
    Some(ReconcileResult {
        changed: true,
        started: true,
        healthy,
        ok: healthy,
        paused: false,
        status,
        health,
        error,
    })
}

/// 对外对账(获取 per-tool 锁)
pub async fn reconcile(id: &str) -> Option<ReconcileResult> {
    let _g = lock_tool(id).await;
    reconcile_locked(id).await
}

/// 强制重启(调用方持有 per-tool 锁)
pub async fn restart_locked(id: &str, tool_opt: Option<ToolSpec>) -> ReconcileResult {
    let tool = tool_opt.or_else(|| get_tool(id));
    let Some(tool) = tool else {
        return ReconcileResult {
            changed: false,
            started: false,
            healthy: false,
            ok: false,
            paused: false,
            status: "error".into(),
            health: "unknown".into(),
            error: format!("工具不存在: {}", id),
        };
    };
    if tool.type_ != "app" || !tool.valid {
        return ReconcileResult {
            changed: false,
            started: false,
            healthy: false,
            ok: false,
            paused: false,
            status: "error".into(),
            health: "unknown".into(),
            error: "工具不存在或不是有效 app 型".to_string(),
        };
    }
    let fp = fingerprint(&tool);
    stop_locked(id).await;
    {
        let mut m = RUNS.lock().await;
        let rec = m.entry(id.to_string()).or_insert_with(RunRec::new);
        rec.retries = 0;
        rec.error.clear();
        rec.tool_id = tool.id.clone();
        if tool.paused || is_paused(id) {
            rec.fingerprint = fp.clone();
            rec.status = "stopped".to_string();
            rec.health = "unknown".to_string();
        }
    }
    if tool.paused || is_paused(id) {
        return ReconcileResult {
            changed: true,
            started: false,
            healthy: false,
            ok: true,
            paused: true,
            status: "stopped".into(),
            health: "unknown".into(),
            error: String::new(),
        };
    }
    if !spawn_child(&tool, &fp, true).await {
        let (status, health, error) = snapshot_rec(id)
            .await
            .map(|(s, h, e, _, _)| (s, h, e))
            .unwrap_or(("error".into(), "unknown".into(), String::new()));
        return ReconcileResult {
            changed: true,
            started: false,
            healthy: false,
            ok: false,
            paused: false,
            status,
            health,
            error,
        };
    }
    let gen = {
        let m = RUNS.lock().await;
        m.get(id).map(|r| r.gen).unwrap_or(0)
    };
    let healthy = wait_healthy_for(&tool, id, gen, HEALTH_WAIT_MS).await;
    let (status, health, error) = snapshot_rec(id)
        .await
        .map(|(s, h, e, _, _)| (s, h, e))
        .unwrap_or(("running".into(), "unknown".into(), String::new()));
    ReconcileResult {
        changed: true,
        started: true,
        healthy,
        ok: healthy,
        paused: false,
        status,
        health,
        error,
    }
}

/// 对外强制重启(获取 per-tool 锁)
pub async fn restart(id: &str, tool_opt: Option<ToolSpec>) -> ReconcileResult {
    let _g = lock_tool(id).await;
    restart_locked(id, tool_opt).await
}

/// 清理某个工具的运行记录(调用方持有 per-tool 锁)
pub async fn remove_run_locked(id: &str) {
    stop_locked(id).await;
    {
        let mut m = RUNS.lock().await;
        m.remove(id);
    }
    detach_log(id);
}

/// 全量对账:清理孤儿运行记录 + 对账全部有效 app 工具
pub async fn reconcile_all_skip(skip: &[String]) -> Vec<(String, ReconcileResult)> {
    let orphan_ids: Vec<String> = {
        let m = RUNS.lock().await;
        m.keys()
            .filter(|id| !skip.contains(id))
            .filter(|id| match get_tool(id) {
                Some(t) => t.type_ != "app" || !t.valid,
                None => true,
            })
            .cloned()
            .collect()
    };
    for id in orphan_ids {
        let _g = lock_tool(&id).await;
        let still_alive = get_tool(&id).map(|t| t.type_ == "app" && t.valid).unwrap_or(false);
        if !still_alive {
            stop_locked(&id).await;
            {
                let mut m = RUNS.lock().await;
                m.remove(&id);
            }
            detach_log(&id);
        }
    }
    let mut out = Vec::new();
    let ids: Vec<String> = list_tools()
        .into_iter()
        .filter(|t| t.type_ == "app" && t.valid && !skip.contains(&t.id))
        .map(|t| t.id)
        .collect();
    for id in ids {
        if let Some(r) = reconcile(&id).await {
            out.push((id, r));
        }
    }
    out
}

pub async fn reconcile_all() -> Vec<(String, ReconcileResult)> {
    reconcile_all_skip(&[]).await
}

/// 工具运行态视图
pub fn status_of(tool: &ToolSpec) -> Value {
    if tool.type_ == "link" {
        let status = if tool.valid { "link" } else { "invalid" };
        return json!({
            "id": tool.id, "status": status, "health": "unknown",
            "error": tool.error, "paused": false,
        });
    }
    if tool.type_ == "static" {
        let status = if tool.valid { "static" } else { "invalid" };
        let health = if tool.valid { "ok" } else { "unknown" };
        return json!({
            "id": tool.id, "status": status, "health": health,
            "error": tool.error, "paused": false,
        });
    }
    let m = RUNS.try_lock();
    let rec = m.as_ref().ok().and_then(|g| g.get(&tool.id));
    let paused = tool.paused || is_paused(&tool.id);
    match rec {
        Some(r) => json!({
            "id": tool.id,
            "status": r.status,
            "health": r.health,
            "error": r.error,
            "paused": paused,
        }),
        None => json!({
            "id": tool.id,
            "status": if tool.valid { "stopped" } else { "invalid" },
            "health": "unknown",
            "error": tool.error,
            "paused": paused,
        }),
    }
}

async fn health_check() {
    let tools = list_tools();
    for t in tools {
        if t.type_ != "app" || !t.valid || t.health.is_empty() || t.paused || is_paused(&t.id) {
            continue;
        }
        let (has_child, status) = {
            let m = RUNS.lock().await;
            match m.get(&t.id) {
                Some(r) => (r.child.is_some(), r.status.clone()),
                None => continue,
            }
        };
        if !has_child {
            let mut m = RUNS.lock().await;
            if let Some(rec) = m.get_mut(&t.id) {
                if rec.status == "running" || rec.status == "starting" {
                    rec.health = "down".to_string();
                    if rec.status == "running" {
                        rec.status = "stopped".to_string();
                    }
                }
            }
            continue;
        }
        let _ = status;
        probe_health(&t).await;
    }
}

/// 启动健康检查轮询(初始 1.5s 后执行一次,随后每 30s)
pub fn start_health_loop() {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        health_check().await;
        loop {
            tokio::time::sleep(Duration::from_millis(HEALTH_INTERVAL_MS)).await;
            health_check().await;
        }
    });
}

pub fn _unused_truthy(v: &Value) -> bool {
    truthy(v)
}
