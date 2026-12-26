// tests/deploy.test.mjs - 唯一部署事务内核：AI static/app/link 部署、覆盖保留、更新文件、zip 复用
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-deploy-"));
process.env.TOOLS_DIR = path.join(tmp, "tools");
process.env.DATA_DIR = path.join(tmp, "data");

const { initCapabilities } = await import("../lib/capabilities/index.js");
const deploy = await import("../lib/core/deploy.js");
const registry = await import("../lib/core/registry.js");
const manager = await import("../lib/core/manager.js");
const catalog = await import("../lib/ai/catalog.js");
const { zipPack } = await import("../lib/core/zip.js");

const BASE = "http://nas.local:2626";

before(async () => { await initCapabilities(); registry.scanTools(); });
after(async () => {
  for (const id of ["app-old", "app-ai"]) {
    try { const t = registry.getTool(id); if (t) await manager.stop(t); } catch {}
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("deployAiTool:创建 static 工具，返回浏览器 URL，文件落在 site/", async () => {
  const r = await deploy.deployAiTool({
    id: "site-a", type: "static", name: "站点A", desc: "演示", icon: "🌐", group: "展示",
    files: [
      { path: "index.html", content: "<!DOCTYPE html><html><body>A1</body></html>" },
      { path: "assets/app.js", content: "console.log('a1');" },
    ],
  }, { baseUrl: BASE });
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  assert.equal(r.type, "static");
  assert.equal(r.url, `${BASE}/tool/site-a/`);
  assert.equal(r.healthy, null);
  const t = registry.getTool("site-a");
  assert.equal(t.valid, true);
  assert.equal(t.type, "static");
  assert.equal(t.group, "展示");
  assert.ok(fs.existsSync(path.join(t.dir, "site", "index.html")));
  assert.ok(fs.existsSync(path.join(t.dir, "site", "assets", "app.js")));
});

test("deployAiTool:static 缺少 index.html / 非法路径被拒绝", async () => {
  await assert.rejects(() => deploy.deployAiTool({ id: "site-bad", type: "static", files: [{ path: "app.js", content: "x" }] }, { baseUrl: BASE }), /index\.html/);
  await assert.rejects(() => deploy.deployAiTool({ id: "site-bad2", type: "static", files: [{ path: "../evil.js", content: "x" }, { path: "index.html", content: "x" }] }, { baseUrl: BASE }), /非法文件路径/);
  assert.equal(registry.getTool("site-bad"), null);
});

test("deployAiTool:重名需 overwrite:true；覆盖前自动快照旧程序文件", async () => {
  await assert.rejects(() => deploy.deployAiTool({ id: "site-a", type: "static", files: [{ path: "index.html", content: "x" }] }, { baseUrl: BASE }), /overwrite/);
  await deploy.updateToolFiles({ id: "site-a", put: [{ path: "index.html", content: "<!DOCTYPE html><html><body>OLD-VERSION</body></html>" }] });
  const r = await deploy.deployAiTool({ id: "site-a", type: "static", overwrite: true, files: [{ path: "index.html", content: "<!DOCTYPE html><html><body>NEW-VERSION</body></html>" }] }, { baseUrl: BASE });
  assert.equal(r.created, false);
  assert.ok(r.snapshot && r.snapshot.includes("pre-overwrite"), "应返回快照相对路径");
  const snapFile = path.join(process.env.DATA_DIR, r.snapshot, "site", "index.html");
  assert.ok(fs.readFileSync(snapFile, "utf8").includes("OLD-VERSION"), "快照里应是旧版本");
  assert.equal(deploy.readToolFile({ id: "site-a", path: "index.html" }).content.includes("NEW-VERSION"), true);
});

test("updateToolFiles / readToolFile:增改删、只读返回、越界拒绝", async () => {
  const r = await deploy.updateToolFiles({
    id: "site-a",
    put: [{ path: "about.html", content: "<h1>ABOUT</h1>" }, { path: "assets/app.js", content: "console.log('v2');" }],
    remove: ["about.html"],
  });
  assert.deepEqual(r.removed, ["about.html"]);
  assert.equal(fs.existsSync(path.join(process.env.TOOLS_DIR, "site-a", "site", "about.html")), false);
  const rd = deploy.readToolFile({ id: "site-a", path: "assets/app.js" });
  assert.equal(rd.encoding, "utf8");
  assert.ok(rd.content.includes("v2"));
  await assert.rejects(() => deploy.updateToolFiles({ id: "site-a", put: [{ path: "../x.js", content: "x" }] }), /非法文件路径/);
  assert.throws(() => deploy.readToolFile({ id: "site-a", path: "../../secret" }), /非法文件路径/);
  await assert.rejects(() => deploy.updateToolFiles({ id: "site-a", remove: ["index.html"] }), /更新后工具配置无效/);
});

test("deployAiTool:app 覆盖保留 port/env/capabilities/dataFiles 与数据文件，并自动启动等健康", async () => {
  const oldDir = path.join(process.env.TOOLS_DIR, "app-old");
  fs.mkdirSync(path.join(oldDir, "data"), { recursive: true });
  fs.writeFileSync(path.join(oldDir, "data", "keep.txt"), "KEEP-DATA");
  fs.writeFileSync(path.join(oldDir, "server.mjs"), "console.log('old');");
  fs.writeFileSync(path.join(oldDir, "manifest.json"), JSON.stringify({
    id: "app-old", name: "旧应用", desc: "旧", icon: "⚙️", runtime: "node", entry: "server.mjs",
    port: 8197, health: "/health", capabilities: ["storage"], dataFiles: ["data/**"], env: { SECRET: "keep-me" },
  }, null, 2));
  registry.scanTools();

  const newServer = `import http from "node:http";
const port = parseInt(process.argv[2] || "0", 10);
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, {"Content-Type":"application/json"}); return res.end('{"ok":true}'); }
  res.writeHead(200, {"Content-Type":"text/html; charset=utf-8"});
  res.end("<h1>APP-NEW</h1>");
}).listen(port, "127.0.0.1", () => console.log("up " + port));
`;
  const r = await deploy.deployAiTool({
    id: "app-old", type: "app", name: "新应用", overwrite: true,
    files: [{ path: "server.mjs", content: newServer }, { path: "page.html", content: "<h1>PAGE</h1>" }],
  }, { baseUrl: BASE });
  assert.equal(r.type, "app");
  assert.equal(r.healthy, true, "8 秒内应健康");
  assert.equal(r.url, `${BASE}/tool/app-old/`);
  const t = registry.getTool("app-old");
  assert.equal(t.port, 8197, "覆盖后端口保持不变");
  const decl = JSON.parse(fs.readFileSync(path.join(oldDir, "manifest.json"), "utf8"));
  assert.equal(decl.type, undefined, "写 V2 manifest(无 type)");
  assert.equal(decl.env.SECRET, "keep-me");
  assert.deepEqual(decl.capabilities, ["storage"]);
  assert.deepEqual(decl.dataFiles, ["data/**"]);
  assert.equal(fs.readFileSync(path.join(oldDir, "data", "keep.txt"), "utf8"), "KEEP-DATA");
  assert.equal(manager.statusOf(t).status, "running");
  const http = await fetch("http://127.0.0.1:8197/");
  assert.ok((await http.text()).includes("APP-NEW"));

  // 更新 app 文件会自动重启
  const u = await deploy.updateToolFiles({ id: "app-old", put: [{ path: "page.html", content: "<h1>PAGE2</h1>" }] });
  assert.equal(u.healthy, true);
  await assert.rejects(() => deploy.updateToolFiles({ id: "app-old", put: [{ path: "manifest.json", content: "{}" }] }), /声明文件/);
  await assert.rejects(() => deploy.updateToolFiles({ id: "app-old", remove: ["manifest.json"] }), /声明文件/);
  assert.ok(deploy.readToolFile({ id: "app-old", path: "page.html" }).content.includes("PAGE2"));
  assert.equal(deploy.readToolFile({ id: "app-old", path: "manifest.json" }).content.includes("keep-me"), true);
});

test("deployAiTool:app 可写 ai 只读声明，覆盖未传 ai 时保留；static/非法 ai 被拒绝", async () => {
  const aiServer = `import http from "node:http";
const port = parseInt(process.argv[2] || "0", 10);
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, {"Content-Type":"application/json"}); return res.end('{"ok":true}'); }
  if (req.url === "/api/metrics") { res.writeHead(200, {"Content-Type":"application/json"}); return res.end('{"cpu":1}'); }
  res.writeHead(404, {"Content-Type":"application/json"}); res.end('{"error":"nf"}');
}).listen(port, "127.0.0.1", () => console.log("up " + port));
`;
  const ai = {
    version: 1,
    read: [{ id: "metrics", title: "指标", description: "CPU", path: "/api/metrics", format: "json" }],
  };
  const r = await deploy.deployAiTool({
    id: "app-ai", type: "app", name: "AI 应用", ai,
    files: [{ path: "server.mjs", content: aiServer }],
  }, { baseUrl: BASE });
  assert.equal(r.created, true);
  assert.equal(r.healthy, true);
  const t = registry.getTool("app-ai");
  assert.deepEqual(t.ai, ai);
  assert.deepEqual(catalog.describeToolData("app-ai").dataSources.map((s) => s.id), ["metrics"]);
  const decl = JSON.parse(fs.readFileSync(path.join(t.dir, "manifest.json"), "utf8"));
  assert.deepEqual(decl.ai, ai);

  // 覆盖 app 但不传 ai：保留旧声明
  const r2 = await deploy.deployAiTool({
    id: "app-ai", type: "app", overwrite: true,
    files: [{ path: "server.mjs", content: aiServer }],
  }, { baseUrl: BASE });
  assert.equal(r2.healthy, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.dir, "manifest.json"), "utf8")).ai, ai);

  // static / 非法声明 / 不支持版本都拒绝
  await assert.rejects(() => deploy.deployAiTool({
    id: "site-ai-bad", type: "static", ai,
    files: [{ path: "index.html", content: "x" }],
  }, { baseUrl: BASE }), /仅支持 app/);
  await assert.rejects(() => deploy.deployAiTool({
    id: "app-ai-bad", type: "app",
    ai: { version: 1, read: [{ id: "x", title: "X", path: "/../secret", format: "json" }] },
    files: [{ path: "server.mjs", content: aiServer }],
  }, { baseUrl: BASE }), /ai 声明无效/);
  await assert.rejects(() => deploy.deployAiTool({
    id: "app-ai-bad2", type: "app", ai: { version: 2, read: [] },
    files: [{ path: "server.mjs", content: aiServer }],
  }, { baseUrl: BASE }), /ai 声明无效/);
  assert.equal(registry.getTool("site-ai-bad"), null);
  assert.equal(registry.getTool("app-ai-bad"), null);
  await deploy.deleteToolSafe("app-ai");
});

test("deployAiTool:link 型只需 url", async () => {
  const r = await deploy.deployAiTool({ id: "link-a", type: "link", url: "https://example.com/x" }, { baseUrl: BASE });
  assert.equal(r.type, "link");
  assert.equal(r.url, "https://example.com/x");
  assert.equal(registry.getTool("link-a").type, "link");
  await assert.rejects(() => deploy.deployAiTool({ id: "link-b", type: "link", url: "ftp://x" }, { baseUrl: BASE }), /http/);
});

test("deployFromZip:复用同一部署内核创建 static 工具", async () => {
  const zip = zipPack([
    { name: "tool.json", data: Buffer.from(JSON.stringify({ id: "zip-site", name: "Zip站点", type: "static" })) },
    { name: "site/index.html", data: Buffer.from("<!DOCTYPE html><html><body>ZIP-OK</body></html>") },
  ]);
  const r = await deploy.deployFromZip(zip, "zip-site.zip");
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.created, true);
  const t = registry.getTool("zip-site");
  assert.equal(t.valid, true);
  assert.equal(t.type, "static");
  assert.ok(fs.readFileSync(path.join(t.dir, "site", "index.html"), "utf8").includes("ZIP-OK"));
});