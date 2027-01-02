// registry.rs - 工具注册表:扫描 tools/*/ 声明 → 内存 Map<ToolSpec>
use crate::capabilities;
use crate::config::{data_dir, tools_dir, TOOL_PORT_MAX, TOOL_PORT_MIN};
use crate::lifecycle::{is_paused, is_removed, mark_removed, restore_tool};
use crate::manifest::{
    assert_link_url, is_valid_link_url, load_manifest, normalize_manifest, validate, Manifest,
};
use crate::safe_path::{assert_tool_id, is_valid_tool_id, real_inside, safe_rel_path, tool_dir};
use crate::util::{self, base36, js_string, truthy};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};

#[derive(Clone, Debug)]
pub struct ToolSpec {
    pub id: String,
    pub name: String,
    pub desc: String,
    pub group: String,
    pub icon: String,
    pub type_: String,
    pub url: String,
    pub cmd: Vec<String>,
    pub cwd: String,
    pub port: Option<i64>,
    pub health: String,
    pub env: BTreeMap<String, String>,
    pub restart: String,
    pub hidden: bool,
    pub data_files: Vec<String>,
    pub ai: Option<Value>,
    pub paused: bool,
    pub runtime: String,
    pub capabilities: Vec<String>,
    pub unknown_caps: Vec<String>,
    pub dir: PathBuf,
    pub valid: bool,
    pub error: String,
}

impl ToolSpec {
    /// 校验用 JSON 视图(与 JS spec 字段对齐)
    pub fn to_validate_value(&self) -> Value {
        let mut m = Map::new();
        m.insert("id".into(), Value::String(self.id.clone()));
        m.insert("name".into(), Value::String(self.name.clone()));
        m.insert("type".into(), Value::String(self.type_.clone()));
        m.insert(
            "cmd".into(),
            Value::Array(self.cmd.iter().map(|s| Value::String(s.clone())).collect()),
        );
        if let Some(p) = self.port {
            m.insert("port".into(), Value::from(p));
        }
        m.insert("runtime".into(), Value::String(self.runtime.clone()));
        if self.runtime == "rust" {
            // 归一化后 cmd[0] 即入口可执行文件，校验视图回填 entry 以通过 runtime=rust 校验
            if let Some(first) = self.cmd.first() {
                let entry = first.strip_prefix("./").unwrap_or(first.as_str());
                if !entry.is_empty() {
                    m.insert("entry".into(), Value::String(entry.to_string()));
                }
            }
        }
        m.insert(
            "capabilities".into(),
            Value::Array(self.capabilities.iter().map(|s| Value::String(s.clone())).collect()),
        );
        if self.type_ == "link" {
            m.insert("url".into(), Value::String(self.url.clone()));
        }
        Value::Object(m)
    }
}

#[derive(Default)]
struct Reg {
    order: Vec<String>,
    map: HashMap<String, ToolSpec>,
    by_port: HashMap<i64, String>,
    by_dir: HashMap<String, String>,
}

static REG: LazyLock<RwLock<Reg>> = LazyLock::new(|| RwLock::new(Reg::default()));

/// 生成能力注入 env(CAP_STORAGE_DIR)
pub fn capability_env(m: &Manifest) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    if m.type_ != "app" {
        return env;
    }
    for cap in m.cap_strings() {
        if cap == "storage" {
            if let Ok(dir) = capabilities::tool_data_dir(&m.id) {
                env.insert("CAP_STORAGE_DIR".to_string(), dir.to_string_lossy().to_string());
            }
        }
    }
    env
}

/// 能力声明检查:未知 scope / storage 未注册
pub fn check_capabilities(m: &Manifest) -> Vec<String> {
    if m.type_ != "app" {
        return vec![];
    }
    let mut out = Vec::new();
    for c in m.cap_strings() {
        if !capabilities::scopes::is_manifest_capability(&c) {
            out.push(c);
        } else if c == "storage" && !capabilities::storage_registered() {
            out.push(c);
        }
    }
    out
}

