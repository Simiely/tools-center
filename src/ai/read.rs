// ai/read.rs - 只读数据执行器(仅访问本机工具 127.0.0.1:<port>)
use crate::ai::catalog::get_read_source;
use crate::ai::contract::{AiSource, AI_READ_MAX_BYTES, AI_READ_TIMEOUT_MS};
use crate::error::{AppError, AppResult};
use crate::manager::status_of;
use crate::registry::ToolSpec;
use crate::util::{iso_now, js_string};
use futures_util::StreamExt;
use serde_json::{Map, Value};
use std::time::Duration;

pub struct ReadOpts {
    pub timeout_ms: u64,
    pub max_bytes: usize,
}

impl Default for ReadOpts {
    fn default() -> Self {
        Self {
            timeout_ms: AI_READ_TIMEOUT_MS,
            max_bytes: AI_READ_MAX_BYTES,
        }
    }
}

fn check_content_type(format: &str, content_type: &str) -> String {
    let ct = content_type.split(';').next().unwrap_or("").trim().to_lowercase();
    if ct.is_empty() {
        return "响应缺少 Content-Type".to_string();
    }
    if format == "json" {
        if ct == "application/json" || ct.ends_with("+json") {
            return String::new();
        }
        return format!("期望 JSON 响应，实际 Content-Type={}", ct);
    }
    if format == "markdown" {
        if ct == "text/markdown" || ct == "text/x-markdown" || ct == "text/plain" {
            return String::new();
        }
        return format!("期望 Markdown/纯文本响应，实际 Content-Type={}", ct);
    }
    if ct == "text/plain" {
        return String::new();
    }
    format!("期望纯文本响应，实际 Content-Type={}", ct)
}

/// 对单个已声明 source 执行只读 GET
pub async fn read_source(tool: &ToolSpec, source: &AiSource, opts: &ReadOpts) -> AppResult<Value> {
    let Some(port) = tool.port else {
        return Err(AppError::new(503, "工具端口无效，无法读取数据"));
    };
    if port <= 0 || port > 65535 {
        return Err(AppError::new(503, "工具端口无效，无法读取数据"));
    }
    if source.path.is_empty() || source.format.is_empty() {
        return Err(AppError::bad_request("数据源声明不完整"));
    }
    let timeout_ms = if opts.timeout_ms > 0 { opts.timeout_ms } else { AI_READ_TIMEOUT_MS };
    let max_bytes = if opts.max_bytes > 0 { opts.max_bytes } else { AI_READ_MAX_BYTES };
    let url = format!("http://127.0.0.1:{}{}", port, source.path);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| AppError::new(502, format!("请求本地工具失败: {}", e)))?;
    let res = match client
        .get(&url)
        .header("Accept", "application/json, text/markdown;q=0.9, text/plain;q=0.8")
        .header("User-Agent", "tools-center-ai-read/1")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            if e.is_timeout() {
                return Err(AppError::new(504, format!("读取工具数据超时（{}ms）", timeout_ms)));
            }
            return Err(AppError::new(502, format!("请求本地工具失败: {}", e)));
        }
    };
    let status = res.status();
    if (300..400).contains(&status.as_u16()) {
        return Err(AppError::new(502, "工具返回重定向，已拒绝（只读执行器不跟随重定向）"));
    }
    if status.as_u16() != 200 {
        return Err(AppError::new(502, format!("工具返回 HTTP {}", status.as_u16())));
    }
    let ct = res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let ct_err = check_content_type(&source.format, &ct);
    if !ct_err.is_empty() {
        return Err(AppError::new(
            502,
            format!("{}（数据源 {}/{}）", ct_err, tool.id, source.id),
        ));
    }
    if let Some(len) = res
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<f64>().ok())
    {
        if len.is_finite() && len > max_bytes as f64 {
            return Err(AppError::new(
                502,
                format!("工具响应过大（声明 {} 字节，上限 {} 字节）", len as i64, max_bytes),
            ));
        }
    }
    let mut buf: Vec<u8> = Vec::new();
    let mut stream = res.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => return Err(AppError::new(502, format!("读取工具响应失败: {}", e))),
        };
        if buf.len() + chunk.len() > max_bytes {
            return Err(AppError::new(
                502,
                format!("工具响应过大（超过 {} 字节上限）", max_bytes),
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    let text = String::from_utf8_lossy(&buf).to_string();
    let mut base = Map::new();
    base.insert("tool".into(), Value::String(tool.id.clone()));
    base.insert("source".into(), Value::String(source.id.clone()));
    base.insert("title".into(), Value::String(source.title.clone()));
    base.insert("format".into(), Value::String(source.format.clone()));
    base.insert("fetchedAt".into(), Value::String(iso_now()));
    if source.format == "json" {
        let data: Value = serde_json::from_str(&text)
            .map_err(|_| AppError::new(502, format!("数据源 {}/{} 返回不是合法 JSON", tool.id, source.id)))?;
        base.insert("data".into(), data);
        return Ok(Value::Object(base));
    }
    base.insert("text".into(), Value::String(text));
    Ok(Value::Object(base))
}

/// 平台 AI/MCP 调用入口:先确认工具存在、声明合法且正在运行,再执行只读 GET
pub async fn read_tool_data(tool_id: &str, source_id: &str, caller: &str) -> AppResult<Value> {
    let (tool, source) = get_read_source(tool_id, source_id)?;
    let st = status_of(&tool);
    let paused = st.get("paused").map(crate::util::truthy).unwrap_or(false);
    let status = st.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let health = st.get("health").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if paused || status != "running" {
        return Err(AppError::new(
            503,
            format!(
                "工具未运行，无法读取数据（{} 当前状态：{}{}）",
                tool.id,
                status,
                if paused { " / paused" } else { "" }
            ),
        ));
    }
    if health == "down" {
        return Err(AppError::new(
            503,
            format!("工具健康检查未通过，暂不读取数据（{}）", tool.id),
        ));
    }
    let opts = ReadOpts::default();
    let who = if caller.is_empty() {
        String::new()
    } else {
        format!(" token={}", caller.chars().take(12).collect::<String>())
    };
    match read_source(&tool, &source, &opts).await {
        Ok(result) => {
            let fmt = result.get("format").map(js_string).unwrap_or_default();
            println!("[ai-read]{} {}/{} ok format={}", who, tool.id, source.id, fmt);
            Ok(result)
        }
        Err(e) => {
            println!(
                "[ai-read]{} {}/{} error={} {}",
                who, tool.id, source.id, e.status, e.message
            );
            Err(e)
        }
    }
}
