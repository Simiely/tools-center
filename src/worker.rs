// worker.rs - 独立 headless Chromium worker(Rust 版,替代 browser-worker/*.mjs)
// 边界:只监听容器内部网络;除 /health 外全部要求 BROWSER_WORKER_TOKEN;
// 只暴露受控动作(open/screenshot/title/text/close/interact),不暴露任意 CDP/JS eval 给外部。
// 每个页面独立 browserContext + 临时 profile;公网模式页面经本地受控出站代理(固定校验后的 IP)出站。
use crate::config;
use crate::http_util::{
    bytes_response, decode_seg, empty_response, full_body, header_str, json_response,
    json_response_with_headers, parse_query, read_body, RespBody,
};
use crate::outbound::is_private_ip;
use crate::util::{now_ms, random_hex, truthy};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use http::{HeaderMap, Method, Request, Response};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

#[derive(Clone, Debug)]
struct WErr {
    status: u16,
    code: String,
    message: String,
}

impl WErr {
    fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        WErr {
            status,
            code: code.to_string(),
            message: message.into(),
        }
    }
}

type WResult<T> = Result<T, WErr>;

fn int_env(name: &str, fallback: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|n| *n > 0)
        .map(|n| n as u64)
        .unwrap_or(fallback)
}

fn find_chrome() -> String {
    if let Ok(p) = std::env::var("CHROME_PATH") {
        if !p.trim().is_empty() {
            return p;
        }
    }
    let candidates = [
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/local/bin/chromium",
        "/usr/local/bin/chromium-browser",
        "/usr/bin/google-chrome",
    ];
    for c in candidates {
        if std::path::Path::new(c).exists() {
            return c.to_string();
        }
    }
    candidates[0].to_string()
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ba = a.as_bytes();
    let bb = b.as_bytes();
    if ba.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..ba.len() {
        diff |= ba[i] ^ bb[i];
    }
    diff == 0
}

fn normalize_origins(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in raw {
        if let Ok(u) = url::Url::parse(item.trim()) {
            if u.scheme() == "http" || u.scheme() == "https" {
                let o = u.origin().ascii_serialization();
                if !out.contains(&o) {
                    out.push(o);
                }
            }
        }
    }
    out
}

fn bare_host(u: &url::Url) -> String {
    let h = u.host_str().unwrap_or("").to_lowercase();
    h.trim_start_matches('[').trim_end_matches(']').to_string()
}

fn assert_allowed_url(raw: &str, allow_origins: &[String], allow_public: bool) -> WResult<url::Url> {
    let u = match url::Url::parse(raw.trim()) {
        Ok(u) => u,
        Err(_) => return Err(WErr::new(400, "invalid_url", "URL 无效")),
    };
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(WErr::new(400, "invalid_url", "仅允许 http/https URL"));
    }
    let host = bare_host(&u);
    if allow_public {
        let ip_private = host
            .parse::<std::net::IpAddr>()
            .map(is_private_ip)
            .unwrap_or(false);
        if !u.username().is_empty()
            || u.password().is_some()
            || host == "localhost"
            || host.ends_with(".localhost")
            || ip_private
        {
            return Err(WErr::new(403, "origin_denied", "目标地址不允许（非公网地址）"));
        }
        return Ok(u);
    }
    if host == "169.254.169.254"
        || host == "metadata.google.internal"
        || host.starts_with("169.254.")
        || host.starts_with("fe80:")
    {
        return Err(WErr::new(403, "origin_denied", "目标地址不允许"));
    }
    let origin = u.origin().ascii_serialization();
    if !allow_origins.iter().any(|o| *o == origin) {
        return Err(WErr::new(403, "origin_denied", format!("目标 origin 不在白名单: {}", origin)));
    }
    Ok(u)
}

// ---------------- 本地受控出站代理(仅公网模式页面使用) ----------------
const HOP_BY_HOP: &[&str] = &[
    "connection",
    "proxy-connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

async fn resolve_public(url: &url::Url) -> Result<(std::net::IpAddr, u16, String), ()> {
    if !url.username().is_empty() || url.password().is_some() {
        return Err(());
    }
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(());
    }
    let host = url.host_str().ok_or(())?.to_string();
    let port = url
        .port_or_known_default()
        .ok_or(())?;
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if is_private_ip(ip) {
            return Err(());
        }
        return Ok((ip, port, host));
    }
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
        .await
        .map_err(|_| ())?
        .collect();
    if addrs.is_empty() {
        return Err(());
    }
    for a in &addrs {
        if is_private_ip(a.ip()) {
            return Err(());
        }
    }
    Ok((addrs[0].ip(), port, host))
}

async fn read_http_head(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 4096];
    loop {
        if let Some(pos) = find_sub(&buf, b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..pos]).to_string();
            let rest = buf[pos + 4..].to_vec();
            return Some((head, rest));
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
}

