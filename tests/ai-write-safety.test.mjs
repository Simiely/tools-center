// tests/ai-write-safety.test.mjs - AI 写操作：审计日志、requestId 幂等（含并发去重）、每分钟写限流
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-ai-write-"));
process.env.DATA_DIR = path.join(tmp, "data");
process.env.TOOLS_DIR = path.join(tmp, "tools");
process.env.AI_WRITE_RATE_LIMIT = "3";

const { invokeAiTool } = await import("../lib/ai/tools.js");
const { AI_AUDIT_FILE } = await import("../lib/core/audit.js");
const token = { id: "tok-write-test", scope: "write" };
const ctx = { token, baseUrl: "http://nas.local:2626" };

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

test("审计日志记录写操作，不包含文件内容；并发同 requestId 只执行一次；第 4 次新写请求被限流", async () => {
  const dep = await invokeAiTool("deploy_tool", {
    id: "audit-site", type: "static", requestId: "deploy-1",
    files: [{ path: "index.html", content: "<h1>SECRET-CONTENT-1</h1>" }],
  }, ctx);
  assert.equal(dep.data.created, true);
  const r0 = dep.data.revision;

  const args = {
    id: "audit-site", requestId: "upd-1",
    put: [{ path: "index.html", content: "<h1>UPDATED</h1>" }],
  };
  const [a, b] = await Promise.all([
    invokeAiTool("update_tool_files", args, ctx),
    invokeAiTool("update_tool_files", args, ctx),
  ]);
  assert.equal(a.data.revision, b.data.revision, "重复 requestId 应返回首次结果");
  assert.notEqual(a.data.revision, r0);

  const c = await invokeAiTool("update_tool_files", {
    id: "audit-site", requestId: "upd-2",
    put: [{ path: "index.html", content: "<h1>UPDATED-2</h1>" }],
  }, ctx);
  assert.equal(c.data.ok, true);

  await assert.rejects(
    () => invokeAiTool("update_tool_files", {
      id: "audit-site", requestId: "upd-3",
      put: [{ path: "index.html", content: "<h1>RATE-LIMITED</h1>" }],
    }, ctx),
    (e) => e.status === 429 && e.code === "rate_limited",
  );

  const raw = fs.readFileSync(AI_AUDIT_FILE, "utf8");
  const entries = raw.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(entries.length, 3, "deploy + 并发去重一次 update + upd-2，共 3 条实际执行");
  assert.equal(entries.filter((e) => e.requestId === "upd-1").length, 1, "并发重复请求只审计一次");
  assert.ok(entries.every((e) => e.ok === true && e.tokenId === token.id));
  assert.equal(raw.includes("SECRET-CONTENT"), false, "审计不得记录文件内容");
  assert.equal(raw.includes("UPDATED"), false, "审计不得记录文件内容");
});
