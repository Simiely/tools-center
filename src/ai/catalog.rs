// ai/catalog.rs - 从注册表与 manifest.ai 聚合只读数据源目录
use crate::ai::contract::{format_mime, validate_ai_contract, AiContract, AiSource};
use crate::error::{AppError, AppResult};
use crate::registry::{get_tool, list_tools, ToolSpec};
use serde_json::{json, Map, Value};

pub struct AiValidation {
    pub ok: bool,
    pub present: bool,
    pub ai: Option<AiContract>,
    pub errors: Vec<String>,
}

/// 校验单个工具的 ai 声明;静态/链接型在 v1 不支持只读数据源
pub fn validate_tool_ai(tool: Option<&ToolSpec>) -> AiValidation {
    let Some(tool) = tool else {
        return AiValidation {
            ok: false,
            present: false,
            ai: None,
            errors: vec!["工具不存在".to_string()],
        };
    };
    let raw = if tool.ai.is_some() { tool.ai.as_ref() } else { None };
    let v = validate_ai_contract(raw);
    if !v.present || !v.ok {
        return AiValidation {
            ok: v.ok,
            present: v.present,
            ai: v.ai,
            errors: v.errors,
        };
    }
    if !tool.valid {
        return AiValidation {
            ok: false,
            present: true,
            ai: None,
            errors: vec!["工具配置无效，无法读取数据源".to_string()],
        };
    }
    if tool.type_ != "app" {
        return AiValidation {
            ok: false,
            present: true,
            ai: None,
            errors: vec![format!("v1 仅支持 app 型工具声明 ai.read（当前类型：{}）", tool.type_)],
        };
    }
    AiValidation {
        ok: true,
        present: true,
        ai: v.ai,
        errors: vec![],
    }
}

/// 给 list_tools 的单工具条目附加 dataSources / aiError 摘要
pub fn describe_tool_data(tool_or_id: &ToolSpec) -> Map<String, Value> {
    let t = if let Some(t) = get_tool(&tool_or_id.id) { t } else { tool_or_id.clone() };
    let mut out = Map::new();
    if t.ai.is_none() {
        return out;
    }
    let v = validate_tool_ai(Some(&t));
    if !v.ok {
        out.insert("aiError".into(), Value::String(v.errors.join("; ")));
        return out;
    }
    if let Some(ai) = v.ai {
        let arr: Vec<Value> = ai
            .read
            .iter()
            .map(|s| {
                json!({
                    "id": s.id,
                    "title": s.title,
                    "description": s.description,
                    "format": s.format,
                })
            })
            .collect();
        out.insert("dataSources".into(), Value::Array(arr));
    }
    out
}

pub struct DataSourceEntry {
    pub tool_id: String,
    pub tool_name: String,
    pub source: AiSource,
    pub mime_type: &'static str,
}

/// 供资源适配层列出全部工具数据源(稳定排序:tool.id 再 source.id)
pub fn list_all_data_sources() -> Vec<DataSourceEntry> {
    let mut tools = list_tools();
    tools.sort_by(|a, b| a.id.cmp(&b.id));
    let mut out = Vec::new();
    for t in tools {
        let v = validate_tool_ai(Some(&t));
        let Some(ai) = v.ai else { continue };
        if !v.ok {
            continue;
        }
        let mut sources = ai.read.clone();
        sources.sort_by(|a, b| a.id.cmp(&b.id));
        for source in sources {
            out.push(DataSourceEntry {
                tool_id: t.id.clone(),
                tool_name: t.name.clone(),
                mime_type: format_mime(&source.format),
                source,
            });
        }
    }
    out
}

fn ai_error(msg: impl Into<String>, status: u16) -> AppError {
    AppError::new(status, msg)
}

/// 读取前按 tool + source 定位声明;所有校验失败都在这里 fail closed
pub fn get_read_source(tool_id: &str, source_id: &str) -> AppResult<(ToolSpec, AiSource)> {
    let id = tool_id.trim();
    let sid = source_id.trim();
    let Some(t) = get_tool(id) else {
        return Err(ai_error(format!("工具不存在: {}", id), 404));
    };
    if !t.valid {
        return Err(ai_error(
            format!("工具配置无效，无法读取数据: {}", if t.error.is_empty() { id } else { &t.error }),
            400,
        ));
    }
    let v = validate_tool_ai(Some(&t));
    if !v.present {
        return Err(ai_error(format!("工具未声明 AI 只读数据源: {}", id), 404));
    }
    if !v.ok {
        return Err(ai_error(format!("工具 AI 声明无效: {}", v.errors.join("; ")), 400));
    }
    let source = v
        .ai
        .and_then(|ai| ai.read.into_iter().find(|s| s.id == sid))
        .ok_or_else(|| ai_error(format!("数据源不存在: {}/{}", id, sid), 404))?;
    Ok((t, source))
}
