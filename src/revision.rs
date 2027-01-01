// revision.rs - 工具代码版本号(内容寻址,不依赖 git)
use crate::data_classify::classify_dir_files;
use crate::registry::ToolSpec;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

fn walk_entries(
    cur: &Path,
    rel: &str,
    excluded: &std::collections::HashSet<String>,
    out: &mut Vec<(String, Option<String>, Option<PathBuf>, u64)>,
) {
    let Ok(rd) = fs::read_dir(cur) else { return };
    let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    names.sort();
    for name in names {
        if name == ".git" || name == "node_modules" {
            continue;
        }
        let full = cur.join(&name);
        let rel_path = if rel.is_empty() {
            format!("{}/", name).trim_end_matches('/').to_string()
        } else {
            format!("{}/{}", rel, name)
        };
        if excluded.contains(&rel_path) {
            continue;
        }
        let Ok(st) = fs::symlink_metadata(&full) else { continue };
        if st.file_type().is_symlink() {
            let link = fs::read_link(&full)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            out.push((rel_path, Some(link), None, 0));
            continue;
        }
        if st.is_dir() {
            walk_entries(&full, &rel_path, excluded, out);
            continue;
        }
        if !st.is_file() {
            continue;
        }
        out.push((rel_path, None, Some(full), st.len()));
    }
}

/// 计算工具目录的稳定版本号;目录不存在返回 None
pub fn tool_revision(dir: &Path, declared: &[String]) -> Option<String> {
    if !dir.exists() {
        return None;
    }
    let cls = classify_dir_files(dir, declared);
    let mut excluded = std::collections::HashSet::new();
    for f in &cls.data {
        excluded.insert(f.rel.clone());
    }
    for f in &cls.junk {
        excluded.insert(f.rel.clone());
    }
    let mut entries = Vec::new();
    walk_entries(dir, "", &excluded, &mut entries);
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut h = Sha256::new();
    for (rel, link, full, size) in entries {
        h.update(rel.as_bytes());
        h.update(b"\0");
        if let Some(link) = link {
            h.update(b"link:");
            h.update(link.as_bytes());
        } else {
            h.update(size.to_string().as_bytes());
            h.update(b"\0");
            match full.and_then(|f| fs::read(&f).ok()) {
                Some(buf) => h.update(&buf),
                None => h.update(b"<unreadable>"),
            }
        }
        h.update(b"\n");
    }
    Some(format!(
        "sha256:{}",
        h.finalize().iter().map(|b| format!("{:02x}", b)).collect::<String>()
    ))
}

pub fn revision_of_tool(tool: &ToolSpec) -> Option<String> {
    if tool.dir.as_os_str().is_empty() {
        return None;
    }
    tool_revision(&tool.dir, &tool.data_files)
}
