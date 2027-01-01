// tool_meta.rs - 平台侧工具归属 sidecar(data/tool-meta.json)
use crate::config::data_dir;
use crate::util::{self, iso_now, read_json_file};
use serde_json::{json, Map, Value};
use std::path::PathBuf;

fn meta_file() -> PathBuf {
    data_dir().join("tool-meta.json")
}

#[derive(Clone, Debug)]
pub struct ToolOwner {
    pub owner: String,
    pub owner_token_id: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

impl ToolOwner {
    pub fn to_json(&self) -> Value {
        json!({"owner": self.owner, "ownerTokenId": self.owner_token_id})
    }
}

fn read_meta() -> Value {
    if let Some(raw) = read_json_file(&meta_file()) {
        if raw.is_object() {
            if let Some(Value::Object(tools)) = raw.get("tools") {
                return json!({"version": 1, "tools": tools});
            }
        }
    }
    json!({"version": 1, "tools": {}})
}

fn write_meta(meta: &Value) {
    let _ = std::fs::create_dir_all(data_dir());
    let tools = meta.get("tools").cloned().unwrap_or(Value::Object(Map::new()));
    let _ = util::write_json_atomic(&meta_file(), &json!({"version": 1, "tools": tools}), None);
}

/// 查询工具归属;无记录默认 human
pub fn get_tool_owner(id: &str) -> ToolOwner {
    let meta = read_meta();
    let rec = meta.get("tools").and_then(|t| t.get(id));
    if let Some(r) = rec {
        if r.get("owner").and_then(|v| v.as_str()) == Some("ai") {
            return ToolOwner {
                owner: "ai".to_string(),
                owner_token_id: r.get("ownerTokenId").and_then(|v| v.as_str()).map(|s| s.to_string()),
                created_at: r.get("createdAt").and_then(|v| v.as_str()).map(|s| s.to_string()),
                updated_at: r.get("updatedAt").and_then(|v| v.as_str()).map(|s| s.to_string()),
            };
        }
    }
    ToolOwner {
        owner: "human".to_string(),
        owner_token_id: None,
        created_at: None,
        updated_at: None,
    }
}

/// 设置归属;owner=human 时清除 sidecar 记录
pub fn set_tool_owner(id: &str, owner: &str, owner_token_id: Option<&str>) -> ToolOwner {
    let mut meta = read_meta();
    let now = iso_now();
    let tools = meta.get_mut("tools").and_then(|v| v.as_object_mut());
    let Some(tools) = tools else {
        return get_tool_owner(id);
    };
    if owner != "ai" {
        tools.remove(id);
        write_meta(&meta);
        return ToolOwner {
            owner: "human".to_string(),
            owner_token_id: None,
            created_at: None,
            updated_at: None,
        };
    }
    let prev_created = tools
        .get(id)
        .and_then(|r| r.get("createdAt"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    tools.insert(
        id.to_string(),
        json!({
            "owner": "ai",
            "ownerTokenId": owner_token_id,
            "createdAt": prev_created.unwrap_or_else(|| now.clone()),
            "updatedAt": now,
        }),
    );
    write_meta(&meta);
    get_tool_owner(id)
}

/// 删除工具后清理归属
pub fn clear_tool_owner(id: &str) -> bool {
    let mut meta = read_meta();
    let removed = meta
        .get_mut("tools")
        .and_then(|v| v.as_object_mut())
        .map(|tools| tools.remove(id).is_some())
        .unwrap_or(false);
    if removed {
        write_meta(&meta);
    }
    removed
}
