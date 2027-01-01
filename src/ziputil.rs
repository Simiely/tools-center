// ziputil.rs - 极简 zip 打包/解包(store/deflate,UTF-8 名,与平台备份格式对齐)
use chrono::{Datelike, Local, TimeZone, Timelike};
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use std::io::{Read, Write};

pub struct ZipIn {
    pub name: String,
    pub data: Vec<u8>,
    pub mtime_ms: i64,
}

pub struct ZipOut {
    pub name: String,
    pub data: Vec<u8>,
}

fn crc32(data: &[u8]) -> u32 {
    crc32fast::hash(data)
}

fn dos_time(ms: i64) -> (u16, u16) {
    let dt = Local.timestamp_millis_opt(ms).single().unwrap_or_else(|| Local.timestamp_millis_opt(0).unwrap());
    let year = dt.year().clamp(1980, 2107) as u16;
    let date = ((year - 1980) << 9) | ((dt.month() as u16) << 5) | (dt.day() as u16);
    let time = ((dt.hour() as u16) << 11) | ((dt.minute() as u16) << 5) | ((dt.second() as u16) / 2);
    (time, date)
}

fn deflate_raw(data: &[u8]) -> Vec<u8> {
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::new(6));
    if enc.write_all(data).is_err() {
        return data.to_vec();
    }
    enc.finish().unwrap_or_else(|_| data.to_vec())
}

fn inflate_raw(data: &[u8], expected: usize) -> Result<Vec<u8>, String> {
    let mut dec = DeflateDecoder::new(data);
    let mut out = Vec::with_capacity(expected.min(1 << 20));
    let mut buf = [0u8; 8192];
    loop {
        let n = dec.read(&mut buf).map_err(|e| format!("解压失败: {}", e))?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
        if out.len() > 512 * 1024 * 1024 {
            return Err("zip 条目解压体积超限".to_string());
        }
    }
    Ok(out)
}

