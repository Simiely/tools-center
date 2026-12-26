// tests/ai-data.test.mjs - AI 只读数据契约、目录聚合与只读执行器（不联网，仅 127.0.0.1 临时服务）
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-ai-data-"));
process.env.TOOLS_DIR = path.join(tmp, "tools");
process.env.DATA_DIR = path.join(tmp, "data");

const contract = await import("../lib/ai/contract.js");
const catalog = await import("../lib/ai/catalog.js");
const read = await import("../lib/ai/read.js");
const registry = await import("../lib/core/registry.js");
const { initCapabilities } = await import("../lib/capabilities/index.js");

function writeTool(id, manifest, extra = {}) {
  const dir = path.join(process.env.TOOLS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  for (const [rel, content] of Object.entries(extra)) {
    const f = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  }
}

let server;
let basePort;
const seenHeaders = [];

before(async () => {
  await initCapabilities();
  const validAi = {
    version: 1,
    read: [
      { id: "zeta", title: "Z", description: "第二", path: "/api/zeta", format: "text" },
      { id: "alpha", title: "A", path: "/api/alpha", format: "json" },
    ],
  };
  writeTool("ai-valid", {
    id: "ai-valid", name: "有效 AI", runtime: "node", entry: "server.mjs", port: 8190, health: "/health", ai: validAi,
  }, { "server.mjs": "// fixture\n" });
  writeTool("ai-invalid", {
    id: "ai-invalid", name: "无效 AI", runtime: "node", entry: "server.mjs", port: 8191, health: "/health",
    ai: { version: 2, read: [{ id: "x", title: "X", path: "/../secret", format: "xml" }] },
  }, { "server.mjs": "// fixture\n" });
  writeTool("ai-static", {
    id: "ai-static", name: "静态 AI", type: "static",
    ai: { version: 1, read: [{ id: "doc", title: "文档", path: "/doc.md", format: "markdown" }] },
  }, { "site/index.html": "<h1>x</h1>" });
  writeTool("ai-none", {
    id: "ai-none", name: "无 AI", runtime: "node", entry: "server.mjs", port: 8192, health: "/health",
  }, { "server.mjs": "// fixture\n" });
  registry.scanTools();

  server = http.createServer((req, res) => {
    seenHeaders.push({ url: req.url, method: req.method, headers: req.headers });
    if (req.url === "/json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: true, n: 1 }));
    }
    if (req.url === "/problem") {
      res.writeHead(200, { "Content-Type": "application/problem+json" });
      return res.end(JSON.stringify({ title: "x" }));
    }
    if (req.url === "/md") {
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
      return res.end("# 标题\n正文");
    }
    if (req.url === "/text") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end("hello");
    }
    if (req.url === "/bad-json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("not json");
    }
    if (req.url === "/html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<h1>no</h1>");
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "/json" });
      return res.end("redirect");
    }
    if (req.url === "/error") {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false }));
    }
    if (req.url === "/big-cl") {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "500" });
      return res.end(JSON.stringify({ pad: "x".repeat(490) }));
    }
    if (req.url === "/big-chunk") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"pad":"' + "x".repeat(120));
      return res.end("x".repeat(120) + '"}');
    }
    if (req.url === "/slow") {
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 250);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  basePort = server.address().port;
});

