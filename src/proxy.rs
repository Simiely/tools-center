// proxy.rs - 工具反代(/tool/<id>/...):app 型 HTTP/WS 转发 + static 型静态托管
use crate::config::PROXY_TIMEOUT_MS;
use crate::http_util::{
    bytes_response, decode_seg, empty_response, full_body, header_str, io_err, json_response,
    RespBody,
};
use crate::registry::{get_tool, ToolSpec};
use crate::util::js_string;
use bytes::Bytes;
use http::header::{HeaderName, HeaderValue};
use http::{Method, Request, Response, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MIME: &[(&str, &str)] = &[
    (".html", "text/html; charset=utf-8"),
    (".htm", "text/html; charset=utf-8"),
    (".css", "text/css; charset=utf-8"),
    (".js", "text/javascript; charset=utf-8"),
    (".mjs", "text/javascript; charset=utf-8"),
    (".json", "application/json; charset=utf-8"),
    (".map", "application/json; charset=utf-8"),
    (".webmanifest", "application/manifest+json; charset=utf-8"),
    (".svg", "image/svg+xml"),
    (".png", "image/png"),
    (".jpg", "image/jpeg"),
    (".jpeg", "image/jpeg"),
    (".gif", "image/gif"),
    (".webp", "image/webp"),
    (".avif", "image/avif"),
    (".ico", "image/x-icon"),
    (".txt", "text/plain; charset=utf-8"),
    (".md", "text/markdown; charset=utf-8"),
    (".xml", "application/xml; charset=utf-8"),
    (".csv", "text/csv; charset=utf-8"),
    (".yaml", "text/yaml; charset=utf-8"),
    (".yml", "text/yaml; charset=utf-8"),
    (".wasm", "application/wasm"),
    (".pdf", "application/pdf"),
    (".zip", "application/zip"),
    (".woff", "font/woff"),
    (".woff2", "font/woff2"),
    (".ttf", "font/ttf"),
    (".otf", "font/otf"),
    (".mp3", "audio/mpeg"),
    (".wav", "audio/wav"),
    (".ogg", "audio/ogg"),
    (".mp4", "video/mp4"),
    (".webm", "video/webm"),
    (".mov", "video/quicktime"),
];

fn ext_lower(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_lowercase()))
        .unwrap_or_default()
}

fn static_content_type(file: &Path) -> &'static str {
    let ext = ext_lower(file);
    MIME.iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, ct)| *ct)
        .unwrap_or("application/octet-stream")
}

fn site_root(tool: &ToolSpec) -> Option<PathBuf> {
    std::fs::canonicalize(tool.dir.join("site")).ok()
}

fn as_file_in_root(root: &Path, p: &Path) -> Option<PathBuf> {
    let real = std::fs::canonicalize(p).ok()?;
    let inside = real == root || real.starts_with(root);
    if !inside {
        return None;
    }
    match std::fs::metadata(&real) {
        Ok(m) if m.is_file() => Some(real),
        _ => None,
    }
}

struct StaticHit {
    file: Option<PathBuf>,
    status: u16,
}

fn resolve_static_file(tool: &ToolSpec, raw_url_path: &str) -> StaticHit {
    let Some(root) = site_root(tool) else {
        return StaticHit { file: None, status: 404 };
    };
    let raw = match percent_encoding::percent_decode_str(raw_url_path).decode_utf8() {
        Ok(s) => s.to_string(),
        Err(_) => return StaticHit { file: None, status: 400 },
    };
    if raw.contains('\0') || raw.contains('\\') {
        return StaticHit { file: None, status: 403 };
    }
    let rel = raw.trim_start_matches('/');
    let trailing = rel.ends_with('/') || rel.is_empty();
    let segs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    for s in &segs {
        if *s == "." || *s == ".." || s.starts_with('.') {
            return StaticHit { file: None, status: 403 };
        }
    }
    let last = segs.last().copied().unwrap_or("");
    let has_ext = last.rfind('.').map(|i| i > 0).unwrap_or(false);
    let mut base = root.clone();
    for s in &segs {
        base.push(s);
    }
    if trailing {
        if let Some(f) = as_file_in_root(&root, &base.join("index.html")) {
            return StaticHit { file: Some(f), status: 200 };
        }
        if let Some(f) = as_file_in_root(&root, &root.join("index.html")) {
            return StaticHit { file: Some(f), status: 200 };
        }
        return StaticHit { file: None, status: 404 };
    }
    if let Some(f) = as_file_in_root(&root, &base) {
        return StaticHit { file: Some(f), status: 200 };
    }
    if let Some(f) = as_file_in_root(&root, &base.join("index.html")) {
        return StaticHit { file: Some(f), status: 200 };
    }
    if !has_ext {
        if let Some(f) = as_file_in_root(&root, &root.join("index.html")) {
            return StaticHit { file: Some(f), status: 200 };
        }
    }
    StaticHit { file: None, status: 404 }
}

