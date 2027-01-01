// templates/link-reader - 链接深读（Rust 原生实现）
// 只通过平台 broker 的受控浏览器读取网页（browser:read），自身不向目标站发起任何请求。
// 出站网络边界由 broker + browser-worker 本地出站代理统一把关：公网直访，内网/本机/保留地址拒绝。
// 仅依赖 serde_json + url（纯 Rust，可静态交叉编译为 musl 二进制）。
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::env;
use std::io::{Read, Write};
use std::net::{Ipv6Addr, TcpListener, TcpStream, ToSocketAddrs};
use std::str::FromStr;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use url::{Host, Url};

const PAGE_HTML: &str = r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>链接深读 link-reader</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;margin:0;padding:24px;background:#111;color:#eee;max-width:860px;margin-inline:auto}
h1{font-size:20px;font-weight:600}p{color:#aaa;font-size:13px;line-height:1.6}
form{display:flex;gap:8px;margin:16px 0}input{flex:1;padding:10px 12px;border-radius:8px;border:1px solid #333;background:#1c1c1e;color:#eee;font-size:14px}
button{padding:10px 16px;border:0;border-radius:8px;background:#0a84ff;color:#fff;font-size:14px;cursor:pointer;min-height:44px}
pre{white-space:pre-wrap;word-break:break-word;background:#1c1c1e;padding:14px;border-radius:10px;font-size:13px;line-height:1.6;color:#ddd;max-height:70vh;overflow:auto}
</style></head><body>
<h1>🔗 链接深读（link-reader）</h1>
<p>通过平台受控浏览器读取公开网页正文；公网直访、内网/本机地址拒绝。接口：<code>GET /tool/link-reader/read?url=...</code>（参数：<code>url</code> 必填，<code>max</code> 最大字符数默认 8000/上限 20000，<code>settle</code> 渲染等待毫秒 0–3000 默认 600）。</p>
<form id="f"><input id="u" type="url" placeholder="https://example.com/article" required><button type="submit">读取</button></form>
<pre id="out">输入公开网页链接后点击读取。</pre>
<script>document.getElementById("f").onsubmit=async(e)=>{e.preventDefault();const out=document.getElementById("out");out.textContent="读取中…";try{const r=await fetch("read?url="+encodeURIComponent(document.getElementById("u").value));const j=await r.json();out.textContent=j.ok?(j.title+"\n"+j.url+"\n\n"+j.text+(j.truncated?"\n…（已截断）":"")):JSON.stringify(j,null,2);}catch(err){out.textContent=String(err);}};</script>
</body></html>"#;

// ---------- 私网/保留地址判断（与平台 outbound 策略保持一致） ----------

fn parse_ipv4_strict(s: &str) -> Option<u32> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut out: u32 = 0;
    for p in parts {
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        if p.len() > 1 && p.starts_with('0') {
            return None;
        }
        let n: u32 = p.parse().ok()?;
        if n > 255 {
            return None;
        }
        out = (out << 8) | n;
    }
    Some(out)
}

fn is_private_v4(n: u32) -> bool {
    let a = (n >> 24) & 255;
    let b = (n >> 16) & 255;
    let c = (n >> 8) & 255;
    if a == 0 {
        return true;
    } // 0.0.0.0/8
    if a == 10 {
        return true;
    } // 10.0.0.0/8
    if a == 100 && (64..=127).contains(&b) {
        return true;
    } // 100.64.0.0/10 CGNAT
    if a == 127 {
        return true;
    } // 127.0.0.0/8
    if a == 169 && b == 254 {
        return true;
    } // 169.254.0.0/16 链路本地/云 metadata
    if a == 172 && (16..=31).contains(&b) {
        return true;
    } // 172.16.0.0/12
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        return true;
    } // 192.0.0.0/24 / 192.0.2.0/24
    if a == 192 && b == 88 && c == 99 {
        return true;
    } // 192.88.99.0/24 6to4 relay
    if a == 192 && b == 168 {
        return true;
    } // 192.168.0.0/16
    if a == 198 && (b == 18 || b == 19) {
        return true;
    } // 198.18.0.0/15 基准测试
    if a == 198 && b == 51 && c == 100 {
        return true;
    } // 198.51.100.0/24 文档
    if a == 203 && b == 0 && c == 113 {
        return true;
    } // 203.0.113.0/24 文档
    if a >= 224 {
        return true;
    } // 224/4 组播 + 240/4 保留 + 广播
    false
}

fn is_private_v6_segments(h: [u16; 8]) -> bool {
    let [h0, h1, h2, h3, h4, h5, h6, h7] = h;
    if h.iter().all(|x| *x == 0) {
        return true;
    } // ::
    if h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0 && h6 == 0 && h7 == 1 {
        return true;
    } // ::1
    // IPv4 映射 ::ffff:0:0/96
    if h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0xffff {
        return is_private_v4(((h6 as u32) << 16) | h7 as u32);
    }
    // IPv4 兼容 ::/96（已废弃但可能被滥用）
    if h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0 {
        return is_private_v4(((h6 as u32) << 16) | h7 as u32);
    }
    // NAT64 64:ff9b::/96（内嵌 IPv4）；本地 NAT64 64:ff9b:1::/48 直接拦截
    if h0 == 0x64 && h1 == 0xff9b && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0 {
        return is_private_v4(((h6 as u32) << 16) | h7 as u32);
    }
    if h0 == 0x64 && h1 == 0xff9b && h2 == 1 {
        return true;
    }
    if h0 == 0x100 && h1 == 0 && h2 == 0 && h3 == 0 {
        return true;
    } // 100::/64 discard
    if h0 == 0x2001 && h1 == 0x0db8 {
        return true;
    } // 文档 2001:db8::/32
    if h0 == 0x2001 && h1 == 0x0002 && h2 == 0 {
        return true;
    } // 基准测试 2001:2::/48
    if h0 == 0x2001 && h1 == 0x0000 {
        return true;
    } // Teredo 2001::/32
    if h0 == 0x2002 {
        return is_private_v4(((h1 as u32) << 16) | h2 as u32);
    } // 6to4 内嵌 IPv4
    if (h0 & 0xffc0) == 0xfe80 {
        return true;
    } // 链路本地 fe80::/10
    if (h0 & 0xffc0) == 0xfec0 {
        return true;
    } // 站点本地 fec0::/10（已废弃）
    if (h0 & 0xfe00) == 0xfc00 {
        return true;
    } // ULA fc00::/7
    if (h0 & 0xff00) == 0xff00 {
        return true;
    } // 组播 ff00::/8
    false
}

/// 判断 IP 字符串是否为私网/环回/链路本地/保留地址；非法输入保守拦截
pub fn is_private_ip(raw: &str) -> bool {
    let s = raw.trim().trim_start_matches('[').trim_end_matches(']');
    if s.is_empty() {
        return true;
    }
    if !s.contains(':') {
        return match parse_ipv4_strict(s) {
            Some(v) => is_private_v4(v),
            None => true,
        };
    }
    let no_zone = s.split('%').next().unwrap_or("").to_ascii_lowercase();
    match Ipv6Addr::from_str(&no_zone) {
        Ok(ip) => is_private_v6_segments(ip.segments()),
        Err(_) => true,
    }
}

// ---------- 目标 URL 校验 ----------

#[derive(Debug, Clone)]
pub struct TargetErr {
    pub status: u16,
    pub code: String,
    pub error: String,
}

fn invalid_target(status: u16, code: &str, error: &str) -> TargetErr {
    TargetErr {
        status,
        code: code.to_string(),
        error: error.to_string(),
    }
}

/// 校验目标 URL 并返回规范化后的 href（与 Node new URL(s).href 语义一致）
pub fn validate_target(raw: Option<&str>) -> Result<String, TargetErr> {
    let s = raw.unwrap_or("").trim();
    if s.is_empty() || s.encode_utf16().count() > 2048 {
        return Err(invalid_target(
            400,
            "invalid_url",
            "请提供有效的 url 参数（不超过 2048 字符）",
        ));
    }
    let u = match Url::parse(s) {
        Ok(u) => u,
        Err(_) => return Err(invalid_target(400, "invalid_url", "url 不是合法 URL")),
    };
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(invalid_target(400, "invalid_scheme", "仅支持 http/https 链接"));
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err(invalid_target(400, "invalid_url", "不支持带账号密码的 URL"));
    }
    let bad_origin = || invalid_target(400, "origin_denied", "禁止直接访问内网/保留 IP 字面地址");
    match u.host() {
        Some(Host::Domain(d)) => {
            let bare = d.to_ascii_lowercase();
            if bare == "localhost" || bare.ends_with(".localhost") {
                return Err(invalid_target(400, "origin_denied", "禁止访问本机地址"));
            }
        }
        Some(Host::Ipv4(ip)) => {
            if is_private_v4(u32::from(ip)) {
                return Err(bad_origin());
            }
        }
        Some(Host::Ipv6(ip)) => {
            if is_private_v6_segments(ip.segments()) {
                return Err(bad_origin());
            }
        }
        None => return Err(invalid_target(400, "invalid_url", "url 不是合法 URL")),
    }
    Ok(u.to_string())
}

// ---------- 查询串与 JS 数值语义 ----------

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_component(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                match (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    (Some(a), Some(b)) => {
                        out.push((a << 4) | b);
                        i += 3;
                    }
                    _ => {
                        out.push(b'%');
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 解析查询串；同名参数取第一个（与 URLSearchParams.get 一致）
pub fn parse_query(raw: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(raw) = raw else { return map };
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        let key = percent_decode_component(k);
        if !map.contains_key(&key) {
            map.insert(key, percent_decode_component(v));
        }
    }
    map
}

/// JS parseInt(s, 10) 的整数解析（无有效数字返回 None）
fn parse_int_js(s: &str) -> Option<i128> {
    let t = s.trim_start();
    let bytes = t.as_bytes();
    let mut i = 0;
    let mut neg = false;
    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
        neg = bytes[i] == b'-';
        i += 1;
    }
    let start = i;
    let mut val: i128 = 0;
    let mut overflow = false;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        let d = (bytes[i] - b'0') as i128;
        if !overflow {
            match val.checked_mul(10).and_then(|v| v.checked_add(d)) {
                Some(v) => val = v,
                None => overflow = true,
            }
        }
        i += 1;
    }
    if i == start {
        return None;
    }
    if overflow {
        return Some(if neg { i128::MIN / 2 } else { i128::MAX / 2 });
    }
    Some(if neg { -val } else { val })
}

pub fn parse_max_param(raw: Option<&str>) -> usize {
    let s = match raw {
        Some(v) if !v.is_empty() => v,
        _ => "8000",
    };
    let mut n = parse_int_js(s).unwrap_or(0);
    if n == 0 {
        n = 8000;
    }
    n.clamp(50, 20000) as usize
}

pub fn parse_settle_param(raw: Option<&str>) -> u64 {
    let s = match raw {
        Some(v) if !v.is_empty() => v,
        _ => "600",
    };
    let n = parse_int_js(s).unwrap_or(0);
    n.clamp(0, 3000) as u64
}

// ---------- JSON / JS 值语义 ----------

fn js_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| match x {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn js_truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

// ---------- 时间戳（UTC ISO8601 毫秒，等价 Date.toISOString） ----------

fn iso_now() -> String {
    let dur = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (h, mi, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // Howard Hinnant civil_from_days
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, h, mi, s, millis
    )
}

// ---------- 并发闸门（1 活跃 + 最多 6 排队） ----------

struct GateState {
    active: usize,
    queued: usize,
}

struct Gate {
    state: Mutex<GateState>,
    cv: Condvar,
}

struct Permit {
    gate: Arc<Gate>,
}

impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut st) = self.gate.state.lock() {
            st.active = st.active.saturating_sub(1);
            self.gate.cv.notify_one();
        }
    }
}

