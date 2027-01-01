// backup.rs - 平台级备份/恢复(工具存储数据 data/tools/*)
use crate::capabilities::tool_data_dir;
use crate::config::{data_dir, BACKUP_KEEP};
use crate::error::{AppError, AppResult};
use crate::manager;
use crate::registry::{get_tool, list_tools};
use crate::tool_health::{attach_rollback_result, verify_tool_health_after_rollback_locked, RollbackResult};
use crate::util::{self, iso_now, random_hex, random_tag, ts_filename};
use crate::webdav;
use serde_json::{json, Value};
use std::fs;
use std::path::{Component, Path, PathBuf};

pub fn backups_root() -> PathBuf {
    data_dir().join("backups")
}

/// 内部快照目录(pre-overwrite / pre-restore* 等):不展示给用户,不占用用户备份名额
pub fn is_internal_backup_dir(name: &str) -> bool {
    name.is_empty()
        || name.starts_with('.')
        || name.starts_with('_')
        || name.starts_with("pre-overwrite")
        || name.starts_with("pre-restore")
}

/// 清理旧备份目录:用户备份与内部快照分组各自只保留最近 BACKUP_KEEP 份
fn prune_backups() {
    let root = backups_root();
    let Ok(rd) = fs::read_dir(&root) else { return };
    let all: Vec<String> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    let mut user_dirs: Vec<String> = all.iter().filter(|n| !is_internal_backup_dir(n)).cloned().collect();
    let mut internal_dirs: Vec<String> = all.iter().filter(|n| is_internal_backup_dir(n)).cloned().collect();
    user_dirs.sort();
    internal_dirs.sort();
    let prune = |list: &[String], keep: usize| {
        let drop_n = list.len().saturating_sub(keep);
        for d in list.iter().take(drop_n) {
            let _ = fs::remove_dir_all(root.join(d));
        }
    };
    prune(&user_dirs, BACKUP_KEEP);
    let mut groups: std::collections::BTreeMap<&str, Vec<String>> = std::collections::BTreeMap::new();
    for n in internal_dirs {
        let key = if n.starts_with("pre-overwrite") {
            "pre-overwrite"
        } else if n.starts_with("pre-restore") {
            "pre-restore"
        } else {
            "other"
        };
        groups.entry(key).or_default().push(n);
    }
    for list in groups.values() {
        prune(list, BACKUP_KEEP);
    }
}