after(async () => {
  try { server?.closeAllConnections?.(); } catch {}
  await new Promise((resolve) => server ? server.close(resolve) : resolve());
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("契约:缺省、合法归一化、未知字段与非法值一律拒绝", () => {
  const absent = contract.validateAiContract(undefined);
  assert.equal(absent.ok, true);
  assert.equal(absent.present, false);

  const good = contract.validateAiContract({
    version: 1,
    read: [
      { id: "metrics", title: " 系统指标 ", description: " CPU 等 ", path: "/api/metrics", format: "json" },
      { id: "notes", title: "说明", path: "/api/notes.md", format: "markdown" },
    ],
  });
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  assert.equal(good.ai.read[0].title, "系统指标");
  assert.equal(good.ai.read[0].description, "CPU 等");
  assert.equal(good.ai.read[1].description, "");
  assert.equal(good.ai.read[0].path, "/api/metrics");

  const bads = [
    null,
    [],
    { version: 1 },
    { version: 2, read: [] },
    { version: 1, read: [], extra: true },
    { version: 1, read: [{ id: "a", title: "A", path: "/a", format: "json", url: "http://evil" }] },
    { version: 1, read: [{ id: "a", title: "A", path: "api/a", format: "json" }] },
    { version: 1, read: [{ id: "a", title: "A", path: "/api/../secret", format: "json" }] },
    { version: 1, read: [{ id: "a", title: "A", path: "/api/a?x=1", format: "json" }] },
    { version: 1, read: [{ id: "a", title: "A", path: "/api/%2e%2e/x", format: "json" }] },
    { version: 1, read: [{ id: "a", title: "A", path: "/api//x", format: "json" }] },
    { version: 1, read: [{ id: "a", title: "A", path: "/.env", format: "json" }] },
    { version: 1, read: [{ id: "a", title: "A", path: "/api/a/", format: "json" }] },
    { version: 1, read: [{ id: "a", title: "A", path: "/api/a", format: "xml" }] },
    { version: 1, read: [{ id: "Bad_ID", title: "A", path: "/api/a", format: "json" }] },
    { version: 1, read: [{ id: "a", title: "", path: "/api/a", format: "json" }] },
    {
      version: 1,
      read: [
        { id: "a", title: "A", path: "/api/a", format: "json" },
        { id: "a", title: "B", path: "/api/b", format: "json" },
      ],
    },
  ];
  for (const raw of bads) {
    const r = contract.validateAiContract(raw);
    assert.equal(r.ok, false, "应拒绝: " + JSON.stringify(raw));
    assert.ok(r.errors.length > 0);
  }
});

test("目录聚合:list_tools 摘要不暴露 path；非法/static 声明 fail closed；仅列出合法数据源", () => {
  const valid = catalog.describeToolData("ai-valid");
  assert.deepEqual(valid.dataSources.map((s) => s.id), ["zeta", "alpha"]);
  assert.ok(valid.dataSources.every((s) => !("path" in s)), "列表摘要不得暴露内部路径");

  const invalid = catalog.describeToolData("ai-invalid");
  assert.ok(invalid.aiError && invalid.aiError.includes("version"), JSON.stringify(invalid));
  assert.equal(invalid.dataSources, undefined);

  const stat = catalog.describeToolData("ai-static");
  assert.ok(stat.aiError && stat.aiError.includes("app"), JSON.stringify(stat));

  assert.deepEqual(catalog.describeToolData("ai-none"), {});

  const all = catalog.listAllDataSources();
  assert.deepEqual(all.map((x) => `${x.tool.id}/${x.source.id}`), ["ai-valid/alpha", "ai-valid/zeta"]);
  assert.equal(all[0].mimeType, "application/json");
  assert.equal(all[1].mimeType, "text/plain");

  assert.throws(() => catalog.getReadSource("no-such", "x"), (e) => e.status === 404);
  assert.throws(() => catalog.getReadSource("ai-none", "x"), (e) => e.status === 404);
  assert.throws(() => catalog.getReadSource("ai-invalid", "x"), (e) => e.status === 400);
  assert.throws(() => catalog.getReadSource("ai-valid", "missing"), (e) => e.status === 404);
  assert.equal(catalog.getReadSource("ai-valid", "alpha").source.title, "A");
});

test("工具未运行时 readToolData 返回 503，不发起请求", async () => {
  await assert.rejects(
    () => read.readToolData("ai-valid", "alpha", { quiet: true }),
    (e) => e.status === 503 && e.message.includes("未运行"),
  );
});

test("只读执行器:JSON/Markdown/文本正常返回稳定信封；固定 GET 且不转发调用方令牌/Cookie", async () => {
  const tool = { id: "fake", port: basePort };
  const j = await read.readSource(tool, { id: "j", title: "J", path: "/json", format: "json" });
  assert.equal(j.tool, "fake");
  assert.equal(j.source, "j");
  assert.equal(j.format, "json");
  assert.deepEqual(j.data, { ok: true, n: 1 });
  assert.ok(j.fetchedAt && !Number.isNaN(Date.parse(j.fetchedAt)));

  const pj = await read.readSource(tool, { id: "p", title: "P", path: "/problem", format: "json" });
  assert.deepEqual(pj.data, { title: "x" });

  const md = await read.readSource(tool, { id: "m", title: "M", path: "/md", format: "markdown" });
  assert.equal(md.text, "# 标题\n正文");
  assert.equal(md.data, undefined);

  const tx = await read.readSource(tool, { id: "t", title: "T", path: "/text", format: "text" });
  assert.equal(tx.text, "hello");

  const last = seenHeaders[seenHeaders.length - 1];
  assert.equal(last.method, "GET");
  assert.equal(last.headers.authorization, undefined);
  assert.equal(last.headers.cookie, undefined);
  assert.ok(String(last.headers["user-agent"] || "").includes("tools-center-ai-read"));
});

test("只读执行器:非 200/重定向/类型不符/非法 JSON/超大/超时/网络错误均拒绝", async () => {
  const tool = { id: "fake", port: basePort };
  const src = (pathName, format) => ({ id: "x", title: "X", path: pathName, format });

  await assert.rejects(() => read.readSource(tool, src("/error", "json")), (e) => e.status === 502 && e.message.includes("HTTP 500"));
  await assert.rejects(() => read.readSource(tool, src("/redirect", "json")), (e) => e.status === 502 && e.message.includes("重定向"));
  await assert.rejects(() => read.readSource(tool, src("/html", "json")), (e) => e.status === 502 && e.message.includes("Content-Type"));
  await assert.rejects(() => read.readSource(tool, src("/bad-json", "json")), (e) => e.status === 502 && e.message.includes("JSON"));
  await assert.rejects(() => read.readSource(tool, src("/big-cl", "json"), { maxBytes: 100 }), (e) => e.status === 502 && e.message.includes("过大"));
  await assert.rejects(() => read.readSource(tool, src("/big-chunk", "json"), { maxBytes: 100 }), (e) => e.status === 502 && e.message.includes("过大"));
  await assert.rejects(() => read.readSource(tool, src("/slow", "json"), { timeoutMs: 50 }), (e) => e.status === 504 && e.message.includes("超时"));
  await assert.rejects(
    () => read.readSource({ id: "fake", port: 1 }, src("/json", "json"), { timeoutMs: 300 }),
    (e) => e.status === 502 && e.message.includes("请求本地工具失败"),
  );
  await assert.rejects(() => read.readSource({ id: "fake", port: 0 }, src("/json", "json")), (e) => e.status === 503);
});