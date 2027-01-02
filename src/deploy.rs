// deploy.rs - 工具部署/更新/删除的唯一事务内核(zip 导入 / AI 接口共用)
use crate::ai::catalog::describe_tool_data;
use crate::ai::contract::validate_ai_contract;
use crate::ai::policy::{assert_tool_mutation_allowed, normalize_ai_scope};
use crate::ai::tokens::AiToken;
use crate::backup_mirror::mirror_dir;
use crate::capabilities::scopes::validate_capability_declaration;
use crate::config::{data_dir, tools_dir, TOOL_PORT_MAX, TOOL_PORT_MIN};
use crate::data_classify::classify_dir_files;
use crate::error::{AppError, AppResult};
use crate::lifecycle::restore_tool;
use crate::manager;
use crate::manifest::{assert_link_url, compare_version, validate_manifest};
use crate::registry::{
    get_by_port, get_tool, list_tools, remove_tool, scan_tools, validate_tool_dir, ToolSpec,
};
use crate::revision::{revision_of_tool, tool_revision};
use crate::safe_path::{
    assert_tool_id, copy_file_or_link, is_inside, real_inside, safe_rel_path, tool_dir, write_file_safe,
};
use crate::tool_health::{attach_rollback_result, verify_tool_health_after_rollback_locked, RollbackResult};
use crate::tool_meta::{clear_tool_owner, get_tool_owner, set_tool_owner};
use crate::tool_view::public_tool;
use crate::toolbackup;
use crate::upload::{check_zip_buffer, find_manifest, unzip_bytes};
use crate::util::{self, base36, js_string, truthy};
use crate::ziputil::zip_pack;
use base64::Engine;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_DEPLOY_FILES: usize = 500;
const MAX_DEPLOY_BYTES: usize = 20 * 1024 * 1024;
const MAX_READ_BYTES: u64 = 512 * 1024;

pub struct AiCtx {
    pub token: Option<AiToken>,
    pub base_url: String,
}

/// 乐观并发控制:有 expectedRevision 时必须与当前一致;author 令牌强制要求提供
pub fn check_expected_revision(
    expected: Option<&Value>,
    current: Option<&str>,
    required: bool,
    action: &str,
) -> AppResult<()> {
    let exp = match expected {
        Some(Value::String(s)) => s.trim().to_string(),
        _ => String::new(),
    };
    let cur = current.filter(|c| !c.is_empty());
    if exp.is_empty() {
        if required {
            let mut e = AppError::new(
                409,
                format!("{}需要提供 expectedRevision（请先调用 list_tools 获取当前 revision）", action),
            )
            .with_code("revision_required");
            e.extra
                .insert("currentRevision".into(), cur.map(|c| Value::String(c.to_string())).unwrap_or(Value::Null));
            return Err(e);
        }
        return Ok(());
    }
    if cur.is_none() || exp != cur.unwrap() {
        let mut e = AppError::new(
            409,
            format!(
                "版本冲突: {}被拒绝，工具已被其他人或请求修改；请重新调用 list_tools 获取最新 revision 后再操作（当前 revision: {}）",
                action,
                cur.unwrap_or("null")
            ),
        )
        .with_code("revision_conflict");
        e.extra
            .insert("currentRevision".into(), cur.map(|c| Value::String(c.to_string())).unwrap_or(Value::Null));
        return Err(e);
    }
    Ok(())
}

fn find_decl_file(dir: &Path) -> Option<PathBuf> {
    for n in ["manifest.json", "tool.json"] {
        let f = dir.join(n);
        if f.exists() {
            return Some(f);
        }
    }
    None
}

fn read_decl(dir: &Path) -> Option<Value> {
    let f = find_decl_file(dir)?;
    let text = fs::read_to_string(f).ok()?;
    serde_json::from_str(&text).ok()
}

fn decl_data_files(decl: Option<&Value>) -> Vec<String> {
    match decl.and_then(|d| d.get("dataFiles")) {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.to_string()))
            .collect(),
        _ => vec![],
    }
}

fn new_tool_port() -> AppResult<i64> {
    for p in TOOL_PORT_MIN..=TOOL_PORT_MAX {
        if get_by_port(p).is_none() {
            return Ok(p);
        }
    }
    Err(AppError::bad_request(format!(
        "工具端口段({}-{})已满",
        TOOL_PORT_MIN, TOOL_PORT_MAX
    )))
}

/// 在 tools/ 下创建与目标同盘的唯一临时目录
pub fn make_temp_dir(prefix: &str) -> AppResult<PathBuf> {
    fs::create_dir_all(tools_dir()).map_err(|e| AppError::new(500, e.to_string()))?;
    let dir = tools_dir().join(format!("{}{}", prefix, util::random_tag()));
    fs::create_dir_all(&dir).map_err(|e| AppError::new(500, e.to_string()))?;
    Ok(dir)
}

/// 覆盖前快照:把旧工具的程序文件复制到 data/backups/pre-overwrite/<id>-<ts>/
fn snapshot_program_files(target: &Path, old_data_files: &[String], id: &str) -> AppResult<(PathBuf, String)> {
    let cls = classify_dir_files(target, old_data_files);
    let mut skip = std::collections::HashSet::new();
    for x in &cls.data {
        skip.insert(x.rel.clone());
    }
    for x in &cls.junk {
        skip.insert(x.rel.clone());
    }
    let dest = data_dir()
        .join("backups")
        .join("pre-overwrite")
        .join(format!("{}-{}", id, base36(util::now_ms() as u64)));
    let res = (|| -> Result<(), String> {
        fn walk(
            cur: &Path,
            rel: &str,
            dest: &Path,
            skip: &std::collections::HashSet<String>,
        ) -> Result<(), String> {
            let rd = fs::read_dir(cur).map_err(|e| e.to_string())?;
            for ent in rd.flatten() {
                let name = ent.file_name().to_string_lossy().to_string();
                if name == "node_modules" || name == ".git" {
                    continue;
                }
                let full = ent.path();
                let rel_path = if rel.is_empty() {
                    name.clone()
                } else {
                    format!("{}/{}", rel, name)
                };
                let st = fs::symlink_metadata(&full).map_err(|e| e.to_string())?;
                if st.file_type().is_symlink() {
                    continue;
                }
                if st.is_dir() {
                    walk(&full, &rel_path, dest, skip)?;
                    continue;
                }
                if !st.is_file() || skip.contains(&rel_path) {
                    continue;
                }
                let dst = dest.join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR));
                if let Some(p) = dst.parent() {
                    fs::create_dir_all(p).map_err(|e| e.to_string())?;
                }
                fs::copy(&full, &dst).map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
        walk(target, "", &dest, &skip)
    })();
    if let Err(e) = res {
        let _ = fs::remove_dir_all(&dest);
        return Err(AppError::new(500, format!("覆盖前快照失败(已取消覆盖): {}", e)));
    }
    let m = mirror_dir("pre-overwrite", &dest, None);
    let ok = m.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let mirror_error = if ok {
        String::new()
    } else {
        m.get("error").and_then(|v| v.as_str()).unwrap_or("未知错误").to_string()
    };
    Ok((dest, mirror_error))
}

