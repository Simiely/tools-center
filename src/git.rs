// git.rs - Git 仓库导入工具(浅克隆 + 工具识别 + 事务落位)
use crate::deploy::{run_tool_transaction, TxInfo, TxOpts};
use crate::error::{AppError, AppResult};
use crate::registry::get_tool;
use crate::util::{self, base36, random_hex};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

/// 从 URL 推导工具 id: github.com/user/repo → repo,否则取最后路径段
pub fn derive_id_from_url(raw: &str) -> String {
    let re_git = regex::RegexBuilder::new(r"\.git$").case_insensitive(true).build().unwrap();
    let trimmed = raw.trim_end_matches('/');
    let clean = re_git.replace(trimmed, "");
    let seg = clean.split('/').filter(|s| !s.is_empty()).last().unwrap_or("");
    let fallback = || format!("tool-{}", base36(util::now_ms() as u64));
    if seg.is_empty() {
        return fallback();
    }
    let mapped: String = seg
        .chars()
        .map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' { c } else { '-' })
        .collect::<String>()
        .to_lowercase();
    if mapped.is_empty() {
        fallback()
    } else {
        mapped
    }
}

async fn run_git(args: &[String], cwd: &Path) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = cmd.spawn().map_err(|e| format!("无法执行 git: {}", e))?;
    let out = tokio::time::timeout(Duration::from_millis(120000), child.wait_with_output())
        .await
        .map_err(|_| "git 操作超时(120s)".to_string())?
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).to_string());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let msg = if !stderr.trim().is_empty() {
        stderr.trim().to_string()
    } else if !stdout.trim().is_empty() {
        stdout.trim().to_string()
    } else {
        format!("git 退出码 {:?}", out.status.code())
    };
    Err(msg.chars().take(300).collect())
}

fn find_manifest(d: &Path) -> Option<PathBuf> {
    let m = d.join("manifest.json");
    if m.exists() {
        return Some(m);
    }
    let t = d.join("tool.json");
    if t.exists() {
        return Some(t);
    }
    None
}

fn copy_dir_filtered(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for ent in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if name == ".git" {
            continue;
        }
        let from = ent.path();
        let to = dst.join(&name);
        let st = fs::metadata(&from).map_err(|e| e.to_string())?;
        if st.is_dir() {
            copy_dir_filtered(&from, &to)?;
        } else if st.is_file() {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub struct GitImport {
    pub id: String,
    pub dir: PathBuf,
    pub tool: crate::registry::ToolSpec,
    pub healthy: Option<bool>,
}

/// 从 Git 仓库导入工具
pub async fn import_from_git(url: &str, id: &str, branch: Option<&str>) -> AppResult<GitImport> {
    let url = url.trim();
    let re_remote = regex::Regex::new(r"^(https?|git|ssh)://").unwrap();
    let is_remote = re_remote.is_match(url);
    let is_local = (url.len() >= 3
        && url.as_bytes()[0].is_ascii_alphabetic()
        && url.as_bytes()[1] == b':'
        && (url.as_bytes()[2] == b'\\' || url.as_bytes()[2] == b'/'))
        || url.starts_with('/')
        || url.starts_with('.');
    if !is_remote && !is_local {
        return Err(AppError::bad_request("需要 git 仓库地址(https/git/ssh) 或本地路径"));
    }
    let target_id = if id.trim().is_empty() {
        derive_id_from_url(url)
    } else {
        id.trim().to_string()
    };
    if !crate::safe_path::is_valid_tool_id(&target_id) {
        return Err(AppError::bad_request("id 需为 [a-z0-9-]"));
    }
    if get_tool(&target_id).is_some() {
        return Err(AppError::bad_request(format!("工具已存在: {}", target_id)));
    }
    let dir = crate::config::tools_dir().join(&target_id);
    if dir.exists() {
        return Err(AppError::bad_request(format!(
            "目录已存在(冲突): {}",
            dir.to_string_lossy()
        )));
    }
    let tmp = crate::config::tools_dir().join(format!(".import-{}-{}", target_id, base36(util::now_ms() as u64)));
    let mut clone_args = vec!["clone".to_string(), "--depth".to_string(), "1".to_string()];
    if let Some(b) = branch.filter(|b| !b.is_empty()) {
        clone_args.push("--branch".into());
        clone_args.push(b.to_string());
    }
    clone_args.push(url.to_string());
    clone_args.push(tmp.to_string_lossy().to_string());
    if let Err(e) = run_git(&clone_args, crate::config::tools_dir()).await {
        let _ = fs::remove_dir_all(&tmp);
        return Err(AppError::bad_request(e));
    }
    let outcome: AppResult<GitImport> = async {
        let mut tool_dir = tmp.clone();
        let mut manifest_file = find_manifest(&tmp);
        if manifest_file.is_none() {
            let mut subs: Vec<String> = fs::read_dir(&tmp)
                .map_err(|e| AppError::bad_request(e.to_string()))?
                .flatten()
                .filter(|e| e.path().is_dir())
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect();
            subs.sort();
            let with = subs.into_iter().find(|n| find_manifest(&tmp.join(n)).is_some());
            match with {
                Some(n) => {
                    tool_dir = tmp.join(&n);
                    manifest_file = find_manifest(&tool_dir);
                }
                None => {
                    return Err(AppError::bad_request(
                        "仓库中未找到 manifest.json/tool.json(根或一级子目录)",
                    ))
                }
            }
        }
        let mut final_id = target_id.clone();
        if let Some(mf) = &manifest_file {
            if let Ok(text) = fs::read_to_string(mf) {
                if let Ok(declared) = serde_json::from_str::<Value>(&text) {
                    let did = match declared.get("id") {
                        Some(v) if util::truthy(v) => util::js_string(v),
                        _ => String::new(),
                    };
                    if crate::safe_path::is_valid_tool_id(&did) {
                        final_id = did;
                    }
                }
            }
        }
        if final_id != target_id {
            if get_tool(&final_id).is_some() {
                return Err(AppError::new(409, format!("工具已存在: {}", final_id)));
            }
            if crate::config::tools_dir().join(&final_id).exists() {
                return Err(AppError::new(409, format!("目录已存在(冲突): {}", final_id)));
            }
        }
        let final_id_c = final_id.clone();
        let final_id_b = final_id.clone();
        let tool_dir_c = tool_dir.clone();
        let mut opts = TxOpts::new(&final_id);
        opts.snapshot = true;
        let r = run_tool_transaction(
            opts,
            Some(move |info: &TxInfo| {
                if info.existed || info.old_tool.is_some() || get_tool(&final_id_c).is_some() {
                    return Err(AppError::new(409, format!("工具已存在: {}", final_id_c)));
                }
                Ok(())
            }),
            move |_info: &TxInfo| {
                if !tool_dir_c.exists() {
                    return Err(AppError::new(500, "克隆目录已不存在"));
                }
                let cand = crate::config::tools_dir().join(format!(
                    ".tmp-git-{}-{}-{}",
                    final_id_b,
                    base36(util::now_ms() as u64),
                    &random_hex(2)
                ));
                if let Err(e) = copy_dir_filtered(&tool_dir_c, &cand) {
                    let _ = fs::remove_dir_all(&cand);
                    return Err(AppError::new(500, e));
                }
                Ok(cand)
            },
        )
        .await?;
        Ok(GitImport {
            id: final_id,
            dir: r.tool.dir.clone(),
            tool: r.tool,
            healthy: r.healthy,
        })
    }
    .await;
    let _ = fs::remove_dir_all(&tmp);
    outcome
}