impl Gate {
    fn new() -> Self {
        Self {
            state: Mutex::new(GateState { active: 0, queued: 0 }),
            cv: Condvar::new(),
        }
    }

    fn acquire(self: &Arc<Self>, max_active: usize, max_queued: usize) -> Option<Permit> {
        let mut st = self.state.lock().ok()?;
        if st.active < max_active {
            st.active += 1;
            return Some(Permit { gate: self.clone() });
        }
        if st.queued >= max_queued {
            return None;
        }
        st.queued += 1;
        loop {
            st = self.cv.wait(st).ok()?;
            if st.active < max_active {
                st.queued = st.queued.saturating_sub(1);
                st.active += 1;
                return Some(Permit { gate: self.clone() });
            }
        }
    }
}

// ---------- 错误映射 ----------

#[derive(Debug, Clone)]
pub struct ToolError {
    pub code: String,
    pub message: String,
    pub status: Option<u16>,
}

impl ToolError {
    fn new(code: &str, message: &str, status: Option<u16>) -> Self {
        Self {
            code: code.to_string(),
            message: message.to_string(),
            status,
        }
    }
}

pub struct MappedError {
    pub status: u16,
    pub code: String,
    pub error: String,
}

/// broker 错误 → 对外 HTTP 语义（保持与旧 Node 模板一致）
pub fn map_error(e: &ToolError) -> MappedError {
    let code = e.code.trim().to_string();
    let msg = if e.message.trim().is_empty() {
        "读取失败".to_string()
    } else {
        e.message.clone()
    };
    if code == "invalid_url" {
        return MappedError {
            status: 400,
            code,
            error: msg,
        };
    }
    if code == "scope_denied" {
        return MappedError {
            status: 403,
            code,
            error: "link-reader 未获得 browser:read 授权（需管理员按当前 revision 授权后重启工具）".to_string(),
        };
    }
    // URL 目标策略拒绝用 400（非 403）：调用方 service-hub 会把 401/403 包装成「重发令牌」
    if code == "origin_denied" {
        return MappedError {
            status: 400,
            code,
            error: if e.message.trim().is_empty() {
                "目标地址被浏览器安全策略拒绝".to_string()
            } else {
                msg
            },
        };
    }
    if code == "browser_disabled" || code == "browser_unavailable" || e.status == Some(503) {
        let c = if code.is_empty() {
            "browser_unavailable".to_string()
        } else {
            code
        };
        return MappedError {
            status: 503,
            code: c,
            error: msg,
        };
    }
    if code == "too_many_pages" || e.status == Some(429) {
        return MappedError {
            status: 429,
            code: "too_many_pages".to_string(),
            error: "浏览器页面数已达上限，请稍后再试".to_string(),
        };
    }
    if code == "browser_timeout"
        || code == "timeout"
        || msg.contains("超时")
        || msg.to_ascii_lowercase().contains("timeout")
    {
        return MappedError {
            status: 504,
            code: "timeout".to_string(),
            error: "页面加载或读取超时".to_string(),
        };
    }
    MappedError {
        status: 502,
        code: if code.is_empty() { "read_failed".to_string() } else { code },
        error: msg,
    }
}

