// tool_view.rs - 工具对外视图(路由层与 AI 接口共用,单一实现)
use crate::manager::status_of;
use crate::registry::ToolSpec;
use crate::tool_meta::get_tool_owner;
use serde_json::{json, Map, Value};

/// 对外工具视图:隐藏内部字段,附运行状态
pub fn public_tool(t: &ToolSpec) -> Value {
    let mut m = Map::new();
    m.insert("id".into(), Value::String(t.id.clone()));
    m.insert("name".into(), Value::String(t.name.clone()));
    m.insert("desc".into(), Value::String(t.desc.clone()));
    m.insert("group".into(), Value::String(t.group.clone()));
    m.insert("icon".into(), Value::String(t.icon.clone()));
    m.insert("type".into(), Value::String(t.type_.clone()));
    m.insert("url".into(), Value::String(t.url.clone()));
    if let Some(p) = t.port {
        m.insert("port".into(), Value::from(p));
    }
    m.insert("valid".into(), Value::Bool(t.valid));
    m.insert("error".into(), Value::String(t.error.clone()));
    m.insert("hidden".into(), Value::Bool(t.hidden));
    m.insert(
        "capabilities".into(),
        Value::Array(t.capabilities.iter().map(|s| Value::String(s.clone())).collect()),
    );
    m.insert("status".into(), status_of(t));
    m.insert("owner".into(), Value::String(get_tool_owner(&t.id).owner));
    Value::Object(m)
}

pub fn _unused() -> Value {
    json!({})
}
