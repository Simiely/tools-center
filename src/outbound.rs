// outbound.rs - 出站 HTTP(URL 导入/下载)统一安全策略:仅 http/https,拒绝内网/环回/链路本地/保留地址
use crate::error::{AppError, AppResult};
use serde_json::Value;
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

pub const MAX_REDIRECTS: usize = 10;
pub const MAX_DOWNLOAD_BYTES: usize = 100 * 1024 * 1024;
pub const PROXY_TIMEOUT_MS: u64 = 60000;

/// 判断 IPv4 是否内网/环回/链路本地/保留(与旧版策略一致)
pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private_ip(IpAddr::V4(v4));
            }
            let seg = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || (seg[0] & 0xfe00) == 0xfc00
                || (seg[0] & 0xffc0) == 0xfe80
                || (seg[0] & 0xff00) == 0xff00
        }
    }
}

#[derive(Clone)]
pub struct PinnedAddr {
    pub host: String,
    pub addr: SocketAddr,
}

#[derive(Debug)]
pub struct OutboundResponse {
    pub status: u16,
    pub headers: http::HeaderMap,
    pub body: Vec<u8>,
}

/// 解析并校验 URL(仅 http/https,且协议+主机合法)
pub fn parse_http_url(raw: &str) -> AppResult<url::Url> {
    let s = raw.trim();
    let u = url::Url::parse(s).map_err(|_| AppError::bad_request("URL 无效").with_code("invalid_url"))?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err(AppError::bad_request("仅允许 http/https URL").with_code("invalid_url"));
    }
    if u.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return Err(AppError::bad_request("URL 缺少 hostname").with_code("invalid_url"));
    }
    Ok(u)
}

/// 解析主机并返回安全连接地址(若目标为主机名且解析结果包含内网地址则拒绝)
async fn resolve_outbound(u: &url::Url) -> AppResult<Vec<PinnedAddr>> {
    let host = u.host_str().ok_or_else(|| AppError::bad_request("URL 缺少 hostname"))?;
    let port = u.port_or_known_default().unwrap_or(if u.scheme() == "https" { 443 } else { 80 });
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_private_ip(ip) {
            return Err(AppError::bad_request(format!("目标地址不允许(内网/保留地址): {}", host)).with_code("blocked"));
        }
        return Ok(vec![PinnedAddr {
            host: host.to_string(),
            addr: SocketAddr::new(ip, port),
        }]);
    }
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| AppError::bad_request(format!("域名解析失败: {}", e)))?
        .collect();
    if addrs.is_empty() {
        return Err(AppError::bad_request(format!("域名解析失败: {}", host)));
    }
    for a in &addrs {
        if is_private_ip(a.ip()) {
            return Err(AppError::bad_request(format!("目标地址不允许(内网/保留地址): {}", host)).with_code("blocked"));
        }
    }
    Ok(addrs
        .into_iter()
        .map(|addr| PinnedAddr {
            host: host.to_string(),
            addr,
        })
        .collect())
}

fn build_client(pinned: &[PinnedAddr], timeout_ms: u64, redirects: bool) -> Result<reqwest::Client, AppError> {
    let mut b = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .redirect(if redirects {
            reqwest::redirect::Policy::limited(MAX_REDIRECTS)
        } else {
            reqwest::redirect::Policy::none()
        });
    for p in pinned {
        b = b.resolve(&p.host, p.addr);
    }
    b.build().map_err(|e| AppError::bad_request(format!("HTTP 客户端初始化失败: {}", e)))
}

fn err_text(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "请求超时".to_string()
    } else {
        e.to_string()
    }
}

/// 受控发请求:解析并校验目标,固定解析到的 IP 后发请求(防 DNS rebinding);不跟随重定向
pub async fn fetch_outbound(method: &str, raw: &str, timeout_ms: u64) -> AppResult<OutboundResponse> {
    let u = parse_http_url(raw)?;
    let pinned = resolve_outbound(&u).await?;
    let client = build_client(&pinned, timeout_ms, false)?;
    let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| AppError::bad_request("HTTP 方法非法"))?;
    let resp = client
        .request(m, u.as_str())
        .header("User-Agent", "ToolsCenter")
        .send()
        .await
        .map_err(|e| AppError::bad_request(format!("请求失败: {}", err_text(&e))))?;
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let body = resp.bytes().await.map_err(|e| AppError::bad_request(format!("读取响应失败: {}", err_text(&e))))?;
    Ok(OutboundResponse {
        status,
        headers,
        body: body.to_vec(),
    })
}

/// 受控下载:校验目标 + 跟随重定向(每一跳都重新校验并固定 IP)+ 流式限流
pub async fn download_outbound(raw: &str) -> AppResult<(String, Vec<u8>, Value)> {
    let mut current = parse_http_url(raw)?;
    let mut redirects = 0usize;
    let client_holder: reqwest::Client;
    let u0 = current.clone();
    let pinned0 = resolve_outbound(&u0).await?;
    client_holder = build_client(&pinned0, PROXY_TIMEOUT_MS, false)?;
    let mut resp;
    loop {
        let pinned = if redirects == 0 {
            pinned0.clone()
        } else {
            resolve_outbound(&current).await?
        };
        let client = build_client(&pinned, PROXY_TIMEOUT_MS, false)?;
        let r = client
            .get(current.as_str())
            .header("User-Agent", "ToolsCenter")
            .send()
            .await
            .map_err(|e| AppError::bad_request(format!("下载失败: {}", err_text(&e))))?;
        let status = r.status();
        if status.is_redirection() && redirects < MAX_REDIRECTS {
            let loc = r.headers().get("location").and_then(|v| v.to_str().ok()).unwrap_or("");
            if loc.is_empty() {
                return Err(AppError::bad_request("重定向缺少 Location"));
            }
            let next = current.join(loc).map_err(|_| AppError::bad_request("重定向地址非法"))?;
            if next.scheme() != "http" && next.scheme() != "https" {
                return Err(AppError::bad_request("重定向目标仅支持 http/https"));
            }
            current = next;
            redirects += 1;
            resp = r;
            continue;
        }
        resp = r;
        break;
    }
    let _ = client_holder;
    let status = resp.status();
    if !status.is_success() {
        return Err(AppError::bad_request(format!("下载失败: HTTP {}", status.as_u16())));
    }
    let final_url = current.to_string();
    let mut out = Vec::new();
    let mut stream = resp.bytes_stream();
    use futures_util::StreamExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| AppError::bad_request(format!("读取下载内容失败: {}", e)))?;
        if out.len() + chunk.len() > MAX_DOWNLOAD_BYTES {
            return Err(AppError::bad_request("下载内容过大(>100MB)"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok((final_url, out, Value::Null))
}