// ---------- broker HTTP 客户端（纯 std，仅本机明文 HTTP） ----------

#[derive(Clone)]
struct BrokerClient {
    host: String,
    port: u16,
    host_header: String,
    base_path: String,
    token: String,
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn decode_chunked(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let pos = data.windows(2).position(|w| w == b"\r\n")?;
        let line = String::from_utf8_lossy(&data[..pos]);
        let size_str = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_str, 16).ok()?;
        data = &data[pos + 2..];
        if size == 0 {
            break;
        }
        if data.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
    Some(out)
}

impl BrokerClient {
    fn new(base_raw: &str, token: &str) -> Result<Self, ToolError> {
        let base = base_raw.trim().trim_end_matches('/');
        let u = Url::parse(base).map_err(|_| {
            ToolError::new(
                "browser_unavailable",
                "能力运行时地址无效（CAP_BROKER_URL）",
                Some(503),
            )
        })?;
        if u.scheme() != "http" {
            return Err(ToolError::new(
                "browser_unavailable",
                "能力运行时地址仅支持本机 http",
                Some(503),
            ));
        }
        let host = match u.host() {
            Some(h) => h.to_string(),
            None => {
                return Err(ToolError::new(
                    "browser_unavailable",
                    "能力运行时地址无效（CAP_BROKER_URL）",
                    Some(503),
                ))
            }
        };
        let port = u.port().unwrap_or(80);
        let host_header = if port == 80 {
            host.clone()
        } else {
            format!("{}:{}", host, port)
        };
        let path = u.path().trim_end_matches('/').to_string();
        let base_path = if path.is_empty() { String::new() } else { path };
        Ok(Self {
            host,
            port,
            host_header,
            base_path,
            token: token.to_string(),
        })
    }

