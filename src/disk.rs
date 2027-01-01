// disk.rs - 磁盘残留管理(存储管理核心业务):扫描/清理/只清数据/恢复托管
use crate::config::tools_dir;
use crate::data_classify::classify_dir_files;
use crate::lifecycle::{is_paused, is_removed, mark_removed, restore_tool, set_paused};
use crate::manager;
use crate::registry::{get_tool, get_tool_by_dir, scan_tools};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::Path;

fn is_mount_point(dir: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let Ok(s1) = fs::metadata(dir) else { return false };
        let Ok(parent) = dir.parent().ok_or(()) else { return false };
        let Ok(s2) = fs::metadata(parent) else { return false };
        s1.dev() != s2.dev()
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        false
    }
}

/// 磁盘残留清单:tools/ 下所有目录及状态分类
pub fn scan_disk() -> Vec<Value> {
    let mut out = Vec::new();
    let root = tools_dir();
    if !root.exists() {
        return out;
    }
    let Ok(rd) = fs::read_dir(root) else { return out };
    let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    names.sort();
    for name in names {
        if name.starts_with('.') || name.contains(".pre-restore-") {
            continue;
        }
        let dir = root.join(&name);
        let Ok(st) = fs::metadata(&dir) else { continue };
        if !st.is_dir() {
            continue;
        }
        let t = get_tool_by_dir(&name).or_else(|| get_tool(&name));
        let has_manifest = dir.join("manifest.json").exists() || dir.join("tool.json").exists();
        let mount = is_mount_point(&dir);
        let removed_flag = is_removed(&name) || t.as_ref().map(|x| is_removed(&x.id)).unwrap_or(false);
        let paused_flag = is_paused(&name) || t.as_ref().map(|x| is_paused(&x.id)).unwrap_or(false);
        let (kind, valid, error) = if let Some(t) = &t {
            (
                if t.valid { "managed" } else { "invalid" },
                t.valid,
                t.error.clone(),
            )
        } else if removed_flag {
            ("removed", false, "已解除托管(物理目录保留)".to_string())
        } else if has_manifest {
            ("invalid", false, "配置无效(未扫描进注册表)".to_string())
        } else if mount {
            ("ghost", false, "无 manifest 且为独立挂载点,需在宿主层处理".to_string())
        } else {
            ("ghost", false, "无 manifest,扫描跳过(幽灵目录)".to_string())
        };
        let declared = t.as_ref().map(|x| x.data_files.clone()).unwrap_or_default();
        let cls = classify_dir_files(&dir, &declared);
        let data_alone = kind != "managed" && cls.data_size > 0;
        let mut m = Map::new();
        m.insert("dir".into(), Value::String(name.clone()));
        m.insert("id".into(), Value::String(t.as_ref().map(|x| x.id.clone()).unwrap_or_else(|| name.clone())));
        m.insert("name".into(), Value::String(t.as_ref().map(|x| x.name.clone()).unwrap_or_else(|| name.clone())));
        m.insert("kind".into(), Value::String(kind.into()));
        m.insert("valid".into(), Value::Bool(valid));
        m.insert("error".into(), Value::String(error));
        m.insert("hasManifest".into(), Value::Bool(has_manifest));
        m.insert("removed".into(), Value::Bool(removed_flag));
        m.insert("paused".into(), Value::Bool(paused_flag));
        m.insert("mount".into(), Value::Bool(mount));
        m.insert(
            "type".into(),
            t.as_ref().map(|x| Value::String(x.type_.clone())).unwrap_or(Value::Null),
        );
        m.insert(
            "port".into(),
            t.as_ref().and_then(|x| x.port).map(Value::from).unwrap_or(Value::Null),
        );
        m.insert("icon".into(), Value::String(t.as_ref().map(|x| x.icon.clone()).unwrap_or_else(|| "🧰".into())));
        m.insert("group".into(), Value::String(t.as_ref().map(|x| x.group.clone()).unwrap_or_else(|| "工具".into())));
        m.insert("desc".into(), Value::String(t.as_ref().map(|x| x.desc.clone()).unwrap_or_default()));
        let url = match &t {
            Some(x) if x.type_ == "link" => x.url.clone(),
            _ => String::new(),
        };
        m.insert("url".into(), Value::String(url));
        m.insert("size".into(), Value::from(cls.prog_size + cls.data_size + cls.junk_size));
        m.insert("progSize".into(), Value::from(cls.prog_size));
        m.insert("dataSize".into(), Value::from(cls.data_size));
        m.insert("junkSize".into(), Value::from(cls.junk_size));
        m.insert("dataFiles".into(), Value::Array(cls.data.iter().map(|f| f.to_json()).collect()));
        m.insert("junkFiles".into(), Value::Array(cls.junk.iter().map(|f| f.to_json()).collect()));
        m.insert("dataAlone".into(), Value::Bool(data_alone));
        out.push(Value::Object(m));
    }
    out
}

