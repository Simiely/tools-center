// ai/tools.rs - AI 工具声明表(唯一来源: tools_schema.json) + 统一执行入口
use crate::ai::catalog::describe_tool_data;
use crate::ai::policy::{authorize_ai_invocation, normalize_ai_scope};
use crate::ai::read::read_tool_data;
use crate::ai::tokens::AiToken;
use crate::audit::append_ai_audit;
use crate::capabilities::broker::platform_screenshot;
use crate::capabilities::catalog::build_capability_catalog;
use crate::deploy::{
    delete_tool_safe, deploy_ai_tool, list_tools_for_ai, read_tool_file, restart_tool_safe, update_tool_files, AiCtx,
};
use crate::error::{AppError, AppResult};
use crate::logger::read_log;
use crate::registry::get_tool;
use crate::util::{iso_now, js_string_or_empty, now_ms, pretty, truthy};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use tokio::sync::Mutex as TokioMutex;

const WRITE_RATE_WINDOW_MS: i64 = 60 * 1000;
const IDEM_TTL_MS: i64 = 10 * 60 * 1000;

static SCHEMAS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str::<Vec<Value>>(include_str!("tools_schema.json")).unwrap_or_default()
});

static WRITE_HITS: LazyLock<Mutex<HashMap<String, Vec<i64>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static IDEM_RESULTS: LazyLock<Mutex<HashMap<String, (i64, InvokeOut)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static IDEM_LOCKS: LazyLock<Mutex<HashMap<String, Arc<TokioMutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 接入规范正文(单一来源: docs/AI接口.md)
pub fn read_guide() -> String {
    let p = crate::config::root().join("docs").join("AI接口.md");
    match std::fs::read_to_string(p) {
        Ok(s) => s,
        Err(_) => "# tools-center AI 接入规范缺失\n请查看仓库 docs/AI接口.md".to_string(),
    }
}

pub fn get_ai_tool(name: &str) -> Option<&'static Value> {
    SCHEMAS.iter().find(|t| t.get("name").and_then(|v| v.as_str()) == Some(name))
}

/// 面向前端/协议的工具元数据(不含 handler)
pub fn list_ai_tool_schemas() -> Vec<Value> {
    SCHEMAS
        .iter()
        .map(|t| {
            let mut m = Map::new();
            m.insert("name".into(), t.get("name").cloned().unwrap_or(Value::Null));
            m.insert("description".into(), t.get("description").cloned().unwrap_or(Value::Null));
            m.insert("inputSchema".into(), t.get("inputSchema").cloned().unwrap_or(Value::Null));
            m.insert("annotations".into(), t.get("annotations").cloned().unwrap_or(Value::Null));
            Value::Object(m)
        })
        .collect()
}

fn check_schema(schema: &Value, v: &Value, p: &str, errs: &mut Vec<String>) {
    let Some(s) = schema.as_object() else { return };
    let typ = s.get("type").and_then(|x| x.as_str()).unwrap_or("");
    match typ {
        "object" => {
            let Some(obj) = v.as_object() else {
                errs.push(format!("{} 需为对象", p));
                return;
            };
            let props = s.get("properties").and_then(|x| x.as_object());
            if let Some(Value::Array(req)) = s.get("required") {
                for r in req {
                    let key = r.as_str().unwrap_or("");
                    if !obj.contains_key(key) {
                        errs.push(format!("{}.{} 为必填", p, key));
                    }
                }
            }
            for (k, val) in obj {
                match props.and_then(|ps| ps.get(k)) {
                    None => {
                        if s.get("additionalProperties") == Some(&Value::Bool(false)) {
                            errs.push(format!("{}.{} 不是允许的字段", p, k));
                        }
                    }
                    Some(prop) => check_schema(prop, val, &format!("{}.{}", p, k), errs),
                }
            }
            return;
        }
        "array" => {
            let Some(arr) = v.as_array() else {
                errs.push(format!("{} 需为数组", p));
                return;
            };
            if let Some(items) = s.get("items") {
                for (i, item) in arr.iter().enumerate() {
                    check_schema(items, item, &format!("{}[{}]", p, i), errs);
                }
            }
            return;
        }
        "string" => {
            if !v.is_string() {
                errs.push(format!("{} 需为字符串", p));
                return;
            }
        }
        "boolean" => {
            if !v.is_boolean() {
                errs.push(format!("{} 需为布尔值", p));
                return;
            }
        }
        "integer" => {
            let is_int = matches!(v, Value::Number(n) if n.as_i64().is_some() || n.as_u64().is_some());
            if !is_int {
                errs.push(format!("{} 需为整数", p));
                return;
            }
        }
        "number" => {
            if !matches!(v, Value::Number(n) if n.as_f64().map(|f| f.is_finite()).unwrap_or(false)) {
                errs.push(format!("{} 需为数字", p));
                return;
            }
        }
        _ => {}
    }
    if let Some(Value::Array(en)) = s.get("enum") {
        if !en.contains(v) {
            let names: Vec<String> = en.iter().map(crate::util::js_string).collect();
            errs.push(format!("{} 仅支持 {}", p, names.join(" / ")));
        }
    }
    if let Some(num) = v.as_f64() {
        if let Some(min) = s.get("minimum").and_then(|x| x.as_f64()) {
            if num < min {
                errs.push(format!("{} 不能小于 {}", p, min as i64));
            }
        }
        if let Some(max) = s.get("maximum").and_then(|x| x.as_f64()) {
            if num > max {
                errs.push(format!("{} 不能大于 {}", p, max as i64));
            }
        }
    }
}