    fn call(&self, action: &str, extra: Map<String, Value>) -> Result<Value, ToolError> {
        let mut obj = Map::new();
        obj.insert("action".to_string(), Value::String(action.to_string()));
        for (k, v) in extra {
            obj.insert(k, v);
        }
        let body = Value::Object(obj).to_string();
        let path = format!("{}/browser/action", self.base_path);
        let req = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            path,
            self.host_header,
            self.token,
            body.as_bytes().len(),
            body
        );
        let deadline = Instant::now() + Duration::from_secs(45);
        let addr = (self.host.as_str(), self.port)
            .to_socket_addrs()
            .ok()
            .and_then(|mut it| it.next())
            .ok_or_else(|| ToolError::new("", &format!("能力调用失败（无法解析 {}）", self.host), None))?;
        let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(10))
            .map_err(|e| ToolError::new("", &format!("能力调用失败（{}）", e), None))?;
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return Err(ToolError::new("browser_timeout", "能力调用超时", None));
        }
        let _ = stream.set_write_timeout(Some(rem));
        let _ = stream.set_read_timeout(Some(rem));
        if let Err(e) = stream.write_all(req.as_bytes()).and_then(|_| stream.flush()) {
            if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock {
                return Err(ToolError::new("browser_timeout", "能力调用超时", None));
            }
            return Err(ToolError::new("", &format!("能力调用失败（{}）", e), None));
        }
        let mut buf: Vec<u8> = Vec::new();
        let mut tmp = [0u8; 8192];
        let mut header_end: Option<usize> = None;
        let mut content_length: Option<usize> = None;
        let mut chunked = false;
        loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err(ToolError::new("browser_timeout", "能力调用超时", None));
            }
            let _ = stream.set_read_timeout(Some(rem));
            match stream.read(&mut tmp) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(he) = find_header_end(&buf) {
                            header_end = Some(he);
                            let head = String::from_utf8_lossy(&buf[..he]).to_string();
                            for line in head.split("\r\n").skip(1) {
                                if let Some((k, v)) = line.split_once(':') {
                                    let kl = k.trim().to_ascii_lowercase();
                                    let vl = v.trim();
                                    if kl == "content-length" {
                                        content_length = vl.parse::<usize>().ok();
                                    } else if kl == "transfer-encoding" && vl.to_ascii_lowercase().contains("chunked") {
                                        chunked = true;
                                    }
                                }
                            }
                        }
                    }
                    if let Some(he) = header_end {
                        let blen = buf.len() - (he + 4);
                        if let Some(cl) = content_length {
                            if blen >= cl {
                                break;
                            }
                        } else if chunked {
                            let body_part = &buf[he + 4..];
                            if body_part.windows(5).any(|w| w == b"0\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                Err(e) => {
                    if e.kind() == std::io::ErrorKind::TimedOut || e.kind() == std::io::ErrorKind::WouldBlock {
                        return Err(ToolError::new("browser_timeout", "能力调用超时", None));
                    }
                    if e.kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(ToolError::new("", &format!("能力调用失败（{}）", e), None));
                }
            }
        }
        let Some(he) = header_end else {
            return Err(ToolError::new("", "能力调用失败（响应格式无效）", None));
        };
        let head = String::from_utf8_lossy(&buf[..he]).to_string();
        let status_line = head.lines().next().unwrap_or("");
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let raw_body = &buf[he + 4..];
        let body_bytes: Vec<u8> = if chunked {
            decode_chunked(raw_body).unwrap_or_else(|| raw_body.to_vec())
        } else if let Some(cl) = content_length {
            raw_body[..raw_body.len().min(cl)].to_vec()
        } else {
            raw_body.to_vec()
        };
        let j: Option<Value> = serde_json::from_slice(&body_bytes).ok();
        let ok_status = (200..300).contains(&status);
        let ok_body = j.as_ref().map(|v| js_truthy(v.get("ok"))).unwrap_or(false);
        if !ok_status || j.is_none() || !ok_body {
            let jr = j.as_ref();
            let err_msg = jr
                .and_then(|v| {
                    let e = v.get("error").filter(|x| js_truthy(Some(x)));
                    let m = v.get("message").filter(|x| js_truthy(Some(x)));
                    match (e, m) {
                        (Some(a), _) => Some(js_string(Some(a))),
                        (None, Some(b)) => Some(js_string(Some(b))),
                        _ => None,
                    }
                })
                .unwrap_or_else(|| format!("能力调用失败（HTTP {}）", status));
            let code = jr
                .and_then(|v| v.get("code"))
                .filter(|x| js_truthy(Some(x)))
                .map(|x| js_string(Some(x)))
                .unwrap_or_else(|| "broker_error".to_string());
            return Err(ToolError::new(&code, &err_msg, Some(status)));
        }
        Ok(j.unwrap().get("result").cloned().unwrap_or(Value::Null))
    }
}

struct Browser {
    client: BrokerClient,
}

impl Browser {
    fn from_config(cfg: &Config) -> Result<Self, ToolError> {
        let base = cfg.broker_url.trim();
        let token = cfg.token.trim();
        if base.is_empty() || token.is_empty() {
            return Err(ToolError::new(
                "browser_unavailable",
                "能力运行时未注入（缺少 CAP_BROKER_URL / CAP_TOKEN）",
                Some(503),
            ));
        }
        Ok(Self {
            client: BrokerClient::new(base, token)?,
        })
    }

