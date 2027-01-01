// toolbackup.rs - 工具级备份/恢复(代码+数据全包 → zip)
use crate::backup_mirror::{mirror_file, prune_mirror, verify_checksum_sidecar, write_checksum_sidecar};
use crate::config::{cfg, data_dir, tools_dir, BACKUP_KEEP};
use crate::deploy::{restore_swapped_state, RollbackState};
use crate::error::{AppError, AppResult};
use crate::lifecycle::restore_tool;
use crate::manager;
use crate::registry::{get_tool, scan_tools, validate_tool_dir};
use crate::safe_path::{assert_tool_id, tool_dir};
use crate::tool_health::{attach_rollback_result, verify_tool_health_after_rollback_locked, RollbackResult};
use crate::util::{self, base36};
use crate::ziputil::{collect_dir_with_empty, zip_pack, zip_unpack, ZipIn};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

const TOOLBACKUP_PREFIX: &str = "tools-";

pub fn backups_root() -> PathBuf {
    data_dir().join("backups")
}

fn prune_tool_backups() {
    let root = backups_root();
    let Ok(rd) = fs::read_dir(&root) else { return };
    let mut files: Vec<String> = rd
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.starts_with(TOOLBACKUP_PREFIX) && n.ends_with(".zip"))
        .collect();
    files.sort();
    let drop_n = files.len().saturating_sub(BACKUP_KEEP);
    for f in files.into_iter().take(drop_n) {
        let _ = fs::remove_file(root.join(&f));
        let _ = fs::remove_file(root.join(format!("{}.sha256", f)));
    }
}

fn pack_dirs(roots: &[(PathBuf, String)]) -> Vec<u8> {
    let mut files: Vec<ZipIn> = Vec::new();
    let now = util::now_ms();
    for (dir, prefix) in roots {
        collect_dir_with_empty(dir, prefix, &mut files);
    }
    for f in files.iter_mut() {
        if f.mtime_ms == 0 {
            f.mtime_ms = now;
        }
    }
    zip_pack(&files)
}

fn finish_zip_info(ts: String, file: &Path, size: usize, tools: Vec<String>) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("ts".into(), Value::String(ts));
    out.insert(
        "file".into(),
        Value::String(file.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string()),
    );
    out.insert("size".into(), Value::from(size as u64));
    out.insert("tools".into(), Value::Array(tools.into_iter().map(Value::String).collect()));
    let mut warnings: Vec<String> = Vec::new();
    match write_checksum_sidecar(file) {
        Ok(sha) => {
            out.insert("sha256".into(), Value::String(sha));
        }
        Err(e) => warnings.push(format!("本地校验文件写入失败: {}", e)),
    }
    let m = mirror_file("tool-backups", file, None);
    let ok = m.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let skipped = m.get("skipped").and_then(|v| v.as_bool()).unwrap_or(false);
    if !ok {
        warnings.push(format!(
            "离卷备份失败: {}",
            m.get("error").and_then(|v| v.as_str()).unwrap_or("未知错误")
        ));
    }
    prune_tool_backups();
    prune_mirror("tool-backups", TOOLBACKUP_PREFIX, ".zip", BACKUP_KEEP);
    if !skipped && ok {
        out.insert("mirror".into(), Value::Bool(true));
        out.insert(
            "mirrorFile".into(),
            Value::String(file.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string()),
        );
    }
    if !warnings.is_empty() {
        out.insert(
            "warnings".into(),
            Value::Array(warnings.into_iter().map(Value::String).collect()),
        );
    }
    out
}

/// 只备份单个工具目录 → data/backups/tools-<id>-<ts>.zip(目录不存在返回 None)
pub fn backup_tool(id: &str) -> Result<Option<Value>, String> {
    let safe = assert_tool_id(id, "非法工具 id")?;
    let dir = tool_dir(tools_dir(), &safe)?;
    if !dir.exists() {
        return Ok(None);
    }
    let ts = util::ts_filename();
    let root = backups_root();
    let file = root.join(format!("{}{}-{}.zip", TOOLBACKUP_PREFIX, safe, ts));
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let buf = pack_dirs(&[(dir, format!("tools/{}", safe))]);
    fs::write(&file, &buf).map_err(|e| e.to_string())?;
    Ok(Some(Value::Object(finish_zip_info(ts, &file, buf.len(), vec![safe]))))
}