fn parse_range(header: &str, size: u64) -> Option<Result<(u64, u64), ()>> {
    let h = header.trim();
    if h.is_empty() {
        return None;
    }
    let re = regex::Regex::new(r"^bytes=(\d*)-(\d*)$").unwrap();
    let Some(c) = re.captures(h) else {
        return Some(Err(()));
    };
    let a = c.get(1).map(|m| m.as_str()).unwrap_or("");
    let b = c.get(2).map(|m| m.as_str()).unwrap_or("");
    if a.is_empty() && b.is_empty() {
        return Some(Err(()));
    }
    let (start, end);
    if a.is_empty() {
        let n: i64 = match b.parse() {
            Ok(v) => v,
            Err(_) => return Some(Err(())),
        };
        if n <= 0 {
            return Some(Err(()));
        }
        start = size.saturating_sub(n as u64);
        end = size.saturating_sub(1);
    } else {
        let s: u64 = match a.parse() {
            Ok(v) => v,
            Err(_) => return Some(Err(())),
        };
        start = s;
        if b.is_empty() {
            end = size.saturating_sub(1);
        } else {
            let e: u64 = match b.parse() {
                Ok(v) => v,
                Err(_) => return Some(Err(())),
            };
            end = e.min(size.saturating_sub(1));
        }
    }
    if size == 0 || start > end || start >= size {
        return Some(Err(()));
    }
    Some(Ok((start, end)))
}