    fn open(&self, url: &str) -> Result<Value, ToolError> {
        let mut m = Map::new();
        m.insert("url".to_string(), Value::String(url.to_string()));
        self.client.call("open", m)
    }

    fn text(&self, page_id: &str) -> Result<Value, ToolError> {
        let mut m = Map::new();
        m.insert("pageId".to_string(), Value::String(page_id.to_string()));
        self.client.call("text", m)
    }

    fn close(&self, page_id: &str) -> Result<Value, ToolError> {
        let mut m = Map::new();
        m.insert("pageId".to_string(), Value::String(page_id.to_string()));
        self.client.call("close", m)
    }
}

struct Config {
    max_active: usize,
    max_queued: usize,
    broker_url: String,
    token: String,
}

impl Config {
    fn from_env() -> Self {
        Self {
            max_active: 1,
            max_queued: 6,
            broker_url: env::var("CAP_BROKER_URL").unwrap_or_default(),
            token: env::var("CAP_TOKEN").unwrap_or_default(),
        }
    }
}

// ---------- HTTP 服务 ----------

struct Request {
    method: String,
    path: String,
    query: Option<String>,
}

fn status_text(code: u16) -> &'static str {
    match code {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "OK",
    }
}

fn send_raw(stream: &mut TcpStream, status: u16, content_type: &str, extra: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        status_text(status),
        content_type,
        extra,
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn send_json(stream: &mut TcpStream, status: u16, body: &Value) {
    let s = body.to_string();
    send_raw(
        stream,
        status,
        "application/json; charset=utf-8",
        "Cache-Control: no-store\r\n",
        s.as_bytes(),
    );
}

fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        if let Some(he) = find_header_end(&buf) {
            break he;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
        match stream.read(&mut tmp) {
            Ok(0) => return None,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => return None,
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    // 丢弃请求体（若有），避免关闭连接时触发 RST
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let already = buf.len() - (header_end + 4);
    let mut to_read = content_length.min(1024 * 1024).saturating_sub(already);
    while to_read > 0 {
        let want = to_read.min(tmp.len());
        match stream.read(&mut tmp[..want]) {
            Ok(0) => break,
            Ok(n) => to_read -= n,
            Err(_) => break,
        }
    }
    // 解析请求目标为 path + query（兼容 absolute-form）
    let raw_path = if target.starts_with("http://") || target.starts_with("https://") {
        match Url::parse(&target) {
            Ok(u) => {
                let mut p = u.path().to_string();
                if let Some(q) = u.query() {
                    p.push('?');
                    p.push_str(q);
                }
                p
            }
            Err(_) => target.clone(),
        }
    } else {
        target.clone()
    };
    let (path, query) = match raw_path.split_once('?') {
        Some((p, q)) => (p.to_string(), Some(q.to_string())),
        None => (raw_path, None),
    };
    Some(Request { method, path, query })
}

fn handle_read(cfg: &Arc<Config>, gate: &Arc<Gate>, params: &HashMap<String, String>) -> (u16, Value) {
    let raw_url = params.get("url").map(|s| s.as_str());
    let target = match validate_target(raw_url) {
        Ok(u) => u,
        Err(e) => {
            return (
                e.status,
                json!({"ok": false, "code": e.code, "error": e.error}),
            )
        }
    };
    let max_chars = parse_max_param(params.get("max").map(|s| s.as_str()));
    let settle_ms = parse_settle_param(params.get("settle").map(|s| s.as_str()));
    let Some(_permit) = gate.acquire(cfg.max_active, cfg.max_queued) else {
        return (
            429,
            json!({"ok": false, "code": "busy", "error": "当前深读请求排队已满，请稍后重试"}),
        );
    };
    let browser = match Browser::from_config(cfg) {
        Ok(b) => b,
        Err(e) => {
            let m = map_error(&e);
            return (
                m.status,
                json!({"ok": false, "code": m.code, "error": m.error, "requestedUrl": target}),
            );
        }
    };
    let mut page_id = String::new();
    let result = (|| -> Result<Value, ToolError> {
        let page = browser.open(&target)?;
        page_id = js_string(page.get("pageId"));
        if page_id.is_empty() {
            return Err(ToolError::new("", "浏览器未返回 pageId", None));
        }
        if settle_ms > 0 {
            thread::sleep(Duration::from_millis(settle_ms));
        }
        let t = browser.text(&page_id)?;
        let raw = js_string(t.get("text"));
        let raw_len = raw.chars().count();
        let truncated_by_len = raw_len > max_chars;
        let text: String = if truncated_by_len {
            raw.chars().take(max_chars).collect()
        } else {
            raw
        };
        let chars = text.chars().count();
        let page_url_val = page.get("url");
        let t_url_val = t.get("url");
        let final_url = if js_truthy(t_url_val) {
            js_string(t_url_val)
        } else if js_truthy(page_url_val) {
            js_string(page_url_val)
        } else {
            target.clone()
        };
        let title = if js_truthy(page.get("title")) {
            js_string(page.get("title"))
        } else {
            String::new()
        };
        let origin = if js_truthy(page.get("origin")) {
            js_string(page.get("origin"))
        } else {
            String::new()
        };
        let truncated = js_truthy(t.get("truncated")) || truncated_by_len;
        Ok(json!({
            "ok": true,
            "title": title,
            "url": final_url,
            "requestedUrl": target,
            "origin": origin,
            "text": text,
            "chars": chars,
            "truncated": truncated,
            "fetchedAt": iso_now(),
        }))
    })();
    // 无论成功或失败，只要拿到 pageId 就必须关闭页面
    if !page_id.is_empty() {
        let _ = browser.close(&page_id);
    }
    match result {
        Ok(v) => (200, v),
        Err(e) => {
            let m = map_error(&e);
            (
                m.status,
                json!({"ok": false, "code": m.code, "error": m.error, "requestedUrl": target}),
            )
        }
    }
}

fn handle_connection(mut stream: TcpStream, cfg: Arc<Config>, gate: Arc<Gate>) {
    let Some(req) = read_request(&mut stream) else {
        return;
    };
    if req.path == "/health" {
        send_json(&mut stream, 200, &json!({"ok": true, "tool": "link-reader"}));
        return;
    }
    if req.path == "/" {
        send_raw(
            &mut stream,
            200,
            "text/html; charset=utf-8",
            "",
            PAGE_HTML.as_bytes(),
        );
        return;
    }
    if req.path != "/read" {
        send_json(
            &mut stream,
            404,
            &json!({"ok": false, "code": "not_found", "error": "接口不存在"}),
        );
        return;
    }
    if req.method != "GET" && req.method != "POST" {
        send_json(
            &mut stream,
            405,
            &json!({"ok": false, "code": "method_not_allowed", "error": "仅支持 GET"}),
        );
        return;
    }
    let params = parse_query(req.query.as_deref());
    let (status, body) = handle_read(&cfg, &gate, &params);
    send_json(&mut stream, status, &body);
}

/// 启动服务（测试可注入配置并传入已绑定的 listener）
fn serve(listener: TcpListener, cfg: Arc<Config>) {
    let gate = Arc::new(Gate::new());
    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let cfg = cfg.clone();
                let gate = gate.clone();
                thread::spawn(move || handle_connection(stream, cfg, gate));
            }
            Err(_) => continue,
        }
    }
}