/// 备份所有工具目录 → data/backups/tools-<ts>.zip
pub fn backup_tools() -> Result<Value, String> {
    let ts = util::ts_filename();
    let root = backups_root();
    let file = root.join(format!("{}{}.zip", TOOLBACKUP_PREFIX, ts));
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let mut tool_ids: Vec<String> = Vec::new();
    if tools_dir().exists() {
        if let Ok(rd) = fs::read_dir(tools_dir()) {
            let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
            names.sort();
            for n in names {
                if n.starts_with('.') || n.contains(".pre-restore-") {
                    continue;
                }
                if tools_dir().join(&n).is_dir() {
                    tool_ids.push(n);
                }
            }
        }
    }
    let roots: Vec<(PathBuf, String)> = tool_ids
        .iter()
        .map(|id| (tools_dir().join(id), format!("tools/{}", id)))
        .collect();
    let buf = pack_dirs(&roots);
    fs::write(&file, &buf).map_err(|e| e.to_string())?;
    Ok(Value::Object(finish_zip_info(ts, &file, buf.len(), tool_ids)))
}

/// 读取 zip 内 tools/ 顶层目录名(工具 id 列表)
pub fn read_zip_tool_ids(file: &Path) -> Result<Vec<String>, String> {
    let buf = fs::read(file).map_err(|e| e.to_string())?;
    let entries = zip_unpack(&buf)?;
    let re = regex::Regex::new(r"^tools/([^/]+)/").unwrap();
    let mut ids: Vec<String> = Vec::new();
    for e in entries {
        if let Some(c) = re.captures(&e.name) {
            let id = c[1].to_string();
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    Ok(ids)
}

/// 列出所有工具备份
pub fn list_tool_backups() -> Vec<Value> {
    let root = backups_root();
    let Ok(rd) = fs::read_dir(&root) else { return vec![] };
    let mut out: Vec<Value> = Vec::new();
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if !name.starts_with(TOOLBACKUP_PREFIX) || !name.ends_with(".zip") {
            continue;
        }
        let file = root.join(&name);
        let Ok(st) = fs::metadata(&file) else { continue };
        if !st.is_file() {
            continue;
        }
        let tools = read_zip_tool_ids(&file).unwrap_or_default();
        let ts = name[TOOLBACKUP_PREFIX.len()..name.len() - 4].to_string();
        out.push(json!({"ts": ts, "file": name, "size": st.len(), "tools": tools}));
    }
    out.sort_by(|a, b| {
        let ta = a.get("ts").and_then(|v| v.as_str()).unwrap_or("");
        let tb = b.get("ts").and_then(|v| v.as_str()).unwrap_or("");
        tb.cmp(ta)
    });
    out
}

/// 删除指定备份 zip(仅允许 data/backups/ 下的 tools-*.zip)
pub fn delete_tool_backup(name: &str) -> Result<Value, String> {
    let n = name.trim();
    let basename_ok = Path::new(n).file_name().and_then(|s| s.to_str()) == Some(n);
    if n.is_empty()
        || !n.starts_with(TOOLBACKUP_PREFIX)
        || !n.ends_with(".zip")
        || n.contains('/')
        || n.contains('\\')
        || !basename_ok
    {
        return Err("非法备份文件名".to_string());
    }
    let file = backups_root().join(n);
    if !file.exists() {
        return Ok(json!({"deleted": false}));
    }
    fs::remove_file(&file).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(format!("{}.sha256", file.to_string_lossy()));
    Ok(json!({"deleted": true}))
}

fn clean_pre_restore_dirs(id: &str) {
    let prefix = format!("{}.pre-restore-", id);
    if let Ok(rd) = fs::read_dir(tools_dir()) {
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            if name.starts_with(&prefix) {
                let _ = fs::remove_dir_all(ent.path());
            }
        }
    }
}