/// 零依赖 JSON Schema 子集校验(与 inputSchema 同一来源)
pub fn validate_tool_args(schema: &Value, args: &Value) -> AppResult<()> {
    let mut errs = Vec::new();
    check_schema(schema, args, "arguments", &mut errs);
    if !errs.is_empty() {
        return Err(AppError::bad_request(format!("参数校验失败: {}", errs.join("; "))));
    }
    Ok(())
}

fn is_write_def(def: &Value) -> bool {
    !(def
        .get("annotations")
        .and_then(|a| a.get("readOnlyHint"))
        .map(|v| v == &Value::Bool(true))
        .unwrap_or(false))
}

fn write_rate_limit() -> usize {
    match std::env::var("AI_WRITE_RATE_LIMIT") {
        Ok(v) => v.trim().parse::<i64>().ok().filter(|n| *n > 0).map(|n| n as usize).unwrap_or(120),
        Err(_) => 120,
    }
}

fn check_write_rate(token: Option<&AiToken>) -> AppResult<()> {
    let Some(token) = token else { return Ok(()) };
    let now = now_ms();
    let key = if token.id.is_empty() { "anonymous".to_string() } else { token.id.clone() };
    let limit = write_rate_limit();
    let mut map = WRITE_HITS.lock().unwrap();
    let arr = map.entry(key).or_default();
    arr.retain(|t| now - *t < WRITE_RATE_WINDOW_MS);
    if arr.len() >= limit {
        return Err(AppError::new(429, format!("写操作过于频繁（{} 次/分钟），请稍后重试", limit))
            .with_code("rate_limited"));
    }
    arr.push(now);
    if map.len() > 500 {
        map.retain(|_, v| !v.is_empty() && now - *v.last().unwrap() < WRITE_RATE_WINDOW_MS);
    }
    Ok(())
}

fn prune_idem(now: i64) {
    let mut map = IDEM_RESULTS.lock().unwrap();
    if map.len() <= 200 {
        return;
    }
    map.retain(|_, (ts, _)| now - *ts < IDEM_TTL_MS);
}

#[derive(Clone, Debug)]
pub struct InvokeOut {
    pub text: String,
    pub data: Value,
}

fn audit_error_fields(e: &AppError, out: &mut Map<String, Value>) {
    if let Some(c) = &e.code {
        out.insert("code".into(), Value::String(c.clone()));
    }
    out.insert("status".into(), Value::from(e.status));
    if let Some(v) = e.extra.get("rolledBack") {
        out.insert("rolledBack".into(), Value::Bool(truthy(v)));
    }
    if let Some(v) = e.extra.get("rollbackHealthy") {
        out.insert("rollbackHealthy".into(), Value::Bool(truthy(v)));
    }
    if e.extra.get("manualInterventionRequired").map(truthy).unwrap_or(false) {
        out.insert("manualInterventionRequired".into(), Value::Bool(true));
    }
    if let Some(v) = e.extra.get("currentRevision") {
        if truthy(v) {
            out.insert("currentRevision".into(), v.clone());
        }
    }
}

fn write_audit(name: &str, input: &Value, ctx: &AiCtx, started: i64, ok: bool, extra: Map<String, Value>) {
    let Some(token) = &ctx.token else { return };
    let mut m = Map::new();
    m.insert("ts".into(), Value::String(iso_now()));
    m.insert(
        "tokenId".into(),
        if token.id.is_empty() { Value::Null } else { Value::String(token.id.clone()) },
    );
    m.insert(
        "tokenScope".into(),
        if token.scope.is_empty() { Value::Null } else { Value::String(token.scope.clone()) },
    );
    m.insert("tool".into(), Value::String(name.to_string()));
    let input_id = input.get("id").filter(|v| truthy(v)).map(|v| js_string_or_empty(Some(v)));
    m.insert(
        "toolId".into(),
        input_id.filter(|s| !s.is_empty()).map(Value::String).unwrap_or(Value::Null),
    );
    m.insert("ok".into(), Value::Bool(ok));
    m.insert("durationMs".into(), Value::from(now_ms() - started));
    if let Some(Value::String(rid)) = input.get("requestId") {
        if !rid.is_empty() {
            m.insert("requestId".into(), Value::String(rid.clone()));
        }
    }
    for (k, v) in extra {
        m.insert(k, v);
    }
    append_ai_audit(&Value::Object(m));
}

