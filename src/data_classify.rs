// data_classify.rs - 程序/数据/垃圾三分类(存储管理与升级保留共用)
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

pub const PROTECTED_FILES: &[&str] = &[
    "tool.json",
    "manifest.json",
    "package.json",
    "Dockerfile",
    "docker-compose.yml",
    "docker-compose.nas.example.yml",
    ".dockerignore",
    "README.md",
    "LICENSE",
    ".gitignore",
];

pub const DEFAULT_DATA_PATTERNS: &[&str] = &[
    "*.db",
    "*.db-wal",
    "*.db-shm",
    "*.sqlite",
    "*.sqlite3",
    "*.log",
    "data/**",
    "logs/**",
    "uploads/**",
    "upload/**",
    ".env",
    ".env.*",
    ".workbuddy/**",
    ".data/**",
    "wb-*.json",
];

pub const DEFAULT_JUNK_PATTERNS: &[&str] = &[
    "upload.zip",
    ".tmp-*",
    "*.tmp",
    "*.bak",
    "*.bak-*",
    "*.old",
    "*.orig",
    "Thumbs.db",
    ".DS_Store",
];

fn seg_match(seg: &str, pat: &str) -> bool {
    // 段内 glob:仅支持 *
    let parts: Vec<&str> = pat.split('*').collect();
    if parts.len() == 1 {
        return seg == pat;
    }
    let mut idx = 0usize;
    for (i, part) in parts.iter().enumerate() {
        if i == 0 {
            if !seg.starts_with(part) {
                return false;
            }
            idx = part.len();
        } else if i == parts.len() - 1 {
            if !seg[idx..].ends_with(part) {
                return false;
            }
            return seg.len() - idx >= part.len();
        } else {
            match seg[idx..].find(part) {
                Some(p) => idx += p + part.len(),
                None => return false,
            }
        }
    }
    true
}

fn glob_match_inner(segs: &[&str], psegs: &[&str], i: usize, j: usize) -> bool {
    if j == psegs.len() {
        return i == segs.len();
    }
    let p = psegs[j];
    if p == "**" {
        for k in i..=segs.len() {
            if glob_match_inner(segs, psegs, k, j + 1) {
                return true;
            }
        }
        return false;
    }
    if i >= segs.len() {
        return false;
    }
    seg_match(segs[i], p) && glob_match_inner(segs, psegs, i + 1, j + 1)
}

/// 简单 glob 匹配:支持 * (段内)与 ** (跨目录)
pub fn glob_match(rel_path: &str, pattern: &str) -> bool {
    let segs: Vec<&str> = rel_path.split('/').collect();
    let psegs: Vec<&str> = pattern.split('/').collect();
    glob_match_inner(&segs, &psegs, 0, 0)
}

pub fn matches_any(rel_path: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| glob_match(rel_path, p))
}

/// 递归统计目录总字节(不跟随符号链接判断目录,但 stats 跟随)
pub fn dir_size(dir: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = fs::read_dir(dir) {
        for ent in rd.flatten() {
            let p = ent.path();
            if let Ok(st) = fs::metadata(&p) {
                if st.is_dir() {
                    total += dir_size(&p);
                } else {
                    total += st.len();
                }
            }
        }
    }
    total
}

#[derive(Clone, Debug)]
pub struct FileEntry {
    pub name: String,
    pub rel: String,
    pub size: u64,
    pub mtime_ms: i64,
}

impl FileEntry {
    pub fn to_json(&self) -> Value {
        json!({"name": self.name, "rel": self.rel, "size": self.size, "mtime": self.mtime_ms})
    }
}

pub struct ClassifyResult {
    pub data: Vec<FileEntry>,
    pub junk: Vec<FileEntry>,
    pub prog_size: u64,
    pub data_size: u64,
    pub junk_size: u64,
}

fn mtime_ms(st: &fs::Metadata) -> i64 {
    st.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn walk_classify(
    cur: &Path,
    rel: &str,
    patterns: &[String],
    data: &mut Vec<FileEntry>,
    junk: &mut Vec<FileEntry>,
    prog_size: &mut u64,
    data_size: &mut u64,
    junk_size: &mut u64,
) {
    let Ok(rd) = fs::read_dir(cur) else { return };
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        let full = ent.path();
        let rel_path = if rel.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", rel, name)
        };
        let Ok(st) = fs::metadata(&full) else { continue };
        if st.is_dir() {
            if name == "node_modules" || name == ".git" {
                *prog_size += dir_size(&full);
                continue;
            }
            walk_classify(&full, &rel_path, patterns, data, junk, prog_size, data_size, junk_size);
            continue;
        }
        if !st.is_file() {
            continue;
        }
        if PROTECTED_FILES.contains(&name.as_str()) {
            *prog_size += st.len();
            continue;
        }
        let junk_patterns: Vec<String> = DEFAULT_JUNK_PATTERNS.iter().map(|s| s.to_string()).collect();
        if matches_any(&rel_path, &junk_patterns) {
            let e = FileEntry {
                name,
                rel: rel_path,
                size: st.len(),
                mtime_ms: mtime_ms(&st),
            };
            *junk_size += e.size;
            junk.push(e);
            continue;
        }
        if matches_any(&rel_path, patterns) {
            let e = FileEntry {
                name,
                rel: rel_path,
                size: st.len(),
                mtime_ms: mtime_ms(&st),
            };
            *data_size += e.size;
            data.push(e);
            continue;
        }
        *prog_size += st.len();
    }
}

/// 分类工具目录内文件:程序 / 数据 / 垃圾
pub fn classify_dir_files(dir: &Path, declared: &[String]) -> ClassifyResult {
    let mut patterns: Vec<String> = DEFAULT_DATA_PATTERNS.iter().map(|s| s.to_string()).collect();
    patterns.extend(declared.iter().cloned());
    let mut data = Vec::new();
    let mut junk = Vec::new();
    let mut prog_size = 0u64;
    let mut data_size = 0u64;
    let mut junk_size = 0u64;
    walk_classify(
        dir,
        "",
        &patterns,
        &mut data,
        &mut junk,
        &mut prog_size,
        &mut data_size,
        &mut junk_size,
    );
    data.sort_by(|a, b| b.size.cmp(&a.size));
    junk.sort_by(|a, b| b.size.cmp(&a.size));
    ClassifyResult {
        data,
        junk,
        prog_size,
        data_size,
        junk_size,
    }
}
