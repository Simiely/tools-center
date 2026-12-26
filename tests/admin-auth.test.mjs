// tests/admin-auth.test.mjs - v0.16.0 端到端：设置管理员密码后，所有管理/敏感接口必须携带密码
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-admin-auth-"));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const PASS = "s3cret-pass-2026";

let child, logs = "";

async function waitUp() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const r = await fetch(BASE + "/api/version"); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server 未在 15s 内启动:\n" + logs);
}

async function req(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
  if (opts.pass) headers["X-Admin-Pass"] = opts.pass;
  const r = await fetch(BASE + url, { method: opts.method || "GET", headers, body: opts.body ? JSON.stringify(opts.body) : undefined, cache: "no-store" });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body, text, headers: r.headers };
}

before(async () => {
  child = spawn(process.execPath, ["server.mjs", String(PORT)], {
    cwd: repo,
    env: { ...process.env, TOOLS_DIR: path.join(tmp, "tools"), DATA_DIR: path.join(tmp, "data") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });
  await waitUp();
});
after(() => {
  try { child.kill(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("公开只读接口在设置密码后仍可访问；/api/admin/settings 等不再免密", async () => {
  const pub = await req("/api/public-config");
  assert.equal(pub.status, 200);
  assert.equal(pub.body.ok, true);
  assert.equal(typeof pub.body.modules, "object");
  assert.equal(pub.body.publicBaseUrl, undefined, "公开配置不应包含 PUBLIC_BASE_URL");

  const tools = await req("/api/tools");
  assert.equal(tools.status, 200);
  const ver = await req("/api/version");
  assert.equal(ver.status, 200);
  const st = await req("/api/admin/pass");
  assert.equal(st.status, 200);
  assert.equal(st.body.set, false);

  const set = await req("/api/admin/pass", { method: "POST", body: { pass: PASS } });
  assert.equal(set.status, 200);
  assert.equal((await req("/api/admin/pass")).body.set, true);

  // 未带密码：管理/敏感 GET 全部 403 needAuth
  const protectedGets = [
    "/api/admin/settings",
    "/api/admin/disk",
    "/api/admin/ai-tokens",
    "/api/tools/backup",
    "/api/backup",
    "/api/webdav",
    "/api/logs/whatever",
    "/api/tools/import/status/whatever",
    "/api/favicon?url=http://127.0.0.1/",
  ];
  for (const u of protectedGets) {
    const r = await req(u);
    assert.equal(r.status, 403, `${u} 应要求密码`);
    assert.equal(r.body.needAuth, true, `${u} 应返回 needAuth`);
  }
  const dl = await req("/api/tools/backup/download?file=tools-x.zip");
  assert.equal(dl.status, 403, "备份下载必须要求密码");

  // 错误密码同样 403
  const wrong = await req("/api/admin/settings", { pass: "wrong-pass" });
  assert.equal(wrong.status, 403);

  // 正确密码头：全部放行
  const settings = await req("/api/admin/settings", { pass: PASS });
  assert.equal(settings.status, 200);
  assert.equal(settings.body.ok, true);
  const disk = await req("/api/admin/disk", { pass: PASS });
  assert.equal(disk.status, 200);
  const toks = await req("/api/admin/ai-tokens", { pass: PASS });
  assert.equal(toks.status, 200);
  const tb = await req("/api/tools/backup", { pass: PASS });
  assert.equal(tb.status, 200);
  const bdl = await req("/api/tools/backup/download?file=tools-x.zip", { pass: PASS });
  assert.equal(bdl.status, 404, "带密码后进入文件名/存在性校验");
  const bk = await req("/api/backup", { pass: PASS });
  assert.equal(bk.status, 200);
  const wd = await req("/api/webdav", { pass: PASS });
  assert.equal(wd.status, 200);
  const lg = await req("/api/logs/whatever", { pass: PASS });
  assert.equal(lg.status, 404, "带密码后进入工具查找");
  const im = await req("/api/tools/import/status/whatever", { pass: PASS });
  assert.equal(im.status, 404);
});

test("管理写接口统一密码门：body.pass 兼容 + 写操作全部拦截无凭证请求", async () => {
  // body.pass 兼容（ui-order）
  const noAuth = await req("/api/ui-order", { method: "POST", body: { order: {} } });
  assert.equal(noAuth.status, 403);
  const viaBody = await req("/api/ui-order", { method: "POST", body: { order: {}, pass: PASS } });
  assert.equal(viaBody.status, 200);
  const viaHeader = await req("/api/ui-order", { method: "POST", pass: PASS, body: { order: {} } });
  assert.equal(viaHeader.status, 200);

  const writes = [
    ["/api/reload", "POST", {}],
    ["/api/tools/restore", "POST", {}],
    ["/api/tools/meta", "POST", {}],
    ["/api/tools/nonexistent/pause", "POST", {}],
    ["/api/tools/nonexistent/restart", "POST", {}],
    ["/api/tools/backup", "POST", {}],
    ["/api/tools/backup", "DELETE", {}],
    ["/api/tools/backup/restore", "POST", {}],
    ["/api/backup", "POST", {}],
    ["/api/restore", "POST", {}],
    ["/api/admin/disk/clean", "POST", { dirs: ["x"] }],
    ["/api/admin/disk/clean-data", "POST", { dir: "x" }],
    ["/api/admin/disk/restore", "POST", { id: "x" }],
    ["/api/webdav", "POST", {}],
    ["/api/webdav/test", "POST", {}],
    ["/api/webdav/upload", "POST", {}],
    ["/api/webdav/download", "POST", {}],
    ["/api/capabilities/storage/ensure", "POST", {}],
    ["/api/tools/import", "POST", { url: "http://example.com/a.zip" }],
    ["/api/admin/ai-tokens/revoke", "POST", {}],
  ];
  for (const [u, method, body] of writes) {
    const r = await req(u, { method, body });
    assert.equal(r.status, 403, `${method} ${u} 未认证应 403`);
    assert.equal(r.body && r.body.needAuth, true, `${method} ${u} 应返回 needAuth`);
  }
  // 带密码头后写操作通过密码门（业务校验结果可为 400/404，但不再是 403）
  for (const [u, method, body] of writes) {
    const r = await req(u, { method, body, pass: PASS });
    assert.notEqual(r.status, 403, `${method} ${u} 带密码不应 403`);
  }
  // AI 令牌管理：仅 header 也能创建（前端当前用 header）
  const mk = await req("/api/admin/ai-tokens", { method: "POST", pass: PASS, body: { name: "header-only", scope: "write" } });
  assert.equal(mk.status, 201);
  assert.ok(mk.body.token.startsWith("tc_ai_"));
});

test("AI 只读令牌不能读取 manifest.json / tool.json / .env / data 目录", async () => {
  const w = await req("/api/admin/ai-tokens", { method: "POST", pass: PASS, body: { name: "w", scope: "write" } });
  const r = await req("/api/admin/ai-tokens", { method: "POST", pass: PASS, body: { name: "r", scope: "read" } });
  const writeToken = w.body.token, readToken = r.body.token;
  const deploy = await req("/api/ai/tools/deploy_tool/call", { method: "POST", headers: { Authorization: "Bearer " + writeToken }, body: { type: "static", id: "static-auth-test", name: "认证测试页", files: [{ path: "index.html", content: "<h1>ok</h1>" }] } });
  assert.equal(deploy.status, 200, JSON.stringify(deploy.body));
  const okRead = await req("/api/ai/tools/read_tool_file/call", { method: "POST", headers: { Authorization: "Bearer " + readToken }, body: { id: "static-auth-test", path: "index.html" } });
  assert.equal(okRead.status, 200);
  for (const p of ["manifest.json", "tool.json", ".env", "data/secret.txt"]) {
    const blocked = await req("/api/ai/tools/read_tool_file/call", { method: "POST", headers: { Authorization: "Bearer " + readToken }, body: { id: "static-auth-test", path: p } });
    assert.equal(blocked.status, 403, "只读令牌读取 " + p + " 应 403");
  }
  // 写令牌仍可读声明文件（不存在时 404，而非 403）
  const writeManifest = await req("/api/ai/tools/read_tool_file/call", { method: "POST", headers: { Authorization: "Bearer " + writeToken }, body: { id: "static-auth-test", path: "manifest.json" } });
  assert.notEqual(writeManifest.status, 403, "写令牌不应被只读限制拦截");
});