// capabilities/broker.rs - 平台受控浏览器 broker(唯一工具面入口)
use crate::audit::append_capability_audit;
use crate::capabilities::policy::{
    assert_http_url, get_browser_policy, is_url_allowed, platform_origins, safe_url_for_audit,
};
use crate::capabilities::scopes::{browser_action_allowed, required_scope_for_browser_action};
use crate::config::data_dir;
use crate::error::{AppError, AppResult};
use crate::util::{iso_now, js_string, now_ms, random_hex, truthy};
use base64::Engine;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

struct Owner {
    subject: String,
    #[allow(dead_code)]
    tool_id: String,
}

static PAGE_OWNERS: LazyLock<Mutex<HashMap<String, Owner>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static ACTIVE: LazyLock<Mutex<HashMap<String, u32>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn reset_browser_broker_state() {
    PAGE_OWNERS.lock().unwrap().clear();
    ACTIVE.lock().unwrap().clear();
}

fn subject_re_ok(s: &str) -> bool {
    if s.is_empty() || s.len() > 64 {
        return false;
    }
    let bytes = s.as_bytes();
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub struct BrowserCtx {
    pub subject: String,
    pub tool_id: String,
    pub scope: String,
    pub base_url: String,
}

/// 浏览器能力健康状态(目录使用;不抛错)
pub async fn browser_status() -> Value {
    let policy = get_browser_policy();
    if !policy.enabled {
        return json!({"state": "disabled", "reason": "BROWSER_ENABLED=false"});
    }
    if policy.worker_url.is_empty() {
        return json!({"state": "disabled", "reason": "BROWSER_WORKER_URL 未配置"});
    }
    if policy.worker_token.is_empty() {
        return json!({"state": "unavailable", "reason": "BROWSER_WORKER_TOKEN 未配置"});
    }
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(1500))
        .no_proxy()
        .build()
    {
        Ok(c) => c,
        Err(_) => return json!({"state": "unavailable", "reason": "worker 不可达"}),
    };
    match client.get(format!("{}/health", policy.worker_url)).send().await {
        Ok(r) => {
            let status = r.status();
            if !status.is_success() {
                return json!({"state": "unavailable", "reason": format!("worker HTTP {}", status.as_u16())});
            }
            let j = match r.json::<Value>().await {
                Ok(v) => v,
                Err(_) => json!({}),
            };
            if !truthy(j.get("connected").unwrap_or(&Value::Bool(false))) {
                return json!({"state": "unavailable", "reason": "浏览器未连接"});
            }
            let pages = j.get("pages").and_then(|v| v.as_f64()).unwrap_or(0.0);
            json!({"state": "available", "pages": pages as i64})
        }
        Err(e) => {
            let msg = if e.is_timeout() { "请求超时".to_string() } else { e.to_string() };
            json!({"state": "unavailable", "reason": msg})
        }
    }
}

async fn worker_call(action: &str, body: Value) -> AppResult<Value> {
    let policy = get_browser_policy();
    if !policy.enabled {
        return Err(AppError::new(503, "浏览器能力已关闭").with_code("browser_disabled"));
    }
    if policy.worker_url.is_empty() {
        return Err(AppError::new(503, "浏览器 worker 未配置").with_code("browser_unavailable"));
    }
    if policy.worker_token.is_empty() {
        return Err(AppError::new(503, "浏览器 worker 令牌未配置").with_code("browser_unavailable"));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(policy.timeout_ms.max(1) as u64))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| AppError::new(503, "浏览器 worker 不可达").with_code("browser_unavailable"))?;
    let res = match client
        .post(format!("{}/{}", policy.worker_url, action))
        .header("Content-Type", "application/json")
        .header("Authorization", format!("Bearer {}", policy.worker_token))
        .body(serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string()))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            if e.is_timeout() {
                return Err(AppError::new(504, "浏览器操作超时").with_code("browser_timeout"));
            }
            return Err(AppError::new(503, "浏览器 worker 不可达").with_code("browser_unavailable"));
        }
    };
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    let j: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return Err(AppError::new(502, "浏览器 worker 返回非 JSON").with_code("browser_worker_error")),
    };
    let j_ok = j.get("ok").map(truthy).unwrap_or(false);
    if !status.is_success() || !j_ok {
        let code = match j.get("code") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            _ => {
                if status.as_u16() == 401 {
                    "browser_worker_error".to_string()
                } else {
                    "browser_error".to_string()
                }
            }
        };
        let st = if status.as_u16() == 401 {
            502
        } else if (400..500).contains(&status.as_u16()) {
            status.as_u16()
        } else {
            502
        };
        let msg = match j.get("error") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            _ => format!("浏览器 worker 失败（HTTP {}）", status.as_u16()),
        };
        return Err(AppError::new(st, msg).with_code(code));
    }
    Ok(j)
}

