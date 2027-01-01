// main.rs - Tools Center 主程序入口:初始化配置/扫描工具/启动健康轮询/HTTP+WS 服务
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
use std::path::PathBuf;
use tokio::net::TcpListener;
use tools_center::{config, manager, registry, routes};

fn parse_port() -> u16 {
    let from_arg = std::env::args()
        .nth(1)
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n > 0 && *n <= 65535)
        .map(|n| n as u16);
    if let Some(p) = from_arg {
        return p;
    }
    std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n > 0 && *n <= 65535)
        .map(|n| n as u16)
        .unwrap_or(8080)
}

/// 容器健康检查模式:向本机 /api/tools 发一个 HTTP GET,200 即退出 0
fn health_check(port: u16) -> ! {
    use std::io::{Read, Write};
    let ok = (|| -> bool {
        let mut s = match std::net::TcpStream::connect(("127.0.0.1", port)) {
            Ok(s) => s,
            Err(_) => return false,
        };
        let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(3)));
        let req = format!("GET /api/tools HTTP/1.0\r\nHost: 127.0.0.1:{}\r\n\r\n", port);
        if s.write_all(req.as_bytes()).is_err() {
            return false;
        }
        let mut buf = String::new();
        let _ = s.read_to_string(&mut buf);
        buf.starts_with("HTTP/1.1 200") || buf.starts_with("HTTP/1.0 200")
    })();
    std::process::exit(if ok { 0 } else { 1 });
}

#[tokio::main]
async fn main() {
    if std::env::args().nth(1).as_deref() == Some("--health") {
        let port = std::env::var("PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(8080);
        health_check(port);
    }
    let port = parse_port();
    let root: PathBuf = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    config::init(root, port);

    // 准备基础目录
    let _ = std::fs::create_dir_all(config::data_dir());
    let _ = std::fs::create_dir_all(config::tools_dir());
    let _ = std::fs::create_dir_all(config::logs_dir());

    // 能力模块初始化(storage 为内置注册能力)
    let _ = tools_center::capabilities::storage_registered();

    registry::scan_tools();
    tokio::spawn(async {
        let _ = manager::reconcile_all().await;
    });
    manager::start_health_loop();

    let addr = format!("0.0.0.0:{}", port);
    let listener = match TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("监听 {} 失败: {}", addr, e);
            std::process::exit(1);
        }
    };
    println!("软件工具集已启动: http://127.0.0.1:{}", port);
    println!("工具目录: {}", config::tools_dir().display());

    loop {
        let (stream, _peer) = match listener.accept().await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let _ = stream.set_nodelay(true);
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let service = service_fn(move |req| async move {
                let resp = routes::handle(req).await;
                Ok::<_, Infallible>(resp)
            });
            let _ = http1::Builder::new()
                .serve_connection(io, service)
                .with_upgrades()
                .await;
        });
    }
}
