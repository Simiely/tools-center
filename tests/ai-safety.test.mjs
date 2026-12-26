// tests/ai-safety.test.mjs - AI 写操作安全边界：author 作用域、归属 sidecar、跨令牌隔离
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-ai-safety-"));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const TOOLS = path.join(tmp, "tools");
const DATA = path.join(tmp, "data");

let child, logs = "", writeToken = "", authorA = "", authorB = "", readToken = "", authorSiteRevision = "";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function waitUp() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const r = await fetch(BASE + "/api/version"); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server 未在 15s 内启动:\n" + logs);
}

async function post(url, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const r = await fetch(BASE + url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: j, text };
}

async function mcpCall(name, args, token, id = 1) {
  const r = await post("/mcp", { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, token);
  assert.equal(r.status, 200, "MCP HTTP 状态");
  const res = r.body.result;
  const text = res && res.content && res.content[0] ? res.content[0].text : "";
  return { isError: !!(res && res.isError), text, data: res && res.structuredContent };
}

async function restCall(name, args, token) {
  return post(`/api/ai/tools/${name}/call`, args, token);
}

before(async () => {
  fs.mkdirSync(path.join(TOOLS, "human-site", "site"), { recursive: true });
  fs.writeFileSync(path.join(TOOLS, "human-site", "tool.json"), JSON.stringify({
    id: "human-site", name: "human-site", type: "static",
  }, null, 2), "utf8");
  fs.writeFileSync(path.join(TOOLS, "human-site", "site", "index.html"), "<h1>HUMAN</h1>", "utf8");

  const appPort = await freePort();
  fs.mkdirSync(path.join(TOOLS, "human-app"), { recursive: true });
  fs.writeFileSync(path.join(TOOLS, "human-app", "tool.json"), JSON.stringify({
    id: "human-app", name: "human-app", type: "app", cmd: ["node", "server.mjs", String(appPort)], port: appPort, health: "/health",
  }, null, 2), "utf8");
  fs.writeFileSync(path.join(TOOLS, "human-app", "server.mjs"), `
import http from "node:http";
const port = Number(process.argv[2]);
http.createServer((req, res) => { res.writeHead(200, {"Content-Type":"text/plain"}); res.end("ok"); }).listen(port, "127.0.0.1");
`, "utf8");

  child = spawn(process.execPath, ["server.mjs", String(PORT)], {
    cwd: repo,
    env: { ...process.env, TOOLS_DIR: TOOLS, DATA_DIR: DATA },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });
  await waitUp();

  writeToken = (await post("/api/admin/ai-tokens", { name: "admin-write", scope: "write" })).body.token;
  authorA = (await post("/api/admin/ai-tokens", { name: "author-a", scope: "author" })).body.token;
  authorB = (await post("/api/admin/ai-tokens", { name: "author-b", scope: "author" })).body.token;
  readToken = (await post("/api/admin/ai-tokens", { name: "read", scope: "read" })).body.token;
});
after(() => {
  try { child.kill(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("令牌:author 可用，缺省 scope 为 author，非法 scope 返回 400", async () => {
  const d = await post("/api/admin/ai-tokens", { name: "default-scope" });
  assert.equal(d.status, 201);
  assert.equal(d.body.record.scope, "author");
  const bad = await post("/api/admin/ai-tokens", { name: "bad-scope", scope: "root" });
  assert.equal(bad.status, 400);
});

test("author:新建工具登记归属，可更新自己的工具；list_tools 返回 revision 与 owner", async () => {
  const dep = await mcpCall("deploy_tool", {
    id: "author-site", type: "static", name: "Author Site",
    files: [{ path: "index.html", content: "<h1>A1</h1>" }],
  }, authorA);
  assert.equal(dep.isError, false, dep.text);
  assert.equal(dep.data.created, true);
  assert.equal(dep.data.owner, "ai");
  assert.match(dep.data.revision, /^sha256:[0-9a-f]{64}$/);

  const list = await mcpCall("list_tools", {}, authorA);
  assert.equal(list.isError, false, list.text);
  const byId = Object.fromEntries(list.data.tools.map((t) => [t.id, t]));
  assert.equal(byId["author-site"].owner, "ai");
  assert.equal(byId["human-site"].owner, "human");
  assert.match(byId["author-site"].revision, /^sha256:/);

  const up = await restCall("update_tool_files", {
    id: "author-site", put: [{ path: "index.html", content: "<h1>A2</h1>" }],
    expectedRevision: dep.data.revision,
  }, authorA);
  assert.equal(up.status, 200, up.text);
  assert.equal(up.body.result.owner, "ai");
  assert.notEqual(up.body.result.revision, dep.data.revision, "更新后 revision 应变化");
  authorSiteRevision = up.body.result.revision;

  // 运行数据变化不影响 revision（避免把 data 变化误判成代码冲突）
  fs.mkdirSync(path.join(TOOLS, "author-site", "data"), { recursive: true });
  fs.writeFileSync(path.join(TOOLS, "author-site", "data", "runtime.txt"), "runtime", "utf8");
  const list2 = await mcpCall("list_tools", {}, authorA);
  assert.equal(list2.data.tools.find((t) => t.id === "author-site").revision, authorSiteRevision);
});

test("revision:author 缺 expectedRevision 409 revision_required；旧/错误版本 409 revision_conflict 且不落盘", async () => {
  const missing = await restCall("update_tool_files", {
    id: "author-site", put: [{ path: "index.html", content: "<h1>SHOULD-NOT-WRITE</h1>" }],
  }, authorA);
  assert.equal(missing.status, 409, missing.text);
  assert.equal(missing.body.code, "revision_required");
  assert.equal(missing.body.currentRevision, authorSiteRevision);

  const stale = await restCall("update_tool_files", {
    id: "author-site", put: [{ path: "index.html", content: "<h1>SHOULD-NOT-WRITE</h1>" }],
    expectedRevision: "sha256:" + "0".repeat(64),
  }, authorA);
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.body.code, "revision_conflict");
  assert.equal(stale.body.currentRevision, authorSiteRevision);

  const staleMcp = await mcpCall("update_tool_files", {
    id: "author-site", put: [{ path: "index.html", content: "<h1>SHOULD-NOT-WRITE</h1>" }],
    expectedRevision: "sha256:" + "0".repeat(64),
  }, authorA);
  assert.equal(staleMcp.isError, true);
  assert.equal(staleMcp.data.code, "revision_conflict");
  assert.equal(staleMcp.data.currentRevision, authorSiteRevision);

  assert.equal(fs.readFileSync(path.join(TOOLS, "author-site", "site", "index.html"), "utf8"), "<h1>A2</h1>", "冲突时不得改写文件");
});

test("author:不能覆盖/更新/重启/删除人工工具或其他作者工具（403）", async () => {
  const ov = await restCall("deploy_tool", {
    id: "human-site", type: "static", overwrite: true,
    files: [{ path: "index.html", content: "<h1>HACK</h1>" }],
  }, authorA);
  assert.equal(ov.status, 403, ov.text);
  const up = await restCall("update_tool_files", {
    id: "human-site", put: [{ path: "index.html", content: "<h1>HACK</h1>" }],
  }, authorA);
  assert.equal(up.status, 403, up.text);
  const rs = await restCall("restart_tool", { id: "human-app" }, authorA);
  assert.equal(rs.status, 403, rs.text);
  const del = await mcpCall("delete_tool", { id: "human-site", confirm: true }, authorA);
  assert.equal(del.isError, true);
  assert.match(del.text, /author/);

  // 另一把 author 令牌也不能改 authorA 的工具
  const up2 = await restCall("update_tool_files", {
    id: "author-site", put: [{ path: "index.html", content: "<h1>B</h1>" }],
  }, authorB);
  assert.equal(up2.status, 403, up2.text);
  const ov2 = await restCall("deploy_tool", {
    id: "author-site", type: "static", overwrite: true,
    files: [{ path: "index.html", content: "<h1>B</h1>" }],
  }, authorB);
  assert.equal(ov2.status, 403, ov2.text);

  // 人工文件未被改动
  assert.equal(fs.readFileSync(path.join(TOOLS, "human-site", "site", "index.html"), "utf8"), "<h1>HUMAN</h1>");
});

test("author:可覆盖自己的工具；write 管理员可修改；read 仍禁止写", async () => {
  const ovStale = await restCall("deploy_tool", {
    id: "author-site", type: "static", overwrite: true,
    files: [{ path: "index.html", content: "<h1>STALE</h1>" }],
    expectedRevision: "sha256:" + "0".repeat(64),
  }, authorA);
  assert.equal(ovStale.status, 409, ovStale.text);
  assert.equal(ovStale.body.code, "revision_conflict");

  const ov = await restCall("deploy_tool", {
    id: "author-site", type: "static", overwrite: true,
    files: [{ path: "index.html", content: "<h1>A3</h1>" }],
    expectedRevision: authorSiteRevision,
  }, authorA);
  assert.equal(ov.status, 200, ov.text);
  assert.equal(ov.body.result.owner, "ai");
  authorSiteRevision = ov.body.result.revision;

  // write 管理员兼容：不强制 expectedRevision；提供时必须匹配
  const wu = await restCall("update_tool_files", {
    id: "author-site", put: [{ path: "index.html", content: "<h1>W</h1>" }],
  }, writeToken);
  assert.equal(wu.status, 200, wu.text);

  const ru = await restCall("update_tool_files", {
    id: "author-site", put: [{ path: "index.html", content: "<h1>R</h1>" }],
  }, readToken);
  assert.equal(ru.status, 403, ru.text);
});

test("author:删除仍被禁止，清理使用管理员 write 令牌", async () => {
  const del = await restCall("delete_tool", { id: "author-site", confirm: true }, authorA);
  assert.equal(del.status, 403, del.text);
  const adm = await restCall("delete_tool", { id: "author-site", confirm: true }, writeToken);
  assert.equal(adm.status, 200, adm.text);
  assert.equal(adm.body.result.removed, "author-site");

  // 清理 human-app 进程，避免测试退出残留
  const hd = await restCall("delete_tool", { id: "human-app", confirm: true }, writeToken);
  assert.equal(hd.status, 200, hd.text);
});