/// 把旧工具的数据文件带进候选目录;失败向上抛
fn carry_old_data_files(target: &Path, candidate_dir: &Path, old_data_files: &[String]) -> AppResult<()> {
    let cls = classify_dir_files(target, old_data_files);
    for f in cls.data {
        let src = target.join(f.rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        let dst = candidate_dir.join(f.rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        if !is_inside(candidate_dir, &dst) {
            return Err(AppError::new(500, format!("数据路径越界: {}", f.rel)));
        }
        let Ok(st) = fs::symlink_metadata(&src) else { continue };
        if st.file_type().is_symlink() || !st.is_file() {
            continue;
        }
        copy_file_or_link(&src, &dst, true).map_err(AppError::new_500)?;
    }
    Ok(())
}

/// 深拷贝目录树到候选(硬链接优先)
fn clone_tree(src: &Path, dst: &Path) -> Result<(), String> {
    let st = fs::symlink_metadata(src).map_err(|e| e.to_string())?;
    if st.is_dir() {
        fs::create_dir_all(dst).map_err(|e| e.to_string())?;
        for ent in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
            clone_tree(&ent.path(), &dst.join(ent.file_name()))?;
        }
        return Ok(());
    }
    if st.file_type().is_symlink() {
        let link = fs::read_link(src).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            if std::os::unix::fs::symlink(&link, dst).is_ok() {
                return Ok(());
            }
        }
        #[cfg(not(unix))]
        {
            let _ = &link;
        }
        // Windows 无 symlink 权限或无实现时回退继续按文件处理(与旧版注释一致)
    }
    if !st.is_file() {
        return Err(format!("不支持的文件类型: {}", src.display()));
    }
    copy_file_or_link(src, dst, true)
}

#[derive(Default)]
pub struct RollbackState {
    pub stopped_old: bool,
    pub old_moved: bool,
    pub swapped: bool,
}

/// 恢复 deploy/toolbackup 事务中已被停止/交换的旧工具,并验证旧 app 真正恢复健康。
pub async fn restore_swapped_state(
    safe_id: &str,
    target: &Path,
    old_backup: &Path,
    state: &mut RollbackState,
    old_expected: bool,
) -> RollbackResult {
    let mut errors: Vec<String> = Vec::new();
    let mut restored = true;
    let mut handled_old = false;
    if state.swapped {
        let active = get_tool(safe_id);
        if let Some(a) = &active {
            if a.type_ == "app" {
                manager::stop_locked(safe_id).await;
            }
        }
        if let Err(e) = fs::remove_dir_all(target) {
            restored = false;
            errors.push(format!("清理新版本目录失败: {}", e));
        }
        if state.old_moved {
            handled_old = true;
            if restored {
                match fs::rename(old_backup, target) {
                    Ok(_) => state.old_moved = false,
                    Err(e) => {
                        restored = false;
                        errors.push(format!("换回旧目录失败: {}", e));
                    }
                }
            } else {
                errors.push(format!(
                    "旧目录仍保留在 {}",
                    old_backup.file_name().and_then(|s| s.to_str()).unwrap_or("")
                ));
            }
        }
        state.swapped = false;
        if restored {
            restore_tool(safe_id);
            scan_tools();
        } else {
            scan_tools();
        }
    }
    if state.old_moved && !handled_old {
        match fs::rename(old_backup, target) {
            Ok(_) => {
                state.old_moved = false;
                restore_tool(safe_id);
                scan_tools();
            }
            Err(e) => {
                restored = false;
                errors.push(format!("换回旧目录失败: {}", e));
            }
        }
    }
    let mut healthy = true;
    if old_expected || state.old_moved || state.stopped_old {
        let ot = get_tool(safe_id);
        if old_expected && ot.is_none() {
            healthy = false;
            errors.push("回滚后未找到旧工具".to_string());
        } else if let Some(ot) = &ot {
            let h = verify_tool_health_after_rollback_locked(Some(ot)).await;
            healthy = h.healthy;
            if !h.healthy {
                errors.push(if h.error.is_empty() {
                    "回滚后旧版本健康检查未通过".to_string()
                } else {
                    h.error
                });
            }
        }
        state.stopped_old = false;
    }
    let rolled_back = restored && healthy;
    let errs: Vec<String> = errors.into_iter().filter(|s| !s.is_empty()).collect();
    RollbackResult {
        attempted: true,
        rolled_back,
        rollback_healthy: healthy,
        rollback_error: errs.join("; "),
        manual_intervention_required: !rolled_back,
    }
}

pub struct TxInfo {
    pub target: PathBuf,
    pub existed: bool,
    pub old_decl: Option<Value>,
    pub old_tool: Option<ToolSpec>,
    pub old_data_files: Vec<String>,
}

pub struct TxOpts {
    pub id: String,
    pub error_prefix: String,
    pub snapshot: bool,
    pub carry_old_data: bool,
    pub require_existing: bool,
}

impl TxOpts {
    pub fn new(id: &str) -> Self {
        Self {
            id: id.to_string(),
            error_prefix: "工具配置无效: ".to_string(),
            snapshot: false,
            carry_old_data: false,
            require_existing: false,
        }
    }
}

pub struct TxResult {
    pub created: bool,
    pub tool: ToolSpec,
    pub healthy: Option<bool>,
    pub snapshot: Option<PathBuf>,
    pub warnings: Vec<String>,
}