/// 打包为 zip(仅 deflate;目录项以 "/" 结尾、内容为空)
pub fn zip_pack(files: &[ZipIn]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    for f in files {
        let name = f.name.replace('\\', "/");
        let name_bytes = name.as_bytes();
        let raw = &f.data;
        let crc = crc32(raw);
        let comp = if raw.is_empty() { Vec::new() } else { deflate_raw(raw) };
        let method: u16 = if raw.is_empty() { 0 } else { 8 };
        let flags: u16 = 0x0800;
        let (dtime, ddate) = dos_time(f.mtime_ms);
        let local_offset = out.len() as u32;
        let comp_size = comp.len() as u32;
        let uncomp_size = raw.len() as u32;
        out.extend_from_slice(&0x04034b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&flags.to_le_bytes());
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&dtime.to_le_bytes());
        out.extend_from_slice(&ddate.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&comp_size.to_le_bytes());
        out.extend_from_slice(&uncomp_size.to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(&comp);
        central.extend_from_slice(&0x02014b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&flags.to_le_bytes());
        central.extend_from_slice(&method.to_le_bytes());
        central.extend_from_slice(&dtime.to_le_bytes());
        central.extend_from_slice(&ddate.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&comp_size.to_le_bytes());
        central.extend_from_slice(&uncomp_size.to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&local_offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }
    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);
    let count = files.len() as u16;
    out.extend_from_slice(&0x06054b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn u16_at(buf: &[u8], off: usize) -> Option<u16> {
    buf.get(off..off + 2).map(|b| u16::from_le_bytes([b[0], b[1]]))
}
fn u32_at(buf: &[u8], off: usize) -> Option<u32> {
    buf.get(off..off + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

/// 规范化 zip 内条目名并校验安全性(拒绝绝对路径与 .. 穿越)
pub fn normalize_entry_name(name: &str) -> Result<String, String> {
    let norm = name.replace('\\', "/");
    if norm.starts_with('/') || (norm.len() >= 2 && norm.as_bytes()[1] == b':') {
        return Err(format!("zip 条目非法(绝对路径): {}", name));
    }
    let mut parts = Vec::new();
    for p in norm.split('/') {
        if p == ".." {
            return Err(format!("zip 条目非法(路径穿越): {}", name));
        }
        if p.is_empty() || p == "." {
            continue;
        }
        parts.push(p);
    }
    Ok(parts.join("/"))
}

/// 解包 zip:返回所有文件;拒绝路径穿越/不支持的压缩方式/CRC 错误
pub fn zip_unpack(buf: &[u8]) -> Result<Vec<ZipOut>, String> {
    // 查找 EOCD
    if buf.len() < 22 {
        return Err("zip 不完整".to_string());
    }
    let min_pos = buf.len().saturating_sub(22 + 65535);
    let mut eocd = None;
    let mut i = buf.len() - 22;
    loop {
        if buf[i] == 0x50 && buf[i + 1] == 0x4b && buf[i + 2] == 0x05 && buf[i + 3] == 0x06 {
            eocd = Some(i);
            break;
        }
        if i == min_pos {
            break;
        }
        i -= 1;
    }
    let Some(eocd) = eocd else {
        return Err("zip 目录缺少末尾标记".to_string());
    };
    let entries = u16_at(buf, eocd + 10).unwrap_or(0) as usize;
    if entries > 10000 {
        return Err(format!("zip 条目数超限({}>10000),疑似 zip 炸弹", entries));
    }
    let mut pos = u32_at(buf, eocd + 16).unwrap_or(0) as usize;
    let mut out = Vec::new();
    let mut total: usize = 0;
    for _ in 0..entries {
        if u32_at(buf, pos) != Some(0x02014b50) {
            return Err("zip 中央目录损坏".to_string());
        }
        let method = u16_at(buf, pos + 10).unwrap_or(0);
        let crc = u32_at(buf, pos + 16).unwrap_or(0);
        let comp_size = u32_at(buf, pos + 20).unwrap_or(0) as usize;
        let uncomp_size = u32_at(buf, pos + 24).unwrap_or(0) as usize;
        let name_len = u16_at(buf, pos + 28).unwrap_or(0) as usize;
        let extra_len = u16_at(buf, pos + 30).unwrap_or(0) as usize;
        let comment_len = u16_at(buf, pos + 32).unwrap_or(0) as usize;
        let local_off = u32_at(buf, pos + 42).unwrap_or(0) as usize;
        let name_start = pos + 46;
        let Some(name_bytes) = buf.get(name_start..name_start + name_len) else {
            return Err("zip 中央目录损坏".to_string());
        };
        let name = String::from_utf8_lossy(name_bytes).to_string();
        pos = name_start + name_len + extra_len + comment_len;
        let safe_name = normalize_entry_name(&name)?;
        if name.ends_with('/') || name.ends_with('\\') {
            continue;
        }
        if u32_at(buf, local_off) != Some(0x04034b50) {
            return Err("zip 本地文件头损坏".to_string());
        }
        let l_name_len = u16_at(buf, local_off + 26).unwrap_or(0) as usize;
        let l_extra_len = u16_at(buf, local_off + 28).unwrap_or(0) as usize;
        let data_start = local_off + 30 + l_name_len + l_extra_len;
        let Some(comp) = buf.get(data_start..data_start + comp_size) else {
            return Err(format!("zip 条目数据不完整: {}", name));
        };
        let data = match method {
            0 => comp.to_vec(),
            8 => inflate_raw(comp, uncomp_size)?,
            other => return Err(format!("不支持的压缩方式: {}", other)),
        };
        if data.len() != uncomp_size {
            return Err(format!("zip 条目大小不匹配: {}", name));
        }
        if crc32(&data) != crc {
            return Err(format!("zip 条目 CRC 校验失败: {}", name));
        }
        total += data.len();
        if total > 200 * 1024 * 1024 {
            return Err("解压总体积超限(>200MB),疑似 zip 炸弹".to_string());
        }
        out.push(ZipOut {
            name: safe_name,
            data,
        });
    }
    Ok(out)
}

/// 递归收集目录内文件(跳过顶层排除项由调用方控制)
pub fn collect_dir(dir: &std::path::Path, prefix: &str, out: &mut Vec<ZipIn>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut items: Vec<_> = rd.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for ent in items {
        let name = ent.file_name().to_string_lossy().to_string();
        let full = ent.path();
        let zip_name = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", prefix, name)
        };
        let Ok(st) = std::fs::metadata(&full) else { continue };
        if st.is_dir() {
            collect_dir(&full, &zip_name, out);
        } else if st.is_file() {
            let mtime_ms = st
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if let Ok(data) = std::fs::read(&full) {
                out.push(ZipIn {
                    name: zip_name,
                    data,
                    mtime_ms,
                });
            }
        }
    }
}

/// 递归收集目录(空目录也生成条目;条目大小写 0)
pub fn collect_dir_with_empty(dir: &std::path::Path, prefix: &str, out: &mut Vec<ZipIn>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut items: Vec<_> = rd.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for ent in items {
        let name = ent.file_name().to_string_lossy().to_string();
        let full = ent.path();
        let zip_name = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", prefix, name)
        };
        let Ok(st) = std::fs::metadata(&full) else { continue };
        if st.is_dir() {
            let is_empty = std::fs::read_dir(&full).map(|mut r| r.next().is_none()).unwrap_or(false);
            if is_empty {
                out.push(ZipIn {
                    name: format!("{}/", zip_name),
                    data: Vec::new(),
                    mtime_ms: 0,
                });
            } else {
                collect_dir_with_empty(&full, &zip_name, out);
            }
        } else if st.is_file() {
            let mtime_ms = st
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            if let Ok(data) = std::fs::read(&full) {
                out.push(ZipIn {
                    name: zip_name,
                    data,
                    mtime_ms,
                });
            }
        }
    }
}
