// mcp.rs - MCP Streamable HTTP 协议适配(无状态、仅 JSON-RPC,不做业务)
// 双时代协议:legacy(initialize 版本协商 2025-06-18 / 2025-11-25)与 modern(2026-07-28,_meta 版本声明 + server/discover)
use crate::ai::catalog::list_all_data_sources;
use crate::ai::contract::format_mime;
use crate::ai::policy::authorize_ai_invocation;
use crate::ai::read::read_tool_data;
use crate::ai::tokens::AiToken;
use crate::ai::tools::{get_ai_tool, invoke_ai_tool, list_ai_tool_schemas, read_guide};
use crate::capabilities::catalog::build_capability_catalog;
use crate::config::{APP_NAME, APP_VERSION};
use crate::deploy::AiCtx;
use crate::util::{js_string_or_empty, pretty, truthy};
use serde_json::{json, Map, Value};

pub const MODERN_PROTOCOL: &str = "2026-07-28";
pub const LEGACY_PROTOCOLS: &[&str] = &["2025-11-25", "2025-06-18"];
pub const SUPPORTED_PROTOCOLS: &[&str] = &[MODERN_PROTOCOL, "2025-11-25", "2025-06-18"];
const DEFAULT_LEGACY_PROTOCOL: &str = "2025-06-18";
const LATEST_LEGACY_PROTOCOL: &str = "2025-11-25";

const SERVER_INSTRUCTIONS: &str = "tools-center 工具宿主。先调用 get_guide 阅读接入规范；需要平台能力/已部署工具数据源时调用 get_capability_catalog；展示类网页用 deploy_tool(type=static) 部署，返回的 url 可直接在浏览器打开。需要读取已部署工具的业务数据时，先调用 list_tools 查看 dataSources，再调用 read_tool_data(tool, source)；只读资源也可通过 resources/list + resources/read 访问。";

pub fn is_supported_protocol_version(v: &str) -> bool {
    SUPPORTED_PROTOCOLS.contains(&v.trim())
}

pub fn protocol_version_error(id: Value, requested: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": -32022,
            "message": "Unsupported protocol version",
            "data": { "supported": SUPPORTED_PROTOCOLS, "requested": requested.to_string() },
        }
    })
}