fn spec_from_manifest(m: Manifest, dir: PathBuf) -> ToolSpec {
    let mut env = m.env.clone();
    for (k, v) in capability_env(&m) {
        env.insert(k, v);
    }
    let url = if m.type_ == "link" {
        m.link_url.clone()
    } else {
        String::new()
    };
    ToolSpec {
        id: m.id.clone(),
        name: m.name.clone(),
        desc: m.desc.clone(),
        group: m.group.clone(),
        icon: m.icon.clone(),
        type_: m.type_.clone(),
        url,
        cmd: m.cmd.clone(),
        cwd: m.cwd.clone(),
        port: m.port,
        health: m.health.clone(),
        env,
        restart: m.restart.clone(),
        hidden: m.hidden,
        data_files: m.data_files.clone(),
        ai: if m.ai_present { Some(m.ai.clone().unwrap_or(Value::Null)) } else { None },
        paused: is_paused(&m.id),
        runtime: m.runtime.clone(),
        capabilities: m.cap_strings(),
        unknown_caps: m.unknown_caps.clone(),
        dir,
        valid: true,
        error: String::new(),
    }
}

/// 扫描 tools/ 目录,重建注册表
pub fn scan_tools() {
    let mut found: Vec<ToolSpec> = Vec::new();
    let mut found_idx: HashMap<String, usize> = HashMap::new();
    let mut ports: HashMap<i64, String> = HashMap::new();
    let tools = tools_dir();
    if tools.exists() {
        if let Ok(rd) = fs::read_dir(tools) {
            let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
            // Node readdir 顺序因文件系统而异;保持目录读取顺序(通常近似字典序)
            names.sort();
            for name in names {
                if name.starts_with('.') {
                    continue;
                }
                if name.contains(".pre-restore-") {
                    continue;
                }
                let dir = tools.join(&name);
                let Ok(st) = fs::metadata(&dir) else { continue };
                if !st.is_dir() {
                    continue;
                }
                if is_removed(&name) {
                    continue;
                }
                let Some(m) = load_manifest(&dir, &name) else { continue };
                if is_removed(&m.id) {
                    continue;
                }
                let id = m.id.clone();
                let mut spec = spec_from_manifest(m, dir.clone());
                let mut errs = validate(&spec.to_validate_value());
                if spec.type_ == "static" && !dir.join("site").join("index.html").exists() {
                    errs.push("static 型缺少 site/index.html".to_string());
                }
                // 重新读取 manifest 检查能力(与 JS 的 m 一致)
                let miss = if let Some(mm) = load_manifest(&dir, &name) {
                    check_capabilities(&mm)
                } else {
                    vec![]
                };
                if !miss.is_empty() {
                    errs.push(format!("缺少能力: {}", miss.join(",")));
                }
                if !errs.is_empty() {
                    spec.valid = false;
                    spec.error = errs.join("; ");
                } else if spec.type_ == "app" {
                    if let Some(p) = spec.port {
                        if let Some(owner) = ports.get(&p) {
                            spec.valid = false;
                            spec.error = format!("端口 {} 与 {} 冲突", p, owner);
                        } else {
                            ports.insert(p, spec.id.clone());
                        }
                    }
                }
                match found_idx.get(&id) {
                    Some(&idx) => found[idx] = spec,
                    None => {
                        found_idx.insert(id.clone(), found.len());
                        found.push(spec);
                    }
                }
            }
        }
    }
    let mut by_dir = HashMap::new();
    let mut map = HashMap::new();
    let mut order = Vec::new();
    for spec in found {
        if let Some(base) = spec.dir.file_name().and_then(|s| s.to_str()) {
            by_dir.insert(base.to_string(), spec.id.clone());
        }
        order.push(spec.id.clone());
        map.insert(spec.id.clone(), spec);
    }
    let mut reg = REG.write().unwrap();
    reg.order = order;
    reg.map = map;
    reg.by_port = ports;
    reg.by_dir = by_dir;
}

pub fn get_tool(id: &str) -> Option<ToolSpec> {
    REG.read().unwrap().map.get(id).cloned()
}

pub fn list_tools() -> Vec<ToolSpec> {
    let reg = REG.read().unwrap();
    reg.order.iter().filter_map(|id| reg.map.get(id).cloned()).collect()
}