enum HandlerOut {
    Text(String),
    Json(Value),
}

async fn run_handler(name: &str, args: &Value, ctx: &AiCtx) -> AppResult<HandlerOut> {
    match name {
        "get_guide" => Ok(HandlerOut::Text(read_guide())),
        "list_tools" => {
            let catalog = build_capability_catalog().await;
            let tools: Vec<Value> = list_tools_for_ai(&ctx.base_url)
                .into_iter()
                .map(|mut t| {
                    if let Some(id) = t.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()) {
                        if let Some(tool) = get_tool(&id) {
                            let mut m = t.as_object().cloned().unwrap_or_default();
                            for (k, v) in describe_tool_data(&tool) {
                                m.insert(k, v);
                            }
                            t = Value::Object(m);
                        }
                    }
                    t
                })
                .collect();
            let platform = catalog.get("platform").cloned().unwrap_or(Value::Array(vec![]));
            Ok(HandlerOut::Json(serde_json::json!({
                "tools": tools,
                "platformCapabilities": platform,
            })))
        }
        "capture_platform_page" => {
            let params = serde_json::json!({
                "url": args.get("url").cloned().unwrap_or(Value::Null),
                "fullPage": args.get("fullPage").map(truthy).unwrap_or(false),
            });
            let out = platform_screenshot(&params, &ctx.base_url).await?;
            Ok(HandlerOut::Json(serde_json::json!({
                "capture": out.get("capture").cloned().unwrap_or(Value::Null),
            })))
        }
        "get_capability_catalog" => Ok(HandlerOut::Json(build_capability_catalog().await)),
        "deploy_tool" => Ok(HandlerOut::Json(deploy_ai_tool(args, ctx).await?)),
        "update_tool_files" => Ok(HandlerOut::Json(update_tool_files(args, ctx).await?)),
        "read_tool_file" => {
            let scope = ctx
                .token
                .as_ref()
                .map(|t| normalize_ai_scope(&t.scope))
                .unwrap_or_default();
            let restricted = scope == "read" || scope == "author";
            let label = if scope == "author" { "author 令牌" } else { "只读令牌" };
            Ok(HandlerOut::Json(read_tool_file(args, restricted, label)?))
        }
        "read_tool_data" => {
            let tool = match args.get("tool") {
                Some(v) if truthy(v) => js_string_or_empty(Some(v)),
                _ => String::new(),
            };
            let source = match args.get("source") {
                Some(v) if truthy(v) => js_string_or_empty(Some(v)),
                _ => String::new(),
            };
            let caller = ctx.token.as_ref().map(|t| t.id.clone()).unwrap_or_default();
            let r = read_tool_data(tool.trim(), source.trim(), &caller).await?;
            Ok(HandlerOut::Json(r))
        }
        "get_logs" => {
            let id = match args.get("id") {
                Some(v) if truthy(v) => js_string_or_empty(Some(v)),
                _ => String::new(),
            };
            let Some(t) = get_tool(&id) else {
                return Err(AppError::new(404, format!("工具不存在: {}", id)));
            };
            if t.type_ != "app" {
                return Err(AppError::bad_request("只有 app 型工具才有进程日志"));
            }
            let raw = match args.get("lines") {
                Some(Value::Number(n)) => n.as_i64().unwrap_or(100),
                Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(0),
                _ => 0,
            };
            let n = if raw <= 0 { 100 } else { raw.clamp(1, 500) as usize };
            Ok(HandlerOut::Json(serde_json::json!({
                "id": t.id,
                "lines": read_log(&t.id, n),
            })))
        }
        "restart_tool" => {
            let id = match args.get("id") {
                Some(v) if truthy(v) => js_string_or_empty(Some(v)),
                _ => String::new(),
            };
            let r = restart_tool_safe(&id, ctx.token.as_ref()).await?;
            Ok(HandlerOut::Json(r))
        }
        "delete_tool" => {
            if args.get("confirm") != Some(&Value::Bool(true)) {
                return Err(AppError::bad_request("删除工具需要显式传 confirm:true"));
            }
            let id = match args.get("id") {
                Some(v) if truthy(v) => js_string_or_empty(Some(v)),
                _ => String::new(),
            };
            let r = delete_tool_safe(&id, ctx.token.as_ref(), args.get("expectedRevision")).await?;
            let mut out = Map::new();
            out.insert("ok".into(), Value::Bool(true));
            out.insert("removed".into(), Value::String(id));
            out.insert("dirKept".into(), Value::Bool(r.get("dirKept").map(truthy).unwrap_or(false)));
            out.insert("ghost".into(), Value::Bool(r.get("ghost").map(truthy).unwrap_or(false)));
            out.insert(
                "backup".into(),
                match r.get("backup") {
                    Some(v) if truthy(v) => v.clone(),
                    _ => Value::Null,
                },
            );
            if let Some(Value::Array(w)) = r.get("warnings") {
                if !w.is_empty() {
                    out.insert("warnings".into(), Value::Array(w.clone()));
                }
            }
            Ok(HandlerOut::Json(Value::Object(out)))
        }
        _ => Err(AppError::new(404, format!("未知工具: {}", name))),
    }
}