/// 事务总管:同 id 串行 → 检查 → 停旧进程 → 构建候选 → 带数据 → 校验 → 快照 → 交换(失败回滚)→ 激活等健康
pub async fn run_tool_transaction<F, B>(
    opts: TxOpts,
    check: Option<F>,
    build: B,
) -> AppResult<TxResult>
where
    F: FnOnce(&TxInfo) -> AppResult<()> + Send,
    B: FnOnce(&TxInfo) -> AppResult<PathBuf> + Send,
{
    let safe_id = assert_tool_id(&opts.id, "工具 id")?;
    let _g = manager::lock_tool(&safe_id).await;
    let target = tool_dir(tools_dir(), &safe_id)?;
    let existed = target.exists();
    let old_decl = if existed { read_decl(&target) } else { None };
    let old_data_files = decl_data_files(old_decl.as_ref());
    let old_tool = get_tool(&safe_id);
    if opts.require_existing && (!existed || old_tool.is_none()) {
        return Err(AppError::new(404, format!("工具不存在: {}", safe_id)));
    }
    let info = TxInfo {
        target: target.clone(),
        existed,
        old_decl: old_decl.clone(),
        old_tool: old_tool.clone(),
        old_data_files: old_data_files.clone(),
    };
    if let Some(f) = check {
        f(&info)?;
    }
    let mut candidate: Option<PathBuf> = None;
    let mut state = RollbackState::default();
    let old_backup = tools_dir().join(format!(
        ".old-{}-{}-{}",
        safe_id,
        base36(util::now_ms() as u64),
        util::random_hex(2)
    ));
    let outcome: AppResult<TxResult> = async {
        if existed {
            if let Some(ot) = &old_tool {
                if ot.type_ == "app" && !ot.paused {
                    manager::stop_locked(&safe_id).await;
                    state.stopped_old = true;
                }
            }
        }
        let cand = build(&info)?;
        if cand.as_os_str().is_empty() {
            return Err(AppError::new(500, "内部错误: 候选目录未生成"));
        }
        candidate = Some(cand.clone());
        if opts.carry_old_data && existed {
            carry_old_data_files(&target, &cand, &old_data_files)?;
        }
        validate_tool_dir(&safe_id, &cand, &opts.error_prefix, true).map_err(AppError::bad_request)?;
        let mut warnings: Vec<String> = Vec::new();
        let mut snapshot_dir: Option<PathBuf> = None;
        if opts.snapshot && existed {
            let (dir, mirror_error) = snapshot_program_files(&target, &old_data_files, &safe_id)?;
            snapshot_dir = Some(dir);
            if !mirror_error.is_empty() {
                warnings.push(format!("覆盖前快照离卷复制失败: {}", mirror_error));
            }
        }
        if existed {
            fs::rename(&target, &old_backup).map_err(|e| AppError::new(500, e.to_string()))?;
            state.old_moved = true;
        }
        if let Err(e) = fs::rename(&cand, &target) {
            if state.old_moved {
                if fs::rename(&old_backup, &target).is_ok() {
                    state.old_moved = false;
                }
            }
            return Err(AppError::new(500, e.to_string()));
        }
        candidate = None;
        state.swapped = true;
        restore_tool(&safe_id);
        scan_tools();
        let t = get_tool(&safe_id);
        let Some(t) = t else {
            return Err(AppError::bad_request(format!("{}{}", opts.error_prefix, "未知")));
        };
        if !t.valid {
            return Err(AppError::bad_request(format!("{}{}", opts.error_prefix, t.error)));
        }
        let mut healthy: Option<bool> = None;
        if t.type_ == "app" && !t.paused {
            let rr = manager::reconcile_locked(&safe_id).await;
            let h = rr.as_ref().map(|r| r.healthy).unwrap_or(false);
            healthy = Some(h);
            if !h {
                let reason = rr
                    .as_ref()
                    .map(|r| r.error.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "健康检查未通过".to_string());
                warnings.push(reason.clone());
                return Err(AppError::new(
                    502,
                    format!("{}新版本健康检查未通过: {}", opts.error_prefix, reason),
                )
                .with_code("health_check_failed"));
            }
        }
        if state.old_moved {
            match fs::remove_dir_all(&old_backup) {
                Ok(_) => state.old_moved = false,
                Err(e) => warnings.push(format!("清理旧目录失败: {}", e)),
            }
        }
        Ok(TxResult {
            created: !existed,
            tool: t,
            healthy,
            snapshot: snapshot_dir,
            warnings,
        })
    }
    .await;
    match outcome {
        Ok(r) => Ok(r),
        Err(mut e) => {
            if state.swapped || state.old_moved || state.stopped_old {
                let rb = restore_swapped_state(&safe_id, &target, &old_backup, &mut state, existed).await;
                let health_failure = e.code.as_deref() == Some("health_check_failed");
                attach_rollback_result(&mut e, &rb, existed, health_failure);
            }
            if let Some(c) = candidate {
                let _ = fs::remove_dir_all(c);
            }
            Err(e)
        }
    }
}

/// 浏览器 URL 生成
pub fn tool_public_url(tool: &ToolSpec, base_url: &str) -> String {
    if tool.type_ == "link" {
        return if tool.url.is_empty() { String::new() } else { tool.url.clone() };
    }
    let b = base_url.trim_end_matches('/');
    format!("{}/tool/{}/", b, tool.id)
}

fn decode_base64_lenient(s: &str) -> Vec<u8> {
    let filtered: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '-' | '_'))
        .collect();
    base64::engine::general_purpose::STANDARD
        .decode(filtered.as_bytes())
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(filtered.trim_end_matches('=')))
        .unwrap_or_default()
}

fn normalize_file_list(files: Option<&Value>) -> AppResult<Vec<(String, Vec<u8>)>> {
    let Some(Value::Array(arr)) = files else {
        return Err(AppError::bad_request("files 需为数组 [{path, content}]"));
    };
    if arr.len() > MAX_DEPLOY_FILES {
        return Err(AppError::bad_request(format!("文件数超限(>{})", MAX_DEPLOY_FILES)));
    }
    let mut total: usize = 0;
    let mut out = Vec::new();
    for f in arr {
        if !f.is_object() {
            return Err(AppError::bad_request("files 每项需为 {path, content}"));
        }
        let rel = safe_rel_path(&util::js_string_or_empty(f.get("path")))?;
        let Some(Value::String(content)) = f.get("content") else {
            return Err(AppError::bad_request(format!("文件内容需为字符串: {}", rel)));
        };
        let enc = f.get("encoding").and_then(|v| v.as_str()).unwrap_or("utf8");
        let buf = if enc == "base64" {
            decode_base64_lenient(content)
        } else {
            content.as_bytes().to_vec()
        };
        total += buf.len();
        if total > MAX_DEPLOY_BYTES {
            let mb = (MAX_DEPLOY_BYTES as f64 / 1024.0 / 1024.0).round() as i64;
            return Err(AppError::bad_request(format!("部署文件总大小超限(>{}MB)", mb)));
        }
        out.push((rel, buf));
    }
    Ok(out)
}