/// 物理清理磁盘残留
pub fn cleanup_disk(dirs: &[Value]) -> Vec<Value> {
    let mut results = Vec::new();
    for raw in dirs {
        let name = util_string(raw).trim().to_string();
        let illegal = name.is_empty()
            || name.starts_with('.')
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains('\\');
        if illegal {
            results.push(json!({"dir": name, "removed": false, "dirKept": true, "error": "非法目录名"}));
            continue;
        }
        let dir = tools_dir().join(&name);
        let t = get_tool_by_dir(&name).or_else(|| get_tool(&name));
        let mut removed = false;
        let mut err = String::new();
        if dir.exists() {
            if let Err(e) = fs::remove_dir_all(&dir) {
                let msg = e.to_string();
                let re = regex::RegexBuilder::new(r"EBUSY|EPERM|busy|locked").case_insensitive(true).build().unwrap();
                err = if re.is_match(&msg) {
                    "目录被占用或为 Docker 挂载点,需在宿主机处理(删除挂载源或改 compose)".to_string()
                } else {
                    msg
                };
            }
        }
        removed = !dir.exists();
        if removed {
            restore_tool(&name);
            set_paused(&name, false);
            if let Some(t) = &t {
                if !t.id.is_empty() && t.id != name {
                    restore_tool(&t.id);
                    set_paused(&t.id, false);
                }
            }
        } else {
            mark_removed(&name);
            if let Some(t) = &t {
                if !t.id.is_empty() && t.id != name {
                    mark_removed(&t.id);
                }
            }
            if err.is_empty() {
                err = "目录删除失败(可能被占用或为挂载点)".to_string();
            }
        }
        let mut item = Map::new();
        item.insert("dir".into(), Value::String(name));
        item.insert("removed".into(), Value::Bool(removed));
        item.insert("dirKept".into(), Value::Bool(!removed));
        if !err.is_empty() {
            item.insert("error".into(), Value::String(err));
        }
        results.push(Value::Object(item));
    }
    scan_tools();
    results
}

/// 清理(协调):托管 app 工具先停进程再删
pub async fn clean_with_stop(dirs: &[Value]) -> Vec<Value> {
    for d in dirs {
        let key = util_string(d);
        if let Some(t) = get_tool_by_dir(&key).or_else(|| get_tool(&key)) {
            if t.type_ == "app" {
                manager::stop(&t.id).await;
            }
        }
    }
    let results = cleanup_disk(dirs);
    manager::reconcile_all().await;
    results
}

/// 只清理数据文件(保留程序)
pub fn clean_data_files(dir_name: &str) -> Value {
    let name = dir_name.trim().to_string();
    let illegal = name.is_empty()
        || name.starts_with('.')
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\');
    if illegal {
        return json!({"dir": name, "removed": [], "error": "非法目录名"});
    }
    let dir = tools_dir().join(&name);
    if !dir.exists() {
        return json!({"dir": name, "removed": [], "error": "目录不存在"});
    }
    let t = get_tool_by_dir(&name).or_else(|| get_tool(&name));
    let declared = t.as_ref().map(|x| x.data_files.clone()).unwrap_or_default();
    let cls = classify_dir_files(&dir, &declared);
    let mut removed: Vec<Value> = Vec::new();
    let dir_abs = std::path::absolute(&dir).unwrap_or_else(|_| dir.clone());
    for f in &cls.data {
        let full = dir.join(f.rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        let full_abs = std::path::absolute(&full).unwrap_or_else(|_| full.clone());
        if !full_abs.starts_with(&dir_abs) {
            continue;
        }
        if fs::remove_file(&full).is_ok() {
            removed.push(json!({"rel": f.rel, "size": f.size}));
        }
        if let Some(p) = full.parent() {
            if p != dir {
                if let Ok(mut r) = fs::read_dir(p) {
                    if r.next().is_none() {
                        let _ = fs::remove_dir(p);
                    }
                }
            }
        }
    }
    scan_tools();
    let partial = removed.len() != cls.data.len();
    let mut out = Map::new();
    out.insert("dir".into(), Value::String(name));
    out.insert("removed".into(), Value::Array(removed));
    if partial {
        out.insert(
            "error".into(),
            Value::String("部分数据文件删除失败(可能被占用),其余已清理".into()),
        );
    }
    Value::Object(out)
}

fn util_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        other => crate::util::js_string(other),
    }
}
