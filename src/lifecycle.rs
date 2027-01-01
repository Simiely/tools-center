// lifecycle.rs - 工具生命周期状态管理(独立于注册表):removed/paused 标记持久化
use crate::config::data_dir;
use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

struct State {
    removed: BTreeSet<String>,
    paused: BTreeSet<String>,
}

fn removed_file() -> PathBuf {
    data_dir().join("removed-tools.json")
}
fn paused_file() -> PathBuf {
    data_dir().join("paused-tools.json")
}

fn load_set(file: &PathBuf) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    if let Ok(text) = fs::read_to_string(file) {
        if let Ok(arr) = serde_json::from_str::<Vec<String>>(&text) {
            for s in arr {
                out.insert(s);
            }
        }
    }
    out
}

fn save_set(file: &PathBuf, set: &BTreeSet<String>) {
    let _ = fs::create_dir_all(data_dir());
    let arr: Vec<&String> = set.iter().collect();
    if let Ok(s) = serde_json::to_string(&arr) {
        let _ = fs::write(file, s);
    }
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(|| {
    Mutex::new(State {
        removed: load_set(&removed_file()),
        paused: load_set(&paused_file()),
    })
});

pub fn is_paused(id: &str) -> bool {
    STATE.lock().unwrap().paused.contains(id)
}

pub fn set_paused(id: &str, paused: bool) -> bool {
    {
        let mut st = STATE.lock().unwrap();
        if paused {
            st.paused.insert(id.to_string());
        } else {
            st.paused.remove(id);
        }
        save_set(&paused_file(), &st.paused);
    }
    true
}

pub fn is_removed(id: &str) -> bool {
    STATE.lock().unwrap().removed.contains(id)
}

pub fn restore_tool(id: &str) -> bool {
    {
        let mut st = STATE.lock().unwrap();
        st.removed.remove(id);
        save_set(&removed_file(), &st.removed);
    }
    true
}

pub fn mark_removed(id: &str) -> bool {
    {
        let mut st = STATE.lock().unwrap();
        st.removed.insert(id.to_string());
        save_set(&removed_file(), &st.removed);
    }
    true
}
