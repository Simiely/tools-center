// tests/static.test.mjs - type:"static" 静态托管（resolveStaticFile + serveStatic + 注册表）
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-static-"));
process.env.TOOLS_DIR = path.join(tmp, "tools");
process.env.DATA_DIR = path.join(tmp, "data");

const { validate } = await import("../lib/core/registry.js");
const { scanTools, getTool } = await import("../lib/core/registry.js");
const { proxyRequest } = await import("../lib/core/proxy.js");
const { resolveStaticFile } = await import("../lib/core/static.js");
const manager = await import("../lib/core/manager.js");

// 造一个 static 工具 + 一个秘密文件（用于越界测试）
const toolDir = path.join(tmp, "tools", "st-demo");
fs.mkdirSync(path.join(toolDir, "site", "assets"), { recursive: true });
fs.writeFileSync(path.join(toolDir, "tool.json"), JSON.stringify({ id: "st-demo", name: "静态演示", type: "static" }));
fs.writeFileSync(path.join(toolDir, "site", "index.html"), "<!DOCTYPE html><html><body>INDEX-OK</body></html>");
fs.writeFileSync(path.join(toolDir, "site", "assets", "app.js"), "console.log('asset-ok');");
fs.writeFileSync(path.join(toolDir, "site", ".env"), "SECRET=1");
fs.writeFileSync(path.join(tmp, "tools", "secret.txt"), "TOP-SECRET");
// 缺 index.html 的坏 static
fs.mkdirSync(path.join(tmp, "tools", "st-bad", "site"), { recursive: true });
fs.writeFileSync(path.join(tmp, "tools", "st-bad", "tool.json"), JSON.stringify({ id: "st-bad", name: "坏静态", type: "static" }));

let server, base;
before(async () => {
  scanTools();
  server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!proxyRequest(req, res, url)) { res.writeHead(418); res.end("not-proxy"); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  try { server.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("validate:static 无需 cmd/port", () => {
  assert.deepEqual(validate({ id: "s1", name: "S", type: "static" }), []);
  const staticErrs = validate({ id: "s2", name: "S", type: "static", capabilities: ["storage"] });
  assert.ok(staticErrs.some((e) => e.includes("仅支持 app 型工具")), "static 不允许声明任何平台能力");
});

test("scanTools:static 合法/缺 index.html 无效", () => {
  const t = getTool("st-demo");
  assert.equal(t.type, "static");
  assert.equal(t.valid, true);
  assert.equal(t.port, undefined);
  assert.equal(manager.statusOf(t).status, "static");
  const bad = getTool("st-bad");
  assert.equal(bad.valid, false);
  assert.ok(bad.error.includes("site/index.html"));
});

test("resolveStaticFile:拒绝路径穿越/反斜杠/点文件", () => {
  const t = getTool("st-demo");
  assert.equal(resolveStaticFile(t, "../secret.txt").status, 403);
  assert.equal(resolveStaticFile(t, "%2e%2e%2fsecret.txt").status, 403);
  assert.equal(resolveStaticFile(t, "a\\b.js").status, 403);
  assert.equal(resolveStaticFile(t, ".env").status, 403);
  assert.equal(resolveStaticFile(t, "%E0%A4%A").status, 400, "非法 % 编码 → 400");
});

test("GET /tool/<id>/:返回 index.html，不注入 __BASE__，HTML no-cache", async () => {
  const r = await fetch(`${base}/tool/st-demo/`);
  assert.equal(r.status, 200);
  assert.ok(r.headers.get("content-type").startsWith("text/html"));
  assert.equal(r.headers.get("cache-control"), "no-cache");
  assert.ok(r.headers.get("etag"));
  const body = await r.text();
  assert.ok(body.includes("INDEX-OK"));
  assert.ok(!body.includes("__BASE__"));
});

test("GET 静态资源:JS MIME 正确;ETag → 304", async () => {
  const r = await fetch(`${base}/tool/st-demo/assets/app.js`);
  assert.equal(r.status, 200);
  assert.ok(r.headers.get("content-type").includes("javascript"));
  const etag = r.headers.get("etag");
  assert.ok((await r.text()).includes("asset-ok"));
  const r2 = await fetch(`${base}/tool/st-demo/assets/app.js`, { headers: { "If-None-Match": etag } });
  assert.equal(r2.status, 304);
  assert.equal(await r2.text(), "");
});

test("SPA 回退与 404:无扩展名 → index.html;带扩展名缺失 → 404 JSON", async () => {
  const spa = await fetch(`${base}/tool/st-demo/some/deep/route`);
  assert.equal(spa.status, 200);
  assert.ok((await spa.text()).includes("INDEX-OK"));
  const miss = await fetch(`${base}/tool/st-demo/nope.js`);
  assert.equal(miss.status, 404);
  const j = await miss.json();
  assert.equal(j.ok, false);
  const hidden = await fetch(`${base}/tool/st-demo/.env`);
  assert.equal(hidden.status, 403);
  const trav = await fetch(`${base}/tool/st-demo/%2e%2e%2fsecret.txt`);
  assert.ok([403, 404].includes(trav.status));
  assert.ok(!(await trav.text()).includes("TOP-SECRET"));
});

test("Range/HEAD/方法限制", async () => {
  const size = fs.statSync(path.join(toolDir, "site", "index.html")).size;
  const r = await fetch(`${base}/tool/st-demo/`, { headers: { Range: "bytes=0-4" } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("content-range"), `bytes 0-4/${size}`);
  assert.equal(await r.text(), "<!DOC");
  const head = await fetch(`${base}/tool/st-demo/`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(size));
  assert.equal(await head.text(), "");
  const post = await fetch(`${base}/tool/st-demo/`, { method: "POST", body: "x" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
  const bad = await fetch(`${base}/tool/st-demo/`, { headers: { Range: "bytes=999-1000" } });
  assert.equal(bad.status, 416);
});