fn walk(dir: &Path, base: &Path, out: &mut Vec<String>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for ent in rd.flatten() {
        let p = ent.path();
        let Ok(st) = fs::metadata(&p) else { continue };
        if st.is_dir() {
            walk(&p, base, out);
        } else if let Ok(rel) = p.strip_prefix(base) {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
}

fn walk_files(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    walk(dir, dir, &mut out);
    out
}

fn copy_dir_files(src: &Path, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for rel in walk_files(src) {
        let from = src.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        let to = dest.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(p) = to.parent() {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        fs::copy(&from, &to).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn snapshot() -> Value {
    let tools: Vec<Value> = list_tools()
        .iter()
        .map(|t| {
            json!({
                "id": t.id,
                "name": t.name,
                "capabilities": t.capabilities,
            })
        })
        .collect();
    json!({"ts": iso_now(), "tools": tools})
}

pub struct LocalBackupInfo {
    pub ts: String,
    pub dir: PathBuf,
    pub tools: Vec<String>,
}

/// 本地备份:复制 data/tools/* → data/backups/<ts>/
pub fn local_backup() -> Result<LocalBackupInfo, String> {
    let ts = ts_filename();
    let dest = backups_root().join(&ts);
    fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    fs::write(dest.join("_manifest.json"), util::pretty(&snapshot())).map_err(|e| e.to_string())?;
    let tools = list_tools();
    for t in &tools {
        if let Ok(src) = tool_data_dir(&t.id) {
            if src.exists() {
                copy_dir_files(&src, &dest.join(&t.id))?;
            }
        }
    }
    prune_backups();
    Ok(LocalBackupInfo {
        ts,
        dir: dest,
        tools: tools.iter().map(|t| t.id.clone()).collect(),
    })
}

fn snapshot_data_for_restore(ids: &[String]) -> Result<(String, PathBuf), String> {
    let ts = ts_filename();
    let dest = backups_root().join(format!("pre-restore-data-{}-{}", ts, &random_hex(2)));
    fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let manifest = json!({"ts": iso_now(), "kind": "pre-restore-data", "tools": ids});
    fs::write(dest.join("_manifest.json"), util::pretty(&manifest)).map_err(|e| e.to_string())?;
    for id in ids {
        if let Ok(src) = tool_data_dir(id) {
            if src.exists() {
                copy_dir_files(&src, &dest.join(id))?;
            }
        }
    }
    Ok((ts, dest))
}

fn safe_join(root: &Path, parts: &[&str]) -> Option<PathBuf> {
    let r = std::path::absolute(root).ok()?;
    let mut dest = r.clone();
    for p in parts {
        for comp in Path::new(p).components() {
            match comp {
                Component::Normal(c) => dest.push(c),
                Component::CurDir => {}
                Component::ParentDir => {
                    dest.pop();
                }
                _ => return None,
            }
        }
    }
    if dest != r && !dest.starts_with(&r) {
        return None;
    }
    Some(dest)
}

pub struct LocalRestoreResult {
    pub restored: Vec<String>,
    pub snapshot: Option<String>,
}

/// 本地恢复数据目录(异步事务:先快照 → 停服 → 原子交换 → 健康失败自动回滚)
pub async fn local_restore(backup_dir: &str) -> AppResult<LocalRestoreResult> {
    let root = std::path::absolute(backups_root()).unwrap_or_else(|_| backups_root());
    let raw = backup_dir.trim();
    if raw.is_empty() {
        return Err(AppError::new(500, "缺少备份标识"));
    }
    let p = Path::new(raw);
    let src = if p.is_absolute() {
        crate::util::normalize_path(p)
    } else {
        crate::util::normalize_path(&root.join(raw))
    };
    if !src.starts_with(&root) || src == root {
        return Err(AppError::new(500, "非法备份路径"));
    }
    if !src.join("_manifest.json").exists() {
        return Err(AppError::new(500, "不是有效备份(缺 _manifest.json)"));
    }
    let mut names: Vec<String> = fs::read_dir(&src)
        .map_err(|e| AppError::new(500, e.to_string()))?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| !n.starts_with('_') && is_internal_backup_dir(n) == false && src.join(n).is_dir())
        .collect();
    names.sort();
    let mut ids: Vec<String> = Vec::new();
    for n in names {
        if is_internal_backup_dir(&n) {
            continue;
        }
        ids.push(crate::safe_path::assert_tool_id(&n, "工具 id")?);
    }
    if ids.is_empty() {
        return Ok(LocalRestoreResult {
            restored: vec![],
            snapshot: None,
        });
    }
    let (_snap_ts, snap_dir) = snapshot_data_for_restore(&ids).map_err(AppError::new_500)?;
    prune_backups();
    let mut restored: Vec<String> = Vec::new();
    let data_root = data_dir().join("tools");
    fs::create_dir_all(&data_root).map_err(|e| AppError::new(500, e.to_string()))?;
    for id in &ids {
        let from_dir = src.join(id);
        let target = tool_data_dir(id).map_err(AppError::new_500)?;
        let _g = manager::lock_tool(id).await;
        let tool = get_tool(id);
        let is_app = tool.as_ref().map(|t| t.type_ == "app").unwrap_or(false);
        let was_running = is_app
            && tool.as_ref().map(|t| !t.paused).unwrap_or(false)
            && tool
                .as_ref()
                .map(|t| {
                    let st = manager::status_of(t);
                    st.get("status").and_then(|v| v.as_str()) == Some("running")
                })
                .unwrap_or(false);
        let tmp_new = data_root.join(format!(".tmp-restore-{}-{}", id, random_tag()));
        let old_tmp = data_root.join(format!(".old-data-{}-{}", id, random_tag()));
        let mut stopped = false;
        let mut old_moved = false;
        let mut swapped = false;
        let outcome: AppResult<()> = async {
            copy_dir_files(&from_dir, &tmp_new).map_err(AppError::new_500)?;
            if is_app {
                manager::stop_locked(id).await;
                stopped = true;
            }
            if target.exists() {
                fs::rename(&target, &old_tmp).map_err(|e| AppError::new(500, e.to_string()))?;
                old_moved = true;
            }
            fs::rename(&tmp_new, &target).map_err(|e| AppError::new(500, e.to_string()))?;
            swapped = true;
            if was_running {
                let t = tool.clone().unwrap();
                let rr = manager::restart_locked(id, Some(t)).await;
                stopped = false;
                if !rr.healthy {
                    return Err(AppError::new(502, format!("恢复后健康检查未通过: {}", id))
                        .with_code("health_check_failed"));
                }
            }
            if old_moved {
                if fs::remove_dir_all(&old_tmp).is_ok() {
                    old_moved = false;
                }
            }
            restored.push(id.clone());
            Ok(())
        }
        .await;
        if let Err(mut e) = outcome {
            if swapped || old_moved || stopped {
                let mut restored_ok = true;
                let mut errors: Vec<String> = Vec::new();
                let mut handled_old = false;
                if swapped {
                    if is_app {
                        manager::stop_locked(id).await;
                    }
                    if let Err(re) = fs::remove_dir_all(&target) {
                        restored_ok = false;
                        errors.push(format!("清理新数据目录失败: {}", re));
                    }
                    if old_moved {
                        handled_old = true;
                        if restored_ok {
                            if old_tmp.exists() {
                                match fs::rename(&old_tmp, &target) {
                                    Ok(_) => old_moved = false,
                                    Err(re) => {
                                        restored_ok = false;
                                        errors.push(format!("换回旧数据失败: {}", re));
                                    }
                                }
                            } else {
                                restored_ok = false;
                                errors.push("旧数据快照不存在".to_string());
                            }
                        } else {
                            errors.push(format!(
                                "旧数据仍保留在 {}",
                                old_tmp.file_name().and_then(|s| s.to_str()).unwrap_or("")
                            ));
                        }
                    }
                    swapped = false;
                }
                if old_moved && !handled_old {
                    if old_tmp.exists() {
                        match fs::rename(&old_tmp, &target) {
                            Ok(_) => old_moved = false,
                            Err(re) => {
                                restored_ok = false;
                                errors.push(format!("换回旧数据失败: {}", re));
                            }
                        }
                    } else {
                        restored_ok = false;
                        errors.push("旧数据快照不存在".to_string());
                    }
                }
                let mut healthy = true;
                if was_running && is_app {
                    let ot = get_tool(id).or_else(|| tool.clone());
                    let h = verify_tool_health_after_rollback_locked(ot.as_ref()).await;
                    healthy = h.healthy;
                    if !h.healthy {
                        errors.push(if h.error.is_empty() {
                            "回滚后旧版本健康检查未通过".to_string()
                        } else {
                            h.error
                        });
                    }
                }
                let ok = restored_ok && healthy;
                let errs: Vec<String> = errors.into_iter().filter(|s| !s.is_empty()).collect();
                let rb = RollbackResult {
                    attempted: true,
                    rolled_back: ok,
                    rollback_healthy: healthy,
                    rollback_error: errs.join("; "),
                    manual_intervention_required: !ok,
                };
                let health_failure = e.code.as_deref() == Some("health_check_failed");
                attach_rollback_result(&mut e, &rb, true, health_failure);
            }
            let _ = fs::remove_dir_all(&tmp_new);
            return Err(e);
        }
        let _ = fs::remove_dir_all(&tmp_new);
    }
    Ok(LocalRestoreResult {
        restored,
        snapshot: snap_dir.file_name().and_then(|s| s.to_str()).map(|s| s.to_string()),
    })
}

/// 列出本地备份(只返回用户时间戳备份)
pub fn list_backups() -> Vec<String> {
    let root = backups_root();
    let Ok(rd) = fs::read_dir(&root) else { return vec![] };
    rd.flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| !is_internal_backup_dir(n))
        .collect()
}

/// WebDAV 上传整个本地备份目录(先写 _filelist.json 供下载列举)
pub async fn webdav_upload(cfg: &Value, backup_dir: &Path) -> AppResult<Value> {
    let url = cfg.get("url").map(util::js_string).unwrap_or_default();
    let user = cfg.get("user").map(util::js_string).unwrap_or_default();
    let pass = cfg.get("pass").map(util::js_string).unwrap_or_default();
    let ts = backup_dir.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string();
    let dir = format!("{}/{}", webdav::BACKUP_DIR, ts);
    let mut filelist = serde_json::Map::new();
    if let Ok(rd) = fs::read_dir(backup_dir) {
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().to_string();
            if name == "_manifest.json" {
                continue;
            }
            if ent.path().is_dir() {
                let files = walk_files(&ent.path());
                filelist.insert(
                    name,
                    Value::Array(files.into_iter().map(Value::String).collect()),
                );
            }
        }
    }
    let fl_text = serde_json::to_string(&Value::Object(filelist.clone())).unwrap_or_else(|_| "{}".into());
    webdav::upload_file(&url, &user, &pass, &dir, "_filelist.json", fl_text.into_bytes())
        .await
        .map_err(AppError::new_500)?;
    let manifest_text = fs::read_to_string(backup_dir.join("_manifest.json")).map_err(AppError::new_500)?;
    webdav::upload_file(&url, &user, &pass, &dir, "_manifest.json", manifest_text.into_bytes())
        .await
        .map_err(AppError::new_500)?;
    for (tool_id, files_val) in filelist {
        let tdir = backup_dir.join(&tool_id);
        if let Value::Array(files) = files_val {
            for rel_v in files {
                let rel = util::js_string(&rel_v);
                let content = fs::read(tdir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR)))
                    .map_err(AppError::new_500)?;
                webdav::upload_file(&url, &user, &pass, &format!("{}/{}", dir, tool_id), &rel, content)
                    .await
                    .map_err(AppError::new_500)?;
            }
        }
    }
    Ok(json!({"ts": ts, "uploaded": true}))
}

