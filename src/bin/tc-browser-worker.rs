// tc-browser-worker.rs - 独立 headless Chromium worker 入口
fn health_check(port: u16) -> ! {
    use std::io::{Read, Write};
    let ok = (|| -> bool {
        let mut s = match std::net::TcpStream::connect(("127.0.0.1", port)) {
            Ok(s) => s,
            Err(_) => return false,
        };
        let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(3)));
        let req = format!("GET /health HTTP/1.0\r\nHost: 127.0.0.1:{}\r\n\r\n", port);
        if s.write_all(req.as_bytes()).is_err() {
            return false;
        }
        let mut buf = String::new();
        let _ = s.read_to_string(&mut buf);
        buf.contains("\"connected\":true")
    })();
    std::process::exit(if ok { 0 } else { 1 });
}

#[tokio::main]
async fn main() {
    if std::env::args().nth(1).as_deref() == Some("--health") {
        let port = std::env::var("PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(8201);
        health_check(port);
    }
    if let Err(e) = tools_center::worker::run().await {
        eprintln!("[browser-worker] 启动失败: {}", e);
        std::process::exit(1);
    }
}
