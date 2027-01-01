// upload.rs - zip 上传预检 / 解压包解析 / 在线导入上传解析 / 内存上传
use crate::data_classify::dir_size;
use crate::safe_path::safe_rel_path;
use crate::ziputil::zip_unpack;
use std::fs;
use std::path::{Path, PathBuf};

pub const MAX_UPLOAD_BYTES: usize = 100 * 1024 * 1024;
pub const MAX_EXTRACT_BYTES: usize = 500 * 1024 * 1024;
pub const MAX_ZIP_ENTRIES: usize = 10000;

fn hex2(b: u8) -> String {
    format!("{:02x}", b)
}

fn find_subslice(buf: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from > buf.len() || buf.len() - from < needle.len() {
        return None;
    }
    let mut i = from;
    while i + needle.len() <= buf.len() {
        if &buf[i..i + needle.len()] == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn find_eocd(buf: &[u8]) -> Option<usize> {
    if buf.len() < 22 {
        return None;
    }
    let min_pos = buf.len().saturating_sub(22 + 65535);
    let mut i = buf.len() - 22;
    loop {
        if buf[i] == 0x50 && buf[i + 1] == 0x4b && buf[i + 2] == 0x05 && buf[i + 3] == 0x06 {
            return Some(i);
        }
        if i == min_pos {
            break;
        }
        i -= 1;
    }
    None
}

fn u16_at(buf: &[u8], off: usize) -> Option<u16> {
    buf.get(off..off + 2).map(|b| u16::from_le_bytes([b[0], b[1]]))
}
fn u32_at(buf: &[u8], off: usize) -> Option<u32> {
    buf.get(off..off + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

/// 快速魔数与完整性检查(不解析中央目录,仅确认是 zip 且含 EOCD)
pub fn check_zip_buffer(buf: &[u8]) -> Result<(), String> {
    let n = buf.len();
    if n < 22 {
        return Err(format!("上传/下载内容无效(仅 {} 字节),可能文件损坏或传输中断", n));
    }
    let is_zip = buf[0] == 0x50
        && buf[1] == 0x4b
        && (buf[2] == 0x03 || buf[2] == 0x05 || buf[2] == 0x07)
        && buf[3] == 0x04;
    if !is_zip {
        return Err(format!(
            "上传/下载内容不是 zip 文件(开头魔数 {}{}{}{},可能文件损坏或传成了网页/其他格式)",
            hex2(buf[0]),
            hex2(buf[1]),
            hex2(buf[2]),
            hex2(buf[3])
        ));
    }
    if find_eocd(buf).is_none() {
        return Err(format!("上传/下载的 zip 不完整(缺少末尾目录,共 {} 字节,疑似被截断)", n));
    }
    Ok(())
}

/// 解析中央目录做安全预检(体积/条目/穿越/符号链接/压缩方式/加密)
pub fn precheck_zip_buffer(buf: &[u8], max_bytes: usize, max_entries: usize) -> Result<(), String> {
    check_zip_buffer(buf)?;
    let eocd = find_eocd(buf).ok_or_else(|| "zip 不完整".to_string())?;
    let disk_n = u16_at(buf, eocd + 4).unwrap_or(0);
    let cd_disk = u16_at(buf, eocd + 6).unwrap_or(0);
    if disk_n != 0 || cd_disk != 0 {
        return Err("不支持分卷 zip".to_string());
    }
    let entries = u16_at(buf, eocd + 10).unwrap_or(0) as usize;
    let cd_size = u32_at(buf, eocd + 12).unwrap_or(0) as usize;
    let cd_offset = u32_at(buf, eocd + 16).unwrap_or(0) as usize;
    if entries == 0xffff || cd_size == 0xffffffff || cd_offset == 0xffffffff {
        return Err("不支持 ZIP64 格式".to_string());
    }
    if entries > max_entries {
        return Err(format!("zip 条目数超限({}>{},疑似 zip 炸弹", entries, max_entries));
    }
    if cd_offset.saturating_add(cd_size) > buf.len() {
        return Err("zip 中央目录损坏(偏移越界)".to_string());
    }
    let mut pos = cd_offset;
    let mut total: usize = 0;
    for _ in 0..entries {
        if u32_at(buf, pos) != Some(0x02014b50) {
            return Err("zip 中央目录损坏".to_string());
        }
        let flags = u16_at(buf, pos + 8).unwrap_or(0);
        let method = u16_at(buf, pos + 10).unwrap_or(0);
        let comp_size = u32_at(buf, pos + 20).unwrap_or(0);
        let uncomp_size = u32_at(buf, pos + 24).unwrap_or(0);
        let name_len = u16_at(buf, pos + 28).unwrap_or(0) as usize;
        let extra_len = u16_at(buf, pos + 30).unwrap_or(0) as usize;
        let comment_len = u16_at(buf, pos + 32).unwrap_or(0) as usize;
        let external_attr = u32_at(buf, pos + 38).unwrap_or(0);
        if flags & 1 != 0 {
            return Err("不支持加密 zip".to_string());
        }
        if method != 0 && method != 8 {
            return Err(format!("不支持的压缩方式: {}", method));
        }
        if comp_size == 0xffffffff || uncomp_size == 0xffffffff {
            return Err("不支持 ZIP64 格式".to_string());
        }
        let Some(name_bytes) = buf.get(pos + 46..pos + 46 + name_len) else {
            return Err("zip 中央目录损坏".to_string());
        };
        let name = String::from_utf8_lossy(name_bytes).to_string();
        let norm = name.replace('\\', "/");
        if norm.is_empty()
            || norm.contains('\0')
            || norm.starts_with('/')
            || (norm.len() >= 2 && norm.as_bytes()[1] == b':')
        {
            return Err(format!("zip 条目非法(绝对路径): {}", name));
        }
        if norm.split('/').any(|s| s == "..") {
            return Err(format!("zip 条目非法(路径穿越): {}", name));
        }
        let unix_mode = (external_attr >> 16) & 0xffff;
        if (unix_mode & 0o170000) == 0o120000 {
            return Err(format!("zip 条目非法(符号链接): {}", name));
        }
        total += uncomp_size as usize;
        if total > max_bytes {
            let mb = (max_bytes as f64 / 1024.0 / 1024.0).round() as i64;
            return Err(format!("解压体积超限(>{}MB),已中止", mb));
        }
        pos += 46 + name_len + extra_len + comment_len;
    }
    Ok(())
}

/// 解压 zip 字节到目标目录(全量预检 + 解压后体积复核)
pub fn unzip_bytes(buf: &[u8], dest: &Path) -> Result<(), String> {
    precheck_zip_buffer(buf, MAX_EXTRACT_BYTES, MAX_ZIP_ENTRIES)?;
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let before = dir_size(dest);
    let entries = zip_unpack(buf).map_err(|e| format!("解压失败: {}", e))?;
    for ent in entries {
        let rel = safe_rel_path(&ent.name)?;
        let path = dest.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&path, &ent.data).map_err(|e| e.to_string())?;
    }
    let after = dir_size(dest);
    if after.saturating_sub(before) > MAX_EXTRACT_BYTES as u64 {
        let mb = (MAX_EXTRACT_BYTES as f64 / 1024.0 / 1024.0).round() as i64;
        return Err(format!("解压体积超限(>{}MB),已中止", mb));
    }
    Ok(())
}

/// 在解压目录中查找工具声明(兼容根目录与一级子目录包装)
pub fn find_manifest(root: &Path) -> Option<PathBuf> {
    let root_manifest = root.join("manifest.json");
    if root_manifest.exists() {
        return Some(root_manifest);
    }
    let root_tool = root.join("tool.json");
    if root_tool.exists() {
        return Some(root_tool);
    }
    if let Ok(rd) = fs::read_dir(root) {
        let mut dirs: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        dirs.sort();
        for sub in dirs {
            let sm = sub.join("manifest.json");
            if sm.exists() {
                return Some(sm);
            }
            let st = sub.join("tool.json");
            if st.exists() {
                return Some(st);
            }
        }
    }
    None
}

pub struct UploadPart {
    pub name: String,
    pub filename: Option<String>,
    pub data: Vec<u8>,
}

pub struct MultipartData {
    pub fields: std::collections::HashMap<String, String>,
    pub files: Vec<UploadPart>,
}

/// 解析 multipart/form-data(最小实现,与旧版 parseMultipart 行为一致)
pub fn parse_multipart(body: &[u8], content_type: &str) -> Result<MultipartData, String> {
    let re = regex::RegexBuilder::new(r#"boundary=(?:"([^"]+)"|([^;]+))"#)
        .case_insensitive(true)
        .build()
        .unwrap();
    let boundary = match re.captures(content_type) {
        Some(c) => c
            .get(1)
            .or_else(|| c.get(2))
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default(),
        None => String::new(),
    };
    if boundary.is_empty() {
        return Err("缺少 boundary".to_string());
    }
    let sep = format!("--{}", boundary).into_bytes();
    let mut parts: Vec<&[u8]> = Vec::new();
    let mut idx = find_subslice(body, &sep, 0);
    while let Some(i) = idx {
        let from = i + sep.len();
        match find_subslice(body, &sep, from) {
            Some(next) => {
                parts.push(&body[from..next]);
                idx = Some(next);
            }
            None => break,
        }
    }
    let mut fields = std::collections::HashMap::new();
    let mut files: Vec<UploadPart> = Vec::new();
    let name_re = regex::Regex::new(r#"name="([^"]+)""#).unwrap();
    let fname_re = regex::Regex::new(r#"filename="([^"]*)""#).unwrap();
    for part in parts {
        let Some(he) = find_subslice(part, b"\r\n\r\n", 0) else {
            continue;
        };
        let header = String::from_utf8_lossy(&part[..he]).to_string();
        let data = part[he + 4..].to_vec();
        let Some(nm) = name_re.captures(&header) else {
            continue;
        };
        let field_name = nm.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
        if let Some(fm) = fname_re.captures(&header) {
            files.push(UploadPart {
                name: field_name,
                filename: Some(fm.get(1).map(|m| m.as_str().to_string()).unwrap_or_default()),
                data,
            });
        } else {
            fields.insert(field_name, String::from_utf8_lossy(&data).trim().to_string());
        }
    }
    Ok(MultipartData { fields, files })
}

/// 从上传流中解析出 zip 文件的原始字节(使用自有 multipart 边界解析,与旧版行为一致)
pub fn extract_zip_from_multipart(body: &[u8], content_type: &str) -> Result<Option<Vec<u8>>, String> {
    let re = regex::RegexBuilder::new(r#"boundary=(?:"([^"]+)"|([^;]+))"#)
        .case_insensitive(true)
        .build()
        .unwrap();
    let Some(caps) = re.captures(content_type) else {
        return Err("multipart 缺少 boundary".to_string());
    };
    let boundary = caps
        .get(1)
        .or_else(|| caps.get(2))
        .map(|m| m.as_str().trim().to_string())
        .unwrap_or_default();
    if boundary.is_empty() {
        return Err("multipart 缺少 boundary".to_string());
    }
    let sep = format!("--{}", boundary).into_bytes();
    let mut idx = match find_subslice(body, &sep, 0) {
        Some(i) => i,
        None => return Ok(None),
    };
    loop {
        idx += sep.len();
        // 跳过边界后的 CRLF
        if body.get(idx..idx + 2) == Some(b"\r\n") {
            idx += 2;
        } else if body.get(idx..idx + 1) == Some(b"\n") {
            idx += 1;
        }
        // 结束边界 --boundary--
        if body.get(idx..idx + 2) == Some(b"--") {
            break;
        }
        let next = match find_subslice(body, &sep, idx) {
            Some(n) => n,
            None => break,
        };
        let part = &body[idx..next];
        if let Some(hn) = find_subslice(part, b"\r\n\r\n", 0) {
            let header = String::from_utf8_lossy(&part[..hn]).to_string();
            let data = part[hn + 4..].to_vec();
            let fname_re = regex::RegexBuilder::new(r#"filename="([^"]*)""#).build().unwrap();
            if let Some(fc) = fname_re.captures(&header) {
                let fname = fc.get(1).map(|m| m.as_str().to_string());
                let is_zip = fname
                    .as_deref()
                    .map(|f| f.to_lowercase().ends_with(".zip"))
                    .unwrap_or(false);
                let ct_zip = header.to_lowercase().contains("application/zip") || header.to_lowercase().contains("octet-stream");
                if is_zip || ct_zip {
                    return Ok(Some(data));
                }
            }
        }
        idx = next;
    }
    Ok(None)
}
