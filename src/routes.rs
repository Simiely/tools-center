// routes.rs - 全部 HTTP 路由处理器与匹配(顺序敏感,按旧版 GROUPS 顺序;module 关闭则整组不注册)
use crate::ai::catalog::list_all_data_sources;
use crate::ai::policy::authorize_ai_invocation;
use crate::ai::tokens::{
    bearer_from_headers, create_token, list_tokens, revoke_token, verify_token,
};
use crate::ai::tools::{get_ai_tool, invoke_ai_tool, list_ai_tool_schemas};
use crate::auth::{change_admin_pass, check_pass, load_admin_pass, pass_ok, save_admin_pass};
use crate::backup;
use crate::capabilities::grants::{
    effective_browser_scope, grant_covers_request, grant_scope, list_grants, revoke_scope,
    revoke_tool,
};
use crate::capabilities::runtime::{
    authenticate_runtime_request, runtime_browser_action, runtime_catalog, runtime_read_data,
};
use crate::capabilities::tokens::revoke_for_tool;
use crate::capabilities::{capabilities_status, ensure_capability};
use crate::config::{self, data_dir, APP_NAME, APP_VERSION};
use crate::deploy::{delete_tool_safe, deploy_from_zip, AiCtx};
use crate::disk::{clean_data_files, clean_with_stop, scan_disk};
use crate::error::AppError;
use crate::favicon::fetch_favicon_url;
use crate::git::import_from_git;
use crate::http_util::{
    bytes_response, decode_seg, empty_response, full_body, header_str, json_response,
    json_response_with_headers, parse_json_body, parse_json_body_lenient, parse_query, read_body,
    RespBody,
};
use crate::lifecycle::{restore_tool, set_paused};
use crate::logger::read_log;
use crate::manager;
use crate::manifest::validate_manifest;
use crate::mcp::{
    first_message_id, handle_mcp_body, is_supported_protocol_version, protocol_version_error,
    McpCtx,
};
use crate::outbound::download_outbound;
use crate::proxy;
use crate::registry::{
    create_tool, get_tool, get_tool_by_dir, list_tools, scan_tools, update_tool_meta,
};
use crate::revision::revision_of_tool;
use crate::settings::{
    get_modules, get_public_base_url, module_info, module_on, modules_json, modules_map_json,
    request_base_url, set_modules, set_public_base_url,
};
use crate::tool_view::public_tool;
use crate::toolbackup;
use crate::upload::{parse_multipart, MAX_UPLOAD_BYTES};
use crate::util::{
    base36, get_i64, get_str, js_string, js_string_or_empty, now_ms, read_json_file, truthy,
    write_file_atomic,
};
use crate::webdav::{load_sync_config, save_sync_config, test_connection};
use http::header::{HeaderValue, ALLOW, CACHE_CONTROL, CONTENT_TYPE, LOCATION, WWW_AUTHENTICATE};
use http::{HeaderMap, Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

type Resp = Response<RespBody>;

fn require_admin(headers: &HeaderMap, body: Option<&Value>) -> Result<(), Resp> {
    if pass_ok(body, headers) {
        Ok(())
    } else {
        Err(json_response(
            403,
            &json!({"ok": false, "error": "需要管理员密码", "needAuth": true}),
        ))
    }
}

static LAST_SCAN_MS: AtomicI64 = AtomicI64::new(0);

/// 工具目录扫描节流:距上次扫描 < 500ms 则跳过
fn refresh_tools() {
    let now = now_ms();
    let last = LAST_SCAN_MS.load(Ordering::Relaxed);
    if now - last > 500 {
        LAST_SCAN_MS.store(now, Ordering::Relaxed);
        scan_tools();
        tokio::spawn(async {
            let _ = manager::reconcile_all().await;
        });
    }
}

async fn read_json(req: Request<Incoming>) -> Result<Value, String> {
    let bytes = read_body(req).await.map_err(|_| "JSON 解析失败".to_string())?;
    parse_json_body(&bytes)
}

fn err_msg(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// ---------------- 导入异步任务(zip 链接 / Git 仓库) ----------------
type TaskMap = LazyLock<Mutex<HashMap<String, Arc<Mutex<Map<String, Value>>>>>>;

static ZIP_TASKS: TaskMap = LazyLock::new(|| Mutex::new(HashMap::new()));
static GIT_TASKS: TaskMap = LazyLock::new(|| Mutex::new(HashMap::new()));
static TASK_SEQ: AtomicU64 = AtomicU64::new(0);

fn prune_tasks_in(map: &Mutex<HashMap<String, Arc<Mutex<Map<String, Value>>>>>) {
    let cutoff = now_ms() - 3600_000;
    let mut m = map.lock().unwrap();
    m.retain(|_, t| {
        let g = t.lock().unwrap();
        match g.get("finishedAt").and_then(|v| v.as_i64()) {
            Some(f) => f >= cutoff,
            None => true,
        }
    });
}

fn prune_import_tasks() {
    prune_tasks_in(&ZIP_TASKS);
    prune_tasks_in(&GIT_TASKS);
}

fn task_snapshot(g: &Map<String, Value>) -> Value {
    Value::Object(g.clone())
}

fn find_task(
    map: &Mutex<HashMap<String, Arc<Mutex<Map<String, Value>>>>>,
    id: &str,
) -> Option<Value> {
    let m = map.lock().unwrap();
    let t = m.get(id)?.clone();
    drop(m);
    let g = t.lock().unwrap();
    Some(task_snapshot(&g))
}

fn set_task(t: &Arc<Mutex<Map<String, Value>>>, key: &str, val: Value) {
    let mut g = t.lock().unwrap();
    g.insert(key.to_string(), val);
}

fn url_zip_name(url: &str) -> String {
    let no_q = url.split('?').next().unwrap_or("");
    let last = no_q.split('/').last().unwrap_or("");
    if last.is_empty() {
        "tool.zip".to_string()
    } else {
        last.to_string()
    }
}

fn find_subbytes(buf: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from > buf.len() || buf.len() - from < needle.len() {
        return None;
    }
    let mut i = from;
    while i + needle.len() <= buf.len() {
        if &buf[i..i + needle.len()] == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// 解包 multipart 包裹的响应(个别代理把下载内容包成 form-data)
fn unwrap_multipart(buf: Vec<u8>) -> Vec<u8> {
    let head_len = buf.len().min(300);
    let head = String::from_utf8_lossy(&buf[..head_len]).to_string();
    if head.contains("Content-Disposition: form-data") && head.contains("filename=") {
        if let Some(sep) = find_subbytes(&buf, b"\r\n\r\n", 0) {
            if sep > 0 {
                let end = find_subbytes(&buf, b"\r\n------", sep + 4);
                return match end {
                    Some(e) => buf[sep + 4..e].to_vec(),
                    None => buf[sep + 4..].to_vec(),
                };
            }
        }
    }
    buf
}

fn create_zip_import_task(url: String, confirm: bool) -> String {
    prune_import_tasks();
    let id = format!("imp-{}-{}", base36(now_ms() as u64), TASK_SEQ.fetch_add(1, Ordering::SeqCst));
    let mut m = Map::new();
    m.insert("id".into(), Value::String(id.clone()));
    m.insert("status".into(), Value::String("queued".into()));
    m.insert("message".into(), Value::String("排队中".into()));
    m.insert("progress".into(), json!(0));
    m.insert("downloaded".into(), json!(0));
    m.insert("createdAt".into(), json!(now_ms()));
    let task = Arc::new(Mutex::new(m));
    ZIP_TASKS.lock().unwrap().insert(id.clone(), task.clone());
    let name = url_zip_name(&url);
    tokio::spawn(async move {
        set_task(&task, "status", Value::String("downloading".into()));
        set_task(&task, "message", Value::String(format!("正在下载 {}…", name)));
        set_task(&task, "progress", json!(5));
        let dl = download_outbound(&url).await;
        let buf = match dl {
            Ok((_, b, _)) => unwrap_multipart(b),
            Err(e) => {
                set_task(&task, "status", Value::String("error".into()));
                set_task(&task, "message", Value::String(if e.message.is_empty() { "导入失败".into() } else { e.message }));
                set_task(&task, "finishedAt", json!(now_ms()));
                return;
            }
        };
        set_task(&task, "status", Value::String("extracting".into()));
        set_task(&task, "message", Value::String("解压并创建工具…".into()));
        set_task(&task, "progress", json!(55));
        let (_, body) = deploy_from_zip(&buf, &name, confirm).await;
        let ok = body.get("ok").map(truthy).unwrap_or(false);
        if !ok {
            if body.get("needConfirm").map(truthy).unwrap_or(false) {
                set_task(&task, "result", body.clone());
            }
            let msg = body
                .get("error")
                .map(|v| js_string(v))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "导入失败".to_string());
            set_task(&task, "status", Value::String("error".into()));
            set_task(&task, "message", Value::String(msg));
            set_task(&task, "finishedAt", json!(now_ms()));
            return;
        }
        set_task(&task, "status", Value::String("done".into()));
        set_task(&task, "message", Value::String("完成".into()));
        set_task(&task, "progress", json!(100));
        set_task(
            &task,
            "result",
            json!({
                "ok": true,
                "created": body.get("created").map(truthy).unwrap_or(false),
                "tool": body.get("tool").cloned().unwrap_or(Value::Null),
            }),
        );
        set_task(&task, "finishedAt", json!(now_ms()));
    });
    id
}

fn create_git_import_task(url: String, id: String, branch: String) -> String {
    prune_import_tasks();
    let task_id = format!("git-{}-{}", base36(now_ms() as u64), TASK_SEQ.fetch_add(1, Ordering::SeqCst));
    let mut m = Map::new();
    m.insert("id".into(), Value::String(task_id.clone()));
    m.insert("status".into(), Value::String("cloning".into()));
    m.insert("message".into(), Value::String("克隆仓库…".into()));
    m.insert("progress".into(), json!(10));
    m.insert("createdAt".into(), json!(now_ms()));
    let task = Arc::new(Mutex::new(m));
    GIT_TASKS.lock().unwrap().insert(task_id.clone(), task.clone());
    tokio::spawn(async move {
        let br = if branch.trim().is_empty() { None } else { Some(branch.as_str()) };
        match import_from_git(&url, &id, br).await {
            Ok(r) => {
                set_task(&task, "status", Value::String("starting".into()));
                set_task(&task, "message", Value::String("启动工具…".into()));
                set_task(&task, "progress", json!(70));
                let t = get_tool(&r.id).unwrap_or(r.tool);
                set_task(&task, "status", Value::String("done".into()));
                set_task(&task, "message", Value::String("完成".into()));
                set_task(&task, "progress", json!(100));
                set_task(
                    &task,
                    "result",
                    json!({"ok": true, "created": true, "tool": public_tool(&t)}),
                );
            }
            Err(e) => {
                set_task(&task, "status", Value::String("error".into()));
                set_task(
                    &task,
                    "message",
                    Value::String(if e.message.is_empty() { "导入失败".into() } else { e.message }),
                );
            }
        }
        set_task(&task, "finishedAt", json!(now_ms()));
    });
    task_id
}

// ---------------- UI 排序偏好 ----------------
const UI_ORDER_MAX_BYTES: usize = 64 * 1024;
static UI_ID_RE: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[a-z0-9-]+$").unwrap());

fn normalize_ui_order(raw: &Value) -> Value {
    let r = raw.as_object();
    let mut group_order: Vec<Value> = Vec::new();
    if let Some(arr) = r.and_then(|o| o.get("groupOrder")).and_then(|v| v.as_array()) {
        for g in arr {
            if let Some(s) = g.as_str() {
                if !s.is_empty() && s.len() <= 64 {
                    group_order.push(Value::String(s.to_string()));
                }
            }
        }
    }
    let mut tool_order = Map::new();
    if let Some(to) = r.and_then(|o| o.get("toolOrder")).and_then(|v| v.as_object()) {
        for (g, ids) in to {
            if g.len() > 64 {
                continue;
            }
            let Some(arr) = ids.as_array() else { continue };
            let clean: Vec<Value> = arr
                .iter()
                .filter_map(|id| id.as_str())
                .filter(|id| UI_ID_RE.is_match(id))
                .map(|id| Value::String(id.to_string()))
                .collect();
            if !clean.is_empty() {
                tool_order.insert(g.clone(), Value::Array(clean));
            }
        }
    }
    let mut out = Map::new();
    out.insert("groupOrder".into(), Value::Array(group_order));
    out.insert("toolOrder".into(), Value::Object(tool_order));
    Value::Object(out)
}

fn ui_order_file() -> PathBuf {
    data_dir().join("ui-order.json")
}

fn load_ui_order() -> Value {
    match read_json_file(&ui_order_file()) {
        Some(v) => normalize_ui_order(&v),
        None => json!({"groupOrder": [], "toolOrder": {}}),
    }
}

fn save_ui_order(order: &Value) -> Result<Value, String> {
    let norm = normalize_ui_order(order);
    let text = serde_json::to_string(&norm).map_err(err_msg)?;
    if text.len() > UI_ORDER_MAX_BYTES {
        return Err("排序数据过大(>64KB)".to_string());
    }
    let _ = std::fs::create_dir_all(data_dir());
    std::fs::write(ui_order_file(), text.as_bytes()).map_err(err_msg)?;
    Ok(norm)
}

// ---------------- 静态资源/首页 ----------------
fn serve_index() -> Resp {
    let f = config::public_dir().join("index.html");
    let text = std::fs::read(&f)
        .unwrap_or_else(|_| "<h1>public/index.html 缺失</h1>".as_bytes().to_vec());
    bytes_response(200, "text/html; charset=utf-8", Some("no-store"), text)
}

fn route_count() -> usize {
    let mut base = 22usize; // 主干:proxy2+crud8+logs1+prefix1+settings2+static6+uiOrder2
    if module_on("import") {
        base += 3;
    }
    if module_on("backup") {
        base += 8;
    }
    if module_on("webdav") {
        base += 5;
    }
    if module_on("auth") {
        base += 2;
    }
    if module_on("storage") {
        base += 4;
    }
    if module_on("capabilities") {
        base += 9;
    }
    if module_on("ai") {
        base += 7;
    }
    base
}

fn error_status_ai(e: &AppError) -> u16 {
    if e.status != 0 {
        e.status
    } else if let Some(c) = &e.code {
        let re = regex::Regex::new(r"^E[A-Z0-9_]+$").unwrap();
        if re.is_match(c) {
            500
        } else {
            400
        }
    } else {
        400
    }
}

fn build_openapi(base: &str) -> Value {
    let base = if base.is_empty() { "http://localhost:8080" } else { base };
    let mut paths = Map::new();
    paths.insert(
        "/api/ai/tools".into(),
        json!({"get": {
            "summary": "列出 AI 可调用的工具及其 JSON Schema",
            "responses": {"200": {"description": "工具清单"}, "401": {"description": "未授权"}}
        }}),
    );
    paths.insert(
        "/api/ai/openapi.json".into(),
        json!({"get": {"summary": "本 OpenAPI 文档", "responses": {"200": {"description": "OpenAPI 3.1"}}}}),
    );
    for def in list_ai_tool_schemas() {
        let name = def.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let desc = def.get("description").cloned().unwrap_or(Value::Null);
        let schema = def.get("inputSchema").cloned().unwrap_or(Value::Null);
        paths.insert(
            format!("/api/ai/tools/{}/call", name),
            json!({"post": {
                "summary": desc,
                "requestBody": {"required": true, "content": {"application/json": {"schema": schema}}},
                "responses": {
                    "200": {"description": "工具执行成功：{ ok:true, result }"},
                    "400": {"description": "参数校验失败或业务失败：{ ok:false, error }"},
                    "401": {"description": "未授权"},
                    "403": {"description": "只读令牌调用写工具"},
                    "404": {"description": "工具或文件不存在"},
                    "409": {"description": "冲突（如工具已存在/版本回退）"},
                    "500": {"description": "服务端/磁盘 IO 错误"}
                }
            }}),
        );
    }
    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "tools-center AI 接口",
            "version": "1.0.0",
            "description": "外部 AI 调用 tools-center 部署/更新/管理展示网页与 app 工具。MCP 入口：POST /mcp（Streamable HTTP，双时代：legacy initialize + modern 2026-07-28 / server/discover）。"
        },
        "servers": [{"url": base}],
        "components": {"securitySchemes": {"bearerAuth": {"type": "http", "scheme": "bearer", "bearerFormat": "tc_ai_*"}}},
        "security": [{"bearerAuth": []}],
        "paths": Value::Object(paths),
    })
}