fn find_sub(buf: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || buf.len() < needle.len() {
        return None;
    }
    (0..=buf.len() - needle.len()).find(|&i| &buf[i..i + needle.len()] == needle)
}

async fn deny_proxy(mut stream: TcpStream, code: u16, text: &str) {
    let body = format!("{}\n", text);
    let resp = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        code,
        if code == 403 { "Forbidden" } else { "Bad Gateway" },
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn start_egress_proxy() -> Result<String, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| e.to_string())?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { continue };
            tokio::spawn(async move {
                let _ = handle_egress_conn(stream).await;
            });
        }
    });
    Ok(format!("http://127.0.0.1:{}", addr.port()))
}

async fn handle_egress_conn(mut client: TcpStream) -> Result<(), ()> {
    let Some((head, head_rest)) = read_http_head(&mut client).await else {
        return Ok(());
    };
    let mut lines = head.split("\r\n");
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    if method.is_empty() || target.is_empty() {
        return Ok(());
    }
    if method.eq_ignore_ascii_case("CONNECT") {
        let u = match url::Url::parse(&format!("http://{}", target)) {
            Ok(u) => u,
            Err(_) => {
                deny_proxy(client, 403, "目标地址属于内网/保留地址，已拒绝").await;
                return Ok(());
            }
        };
        let port = u.port().unwrap_or(443);
        let host = u.host_str().unwrap_or("").to_string();
        if !u.username().is_empty() || u.password().is_some() || host.is_empty() || port < 1 {
            deny_proxy(client, 403, "目标地址属于内网/保留地址，已拒绝").await;
            return Ok(());
        }
        let resolved = match resolve_public(&u).await {
            Ok(v) => v,
            Err(_) => {
                deny_proxy(client, 403, "目标地址属于内网/保留地址，已拒绝").await;
                return Ok(());
            }
        };
        let Ok(mut up) = TcpStream::connect(std::net::SocketAddr::new(resolved.0, port)).await else {
            deny_proxy(client, 502, "上游连接失败").await;
            return Ok(());
        };
        let _ = client
            .write_all(b"HTTP/1.1 200 Connection Established\r\nProxy-Agent: tools-center-egress\r\n\r\n")
            .await;
        if !head_rest.is_empty() {
            let _ = up.write_all(&head_rest).await;
        }
        let _ = tokio::io::copy_bidirectional(&mut client, &mut up).await;
        return Ok(());
    }
    // 普通 HTTP 代理请求 / Upgrade
    if !(target.starts_with("http://") || target.starts_with("https://")) {
        deny_proxy(client, 403, "目标地址属于内网/保留地址或不受支持，已拒绝").await;
        return Ok(());
    }
    let u = match url::Url::parse(&target) {
        Ok(u) => u,
        Err(_) => {
            deny_proxy(client, 403, "目标地址属于内网/保留地址或不受支持，已拒绝").await;
            return Ok(());
        }
    };
    if !u.username().is_empty() || u.password().is_some() {
        deny_proxy(client, 403, "目标地址属于内网/保留地址或不受支持，已拒绝").await;
        return Ok(());
    }
    let resolved = match resolve_public(&u).await {
        Ok(v) => v,
        Err(_) => {
            deny_proxy(client, 403, "目标地址属于内网/保留地址或不受支持，已拒绝").await;
            return Ok(());
        }
    };
    let is_upgrade = lines.any(|l| l.to_ascii_lowercase().starts_with("upgrade:"));
    let Ok(mut up) = TcpStream::connect(std::net::SocketAddr::new(resolved.0, resolved.1)).await else {
        deny_proxy(client, 502, "上游请求失败").await;
        return Ok(());
    };
    let mut path = u.path().to_string();
    if path.is_empty() {
        path = "/".to_string();
    }
    if let Some(q) = u.query() {
        path.push('?');
        path.push_str(q);
    }
    let mut out = format!("{} {} HTTP/1.1\r\n", method, path);
    let host_hdr = u.host_str().map(|h| {
        if let Some(p) = u.port() {
            format!("{}:{}", h, p)
        } else {
            h.to_string()
        }
    }).unwrap_or_default();
    let mut saw_host = false;
    for l in lines {
        let lower = l.to_ascii_lowercase();
        let name = lower.split(':').next().unwrap_or("");
        if name == "proxy-authorization" || name == "proxy-connection" {
            continue;
        }
        if !is_upgrade && (HOP_BY_HOP.contains(&name) || name.is_empty()) {
            continue;
        }
        if name == "host" {
            saw_host = true;
            out.push_str(&format!("Host: {}\r\n", host_hdr));
            continue;
        }
        out.push_str(l);
        out.push_str("\r\n");
    }
    if !saw_host {
        out.push_str(&format!("Host: {}\r\n", host_hdr));
    }
    if !is_upgrade {
        out.push_str("Connection: close\r\n");
    }
    out.push_str("\r\n");
    if up.write_all(out.as_bytes()).await.is_err() {
        deny_proxy(client, 502, "上游请求失败").await;
        return Ok(());
    }
    if !head_rest.is_empty() {
        let _ = up.write_all(&head_rest).await;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut up).await;
    Ok(())
}

