// core.rs - Rust 版核心纯逻辑测试(不依赖网络/端口,可离线运行)
use serde_json::json;
use std::fs;
use tools_center::ai::policy::{assert_tool_mutation_allowed, authorize_ai_invocation, normalize_ai_scope};
use tools_center::ai::tokens::AiToken;
use tools_center::auth::{hash_pass, scrypt_hash};
use tools_center::capabilities::scopes::{
    browser_action_allowed, required_scope_for_browser_action, scope_satisfies,
    validate_capability_declaration,
};
use tools_center::data_classify::{classify_dir_files, glob_match};
use tools_center::manifest::{assert_link_url, compare_version, normalize_manifest, validate_manifest};
use tools_center::safe_path::{assert_tool_id, is_inside, safe_rel_path};
use tools_center::util::{base36, js_string, random_base64url, random_hex, truthy};
use tools_center::ziputil::{normalize_entry_name, zip_pack, zip_unpack, ZipIn};

fn tmp_dir(tag: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!(
        "tc-test-{}-{}-{}",
        tag,
        std::process::id(),
        random_hex(4)
    ));
    fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn manifest_static_and_app_normalize() {
    let s = json!({"id":"site-a","name":"站点","type":"static"});
    let r = validate_manifest(&s);
    assert_eq!(r["ok"], true);
    assert_eq!(r["normalized"]["type"], "static");
    assert_eq!(r["normalized"]["port"], serde_json::Value::Null);

    let a = json!({"id":"app-a","name":"应用","runtime":"python","entry":"server.py","port":8123,"capabilities":["storage"]});
    let n = normalize_manifest(Some(&a), "fallback");
    assert_eq!(n.type_, "app");
    assert_eq!(n.cmd, vec!["python3".to_string(), "server.py".to_string(), "8123".to_string()]);
    assert_eq!(n.cap_strings(), vec!["storage".to_string()]);
    assert!(tools_center::manifest::validate(&a).is_empty());
    let old_node = json!({"id":"old-node","name":"旧 Node 工具","runtime":"node","entry":"server.mjs","port":8124});
    assert!(tools_center::manifest::validate(&old_node).iter().any(|e| e.contains("runtime 仅支持")));

    let link = json!({"id":"l-a","name":"链接","type":"link","url":"https://example.com"});
    let ln = normalize_manifest(Some(&link), "x");
    assert_eq!(ln.type_, "link");
    assert_eq!(ln.link_url, "https://example.com");
    assert_eq!(assert_link_url("javascript:alert(1)").is_err(), true);
    assert_eq!(assert_link_url("https://example.com/x").unwrap(), "https://example.com/x");

    // Rust 原生工具：runtime=rust 直接执行入口二进制，端口作为 argv[1]
    let rs = json!({"id":"rs-a","name":"原生应用","runtime":"rust","entry":"bin/demo","port":8101,"health":"/health","capabilities":["browser:read"]});
    assert!(tools_center::manifest::validate(&rs).is_empty());
    let rn = normalize_manifest(Some(&rs), "fallback");
    assert_eq!(rn.cmd, vec!["./bin/demo".to_string(), "8101".to_string()]);
    assert_eq!(rn.cap_strings(), vec!["browser:read".to_string()]);
    let rs_abs = json!({"id":"rs-b","name":"原生应用","runtime":"rust","entry":"./demo","port":8102});
    assert_eq!(normalize_manifest(Some(&rs_abs), "x").cmd, vec!["./demo".to_string(), "8102".to_string()]);
    let rs_bad = json!({"id":"rs-c","name":"原生应用","runtime":"rust","port":8103});
    assert!(tools_center::manifest::validate(&rs_bad).iter().any(|e| e.contains("entry")));
}

#[test]
fn manifest_validation_errors() {
    let bad = json!({"id":"Bad ID","name":"x","type":"app"});
    let errs = tools_center::manifest::validate(&bad);
    assert!(errs.iter().any(|e| e.contains("id 需为")));
    assert!(errs.iter().any(|e| e.contains("cmd")));
    assert!(errs.iter().any(|e| e.contains("port")));
    let r = validate_manifest(&bad);
    assert_eq!(r["ok"], false);
    assert!(r["normalized"].is_null());

    let bad_caps = json!({"id":"a-b","name":"x","type":"app","cmd":["python3","server.py"],"port":8101,"capabilities":["browser:read","root"]});
    let errs2 = tools_center::manifest::validate(&bad_caps);
    assert!(errs2.iter().any(|e| e.contains("root")));
}

#[test]
fn capabilities_scope_rules() {
    assert_eq!(required_scope_for_browser_action("open"), Some("browser:read"));
    assert_eq!(required_scope_for_browser_action("click"), Some("browser:interact"));
    assert_eq!(required_scope_for_browser_action("eval"), None);
    assert!(scope_satisfies("browser:interact", "browser:read"));
    assert!(!scope_satisfies("browser:read", "browser:interact"));
    assert!(browser_action_allowed("browser:interact", "fill"));
    assert!(!browser_action_allowed("browser:read", "fill"));
    let e1 = validate_capability_declaration("app", Some(&json!(["storage"])));
    assert!(e1.is_empty());
    let e2 = validate_capability_declaration("static", Some(&json!(["storage"])));
    assert!(!e2.is_empty());
    let e3 = validate_capability_declaration("link", Some(&json!(["browser:read"])));
    assert!(!e3.is_empty());
    let e4 = validate_capability_declaration("app", Some(&json!(["unknown"])));
    assert!(!e4.is_empty());
}