fn main() {
    let arg_port = env::args().nth(1).unwrap_or_default();
    let env_port = env::var("PORT").unwrap_or_default();
    let port: u16 = [arg_port.trim(), env_port.trim()]
        .iter()
        .find(|s| !s.is_empty())
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(8150);
    let cfg = Arc::new(Config::from_env());
    let listener = TcpListener::bind(("127.0.0.1", port)).unwrap_or_else(|e| {
        eprintln!("link-reader 无法监听 127.0.0.1:{}: {}", port, e);
        std::process::exit(1);
    });
    println!("link-reader listening on 127.0.0.1:{}", port);
    serve(listener, cfg);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};

    fn cfg_with_broker(addr: &str, token: &str) -> Arc<Config> {
        Arc::new(Config {
            max_active: 1,
            max_queued: 6,
            broker_url: format!("http://{}/api/capabilities/runtime", addr),
            token: token.to_string(),
        })
    }

    #[test]
    fn private_ip_rules_match_platform_policy() {
        for ip in [
            "0.0.0.0", "10.0.0.1", "100.64.0.1", "100.127.255.254", "127.0.0.1", "169.254.169.254",
            "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.5", "192.88.99.1", "192.168.1.1",
            "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
            "::", "::1", "::ffff:127.0.0.1", "[::1]", "64:ff9b::7f00:1", "64:ff9b:1::1",
            "100::1", "2001:db8::1", "2001:2::1", "2001::1", "2002:0a00:0001::1", "fe80::1",
            "fec0::1", "fc00::1", "fd12:3456::1", "ff02::1", "not-an-ip", "", "0127.0.0.1",
        ] {
            assert!(is_private_ip(ip), "应拦截 {}", ip);
        }
        for ip in [
            "1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.15.0.1",
            "172.32.0.1", "198.17.0.1", "198.20.0.1", "203.0.114.1", "2606:4700:4700::1111",
            "2001:4860:4860::8888", "64:ff9b::808:808", "2002:0808:0808::1",
        ] {
            assert!(!is_private_ip(ip), "不应拦截 {}", ip);
        }
    }

    #[test]
    fn validate_target_behaviour() {
        assert_eq!(validate_target(Some("https://example.com")).unwrap(), "https://example.com/");
        assert_eq!(
            validate_target(Some(" http://example.com/a?b=1 ")).unwrap(),
            "http://example.com/a?b=1"
        );
        let cases: Vec<(Option<&str>, u16, &str)> = vec![
            (None, 400, "invalid_url"),
            (Some(""), 400, "invalid_url"),
            (Some("not a url"), 400, "invalid_url"),
            (Some("ftp://example.com"), 400, "invalid_scheme"),
            (Some("https://user:pass@example.com/"), 400, "invalid_url"),
            (Some("http://localhost:8080/"), 400, "origin_denied"),
            (Some("http://foo.localhost/"), 400, "origin_denied"),
            (Some("http://127.0.0.1/"), 400, "origin_denied"),
            (Some("http://10.0.0.8/"), 400, "origin_denied"),
            (Some("http://192.168.2.1/"), 400, "origin_denied"),
            (Some("http://[::1]/"), 400, "origin_denied"),
            (Some("http://[::ffff:127.0.0.1]/"), 400, "origin_denied"),
            (Some("http://[fe80::1]/"), 400, "origin_denied"),
            (Some("http://2130706433/"), 400, "origin_denied"),
            (Some("http://0x7f000001/"), 400, "origin_denied"),
            (Some("http://example.com/ok"), 200, ""),
            (Some("http://8.8.8.8/"), 200, ""),
        ];
        for (raw, status, code) in cases {
            match validate_target(raw) {
                Ok(_) => assert_eq!(status, 200, "输入 {:?} 应通过校验", raw),
                Err(e) => {
                    assert_eq!(e.status, status, "输入 {:?}", raw);
                    assert_eq!(e.code, code, "输入 {:?}", raw);
                }
            }
        }
        let long = format!("https://example.com/{}", "a".repeat(2040));
        assert_eq!(validate_target(Some(&long)).unwrap_err().code, "invalid_url");
    }

    #[test]
    fn query_and_numeric_params() {
        let q = parse_query(Some("url=https%3A%2F%2Fexample.com%2Fa+b&max=123&url=dup&flag"));
        assert_eq!(q.get("url").map(String::as_str), Some("https://example.com/a b"));
        assert_eq!(q.get("max").map(String::as_str), Some("123"));
        assert_eq!(q.get("flag").map(String::as_str), Some(""));
        assert_eq!(parse_max_param(None), 8000);
        assert_eq!(parse_max_param(Some("")), 8000);
        assert_eq!(parse_max_param(Some("100abc")), 100);
        assert_eq!(parse_max_param(Some("10")), 50);
        assert_eq!(parse_max_param(Some("999999")), 20000);
        assert_eq!(parse_max_param(Some("0")), 8000);
        assert_eq!(parse_max_param(Some("abc")), 8000);
        assert_eq!(parse_max_param(Some("-20")), 50);
        assert_eq!(parse_settle_param(None), 600);
        assert_eq!(parse_settle_param(Some("0")), 0);
        assert_eq!(parse_settle_param(Some("abc")), 0);
        assert_eq!(parse_settle_param(Some("99999")), 3000);
    }

    #[test]
    fn error_mapping_contract() {
        let m = map_error(&ToolError::new("invalid_url", "bad", Some(400)));
        assert_eq!((m.status, m.code.as_str()), (400, "invalid_url"));
        let m = map_error(&ToolError::new("scope_denied", "x", Some(403)));
        assert_eq!(m.status, 403);
        assert!(m.error.contains("browser:read"));
        let m = map_error(&ToolError::new("origin_denied", "denied", Some(403)));
        assert_eq!(m.status, 400);
        let m = map_error(&ToolError::new("browser_timeout", "t", Some(504)));
        assert_eq!((m.status, m.code.as_str(), m.error.as_str()), (504, "timeout", "页面加载或读取超时"));
        let m = map_error(&ToolError::new("browser_disabled", "off", Some(503)));
        assert_eq!((m.status, m.code.as_str()), (503, "browser_disabled"));
        let m = map_error(&ToolError::new("", "x", Some(503)));
        assert_eq!((m.status, m.code.as_str()), (503, "browser_unavailable"));
        let m = map_error(&ToolError::new("too_many_pages", "x", Some(429)));
        assert_eq!((m.status, m.code.as_str()), (429, "too_many_pages"));
        let m = map_error(&ToolError::new("weird", "load timeout", Some(500)));
        assert_eq!((m.status, m.code.as_str()), (504, "timeout"));
        let m = map_error(&ToolError::new("broker_error", "boom", Some(500)));
        assert_eq!((m.status, m.code.as_str()), (502, "broker_error"));
        let m = map_error(&ToolError::new("", "boom", Some(500)));
        assert_eq!((m.status, m.code.as_str()), (502, "read_failed"));
        let m = map_error(&ToolError::new("", "boom", None));
        assert_eq!((m.status, m.code.as_str()), (502, "read_failed"));
    }

    fn http_roundtrip(addr: std::net::SocketAddr, raw: &str) -> (u16, Value) {
        let mut s = TcpStream::connect(addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s.write_all(raw.as_bytes()).unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).unwrap();
        let text = String::from_utf8_lossy(&buf).to_string();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
        let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
        (status, v)
    }

    fn start_mock_broker(
        handler: impl Fn(Value, &mut usize) -> (u16, Value) + Send + Sync + 'static,
    ) -> std::net::SocketAddr {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        thread::spawn(move || {
            let mut count = 0usize;
            for stream in l.incoming() {
                let Ok(mut s) = stream else { break };
                let mut reader = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut clen = 0usize;
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 {
                        break;
                    }
                    if h == "\r\n" {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            clen = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; clen];
                let _ = reader.read_exact(&mut body);
                let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                count += 1;
                let (status, resp) = handler(req, &mut count);
                let text = resp.to_string();
                let out = format!(
                    "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    status,
                    text.len(),
                    text
                );
                let _ = s.write_all(out.as_bytes());
            }
        });
        addr
    }

    fn start_reader(cfg: Arc<Config>) -> std::net::SocketAddr {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        thread::spawn(move || serve(l, cfg));
        addr
    }

    #[test]
    fn end_to_end_success_and_page_cleanup() {
        let long_text = "0123456789".repeat(6);
        let long_text_c = long_text.clone();
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_c = seen.clone();
        let broker = start_mock_broker(move |req, _| {
            let action = req.get("action").and_then(|v| v.as_str()).unwrap_or("").to_string();
            seen_c.lock().unwrap().push(action.clone());
            match action.as_str() {
                "open" => (
                    200,
                    json!({"ok": true, "result": {"pageId": "p1", "title": "示例", "url": "https://example.com/final", "origin": "https://example.com"}}),
                ),
                "text" => (200, json!({"ok": true, "result": {"text": long_text_c, "url": "https://example.com/final"}})),
                "close" => (200, json!({"ok": true, "result": {"closed": true}})),
                _ => (400, json!({"ok": false, "error": "unknown"})),
            }
        });
        let reader = start_reader(cfg_with_broker(&broker.to_string(), "tok"));
        // max=5 会被下限夹到 50（与旧模板参数契约一致）
        let (status, body) = http_roundtrip(
            reader,
            "GET /read?url=https%3A%2F%2Fexample.com&max=5&settle=0 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["title"], "示例");
        assert_eq!(body["text"].as_str().unwrap().chars().count(), 50);
        assert_eq!(body["chars"], 50);
        assert_eq!(body["truncated"], true);
        assert_eq!(body["url"], "https://example.com/final");
        assert_eq!(body["origin"], "https://example.com");
        assert_eq!(body["requestedUrl"], "https://example.com/");
        assert!(body["fetchedAt"].as_str().unwrap().ends_with('Z'));
        assert_eq!(*seen.lock().unwrap(), vec!["open", "text", "close"]);

        let (h_status, h_body) = http_roundtrip(reader, "GET /health HTTP/1.1\r\nHost: x\r\n\r\n");
        assert_eq!(h_status, 200);
        assert_eq!(h_body["tool"], "link-reader");
        let (nf, nf_body) = http_roundtrip(reader, "GET /nope HTTP/1.1\r\nHost: x\r\n\r\n");
        assert_eq!(nf, 404);
        assert_eq!(nf_body["code"], "not_found");
    }

    #[test]
    fn end_to_end_scope_denied_and_cleanup_on_text_failure() {
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_c = seen.clone();
        let broker = start_mock_broker(move |req, _| {
            let action = req.get("action").and_then(|v| v.as_str()).unwrap_or("").to_string();
            seen_c.lock().unwrap().push(action.clone());
            match action.as_str() {
                "open" => (200, json!({"ok": true, "result": {"pageId": "p9", "title": "", "url": "https://example.com/"}})),
                "text" => (500, json!({"ok": false, "code": "browser_crashed", "error": "boom"})),
                "close" => (200, json!({"ok": true, "result": null})),
                _ => (400, json!({"ok": false, "error": "unknown"})),
            }
        });
        let reader = start_reader(cfg_with_broker(&broker.to_string(), "tok"));
        let (status, body) = http_roundtrip(
            reader,
            "GET /read?url=https%3A%2F%2Fexample.com&settle=0 HTTP/1.1\r\nHost: x\r\n\r\n",
        );
        assert_eq!(status, 502);
        assert_eq!(body["code"], "browser_crashed");
        assert_eq!(body["requestedUrl"], "https://example.com/");
        assert_eq!(*seen.lock().unwrap(), vec!["open", "text", "close"]);

        let broker2 = start_mock_broker(|_req, _| {
            (403, json!({"ok": false, "code": "scope_denied", "error": "no scope"}))
        });
        let reader2 = start_reader(cfg_with_broker(&broker2.to_string(), "tok"));
        let (status2, body2) = http_roundtrip(
            reader2,
            "GET /read?url=https%3A%2F%2Fexample.com&settle=0 HTTP/1.1\r\nHost: x\r\n\r\n",
        );
        assert_eq!(status2, 403);
        assert_eq!(body2["code"], "scope_denied");
        assert!(body2["error"].as_str().unwrap().contains("browser:read"));

        // 缺少 broker env 时返回 503 browser_unavailable（而非挂起连接）
        let reader3 = start_reader(Arc::new(Config {
            max_active: 1,
            max_queued: 6,
            broker_url: String::new(),
            token: String::new(),
        }));
        let (status3, body3) = http_roundtrip(
            reader3,
            "GET /read?url=https%3A%2F%2Fexample.com&settle=0 HTTP/1.1\r\nHost: x\r\n\r\n",
        );
        assert_eq!(status3, 503);
        assert_eq!(body3["code"], "browser_unavailable");
    }

    #[test]
    fn end_to_end_validation_and_queue_limits() {
        let broker = start_mock_broker(|req, _| {
            let action = req.get("action").and_then(|v| v.as_str()).unwrap_or("");
            match action {
                "open" => (200, json!({"ok": true, "result": {"pageId": "p1", "url": "https://example.com/"}})),
                "text" => {
                    thread::sleep(Duration::from_millis(120));
                    (200, json!({"ok": true, "result": {"text": "ok"}}))
                }
                _ => (200, json!({"ok": true, "result": null})),
            }
        });
        let reader = start_reader(cfg_with_broker(&broker.to_string(), "tok"));
        let (s1, b1) = http_roundtrip(reader, "GET /read?url=http%3A%2F%2F127.0.0.1%2F HTTP/1.1\r\nHost: x\r\n\r\n");
        assert_eq!(s1, 400);
        assert_eq!(b1["code"], "origin_denied");

        // 1 个活跃 + 最多 6 个排队；第 8 个立即返回 429 busy
        let mut handles = Vec::new();
        for _ in 0..7 {
            handles.push(thread::spawn(move || {
                http_roundtrip(
                    reader,
                    "GET /read?url=https%3A%2F%2Fexample.com&settle=0 HTTP/1.1\r\nHost: x\r\n\r\n",
                )
                .0
            }));
        }
        thread::sleep(Duration::from_millis(40));
        let (s8, b8) = http_roundtrip(
            reader,
            "GET /read?url=https%3A%2F%2Fexample.com&settle=0 HTTP/1.1\r\nHost: x\r\n\r\n",
        );
        assert_eq!(s8, 429);
        assert_eq!(b8["code"], "busy");
        for h in handles {
            assert_eq!(h.join().unwrap(), 200);
        }
    }
}
