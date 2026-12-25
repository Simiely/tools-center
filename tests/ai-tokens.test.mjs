// tests/ai-tokens.test.mjs - AI 令牌（内置生成、哈希存储、校验、多把轮换/吊销）
import { test, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-tokens-"));
process.env.TOOLS_DIR = path.join(tmp, "tools");
process.env.DATA_DIR = path.join(tmp, "data");

const tk = await import("../lib/core/ai-tokens.js");

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

test("createToken:tc_ai_ 前缀 + 256bit 熵(约 49 字符)，落盘只存哈希", () => {
  const { token, record } = tk.createToken({ name: "dsh-nas", scope: "write" });
  assert.ok(token.startsWith("tc_ai_"));
  assert.ok(token.length >= 48, "token 长度 " + token.length);
  assert.equal(record.name, "dsh-nas");
  assert.equal(record.scope, "write");
  assert.equal(record.prefix, token.slice(0, 12));
  assert.equal(record.sha256, undefined, "返回记录不含哈希");
  const raw = fs.readFileSync(tk.AI_TOKEN_FILE, "utf8");
  assert.ok(!raw.includes(token), "文件不得出现明文令牌");
  assert.ok(raw.includes("sha256"), "应存 sha256 字段");
});

test("verifyToken:正确通过、错误/空/短返回 null", () => {
  const { token } = tk.createToken({ name: "a", scope: "read" });
  const v = tk.verifyToken(token);
  assert.ok(v);
  assert.equal(v.scope, "read");
  assert.equal(tk.verifyToken(token + "x"), null);
  assert.equal(tk.verifyToken(""), null);
  assert.equal(tk.verifyToken("tc_ai_short"), null);
  assert.equal(tk.verifyToken(null), null);
});

test("listTokens:不含哈希与明文；多把并存；verify 更新 lastUsedAt", () => {
  const a = tk.createToken({ name: "a2", scope: "write" });
  const b = tk.createToken({ name: "b2", scope: "read" });
  const list = tk.listTokens();
  for (const t of list) {
    assert.equal(t.sha256, undefined);
    assert.equal(typeof t.prefix, "string");
  }
  assert.ok(list.some((t) => t.name === "a2"));
  assert.ok(list.some((t) => t.name === "b2"));
  assert.ok(tk.verifyToken(a.token));
  assert.ok(tk.verifyToken(b.token));
  const rec = tk.listTokens().find((t) => t.id === a.record.id);
  assert.ok(rec.lastUsedAt, "使用后应记录 lastUsedAt");
});

test("revokeToken:吊销后立即失效，且两把互不影响", () => {
  const a = tk.createToken({ name: "rotate-1", scope: "write" });
  const b = tk.createToken({ name: "rotate-2", scope: "write" });
  const r = tk.revokeToken(a.record.id);
  assert.ok(r.revokedAt);
  assert.equal(tk.verifyToken(a.token), null);
  assert.ok(tk.verifyToken(b.token), "另一把仍可用");
  assert.equal(tk.revokeToken("not-exist"), null);
});

test("bearerFromHeaders:解析 Bearer", () => {
  assert.equal(tk.bearerFromHeaders({ authorization: "Bearer abc" }), "abc");
  assert.equal(tk.bearerFromHeaders({ Authorization: "bearer  xyz " }), "xyz");
  assert.equal(tk.bearerFromHeaders({}), "");
});