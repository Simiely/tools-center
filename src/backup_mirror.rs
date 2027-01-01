// backup_mirror.rs - 备份完整性与离卷冗余(本地失败中止写入;离卷失败仅告警不阻塞)
use crate::config::cfg;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

fn sha256_file(file: &Path) -> Result<String, String> {
    let mut f = fs::File::open(file).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    use std::io::Read;
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{:02x}", b)).collect())
}

/// 写 <file>.sha256 校验文件;返回 sha256 十六进制
pub fn write_checksum_sidecar(file: &Path) -> Result<String, String> {
    let h = sha256_file(file)?;
    let name = file.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let sidecar = PathBuf::from(format!("{}.sha256", file.to_string_lossy()));
    fs::write(&sidecar, format!("{}  {}\n", h, name)).map_err(|e| e.to_string())?;
    Ok(h)
}

/// 若存在 sidecar 则校验文件完整性;不一致抛错
pub fn verify_checksum_sidecar(file: &Path) -> Result<(), String> {
    let sidecar = PathBuf::from(format!("{}.sha256", file.to_string_lossy()));
    if !sidecar.exists() {
        return Ok(());
    }
    let text = fs::read_to_string(&sidecar).map_err(|e| e.to_string())?;
    let expected = text.trim().split_whitespace().next().unwrap_or("").to_string();
    let re = regex::Regex::new(r"^[0-9a-fA-F]{64}$").unwrap();
    if !re.is_match(&expected) {
        return Err("校验文件格式无效".to_string());
    }
    let actual = sha256_file(file)?;
    if actual != expected.to_lowercase() {
        return Err(format!(
            "文件内容与校验值不一致（expected {}…, actual {}…）",
            &expected[..12.min(expected.len())],
            &actual[..12.min(actual.len())]
        ));
    }
    Ok(())
}

fn mirror_base(kind: &str) -> Option<PathBuf> {
    let dir = &cfg().backup_mirror_dir;
    if dir.as_os_str().is_empty() {
        return None;
    }
    Some(dir.join(kind))
}

/// 复制单个文件(及其 .sha256 sidecar)到离卷目录;未配置时 skipped
pub fn mirror_file(kind: &str, src_file: &Path, name: Option<&str>) -> Value {
    let Some(base) = mirror_base(kind) else {
        return json!({"ok": true, "skipped": true, "dir": null});
    };
    let default_name = src_file.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let name = name.unwrap_or(default_name);
    let res = (|| -> Result<PathBuf, String> {
        fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        let dest = base.join(name);
        fs::copy(src_file, &dest).map_err(|e| e.to_string())?;
        let sidecar = PathBuf::from(format!("{}.sha256", src_file.to_string_lossy()));
        if sidecar.exists() {
            let _ = fs::copy(&sidecar, PathBuf::from(format!("{}.sha256", dest.to_string_lossy())));
        }
        Ok(dest)
    })();
    match res {
        Ok(dest) => json!({"ok": true, "skipped": false, "dir": dest.to_string_lossy()}),
        Err(e) => json!({"ok": false, "skipped": false, "dir": null, "error": e}),
    }
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for ent in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let from = ent.path();
        let to = dst.join(ent.file_name());
        let st = fs::metadata(&from).map_err(|e| e.to_string())?;
        if st.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if st.is_file() {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 递归复制目录到离卷目录;未配置时 skipped
pub fn mirror_dir(kind: &str, src_dir: &Path, name: Option<&str>) -> Value {
    let Some(base) = mirror_base(kind) else {
        return json!({"ok": true, "skipped": true, "dir": null});
    };
    let default_name = src_dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let name = name.unwrap_or(default_name);
    let res = (|| -> Result<PathBuf, String> {
        fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        let dest = base.join(name);
        let _ = fs::remove_dir_all(&dest);
        copy_dir_recursive(src_dir, &dest)?;
        Ok(dest)
    })();
    match res {
        Ok(dest) => json!({"ok": true, "skipped": false, "dir": dest.to_string_lossy()}),
        Err(e) => json!({"ok": false, "skipped": false, "dir": null, "error": e}),
    }
}

/// 清理离卷目录里超额的旧备份文件(只处理指定前缀/后缀)
pub fn prune_mirror(kind: &str, prefix: &str, suffix: &str, keep: usize) {
    let Some(base) = mirror_base(kind) else { return };
    let Ok(rd) = fs::read_dir(&base) else { return };
    let mut files: Vec<String> = rd
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.starts_with(prefix) && n.ends_with(suffix))
        .collect();
    files.sort();
    let drop_n = files.len().saturating_sub(keep);
    for f in files.into_iter().take(drop_n) {
        let _ = fs::remove_file(base.join(&f));
        let _ = fs::remove_file(base.join(format!("{}.sha256", f)));
    }
}