fn write_files_under(root: &Path, files: &[(String, Vec<u8>)]) -> AppResult<()> {
    for (rel, buf) in files {
        write_file_safe(root, rel, buf).map_err(AppError::bad_request)?;
    }
    Ok(())
}

/// 纯 zip 零输入安装:解压 → 读声明 → 校验 → 事务安装 → 启动
pub async fn deploy_from_zip(data: &[u8], filename: &str, confirm: bool) -> (u16, Value) {
    let tmp = match make_temp_dir(".tmp-import-") {
        Ok(t) => t,
        Err(e) => return (e.status, e.to_json()),
    };
    let extract_dir = tmp.join("x");
    let res: AppResult<(u16, Value)> = async {
        check_zip_buffer(data).map_err(AppError::bad_request)?;
        fs::create_dir_all(&extract_dir).map_err(|e| AppError::bad_request(e.to_string()))?;
        unzip_bytes(data, &extract_dir).map_err(AppError::bad_request)?;
        let Some(manifest_path) = find_manifest(&extract_dir) else {
            return Ok((
                400,
                json!({"ok": false, "error": "zip 内未找到 tool.json / manifest.json,无法自动创建"}),
            ));
        };
        let text = fs::read_to_string(&manifest_path).map_err(|_| AppError::bad_request("tool.json 解析失败"))?;
        let spec: Value = serde_json::from_str(&text).map_err(|_| AppError::bad_request("tool.json 解析失败"))?;
        let chk = validate_manifest(&spec);
        if !chk.get("ok").map(truthy).unwrap_or(false) {
            let errs: Vec<String> = chk
                .get("errors")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(js_string).collect())
                .unwrap_or_default();
            return Ok((
                400,
                json!({"ok": false, "error": format!("tool.json 无效: {}", errs.join("; "))}),
            ));
        }
        let re_zip = regex::RegexBuilder::new(r"\.zip$").case_insensitive(true).build().unwrap();
        let zip_base = re_zip.replace(filename, "").to_string();
        let fallback = if zip_base.is_empty() { "tool".to_string() } else { zip_base };
        let raw_id = match spec.get("id") {
            Some(v) if truthy(v) => js_string(v),
            _ => fallback,
        };
        let id: String = {
            let lower = raw_id.to_lowercase();
            lower
                .chars()
                .map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' { c } else { '-' })
                .collect()
        };
        if id.is_empty() || !crate::safe_path::is_valid_tool_id(&id) {
            return Ok((400, json!({"ok": false, "error": format!("工具 id 无效: {}", id)})));
        }
        let tool_root = manifest_path.parent().unwrap_or(&extract_dir).to_path_buf();
        if spec.get("type").and_then(|v| v.as_str()) == Some("static")
            && !tool_root.join("site").join("index.html").exists()
        {
            return Ok((400, json!({"ok": false, "error": "static 型 zip 需包含 site/index.html"})));
        }
        let upgrade_slot: std::sync::Arc<std::sync::Mutex<Option<Value>>> =
            std::sync::Arc::new(std::sync::Mutex::new(None));
        let upgrade_check = upgrade_slot.clone();
        let spec_check = spec.clone();
        let mut opts = TxOpts::new(&id);
        opts.snapshot = true;
        opts.carry_old_data = true;
        let r = run_tool_transaction(
            opts,
            Some(move |info: &TxInfo| {
                if !info.existed {
                    return Ok(());
                }
                let old_version = info
                    .old_decl
                    .as_ref()
                    .and_then(|d| d.get("version"))
                    .map(js_string)
                    .unwrap_or_default();
                let old_version = old_version.trim().to_string();
                let new_version = spec_check
                    .get("version")
                    .map(js_string)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let up = if !old_version.is_empty() && !new_version.is_empty() {
                    let c = compare_version(&new_version, &old_version);
                    json!({
                        "from": old_version, "to": new_version,
                        "direction": if c > 0 { "up" } else if c < 0 { "down" } else { "same" },
                    })
                } else {
                    json!({"from": old_version, "to": new_version, "direction": "unknown"})
                };
                let is_down = up.get("direction").and_then(|v| v.as_str()) == Some("down");
                *upgrade_check.lock().unwrap() = Some(up.clone());
                if is_down && !confirm {
                    return Err(AppError::new(409, "检测到版本回退,需确认后继续")
                        .with_extra("upgrade", up)
                        .with_extra("needConfirm", Value::Bool(true)));
                }
                Ok(())
            }),
            move |_info: &TxInfo| Ok(tool_root.clone()),
        )
        .await;
        match r {
            Ok(r) => {
                let mut body = Map::new();
                body.insert("ok".into(), Value::Bool(true));
                body.insert("created".into(), Value::Bool(r.created));
                body.insert("tool".into(), public_tool(&r.tool));
                if let Some(up) = upgrade_slot.lock().unwrap().clone() {
                    body.insert("upgrade".into(), up);
                }
                if !r.warnings.is_empty() {
                    body.insert(
                        "warnings".into(),
                        Value::Array(r.warnings.into_iter().map(Value::String).collect()),
                    );
                }
                Ok((201, Value::Object(body)))
            }
            Err(e) => {
                let need_confirm = e.extra.get("needConfirm").map(truthy).unwrap_or(false);
                if e.status == 409 && need_confirm {
                    let mut body = Map::new();
                    body.insert("ok".into(), Value::Bool(false));
                    body.insert("error".into(), Value::String(e.message));
                    body.insert("needConfirm".into(), Value::Bool(true));
                    if let Some(up) = e.extra.get("upgrade") {
                        body.insert("upgrade".into(), up.clone());
                    }
                    return Ok((409, Value::Object(body)));
                }
                Ok((e.status, e.to_json()))
            }
        }
    }
    .await;
    let _ = fs::remove_dir_all(&tmp);
    match res {
        Ok(v) => v,
        Err(e) => (e.status, e.to_json()),
    }
}