pub fn get_by_port(port: i64) -> Option<String> {
    REG.read().unwrap().by_port.get(&port).cloned()
}

pub fn get_tool_by_dir(dir_name: &str) -> Option<ToolSpec> {
    let reg = REG.read().unwrap();
    let id = reg.by_dir.get(dir_name)?;
    reg.map.get(id).cloned()
}

/// 校验磁盘上的候选工具目录(声明 id 一致、字段合法、入口文件存在、端口不冲突)
pub fn validate_tool_dir(id: &str, dir: &Path, prefix: &str, check_port: bool) -> Result<Manifest, String> {
    let decl_file = ["manifest.json", "tool.json"]
        .iter()
        .map(|n| dir.join(n))
        .find(|f| f.exists())
        .ok_or_else(|| format!("{}缺少声明文件(tool.json/manifest.json)", prefix))?;
    let raw: Value = fs::read_to_string(&decl_file)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .ok_or_else(|| format!("{}声明文件解析失败", prefix))?;
    if !raw.is_object() {
        return Err(format!("{}声明文件需为 JSON 对象", prefix));
    }
    if let Some(v) = raw.get("id") {
        if !v.is_null() {
            let s = js_string(v);
            if !s.is_empty() && s != id {
                return Err(format!("{}声明 id({}) 与工具目录 id({}) 不一致", prefix, s, id));
            }
        }
    }
    let errs = validate(&raw);
    if !errs.is_empty() {
        return Err(format!("{}{}", prefix, errs.join("; ")));
    }
    let norm = normalize_manifest(Some(&raw), id);
    if norm.type_ == "static" {
        let idx = dir.join("site").join("index.html");
        let ok = real_inside(dir, &idx).map(|r| r.is_file()).unwrap_or(false);
        if !ok {
            return Err(format!("{}static 型缺少 site/index.html", prefix));
        }
    } else if norm.type_ == "app" {
        let mut entry_rel = String::new();
        if let Some(e) = raw.get("entry") {
            if truthy(e) {
                entry_rel = js_string(e);
            }
        }
        if entry_rel.is_empty() {
            if let Some(arg1) = norm.cmd.get(1) {
                let re = regex::Regex::new(r"\.(m?js|cjs|py|ts)$").unwrap();
                let re_i = regex::RegexBuilder::new(r"\.(m?js|cjs|py|ts)$").case_insensitive(true).build().unwrap();
                let _ = re;
                if re_i.is_match(arg1) {
                    entry_rel = arg1.clone();
                }
            }
        }
        if !entry_rel.is_empty() {
            let stripped = entry_rel.strip_prefix("./").unwrap_or(&entry_rel);
            let rel = safe_rel_path(stripped).map_err(|_| format!("{}app 入口路径非法: {}", prefix, entry_rel))?;
            let f = dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
            let ok = real_inside(dir, &f).map(|r| r.is_file()).unwrap_or(false);
            if !ok {
                return Err(format!("{}app 型缺少入口文件 {}", prefix, entry_rel));
            }
        }
        if check_port {
            if let Some(p) = norm.port {
                if let Some(owner) = get_by_port(p) {
                    if owner != id {
                        return Err(format!("{}端口 {} 与 {} 冲突", prefix, p, owner));
                    }
                }
            }
        }
    }
    Ok(norm)
}

