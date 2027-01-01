// favicon.rs - 网站图标地址抓取(link 型快捷方式添加时自动识别;失败返回 None 不阻塞)
use std::time::Duration;

const TIMEOUT_MS: u64 = 4000;
const MAX_BODY: usize = 256 * 1024;

/// 解析目标 URL 的 origin 作为抓取基准;非法返回 None
pub fn safe_base(raw: &str) -> Option<String> {
    let u = url::Url::parse(raw.trim()).ok()?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return None;
    }
    if u.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return None;
    }
    Some(u.origin().ascii_serialization())
}

/// 从 HTML 提取 favicon 绝对 URL(rel 含 icon 的 link 标签,取第一个命中)
pub fn extract_favicon_url(html: &str, base_url: &str) -> Option<String> {
    if html.is_empty() {
        return None;
    }
    let base = safe_base(base_url)?;
    let base_u = url::Url::parse(&base).ok()?;
    let tag_re = regex::RegexBuilder::new(r#"<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]*>"#)
        .case_insensitive(true)
        .build()
        .ok()?;
    let href_re = regex::RegexBuilder::new(r#"href\s*=\s*["']([^"']+)["']"#)
        .case_insensitive(true)
        .build()
        .ok()?;
    for m in tag_re.find_iter(html) {
        if let Some(c) = href_re.captures(m.as_str()) {
            let href = c.get(1).map(|x| x.as_str()).unwrap_or("");
            if href.is_empty() {
                continue;
            }
            if let Ok(u) = base_u.join(href) {
                return Some(u.to_string());
            }
        }
    }
    None
}

fn host_is_private(host: &str) -> bool {
    let h = host.trim_matches(|c| c == '[' || c == ']').to_lowercase();
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        return crate::outbound::is_private_ip(ip);
    }
    false
}

async fn resolve_safe_host(host: &str, port: u16) -> Option<Vec<std::net::SocketAddr>> {
    if host_is_private(host) {
        return None;
    }
    if host.parse::<std::net::IpAddr>().is_ok() {
        return Some(vec![]);
    }
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port)).await.ok()?.collect();
    if addrs.is_empty() || addrs.iter().any(|a| crate::outbound::is_private_ip(a.ip())) {
        return None;
    }
    Some(addrs)
}

struct Fetched {
    status: u16,
    content_type: String,
    body: Vec<u8>,
}

/// 受控抓取(校验目标非私网、逐跳重定向校验、限制大小与超时);失败返回 None
async fn guarded_fetch(raw_url: &str, method: &str) -> Option<Fetched> {
    let mut current = url::Url::parse(raw_url).ok()?;
    let mut redirects = 0usize;
    loop {
        if current.scheme() != "http" && current.scheme() != "https" {
            return None;
        }
        let host = current.host_str()?.to_string();
        let port = current.port_or_known_default().unwrap_or(80);
        let addrs = resolve_safe_host(&host, port).await?;
        let mut b = reqwest::Client::builder()
            .timeout(Duration::from_millis(TIMEOUT_MS))
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none());
        for a in &addrs {
            b = b.resolve(&host, *a);
        }
        let client = b.build().ok()?;
        let m = reqwest::Method::from_bytes(method.as_bytes()).ok()?;
        let resp = client
            .request(m, current.as_str())
            .header("User-Agent", "ToolsCenter")
            .send()
            .await
            .ok()?;
        let status = resp.status();
        if status.is_redirection() && redirects < 10 {
            let loc = resp.headers().get("location").and_then(|v| v.to_str().ok()).unwrap_or("");
            if loc.is_empty() {
                return None;
            }
            current = current.join(loc).ok()?;
            redirects += 1;
            continue;
        }
        let ct = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let mut body: Vec<u8> = Vec::new();
        if method == "GET" {
            use futures_util::StreamExt;
            let mut stream = resp.bytes_stream();
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.ok()?;
                if body.len() + chunk.len() > MAX_BODY {
                    return None;
                }
                body.extend_from_slice(&chunk);
            }
        }
        return Some(Fetched {
            status: status.as_u16(),
            content_type: ct,
            body,
        });
    }
}

/// 抓取目标站 favicon 地址:① 首页 HTML 解析 link rel=icon;② 兜底 /favicon.ico 存在性校验
pub async fn fetch_favicon_url(target_url: &str) -> Option<String> {
    let base = safe_base(target_url)?;
    // ① 首页 HTML
    if let Some(r) = guarded_fetch(&format!("{}/", base), "GET").await {
        if (200..300).contains(&r.status) {
            let ct = r.content_type.to_lowercase();
            if ct.contains("html") || ct.is_empty() {
                let html = String::from_utf8_lossy(&r.body);
                let html = if html.chars().count() > MAX_BODY {
                    html.chars().take(MAX_BODY).collect::<String>()
                } else {
                    html.to_string()
                };
                if let Some(icon) = extract_favicon_url(&html, &base) {
                    return Some(icon);
                }
            }
        }
    }
    // ② 兜底 /favicon.ico
    if let Some(r) = guarded_fetch(&format!("{}/favicon.ico", base), "HEAD").await {
        if (200..300).contains(&r.status) && r.content_type.to_lowercase().starts_with("image/") {
            return Some(format!("{}/favicon.ico", base));
        }
    }
    None
}