fn first_truthy_str(args: &Value, old: Option<&Value>, key: &str, default: &str) -> String {
    if let Some(v) = args.get(key) {
        if truthy(v) {
            return js_string(v);
        }
    }
    if let Some(o) = old {
        if let Some(v) = o.get(key) {
            if truthy(v) {
                return js_string(v);
            }
        }
    }
    default.to_string()
}

fn desc_of(args: &Value, old: Option<&Value>) -> String {
    if let Some(v) = args.get("desc") {
        if !v.is_null() {
            return js_string(v);
        }
        return String::new();
    }
    old.and_then(|o| o.get("desc"))
        .filter(|v| truthy(v))
        .map(js_string)
        .unwrap_or_default()
}

fn trim_ref(v: String) -> String {
    v.trim().to_string()
}

/// AI 的 deploy_tool:创建(或 overwrite:true 覆盖)工具
pub async fn deploy_ai_tool(args: &Value, ctx: &AiCtx) -> AppResult<Value> {
    let id = assert_tool_id(&util::js_string_or_empty(args.get("id")), "工具 id")?;
    let type_ = match args.get("type") {
        Some(Value::Null) | None => String::new(),
        Some(v) => js_string(v),
    };
    if !["static", "app", "link"].contains(&type_.as_str()) {
        return Err(AppError::bad_request("type 仅支持 static / app / link"));
    }
    let mut capabilities_decl: Option<Vec<String>> = None;
    if let Some(caps_val) = args.get("capabilities") {
        if caps_val.is_null() && !args.as_object().map(|o| o.contains_key("capabilities")).unwrap_or(false) {
            // 不存在
        } else {
            if type_ != "app" {
                return Err(AppError::bad_request("capabilities 仅支持 app 型工具"));
            }
            let cap_errs = validate_capability_declaration(&type_, Some(caps_val));
            if !cap_errs.is_empty() {
                return Err(AppError::bad_request(format!(
                    "capabilities 声明无效: {}",
                    cap_errs.join("; ")
                )));
            }
            let mut dedup: Vec<String> = Vec::new();
            if let Value::Array(arr) = caps_val {
                for c in arr {
                    let s = js_string(c);
                    if !dedup.contains(&s) {
                        dedup.push(s);
                    }
                }
            }
            capabilities_decl = Some(dedup);
        }
    }
    let mut ai_decl: Option<Value> = None;
    if let Some(ai_val) = args.get("ai") {
        if type_ != "app" {
            return Err(AppError::bad_request(
                "ai 只读数据源声明在 v1 仅支持 app 型工具（static 读取后端尚未实现）",
            ));
        }
        let check = validate_ai_contract(Some(ai_val));
        if !check.ok {
            return Err(AppError::bad_request(format!("ai 声明无效: {}", check.errors.join("; "))));
        }
        ai_decl = check.ai.map(|c| c.to_json());
    }
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut entry = String::new();
    let old_decl_pre = get_tool(&id).and_then(|t| read_decl(&t.dir));
    let app_runtime = match args.get("runtime") {
        Some(v) if truthy(v) => js_string(v),
        _ => old_decl_pre
            .as_ref()
            .and_then(|d| d.get("runtime"))
            .filter(|v| truthy(v))
            .map(js_string)
            .unwrap_or_else(|| "python".to_string()),
    };
    if type_ == "app" && !["python", "rust"].contains(&app_runtime.as_str()) {
        return Err(AppError::bad_request("runtime 仅支持 python / rust"));
    }
    let runtime_c = app_runtime.clone();
    if type_ == "static" || type_ == "app" {
        files = normalize_file_list(args.get("files"))?;
        if type_ == "static" && !files.iter().any(|(rel, _)| rel == "index.html") {
            return Err(AppError::bad_request("static 型 files 必须包含站点根 index.html"));
        }
        if type_ == "app" {
            let default_entry = if app_runtime == "python" { "server.py" } else { "" };
            let raw_entry = match args.get("entry") {
                Some(v) if truthy(v) => js_string(v),
                _ => old_decl_pre
                    .as_ref()
                    .and_then(|d| d.get("entry"))
                    .filter(|v| truthy(v))
                    .map(js_string)
                    .unwrap_or_else(|| default_entry.to_string()),
            };
            if raw_entry.trim().is_empty() {
                return Err(AppError::bad_request("runtime=rust 需要提供 entry(可执行文件相对路径)"));
            }
            entry = safe_rel_path(&raw_entry)?;
            if !files.iter().any(|(rel, _)| rel == &entry) {
                return Err(AppError::bad_request(format!("app 型 files 必须包含入口文件 {}", entry)));
            }
        }
    }
    let args_c = args.clone();
    let ctx_token = ctx.token.clone();
    let type_c = type_.clone();
    let id_c = id.clone();
    let files_c = files.clone();
    let entry_c = entry.clone();
    let caps_c = capabilities_decl.clone();
    let ai_c = ai_decl.clone();
    let args_c1 = args_c.clone();
    let id_c1 = id_c.clone();
    let mut opts = TxOpts::new(&id);
    opts.snapshot = true;
    opts.carry_old_data = true;
    let r = run_tool_transaction(
        opts,
        Some(move |info: &TxInfo| {
            if info.existed {
                if args_c1.get("overwrite") != Some(&Value::Bool(true)) {
                    return Err(AppError::new(
                        409,
                        format!("工具已存在: {}（覆盖请传 overwrite:true，覆盖前会自动快照旧程序文件）", id_c1),
                    ));
                }
                assert_tool_mutation_allowed(ctx_token.as_ref(), &id_c1, "overwrite")?;
                let is_author = ctx_token.as_ref().map(|t| normalize_ai_scope(&t.scope) == "author").unwrap_or(false);
                let current = tool_revision(&info.target, &info.old_data_files);
                check_expected_revision(
                    args_c1.get("expectedRevision"),
                    current.as_deref(),
                    is_author,
                    "覆盖工具",
                )?;
            }
            Ok(())
        }),
        move |info: &TxInfo| {
            let staging = make_temp_dir(".tmp-deploy-")?;
            let res: AppResult<()> = (|| {
                let old_decl = info.old_decl.as_ref();
                let mut decl_name = "tool.json";
                let mut spec: Map<String, Value>;
                if type_c == "static" {
                    write_files_under(&staging.join("site"), &files_c)?;
                    spec = Map::new();
                    spec.insert("id".into(), Value::String(id_c.clone()));
                    spec.insert(
                        "name".into(),
                        Value::String(trim_ref(first_truthy_str(&args_c, old_decl, "name", &id_c))),
                    );
                    spec.insert("desc".into(), Value::String(desc_of(&args_c, old_decl)));
                    spec.insert(
                        "group".into(),
                        Value::String(first_truthy_str(&args_c, old_decl, "group", "工具")),
                    );
                    spec.insert(
                        "icon".into(),
                        Value::String(first_truthy_str(&args_c, old_decl, "icon", "🌐")),
                    );
                    spec.insert("type".into(), Value::String("static".into()));
                } else if type_c == "app" {
                    write_files_under(&staging, &files_c)?;
                    let old_port = old_decl
                        .and_then(|d| d.get("port"))
                        .and_then(|v| v.as_i64());
                    let port = match old_port {
                        Some(p) => p,
                        None => new_tool_port()?,
                    };
                    let health = first_truthy_str(&args_c, old_decl, "health", "/health");
                    spec = match (info.existed, old_decl.and_then(|d| d.as_object())) {
                        (true, Some(m)) => m.clone(),
                        _ => Map::new(),
                    };
                    spec.remove("type");
                    spec.remove("cmd");
                    spec.remove("url");
                    spec.insert("id".into(), Value::String(id_c.clone()));
                    spec.insert(
                        "name".into(),
                        Value::String(trim_ref(first_truthy_str(&args_c, old_decl, "name", &id_c))),
                    );
                    spec.insert("desc".into(), Value::String(desc_of(&args_c, old_decl)));
                    spec.insert(
                        "group".into(),
                        Value::String(first_truthy_str(&args_c, old_decl, "group", "工具")),
                    );
                    spec.insert(
                        "icon".into(),
                        Value::String(first_truthy_str(&args_c, old_decl, "icon", "⚙️")),
                    );
                    spec.insert("runtime".into(), Value::String(runtime_c.clone()));
                    spec.insert("entry".into(), Value::String(entry_c.clone()));
                    spec.insert("port".into(), Value::from(port));
                    spec.insert("health".into(), Value::String(health));
                    if let Some(caps) = &caps_c {
                        spec.insert(
                            "capabilities".into(),
                            Value::Array(caps.iter().map(|s| Value::String(s.clone())).collect()),
                        );
                    }
                    if let Some(ai) = &ai_c {
                        spec.insert("ai".into(), ai.clone());
                    }
                    let need_df = !matches!(spec.get("dataFiles"), Some(Value::Array(_)));
                    if need_df {
                        spec.insert("dataFiles".into(), json!(["data/**"]));
                    }
                    decl_name = "manifest.json";
                } else {
                    let raw_url = match args_c.get("url") {
                        Some(v) if truthy(v) => js_string(v),
                        _ => old_decl
                            .and_then(|d| d.get("url"))
                            .filter(|v| truthy(v))
                            .map(js_string)
                            .unwrap_or_default(),
                    };
                    let url = assert_link_url(&raw_url).map_err(AppError::bad_request)?;
                    spec = Map::new();
                    spec.insert("id".into(), Value::String(id_c.clone()));
                    spec.insert(
                        "name".into(),
                        Value::String(trim_ref(first_truthy_str(&args_c, old_decl, "name", &id_c))),
                    );
                    spec.insert("desc".into(), Value::String(desc_of(&args_c, old_decl)));
                    spec.insert(
                        "group".into(),
                        Value::String(first_truthy_str(&args_c, old_decl, "group", "工具")),
                    );
                    spec.insert(
                        "icon".into(),
                        Value::String(first_truthy_str(&args_c, old_decl, "icon", "🔗")),
                    );
                    spec.insert("type".into(), Value::String("link".into()));
                    spec.insert("url".into(), Value::String(url));
                }
                let text = format!("{}\n", util::pretty(&Value::Object(spec)));
                fs::write(staging.join(decl_name), text).map_err(|e| AppError::new(500, e.to_string()))?;
                Ok(())
            })();
            match res {
                Ok(()) => Ok(staging.clone()),
                Err(e) => {
                    let _ = fs::remove_dir_all(&staging);
                    Err(e)
                }
            }
        },
    )
    .await;
    let r = r?;
    if r.created {
        if let Some(tok) = &ctx.token {
            set_tool_owner(&id, "ai", Some(&tok.id));
        }
    }
    let mut out = Map::new();
    out.insert("ok".into(), Value::Bool(true));
    out.insert("created".into(), Value::Bool(r.created));
    out.insert("id".into(), Value::String(id.clone()));
    out.insert("type".into(), Value::String(r.tool.type_.clone()));
    out.insert("name".into(), Value::String(r.tool.name.clone()));
    out.insert("url".into(), Value::String(tool_public_url(&r.tool, &ctx.base_url)));
    out.insert(
        "healthy".into(),
        r.healthy.map(Value::Bool).unwrap_or(Value::Null),
    );
    out.insert("files".into(), Value::from(files.len()));
    out.insert(
        "revision".into(),
        revision_of_tool(&r.tool).map(Value::String).unwrap_or(Value::Null),
    );
    out.insert("owner".into(), Value::String(get_tool_owner(&id).owner));
    if let Some(snap) = &r.snapshot {
        if let Ok(rel) = snap.strip_prefix(data_dir()) {
            out.insert(
                "snapshot".into(),
                Value::String(rel.to_string_lossy().replace('\\', "/")),
            );
        }
    }
    if !r.warnings.is_empty() {
        out.insert(
            "warnings".into(),
            Value::Array(r.warnings.into_iter().map(Value::String).collect()),
        );
    }
    Ok(Value::Object(out))
}