async fn webdav_list_files(base: &str, user: &str, pass: &str, dir: &str) -> Vec<String> {
    match webdav::download_file(base, user, pass, dir, "_filelist.json").await {
        Ok(Some(raw)) => match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Array(a)) => a.iter().map(|v| util::js_string(v)).collect(),
            _ => vec![],
        },
        _ => vec![],
    }
}

/// WebDAV 下载备份目录 → 本地恢复点
pub async fn webdav_download(cfg: &Value, remote_ts: &Value) -> AppResult<Value> {
    let url = cfg.get("url").map(util::js_string).unwrap_or_default();
    let user = cfg.get("user").map(util::js_string).unwrap_or_default();
    let pass = cfg.get("pass").map(util::js_string).unwrap_or_default();
    let ts_raw = util::js_string_or_empty(Some(remote_ts));
    let ts = ts_raw.trim().to_string();
    let re = regex::Regex::new(r"^\d{10,14}$").unwrap();
    if !re.is_match(&ts) {
        return Err(AppError::new(500, format!("备份标识无效: {}", ts_raw)));
    }
    let dir = format!("{}/{}", webdav::BACKUP_DIR, ts);
    let manifest_raw = webdav::download_file(&url, &user, &pass, &dir, "_manifest.json")
        .await
        .map_err(AppError::new_500)?;
    let Some(manifest_raw) = manifest_raw else {
        return Err(AppError::new(500, format!("云端无该备份: {}", ts_raw)));
    };
    let manifest: Value = serde_json::from_str(&manifest_raw).map_err(|e| AppError::new_500(e.to_string()))?;
    let dest = safe_join(&backups_root(), &[&ts]).ok_or_else(|| AppError::new(500, "备份标识越界"))?;
    fs::create_dir_all(&dest).map_err(AppError::new_500)?;
    fs::write(dest.join("_manifest.json"), &manifest_raw).map_err(AppError::new_500)?;
    let tools: Vec<Value> = manifest
        .get("tools")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    for t in &tools {
        let tid = t.get("id").map(util::js_string).unwrap_or_default();
        let tdir = safe_join(&dest, &[&tid])
            .filter(|d| d != &std::path::absolute(&dest).unwrap_or_else(|_| dest.clone()))
            .ok_or_else(|| AppError::new(500, format!("备份清单含非法工具路径: {}", tid)))?;
        fs::create_dir_all(&tdir).map_err(AppError::new_500)?;
        let files = webdav_list_files(&url, &user, &pass, &format!("{}/{}", dir, tid)).await;
        for rel in files {
            let content = webdav::download_file(&url, &user, &pass, &format!("{}/{}", dir, tid), &rel)
                .await
                .map_err(AppError::new_500)?;
            let Some(content) = content else { continue };
            let to = safe_join(&tdir, &[&rel])
                .ok_or_else(|| AppError::new(500, format!("备份清单含非法文件路径: {}", rel)))?;
            if let Some(p) = to.parent() {
                fs::create_dir_all(p).map_err(AppError::new_500)?;
            }
            fs::write(&to, content.as_bytes()).map_err(AppError::new_500)?;
        }
    }
    Ok(json!({"ts": ts, "dir": dest.to_string_lossy(), "tools": tools}))
}