fn ai_auth(headers: &HeaderMap) -> Result<crate::ai::tokens::AiToken, Resp> {
    match verify_token(&bearer_from_headers(headers)) {
        Some(t) => Ok(t),
        None => Err(json_response_with_headers(
            401,
            &json!({"ok": false, "error": "unauthorized: 需要 Authorization: Bearer <AI 令牌>"}),
            &[("WWW-Authenticate", "Bearer")],
        )),
    }
}

fn cap_error(e: &AppError) -> Resp {
    let status = if e.status != 0 { e.status } else { 400 };
    let mut m = Map::new();
    m.insert("ok".into(), Value::Bool(false));
    m.insert("error".into(), Value::String(if e.message.is_empty() { e.to_string() } else { e.message.clone() }));
    if let Some(c) = &e.code {
        m.insert("code".into(), Value::String(c.clone()));
    }
    json_response(status, &Value::Object(m))
}

fn restore_error_body(e: &AppError, always_rolled_back: bool) -> Value {
    let mut m = Map::new();
    m.insert("ok".into(), Value::Bool(false));
    m.insert("error".into(), Value::String(e.message.clone()));
    if always_rolled_back {
        m.insert(
            "rolledBack".into(),
            Value::Bool(e.extra.get("rolledBack").map(truthy).unwrap_or(false)),
        );
    } else if let Some(v) = e.extra.get("rolledBack") {
        m.insert("rolledBack".into(), Value::Bool(truthy(v)));
    }
    if let Some(v) = e.extra.get("rollbackHealthy") {
        m.insert("rollbackHealthy".into(), Value::Bool(truthy(v)));
    }
    if let Some(v) = e.extra.get("rollbackError") {
        if truthy(v) {
            m.insert("rollbackError".into(), Value::String(js_string(v)));
        }
    }
    if e.extra.get("manualInterventionRequired").map(truthy).unwrap_or(false) {
        m.insert("manualInterventionRequired".into(), Value::Bool(true));
    }
    Value::Object(m)
}

