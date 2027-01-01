// logger.rs - 工具日志:写文件(按天滚动,保留 N 天)+ 内存环形缓冲(最近 N 行)
use crate::config::{logs_dir, LOG_KEEP_DAYS, LOG_MEM_LINES};
use crate::util::local_date_ymd;
use chrono::{Local, TimeZone};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, BufReader};

struct LogState {
    mem: HashMap<String, VecDeque<String>>,
    streams: HashMap<String, File>,
}

static STATE: LazyLock<Mutex<LogState>> = LazyLock::new(|| {
    Mutex::new(LogState {
        mem: HashMap::new(),
        streams: HashMap::new(),
    })
});

fn cleanup_old() {
    let dir = logs_dir();
    let Ok(rd) = fs::read_dir(dir) else { return };
    let cutoff = crate::util::now_ms() - LOG_KEEP_DAYS * 86400000;
    let re = regex::Regex::new(r"^(.+)-(\d{4}-\d{2}-\d{2})\.log$").unwrap();
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if let Some(c) = re.captures(&name) {
            if let Ok(nd) = chrono::NaiveDate::parse_from_str(&c[2], "%Y-%m-%d") {
                if let Some(dt) = nd.and_hms_opt(0, 0, 0) {
                    let ms = chrono::Utc.from_utc_datetime(&dt).timestamp_millis();
                    if ms < cutoff {
                        let _ = fs::remove_file(ent.path());
                    }
                }
            }
        }
    }
}

fn file_mtime_ms(p: &PathBuf) -> Option<i64> {
    fs::metadata(p)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

/// 首次写入前准备:建目录;若现有日志不是今天则滚动为 <id>-<日期>.log
fn ensure_stream(id: &str) {
    let dir = logs_dir();
    let _ = fs::create_dir_all(dir);
    let mut st = STATE.lock().unwrap();
    if !st.streams.contains_key(id) {
        let f = dir.join(format!("{}.log", id));
        if let Some(mt) = file_mtime_ms(&f) {
            let today = local_date_ymd(crate::util::now_ms());
            let mt_day = local_date_ymd(mt);
            if mt_day != today {
                let old = dir.join(format!("{}-{}.log", id, mt_day));
                let _ = fs::rename(&f, old);
            }
        }
        if let Ok(file) = OpenOptions::new().create(true).append(true).open(&f) {
            st.streams.insert(id.to_string(), file);
        }
        st.mem.insert(id.to_string(), VecDeque::new());
        drop(st);
        cleanup_old();
    }
}

fn push_line(id: &str, line: &str) {
    ensure_stream(id);
    let now = crate::util::now_ms();
    let hms = crate::util::local_time_hms(now);
    // 使用 UTC 时间与 JS toISOString().slice(11,19) 对齐
    let iso = crate::util::iso_now();
    let ts = if iso.len() >= 19 { &iso[11..19] } else { hms.as_str() };
    let l = format!("[{}] {}", ts, line);
    let mut st = STATE.lock().unwrap();
    if let Some(arr) = st.mem.get_mut(id) {
        arr.push_back(l.clone());
        while arr.len() > LOG_MEM_LINES {
            arr.pop_front();
        }
    }
    if let Some(f) = st.streams.get_mut(id) {
        let _ = f.write_all(format!("{}\n", l).as_bytes());
    }
}

/// 挂接子进程 stdout/stderr → 文件 + 内存
pub fn attach_log_stdout<R: tokio::io::AsyncRead + Unpin + Send + 'static>(id: String, reader: R) {
    tokio::spawn(async move {
        let mut lines = BufReader::new(reader).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if !line.is_empty() {
                push_line(&id, &line);
            }
        }
    });
}

/// 读取最近 N 行:优先内存缓冲;服务重启后内存为空 → 回退读日志文件尾部
pub fn read_log(id: &str, lines: usize) -> Vec<String> {
    {
        let st = STATE.lock().unwrap();
        if let Some(mem) = st.mem.get(id) {
            if !mem.is_empty() {
                let n = mem.len();
                let start = n.saturating_sub(lines);
                return mem.iter().skip(start).cloned().collect();
            }
        }
    }
    let f = logs_dir().join(format!("{}.log", id));
    let Ok(mut file) = fs::File::open(&f) else {
        return vec![];
    };
    let out = (|| -> std::io::Result<Vec<String>> {
        let size = file.metadata()?.len();
        let want = (lines as u64).saturating_mul(200);
        let start = size.saturating_sub(want);
        file.seek(SeekFrom::Start(start))?;
        let mut buf = Vec::new();
        file.read_to_end(&mut buf)?;
        let text = String::from_utf8_lossy(&buf);
        let mut arr: Vec<String> = text
            .split('\n')
            .map(|s| s.trim_end_matches('\r').to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if arr.len() > lines {
            arr = arr.split_off(arr.len() - lines);
        }
        Ok(arr)
    })();
    out.unwrap_or_default()
}

/// 工具被删除时调用:关闭文件流、释放内存缓冲
pub fn detach_log(id: &str) {
    let mut st = STATE.lock().unwrap();
    st.streams.remove(id);
    st.mem.remove(id);
}

pub fn _unused_local() -> i64 {
    Local::now().timestamp()
}
pub fn _unused_sys() -> SystemTime {
    SystemTime::now()
}