/// AI 的 update_tool_files:增量增/改/删文件
pub async fn update_tool_files(args: &Value, ctx: &AiCtx) -> AppResult<Value> {
    let id = assert_tool_id(&util::js_string_or_empty(args.get("id")), "工具 id")?;
    let put_val = args.get("put").cloned().unwrap_or(Value::Array(vec![]));
    let remove_val = args.get("remove").cloned().unwrap_or(Value::Array(vec![]));
    if !put_val.is_array() || !remove_val.is_array() {
        return Err(AppError::bad_request("put/remove 需为数组"));
    }
    let put_len = put_val.as_array().map(|a| a.len()).unwrap_or(0);
    let remove_len = remove_val.as_array().map(|a| a.len()).unwrap_or(0);
    if put_len == 0 && remove_len == 0 {
        return Err(AppError::bad_request("put 与 remove 至少提供一项"));
    }
    let files = normalize_file_list(Some(&put_val))?;
    let mut remove_rels: Vec<String> = Vec::new();
    for p in remove_val.as_array().unwrap() {
        let s = match p {
            Value::String(s) => s.clone(),
            other => js_string(other),
        };
        remove_rels.push(safe_rel_path(&s)?);
    }
    let removed_slot: std::sync::Arc<std::sync::Mutex<Vec<String>>> =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let args_c = args.clone();
    let ctx_token = ctx.token.clone();
    let id_c = id.clone();
    let files_c = files.clone();
    let remove_c = remove_rels.clone();
    let mut opts = TxOpts::new(&id);
    opts.error_prefix = "更新后工具配置无效: ".to_string();
    opts.snapshot = true;
    opts.require_existing = true;
    let args_c1 = args_c.clone();
    let id_c1 = id_c.clone();
    let files_c1 = files_c.clone();
    let remove_c1 = remove_c.clone();
    let r = run_tool_transaction(
        opts,
        Some(move |info: &TxInfo| {
            assert_tool_mutation_allowed(ctx_token.as_ref(), &id_c1, "update")?;
            let is_author = ctx_token.as_ref().map(|t| normalize_ai_scope(&t.scope) == "author").unwrap_or(false);
            let current = tool_revision(&info.target, &info.old_data_files);
            check_expected_revision(
                args_c1.get("expectedRevision"),
                current.as_deref(),
                is_author,
                "更新工具",
            )?;
            let old_tool = info.old_tool.as_ref().ok_or_else(|| AppError::new(404, format!("工具不存在: {}", id_c1)))?;
            if old_tool.type_ == "link" {
                return Err(AppError::bad_request("link 型不支持更新文件"));
            }
            if old_tool.type_ != "static" {
                for (rel, _) in &files_c1 {
                    if rel == "tool.json" || rel == "manifest.json" {
                        return Err(AppError::bad_request(
                            "不允许通过 update_tool_files 修改声明文件(tool.json/manifest.json)",
                        ));
                    }
                }
                for rel in &remove_c1 {
                    if rel == "tool.json" || rel == "manifest.json" {
                        return Err(AppError::bad_request("不允许删除声明文件"));
                    }
                }
            }
            Ok(())
        }),
        {
            let removed_slot = removed_slot.clone();
            move |info: &TxInfo| {
                let cand = make_temp_dir(".tmp-update-")?;
                let res: AppResult<()> = (|| {
                    clone_tree(&info.target, &cand).map_err(AppError::new_500)?;
                    let old_tool = info.old_tool.as_ref().unwrap();
                    let is_static = old_tool.type_ == "static";
                    let root = if is_static { cand.join("site") } else { cand.clone() };
                    for (rel, buf) in &files_c {
                        write_file_safe(&root, rel, buf).map_err(AppError::bad_request)?;
                    }
                    for rel in &remove_c {
                        let f = root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
                        if !is_inside(&root, &f) {
                            return Err(AppError::new(500, format!("路径越界: {}", rel)));
                        }
                        let st = match fs::symlink_metadata(&f) {
                            Ok(s) => s,
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                            Err(e) => return Err(AppError::new(500, e.to_string())),
                        };
                        if st.is_dir() {
                            return Err(AppError::bad_request(format!("remove 只接受文件: {}", rel)));
                        }
                        if st.file_type().is_symlink() {
                            return Err(AppError::bad_request(format!("remove 不接受符号链接: {}", rel)));
                        }
                        fs::remove_file(&f).map_err(|e| AppError::new(500, e.to_string()))?;
                        removed_slot.lock().unwrap().push(rel.clone());
                    }
                    Ok(())
                })();
                match res {
                    Ok(()) => Ok(cand.clone()),
                    Err(e) => {
                        let _ = fs::remove_dir_all(&cand);
                        Err(e)
                    }
                }
            }
        },
    )
    .await;
    let r = r?;
    let removed = removed_slot.lock().unwrap().clone();
    let mut out = Map::new();
    out.insert("ok".into(), Value::Bool(true));
    out.insert("id".into(), Value::String(r.tool.id.clone()));
    out.insert("type".into(), Value::String(r.tool.type_.clone()));
    out.insert(
        "written".into(),
        Value::Array(files.iter().map(|(rel, _)| Value::String(rel.clone())).collect()),
    );
    out.insert(
        "removed".into(),
        Value::Array(removed.into_iter().map(Value::String).collect()),
    );
    out.insert("healthy".into(), r.healthy.map(Value::Bool).unwrap_or(Value::Null));
    out.insert("url".into(), Value::String(tool_public_url(&r.tool, &ctx.base_url)));
    out.insert(
        "revision".into(),
        revision_of_tool(&r.tool).map(Value::String).unwrap_or(Value::Null),
    );
    out.insert("owner".into(), Value::String(get_tool_owner(&id).owner));
    if !r.warnings.is_empty() {
        out.insert(
            "warnings".into(),
            Value::Array(r.warnings.into_iter().map(Value::String).collect()),
        );
    }
    Ok(Value::Object(out))
}

