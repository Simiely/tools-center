// capabilities/catalog.rs - 统一能力目录(单一聚合器)
use crate::ai::catalog::list_all_data_sources;
use crate::capabilities::broker::browser_status;
use crate::capabilities::scopes::platform_capability_defs;
use crate::capabilities::tokens::TokenRec;
use crate::manager::status_of;
use crate::registry::get_tool;
use crate::util::iso_now;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

fn tool_status(tool: &crate::registry::ToolSpec) -> Value {
    let st = status_of(tool);
    json!({
        "status": st.get("status").cloned().unwrap_or(Value::String("unknown".into())),
        "health": st.get("health").cloned().unwrap_or(Value::String("unknown".into())),
        "paused": st.get("paused").map(crate::util::truthy).unwrap_or(false),
    })
}

/// 聚合平台能力与工具只读数据源
pub async fn build_capability_catalog() -> Value {
    let b = browser_status().await;
    let defs = platform_capability_defs();
    let mut platform: Vec<Value> = Vec::new();
    for def in defs {
        let id = def.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let mut item = def.as_object().cloned().unwrap_or_default();
        if id == "browser" {
            let state = b.get("state").cloned().unwrap_or(Value::String("unavailable".into()));
            item.insert("status".into(), state);
            if let Some(reason) = b.get("reason") {
                if crate::util::truthy(reason) {
                    item.insert("reason".into(), reason.clone());
                }
            }
            if let Some(pages) = b.get("pages") {
                if pages.is_number() {
                    item.insert("openPages".into(), pages.clone());
                }
            }
        } else if id == "storage" {
            let ok = crate::capabilities::storage_registered();
            item.insert(
                "status".into(),
                Value::String(if ok { "available".into() } else { "unavailable".into() }),
            );
            if !ok {
                item.insert("reason".into(), Value::String("storage 模块未注册".into()));
            }
        } else {
            item.insert("status".into(), Value::String("available".into()));
        }
        platform.push(Value::Object(item));
    }
    let mut grouped: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    for ent in list_all_data_sources() {
        let entry = grouped.entry(ent.tool_id.clone()).or_insert_with(|| {
            let mut m = Map::new();
            m.insert("id".into(), Value::String(ent.tool_id.clone()));
            m.insert("name".into(), Value::String(ent.tool_name.clone()));
            m.insert("dataSources".into(), Value::Array(vec![]));
            m
        });
        if let Some(arr) = entry.get_mut("dataSources").and_then(|v| v.as_array_mut()) {
            arr.push(json!({
                "id": ent.source.id,
                "title": ent.source.title,
                "description": ent.source.description,
                "format": ent.source.format,
                "mimeType": ent.mime_type,
            }));
        }
    }
    let tools: Vec<Value> = grouped
        .into_values()
        .map(|mut entry| {
            let id = entry.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let st = match get_tool(&id) {
                Some(t) => tool_status(&t),
                None => json!({"status": "missing", "health": "unknown", "paused": false}),
            };
            entry.insert("type".into(), Value::String("app".into()));
            if let Some(st_obj) = st.as_object() {
                for (k, v) in st_obj {
                    entry.insert(k.clone(), v.clone());
                }
            }
            Value::Object(entry)
        })
        .collect();
    json!({
        "version": 1,
        "generatedAt": iso_now(),
        "platform": platform,
        "tools": tools,
    })
}

/// 运行时目录:附带当前工具可见范围(不暴露其他工具授权详情)
pub async fn build_catalog_for_token(record: &TokenRec) -> Value {
    let mut catalog = build_capability_catalog().await;
    if let Some(obj) = catalog.as_object_mut() {
        obj.insert(
            "thisSubject".into(),
            json!({
                "subject": record.subject,
                "toolId": record.tool_id,
                "scopes": record.scopes,
                "endpoint": "/api/capabilities/runtime",
            }),
        );
    }
    catalog
}

/// 文本摘要
pub fn catalog_text(catalog: &Value) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push("平台能力：".to_string());
    if let Some(platform) = catalog.get("platform").and_then(|v| v.as_array()) {
        for p in platform {
            let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let status = p.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let scopes: Vec<String> = p
                .get("scopes")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(|x| crate::util::js_string(x)).collect())
                .unwrap_or_default();
            let reason = p.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            let mut line = format!("- {}: {}；scopes={}", id, status, scopes.join(","));
            if !reason.is_empty() {
                line.push_str(&format!("；{}", reason));
            }
            lines.push(line);
        }
    }
    lines.push("已部署工具只读数据源：".to_string());
    let tools = catalog.get("tools").and_then(|v| v.as_array());
    if tools.map(|t| t.is_empty()).unwrap_or(true) {
        lines.push("- （暂无）".to_string());
    }
    if let Some(tools) = tools {
        for t in tools {
            let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let name = t.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let status = t.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let src = t
                .get("dataSources")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .map(|s| {
                            format!(
                                "{}({})",
                                s.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                                s.get("format").and_then(|v| v.as_str()).unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            lines.push(format!("- {} {} [{}]：{}", id, name, status, src));
        }
    }
    lines.push("读取工具数据请调用 read_tool_data / 运行时 readData；browser 两档需管理员按 revision 授权。".to_string());
    lines.join("\n")
}