fn save_capture(subject: &str, result: &Value, base_url: &str) -> AppResult<Value> {
    let safe_subject = if subject == "platform" { "platform" } else { subject };
    if !subject_re_ok(safe_subject) {
        return Err(AppError::new(500, "截图主体标识非法").with_code("invalid_subject"));
    }
    let dir = data_dir().join("captures").join(safe_subject);
    std::fs::create_dir_all(&dir).map_err(|e| AppError::new(500, e.to_string()))?;
    let name = format!("{}-{}.png", now_ms(), random_hex(4));
    let file = dir.join(&name);
    let b64 = result.get("data").map(js_string).unwrap_or_default();
    let buf = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .unwrap_or_default();
    if buf.is_empty() {
        return Err(AppError::new(502, "浏览器返回空截图").with_code("screenshot_failed"));
    }
    let policy = get_browser_policy();
    if buf.len() as i64 > policy.max_screenshot_bytes {
        return Err(AppError::new(413, format!("截图超过大小上限（{} 字节）", policy.max_screenshot_bytes))
            .with_code("screenshot_too_large"));
    }
    std::fs::write(&file, &buf).map_err(|e| AppError::new(500, e.to_string()))?;
    let rel = format!("captures/{}/{}", safe_subject, name);
    let url_path = format!("/api/captures/{}/{}", safe_subject, name);
    let base = if !base_url.is_empty() {
        base_url.trim_end_matches('/').to_string()
    } else {
        crate::settings::get_public_base_url()
    };
    let url = if base.is_empty() {
        url_path.clone()
    } else {
        format!("{}{}", base, url_path)
    };
    Ok(json!({
        "url": url,
        "urlPath": url_path,
        "path": rel,
        "bytes": buf.len(),
        "width": result.get("width").cloned().unwrap_or(Value::Null),
        "height": result.get("height").cloned().unwrap_or(Value::Null),
        "title": result.get("title").map(js_string).unwrap_or_default(),
        "origin": result.get("origin").map(js_string).unwrap_or_default(),
    }))
}

fn subject_key(ctx: &BrowserCtx) -> String {
    if ctx.subject == "platform" {
        return "platform".to_string();
    }
    if !ctx.tool_id.is_empty() {
        return ctx.tool_id.clone();
    }
    ctx.subject.strip_prefix("tool:").unwrap_or(&ctx.subject).to_string()
}

fn allowed_origins_for(ctx: &BrowserCtx) -> Vec<String> {
    if ctx.subject == "platform" {
        let mut origins = platform_origins();
        if !ctx.base_url.is_empty() {
            if let Ok(u) = url::Url::parse(&ctx.base_url) {
                let o = u.origin().ascii_serialization();
                if !origins.contains(&o) {
                    origins.push(o);
                }
            }
        }
        return origins;
    }
    get_browser_policy().allowed_origins
}

fn check_ownership(ctx: &BrowserCtx, page_id: &str) -> AppResult<()> {
    let owners = PAGE_OWNERS.lock().unwrap();
    let Some(owner) = owners.get(page_id) else {
        return Err(AppError::new(404, "页面不存在或已关闭").with_code("page_not_found"));
    };
    if owner.subject != ctx.subject {
        return Err(AppError::new(403, "无权操作其他主体的浏览器页面").with_code("page_forbidden"));
    }
    Ok(())
}