/// 删除工具(带锁 + 归属校验 + 删除前单工具备份 + 停进程)
pub async fn delete_tool_safe(id: &str, token: Option<&AiToken>, expected_revision: Option<&Value>) -> AppResult<Value> {
    let safe_id = assert_tool_id(id, "工具 id")?;
    let _g = manager::lock_tool(&safe_id).await;
    let target = tool_dir(tools_dir(), &safe_id)?;
    let t = get_tool(&safe_id);
    assert_tool_mutation_allowed(token, &safe_id, "delete")?;
    let current = if target.exists() {
        tool_revision(&target, t.as_ref().map(|x| x.data_files.as_slice()).unwrap_or(&[]))
    } else {
        None
    };
    check_expected_revision(expected_revision, current.as_deref(), false, "删除工具")?;
    let mut backup = None;
    if target.exists() {
        backup = toolbackup::backup_tool(&safe_id).map_err(AppError::new_500)?;
    }
    if let Some(t) = &t {
        if t.type_ == "app" {
            manager::stop_locked(&safe_id).await;
        }
    }
    let r = remove_tool(&safe_id).map_err(AppError::new_500)?;
    clear_tool_owner(&safe_id);
    manager::remove_run_locked(&safe_id).await;
    let skip = vec![safe_id.clone()];
    manager::reconcile_all_skip(&skip).await;
    let mut warnings: Vec<String> = Vec::new();
    if let Some(b) = &backup {
        if let Some(Value::Array(arr)) = b.get("warnings") {
            for w in arr {
                warnings.push(js_string(w));
            }
        }
    }
    let mut out = r.as_object().cloned().unwrap_or_default();
    out.insert(
        "ghost".into(),
        Value::Bool(out.get("ghost").map(truthy).unwrap_or(false)),
    );
    out.insert(
        "backup".into(),
        backup
            .as_ref()
            .and_then(|b| b.get("file").cloned())
            .unwrap_or(Value::Null),
    );
    if !warnings.is_empty() {
        out.insert(
            "warnings".into(),
            Value::Array(warnings.into_iter().map(Value::String).collect()),
        );
    }
    Ok(Value::Object(out))
}