// ---------------- CDP 客户端 ----------------
struct Cdp {
    tx: mpsc::UnboundedSender<Message>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    connected: AtomicBool,
}

/// CDP 连接构造(读写分离:一个任务写,一个任务读并分发 pending)
fn spawn_cdp(ws: WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>) -> Arc<Cdp> {
    let (mut sink, mut stream) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let cdp = Arc::new(Cdp {
        tx,
        pending: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(0),
        connected: AtomicBool::new(true),
    });
    tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sink.send(msg).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });
    let reader = cdp.clone();
    tokio::spawn(async move {
        while let Some(msg) = stream.next().await {
            let Ok(msg) = msg else { break };
            let text = match msg {
                Message::Text(t) => t.as_str().to_string(),
                Message::Binary(b) => String::from_utf8_lossy(&b).to_string(),
                Message::Close(_) => break,
                _ => continue,
            };
            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
            let Some(id) = v.get("id").and_then(|x| x.as_u64()) else { continue };
            let waiter = reader.pending.lock().unwrap().remove(&id);
            if let Some(tx) = waiter {
                if let Some(err) = v.get("error") {
                    let msg = err.get("message").and_then(|m| m.as_str()).unwrap_or("CDP error").to_string();
                    let _ = tx.send(Err(msg));
                } else {
                    let res = v.get("result").cloned().unwrap_or_else(|| json!({}));
                    let _ = tx.send(Ok(res));
                }
            }
        }
        reader.connected.store(false, Ordering::SeqCst);
        let mut pend = reader.pending.lock().unwrap();
        for (_, tx) in pend.drain() {
            let _ = tx.send(Err("CDP 连接已关闭".to_string()));
        }
    });
    cdp
}

impl Cdp {
    async fn call(&self, method: &str, params: Value, session: Option<&str>, timeout_ms: u64) -> Result<Value, String> {
        if !self.connected.load(Ordering::SeqCst) {
            return Err("CDP 未连接".to_string());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel::<Result<Value, String>>();
        self.pending.lock().unwrap().insert(id, tx);
        let mut msg = Map::new();
        msg.insert("id".into(), json!(id));
        msg.insert("method".into(), Value::String(method.to_string()));
        msg.insert("params".into(), params);
        if let Some(s) = session {
            msg.insert("sessionId".into(), Value::String(s.to_string()));
        }
        let text = serde_json::to_string(&Value::Object(msg)).unwrap_or_default();
        if self.tx.send(Message::Text(text.into())).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err("CDP 未连接".to_string());
        }
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(v)) => v,
            Ok(Err(_)) => Err("CDP 连接已关闭".to_string()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("CDP 超时: {}", method))
            }
        }
    }
}

#[derive(Clone)]
struct Page {
    page_id: String,
    target_id: String,
    browser_context_id: String,
    session_id: String,
    origin: String,
    url: String,
    vw: f64,
    vh: f64,
}

struct Worker {
    token: String,
    chrome_path: String,
    debug_port: u16,
    max_pages: usize,
    max_screenshot_bytes: usize,
    max_text_bytes: usize,
    cdp_timeout_ms: u64,
    cdp: Mutex<Option<Arc<Cdp>>>,
    pages: Mutex<HashMap<String, Page>>,
    page_seq: AtomicU64,
    egress_url: String,
    default_origins: Vec<String>,
}

impl Worker {
    fn cdp(&self) -> WResult<Arc<Cdp>> {
        let g = self.cdp.lock().unwrap();
        match g.as_ref() {
            Some(c) if c.connected.load(Ordering::SeqCst) => Ok(c.clone()),
            _ => Err(WErr::new(500, "browser_error", "CDP 未连接")),
        }
    }
    async fn cdp_call(&self, method: &str, params: Value, session: Option<&str>, timeout_ms: Option<u64>) -> Result<Value, String> {
        let cdp = self.cdp().map_err(|e| e.message)?;
        cdp.call(method, params, session, timeout_ms.unwrap_or(self.cdp_timeout_ms)).await
    }

    async fn eval_in_page(&self, page: &Page, expression: &str) -> WResult<Value> {
        let r = self
            .cdp_call(
                "Runtime.evaluate",
                json!({"expression": expression, "returnByValue": true, "awaitPromise": true}),
                Some(&page.session_id),
                None,
            )
            .await
            .map_err(|e| WErr::new(500, "browser_error", e))?;
        if let Some(ex) = r.get("exceptionDetails") {
            let desc = ex
                .get("exception")
                .and_then(|e| e.get("description"))
                .and_then(|v| v.as_str())
                .or_else(|| ex.get("text").and_then(|v| v.as_str()))
                .unwrap_or("JS 执行失败")
                .to_string();
            return Err(WErr::new(400, "page_eval_failed", desc));
        }
        Ok(r.get("result").and_then(|x| x.get("value")).cloned().unwrap_or(Value::Null))
    }

