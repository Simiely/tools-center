#!/usr/bin/env python3
"""工具边界扫描器：检查工具代码是否相对导入/引用了自身目录之外的路径。

背景：
- 平台后端已迁移为 Rust；旧工具曾按文档 import "../../lib/sdk.js" 等平台内部路径。
- 过渡兼容层 /app/lib 只允许覆盖已证实的旧依赖（sdk.js、core/outbound-http.js）。
- 新工具必须自包含：只允许引用工具自身目录内文件、运行时内置模块、平台注入的
  CAP_BROKER_URL/CAP_TOKEN/CAP_STORAGE_DIR 与端口参数。

用法：
    python tools/repo-kit/check_tool_boundary.py --root . --mode templates
    python tools/repo-kit/check_tool_boundary.py --root /app/tools --mode live --json
    python tools/repo-kit/check_tool_boundary.py --self-test

退出码：
    0 = 无 fail（live 模式下允许命中的 compat 兼容路径）
    1 = 存在 fail 或参数/扫描错误
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import tempfile
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import unquote, urlparse

VERSION = "1.0.0"
SCAN_EXTS = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".py"}
EXCLUDE_DIRS = {"node_modules", "data", ".git", "backups", "dist", "build", "__pycache__", ".venv", "venv", "target"}
LIVE_COMPAT_SUFFIXES = (
    ("lib", "sdk.js"),
    ("lib", "core", "outbound-http.js"),
)

# JS/TS: 静态 import/export from（支持多行）、副作用 import、动态 import()、require()
RE_JS_FROM = re.compile(
    r"""(?:^|[;\n])\s*(?:import|export)\b(?:(?!;)[\s\S])*?\bfrom\s*["']([^"'\n]+)["']""",
    re.MULTILINE,
)
RE_JS_BARE_IMPORT = re.compile(
    r"""(?:^|[;\n])\s*import\s*["']([^"'\n]+)["']""",
    re.MULTILINE,
)
RE_JS_DYNAMIC_IMPORT = re.compile(r"""\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)""")
RE_JS_REQUIRE = re.compile(r"""\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)""")
# Python: 相对导入 from . / .. / ... import
RE_PY_RELATIVE = re.compile(r"^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\b", re.MULTILINE)


@dataclass
class Finding:
    tool: str
    file: str
    line: int
    language: str
    specifier: str
    target: str
    status: str  # ok | compat | fail


def posix(path: Path) -> str:
    return path.as_posix()


def is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def resolve_specifier(file_path: Path, spec: str) -> Path | None:
    """把路径型 specifier 解析为绝对路径；非路径型（裸包名/node: 内置）返回 None。"""
    raw = spec.strip()
    if not raw:
        return None
    if raw.startswith("file://"):
        parsed = urlparse(raw)
        return Path(unquote(parsed.path)).resolve(strict=False)
    if raw.startswith("node:") or raw.startswith("bun:") or raw.startswith("deno:"):
        return None
    if raw.startswith("./") or raw.startswith("../") or raw.startswith("/") or raw.startswith(".\\") or raw.startswith("..\\"):
        return (file_path.parent / raw).resolve(strict=False)
    # 裸包名（含 scoped）：交给运行时/node_modules，不属于路径越界
    return None


def classify(
    tool: str,
    file_path: Path,
    line: int,
    language: str,
    spec: str,
    target: Path,
    tool_dir: Path,
    mode: str,
    tools_root: Path,
) -> Finding:
    rel_file = posix(file_path)
    if is_within(target, tool_dir):
        status = "ok"
    elif mode == "live" and is_live_compat_target(target, tools_root):
        status = "compat"
    else:
        status = "fail"
    return Finding(tool, rel_file, line, language, spec, posix(target), status)


def is_live_compat_target(target: Path, tools_root: Path) -> bool:
    compat_root = tools_root.parent / "lib"
    normalized = target.resolve(strict=False)
    for suffix in LIVE_COMPAT_SUFFIXES:
        if normalized == (compat_root.joinpath(*suffix)).resolve(strict=False):
            return True
    # 容器内绝对路径 /app/lib/...（Windows 本地测试时 Path("/app/lib") 会落到当前盘符根）
    parts = tuple(p for p in target.parts if p not in ("/", "\\"))
    for suffix in LIVE_COMPAT_SUFFIXES:
        if len(parts) >= len(suffix) + 1 and parts[-len(suffix):] == suffix and not is_within(target, tools_root):
            return True
    return False


def scan_js(file_path: Path, tool: str, tool_dir: Path, mode: str, tools_root: Path, text: str, findings: list[Finding]) -> None:
    seen: set[tuple[str, int]] = set()

    def add(spec: str, offset: int) -> None:
        target = resolve_specifier(file_path, spec)
        if target is None:
            return
        line = line_of(text, offset)
        key = (spec, line)
        if key in seen:
            return
        seen.add(key)
        findings.append(classify(tool, file_path, line, "js", spec, target, tool_dir, mode, tools_root))

    for m in RE_JS_FROM.finditer(text):
        add(m.group(1), m.start(1))
    for m in RE_JS_BARE_IMPORT.finditer(text):
        add(m.group(1), m.start(1))
    for m in RE_JS_DYNAMIC_IMPORT.finditer(text):
        add(m.group(1), m.start(1))
    for m in RE_JS_REQUIRE.finditer(text):
        add(m.group(1), m.start(1))


def scan_py(file_path: Path, tool: str, tool_dir: Path, mode: str, tools_root: Path, text: str, findings: list[Finding]) -> None:
    for m in RE_PY_RELATIVE.finditer(text):
        dots = m.group(1)
        level = len(dots)
        target_dir = file_path.parent
        for _ in range(max(0, level - 1)):
            target_dir = target_dir.parent
        target = (target_dir / (m.group(2).replace(".", "/") or "__init__")).resolve(strict=False)
        line = line_of(text, m.start())
        status = "ok" if is_within(target, tool_dir) else "fail"
        findings.append(Finding(tool, posix(file_path), line, "py", dots + m.group(2), posix(target), status))


def iter_tool_dirs(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    tools: list[Path] = []
    for child in sorted(root.iterdir(), key=lambda p: p.name.lower()):
        if not child.is_dir() or child.name in EXCLUDE_DIRS or child.name.startswith("."):
            continue
        if (child / "manifest.json").is_file() or (child / "tool.json").is_file():
            tools.append(child)
    return tools


def iter_code_files(tool_dir: Path) -> list[Path]:
    files: list[Path] = []
    for p in sorted(tool_dir.rglob("*")):
        if not p.is_file() or p.suffix.lower() not in SCAN_EXTS:
            continue
        rel_parts = p.relative_to(tool_dir).parts
        if any(part in EXCLUDE_DIRS for part in rel_parts[:-1]):
            continue
        files.append(p)
    return files


def scan(root: Path, mode: str) -> dict:
    root = root.resolve()
    tools = iter_tool_dirs(root)
    findings: list[Finding] = []
    scanned_files = 0
    for tool_dir in tools:
        for file_path in iter_code_files(tool_dir):
            try:
                text = file_path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            scanned_files += 1
            if file_path.suffix.lower() == ".py":
                scan_py(file_path, tool_dir.name, tool_dir, mode, root, text, findings)
            else:
                scan_js(file_path, tool_dir.name, tool_dir, mode, root, text, findings)
    summary = {
        "tools": len(tools),
        "scanned_files": scanned_files,
        "ok": sum(1 for f in findings if f.status == "ok"),
        "compat": sum(1 for f in findings if f.status == "compat"),
        "fail": sum(1 for f in findings if f.status == "fail"),
    }
    return {
        "version": VERSION,
        "mode": mode,
        "root": posix(root),
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "summary": summary,
        "findings": [asdict(f) for f in findings],
    }


def render_text(report: dict) -> str:
    lines: list[str] = []
    for f in report["findings"]:
        if f["status"] == "ok":
            continue
        tag = "COMPAT" if f["status"] == "compat" else "FAIL"
        try:
            rel = posix(Path(f["file"]).relative_to(Path(report["root"])))
        except Exception:
            rel = f["file"]
        lines.append(
            f"[{tag}] {rel}:{f['line']} ({f['language']}) {f['specifier']} -> {f['target']}"
        )
    s = report["summary"]
    lines.append(
        f"TOOL BOUNDARY: mode={report['mode']} tools={s['tools']} files={s['scanned_files']} "
        f"ok={s['ok']} compat={s['compat']} fail={s['fail']}"
    )
    return "\n".join(lines)


def write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


def self_test() -> int:
    def mk(root: Path, rel: str, content: str) -> None:
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")

    with tempfile.TemporaryDirectory(prefix="tc-boundary-self-test-") as tmp:
        base = Path(tmp)
        # 1) templates 模式：引用平台 lib 必须 fail
        tpl = base / "templates"
        mk(tpl, "bad-tool/manifest.json", '{"id":"bad-tool"}')
        mk(tpl, "bad-tool/server.mjs", 'import { isPrivateIp } from "../../lib/core/outbound-http.js";\n')
        mk(tpl, "good-tool/manifest.json", '{"id":"good-tool"}')
        mk(tpl, "good-tool/server.mjs", 'import http from "node:http";\nimport { x } from "./lib/x.mjs";\n')
        mk(tpl, "good-tool/lib/x.mjs", "export const x = 1;\n")
        mk(tpl, "good-tool/node_modules/dep/index.js", 'import x from "../../../lib/evil.js";\n')
        r = scan(tpl, "templates")
        assert r["summary"]["fail"] == 1, r["summary"]
        assert r["summary"]["compat"] == 0, r["summary"]
        bad = [f for f in r["findings"] if f["status"] == "fail"][0]
        assert bad["tool"] == "bad-tool" and bad["specifier"] == "../../lib/core/outbound-http.js"

        # 2) templates 模式：未知越界引用（../../other）必须 fail
        tpl2 = base / "templates2"
        mk(tpl2, "t/manifest.json", '{"id":"t"}')
        mk(tpl2, "t/server.mjs", 'const m = await import("../../other/secret.js");\n')
        r = scan(tpl2, "templates")
        assert r["summary"]["fail"] == 1, r["summary"]

        # 3) live 模式：兼容清单命中 -> compat（不算 fail）
        live = base / "app" / "tools"
        mk(live, "link-reader/tool.json", '{"id":"link-reader"}')
        mk(live, "link-reader/server.mjs", 'import { isPrivateIp } from "../../lib/core/outbound-http.js";\n')
        mk(live, "lattice-board/manifest.json", '{"id":"lattice-board"}')
        mk(live, "lattice-board/server.mjs", 'import { a } from "./src/a.mjs";\nimport fs from "node:fs";\nconst p = require("./src/b.js");\n')
        mk(live, "lattice-board/src/a.mjs", "export const a = 1;\n")
        r = scan(live, "live")
        assert r["summary"]["fail"] == 0, r["findings"]
        assert r["summary"]["compat"] == 1, r["summary"]
        assert r["summary"]["ok"] >= 2, r["summary"]

        # 4) live 模式：未覆盖的平台路径 -> fail
        live2 = base / "app2" / "tools"
        mk(live2, "x/manifest.json", '{"id":"x"}')
        mk(live2, "x/server.mjs", 'import y from "../../lib/unknown.js";\n')
        r = scan(live2, "live")
        assert r["summary"]["fail"] == 1, r["summary"]

        # 5) Python 相对导入越界 -> fail；包内相对导入 -> ok
        mk(tpl, "py-bad/manifest.json", '{"id":"py-bad"}')
        mk(tpl, "py-bad/tool.py", "from ... import x\n")
        mk(tpl, "py-ok/manifest.json", '{"id":"py-ok"}')
        mk(tpl, "py-ok/pkg/mod.py", "from .helper import y\nfrom .. import z\n")
        mk(tpl, "py-ok/pkg/helper.py", "y = 1\n")
        r = scan(tpl, "templates")
        statuses = {(f["tool"], f["status"]) for f in r["findings"] if f["language"] == "py"}
        assert ("py-bad", "fail") in statuses, statuses
        assert ("py-ok", "ok") in statuses, statuses

        # 6) 静态 import/export from、require 多行写法
        tpl3 = base / "templates3"
        mk(tpl3, "m/manifest.json", '{"id":"m"}')
        mk(tpl3, "m/a.mjs", 'import {\n  x,\n  y,\n} from "../../lib/sdk.js";\nexport { z } from "../../outside/z.js";\nconst q = require("../../lib/sdk.js");\n')
        r = scan(tpl3, "templates")
        specs = [f["specifier"] for f in r["findings"] if f["status"] == "fail"]
        assert "../../lib/sdk.js" in specs, r["findings"]
        assert "../../outside/z.js" in specs, r["findings"]

    print("TOOL BOUNDARY SELF-TEST: PASS")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="工具边界扫描器（禁止工具逃出自身目录引用平台内部路径）")
    parser.add_argument("--root", default=".", help="模板根目录（templates 模式）或工具根目录如 /app/tools（live 模式）")
    parser.add_argument("--mode", choices=["templates", "live"], default="templates")
    parser.add_argument("--json", action="store_true", help="输出 JSON 报告到 stdout")
    parser.add_argument("--out", help="额外把 JSON 报告写入指定文件")
    parser.add_argument("--self-test", action="store_true", help="运行内置自测样本后退出")
    args = parser.parse_args(argv)

    if args.self_test:
        return self_test()

    root = Path(args.root)
    if not root.is_dir():
        print(f"TOOL BOUNDARY: ERROR root not a directory: {root}", file=sys.stderr)
        return 1
    report = scan(root, args.mode)
    text = render_text(report)
    if args.out:
        write_text(Path(args.out), json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(text)
    return 1 if report["summary"]["fail"] > 0 else 0


if __name__ == "__main__":
    raise SystemExit(main())