// 自动生成的最小可运行示例(app 型在线添加的起点，Python 标准库，镜像不依赖 Node)
const EXAMPLE_SERVER: &str = r#"#!/usr/bin/env python3
# 自动生成的示例工具(可替换成你的代码)
# 规则:监听 127.0.0.1:<端口>,提供一个 /health 健康检查。
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1] if len(sys.argv) > 1 else "8100")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps(
            {"ok": True, "path": self.path, "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
            ensure_ascii=False,
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)


if __name__ == "__main__":
    print("example tool listening on :%d" % PORT, flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
"#;

/// 在线创建工具:先整体校验 → 建目录 + 写 tool.json → 重扫;任何失败清理新建目录
pub fn create_tool(spec: &Value) -> Result<ToolSpec, String> {
    let Some(obj) = spec.as_object() else {
        return Err("需要 tool.json 内容(JSON 对象)".to_string());
    };
    let type_ = match obj.get("type").and_then(|v| v.as_str()) {
        Some("link") => "link",
        Some("static") => "static",
        _ => "app",
    };
    let name = obj.get("name").map(js_string).unwrap_or_default();
    if name.trim().is_empty() {
        return Err("缺少 name(工具名称)".to_string());
    }
    let mut id = obj.get("id").map(js_string).unwrap_or_default();
    if id.is_empty() {
        id = format!("tool-{}", base36(crate::util::now_ms() as u64));
    }
    let id = assert_tool_id(&id, "工具 id")?;
    if get_tool(&id).is_some() {
        return Err(format!("工具已存在: {}", id));
    }
    let dir = tool_dir(tools_dir(), &id)?;
    if dir.exists() {
        return Err(format!("目录已存在(冲突): {}", dir.display()));
    }
    let mut eff = obj.clone();
    eff.insert("id".into(), Value::String(id.clone()));
    eff.insert("type".into(), Value::String(type_.to_string()));
    // 自动分配端口
    if type_ == "app" && !eff.get("port").map(truthy).unwrap_or(false) {
        let mut chosen = None;
        for p in TOOL_PORT_MIN..=TOOL_PORT_MAX {
            if get_by_port(p).is_none() {
                chosen = Some(p);
                break;
            }
        }
        let Some(p) = chosen else {
            return Err(format!("工具端口段({}-{})已满", TOOL_PORT_MIN, TOOL_PORT_MAX));
        };
        eff.insert("port".into(), Value::from(p));
    }
    let has_cmd = matches!(eff.get("cmd"), Some(Value::Array(a)) if !a.is_empty());
    let has_declared_entry = type_ == "app"
        && eff.get("runtime").map(truthy).unwrap_or(false)
        && eff.get("entry").map(truthy).unwrap_or(false)
        && !has_cmd;
    let need_example = type_ == "app" && !has_declared_entry && !has_cmd;
    let mut to_validate = eff.clone();
    if need_example {
        let port = eff.get("port").map(js_string).unwrap_or_default();
        to_validate.insert("cmd".into(), json!(["python3", "server.py", port]));
    }
    let mut errs = validate(&Value::Object(to_validate.clone()));
    if type_ == "app" {
        if let Some(p) = eff.get("port").and_then(|v| v.as_i64()) {
            if let Some(owner) = get_by_port(p) {
                errs.push(format!("端口 {} 与 {} 冲突", p, owner));
            }
        }
    }
    if !errs.is_empty() {
        return Err(format!("配置无效: {}", errs.join("; ")));
    }
    let cleanup = || {
        let _ = fs::remove_dir_all(&dir);
        scan_tools();
    };
    if let Err(e) = fs::create_dir_all(&dir) {
        return Err(e.to_string());
    }
    if need_example {
        let port = eff.get("port").map(js_string).unwrap_or_default();
        if let Err(e) = fs::write(dir.join("server.py"), EXAMPLE_SERVER) {
            cleanup();
            return Err(e.to_string());
        }
        eff.insert("cmd".into(), json!(["python3", "server.py", port]));
    }
    if type_ == "static" {
        let site = dir.join("site");
        if let Err(e) = fs::create_dir_all(&site) {
            cleanup();
            return Err(e.to_string());
        }
        if !site.join("index.html").exists() {
            let nm = eff.get("name").map(js_string).unwrap_or_default();
            let nm = if nm.is_empty() { id.clone() } else { nm };
            let html = format!(
                "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"UTF-8\"><title>{}</title></head><body><h1>{}</h1></body></html>\n",
                nm, nm
            );
            if let Err(e) = fs::write(site.join("index.html"), html) {
                cleanup();
                return Err(e.to_string());
            }
        }
    }
    let mut write_spec = eff.clone();
    if type_ == "app" && has_declared_entry {
        write_spec.remove("type");
    }
    if let Err(e) = fs::write(dir.join("tool.json"), util::pretty(&Value::Object(write_spec))) {
        cleanup();
        return Err(e.to_string());
    }
    scan_tools();
    match get_tool(&id) {
        Some(t) if t.valid => Ok(t),
        Some(t) => {
            cleanup();
            Err(format!("配置无效: {}", t.error))
        }
        None => {
            cleanup();
            Err("配置无效: 未知".to_string())
        }
    }
}

/// 在线删除工具:删目录 → 重扫;挂载点删除失败时仅解除托管
pub fn remove_tool(id: &str) -> Result<Value, String> {
    let safe_id = assert_tool_id(id, "工具 id")?;
    let t = get_tool(&safe_id);
    let mut dir_kept = false;
    if t.is_none() {
        let dir = tool_dir(tools_dir(), &safe_id)?;
        if dir.exists() {
            if fs::remove_dir_all(&dir).is_err() {
                dir_kept = true;
                mark_removed(&safe_id);
            }
        }
        restore_tool(&safe_id);
        scan_tools();
        return Ok(json!({"removed": true, "dirKept": dir_kept, "ghost": true}));
    }
    let t = t.unwrap();
    if fs::remove_dir_all(&t.dir).is_err() {
        dir_kept = true;
        mark_removed(&safe_id);
    }
    scan_tools();
    Ok(json!({"removed": true, "dirKept": dir_kept}))
}

/// 更新工具显示信息(名称/图标/分组/描述/link url)
pub fn update_tool_meta(id: &str, patch: &Value) -> Result<ToolSpec, String> {
    let Some(t) = get_tool(id) else {
        return Err(format!("工具不存在或配置无效: {}", id));
    };
    if !t.valid {
        return Err(format!("工具不存在或配置无效: {}", id));
    }
    let file = if t.dir.join("manifest.json").exists() {
        t.dir.join("manifest.json")
    } else {
        t.dir.join("tool.json")
    };
    if !file.exists() {
        return Err(format!("缺少声明文件: {}", file.display()));
    }
    let mut spec = fs::read_to_string(&file)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .ok_or_else(|| "声明文件解析失败".to_string())?;
    let mut n = Map::new();
    if let Some(v) = patch.get("name") {
        let name = util::js_string_or_empty(Some(v)).trim().to_string();
        if name.is_empty() {
            return Err("名称不能为空".to_string());
        }
        n.insert("name".into(), Value::String(name));
    }
    if let Some(v) = patch.get("icon") {
        let s = util::js_string_or_empty(Some(v)).trim().to_string();
        n.insert("icon".into(), Value::String(if s.is_empty() { "🧰".to_string() } else { s }));
    }
    if let Some(v) = patch.get("group") {
        let s = util::js_string_or_empty(Some(v)).trim().to_string();
        n.insert("group".into(), Value::String(if s.is_empty() { "工具".to_string() } else { s }));
    }
    if let Some(v) = patch.get("desc") {
        let s = util::js_string_or_empty(Some(v)).trim().to_string();
        n.insert("desc".into(), Value::String(s));
    }
    if let Some(v) = patch.get("url") {
        if spec.get("type").and_then(|x| x.as_str()) != Some("link") {
            return Err("仅 link 型(快捷方式)支持修改链接".to_string());
        }
        let u = assert_link_url(&util::js_string_or_empty(Some(v)))?;
        n.insert("url".into(), Value::String(u));
    }
    if n.is_empty() {
        return Err("没有可更新的字段".to_string());
    }
    for (k, v) in n {
        spec.insert(k, v);
    }
    let text = format!("{}\n", util::pretty(&Value::Object(spec)));
    fs::write(&file, text).map_err(|e| e.to_string())?;
    scan_tools();
    match get_tool(id) {
        Some(nt) if nt.valid => Ok(nt),
        Some(nt) => Err(format!("更新后工具配置无效: {}", nt.error)),
        None => Err("更新后工具配置无效: 未知".to_string()),
    }
}

pub fn _unused() {
    let _ = data_dir();
    let _ = is_valid_tool_id("x");
}