    async fn wait_ready(&self, page: &Page) -> WResult<()> {
        let end = now_ms() + 12000;
        while now_ms() < end {
            if let Ok(Value::String(s)) = self.eval_in_page(page, "document.readyState").await {
                if s == "interactive" || s == "complete" {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    return Ok(());
                }
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
        Err(WErr::new(504, "page_timeout", "页面加载超时"))
    }

    async fn assert_final_origin(&self, page: &Page, allow_origins: &[String], allow_public: bool) -> WResult<(String, String)> {
        let href = self
            .eval_in_page(page, "location.href")
            .await?
            .as_str()
            .unwrap_or("")
            .to_string();
        let u = assert_allowed_url(&href, allow_origins, allow_public)?;
        let origin = u.origin().ascii_serialization();
        Ok((href, origin))
    }

    fn update_page(&self, page: &Page) {
        self.pages.lock().unwrap().insert(page.page_id.clone(), page.clone());
    }

    async fn create_page(&self, url_raw: Option<&Value>, viewport: Option<&Value>, allow_origins: &[String], allow_public: bool) -> WResult<(Page, String)> {
        if self.pages.lock().unwrap().len() >= self.max_pages {
            return Err(WErr::new(429, "too_many_pages", "浏览器页面数已达上限"));
        }
        let url_str = url_raw.map(|v| crate::util::js_string(v)).unwrap_or_default();
        let target_url = assert_allowed_url(&url_str, allow_origins, allow_public)?;
        if allow_public && self.egress_url.is_empty() {
            return Err(WErr::new(503, "browser_unavailable", "公网出站代理未就绪"));
        }
        let mut browser_context_id = String::new();
        let mut target_id = String::new();
        let page_id = format!("p{}", self.page_seq.fetch_add(1, Ordering::SeqCst) + 1);
        let result: WResult<(Page, String)> = async {
            let mut ctx_params = Map::new();
            ctx_params.insert("disposeOnDetach".into(), Value::Bool(true));
            if allow_public {
                ctx_params.insert("proxyServer".into(), Value::String(self.egress_url.clone()));
                ctx_params.insert("proxyBypassList".into(), Value::String("<-loopback>".into()));
            }
            let ctx = self
                .cdp_call("Target.createBrowserContext", Value::Object(ctx_params), None, None)
                .await
                .map_err(|e| WErr::new(500, "browser_error", e))?;
            browser_context_id = ctx.get("browserContextId").map(crate::util::js_string).unwrap_or_default();
            let target = self
                .cdp_call(
                    "Target.createTarget",
                    json!({"url": "about:blank", "browserContextId": browser_context_id}),
                    None,
                    None,
                )
                .await
                .map_err(|e| WErr::new(500, "browser_error", e))?;
            target_id = target.get("targetId").map(crate::util::js_string).unwrap_or_default();
            let att = self
                .cdp_call("Target.attachToTarget", json!({"targetId": target_id, "flatten": true}), None, None)
                .await
                .map_err(|e| WErr::new(500, "browser_error", e))?;
            let session_id = att.get("sessionId").map(crate::util::js_string).unwrap_or_default();
            let mut page = Page {
                page_id: page_id.clone(),
                target_id: target_id.clone(),
                browser_context_id: browser_context_id.clone(),
                session_id: session_id.clone(),
                origin: target_url.origin().ascii_serialization(),
                url: target_url.to_string(),
                vw: 1440.0,
                vh: 900.0,
            };
            self.pages.lock().unwrap().insert(page_id.clone(), page.clone());
            self.cdp_call("Page.enable", json!({}), Some(&session_id), None)
                .await
                .map_err(|e| WErr::new(500, "browser_error", e))?;
            self.cdp_call("Runtime.enable", json!({}), Some(&session_id), None)
                .await
                .map_err(|e| WErr::new(500, "browser_error", e))?;
            let parse_dim = |key: &str, def: i64| -> f64 {
                let n = viewport
                    .and_then(|v| v.get(key))
                    .map(|v| {
                        if let Some(i) = v.as_i64() { i } else if let Some(f) = v.as_f64() { f as i64 } else { crate::util::js_string(v).trim().parse::<i64>().unwrap_or(0) }
                    })
                    .unwrap_or(0);
                let n = if n == 0 { def } else { n };
                n.clamp(200, 4096) as f64
            };
            let w = parse_dim("width", 1440);
            let h = parse_dim("height", 900);
            self.cdp_call(
                "Emulation.setDeviceMetricsOverride",
                json!({"width": w as i64, "height": h as i64, "deviceScaleFactor": 1, "mobile": false}),
                Some(&session_id),
                None,
            )
            .await
            .map_err(|e| WErr::new(500, "browser_error", e))?;
            page.vw = w;
            page.vh = h;
            self.update_page(&page);
            self.cdp_call(
                "Page.navigate",
                json!({"url": target_url.to_string()}),
                Some(&session_id),
                None,
            )
            .await
            .map_err(|e| WErr::new(500, "browser_error", e))?;
            self.wait_ready(&page).await?;
            let (href, origin) = self.assert_final_origin(&page, allow_origins, allow_public).await?;
            page.url = href.clone();
            page.origin = origin.clone();
            self.update_page(&page);
            let title = self
                .eval_in_page(&page, "document.title || ''")
                .await?
                .as_str()
                .unwrap_or("")
                .to_string();
            Ok((page, title))
        }
        .await;
        if result.is_err() {
            if !target_id.is_empty() {
                let _ = self.cdp_call("Target.closeTarget", json!({"targetId": target_id}), None, None).await;
            }
            if !browser_context_id.is_empty() {
                let _ = self.cdp_call("Target.disposeBrowserContext", json!({"browserContextId": browser_context_id}), None, None).await;
            }
            self.pages.lock().unwrap().remove(&page_id);
        }
        result
    }

    async fn close_page(&self, page_id: &str) -> WResult<Value> {
        let page = self.pages.lock().unwrap().remove(page_id);
        let Some(page) = page else {
            return Ok(json!({"closed": false}));
        };
        let r = self
            .cdp_call("Target.disposeBrowserContext", json!({"browserContextId": page.browser_context_id}), None, None)
            .await;
        if r.is_err() {
            let _ = self.cdp_call("Target.closeTarget", json!({"targetId": page.target_id}), None, None).await;
        }
        Ok(json!({"closed": true}))
    }

    fn page_or_throw(&self, page_id: &str) -> WResult<Page> {
        match self.pages.lock().unwrap().get(page_id) {
            Some(p) => Ok(p.clone()),
            None => Err(WErr::new(404, "page_not_found", format!("页面不存在或已关闭: {}", page_id))),
        }
    }

    async fn capture(&self, page: &Page, full_page: bool) -> WResult<Value> {
        let mut params = Map::new();
        params.insert("format".into(), Value::String("png".into()));
        params.insert("fromSurface".into(), Value::Bool(true));
        if full_page {
            let metrics = self
                .cdp_call("Page.getLayoutMetrics", json!({}), Some(&page.session_id), None)
                .await
                .map_err(|e| WErr::new(500, "browser_error", e))?;
            let size = metrics
                .get("cssContentSize")
                .or_else(|| metrics.get("contentSize"))
                .cloned()
                .unwrap_or_else(|| json!({"width": page.vw, "height": page.vh}));
            let num = |key: &str, def: f64| -> f64 {
                let v = size.get(key).and_then(|v| v.as_f64()).unwrap_or(def);
                if v <= 0.0 { def } else { v }
            };
            let width = num("width", page.vw).ceil().clamp(1.0, 10000.0);
            let height = num("height", page.vh).ceil().clamp(1.0, 10000.0);
            params.insert("captureBeyondViewport".into(), Value::Bool(true));
            params.insert("clip".into(), json!({"x": 0, "y": 0, "width": width, "height": height, "scale": 1}));
        }
        let r = self
            .cdp_call("Page.captureScreenshot", Value::Object(params), Some(&page.session_id), Some(30000))
            .await
            .map_err(|e| WErr::new(500, "browser_error", e))?;
        let data = r.get("data").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let buf = base64::engine::general_purpose::STANDARD
            .decode(data.as_bytes())
            .unwrap_or_default();
        if buf.is_empty() {
            return Err(WErr::new(502, "screenshot_failed", "截图结果为空"));
        }
        if buf.len() > self.max_screenshot_bytes {
            return Err(WErr::new(413, "screenshot_too_large", "截图超过大小上限"));
        }
        let title = self
            .eval_in_page(page, "document.title || ''")
            .await
            .ok()
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        Ok(json!({
            "data": data,
            "bytes": buf.len(),
            "title": title,
            "url": page.url,
            "origin": page.origin,
            "width": page.vw as i64,
            "height": page.vh as i64,
        }))
    }

    async fn interact(&self, mut page: Page, body: &Value, allow_origins: &[String], allow_public: bool) -> WResult<Value> {
        let (href, origin) = self.assert_final_origin(&page, allow_origins, allow_public).await?;
        page.url = href.clone();
        page.origin = origin.clone();
        self.update_page(&page);
        let action = body.get("action").map(crate::util::js_string).unwrap_or_default();
        let selector = body.get("selector").map(crate::util::js_string).unwrap_or_default();
        if (action == "click" || action == "fill") && selector.is_empty() {
            return Err(WErr::new(400, "invalid_args", "缺少 selector"));
        }
        if selector.chars().count() > 500 {
            return Err(WErr::new(400, "invalid_args", "selector 过长"));
        }
        let sel = serde_json::to_string(&selector).unwrap_or_else(|_| "\"\"".to_string());
        let expr = match action.as_str() {
            "click" => format!(
                "(() => {{ const el = document.querySelector({}); if (!el) throw new Error(\"元素不存在\"); el.click(); return true; }})()",
                sel
            ),
            "fill" => {
                let text_val = body.get("text").cloned().unwrap_or(Value::Null);
                let text = serde_json::to_string(&crate::util::js_string(&text_val)).unwrap_or_else(|_| "\"\"".to_string());
                format!(
                    "(() => {{ const el = document.querySelector({}); if (!el) throw new Error(\"元素不存在\"); el.focus(); const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, \"value\")?.set; if (setter) setter.call(el, {}); else el.value = {}; el.dispatchEvent(new Event(\"input\", {{bubbles:true}})); el.dispatchEvent(new Event(\"change\", {{bubbles:true}})); return true; }})()",
                    sel, text, text
                )
            }
            "press" => {
                let key_val = body.get("key").cloned().unwrap_or_else(|| json!("Enter"));
                let key = {
                    let ks = if key_val.is_null() { "Enter".to_string() } else { crate::util::js_string(&key_val) };
                    let ks = if ks.is_empty() { "Enter".to_string() } else { ks };
                    serde_json::to_string(&ks).unwrap_or_else(|_| "\"Enter\"".to_string())
                };
                format!(
                    "(() => {{ const el = document.activeElement || document.body; el.dispatchEvent(new KeyboardEvent(\"keydown\", {{key:{}, bubbles:true}})); el.dispatchEvent(new KeyboardEvent(\"keyup\", {{key:{}, bubbles:true}})); return true; }})()",
                    key, key
                )
            }
            "scroll" => {
                let y = body
                    .get("y")
                    .and_then(|v| v.as_f64())
                    .or_else(|| body.get("y").and_then(|v| v.as_str()).and_then(|s| s.trim().parse::<f64>().ok()))
                    .unwrap_or(600.0);
                let y = y.floor().clamp(-100000.0, 100000.0) as i64;
                if !selector.is_empty() {
                    format!(
                        "(() => {{ const el = document.querySelector({}); if (!el) throw new Error(\"元素不存在\"); el.scrollIntoView({{block:\"center\"}}); return true; }})()",
                        sel
                    )
                } else {
                    format!("(() => {{ window.scrollBy(0, {}); return true; }})()", y)
                }
            }
            other => return Err(WErr::new(400, "invalid_action", format!("不支持的交互动作: {}", other))),
        };
        let ok = self.eval_in_page(&page, &expr).await?;
        tokio::time::sleep(Duration::from_millis(120)).await;
        let (href2, origin2) = self.assert_final_origin(&page, allow_origins, allow_public).await?;
        page.url = href2.clone();
        page.origin = origin2.clone();
        self.update_page(&page);
        Ok(json!({
            "ok": truthy(&ok),
            "action": action,
            "url": href2,
            "origin": origin2,
        }))
    }
}

fn w_err_resp(e: &WErr) -> Response<RespBody> {
    json_response(
        e.status,
        &json!({"ok": false, "code": e.code, "error": e.message}),
    )
}

async fn worker_route(worker: Arc<Worker>, req: Request<Incoming>) -> Response<RespBody> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let headers = req.headers().clone();
    if path == "/health" {
        let connected = worker
            .cdp
            .lock()
            .unwrap()
            .as_ref()
            .map(|c| c.connected.load(Ordering::SeqCst))
            .unwrap_or(false);
        let pages = worker.pages.lock().unwrap().len();
        return json_response(200, &json!({"ok": true, "connected": connected, "pages": pages}));
    }
    if method != Method::POST {
        return json_response(405, &json!({"ok": false, "code": "method_not_allowed", "error": "仅支持 POST"}));
    }
    let auth = header_str(&headers, "authorization");
    let ok_auth = auth.starts_with("Bearer ") && constant_time_eq(&auth[7..], &worker.token);
    if worker.token.is_empty() || !ok_auth {
        return json_response(401, &json!({"ok": false, "code": "unauthorized", "error": "unauthorized"}));
    }
    let bytes = match read_body(req).await {
        Ok(b) => b,
        Err(e) => {
            let status = if e.message.contains("过大") { 413 } else { 400 };
            return json_response(status, &json!({"ok": false, "code": "invalid_json", "error": e.message}));
        }
    };
    let body: Value = if bytes.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(v) => v,
            Err(_) => {
                return json_response(400, &json!({"ok": false, "code": "invalid_json", "error": "JSON 解析失败"}))
            }
        }
    };
    let allow_origins: Vec<String> = match body.get("allowOrigins").and_then(|v| v.as_array()) {
        Some(arr) => normalize_origins(&arr.iter().map(|v| crate::util::js_string(v)).collect::<Vec<_>>()),
        None => worker.default_origins.clone(),
    };
    let allow_public = body.get("allowPublicInternet") == Some(&Value::Bool(true));
    let action = path.trim_start_matches('/').to_string();
    let res: WResult<Value> = match action.as_str() {
        "open" => async {
            let (page, title) = worker
                .create_page(body.get("url"), body.get("viewport"), &allow_origins, allow_public)
                .await?;
            Ok(json!({
                "ok": true,
                "pageId": page.page_id,
                "title": title,
                "url": page.url,
                "origin": page.origin,
            }))
        }
        .await,
        "screenshot" => async {
            let url_opt = body.get("url").filter(|v| truthy(v));
            if let Some(u) = url_opt {
                let (page, _) = worker
                    .create_page(Some(u), body.get("viewport"), &allow_origins, allow_public)
                    .await?;
                let shot = worker.capture(&page, body.get("fullPage").map(truthy).unwrap_or(false)).await;
                let _ = worker.close_page(&page.page_id).await;
                let shot = shot?;
                let mut m = shot.as_object().cloned().unwrap_or_default();
                m.insert("ok".into(), Value::Bool(true));
                return Ok(Value::Object(m));
            }
            let page_id = body.get("pageId").map(crate::util::js_string).unwrap_or_default();
            let mut page = worker.page_or_throw(&page_id)?;
            let (href, origin) = worker.assert_final_origin(&page, &allow_origins, allow_public).await?;
            page.url = href;
            page.origin = origin;
            worker.update_page(&page);
            let shot = worker.capture(&page, body.get("fullPage").map(truthy).unwrap_or(false)).await?;
            let mut m = shot.as_object().cloned().unwrap_or_default();
            m.insert("ok".into(), Value::Bool(true));
            Ok(Value::Object(m))
        }
        .await,
        "title" => async {
            let page_id = body.get("pageId").map(crate::util::js_string).unwrap_or_default();
            let mut page = worker.page_or_throw(&page_id)?;
            let (href, origin) = worker.assert_final_origin(&page, &allow_origins, allow_public).await?;
            page.url = href.clone();
            page.origin = origin.clone();
            worker.update_page(&page);
            let title = worker
                .eval_in_page(&page, "document.title || ''")
                .await?
                .as_str()
                .unwrap_or("")
                .to_string();
            Ok(json!({"ok": true, "title": title, "url": href, "origin": origin}))
        }
        .await,
        "text" => async {
            let page_id = body.get("pageId").map(crate::util::js_string).unwrap_or_default();
            let mut page = worker.page_or_throw(&page_id)?;
            let (href, origin) = worker.assert_final_origin(&page, &allow_origins, allow_public).await?;
            page.url = href.clone();
            page.origin = origin.clone();
            worker.update_page(&page);
            let raw = worker
                .eval_in_page(&page, "document.body ? document.body.innerText : ''")
                .await?
                .as_str()
                .unwrap_or("")
                .to_string();
            let truncated = raw.as_bytes().len() > worker.max_text_bytes;
            let base = if truncated {
                String::from_utf8_lossy(&raw.as_bytes()[..worker.max_text_bytes]).to_string()
            } else {
                raw
            };
            Ok(json!({
                "ok": true,
                "text": base,
                "truncated": truncated,
                "url": href,
                "origin": origin,
            }))
        }
        .await,
        "close" => {
            let pid = body.get("pageId").map(crate::util::js_string).unwrap_or_default();
            match worker.close_page(&pid).await {
                Ok(v) => {
                    let mut m = v.as_object().cloned().unwrap_or_default();
                    m.insert("ok".into(), Value::Bool(true));
                    Ok(Value::Object(m))
                }
                Err(e) => Err(e),
            }
        }
        "interact" => async {
            let page_id = body.get("pageId").map(crate::util::js_string).unwrap_or_default();
            let page = worker.page_or_throw(&page_id)?;
            let mut r = worker.interact(page, &body, &allow_origins, allow_public).await?;
            if let Some(m) = r.as_object_mut() {
                m.insert("ok".into(), Value::Bool(true));
            }
            Ok(r)
        }
        .await,
        other => Err(WErr::new(404, "unknown_action", format!("未知动作: {}", other))),
    };
    match res {
        Ok(v) => json_response(200, &v),
        Err(e) => w_err_resp(&e),
    }
}

