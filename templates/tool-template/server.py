#!/usr/bin/env python3
# 工具模板示例：最小可运行的 app 型工具（Python 标准库，无需第三方依赖）。
# 启动后由 tools-center 平台托管（进程/日志/健康/反代），manifest.json 声明能力。
# 端口由平台作为第一个参数传入（平台按 manifest.port 托管），能力从环境变量读取。
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("PORT", "8150"))

# 能力注入（由平台装配器写入）：
#   CAP_STORAGE_DIR → storage 能力：本工具专属数据目录（平台启动前已创建，持久化，随备份）
platform_storage_dir = os.environ.get("CAP_STORAGE_DIR", "")
# 独立调试时回退到当前目录下的 .data
storage_dir = platform_storage_dir or os.path.join(os.getcwd(), ".data")


class Handler(BaseHTTPRequestHandler):
    def _send(self, obj):
        body = json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        out = {"ok": True, "name": "my-tool", "storageDir": storage_dir or None}
        try:
            if self.path == "/health":
                self._send({"ok": True})
                return
            if self.path == "/note":
                # 数据读写示例：用 storage 能力目录，不写工具代码目录
                f = os.path.join(storage_dir, "note.txt")
                out["note"] = open(f, encoding="utf-8").read() if os.path.exists(f) else ""
        except Exception as e:  # noqa: BLE001
            out["error"] = str(e)
        self._send(out)

    def do_POST(self):
        out = {"ok": True, "name": "my-tool", "storageDir": storage_dir or None}
        try:
            if self.path == "/note":
                length = int(self.headers.get("Content-Length", "0") or "0")
                body = self.rfile.read(max(0, min(length, 4096))).decode("utf-8", errors="replace")
                # 平台托管时 CAP_STORAGE_DIR 已由平台创建；仅独立调试回退 .data 时补建目录
                if not platform_storage_dir:
                    os.makedirs(storage_dir, exist_ok=True)
                with open(os.path.join(storage_dir, "note.txt"), "w", encoding="utf-8") as f:
                    f.write(body[:1000])
                out["saved"] = True
        except Exception as e:  # noqa: BLE001
            out["error"] = str(e)
        self._send(out)

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)


if __name__ == "__main__":
    print("my-tool running on %d" % PORT, flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