fn http_err(status: u16, message: impl Into<String>, code: &str) -> AppError {
    AppError::new(status, message).with_code(code)
}

/// 统一浏览器动作
pub async fn browser_action(action: &str, params: &Value, ctx: &BrowserCtx) -> AppResult<Value> {
    let started = now_ms();
    let subject = ctx.subject.clone();
    let scope = ctx.scope.clone();
    let policy = get_browser_policy();
    let allowed_origins = allowed_origins_for(ctx);
    let allow_public_internet = ctx.subject != "platform" && policy.allow_public_internet;
    let mut audit_extra: Map<String, Value> = Map::new();
    let result: AppResult<Value> = async {
        let Some(need) = required_scope_for_browser_action(action) else {
            return Err(http_err(400, format!("不支持的浏览器动作: {}", action), "invalid_action"));
        };
        if subject.is_empty() {
            return Err(http_err(500, "缺少主体", "invalid_subject"));
        }
        if !browser_action_allowed(&scope, action) {
            return Err(http_err(
                403,
                format!("当前授权不包含 {}（需要 {}）", action, need),
                "scope_denied",
            ));
        }
        if !policy.enabled {
            return Err(http_err(503, "浏览器能力已关闭", "browser_disabled"));
        }
        let get_str = |k: &str| -> String {
            match params.get(k) {
                None | Some(Value::Null) => String::new(),
                Some(v) => js_string(v),
            }
        };
        let origin_denied = |u: &url::Url| -> AppError {
            let msg = if allow_public_internet {
                "目标地址不允许（非公网 http/https）".to_string()
            } else {
                format!("目标 origin 不在白名单: {}", u.origin().ascii_serialization())
            };
            http_err(403, msg, "origin_denied")
        };
        match action {
            "open" => {
                let u = assert_http_url(params.get("url").unwrap_or(&Value::Null))?;
                if !is_url_allowed(u.as_str(), &allowed_origins, allow_public_internet) {
                    return Err(origin_denied(&u));
                }
                let subject_id = subject_key(ctx);
                let max = policy.max_contexts_per_tool;
                {
                    let active = ACTIVE.lock().unwrap();
                    if *active.get(&subject_id).unwrap_or(&0) as i64 >= max {
                        return Err(http_err(429, format!("同时打开的页面数已达上限（{}）", max), "too_many_pages"));
                    }
                }
                let mut body = Map::new();
                body.insert("url".into(), Value::String(u.as_str().to_string()));
                if let Some(v) = params.get("viewport") {
                    if !v.is_null() {
                        body.insert("viewport".into(), v.clone());
                    }
                }
                body.insert("allowOrigins".into(), json!(allowed_origins));
                body.insert("allowPublicInternet".into(), Value::Bool(allow_public_internet));
                let r = worker_call("open", Value::Object(body)).await?;
                let page_id = r.get("pageId").map(js_string).unwrap_or_default();
                if page_id.is_empty() {
                    return Err(http_err(502, "浏览器 worker 返回缺少 pageId", "browser_worker_error"));
                }
                {
                    let mut owners = PAGE_OWNERS.lock().unwrap();
                    owners.insert(
                        page_id.clone(),
                        Owner {
                            subject: subject.clone(),
                            tool_id: ctx.tool_id.clone(),
                        },
                    );
                    let mut active = ACTIVE.lock().unwrap();
                    *active.entry(subject_id).or_insert(0) += 1;
                }
                let origin = r.get("origin").cloned().unwrap_or(Value::Null);
                let url = r.get("url").cloned().unwrap_or(Value::Null);
                audit_extra.insert("origin".into(), origin.clone());
                audit_extra.insert(
                    "url".into(),
                    Value::String(safe_url_for_audit(url.as_str().unwrap_or(""))),
                );
                Ok(json!({
                    "pageId": page_id,
                    "title": r.get("title").map(js_string).unwrap_or_default(),
                    "url": url,
                    "origin": origin,
                }))
            }
            "screenshot" => {
                let url_raw = params.get("url").map(truthy).unwrap_or(false);
                let worker_body = if url_raw {
                    let u = assert_http_url(params.get("url").unwrap_or(&Value::Null))?;
                    if !is_url_allowed(u.as_str(), &allowed_origins, allow_public_internet) {
                        return Err(origin_denied(&u));
                    }
                    let mut b = Map::new();
                    b.insert("url".into(), Value::String(u.as_str().to_string()));
                    b.insert("fullPage".into(), Value::Bool(params.get("fullPage").map(truthy).unwrap_or(false)));
                    if let Some(v) = params.get("viewport") {
                        if !v.is_null() {
                            b.insert("viewport".into(), v.clone());
                        }
                    }
                    b.insert("allowOrigins".into(), json!(allowed_origins));
                    b.insert("allowPublicInternet".into(), Value::Bool(allow_public_internet));
                    Value::Object(b)
                } else {
                    let page_id = get_str("pageId");
                    if page_id.is_empty() {
                        return Err(http_err(400, "需要 url 或 pageId", "invalid_args"));
                    }
                    check_ownership(ctx, &page_id)?;
                    json!({
                        "pageId": page_id,
                        "fullPage": params.get("fullPage").map(truthy).unwrap_or(false),
                        "allowOrigins": allowed_origins,
                        "allowPublicInternet": allow_public_internet,
                    })
                };
                let r = worker_call("screenshot", worker_body).await?;
                let capture = save_capture(&subject_key(ctx), &r, &ctx.base_url)?;
                let origin = r.get("origin").cloned().unwrap_or(Value::Null);
                let url = r.get("url").cloned().unwrap_or(Value::Null);
                audit_extra.insert("origin".into(), origin);
                audit_extra.insert(
                    "url".into(),
                    Value::String(safe_url_for_audit(url.as_str().unwrap_or(""))),
                );
                audit_extra.insert("bytes".into(), capture.get("bytes").cloned().unwrap_or(Value::Null));
                Ok(json!({"capture": capture}))
            }
            "title" | "text" => {
                let page_id = get_str("pageId");
                if page_id.is_empty() {
                    return Err(http_err(400, "缺少 pageId", "invalid_args"));
                }
                check_ownership(ctx, &page_id)?;
                let r = worker_call(
                    action,
                    json!({
                        "pageId": page_id,
                        "allowOrigins": allowed_origins,
                        "allowPublicInternet": allow_public_internet,
                    }),
                )
                .await?;
                if action == "text" {
                    let text = r.get("text").map(js_string).unwrap_or_default();
                    if text.as_bytes().len() as i64 > policy.max_page_text_bytes {
                        return Err(http_err(413, "页面文本超过上限", "text_too_large"));
                    }
                }
                let origin = r.get("origin").cloned().unwrap_or(Value::Null);
                let url = r.get("url").cloned().unwrap_or(Value::Null);
                audit_extra.insert("origin".into(), origin.clone());
                audit_extra.insert(
                    "url".into(),
                    Value::String(safe_url_for_audit(url.as_str().unwrap_or(""))),
                );
                if action == "title" {
                    Ok(json!({
                        "title": r.get("title").map(js_string).unwrap_or_default(),
                        "url": url,
                        "origin": origin,
                    }))
                } else {
                    Ok(json!({
                        "text": r.get("text").map(js_string).unwrap_or_default(),
                        "truncated": r.get("truncated").map(truthy).unwrap_or(false),
                        "url": url,
                        "origin": origin,
                    }))
                }
            }
            "close" => {
                let page_id = get_str("pageId");
                if page_id.is_empty() {
                    return Err(http_err(400, "缺少 pageId", "invalid_args"));
                }
                check_ownership(ctx, &page_id)?;
                let subject_id = subject_key(ctx);
                let r = worker_call(
                    "close",
                    json!({
                        "pageId": page_id,
                        "allowOrigins": allowed_origins,
                        "allowPublicInternet": allow_public_internet,
                    }),
                )
                .await?;
                PAGE_OWNERS.lock().unwrap().remove(&page_id);
                {
                    let mut active = ACTIVE.lock().unwrap();
                    let cur = *active.get(&subject_id).unwrap_or(&0);
                    if cur <= 1 {
                        active.remove(&subject_id);
                    } else {
                        active.insert(subject_id, cur - 1);
                    }
                }
                audit_extra.insert("closed".into(), Value::Bool(true));
                Ok(json!({"closed": r.get("closed").map(truthy).unwrap_or(false)}))
            }
            "click" | "fill" | "press" | "scroll" => {
                let page_id = get_str("pageId");
                if page_id.is_empty() {
                    return Err(http_err(400, "缺少 pageId", "invalid_args"));
                }
                check_ownership(ctx, &page_id)?;
                let mut payload = Map::new();
                payload.insert("pageId".into(), Value::String(page_id));
                payload.insert("action".into(), Value::String(action.to_string()));
                let slice_chars = |s: String, n: usize| -> String { s.chars().take(n).collect() };
                if let Some(v) = params.get("selector") {
                    if !v.is_null() {
                        payload.insert("selector".into(), Value::String(slice_chars(js_string(v), 500)));
                    }
                }
                if let Some(v) = params.get("text") {
                    if !v.is_null() {
                        payload.insert("text".into(), Value::String(slice_chars(js_string(v), 10000)));
                    }
                }
                if let Some(v) = params.get("key") {
                    if !v.is_null() {
                        payload.insert("key".into(), Value::String(slice_chars(js_string(v), 64)));
                    }
                }
                if let Some(v) = params.get("y") {
                    if !v.is_null() {
                        if let Some(f) = v.as_f64() {
                            payload.insert("y".into(), json!(f));
                        }
                    }
                }
                payload.insert("allowOrigins".into(), json!(allowed_origins));
                payload.insert("allowPublicInternet".into(), Value::Bool(allow_public_internet));
                let r = worker_call("interact", Value::Object(payload)).await?;
                let origin = r.get("origin").cloned().unwrap_or(Value::Null);
                let url = r.get("url").cloned().unwrap_or(Value::Null);
                audit_extra.insert("origin".into(), origin.clone());
                audit_extra.insert(
                    "url".into(),
                    Value::String(safe_url_for_audit(url.as_str().unwrap_or(""))),
                );
                Ok(json!({
                    "ok": r.get("ok").map(truthy).unwrap_or(false),
                    "action": action,
                    "url": url,
                    "origin": origin,
                }))
            }
            _ => Err(http_err(400, format!("不支持的浏览器动作: {}", action), "invalid_action")),
        }
    }
    .await;
    if let Err(e) = &result {
        audit_extra.insert("error".into(), Value::String(e.message.clone()));
        audit_extra.insert(
            "errorCode".into(),
            Value::String(e.code.clone().unwrap_or_default()),
        );
    }
    let mut audit = Map::new();
    audit.insert("ts".into(), Value::String(iso_now()));
    audit.insert("kind".into(), Value::String("browser".into()));
    audit.insert("subject".into(), Value::String(subject));
    audit.insert("toolId".into(), Value::String(ctx.tool_id.clone()));
    audit.insert("action".into(), Value::String(action.to_string()));
    audit.insert("scope".into(), Value::String(scope));
    for (k, v) in audit_extra {
        if k == "error" {
            audit.insert("ok".into(), Value::Bool(false));
        }
        audit.insert(k, v);
    }
    if !audit.contains_key("ok") {
        audit.insert("ok".into(), Value::Bool(true));
    }
    audit.insert("durationMs".into(), Value::from(now_ms() - started));
    append_capability_audit(&Value::Object(audit));
    result
}

/// 平台内置受控截图
pub async fn platform_screenshot(params: &Value, base_url: &str) -> AppResult<Value> {
    let ctx = BrowserCtx {
        subject: "platform".to_string(),
        tool_id: String::new(),
        scope: "browser:read".to_string(),
        base_url: base_url.to_string(),
    };
    browser_action("screenshot", params, &ctx).await
}