#[test]
fn ai_token_scope_policy() {
    assert_eq!(normalize_ai_scope("read"), "read");
    assert_eq!(normalize_ai_scope("author"), "author");
    assert_eq!(normalize_ai_scope("write"), "write");
    assert_eq!(normalize_ai_scope("weird"), "read");
    let read_tok = AiToken { id: "t1".into(), name: "ro".into(), scope: "read".into() };
    let write_def = json!({"name":"deploy_tool","annotations":{"readOnlyHint":false}});
    let read_def = json!({"name":"list_tools","annotations":{"readOnlyHint":true}});
    assert!(authorize_ai_invocation(Some(&read_tok), Some(&read_def)).is_ok());
    let err = authorize_ai_invocation(Some(&read_tok), Some(&write_def)).unwrap_err();
    assert_eq!(err.status, 403);
    assert_eq!(err.code.as_deref(), Some("forbidden"));
    let author_tok = AiToken { id: "t2".into(), name: "au".into(), scope: "author".into() };
    assert!(authorize_ai_invocation(Some(&author_tok), Some(&write_def)).is_ok());
    let m = assert_tool_mutation_allowed(Some(&read_tok), "x", "update").unwrap_err();
    assert_eq!(m.status, 403);
}

#[test]
fn zip_roundtrip_and_traversal() {
    let files = vec![
        ZipIn { name: "tool.json".into(), data: br#"{"id":"z"}"#.to_vec(), mtime_ms: 1_700_000_000_000 },
        ZipIn { name: "site/index.html".into(), data: b"<h1>hi</h1>".to_vec(), mtime_ms: 1_700_000_000_000 },
    ];
    let zip = zip_pack(&files);
    let out = zip_unpack(&zip).unwrap();
    assert_eq!(out.len(), 2);
    assert_eq!(out[0].name, "tool.json");
    assert_eq!(out[0].data, files[0].data);
    assert_eq!(out[1].name, "site/index.html");
    assert_eq!(normalize_entry_name("../evil.txt").is_err(), true);
    assert_eq!(normalize_entry_name("/abs.txt").is_err(), true);
    assert_eq!(normalize_entry_name("./ok/a.txt").unwrap(), "ok/a.txt");
}

#[test]
fn safe_path_rules() {
    assert!(assert_tool_id("good-id-1", "id").is_ok());
    assert!(assert_tool_id("Bad_ID", "id").is_err());
    assert!(safe_rel_path("a/b.txt").is_ok());
    assert!(safe_rel_path("../x").is_err());
    assert!(safe_rel_path("/etc/passwd").is_err());
    assert!(is_inside(std::path::Path::new("/a/b"), std::path::Path::new("/a/b/c")));
    assert!(!is_inside(std::path::Path::new("/a/b"), std::path::Path::new("/a/bc")));
}

#[test]
fn util_and_auth_hash_compat() {
    assert_eq!(base36(0), "0");
    assert_eq!(base36(35), "z");
    assert_eq!(base36(36), "10");
    assert_eq!(random_hex(16).len(), 32);
    assert_eq!(random_base64url(12).len(), 16);
    assert!(truthy(&json!(1)));
    assert!(!truthy(&json!(0)));
    assert!(!truthy(&json!("")));
    assert_eq!(js_string(&json!(null)), "null");
    assert_eq!(tools_center::util::js_string_or_empty(Some(&json!(null))), "");
    assert_eq!(js_string(&json!(true)), "true");
    assert_eq!(js_string(&json!(12)), "12");
    // 旧版 sha256 兼容
    assert_eq!(hash_pass(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    // scrypt 输出稳定且为 64 hex
    let h = scrypt_hash("pass123", "salt456");
    assert_eq!(h.len(), 64);
    assert_eq!(h, scrypt_hash("pass123", "salt456"));
    assert_ne!(h, scrypt_hash("pass123", "salt789"));
}

#[test]
fn version_compare() {
    assert_eq!(compare_version("0.20.3", "0.20.3"), 0);
    assert_eq!(compare_version("0.20.3", "0.20.2"), 1);
    assert_eq!(compare_version("0.9.0", "0.10.0"), -1);
}

#[test]
fn glob_and_classify() {
    assert!(glob_match("data/a.json", "data/**"));
    assert!(glob_match("db.sqlite", "*.sqlite"));
    assert!(glob_match("logs/2027-01-01.log", "logs/*.log"));
    assert!(!glob_match("src/main.rs", "data/**"));
    let d = tmp_dir("classify");
    fs::create_dir_all(d.join("data")).unwrap();
    fs::create_dir_all(d.join("cache")).unwrap();
    fs::write(d.join("data/app.db"), b"hello").unwrap();
    fs::write(d.join("a.tmp"), b"x").unwrap();
    fs::write(d.join("tool.json"), b"{}").unwrap();
    fs::write(d.join("main.js"), b"console.log(1)").unwrap();
    let r = classify_dir_files(&d, &["data/app.db".to_string()]);
    let data_names: Vec<&str> = r.data.iter().map(|f| f.rel.as_str()).collect();
    assert!(data_names.contains(&"data/app.db"));
    assert!(r.prog_size > 0);
    assert!(r.data_size > 0);
    let junk_names: Vec<&str> = r.junk.iter().map(|f| f.rel.as_str()).collect();
    assert!(junk_names.contains(&"a.tmp"));
}