/// 静态托管(type:"static" 工具)
pub fn serve_static(method: &Method, headers: &http::HeaderMap, tool: &ToolSpec, pathname: &str) -> Response<RespBody> {
    if method != Method::GET && method != Method::HEAD {
        let mut resp = json_response(405, &json!({"ok": false, "error": "method not allowed"}));
        resp.headers_mut()
            .insert(http::header::ALLOW, HeaderValue::from_static("GET, HEAD"));
        return resp;
    }
    let base = format!("/tool/{}/", percent_encoding::utf8_percent_encode(&tool.id, percent_encoding::NON_ALPHANUMERIC));
    let raw_path: String = if let Some(stripped) = pathname.strip_prefix(&base) {
        stripped.to_string()
    } else {
        // 兜底:去掉 /tool/<id>/ 前缀
        let segs: Vec<&str> = pathname.splitn(4, '/').collect();
        if segs.len() >= 4 {
            segs[3].to_string()
        } else {
            String::new()
        }
    };
    let hit = resolve_static_file(tool, &raw_path);
    if hit.status == 400 {
        return json_response(400, &json!({"ok": false, "error": "bad request path"}));
    }
    if hit.status == 403 {
        return json_response(403, &json!({"ok": false, "error": "forbidden"}));
    }
    let mut file = hit.file;
    let mut status: u16 = 200;
    if file.is_none() {
        status = 404;
        if let Some(root) = site_root(tool) {
            if let Some(f) = as_file_in_root(&root, &root.join("404.html")) {
                file = Some(f);
            }
        }
        if file.is_none() {
            return json_response(404, &json!({"ok": false, "error": "not found"}));
        }
    }
    let file = file.unwrap();
    let meta = match std::fs::metadata(&file) {
        Ok(m) => m,
        Err(_) => return json_response(404, &json!({"ok": false, "error": "not found"})),
    };
    let size = meta.len();
    let mtime_sys = meta.modified().unwrap_or(UNIX_EPOCH);
    let mtime_ms = mtime_sys
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let ext = ext_lower(&file);
    let is_html = ext == ".html" || ext == ".htm";
    let etag = format!("W/\"{:x}-{:x}\"", size, mtime_ms);
    let last_mod = httpdate::fmt_http_date(mtime_sys);
    let cc = if is_html { "no-cache" } else { "public, max-age=0, must-revalidate" };
    let ct = static_content_type(&file);
    if status == 200 {
        let inm = header_str(headers, "if-none-match");
        if !inm.is_empty() && inm.split(',').any(|s| s.trim() == etag) {
            let mut resp = empty_response(304);
            let h = resp.headers_mut();
            h.insert(http::header::ETAG, HeaderValue::from_str(&etag).unwrap());
            h.insert(http::header::LAST_MODIFIED, HeaderValue::from_str(&last_mod).unwrap());
            h.insert(http::header::CACHE_CONTROL, HeaderValue::from_str(cc).unwrap());
            return resp;
        }
        let ims = header_str(headers, "if-modified-since");
        if !ims.is_empty() {
            if let Ok(t) = httpdate::parse_http_date(&ims) {
                let t_ms = t
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                if (mtime_ms / 1000) * 1000 <= t_ms {
                    let mut resp = empty_response(304);
                    let h = resp.headers_mut();
                    h.insert(http::header::ETAG, HeaderValue::from_str(&etag).unwrap());
                    h.insert(http::header::LAST_MODIFIED, HeaderValue::from_str(&last_mod).unwrap());
                    h.insert(http::header::CACHE_CONTROL, HeaderValue::from_str(cc).unwrap());
                    return resp;
                }
            }
        }
    }
    let range_header = header_str(headers, "range");
    let range = if status == 200 && !range_header.is_empty() {
        parse_range(&range_header, size)
    } else {
        None
    };
    if let Some(Err(())) = range {
        let mut resp = json_response(
            416,
            &json!({"ok": false, "error": "range not satisfiable"}),
        );
        resp.headers_mut().insert(
            http::header::CONTENT_RANGE,
            HeaderValue::from_str(&format!("bytes */{}", size)).unwrap(),
        );
        return resp;
    }
    let mut body_start: u64 = 0;
    let mut body_end: u64 = size.saturating_sub(1);
    let mut content_range: Option<String> = None;
    if let Some(Ok((s, e))) = range {
        body_start = s;
        body_end = e;
        status = 206;
        content_range = Some(format!("bytes {}-{}/{}", s, e, size));
    }
    let len = if size == 0 { 0 } else { body_end - body_start + 1 };
    let data: Vec<u8> = if method == Method::HEAD || len == 0 {
        Vec::new()
    } else {
        use std::io::{Read, Seek, SeekFrom};
        let mut f = match std::fs::File::open(&file) {
            Ok(f) => f,
            Err(_) => return json_response(404, &json!({"ok": false, "error": "not found"})),
        };
        let _ = f.seek(SeekFrom::Start(body_start));
        let mut buf = vec![0u8; len as usize];
        if f.read_exact(&mut buf).is_err() {
            return json_response(404, &json!({"ok": false, "error": "not found"}));
        }
        buf
    };
    let mut resp = Response::new(full_body(data));
    *resp.status_mut() = StatusCode::from_u16(status).unwrap();
    let h = resp.headers_mut();
    h.insert(http::header::CONTENT_TYPE, HeaderValue::from_str(ct).unwrap());
    h.insert(http::header::CACHE_CONTROL, HeaderValue::from_str(cc).unwrap());
    h.insert(http::header::ETAG, HeaderValue::from_str(&etag).unwrap());
    h.insert(http::header::LAST_MODIFIED, HeaderValue::from_str(&last_mod).unwrap());
    h.insert(http::header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    if let Some(cr) = content_range {
        h.insert(http::header::CONTENT_RANGE, HeaderValue::from_str(&cr).unwrap());
    }
    h.insert(http::header::CONTENT_LENGTH, HeaderValue::from_str(&len.to_string()).unwrap());
    resp
}

fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "proxy-connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

fn strip_hop_by_hop(headers: &mut http::HeaderMap) {
    let names: Vec<HeaderName> = headers.keys().cloned().collect();
    for n in names {
        if is_hop_by_hop(n.as_str()) {
            headers.remove(&n);
        }
    }
}

fn has_upgrade(headers: &http::HeaderMap) -> bool {
    let conn = header_str(headers, "connection").to_lowercase();
    headers.contains_key(http::header::UPGRADE) && conn.contains("upgrade")
}

fn bad_gateway() -> Response<RespBody> {
    json_response(502, &json!({"ok": false, "error": "上游不可达(工具未运行?)"}))
}

/// 处理 /tool/... 请求(由路由层调用)
pub async fn tool_proxy(req: Request<Incoming>) -> Response<RespBody> {
    let path = req.uri().path().to_string();
    let search = req.uri().query().map(|q| format!("?{}", q)).unwrap_or_default();
    let segs: Vec<&str> = path.split('/').collect();
    if segs.len() < 3 || segs[1] != "tool" {
        return json_response(404, &json!({"ok": false, "error": "not found"}));
    }
    let id = decode_seg(segs[2]);
    let Some(tool) = get_tool(&id) else {
        return json_response(404, &json!({"ok": false, "error": format!("tool not found: {}", id)}));
    };
    if tool.type_ == "link" {
        let rest = segs[3..].join("/");
        let to = format!("{}{}{}", tool.url, if rest.is_empty() { String::new() } else { format!("/{}", rest) }, search);
        let mut resp = empty_response(302);
        if let Ok(v) = HeaderValue::from_str(&to) {
            resp.headers_mut().insert(http::header::LOCATION, v);
        }
        return resp;
    }
    if !tool.valid {
        return json_response(500, &json!({"ok": false, "error": format!("tool 配置无效: {}", tool.error)}));
    }
    if tool.type_ == "static" {
        return serve_static(req.method(), req.headers(), &tool, &path);
    }
    if tool.type_ != "app" {
        return json_response(404, &json!({"ok": false, "error": format!("tool not found: {}", id)}));
    }
    let Some(port) = tool.port else {
        return bad_gateway();
    };
    let rest_path = segs[3..].join("/");
    let upstream_path = match url::Url::parse(&format!("http://127.0.0.1:{}/", port))
        .ok()
        .and_then(|base| base.join(&format!("{}{}", rest_path, search)).ok())
    {
        Some(u) => match u.query() {
            Some(q) => format!("{}?{}", u.path(), q),
            None => u.path().to_string(),
        },
        None => format!("/{}{}", rest_path, search),
    };
    let is_ws = has_upgrade(req.headers());
    proxy_to_upstream(req, port, &upstream_path, &id, is_ws).await
}

async fn connect_client(port: i64) -> Option<hyper::client::conn::http1::SendRequest<RespBody>> {
    let stream = match tokio::time::timeout(
        Duration::from_millis(PROXY_TIMEOUT_MS.min(10000)),
        tokio::net::TcpStream::connect(("127.0.0.1", port as u16)),
    )
    .await
    {
        Ok(Ok(s)) => s,
        _ => return None,
    };
    let _ = stream.set_nodelay(true);
    let io = TokioIo::new(stream);
    let (sender, conn) = hyper::client::conn::http1::handshake::<_, RespBody>(io).await.ok()?;
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    Some(sender)
}

async fn proxy_to_upstream(
    req: Request<Incoming>,
    port: i64,
    upstream_path: &str,
    tool_id: &str,
    is_ws: bool,
) -> Response<RespBody> {
    if is_ws {
        return proxy_ws(req, port, upstream_path).await;
    }
    proxy_http(req, port, upstream_path, tool_id).await
}

fn build_upstream_headers(src: &http::HeaderMap, port: i64) -> http::HeaderMap {
    let mut headers = src.clone();
    strip_hop_by_hop(&mut headers);
    headers.insert(
        http::header::HOST,
        HeaderValue::from_str(&format!("127.0.0.1:{}", port)).unwrap(),
    );
    headers.remove(http::header::CONTENT_LENGTH);
    headers
}

async fn proxy_ws(
    mut req: Request<Incoming>,
    port: i64,
    upstream_path: &str,
) -> Response<RespBody> {
    let Some(mut sender) = connect_client(port).await else {
        return bad_gateway();
    };
    let mut headers = req.headers().clone();
    strip_hop_by_hop(&mut headers);
    headers.insert(http::header::CONNECTION, HeaderValue::from_static("Upgrade"));
    if let Some(up) = req.headers().get(http::header::UPGRADE) {
        headers.insert(http::header::UPGRADE, up.clone());
    }
    headers.insert(
        http::header::HOST,
        HeaderValue::from_str(&format!("127.0.0.1:{}", port)).unwrap(),
    );
    let upstream_uri: http::Uri = match upstream_path.parse() {
        Ok(u) => u,
        Err(_) => return bad_gateway(),
    };
    let mut builder = Request::builder().method(req.method().clone()).uri(upstream_uri);
    if let Some(hs) = builder.headers_mut() {
        for (k, v) in headers.iter() {
            hs.append(k.clone(), v.clone());
        }
    }
    let up_req = match builder.body(full_body(Bytes::new())) {
        Ok(r) => r,
        Err(_) => return bad_gateway(),
    };
    let send_fut = sender.send_request(up_req);
    let mut up_res = match tokio::time::timeout(Duration::from_millis(PROXY_TIMEOUT_MS), send_fut).await {
        Ok(Ok(r)) => r,
        _ => return bad_gateway(),
    };
    if up_res.status() == StatusCode::SWITCHING_PROTOCOLS {
        let upstream_upgrade = hyper::upgrade::on(&mut up_res);
        let downstream_upgrade = hyper::upgrade::on(&mut req);
        tokio::spawn(async move {
            let (up, down) = tokio::join!(upstream_upgrade, downstream_upgrade);
            if let (Ok(up), Ok(down)) = (up, down) {
                let mut a = TokioIo::new(down);
                let mut b = TokioIo::new(up);
                let _ = tokio::io::copy_bidirectional(&mut a, &mut b).await;
            }
        });
        let mut out = Response::new(full_body(Bytes::new()));
        *out.status_mut() = up_res.status();
        let out_headers = out.headers_mut();
        for (k, v) in up_res.headers().iter() {
            if k.as_str().eq_ignore_ascii_case("transfer-encoding")
                || k.as_str().eq_ignore_ascii_case("content-length")
                || k.as_str().eq_ignore_ascii_case("keep-alive")
            {
                continue;
            }
            out_headers.append(k.clone(), v.clone());
        }
        return out;
    }
    // 上游拒绝升级:按普通响应返回
    let status = up_res.status().as_u16();
    let mut out_headers = http::HeaderMap::new();
    for (k, v) in up_res.headers().iter() {
        if is_hop_by_hop(k.as_str()) {
            continue;
        }
        out_headers.append(k.clone(), v.clone());
    }
    let stream_body = up_res.into_body().map_err(io_err);
    let mut resp = Response::new(BoxBody::new(stream_body));
    *resp.status_mut() = StatusCode::from_u16(status).unwrap();
    *resp.headers_mut() = out_headers;
    resp
}

async fn proxy_http(
    req: Request<Incoming>,
    port: i64,
    upstream_path: &str,
    tool_id: &str,
) -> Response<RespBody> {
    let Some(mut sender) = connect_client(port).await else {
        return bad_gateway();
    };
    let headers = build_upstream_headers(req.headers(), port);
    let upstream_uri: http::Uri = match upstream_path.parse() {
        Ok(u) => u,
        Err(_) => return bad_gateway(),
    };
    let (parts, incoming) = req.into_parts();
    let mut builder = Request::builder().method(parts.method.clone()).uri(upstream_uri);
    if let Some(hs) = builder.headers_mut() {
        for (k, v) in headers.iter() {
            hs.append(k.clone(), v.clone());
        }
    }
    let body: RespBody = BoxBody::new(incoming.map_err(io_err));
    let up_req = match builder.body(body) {
        Ok(r) => r,
        Err(_) => return bad_gateway(),
    };
    let send_fut = sender.send_request(up_req);
    let mut up_res = match tokio::time::timeout(Duration::from_millis(PROXY_TIMEOUT_MS), send_fut).await {
        Ok(Ok(r)) => r,
        _ => return bad_gateway(),
    };
    let status = up_res.status().as_u16();
    let ct = header_str(up_res.headers(), "content-type");
    let is_html = ct.contains("text/html");
    let mut out_headers = http::HeaderMap::new();
    for (k, v) in up_res.headers().iter() {
        if is_hop_by_hop(k.as_str()) {
            continue;
        }
        out_headers.append(k.clone(), v.clone());
    }
    if is_html {
        let collected = match up_res.into_body().collect().await {
            Ok(c) => c.to_bytes(),
            Err(_) => return bad_gateway(),
        };
        let mut html = String::from_utf8_lossy(&collected).to_string();
        let base_js = serde_json::to_string(&format!("/tool/{}", tool_id)).unwrap_or_else(|_| "\"\"".to_string());
        let inj = format!("<script>window.__BASE__={};</script>", base_js);
        if let Some(pos) = html.find("</head>") {
            html.insert_str(pos, &inj);
        } else {
            html = format!("{}{}", inj, html);
        }
        let bytes = html.into_bytes();
        let mut resp = Response::new(full_body(bytes.clone()));
        *resp.status_mut() = StatusCode::from_u16(status).unwrap();
        let h = resp.headers_mut();
        for (k, v) in out_headers.iter() {
            if k.as_str().eq_ignore_ascii_case("content-length")
                || k.as_str().eq_ignore_ascii_case("content-encoding")
            {
                continue;
            }
            h.append(k.clone(), v.clone());
        }
        h.insert(http::header::CONTENT_LENGTH, HeaderValue::from_str(&bytes.len().to_string()).unwrap());
        return resp;
    }
    let stream_body = up_res.into_body().map_err(io_err);
    let mut resp = Response::new(BoxBody::new(stream_body));
    *resp.status_mut() = StatusCode::from_u16(status).unwrap();
    *resp.headers_mut() = out_headers;
    resp
}

/// 供外部检查字符串(避免未使用导入告警)
pub fn _unused(s: &str) -> String {
    js_string(&serde_json::Value::String(s.to_string()))
}

pub fn _unused_time() -> SystemTime {
    SystemTime::now()
}

pub fn _unused_bytes_response() -> Response<RespBody> {
    bytes_response(200, "text/plain", None, Vec::new())
}
