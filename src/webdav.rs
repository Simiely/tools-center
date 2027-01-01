// webdav.rs - WebDAV 协议客户端(零依赖:MKCOL/PUT/GET,供备份/恢复与存储能力共用)
use crate::config::data_dir;
use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;

pub const BACKUP_DIR: &str = "tools-center/backup";

fn sync_file() -> PathBuf {
    data_dir().join("webdav.json")
}

pub fn load_sync_config() -> Option<Value> {
    crate::util::read_json_file(&sync_file())
}

pub fn save_sync_config(cfg: &Value) -> Result<(), String> {
    let f = sync_file();
    if let Some(dir) = f.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&f, crate::util::pretty(cfg)).map_err(|e| e.to_string())
}

fn auth_header(user: &str, pass: &str) -> String {
    use base64::Engine;
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", user, pass).as_bytes())
    )
}

fn base_of(base: &str) -> String {
    base.trim_end_matches('/').to_string()
}

fn file_url(base: &str, dir: &str, file: &str) -> String {
    format!("{}/{}/{}", base_of(base), dir.trim_matches('/'), file)
}

async fn dav_req(
    method: &str,
    url: &str,
    user: &str,
    pass: &str,
    body: Option<Vec<u8>>,
) -> Result<(u16, String), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(15000))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("网络错误: {}", e))?;
    let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let mut rb = client.request(m, url).header("Authorization", auth_header(user, pass));
    if let Some(b) = body {
        rb = rb.header("Content-Type", "application/octet-stream").body(b);
    }
    let resp = rb.send().await.map_err(|e| {
        if e.is_timeout() {
            "WebDAV 请求超时(15s)".to_string()
        } else {
            format!("网络错误: {}", e)
        }
    })?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    Ok((status, text))
}

/// 确保备份目录存在:多级目录逐级 MKCOL(200/201/301/405 均成功)
pub async fn ensure_dir(base: &str, user: &str, pass: &str, dir: &str) -> Result<(), String> {
    let base_url = base_of(base);
    let mut acc = String::new();
    for seg in dir.split('/').filter(|s| !s.is_empty()) {
        acc.push('/');
        acc.push_str(seg);
        let url = format!("{}{}/", base_url, acc);
        let (status, _) = dav_req("MKCOL", &url, user, pass, None).await?;
        if ![200, 201, 301, 405].contains(&status) {
            return Err(format!("创建目录失败(HTTP {})", status));
        }
    }
    Ok(())
}

pub async fn upload_file(base: &str, user: &str, pass: &str, dir: &str, file: &str, content: Vec<u8>) -> Result<(), String> {
    ensure_dir(base, user, pass, dir).await?;
    let (status, _) = dav_req("PUT", &file_url(base, dir, file), user, pass, Some(content)).await?;
    if (200..300).contains(&status) {
        return Ok(());
    }
    Err(format!("上传 {} 失败(HTTP {})", file, status))
}

pub async fn download_file(base: &str, user: &str, pass: &str, dir: &str, file: &str) -> Result<Option<String>, String> {
    let (status, text) = dav_req("GET", &file_url(base, dir, file), user, pass, None).await?;
    if status == 404 {
        return Ok(None);
    }
    if (200..300).contains(&status) {
        return Ok(Some(text));
    }
    Err(format!("下载 {} 失败(HTTP {})", file, status))
}

pub async fn test_connection(base: &str, user: &str, pass: &str) -> Result<bool, String> {
    ensure_dir(base, user, pass, BACKUP_DIR).await?;
    Ok(true)
}