/// 从备份 zip 恢复指定工具(逐个工具在 per-tool 锁内事务执行)
pub async fn restore_from_zip(zip_name: &str, ids: &[String]) -> AppResult<Value> {
    let base_name = Path::new(zip_name).file_name().and_then(|s| s.to_str()).unwrap_or("");
    let file = backups_root().join(base_name);
    if !file.exists() {
        return Err(AppError::bad_request(format!("备份不存在: {}", zip_name)));
    }
    verify_checksum_sidecar(&file)
        .map_err(|e| AppError::bad_request(format!("备份校验失败: {}", e)))?;
    if ids.is_empty() {
        return Err(AppError::bad_request("未指定要恢复的工具"));
    }
    let mut restore_ids: Vec<String> = Vec::new();
    for i in ids {
        if !restore_ids.contains(i) {
            restore_ids.push(i.clone());
        }
    }
    for id in &restore_ids {
        assert_tool_id(id, "非法工具 id")?;
    }
    let buf = fs::read(&file).map_err(|e| AppError::bad_request(e.to_string()))?;
    let entries = zip_unpack(&buf).map_err(AppError::bad_request)?;
    let re = regex::Regex::new(r"^tools/([^/]+)/(.*)$").unwrap();
    let mut by_tool: HashMap<String, Vec<(String, Vec<u8>)>> = HashMap::new();
    for e in entries {
        if let Some(c) = re.captures(&e.name) {
            let id = c[1].to_string();
            let rel = c[2].to_string();
            if rel.is_empty() {
                continue;
            }
            by_tool.entry(id).or_default().push((rel, e.data));
        }
    }
    let mut restored: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for id in &restore_ids {
        let Some(files) = by_tool.get(id) else {
            skipped.push(id.clone());
            continue;
        };
        if files.is_empty() {
            skipped.push(id.clone());
            continue;
        }
        let _g = manager::lock_tool(id).await;
        let old_tool = get_tool(id);
        let dest = tool_dir(tools_dir(), id).map_err(AppError::bad_request)?;
        let cand = tools_dir().join(format!(".tmp-restore-{}-{}", id, util::random_tag()));
        let old_path = tools_dir().join(format!("{}.pre-restore-{}", id, util::random_tag()));
        let mut old_moved = false;
        let mut swapped = false;
        let mut stopped_old = false;
        let mut state = RollbackState::default();
        let outcome: AppResult<()> = async {
            fs::create_dir_all(&cand).map_err(|e| AppError::bad_request(e.to_string()))?;
            for (rel, data) in files {
                let safe_rel = crate::safe_path::safe_rel_path(rel)?;
                let target = cand.join(safe_rel.replace('/', std::path::MAIN_SEPARATOR_STR));
                if !crate::safe_path::is_inside(&cand, &target) {
                    return Err(AppError::bad_request(format!("路径越界: {}", rel)));
                }
                if let Some(p) = target.parent() {
                    fs::create_dir_all(p).map_err(|e| AppError::bad_request(e.to_string()))?;
                }
                fs::write(&target, data).map_err(|e| AppError::bad_request(e.to_string()))?;
            }
            validate_tool_dir(id, &cand, "恢复失败: ", false).map_err(AppError::bad_request)?;
            if let Some(t) = &old_tool {
                if t.type_ == "app" {
                    manager::stop_locked(id).await;
                    stopped_old = true;
                    state.stopped_old = true;
                }
            }
            if dest.exists() {
                clean_pre_restore_dirs(id);
                fs::rename(&dest, &old_path).map_err(|e| AppError::new(500, e.to_string()))?;
                old_moved = true;
                state.old_moved = true;
            }
            if let Err(e) = fs::rename(&cand, &dest) {
                if old_moved {
                    let _ = fs::rename(&old_path, &dest);
                    old_moved = false;
                    state.old_moved = false;
                }
                return Err(AppError::new(500, e.to_string()));
            }
            swapped = true;
            state.swapped = true;
            restore_tool(id);
            scan_tools();
            let nt = get_tool(id);
            let Some(nt) = nt else {
                return Err(AppError::bad_request("恢复后工具配置无效: 未知"));
            };
            if nt.valid && nt.type_ == "app" && !nt.paused {
                let rr = manager::reconcile_locked(id).await;
                let healthy = rr.map(|r| r.healthy).unwrap_or(false);
                if !healthy {
                    return Err(AppError::new(502, format!("恢复后健康检查未通过: {}", id))
                        .with_code("health_check_failed"));
                }
            }
            if !nt.valid {
                return Err(AppError::bad_request(format!("恢复后工具配置无效: {}", nt.error)));
            }
            restored.push(id.clone());
            Ok(())
        }
        .await;
        match outcome {
            Ok(()) => {}
            Err(mut e) => {
                if swapped || old_moved || stopped_old {
                    let rb = restore_swapped_state(
                        id,
                        &dest,
                        &old_path,
                        &mut state,
                        old_tool.is_some(),
                    )
                    .await;
                    let health_failure = e.code.as_deref() == Some("health_check_failed");
                    attach_rollback_result(&mut e, &rb, old_tool.is_some(), health_failure);
                }
                let _ = fs::remove_dir_all(&cand);
                return Err(e);
            }
        }
        let _ = fs::remove_dir_all(&cand);
    }
    Ok(json!({"restored": restored, "skipped": skipped}))
}

pub fn _unused() -> (usize, Value, RollbackResult) {
    (1, json!({}), RollbackResult {
        attempted: false,
        rolled_back: false,
        rollback_healthy: true,
        rollback_error: String::new(),
        manual_intervention_required: false,
    })
}
pub fn _unused2() -> &'static str {
    let _ = base36(1);
    let _ = cfg();
    "x"
}
