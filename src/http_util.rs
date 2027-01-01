// http_util.rs - HTTP 响应/请求体读取/URL 解码等通用小工具
use crate::error::{AppError, AppResult};
use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Response, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use std::collections::HashMap;

pub type RespBody = BoxBody<Bytes, std::io::Error>;

/// 完整内存响应体(自动带精确大小提示)
pub fn full_body(data: impl Into<Bytes>) -> RespBody {
    Full::new(data.into()).map_err(|never| match never {}).boxed()
}

/// 错误消息映射为 io::Error(供流式响应体)
pub fn io_err<E: std::fmt::Display>(e: E) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::Other, e.to_string())
}

pub fn json_response(status: u16, obj: &serde_json::Value) -> Response<RespBody> {
    let body = serde_json::to_string(obj).unwrap_or_else(|_| "{\"ok\":false,\"error\":\"序列化失败\"}".to_string());
    let mut resp = Response::new(full_body(body));
    *resp.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let h = resp.headers_mut();
    h.insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

pub fn json_response_with_headers(status: u16, obj: &serde_json::Value, extra: &[(&str, &str)]) -> Response<RespBody> {
    let mut resp = json_response(status, obj);
    for (k, v) in extra {
        if let (Ok(name), Ok(val)) = (
            http::header::HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            resp.headers_mut().insert(name, val);
        }
    }
    resp
}

/// 纯文本/字节响应(调用方自行给 Content-Type)
pub fn bytes_response(status: u16, content_type: &str, cache_control: Option<&str>, data: Vec<u8>) -> Response<RespBody> {
    let mut resp = Response::new(full_body(data));
    *resp.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if let Ok(v) = HeaderValue::from_str(content_type) {
        resp.headers_mut().insert(http::header::CONTENT_TYPE, v);
    }
    if let Some(cc) = cache_control {
        if let Ok(v) = HeaderValue::from_str(cc) {
            resp.headers_mut().insert(http::header::CACHE_CONTROL, v);
        }
    }
    resp
}

/// 空响应(指定状态码)
pub fn empty_response(status: u16) -> Response<RespBody> {
    let mut resp = Response::new(full_body(Bytes::new()));
    *resp.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    resp
}

/// 读取完整请求体(上限 100MB,与旧版 readBody 一致)
pub async fn read_body(req: hyper::Request<Incoming>) -> AppResult<Vec<u8>> {
    let limit = crate::upload::MAX_UPLOAD_BYTES;
    let mut body = req.into_body();
    let mut out: Vec<u8> = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|e| AppError::bad_request(format!("读取请求体失败: {}", e)))?;
        if let Ok(data) = frame.into_data() {
            if out.len() + data.len() > limit {
                return Err(AppError::bad_request("请求体过大(>100MB)"));
            }
            out.extend_from_slice(&data);
        }
    }
    Ok(out)
}

/// 请求体解析为 JSON(空串按 "{}" 处理);解析失败返回 "JSON 解析失败"
pub fn parse_json_body(bytes: &[u8]) -> Result<serde_json::Value, String> {
    let raw = String::from_utf8_lossy(bytes);
    let text = if raw.trim().is_empty() { "{}" } else { raw.as_ref() };
    serde_json::from_str::<serde_json::Value>(text).map_err(|_| "JSON 解析失败".to_string())
}

/// 宽松解析 JSON 请求体:失败回退空对象(对应 JS 中 try { jsonBody } catch { {} })
pub fn parse_json_body_lenient(bytes: &[u8]) -> serde_json::Value {
    parse_json_body(bytes).unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new()))
}

/// 查询字符串解析为 map(同名取第一个,按 form-urlencoded 解码)
pub fn parse_query(raw: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = raw {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            map.entry(k.to_string()).or_insert_with(|| v.to_string());
        }
    }
    map
}

/// percent-decode 路径段(非法 UTF-8 用替换字符)
pub fn decode_seg(s: &str) -> String {
    percent_encoding::percent_decode_str(s).decode_utf8_lossy().to_string()
}

pub fn header_str(headers: &HeaderMap, key: &str) -> String {
    headers
        .get(key)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}