fn origin_of(u: &str) -> String {
    match url::Url::parse(u) {
        Ok(parsed) => parsed.origin().ascii_serialization(),
        Err(_) => String::new(),
    }
}

fn mcp_origin_allowed(headers: &HeaderMap) -> bool {
    let origin = header_str(headers, "origin");
    if origin.is_empty() {
        return true;
    }
    let mut allowed: Vec<String> = Vec::new();
    let xfh = header_str(headers, "x-forwarded-host");
    let host_raw = if !xfh.is_empty() { xfh } else { header_str(headers, "host") };
    if !host_raw.is_empty() {
        let proto = {
            let p = header_str(headers, "x-forwarded-proto");
            if p.is_empty() { "http".to_string() } else { p }
        };
        let host = host_raw.split(',').next().unwrap_or("").trim();
        let o = origin_of(&format!("{}://{}", proto, host));
        if !o.is_empty() && o != "null" {
            allowed.push(o);
        }
    }
    let cfg = get_public_base_url();
    if !cfg.is_empty() {
        let o = origin_of(&cfg);
        if !o.is_empty() && o != "null" {
            allowed.push(o);
        }
    }
    allowed.iter().any(|a| *a == origin)
}

// ---------------- 主入口 ----------------
pub async fn handle(req: Request<Incoming>) -> Resp {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = parse_query(req.uri().query());
    let search = req.uri().query().map(|q| format!("?{}", q)).unwrap_or_default();
    let headers = req.headers().clone();

    // 1. toolsProxy(主干)
    if path.starts_with("/tool/") && !path["/tool/".len()..].contains('/') && path.len() > "/tool/".len() {
        let mut resp = empty_response(301);
        if let Ok(v) = HeaderValue::from_str(&format!("{}/{}", path, search)) {
            resp.headers_mut().insert(LOCATION, v);
        }
        return resp;
    }
    if path == "/tool" || path.starts_with("/tool/") {
        return proxy::tool_proxy(req).await;
    }

    // 2. toolsCrud(主干)
    if method == Method::GET && path == "/api/tools" {
        refresh_tools();
        let tools: Vec<Value> = list_tools().iter().map(public_tool).collect();
        return json_response(200, &json!({"ok": true, "tools": tools}));
    }
    if method == Method::POST && path == "/api/tools" {
        let spec = match read_json(req).await {
            Ok(v) => v,
            Err(m) => return json_response(400, &json!({"ok": false, "error": m})),
        };
        if let Err(r) = require_admin(&headers, Some(&spec)) {
            return r;
        }
        return match create_tool(&spec) {
            Ok(t) => {
                manager::reconcile(&t.id).await;
                let cur = get_tool(&t.id).unwrap_or(t);
                json_response(201, &json!({"ok": true, "tool": public_tool(&cur)}))
            }
            Err(e) => json_response(400, &json!({"ok": false, "error": e})),
        };
    }
    if method == Method::DELETE && path == "/api/tools" {
        let bytes = read_body(req).await.unwrap_or_default();
        let b = parse_json_body_lenient(&bytes);
        let id = b.get("id").map(js_string).unwrap_or_default();
        if let Err(r) = require_admin(&headers, Some(&b)) {
            return r;
        }
        if id.is_empty() {
            return json_response(400, &json!({"ok": false, "error": "缺少 id"}));
        }
        return match delete_tool_safe(&id, None, None).await {
            Ok(r) => json_response(
                200,
                &json!({
                    "ok": true,
                    "removed": id,
                    "dirKept": r.get("dirKept").map(truthy).unwrap_or(false),
                    "ghost": r.get("ghost").map(truthy).unwrap_or(false),
                    "backup": r.get("backup").cloned().unwrap_or(Value::Null),
                }),
            ),
            Err(e) => json_response(400, &json!({"ok": false, "error": e.message})),
        };
    }
    if method == Method::POST && path == "/api/tools/validate" {
        let raw = match read_json(req).await {
            Ok(v) => v,
            Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
        };
        let target = raw.get("manifest").cloned().unwrap_or(raw);
        let r = validate_manifest(&target);
        let ok = r.get("ok").map(truthy).unwrap_or(false);
        return json_response(if ok { 200 } else { 400 }, &r);
    }
    if method == Method::GET && path == "/api/favicon" {
        if let Err(r) = require_admin(&headers, None) {
            return r;
        }
        let target = query.get("url").cloned().unwrap_or_default();
        if !(target.starts_with("http://") || target.starts_with("https://")) {
            return json_response(400, &json!({"ok": false, "error": "需要 http(s):// 目标地址"}));
        }
        let icon = fetch_favicon_url(&target).await;
        return json_response(
            200,
            &json!({"ok": true, "icon": icon.map(Value::String).unwrap_or(Value::Null)}),
        );
    }
    if method == Method::POST && path == "/api/reload" {
        if let Err(r) = require_admin(&headers, None) {
            return r;
        }
        scan_tools();
        let rs = manager::reconcile_all().await;
        let unhealthy = rs.iter().filter(|(_, r)| !r.healthy && !r.paused).count();
        return json_response(
            200,
            &json!({"ok": true, "total": list_tools().len(), "unhealthy": unhealthy}),
        );
    }
    if method == Method::POST && path == "/api/tools/restore" {
        let b = match read_json(req).await {
            Ok(v) => v,
            Err(m) => return json_response(400, &json!({"ok": false, "error": m})),
        };
        if let Err(r) = require_admin(&headers, Some(&b)) {
            return r;
        }
        let id = match b.get("id") {
            Some(v) if truthy(v) => js_string(v),
            _ => String::new(),
        };
        if id.is_empty() {
            return json_response(400, &json!({"ok": false, "error": "缺少 id"}));
        }
        restore_tool(&id);
        scan_tools();
        manager::reconcile_all().await;
        return json_response(200, &json!({"ok": true, "restored": id}));
    }
    if method == Method::POST && path == "/api/tools/meta" {
        let b = match read_json(req).await {
            Ok(v) => v,
            Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
        };
        if let Err(r) = require_admin(&headers, Some(&b)) {
            return r;
        }
        let id = b.get("id").map(js_string).unwrap_or_default();
        if id.is_empty() {
            return json_response(400, &json!({"ok": false, "error": "缺少 id"}));
        }
        return match update_tool_meta(&id, &b) {
            Ok(t) => {
                let _ = manager::reconcile_all().await;
                json_response(200, &json!({"ok": true, "tool": public_tool(&t)}))
            }
            Err(e) => json_response(400, &json!({"ok": false, "error": e})),
        };
    }

    // 3. toolsFiles + toolsImport(module: import)
    if module_on("import") {
        if method == Method::POST && path == "/api/files" {
            let ct = header_str(&headers, "content-type");
            if !ct.contains("multipart/form-data") {
                return json_response(410, &json!({
                    "ok": false,
                    "error": "/api/files 已停用直写模式；请通过 AI update_tool_files 更新文件，或上传含 tool.json 的 zip 自动部署"
                }));
            }
            let bytes = match read_body(req).await {
                Ok(b) => b,
                Err(e) => return json_response(400, &json!({"ok": false, "error": e.message})),
            };
            let mp = match parse_multipart(&bytes, &ct) {
                Ok(v) => v,
                Err(e) => return json_response(400, &json!({"ok": false, "error": e})),
            };
            let fields_val = Value::Object(
                mp.fields
                    .iter()
                    .map(|(k, v)| (k.clone(), Value::String(v.clone())))
                    .collect(),
            );
            if let Err(r) = require_admin(&headers, Some(&fields_val)) {
                return r;
            }
            if mp.fields.get("path").map(|s| !s.is_empty()).unwrap_or(false) {
                return json_response(410, &json!({
                    "ok": false,
                    "error": "/api/files 不再支持按 path 直写；请使用 AI update_tool_files 或上传含 tool.json 的 zip 自动部署"
                }));
            }
            let Some(f) = mp.files.first() else {
                return json_response(400, &json!({"ok": false, "error": "缺少 file"}));
            };
            let fname = f.filename.clone().unwrap_or_default();
            if fname.is_empty() || !fname.to_lowercase().ends_with(".zip") {
                return json_response(400, &json!({
                    "ok": false,
                    "error": "需上传 .zip 包(zip 内含 tool.json/manifest.json 自动创建/更新工具)"
                }));
            }
            let confirm = matches!(mp.fields.get("confirm").map(|s| s.as_str()), Some("1") | Some("true"));
            let (code, body) = deploy_from_zip(&f.data, &fname, confirm).await;
            return json_response(code, &body);
        }
        if method == Method::POST && path == "/api/tools/import" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let url = b.get("url").filter(|v| truthy(v)).map(js_string).unwrap_or_default();
            if url.is_empty() {
                return json_response(400, &json!({"ok": false, "error": "缺少 url"}));
            }
            let re_zip = regex::RegexBuilder::new(r"\.zip($|\?)").case_insensitive(true).build().unwrap();
            let task_id = if re_zip.is_match(&url) {
                let confirm = b.get("confirm").map(truthy).unwrap_or(false);
                create_zip_import_task(url, confirm)
            } else {
                let id = b.get("id").map(js_string).unwrap_or_default();
                let branch = b.get("branch").map(js_string).unwrap_or_default();
                create_git_import_task(url, id, branch)
            };
            return json_response(202, &json!({"ok": true, "taskId": task_id}));
        }
        if path.starts_with("/api/tools/import/status/") {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            let tid = decode_seg(path.split('/').last().unwrap_or(""));
            prune_import_tasks();
            let t = find_task(&ZIP_TASKS, &tid).or_else(|| find_task(&GIT_TASKS, &tid));
            return match t {
                Some(v) => json_response(200, &v),
                None => json_response(404, &json!({"ok": false, "error": "任务不存在或已过期"})),
            };
        }
    }

    // 4. logs(主干,任意方法)
    if path.starts_with("/api/logs/") {
        if let Err(r) = require_admin(&headers, None) {
            return r;
        }
        let parts: Vec<&str> = path.split('/').collect();
        let id = decode_seg(parts.get(3).copied().unwrap_or(""));
        let Some(t) = get_tool(&id) else {
            return json_response(404, &json!({"ok": false, "error": "not found"}));
        };
        if t.type_ != "app" {
            return json_response(400, &json!({"ok": false, "error": "只有 app 型工具才有进程日志"}));
        }
        let raw = query.get("lines").cloned().unwrap_or_else(|| "200".to_string());
        let n = parse_js_int(&raw).unwrap_or(0);
        let lines_n: i64 = if n == 0 {
            200
        } else if n < 0 {
            std::cmp::min(-n, 1000)
        } else {
            std::cmp::min(n, 1000)
        };
        let lines = read_log(&id, lines_n as usize);
        return json_response(200, &json!({"ok": true, "id": id, "lines": lines}));
    }

    // 5. backup(module: backup)
    if module_on("backup") {
        if method == Method::POST && path == "/api/backup" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            return match backup::local_backup() {
                Ok(b) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(true));
                    m.insert("ts".into(), Value::String(b.ts));
                    m.insert("dir".into(), Value::String(b.dir.to_string_lossy().to_string()));
                    m.insert("tools".into(), json!(b.tools));
                    json_response(200, &Value::Object(m))
                }
                Err(e) => json_response(500, &json!({"ok": false, "error": e})),
            };
        }
        if method == Method::GET && path == "/api/backup" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            return json_response(200, &json!({"ok": true, "backups": backup::list_backups()}));
        }
        if method == Method::POST && path == "/api/restore" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let bname = b.get("backup").filter(|v| truthy(v)).map(js_string).unwrap_or_default();
            if bname.is_empty() {
                return json_response(400, &json!({"ok": false, "error": "缺少 backup(备份目录名)"}));
            }
            return match backup::local_restore(&bname).await {
                Ok(r) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(true));
                    m.insert("restored".into(), json!(r.restored));
                    m.insert(
                        "snapshot".into(),
                        r.snapshot
                            .map(|s| Value::String(s.to_string()))
                            .unwrap_or(Value::Null),
                    );
                    json_response(200, &Value::Object(m))
                }
                Err(e) => {
                    let status = if e.status != 0 { e.status } else { 500 };
                    json_response(status, &restore_error_body(&e, false))
                }
            };
        }
        if method == Method::POST && path == "/api/tools/backup" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            return match toolbackup::backup_tools() {
                Ok(v) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(true));
                    if let Value::Object(o) = v {
                        for (k, val) in o {
                            m.insert(k, val);
                        }
                    }
                    json_response(200, &Value::Object(m))
                }
                Err(e) => json_response(500, &json!({"ok": false, "error": e})),
            };
        }
        if method == Method::GET && path == "/api/tools/backup" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            return json_response(200, &json!({"ok": true, "backups": toolbackup::list_tool_backups()}));
        }
        if method == Method::DELETE && path == "/api/tools/backup" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let file = b.get("file").filter(|v| truthy(v)).map(js_string).unwrap_or_default();
            if file.is_empty() {
                return json_response(400, &json!({"ok": false, "error": "缺少 file(备份文件名)"}));
            }
            return match toolbackup::delete_tool_backup(&file) {
                Ok(v) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(true));
                    if let Value::Object(o) = v {
                        for (k, val) in o {
                            m.insert(k, val);
                        }
                    }
                    json_response(200, &Value::Object(m))
                }
                Err(e) => json_response(400, &json!({"ok": false, "error": e})),
            };
        }
        if method == Method::POST && path == "/api/tools/backup/restore" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let backup_name = b.get("backup").filter(|v| truthy(v)).map(js_string).unwrap_or_default();
            if backup_name.is_empty() {
                return json_response(400, &json!({"ok": false, "error": "缺少 backup(备份文件名)"}));
            }
            let ids: Vec<String> = match b.get("tools") {
                Some(Value::Array(arr)) => arr.iter().map(js_string).collect(),
                _ => Vec::new(),
            };
            return match toolbackup::restore_from_zip(&backup_name, &ids).await {
                Ok(v) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(true));
                    if let Value::Object(o) = v {
                        for (k, val) in o {
                            m.insert(k, val);
                        }
                    }
                    json_response(200, &Value::Object(m))
                }
                Err(e) => {
                    let status = if e.status != 0 { e.status } else { 400 };
                    json_response(status, &restore_error_body(&e, true))
                }
            };
        }
        if method == Method::GET && path == "/api/tools/backup/download" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            let name = query.get("file").cloned().unwrap_or_default();
            if name.is_empty() || !name.starts_with("tools-") || !name.ends_with(".zip") {
                return json_response(400, &json!({"ok": false, "error": "非法备份文件名"}));
            }
            let base = std::path::Path::new(&name)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            let f = data_dir().join("backups").join(base);
            if !f.exists() {
                return json_response(404, &json!({"ok": false, "error": "备份不存在"}));
            }
            return match std::fs::read(&f) {
                Ok(buf) => {
                    let mut resp = bytes_response(200, "application/zip", None, buf);
                    if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename=\"{}\"", name)) {
                        resp.headers_mut().insert(http::header::CONTENT_DISPOSITION, v);
                    }
                    resp
                }
                Err(e) => json_response(500, &json!({"ok": false, "error": e.to_string()})),
            };
        }
    }

    // 6. toolsPrefix(主干,任意方法)
    if path.starts_with("/api/tools/") {
        let parts: Vec<&str> = path.split('/').collect();
        let id = decode_seg(parts.get(3).copied().unwrap_or(""));
        let action = parts.get(4).copied().unwrap_or("");
        let is_ctrl_action = action == "restart" || action == "pause" || action == "resume";
        let is_control = is_ctrl_action && method == Method::POST;
        if is_control {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
        }
        let Some(t) = get_tool(&id) else {
            return json_response(404, &json!({"ok": false, "error": "tool not found"}));
        };
        if action == "restart" && method == Method::POST {
            if t.type_ != "app" {
                return json_response(400, &json!({"ok": false, "error": "只有 app 型工具支持重启"}));
            }
            let cur = get_tool(&t.id).unwrap_or(t);
            let cur_id = cur.id.clone();
            let r = manager::restart(&cur_id, Some(cur)).await;
            return json_response(
                200,
                &json!({"ok": true, "healthy": r.healthy, "status": r.status, "paused": r.paused}),
            );
        }
        if (action == "pause" || action == "resume") && method == Method::POST {
            if t.type_ != "app" {
                return json_response(400, &json!({"ok": false, "error": "只有 app 型工具支持暂停/恢复"}));
            }
            let paused = action == "pause";
            set_paused(&t.id, paused);
            scan_tools();
            let r = match get_tool(&t.id) {
                Some(nt) => manager::reconcile(&nt.id).await,
                None => None,
            };
            let healthy = r.as_ref().map(|x| x.healthy).unwrap_or(false);
            let status = r.as_ref().map(|x| x.status.clone()).unwrap_or_else(|| "stopped".to_string());
            return json_response(
                200,
                &json!({"ok": true, "paused": paused, "id": t.id, "healthy": healthy, "status": status}),
            );
        }
        return json_response(200, &json!({"ok": true, "tool": public_tool(&t)}));
    }

    // 7. webdav(module: webdav)
    if module_on("webdav") {
        if method == Method::GET && path == "/api/webdav" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            let cfg = load_sync_config();
            let configured = cfg.is_some();
            let url = cfg
                .as_ref()
                .and_then(|c| c.get("url").map(js_string))
                .unwrap_or_default();
            return json_response(200, &json!({"ok": true, "configured": configured, "url": url}));
        }
        if method == Method::POST && path == "/api/webdav" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let url = b.get("url").filter(|v| truthy(v)).map(js_string).unwrap_or_default();
            let user = b.get("user").filter(|v| truthy(v)).map(js_string).unwrap_or_default();
            let pass = b.get("pass").filter(|v| truthy(v)).map(js_string).unwrap_or_default();
            if url.is_empty() || user.is_empty() || pass.is_empty() {
                return json_response(400, &json!({"ok": false, "error": "需要 url/user/pass"}));
            }
            let cfg = json!({"url": url, "user": user, "pass": pass});
            if let Err(e) = save_sync_config(&cfg) {
                return json_response(400, &json!({"ok": false, "error": e}));
            }
            return json_response(200, &json!({"ok": true}));
        }
        if method == Method::POST && path == "/api/webdav/test" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            let Some(cfg) = load_sync_config() else {
                return json_response(400, &json!({"ok": false, "error": "未配置 WebDAV"}));
            };
            let url = cfg.get("url").map(js_string).unwrap_or_default();
            let user = cfg.get("user").map(js_string).unwrap_or_default();
            let pass = cfg.get("pass").map(js_string).unwrap_or_default();
            return match test_connection(&url, &user, &pass).await {
                Ok(_) => json_response(200, &json!({"ok": true})),
                Err(e) => json_response(500, &json!({"ok": false, "error": e})),
            };
        }
        if method == Method::POST && path == "/api/webdav/upload" {
            let bytes = read_body(req).await.unwrap_or_default();
            let b = parse_json_body_lenient(&bytes);
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let Some(cfg) = load_sync_config() else {
                return json_response(400, &json!({"ok": false, "error": "未配置 WebDAV"}));
            };
            let bl = backup::list_backups();
            let req_backup = b.get("backup").map(js_string).unwrap_or_default();
            let ts: Option<String> = if !req_backup.is_empty() && bl.contains(&req_backup) {
                Some(req_backup)
            } else {
                bl.last().cloned()
            };
            let res = if let Some(ts) = ts {
                backup::webdav_upload(&cfg, &backup::backups_root().join(ts)).await
            } else {
                match backup::local_backup() {
                    Ok(nb) => backup::webdav_upload(&cfg, &nb.dir).await,
                    Err(e) => Err(AppError::new(500, e)),
                }
            };
            return match res {
                Ok(v) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(true));
                    if let Value::Object(o) = v {
                        for (k, val) in o {
                            m.insert(k, val);
                        }
                    }
                    json_response(200, &Value::Object(m))
                }
                Err(e) => json_response(500, &json!({"ok": false, "error": e.message})),
            };
        }
        if method == Method::POST && path == "/api/webdav/download" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(m) => return json_response(500, &json!({"ok": false, "error": m})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let Some(cfg) = load_sync_config() else {
                return json_response(400, &json!({"ok": false, "error": "未配置 WebDAV"}));
            };
            let ts = b.get("ts").filter(|v| truthy(v)).cloned().unwrap_or(Value::Null);
            if ts.is_null() {
                return json_response(400, &json!({"ok": false, "error": "缺少 ts(云端备份时间戳)"}));
            }
            return match backup::webdav_download(&cfg, &ts).await {
                Ok(v) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(true));
                    if let Value::Object(o) = v {
                        for (k, val) in o {
                            m.insert(k, val);
                        }
                    }
                    json_response(200, &Value::Object(m))
                }
                Err(e) => json_response(500, &json!({"ok": false, "error": e.message})),
            };
        }
    }

    // 8. admin auth(module: auth)
    if module_on("auth") {
        if path == "/api/admin/pass" {
            if method == Method::GET {
                return json_response(200, &json!({"ok": true, "set": load_admin_pass().is_some()}));
            }
            if method == Method::POST {
                let b = match read_json(req).await {
                    Ok(v) => v,
                    Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
                };
                let old_pass = b.get("oldPass").map(|v| js_string_or_empty(Some(v))).unwrap_or_default();
                if load_admin_pass().is_some() && !check_pass(&old_pass) {
                    return json_response(403, &json!({"ok": false, "error": "旧密码错误"}));
                }
                let pass = b.get("pass").map(|v| js_string_or_empty(Some(v))).unwrap_or_default();
                save_admin_pass(&pass);
                return json_response(200, &json!({"ok": true}));
            }
            return json_response(404, &json!({"ok": false, "error": "not found"}));
        }
        if method == Method::POST && path == "/api/admin/pass/change" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            let old_pass = b.get("oldPass").map(|v| js_string_or_empty(Some(v))).unwrap_or_default();
            let new_pass = b.get("newPass").map(|v| js_string_or_empty(Some(v))).unwrap_or_default();
            let r = change_admin_pass(&old_pass, &new_pass);
            if r.ok {
                return json_response(200, &json!({"ok": true}));
            }
            return json_response(
                400,
                &json!({"ok": false, "error": r.error.unwrap_or_else(|| "修改失败".to_string())}),
            );
        }
    }

    // 9. settings(主干)
    if method == Method::GET && path == "/api/public-config" {
        return json_response(
            200,
            &json!({
                "ok": true,
                "modules": modules_json(),
                "publicBaseUrl": get_public_base_url(),
            }),
        );
    }
    if path == "/api/admin/settings" {
        if method == Method::GET {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            return json_response(
                200,
                &json!({
                    "ok": true,
                    "modules": modules_json(),
                    "info": module_info(),
                    "publicBaseUrl": get_public_base_url(),
                }),
            );
        }
        if method == Method::PUT || method == Method::POST {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let mut pbu = get_public_base_url();
            if let Some(v) = b.get("publicBaseUrl") {
                if !v.is_null() {
                    pbu = match set_public_base_url(v) {
                        Ok(v) => v,
                        Err(e) => return json_response(400, &json!({"ok": false, "error": e})),
                    };
                }
            }
            let mods = match b.get("modules") {
                Some(v) if v.is_object() => v.clone(),
                _ => Value::Object(Map::new()),
            };
            let next = set_modules(Some(&mods));
            let total = route_count();
            return json_response(
                200,
                &json!({
                    "ok": true,
                    "modules": modules_map_json(&next),
                    "publicBaseUrl": pbu,
                    "note": "已保存并即时生效",
                    "total": total,
                }),
            );
        }
        return json_response(404, &json!({"ok": false, "error": "not found"}));
    }

    // 10. disk(module: storage)
    if module_on("storage") {
        if method == Method::GET && path == "/api/admin/disk" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            return json_response(200, &json!({"ok": true, "items": scan_disk()}));
        }
        if method == Method::POST && path == "/api/admin/disk/clean" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let dirs: Vec<Value> = match b.get("dirs") {
                Some(Value::Array(arr)) if !arr.is_empty() => arr.clone(),
                _ => return json_response(400, &json!({"ok": false, "error": "缺少 dirs(要清理的目录列表)"})),
            };
            let backup_info = toolbackup::backup_tools().ok();
            let results = clean_with_stop(&dirs).await;
            let mut resp = Map::new();
            resp.insert("ok".into(), Value::Bool(true));
            resp.insert("results".into(), Value::Array(results));
            if let Some(bk) = backup_info {
                let tools_len = bk.get("tools").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
                resp.insert(
                    "backup".into(),
                    json!({
                        "file": bk.get("file").cloned().unwrap_or(Value::Null),
                        "size": bk.get("size").cloned().unwrap_or(Value::Null),
                        "tools": tools_len,
                    }),
                );
            }
            return json_response(200, &Value::Object(resp));
        }
        if method == Method::POST && path == "/api/admin/disk/clean-data" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let dir = b.get("dir").filter(|v| truthy(v)).map(js_string).unwrap_or_default();
            if dir.is_empty() {
                return json_response(400, &json!({"ok": false, "error": "缺少 dir"}));
            }
            let key = dir.clone();
            let t = get_tool_by_dir(&key).or_else(|| get_tool(&key));
            let was_running = match &t {
                Some(t) => {
                    t.type_ == "app"
                        && manager::status_of(t)
                            .get("status")
                            .and_then(|v| v.as_str())
                            .map(|s| s == "running")
                            .unwrap_or(false)
                }
                None => false,
            };
            if let Some(t) = &t {
                if t.type_ == "app" {
                    manager::stop(&t.id).await;
                }
            }
            let backup_info = toolbackup::backup_tools().ok();
            let r = clean_data_files(&key);
            if was_running {
                if let Some(t) = &t {
                    let cur = get_tool(&t.id).unwrap_or_else(|| t.clone());
                    let cur_id = cur.id.clone();
                    let _ = manager::restart(&cur_id, Some(cur)).await;
                }
            }
            let _ = manager::reconcile_all().await;
            let mut out = r.as_object().cloned().unwrap_or_default();
            out.insert("ok".into(), Value::Bool(true));
            if let Some(bk) = backup_info {
                out.insert(
                    "backup".into(),
                    json!({
                        "file": bk.get("file").cloned().unwrap_or(Value::Null),
                        "size": bk.get("size").cloned().unwrap_or(Value::Null),
                    }),
                );
            }
            return json_response(200, &Value::Object(out));
        }
        if method == Method::POST && path == "/api/admin/disk/restore" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let raw = b.get("id").map(|v| js_string_or_empty(Some(v))).unwrap_or_default();
            if raw.is_empty() {
                return json_response(400, &json!({"ok": false, "error": "缺少 id"}));
            }
            let t = get_tool_by_dir(&raw).or_else(|| get_tool(&raw));
            restore_tool(&raw);
            set_paused(&raw, false);
            if let Some(t) = &t {
                if t.id != raw {
                    restore_tool(&t.id);
                    set_paused(&t.id, false);
                }
            }
            scan_tools();
            let _ = manager::reconcile_all().await;
            let restored = t.map(|x| x.id).unwrap_or(raw);
            return json_response(200, &json!({"ok": true, "restored": restored}));
        }
    }

    // 11. cap(module: capabilities)
    if module_on("capabilities") {
        if method == Method::GET && path == "/api/capabilities" {
            let sources: Vec<Value> = list_all_data_sources()
                .into_iter()
                .map(|e| {
                    json!({
                        "toolId": e.tool_id,
                        "toolName": e.tool_name,
                        "id": e.source.id,
                        "title": e.source.title,
                        "format": e.source.format,
                    })
                })
                .collect();
            return json_response(
                200,
                &json!({
                    "ok": true,
                    "capabilities": capabilities_status(),
                    "aiReadSources": sources,
                }),
            );
        }
        if method == Method::POST
            && path.starts_with("/api/capabilities/")
            && path.ends_with("/ensure")
        {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            let parts: Vec<&str> = path.split('/').collect();
            let name = decode_seg(parts.get(3).copied().unwrap_or(""));
            return match ensure_capability(&name) {
                Ok(info) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(true));
                    if let Value::Object(o) = info {
                        for (k, v) in o {
                            m.insert(k, v);
                        }
                    }
                    json_response(200, &Value::Object(m))
                }
                Err(e) => json_response(400, &json!({"ok": false, "error": e.message})),
            };
        }
        if method == Method::GET && path == "/api/capabilities/runtime/catalog" {
            let rec = match authenticate_runtime_request(&headers) {
                Ok(r) => r,
                Err(e) => return cap_error(&e),
            };
            return match runtime_catalog(&rec).await {
                Ok(out) => json_response(200, &json!({"ok": true, "result": out})),
                Err(e) => cap_error(&e),
            };
        }
        if method == Method::POST && path == "/api/capabilities/runtime/data/read" {
            let rec = match authenticate_runtime_request(&headers) {
                Ok(r) => r,
                Err(e) => return cap_error(&e),
            };
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => {
                    return cap_error(&AppError::new(400, "JSON 解析失败").with_code("invalid_json"))
                }
            };
            return match runtime_read_data(&rec, &b).await {
                Ok(out) => json_response(200, &json!({"ok": true, "result": out})),
                Err(e) => cap_error(&e),
            };
        }
        if method == Method::POST && path == "/api/capabilities/runtime/browser/action" {
            let rec = match authenticate_runtime_request(&headers) {
                Ok(r) => r,
                Err(e) => return cap_error(&e),
            };
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => {
                    return cap_error(&AppError::new(400, "JSON 解析失败").with_code("invalid_json"))
                }
            };
            let base_url = request_base_url(&headers);
            return match runtime_browser_action(&rec, &b, &base_url).await {
                Ok(out) => json_response(200, &json!({"ok": true, "result": out})),
                Err(e) => cap_error(&e),
            };
        }
        if method == Method::GET && path.starts_with("/api/captures/") {
            let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
            if parts.len() != 4 {
                return json_response(404, &json!({"ok": false, "error": "not found"}));
            }
            let subject = decode_seg(parts[2]);
            let file = decode_seg(parts[3]);
            let subj_re = regex::Regex::new(r"^[a-z0-9][a-z0-9-]{0,63}$").unwrap();
            let file_re = regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.png$").unwrap();
            if !subj_re.is_match(&subject) || !file_re.is_match(&file) {
                return json_response(403, &json!({"ok": false, "error": "forbidden"}));
            }
            let base = data_dir().join("captures").join(&subject);
            let full = base.join(&file);
            if !full.starts_with(&base) {
                return json_response(403, &json!({"ok": false, "error": "forbidden"}));
            }
            if !full.is_file() {
                return json_response(404, &json!({"ok": false, "error": "not found"}));
            }
            return match std::fs::read(&full) {
                Ok(buf) => bytes_response(200, "image/png", Some("no-store"), buf),
                Err(_) => json_response(404, &json!({"ok": false, "error": "not found"})),
            };
        }
        if method == Method::GET && path == "/api/admin/capability-grants" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            let grants = list_grants();
            let tools: Vec<Value> = list_tools()
                .iter()
                .filter(|t| t.type_ == "app")
                .map(|t| {
                    let rev = revision_of_tool(t);
                    let eff = effective_browser_scope(t, rev.as_deref());
                    json!({
                        "id": t.id,
                        "name": t.name,
                        "valid": t.valid,
                        "capabilities": t.capabilities,
                        "revision": rev.map(Value::String).unwrap_or(Value::Null),
                        "effectiveBrowserScope": eff,
                    })
                })
                .collect();
            return json_response(200, &json!({"ok": true, "grants": grants, "tools": tools}));
        }
        if method == Method::POST && path == "/api/admin/capability-grants" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let tool_id = b.get("toolId").map(js_string).unwrap_or_default().trim().to_string();
            let scope = b.get("scope").map(js_string).unwrap_or_default().trim().to_string();
            let Some(tool) = get_tool(&tool_id) else {
                return json_response(404, &json!({"ok": false, "error": format!("工具不存在: {}", tool_id)}));
            };
            if tool.type_ != "app" {
                return json_response(400, &json!({"ok": false, "error": "能力授权仅支持 app 型工具"}));
            }
            if !grant_covers_request(&tool, &scope) {
                return json_response(
                    400,
                    &json!({"ok": false, "error": format!("工具未声明 {}，请先在 manifest/deploy_tool 中声明需求", scope)}),
                );
            }
            let Some(current_rev) = revision_of_tool(&tool) else {
                return json_response(400, &json!({"ok": false, "error": "无法计算工具 revision"}));
            };
            if let Some(rev) = b.get("revision") {
                if truthy(rev) && js_string(rev) != current_rev {
                    return json_response(
                        409,
                        &json!({
                            "ok": false,
                            "error": "工具版本已变化，请刷新后重试",
                            "code": "revision_conflict",
                            "currentRevision": current_rev,
                        }),
                    );
                }
            }
            let grant = match grant_scope(&tool_id, &scope, &current_rev, Some("admin")) {
                Ok(g) => g,
                Err(e) => return cap_error(&e),
            };
            revoke_for_tool(&tool_id);
            let mut restarted = false;
            let st = manager::status_of(&tool);
            let status_str = st.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if ["running", "starting", "restarting"].iter().any(|x| status_str.starts_with(x)) {
                let r = manager::restart(&tool.id, Some(tool.clone())).await;
                restarted = r.ok;
            }
            let eff = effective_browser_scope(&tool, Some(&current_rev));
            return json_response(
                200,
                &json!({
                    "ok": true,
                    "grant": grant,
                    "revision": current_rev,
                    "effectiveBrowserScope": eff,
                    "restarted": restarted,
                }),
            );
        }
        if method == Method::POST && path == "/api/admin/capability-grants/revoke" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let tool_id = b.get("toolId").map(js_string).unwrap_or_default().trim().to_string();
            if tool_id.is_empty() {
                return json_response(400, &json!({"ok": false, "error": "缺少 toolId"}));
            }
            let revoked = match b.get("scope") {
                Some(v) if truthy(v) => revoke_scope(&tool_id, &js_string(v)),
                _ => revoke_tool(&tool_id),
            };
            revoke_for_tool(&tool_id);
            let mut restarted = false;
            if let Some(tool) = get_tool(&tool_id) {
                if tool.type_ == "app" {
                    let st = manager::status_of(&tool);
                    let status_str = st.get("status").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    if ["running", "starting", "restarting"].iter().any(|x| status_str.starts_with(x)) {
                        let r = manager::restart(&tool.id, Some(tool.clone())).await;
                        restarted = r.ok;
                    }
                }
            }
            return json_response(
                200,
                &json!({"ok": true, "revoked": revoked, "toolId": tool_id, "restarted": restarted}),
            );
        }
    }

    // 12. ai(module: ai) + mcp(module: ai)
    if module_on("ai") {
        if method == Method::GET && path == "/api/ai/tools" {
            if let Err(r) = ai_auth(&headers) {
                return r;
            }
            return json_response(200, &json!({"ok": true, "tools": list_ai_tool_schemas()}));
        }
        if method == Method::POST
            && path.starts_with("/api/ai/tools/")
            && path.ends_with("/call")
        {
            let token = match ai_auth(&headers) {
                Ok(t) => t,
                Err(r) => return r,
            };
            let parts: Vec<&str> = path.split('/').collect();
            let name = decode_seg(parts.get(4).copied().unwrap_or(""));
            let Some(def) = get_ai_tool(&name) else {
                return json_response(404, &json!({"ok": false, "error": format!("未知工具: {}", name)}));
            };
            if let Err(e) = authorize_ai_invocation(Some(&token), Some(def)) {
                return json_response(error_status_ai(&e), &e.to_json());
            }
            let bytes = match read_body(req).await {
                Ok(b) => b,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            let raw = String::from_utf8_lossy(&bytes).to_string();
            let args: Value = if raw.trim().is_empty() {
                json!({})
            } else {
                match serde_json::from_str::<Value>(&raw) {
                    Ok(v) => v,
                    Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
                }
            };
            if !args.is_object() {
                return json_response(400, &json!({"ok": false, "error": "请求体需为 JSON 对象（工具参数）"}));
            }
            let ctx = AiCtx {
                token: Some(token),
                base_url: request_base_url(&headers),
            };
            return match invoke_ai_tool(&name, &args, &ctx).await {
                Ok(out) => json_response(200, &json!({"ok": true, "result": out.data, "text": out.text})),
                Err(e) => {
                    let mut m = Map::new();
                    m.insert("ok".into(), Value::Bool(false));
                    m.insert("error".into(), Value::String(e.message.clone()));
                    if let Some(v) = e.extra.get("rolledBack") {
                        m.insert("rolledBack".into(), Value::Bool(truthy(v)));
                    }
                    if let Some(v) = e.extra.get("rollbackHealthy") {
                        m.insert("rollbackHealthy".into(), Value::Bool(truthy(v)));
                    }
                    if let Some(v) = e.extra.get("rollbackError") {
                        if truthy(v) {
                            m.insert("rollbackError".into(), Value::String(js_string(v)));
                        }
                    }
                    if e.extra.get("manualInterventionRequired").map(truthy).unwrap_or(false) {
                        m.insert("manualInterventionRequired".into(), Value::Bool(true));
                    }
                    if let Some(c) = &e.code {
                        m.insert("code".into(), Value::String(c.clone()));
                    }
                    if let Some(v) = e.extra.get("currentRevision") {
                        m.insert("currentRevision".into(), Value::String(js_string(v)));
                    }
                    json_response(error_status_ai(&e), &Value::Object(m))
                }
            };
        }
        if method == Method::GET && path == "/api/ai/openapi.json" {
            if let Err(r) = ai_auth(&headers) {
                return r;
            }
            let base = request_base_url(&headers);
            return json_response(200, &build_openapi(&base));
        }
        if method == Method::GET && path == "/api/admin/ai-tokens" {
            if let Err(r) = require_admin(&headers, None) {
                return r;
            }
            return json_response(200, &json!({"ok": true, "tokens": list_tokens()}));
        }
        if method == Method::POST && path == "/api/admin/ai-tokens" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            return match create_token(b.get("name"), b.get("scope")) {
                Ok((token, record)) => json_response(201, &json!({"ok": true, "token": token, "record": record})),
                Err(e) => json_response(400, &json!({"ok": false, "error": e})),
            };
        }
        if method == Method::POST && path == "/api/admin/ai-tokens/revoke" {
            let b = match read_json(req).await {
                Ok(v) => v,
                Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
            };
            if let Err(r) = require_admin(&headers, Some(&b)) {
                return r;
            }
            let id = b.get("id").map(js_string).unwrap_or_default();
            return match revoke_token(&id) {
                Some(record) => json_response(200, &json!({"ok": true, "record": record})),
                None => json_response(404, &json!({"ok": false, "error": "令牌不存在"})),
            };
        }
        if path == "/mcp" {
            if method != Method::POST {
                return json_response_with_headers(
                    405,
                    &json!({"ok": false, "error": "method not allowed（无状态 Streamable HTTP 仅支持 POST /mcp）"}),
                    &[("Allow", "POST")],
                );
            }
            if !mcp_origin_allowed(&headers) {
                return json_response(403, &json!({"ok": false, "error": "origin not allowed"}));
            }
            let token = match verify_token(&bearer_from_headers(&headers)) {
                Some(t) => t,
                None => {
                    return json_response_with_headers(
                        401,
                        &json!({"ok": false, "error": "unauthorized: 需要 Authorization: Bearer <AI 令牌>"}),
                        &[("WWW-Authenticate", "Bearer")],
                    )
                }
            };
            let bytes = match read_body(req).await {
                Ok(b) => b,
                Err(e) => {
                    return json_response(400, &json!({"ok": false, "error": e.message}));
                }
            };
            let text = String::from_utf8_lossy(&bytes).to_string();
            let body: Value = if text.is_empty() {
                Value::Null
            } else {
                match serde_json::from_str::<Value>(&text) {
                    Ok(v) => v,
                    Err(_) => {
                        return json_response(
                            400,
                            &json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "Parse error"}}),
                        )
                    }
                }
            };
            let version_header = header_str(&headers, "mcp-protocol-version").trim().to_string();
            if !version_header.is_empty() && !is_supported_protocol_version(&version_header) {
                return json_response(400, &protocol_version_error(first_message_id(&body), &version_header));
            }
            let ctx = McpCtx {
                token,
                base_url: request_base_url(&headers),
                protocol_version_header: version_header,
            };
            let out = handle_mcp_body(&body, &ctx).await;
            return match out {
                None => {
                    let mut resp = empty_response(202);
                    resp.headers_mut()
                        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
                    resp
                }
                Some(v) => json_response(200, &v),
            };
        }
    }

    // 13. static(主干)
    if method == Method::GET && path == "/api/version" {
        return json_response(200, &json!({"ok": true, "version": APP_VERSION, "name": APP_NAME}));
    }
    if method == Method::GET && path == "/favicon.png" {
        let f = config::public_dir().join("favicon.png");
        return match std::fs::read(&f) {
            Ok(buf) => bytes_response(200, "image/png", Some("public, max-age=86400"), buf),
            Err(_) => json_response(404, &json!({"ok": false, "error": "not found"})),
        };
    }
    if path.starts_with("/js/") {
        let name = decode_seg(&path[4..]);
        let root = config::public_dir().join("js");
        let f = root.join(&name);
        if !f.starts_with(&root) || name.is_empty() {
            return json_response(403, &json!({"ok": false, "error": "forbidden"}));
        }
        if !f.is_file() {
            return json_response(404, &json!({"ok": false, "error": "not found"}));
        }
        let ext = f
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| format!(".{}", s.to_lowercase()))
            .unwrap_or_default();
        let ct = match ext.as_str() {
            ".js" => "application/javascript; charset=utf-8",
            ".css" => "text/css; charset=utf-8",
            ".json" => "application/json; charset=utf-8",
            ".svg" => "image/svg+xml",
            _ => "application/octet-stream",
        };
        return match std::fs::read(&f) {
            Ok(buf) => bytes_response(200, ct, Some("no-store"), buf),
            Err(_) => json_response(404, &json!({"ok": false, "error": "not found"})),
        };
    }
    if path.starts_with('/') && path.ends_with(".html") {
        let name = decode_seg(&path[1..]);
        if name.is_empty() || name.contains('/') || name.contains('\\') {
            return json_response(404, &json!({"ok": false, "error": "not found"}));
        }
        let root = config::public_dir().to_path_buf();
        let f = root.join(&name);
        if !f.starts_with(&root) || !f.is_file() {
            return json_response(404, &json!({"ok": false, "error": "not found"}));
        }
        return match std::fs::read(&f) {
            Ok(buf) => bytes_response(200, "text/html; charset=utf-8", Some("no-store"), buf),
            Err(_) => json_response(404, &json!({"ok": false, "error": "not found"})),
        };
    }
    if path == "/" || path == "/index.html" {
        return serve_index();
    }

    // 14. ui-order(主干)
    if method == Method::GET && path == "/api/ui-order" {
        return json_response(200, &json!({"ok": true, "order": load_ui_order()}));
    }
    if method == Method::POST && path == "/api/ui-order" {
        let b = match read_json(req).await {
            Ok(v) => v,
            Err(_) => return json_response(400, &json!({"ok": false, "error": "JSON 解析失败"})),
        };
        if let Err(r) = require_admin(&headers, Some(&b)) {
            return r;
        }
        let order_val = b.get("order").cloned().unwrap_or_else(|| json!({}));
        return match save_ui_order(&order_val) {
            Ok(order) => json_response(200, &json!({"ok": true, "order": order})),
            Err(e) => json_response(400, &json!({"ok": false, "error": e})),
        };
    }

    json_response(404, &json!({"ok": false, "error": "not found"}))
}

/// 模拟 JS parseInt 前缀整数解析;无数字返回 None
fn parse_js_int(raw: &str) -> Option<i64> {
    let s = raw.trim_start();
    let mut end = 0usize;
    let bytes = s.as_bytes();
    if end < bytes.len() && (bytes[end] == b'+' || bytes[end] == b'-') {
        end += 1;
    }
    let digits_start = end;
    while end < bytes.len() && bytes[end].is_ascii_digit() {
        end += 1;
    }
    if end == digits_start {
        return None;
    }
    s[..end].parse::<i64>().ok()
}

pub fn _unused() {
    let _ = get_i64(&Value::Null, "x");
    let _ = get_str(&Value::Null, "x");
}