/// 统一执行入口:鉴权 → 校验参数 → 幂等/限流 → 执行 handler → 审计
pub async fn invoke_ai_tool(name: &str, args: &Value, ctx: &AiCtx) -> AppResult<InvokeOut> {
    let Some(def) = get_ai_tool(name) else {
        return Err(AppError::new(404, format!("未知工具: {}", name)));
    };
    authorize_ai_invocation(ctx.token.as_ref(), Some(def)).map_err(|mut e| {
        if e.code.is_none() {
            e.code = Some("forbidden".to_string());
        }
        e
    })?;
    let schema = def.get("inputSchema").cloned().unwrap_or(Value::Null);
    validate_tool_args(&schema, args)?;
    let write = is_write_def(def);
    let started = now_ms();
    let request_id = match args.get("requestId") {
        Some(Value::String(s)) => s.trim().to_string(),
        _ => String::new(),
    };
    if request_id.chars().count() > 128 {
        return Err(AppError::bad_request("requestId 过长（最多 128 字符）"));
    }
    let token = ctx.token.as_ref();
    let idem_key = if write && token.is_some() && !request_id.is_empty() {
        format!("{}:{}:{}", token.unwrap().id, name, request_id)
    } else {
        String::new()
    };
    let _key_guard: Option<tokio::sync::OwnedMutexGuard<()>> = if idem_key.is_empty() {
        None
    } else {
        let m = {
            let mut map = IDEM_LOCKS.lock().unwrap();
            map.entry(idem_key.clone())
                .or_insert_with(|| Arc::new(TokioMutex::new(())))
                .clone()
        };
        Some(m.lock_owned().await)
    };
    if !idem_key.is_empty() {
        let cached = {
            let mut map = IDEM_RESULTS.lock().unwrap();
            match map.get(&idem_key).cloned() {
                Some((ts, out)) => {
                    if now_ms() - ts < IDEM_TTL_MS {
                        Some(out)
                    } else {
                        map.remove(&idem_key);
                        None
                    }
                }
                None => None,
            }
        };
        if let Some(out) = cached {
            return Ok(out);
        }
    }
    if write {
        check_write_rate(token)?;
    }
    let handler_res = run_handler(name, args, ctx).await;
    match handler_res {
        Ok(out) => {
            let result = match out {
                HandlerOut::Text(s) => InvokeOut {
                    data: serde_json::json!({"text": s}),
                    text: s,
                },
                HandlerOut::Json(v) => {
                    let text = pretty(&v);
                    InvokeOut { text, data: v }
                }
            };
            if !idem_key.is_empty() {
                let now = now_ms();
                IDEM_RESULTS
                    .lock()
                    .unwrap()
                    .insert(idem_key.clone(), (now, result.clone()));
                prune_idem(now);
            }
            if write {
                let mut extra = Map::new();
                if let Some(obj) = result.data.as_object() {
                    if let Some(rev) = obj.get("revision") {
                        if truthy(rev) {
                            extra.insert("revision".into(), rev.clone());
                        }
                    }
                    if let Some(created) = obj.get("created") {
                        if !created.is_null() {
                            extra.insert("created".into(), Value::Bool(truthy(created)));
                        }
                    }
                }
                write_audit(name, args, ctx, started, true, extra);
            }
            let _ = &_key_guard;
            Ok(result)
        }
        Err(e) => {
            if write {
                let mut extra = Map::new();
                extra.insert(
                    "error".into(),
                    Value::String(e.message.chars().take(500).collect()),
                );
                audit_error_fields(&e, &mut extra);
                write_audit(name, args, ctx, started, false, extra);
            }
            Err(e)
        }
    }
}