/// 重启 app 工具(锁内归属校验 + 等待健康)
pub async fn restart_tool_safe(id: &str, token: Option<&AiToken>) -> AppResult<Value> {
    let safe_id = assert_tool_id(id, "工具 id")?;
    let _g = manager::lock_tool(&safe_id).await;
    let Some(t) = get_tool(&safe_id) else {
        return Err(AppError::new(404, format!("工具不存在: {}", safe_id)));
    };
    if t.type_ != "app" {
        return Err(AppError::bad_request("只有 app 型工具支持重启"));
    }
    assert_tool_mutation_allowed(token, &safe_id, "restart")?;
    let r = manager::restart_locked(&safe_id, Some(t.clone())).await;
    Ok(json!({"ok": true, "id": t.id, "healthy": r.healthy, "status": r.status}))
}

/// 敏感路径判定
fn is_sensitive_rel_path(rel: &str) -> bool {
    let norm = rel.replace('\\', "/");
    let segs: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();
    if segs.is_empty() {
        return false;
    }
    if segs.iter().any(|s| s.eq_ignore_ascii_case("data")) {
        return true;
    }
    let base = segs[segs.len() - 1].to_lowercase();
    base == ".env" || base.starts_with(".env.") || base == "manifest.json" || base == "tool.json"
}

/// AI 的 read_tool_file
pub fn read_tool_file(args: &Value, restricted: bool, label: &str) -> AppResult<Value> {
    let who = if label.is_empty() { "只读令牌" } else { label };
    let id = assert_tool_id(&util::js_string_or_empty(args.get("id")), "工具 id")?;
    let Some(t) = get_tool(&id) else {
        return Err(AppError::new(404, format!("工具不存在: {}", id)));
    };
    if t.type_ == "link" {
        return Err(AppError::bad_request("link 型没有文件"));
    }
    let rel = safe_rel_path(&util::js_string_or_empty(args.get("path")))?;
    if restricted && is_sensitive_rel_path(&rel) {
        return Err(AppError::new(
            403,
            format!("{}不能读取工具声明文件、.env 或 data 目录（可能含密钥/数据）", who),
        ));
    }
    let root = if t.type_ == "static" { t.dir.join("site") } else { t.dir.clone() };
    let f = root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
    if !root.exists() {
        return Err(AppError::new(404, format!("文件不存在: {}", rel)));
    }
    let real = match real_inside(&root, &f) {
        Ok(r) => r,
        Err(e) => {
            if e.contains("路径越界") {
                return Err(AppError::new(403, "路径越界"));
            }
            return Err(AppError::new(404, format!("文件不存在: {}", rel)));
        }
    };
    let real_root = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let real_rel = real
        .strip_prefix(&real_root)
        .ok()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    if restricted && (is_sensitive_rel_path(&rel) || is_sensitive_rel_path(&real_rel)) {
        return Err(AppError::new(
            403,
            format!("{}不能读取工具声明文件、.env 或 data 目录（可能含密钥/数据）", who),
        ));
    }
    let st = fs::metadata(&real).map_err(|e| AppError::new(404, e.to_string()))?;
    if !st.is_file() {
        return Err(AppError::bad_request(format!("不是文件: {}", rel)));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if restricted && st.nlink() > 1 {
            return Err(AppError::new(403, format!("{}不能读取硬链接文件（可能泄露其他文件内容）", who)));
        }
    }
    if st.len() > MAX_READ_BYTES {
        let kb = (MAX_READ_BYTES as f64 / 1024.0).round() as i64;
        return Err(AppError::bad_request(format!("文件过大(>{}KB): {}", kb, rel)));
    }
    let buf = fs::read(&real).map_err(|e| AppError::new(500, e.to_string()))?;
    let binary = buf[..buf.len().min(1024)].contains(&0);
    let mut out = Map::new();
    out.insert("ok".into(), Value::Bool(true));
    out.insert("id".into(), Value::String(id));
    out.insert("path".into(), Value::String(rel));
    out.insert("encoding".into(), Value::String(if binary { "base64".into() } else { "utf8".into() }));
    out.insert("size".into(), Value::from(buf.len()));
    out.insert(
        "content".into(),
        Value::String(if binary {
            base64::engine::general_purpose::STANDARD.encode(&buf)
        } else {
            String::from_utf8_lossy(&buf).to_string()
        }),
    );
    Ok(Value::Object(out))
}

/// 列出工具(供 AI list_tools);按 id 稳定排序
pub fn list_tools_for_ai(base_url: &str) -> Vec<Value> {
    let mut tools = list_tools();
    tools.sort_by(|a, b| a.id.cmp(&b.id));
    tools
        .iter()
        .map(|t| {
            let v = public_tool(t);
            let mut m = v.as_object().cloned().unwrap_or_default();
            m.insert("url".into(), Value::String(tool_public_url(t, base_url)));
            m.insert(
                "revision".into(),
                revision_of_tool(t).map(Value::String).unwrap_or(Value::Null),
            );
            m.insert("owner".into(), Value::String(get_tool_owner(&t.id).owner));
            for (k, val) in describe_tool_data(t) {
                m.insert(k, val);
            }
            Value::Object(m)
        })
        .collect()
}

pub fn _unused_zip() -> Vec<u8> {
    zip_pack(&[])
}
