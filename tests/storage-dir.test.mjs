// tests/storage-dir.test.mjs - 工具数据目录契约单元测试
// 覆盖：唯一路径生成、幂等创建、0700 权限、危险 id 拒绝、文件占位冲突失败。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-storage-dir-"));
process.env.DATA_DIR = path.join(tmp, "data");
const storage = await import("../lib/capabilities/storage/index.js");

after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("storage:路径生成纯函数、幂等创建目录、最小权限与路径安全", () => {
  const expected = path.join(tmp, "data", "tools", "demo");
  assert.equal(storage.toolDataDir("demo"), expected);
  assert.equal(fs.existsSync(expected), false, "路径生成函数不得产生文件系统副作用");

  const created = storage.ensureToolDataDir("demo");
  assert.equal(created, expected);
  assert.equal(fs.statSync(expected).isDirectory(), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(expected).mode & 0o777, 0o700);
  }

  // 已存在目录时递归创建幂等
  assert.equal(storage.ensureToolDataDir("demo"), expected);
  assert.equal(fs.statSync(expected).isDirectory(), true);

  // 工具 id 必须经过白名单校验，禁止路径穿越
  assert.throws(() => storage.toolDataDir("../escape"), /非法|id|工具/i);
  assert.throws(() => storage.ensureToolDataDir("../escape"), /非法|id|工具/i);

  // 目录位置被普通文件占用时明确失败，不静默当作成功
  const conflictDir = storage.toolDataDir("conflict");
  fs.mkdirSync(path.dirname(conflictDir), { recursive: true });
  fs.writeFileSync(conflictDir, "not-a-directory");
  assert.throws(() => storage.ensureToolDataDir("conflict"));
});