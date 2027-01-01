// safe_path.rs - 工具 id 与文件路径安全原语(唯一咽喉)
// 所有 "把 id/相对路径拼到磁盘目录" 的地方都走这里。
use std::fs;
use std::path::{Component, Path, PathBuf};

pub fn is_valid_tool_id(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// 校验工具 id(白名单:仅 [a-z0-9-] 且非空)
pub fn assert_tool_id(id: &str, label: &str) -> Result<String, String> {
    let s = id.trim();
    if !is_valid_tool_id(s) {
        return Err(format!("{} 需为 [a-z0-9-] 且非空", label));
    }
    Ok(s.to_string())
}

/// 校验并返回 tools 根下的工具目录(强制为 tools 的直接子目录)
pub fn tool_dir(root: &Path, id: &str) -> Result<PathBuf, String> {
    let base = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
    let safe = assert_tool_id(id, "工具 id")?;
    let dir = base.join(&safe);
    if dir.parent() != Some(base.as_path()) {
        return Err(format!("非法工具目录: {}", id));
    }
    Ok(dir)
}

/// 校验相对路径:拒绝绝对路径、..、空段、反斜杠、NUL;返回 POSIX 风格
pub fn safe_rel_path(p: &str) -> Result<String, String> {
    let s = p.trim();
    if s.is_empty() {
        return Err("文件路径不能为空".to_string());
    }
    if s.contains('\0') || s.contains('\\') || s.starts_with('/') {
        return Err(format!("非法文件路径: {}", p));
    }
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!("非法文件路径: {}", p));
    }
    let segs: Vec<&str> = s.split('/').collect();
    for seg in &segs {
        if seg.is_empty() || *seg == "." || *seg == ".." {
            return Err(format!("非法文件路径: {}", p));
        }
    }
    Ok(segs.join("/"))
}

fn lexical_clean(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// target 是否在 root 内(仅词法层面)
pub fn is_inside(root: &Path, target: &Path) -> bool {
    let base = lexical_clean(&std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf()));
    let t = lexical_clean(&std::path::absolute(target).unwrap_or_else(|_| target.to_path_buf()));
    t == base || t.starts_with(&base)
}

/// 读路径:realpath 后必须仍在 root 内(防符号链接逃逸)
pub fn real_inside(root: &Path, target: &Path) -> Result<PathBuf, String> {
    let real_root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let real = fs::canonicalize(target).map_err(|e| e.to_string())?;
    if !(real == real_root || real.starts_with(&real_root)) {
        return Err("路径越界".to_string());
    }
    Ok(real)
}

/// 写路径:校验相对路径 + 逐段 lstat(拒绝符号链接 / 父级非目录)
pub fn resolve_write_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let base = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
    let safe = safe_rel_path(rel)?;
    let segs: Vec<&str> = safe.split('/').collect();
    let mut cur = base.clone();
    for (i, seg) in segs.iter().enumerate() {
        cur = cur.join(seg);
        if !is_inside(&base, &cur) {
            return Err(format!("路径越界: {}", rel));
        }
        let meta = match fs::symlink_metadata(&cur) {
            Ok(m) => Some(m),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        let Some(m) = meta else { continue };
        if m.file_type().is_symlink() {
            return Err(format!("拒绝写入符号链接路径: {}", rel));
        }
        if i < segs.len() - 1 && !m.is_dir() {
            return Err(format!("父路径不是目录: {}", rel));
        }
        if i == segs.len() - 1 && m.is_dir() {
            return Err(format!("目标是目录: {}", rel));
        }
    }
    Ok(cur)
}

/// 安全写入文件:拒绝符号链接路径;若目标已存在先 unlink 再写
pub fn write_file_safe(root: &Path, rel: &str, buf: &[u8]) -> Result<PathBuf, String> {
    let base = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
    let dst = resolve_write_path(&base, rel)?;
    let parent = dst.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| base.clone());
    fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
    let real_root = fs::canonicalize(&base).map_err(|e| e.to_string())?;
    let real_parent = fs::canonicalize(&parent).map_err(|e| e.to_string())?;
    if !(real_parent == real_root || real_parent.starts_with(&real_root)) {
        return Err(format!("路径越界: {}", rel));
    }
    match fs::remove_file(&dst) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    fs::write(&dst, buf).map_err(|e| e.to_string())?;
    Ok(dst)
}

/// 复制/硬链接单个文件:同名覆盖;优先硬链接,失败回退复制
pub fn copy_file_or_link(src: &Path, dst: &Path, prefer_link: bool) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    match fs::remove_file(dst) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    if prefer_link {
        if fs::hard_link(src, dst).is_ok() {
            return Ok(());
        }
    }
    fs::copy(src, dst).map_err(|e| e.to_string())?;
    Ok(())
}