fn ok_resp(id: Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn err_resp(id: Value, code: i64, message: impl Into<String>, data: Option<Value>) -> Value {
    let mut e = Map::new();
    e.insert("code".into(), Value::from(code));
    e.insert("message".into(), Value::String(message.into()));
    if let Some(d) = data {
        e.insert("data".into(), d);
    }
    json!({"jsonrpc": "2.0", "id": id, "error": Value::Object(e)})
}

fn meta_protocol_version(msg: &Value) -> String {
    let metas = [
        msg.get("params").and_then(|p| p.get("_meta")),
        msg.get("_meta"),
    ];
    for m in metas.into_iter().flatten() {
        if m.is_object() {
            if let Some(Value::String(v)) = m.get("io.modelcontextprotocol/protocolVersion") {
                let t = v.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
        }
    }
    String::new()
}

fn server_capabilities() -> Value {
    json!({"tools": {"listChanged": false}, "resources": {"subscribe": false, "listChanged": false}})
}

fn discover_result() -> Value {
    json!({
        "resultType": "complete",
        "supportedVersions": SUPPORTED_PROTOCOLS,
        "capabilities": server_capabilities(),
        "_meta": {"io.modelcontextprotocol/serverInfo": {"name": APP_NAME, "version": APP_VERSION}},
        "instructions": SERVER_INSTRUCTIONS,
        "ttlMs": 3600000,
        "cacheScope": "public",
    })
}

fn wrap_modern(mut result: Value, modern: bool, cache: Option<(i64, &str)>) -> Value {
    if modern {
        if let Some(obj) = result.as_object_mut() {
            obj.insert("resultType".into(), Value::String("complete".into()));
            if let Some((ttl, scope)) = cache {
                obj.insert("ttlMs".into(), Value::from(ttl));
                obj.insert("cacheScope".into(), Value::String(scope.to_string()));
            }
        }
    }
    result
}

pub struct McpCtx {
    pub token: AiToken,
    pub base_url: String,
    pub protocol_version_header: String,
}

async fn handle_one(msg: &Value, ctx: &McpCtx) -> Option<Value> {
    let id_val = msg.get("id").cloned();
    let Some(obj) = msg.as_object() else {
        return Some(err_resp(Value::Null, -32600, "Invalid Request", None));
    };
    let is_valid = obj.get("jsonrpc").and_then(|v| v.as_str()) == Some("2.0")
        && obj.get("method").map(|v| v.is_string()).unwrap_or(false);
    if !is_valid {
        let id = id_val.unwrap_or(Value::Null);
        return Some(err_resp(id, -32600, "Invalid Request", None));
    }
    let id = id_val.clone().unwrap_or(Value::Null);
    let is_notification = match &id_val {
        None | Some(Value::Null) => true,
        _ => false,
    };
    let method = obj.get("method").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let params = obj.get("params").cloned().unwrap_or(Value::Null);
    if method.starts_with("notifications/") {
        return None;
    }
    let meta_version = meta_protocol_version(msg);
    if !meta_version.is_empty() && !is_supported_protocol_version(&meta_version) {
        return Some(protocol_version_error(id, &meta_version));
    }
    let effective = if !meta_version.is_empty() {
        meta_version
    } else {
        ctx.protocol_version_header.clone()
    };
    let modern = effective == MODERN_PROTOCOL;

    let inner: Result<Option<Value>, String> = (|| {
        if method == "initialize" {
            let requested = match params.get("protocolVersion") {
                Some(Value::String(s)) => s.trim().to_string(),
                _ => String::new(),
            };
            let pv = if is_supported_protocol_version(&requested) {
                requested.clone()
            } else if !requested.is_empty() {
                LATEST_LEGACY_PROTOCOL.to_string()
            } else {
                DEFAULT_LEGACY_PROTOCOL.to_string()
            };
            return Ok(Some(ok_resp(
                id.clone(),
                json!({
                    "protocolVersion": pv,
                    "capabilities": server_capabilities(),
                    "serverInfo": {"name": APP_NAME, "version": APP_VERSION},
                    "instructions": SERVER_INSTRUCTIONS,
                }),
            )));
        }
        Ok(None)
    })();
    if let Ok(Some(v)) = inner {
        return Some(v);
    }
    if method == "server/discover" {
        if effective != MODERN_PROTOCOL {
            return Some(err_resp(id, -32601, format!("Method not found: {}", method), None));
        }
        return Some(ok_resp(id, discover_result()));
    }
    if method == "ping" {
        return Some(ok_resp(id, wrap_modern(json!({}), modern, None)));
    }
    if method == "tools/list" {
        return Some(ok_resp(
            id,
            wrap_modern(
                json!({"tools": list_ai_tool_schemas()}),
                modern,
                Some((3600000, "public")),
            ),
        ));
    }
    if method == "tools/call" {
        let name = params.get("name").map(|v| match v {
            Value::Null => String::new(),
            other => js_string_or_empty(Some(other)),
        });
        let name = name.unwrap_or_default();
        let args = match params.get("arguments") {
            Some(v) if v.is_object() => v.clone(),
            _ => json!({}),
        };
        let Some(def) = get_ai_tool(&name) else {
            return Some(err_resp(id, -32602, format!("未知工具: {}", name), None));
        };
        let call_cache = Some((0, "private"));
        if let Err(e) = authorize_ai_invocation(Some(&ctx.token), Some(def)) {
            return Some(ok_resp(
                id,
                wrap_modern(
                    json!({"content": [{"type": "text", "text": e.message}], "isError": true}),
                    modern,
                    call_cache,
                ),
            ));
        }
        let ai_ctx = AiCtx {
            token: Some(ctx.token.clone()),
            base_url: ctx.base_url.clone(),
        };
        match invoke_ai_tool(&name, &args, &ai_ctx).await {
            Ok(out) => {
                let mut result = Map::new();
                result.insert(
                    "content".into(),
                    json!([{"type": "text", "text": out.text}]),
                );
                if out.data.is_object() {
                    result.insert("structuredContent".into(), out.data.clone());
                }
                Some(ok_resp(
                    id,
                    wrap_modern(Value::Object(result), modern, call_cache),
                ))
            }
            Err(e) => {
                let mut result = Map::new();
                result.insert(
                    "content".into(),
                    json!([{"type": "text", "text": e.message}]),
                );
                result.insert("isError".into(), Value::Bool(true));
                let mut detail = Map::new();
                if let Some(c) = &e.code {
                    if !c.is_empty() {
                        detail.insert("code".into(), Value::String(c.clone()));
                    }
                }
                if let Some(v) = e.extra.get("currentRevision") {
                    if truthy(v) {
                        detail.insert("currentRevision".into(), Value::String(js_string_or_empty(Some(v))));
                    }
                }
                if let Some(v) = e.extra.get("rolledBack") {
                    detail.insert("rolledBack".into(), Value::Bool(truthy(v)));
                }
                if let Some(v) = e.extra.get("rollbackHealthy") {
                    detail.insert("rollbackHealthy".into(), Value::Bool(truthy(v)));
                }
                if let Some(v) = e.extra.get("rollbackError") {
                    if truthy(v) {
                        detail.insert("rollbackError".into(), Value::String(js_string_or_empty(Some(v))));
                    }
                }
                if e.extra.get("manualInterventionRequired").map(truthy).unwrap_or(false) {
                    detail.insert("manualInterventionRequired".into(), Value::Bool(true));
                }
                if !detail.is_empty() {
                    result.insert("structuredContent".into(), Value::Object(detail));
                }
                Some(ok_resp(
                    id,
                    wrap_modern(Value::Object(result), modern, call_cache),
                ))
            }
        }
    } else if method == "resources/list" {
        let mut resources = vec![
            json!({
                "uri": "tc://guide",
                "name": "tools-center AI 接入规范",
                "description": "端点、鉴权、static/app 部署约定、模板与只读数据源说明",
                "mimeType": "text/markdown",
            }),
            json!({
                "uri": "tc://capabilities",
                "name": "tools-center 能力目录",
                "description": "平台能力（storage/browser 两档）与已部署工具只读数据源",
                "mimeType": "application/json",
            }),
        ];
        for ent in list_all_data_sources() {
            let name = format!(
                "{} · {}",
                if ent.tool_name.is_empty() { &ent.tool_id } else { &ent.tool_name },
                ent.source.title
            );
            let desc = if ent.source.description.is_empty() {
                format!("只读数据源（{}）", ent.source.format)
            } else {
                ent.source.description.clone()
            };
            resources.push(json!({
                "uri": format!("tc://tools/{}/data/{}", ent.tool_id, ent.source.id),
                "name": name,
                "description": desc,
                "mimeType": ent.mime_type,
            }));
        }
        Some(ok_resp(
            id,
            wrap_modern(
                json!({"resources": resources}),
                modern,
                Some((30000, "private")),
            ),
        ))
    } else if method == "resources/templates/list" {
        Some(ok_resp(
            id,
            wrap_modern(
                json!({"resourceTemplates": []}),
                modern,
                Some((3600000, "public")),
            ),
        ))
    } else if method == "resources/read" {
        let uri = params.get("uri").cloned().unwrap_or(Value::Null);
        let uri_s = js_string_or_empty(Some(&uri));
        if uri == Value::String("tc://guide".into()) {
            return Some(ok_resp(
                id,
                wrap_modern(
                    json!({"contents": [{"uri": "tc://guide", "mimeType": "text/markdown", "text": read_guide()}]}),
                    modern,
                    Some((3600000, "public")),
                ),
            ));
        }
        if uri == Value::String("tc://capabilities".into()) {
            let catalog = build_capability_catalog().await;
            return Some(ok_resp(
                id,
                wrap_modern(
                    json!({"contents": [{"uri": "tc://capabilities", "mimeType": "application/json", "text": pretty(&catalog)}]}),
                    modern,
                    Some((30000, "private")),
                ),
            ));
        }
        let re = regex::Regex::new(r"^tc://tools/([a-z0-9][a-z0-9-]*)/data/([a-z0-9][a-z0-9-]*)$").unwrap();
        let Some(caps) = re.captures(&uri_s) else {
            return Some(err_resp(id, -32602, format!("未知资源: {}", uri_s), None));
        };
        let tool_id = caps[1].to_string();
        let source_id = caps[2].to_string();
        match read_tool_data(&tool_id, &source_id, &ctx.token.id).await {
            Ok(result) => {
                let fmt = result.get("format").map(|v| js_string_or_empty(Some(v))).unwrap_or_default();
                let text = if fmt == "json" {
                    pretty(result.get("data").unwrap_or(&Value::Null))
                } else {
                    js_string_or_empty(result.get("text"))
                };
                Some(ok_resp(
                    id,
                    wrap_modern(
                        json!({"contents": [{"uri": uri_s, "mimeType": format_mime(&fmt), "text": text}]}),
                        modern,
                        Some((0, "private")),
                    ),
                ))
            }
            Err(e) => {
                if e.status == 404 {
                    Some(err_resp(id, -32602, format!("未知资源: {}", uri_s), None))
                } else {
                    Some(err_resp(id, -32603, e.message, None))
                }
            }
        }
    } else if method == "prompts/list" {
        Some(ok_resp(
            id,
            wrap_modern(json!({"prompts": []}), modern, Some((3600000, "public"))),
        ))
    } else {
        Some(err_resp(id, -32601, format!("Method not found: {}", method), None))
    }
    .or_else(|| if is_notification { None } else { None })
}

/// 处理一条或多条 JSON-RPC 消息;None = 全部为通知(HTTP 202 无 body)
pub async fn handle_mcp_body(body: &Value, ctx: &McpCtx) -> Option<Value> {
    if let Value::Array(arr) = body {
        if arr.is_empty() {
            return Some(err_resp(Value::Null, -32600, "Invalid Request", None));
        }
        let mut out = Vec::new();
        for m in arr {
            if let Some(r) = handle_one(m, ctx).await {
                out.push(r);
            }
        }
        return if out.is_empty() { None } else { Some(Value::Array(out)) };
    }
    handle_one(body, ctx).await
}

pub fn first_message_id(body: &Value) -> Value {
    if let Value::Array(arr) = body {
        for m in arr {
            if m.is_object() && m.get("id").is_some() {
                return m.get("id").cloned().unwrap_or(Value::Null);
            }
        }
        return Value::Null;
    }
    if body.is_object() && body.get("id").is_some() {
        return body.get("id").cloned().unwrap_or(Value::Null);
    }
    Value::Null
}