async fn discover_browser_ws(profile_dir: &std::path::Path, debug_port: u16) -> Result<String, String> {
    let port_file = profile_dir.join("DevToolsActivePort");
    let mut port = debug_port;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(1000))
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    for _ in 0..120 {
        if let Ok(text) = std::fs::read_to_string(&port_file) {
            if let Some(first) = text.lines().next() {
                if let Ok(p) = first.trim().parse::<u16>() {
                    if p > 0 {
                        port = p;
                    }
                }
            }
            if port > 0 {
                if let Ok(r) = client.get(format!("http://127.0.0.1:{}/json/version", port)).send().await {
                    if r.status().is_success() {
                        if let Ok(j) = r.json::<Value>().await {
                            if let Some(ws) = j.get("webSocketDebuggerUrl").and_then(|v| v.as_str()) {
                                if !ws.is_empty() {
                                    return Ok(ws.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("Chromium 调试端口未就绪".to_string())
}

/// 启动 worker 主流程
pub async fn run() -> Result<(), String> {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n > 0 && *n <= 65535)
        .map(|n| n as u16)
        .unwrap_or(8201);
    let token = std::env::var("BROWSER_WORKER_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err("BROWSER_WORKER_TOKEN 不能为空".to_string());
    }
    let chrome_path = find_chrome();
    if !std::path::Path::new(&chrome_path).exists() {
        return Err(format!("找不到 Chromium（CHROME_PATH={}）", chrome_path));
    }
    let debug_port: u16 = std::env::var("BROWSER_DEBUG_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let max_pages = int_env("BROWSER_WORKER_MAX_PAGES", 32) as usize;
    let max_screenshot_bytes = int_env("BROWSER_MAX_SCREENSHOT_BYTES", 5 * 1024 * 1024) as usize;
    let max_text_bytes = int_env("BROWSER_MAX_PAGE_TEXT_BYTES", 256 * 1024) as usize;
    let cdp_timeout_ms = int_env("BROWSER_CDP_TIMEOUT_MS", 20000);
    let default_origins = normalize_origins(
        &std::env::var("BROWSER_ALLOWED_ORIGINS")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>(),
    );
    let profile_dir = std::env::temp_dir().join(format!("tc-browser-worker-{}", random_hex(8)));
    std::fs::create_dir_all(&profile_dir).map_err(|e| e.to_string())?;
    // 先起本地受控出站代理再启动 Chromium
    let egress_url = start_egress_proxy().await?;
    println!("[browser-worker] egress proxy listening on {}", egress_url);

    let mut cmd = tokio::process::Command::new(&chrome_path);
    cmd.args([
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--hide-scrollbars",
        "--mute-audio",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--remote-debugging-address=127.0.0.1",
        &format!("--remote-debugging-port={}", debug_port),
        &format!("--user-data-dir={}", profile_dir.display()),
        "about:blank",
    ]);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut chrome = cmd.spawn().map_err(|e| format!("启动 Chromium 失败: {}", e))?;
    if let Some(mut stderr) = chrome.stderr.take() {
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            loop {
                match stderr.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let s = String::from_utf8_lossy(&buf[..n]).trim().to_string();
                        if !s.is_empty() {
                            eprintln!("[browser-worker:chromium] {}", s.chars().take(500).collect::<String>());
                        }
                    }
                }
            }
        });
    }
    tokio::spawn(async move {
        match chrome.wait().await {
            Ok(st) => println!("[browser-worker] chromium exited {:?}", st.code()),
            Err(_) => {}
        }
    });

    let ws_url = discover_browser_ws(&profile_dir, debug_port).await?;
    let connect_res = tokio::time::timeout(Duration::from_millis(cdp_timeout_ms), tokio_tungstenite::connect_async(&ws_url)).await;
    let ws = match connect_res {
        Ok(Ok((ws, _))) => ws,
        Ok(Err(e)) => return Err(format!("CDP 连接失败: {}", e)),
        Err(_) => return Err("CDP 连接超时".to_string()),
    };
    let cdp = spawn_cdp(ws);
    println!("[browser-worker] CDP connected");

    let worker = Arc::new(Worker {
        token,
        chrome_path,
        debug_port,
        max_pages,
        max_screenshot_bytes,
        max_text_bytes,
        cdp_timeout_ms,
        cdp: Mutex::new(Some(cdp)),
        pages: Mutex::new(HashMap::new()),
        page_seq: AtomicU64::new(0),
        egress_url,
        default_origins,
    });

    let listener = TcpListener::bind(("0.0.0.0", port)).await.map_err(|e| e.to_string())?;
    println!("[browser-worker] listening on :{}, chrome={}", port, worker.chrome_path);
    loop {
        let (stream, _) = match listener.accept().await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let _ = stream.set_nodelay(true);
        let w = worker.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let service = service_fn(move |req| {
                let w2 = w.clone();
                async move { Ok::<_, std::convert::Infallible>(worker_route(w2, req).await) }
            });
            let _ = http1::Builder::new().serve_connection(io, service).await;
        });
    }
}

pub fn _unused() {
    let _ = (bytes_response(200, "text/plain", None, Vec::new()), empty_response(200), full_body(""), decode_seg(""), parse_query(None), json_response_with_headers(200, &json!({}), &[]), config::APP_VERSION, header_str(&HeaderMap::new(), "x"));
}
