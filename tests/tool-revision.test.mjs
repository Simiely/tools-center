// tests/tool-revision.test.mjs - 工具版本号纯函数：只反映程序/声明变化，不受数据与垃圾文件影响
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolRevision } from "../lib/core/tool-revision.js";

test("toolRevision: 稳定排序、代码/manifest 变更可见、data/junk/日志不影响", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-rev-"));
  try {
    fs.mkdirSync(path.join(dir, "site"), { recursive: true });
    fs.mkdirSync(path.join(dir, "data"), { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: "x", name: "x", type: "static" }), "utf8");
    fs.writeFileSync(path.join(dir, "site", "index.html"), "hello", "utf8");
    const r0 = toolRevision(dir);
    assert.match(r0, /^sha256:[0-9a-f]{64}$/);
    assert.equal(toolRevision(dir), r0, "同样内容应稳定");

    // 运行数据、日志、临时垃圾、已声明 dataFiles 不改变 revision
    fs.writeFileSync(path.join(dir, "data", "runtime.txt"), "1", "utf8");
    fs.writeFileSync(path.join(dir, "app.log"), "log", "utf8");
    fs.writeFileSync(path.join(dir, "notes.tmp"), "tmp", "utf8");
    fs.writeFileSync(path.join(dir, "declared.txt"), "d", "utf8");
    assert.equal(toolRevision(dir, ["declared.txt"]), r0, "数据/垃圾/声明数据不应改变 revision");

    fs.writeFileSync(path.join(dir, "site", "index.html"), "hello2", "utf8");
    const r1 = toolRevision(dir);
    assert.notEqual(r1, r0, "代码变化必须改变 revision");
    assert.equal(toolRevision(path.join(dir, "missing")), null, "目录不存在返回 null");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
