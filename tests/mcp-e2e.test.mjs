// tests/mcp-e2e.test.mjs - 端到端：真实启动 server.mjs，验证令牌管理、MCP、REST、静态托管
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-mcp-e2e-"));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;

let child, logs = "", writeToken = "", readToken = "", writeTokenId = "";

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
  return { status: r.status, body: j, text, headers: r.headers };
}

async function mcp(method, params, token = writeToken, id = 1) {
  return post("/mcp", { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }, token);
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

test("令牌管理:生成(只返回一次明文)、列表不泄露、两把 scope 不同", async () => {
  const a = await post("/api/admin/ai-tokens", { name: "dsh-nas", scope: "write" });
  assert.equal(a.status, 201);
  assert.ok(a.body.token.startsWith("tc_ai_"));
  writeToken = a.body.token; writeTokenId = a.body.record.id;
  const b = await post("/api/admin/ai-tokens", { name: "readonly-agent", scope: "read" });
  readToken = b.body.token;
  assert.equal(b.body.record.scope, "read");
  const list = await (await fetch(BASE + "/api/admin/ai-tokens")).json();
  assert.equal(list.tokens.length, 2);
  assert.ok(!JSON.stringify(list).includes(writeToken), "列表不得泄露明文");
  assert.ok(!JSON.stringify(list).includes("sha256"));
});

test("无令牌/错令牌:POST /mcp 与 /api/ai/* 统一 401", async () => {
  const r1 = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, "");
  assert.equal(r1.status, 401);
  const r2 = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, "tc_ai_wrong");
  assert.equal(r2.status, 401);
  const r3 = await fetch(BASE + "/api/ai/tools");
  assert.equal(r3.status, 401);
  const r4 = await post("/api/ai/tools/list_tools/call", {}, "");
  assert.equal(r4.status, 401);
});

test("MCP:initialize / notifications 202 / tools/list(11 个带 annotations)", async () => {
  const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal(init.body.result.serverInfo.name, "tools-center");
  assert.ok(init.body.result.capabilities.tools);
  const notif = await post("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }, writeToken);
  assert.equal(notif.status, 202);
  const list = await mcp("tools/list");
  const tools = list.body.result.tools;
  assert.equal(tools.length, 11);
  assert.ok(tools.some((t) => t.name === "get_capability_catalog"));
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["capture_platform_page", "delete_tool", "deploy_tool", "get_capability_catalog", "get_guide", "get_logs", "list_tools", "read_tool_data", "read_tool_file", "restart_tool", "update_tool_files"]);
  const del = tools.find((t) => t.name === "delete_tool");
  assert.equal(del.annotations.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === "get_guide").annotations.readOnlyHint, true);
  assert.equal(tools.find((t) => t.name === "read_tool_data").annotations.readOnlyHint, true);
  const ping = await mcp("ping");
  assert.deepEqual(ping.body.result, {});
});

test("MCP:get_guide 与资源 tc://guide 同源；未知工具报错", async () => {
  const g = await mcp("tools/call", { name: "get_guide", arguments: {} });
  assert.equal(g.body.result.isError, undefined);
  const text = g.body.result.content[0].text;
  assert.ok(text.includes("POST {BASE}/mcp"));
  assert.ok(text.includes("deploy_tool"));
  const res = await mcp("resources/list");
  assert.equal(res.body.result.resources[0].uri, "tc://guide");
  const rd = await mcp("resources/read", { uri: "tc://guide" });
  assert.equal(rd.body.result.contents[0].text, text, "resource 与 get_guide 内容一致");
  const bad = await mcp("tools/call", { name: "no_such_tool", arguments: {} });
  assert.equal(bad.body.error.code, -32602);
});

test("MCP:deploy_tool(static) → 浏览器 URL 直接可访问；update/read/list/delete 全链路", async () => {
  const dep = await mcp("tools/call", {
    name: "deploy_tool",
    arguments: {
      id: "mcp-site", type: "static", name: "MCP 站点", icon: "🌐",
      files: [{ path: "index.html", content: "<!DOCTYPE html><html><body>MCP-PAGE</body></html>" }],
    },
  });
  const sc = dep.body.result.structuredContent;
  assert.equal(dep.body.result.isError, undefined, JSON.stringify(dep.body));
  assert.equal(sc.ok, true);
  assert.equal(sc.url, `${BASE}/tool/mcp-site/`);
  const page = await fetch(sc.url);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes("MCP-PAGE"));

  const up = await mcp("tools/call", {
    name: "update_tool_files",
    arguments: { id: "mcp-site", put: [{ path: "app.js", content: "console.log('mcp-js');" }] },
  });
  assert.equal(up.body.result.isError, undefined, JSON.stringify(up.body));
  const js = await fetch(`${BASE}/tool/mcp-site/app.js`);
  assert.ok((await js.text()).includes("mcp-js"));
  const spa = await fetch(`${BASE}/tool/mcp-site/deep/route`);
  assert.ok((await spa.text()).includes("MCP-PAGE"));

  const rd = await mcp("tools/call", { name: "read_tool_file", arguments: { id: "mcp-site", path: "app.js" } });
  assert.ok(rd.body.result.structuredContent.content.includes("mcp-js"));

  const ls = await mcp("tools/call", { name: "list_tools", arguments: {} });
  const found = ls.body.result.structuredContent.tools.find((t) => t.id === "mcp-site");
  assert.ok(found);
  assert.equal(found.type, "static");
  assert.equal(found.url, `${BASE}/tool/mcp-site/`);

  const noConfirm = await mcp("tools/call", { name: "delete_tool", arguments: { id: "mcp-site", confirm: false } });
  assert.equal(noConfirm.body.result.isError, true);
  const del = await mcp("tools/call", { name: "delete_tool", arguments: { id: "mcp-site", confirm: true } });
  assert.equal(del.body.result.isError, undefined);
  assert.equal((await fetch(`${BASE}/tool/mcp-site/`)).status, 404);
});

test("REST:/api/ai/tools、call、openapi.json 与 MCP 同源", async () => {
  const list = await (await fetch(BASE + "/api/ai/tools", { headers: { Authorization: "Bearer " + writeToken } })).json();
  assert.equal(list.tools.length, 11);
  const dep = await post("/api/ai/tools/deploy_tool/call", {
    id: "rest-site", type: "static", files: [{ path: "index.html", content: "<h1>REST-OK</h1>" }],
  }, writeToken);
  assert.equal(dep.status, 200, dep.text);
  assert.equal(dep.body.result.ok, true);
  assert.equal(dep.body.result.url, `${BASE}/tool/rest-site/`);
  const page = await fetch(`${BASE}/tool/rest-site/`);
  assert.ok((await page.text()).includes("REST-OK"));
  const callList = await post("/api/ai/tools/list_tools/call", {}, writeToken);
  assert.ok(callList.body.result.tools.some((t) => t.id === "rest-site"));
  const oa = await (await fetch(BASE + "/api/ai/openapi.json", { headers: { Authorization: "Bearer " + writeToken } })).json();
  assert.equal(oa.openapi, "3.1.0");
  assert.ok(oa.paths["/api/ai/tools/deploy_tool/call"]);
  assert.ok(oa.components.securitySchemes.bearerAuth);
});

test("只读 scope:可读不可写(MCP isError / REST 403)", async () => {
  const ok = await mcp("tools/call", { name: "list_tools", arguments: {} }, readToken);
  assert.equal(ok.body.result.isError, undefined);
  const badMcp = await mcp("tools/call", { name: "deploy_tool", arguments: { id: "x", type: "static", files: [{ path: "index.html", content: "x" }] } }, readToken);
  assert.equal(badMcp.body.result.isError, true);
  const badRest = await post("/api/ai/tools/deploy_tool/call", { id: "x", type: "static", files: [{ path: "index.html", content: "x" }] }, readToken);
  assert.equal(badRest.status, 403);
});

test("AI 只读数据源:deploy ai → list_tools dataSources → read_tool_data / MCP Resource / REST", async () => {
  const aiAppServer = `import http from "node:http";
const port = parseInt(process.argv[2] || "0", 10);
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, {"Content-Type":"application/json"}); return res.end('{"ok":true}'); }
  if (req.url === "/api/metrics") { res.writeHead(200, {"Content-Type":"application/json; charset=utf-8"}); return res.end(JSON.stringify({ ok: true, cpu: 12.5, from: "e2e-ai" })); }
  if (req.url === "/api/export.md") { res.writeHead(200, {"Content-Type":"text/markdown; charset=utf-8"}); return res.end("# 数据报告\\n\\n- 行1"); }
  res.writeHead(404, {"Content-Type":"application/json"}); res.end('{"error":"not found"}');
}).listen(port, "127.0.0.1", () => console.log("ai-app up " + port));
`;
  const ai = {
    version: 1,
    read: [
      { id: "metrics", title: "系统指标", description: "CPU 等", path: "/api/metrics", format: "json" },
      { id: "report", title: "报告", path: "/api/export.md", format: "markdown" },
    ],
  };
  try {
    const dep = await mcp("tools/call", {
      name: "deploy_tool",
      arguments: { id: "ai-app", type: "app", name: "AI 数据应用", ai, files: [{ path: "server.mjs", content: aiAppServer }] },
    });
    assert.equal(dep.body.result.isError, undefined, JSON.stringify(dep.body));
    assert.equal(dep.body.result.structuredContent.healthy, true);

    const ls = await mcp("tools/call", { name: "list_tools", arguments: {} }, readToken);
    const found = ls.body.result.structuredContent.tools.find((t) => t.id === "ai-app");
    assert.ok(found, "list_tools 应包含 ai-app");
    assert.deepEqual(found.dataSources.map((s) => s.id), ["metrics", "report"]);
    assert.ok(!JSON.stringify(found).includes("/api/metrics"), "list_tools 摘要不得暴露内部 path");
    assert.equal(found.aiError, undefined);

    const rd = await mcp("tools/call", { name: "read_tool_data", arguments: { tool: "ai-app", source: "metrics" } }, readToken);
    assert.equal(rd.body.result.isError, undefined, JSON.stringify(rd.body));
    const data = rd.body.result.structuredContent;
    assert.equal(data.tool, "ai-app");
    assert.equal(data.source, "metrics");
    assert.equal(data.format, "json");
    assert.deepEqual(data.data, { ok: true, cpu: 12.5, from: "e2e-ai" });
    assert.ok(data.fetchedAt && !Number.isNaN(Date.parse(data.fetchedAt)));
    assert.ok(rd.body.result.content[0].text.includes('"cpu"'));

    const md = await mcp("tools/call", { name: "read_tool_data", arguments: { tool: "ai-app", source: "report" } }, readToken);
    assert.equal(md.body.result.isError, undefined, JSON.stringify(md.body));
    assert.ok(md.body.result.structuredContent.text.includes("# 数据报告"));

    const rest = await post("/api/ai/tools/read_tool_data/call", { tool: "ai-app", source: "metrics" }, readToken);
    assert.equal(rest.status, 200, rest.text);
    assert.equal(rest.body.result.data.cpu, 12.5);

    const miss = await mcp("tools/call", { name: "read_tool_data", arguments: { tool: "ai-app", source: "nope" } }, readToken);
    assert.equal(miss.body.result.isError, true);
    assert.ok(miss.body.result.content[0].text.includes("数据源不存在"));
    const missRest = await post("/api/ai/tools/read_tool_data/call", { tool: "ai-app", source: "nope" }, readToken);
    assert.equal(missRest.status, 404);

    const rl = await mcp("resources/list", {}, readToken);
    const uris = rl.body.result.resources.map((r) => r.uri);
    assert.equal(uris[0], "tc://guide");
    assert.ok(uris.includes("tc://tools/ai-app/data/metrics"));
    assert.ok(uris.includes("tc://tools/ai-app/data/report"));
    const meta = rl.body.result.resources.find((r) => r.uri === "tc://tools/ai-app/data/metrics");
    assert.equal(meta.mimeType, "application/json");
    assert.equal(meta.name, "AI 数据应用 · 系统指标");

    const rr = await mcp("resources/read", { uri: "tc://tools/ai-app/data/metrics" }, readToken);
    assert.equal(rr.body.result.contents[0].mimeType, "application/json");
    assert.deepEqual(JSON.parse(rr.body.result.contents[0].text), { ok: true, cpu: 12.5, from: "e2e-ai" });
    const rmd = await mcp("resources/read", { uri: "tc://tools/ai-app/data/report" }, readToken);
    assert.equal(rmd.body.result.contents[0].mimeType, "text/markdown");
    assert.ok(rmd.body.result.contents[0].text.includes("# 数据报告"));

    const modernRes = await fetch(BASE + "/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Authorization: "Bearer " + readToken,
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "resources/list" }),
    });
    const modernJ = await modernRes.json();
    assert.equal(modernJ.result.resultType, "complete");
    assert.equal(modernJ.result.ttlMs, 30000);
    assert.equal(modernJ.result.cacheScope, "private");
    const modernReadRes = await fetch(BASE + "/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Authorization: "Bearer " + readToken,
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "resources/read", params: { uri: "tc://tools/ai-app/data/metrics" } }),
    });
    const modernReadJ = await modernReadRes.json();
    assert.equal(modernReadJ.result.resultType, "complete");
    assert.equal(modernReadJ.result.ttlMs, 0);
    assert.equal(modernReadJ.result.cacheScope, "private");

    const badStatic = await post("/api/ai/tools/deploy_tool/call", {
      id: "ai-static-bad", type: "static", ai, files: [{ path: "index.html", content: "x" }],
    }, writeToken);
    assert.equal(badStatic.status, 400, badStatic.text);
    const badPath = await post("/api/ai/tools/deploy_tool/call", {
      id: "ai-bad-path", type: "app",
      ai: { version: 1, read: [{ id: "x", title: "X", path: "/../secret", format: "json" }] },
      files: [{ path: "server.mjs", content: aiAppServer }],
    }, writeToken);
    assert.equal(badPath.status, 400, badPath.text);
    assert.equal((await fetch(BASE + "/tool/ai-static-bad/")).status, 404);
  } finally {
    await mcp("tools/call", { name: "delete_tool", arguments: { id: "ai-app", confirm: true } }).catch(() => {});
  }
});

test("Origin 校验:异源 403、同源放行、无 Origin 放行；JSON 解析错误 400", async () => {
  const evil = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + writeToken, Origin: "http://evil.example" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(evil.status, 403);
  const same = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + writeToken, Origin: BASE },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(same.status, 200);
  const badJson = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + writeToken },
    body: "{not json",
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, -32700);
  const getMcp = await fetch(BASE + "/mcp", { headers: { Authorization: "Bearer " + writeToken } });
  assert.equal(getMcp.status, 405);
});

test("设置:PUBLIC_BASE_URL 影响返回 URL；保存后可读回", async () => {
  const save = await post("/api/admin/settings", { modules: {}, publicBaseUrl: "http://192.168.2.1:2626" });
  assert.equal(save.status, 200, save.text);
  assert.equal(save.body.publicBaseUrl, "http://192.168.2.1:2626");
  const dep = await mcp("tools/call", {
    name: "deploy_tool",
    arguments: { id: "pbu-site", type: "static", files: [{ path: "index.html", content: "<h1>PBU</h1>" }] },
  });
  assert.equal(dep.body.result.structuredContent.url, "http://192.168.2.1:2626/tool/pbu-site/");
  const bad = await post("/api/admin/settings", { modules: {}, publicBaseUrl: "not-a-url" });
  assert.equal(bad.status, 400);
  // 恢复为空（用请求 Host 回退）
  await post("/api/admin/settings", { modules: {}, publicBaseUrl: "" });
  const gs = await (await fetch(BASE + "/api/admin/settings")).json();
  assert.equal(gs.publicBaseUrl, "");
});

test("MCP 双时代:版本不回显任意值、非法版本头 400 -32022、modern discover 与 tools/list", async () => {
  const unknownInit = await mcp("initialize", { protocolVersion: "1999-01-01", capabilities: {} });
  assert.equal(unknownInit.status, 200);
  assert.equal(unknownInit.body.result.protocolVersion, "2025-11-25", "不支持应回落最新 legacy，而不是原样回显");
  const legacyInit = await mcp("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
  assert.equal(legacyInit.body.result.protocolVersion, "2025-11-25");

  const badHeaderRes = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + writeToken,
      "MCP-Protocol-Version": "1999-01-01",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" }),
  });
  assert.equal(badHeaderRes.status, 400);
  const badHeader = await badHeaderRes.json();
  assert.equal(badHeader.error.code, -32022);
  assert.equal(badHeader.error.data.requested, "1999-01-01");
  assert.ok(badHeader.error.data.supported.includes("2026-07-28"));

  const badMeta = await mcp("ping", { _meta: { "io.modelcontextprotocol/protocolVersion": "1999-01-01" } });
  assert.equal(badMeta.body.error.code, -32022);

  // modern 2026-07-28: server/discover 返回官方形状
  const discRes = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + writeToken,
      "MCP-Protocol-Version": "2026-07-28",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/discover" }),
  });
  assert.equal(discRes.status, 200);
  const disc = await discRes.json();
  assert.equal(disc.result.resultType, "complete");
  assert.ok(disc.result.supportedVersions.includes("2026-07-28"));
  assert.equal(disc.result._meta["io.modelcontextprotocol/serverInfo"].name, "tools-center");
  assert.equal(disc.result.capabilities.tools.listChanged, false);
  assert.equal(disc.result.ttlMs, 3600000);
  assert.equal(disc.result.cacheScope, "public");

  const modernListRes = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + writeToken,
      "MCP-Protocol-Version": "2026-07-28",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
  });
  assert.equal(modernListRes.status, 200);
  const modernList = await modernListRes.json();
  assert.equal(modernList.result.tools.length, 11);
  assert.equal(modernList.result.resultType, "complete");
  assert.equal(modernList.result.ttlMs, 3600000);
  assert.equal(modernList.result.cacheScope, "public");

  const modernPingRes = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Authorization: "Bearer " + writeToken,
      "MCP-Protocol-Version": "2026-07-28",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
  });
  const modernPing = await modernPingRes.json();
  assert.equal(modernPing.result.resultType, "complete");

  // 非 modern 请求不能调用 server/discover
  const discLegacy = await mcp("server/discover");
  assert.equal(discLegacy.body.error.code, -32601);
});

test("静态托管:无尾斜杠 301 规范化保留查询串；自定义 404 页不参与 Range(无 Content-Range)", async () => {
  const dep = await mcp("tools/call", {
    name: "deploy_tool",
    arguments: {
      id: "redir-site", type: "static",
      files: [
        { path: "index.html", content: "<!DOCTYPE html><html><body>REDIR</body></html>" },
        { path: "404.html", content: "<!DOCTYPE html><html><body>NOT-FOUND-PAGE</body></html>" },
        { path: "app.js", content: "console.log(1);" },
      ],
    },
  });
  assert.equal(dep.body.result.isError, undefined, JSON.stringify(dep.body));
  const redir = await fetch(BASE + "/tool/redir-site?x=1", { redirect: "manual" });
  assert.equal(redir.status, 301);
  assert.equal(redir.headers.get("location"), "/tool/redir-site/?x=1");
  const nope = await fetch(BASE + "/tool/redir-site/missing.png", { headers: { Range: "bytes=0-3" } });
  assert.equal(nope.status, 404);
  assert.equal(nope.headers.get("content-range"), null, "404 自定义页不应返回 Content-Range");
  assert.ok((await nope.text()).includes("NOT-FOUND-PAGE"));
  const okRange = await fetch(BASE + "/tool/redir-site/app.js", { headers: { Range: "bytes=0-3" } });
  assert.equal(okRange.status, 206);
  assert.equal(await okRange.text(), "cons");
});

test("REST 错误状态映射:参数 400、不存在 404、重名 409", async () => {
  const badParam = await post("/api/ai/tools/deploy_tool/call", {
    id: "rest-err", files: [{ path: "index.html", content: "x" }],
  }, writeToken);
  assert.equal(badParam.status, 400);
  const missing = await post("/api/ai/tools/read_tool_file/call", { id: "no-such-id", path: "a.txt" }, writeToken);
  assert.equal(missing.status, 404);
  await post("/api/ai/tools/deploy_tool/call", {
    id: "rest-dup", type: "static", files: [{ path: "index.html", content: "1" }],
  }, writeToken);
  const dup = await post("/api/ai/tools/deploy_tool/call", {
    id: "rest-dup", type: "static", files: [{ path: "index.html", content: "2" }],
  }, writeToken);
  assert.equal(dup.status, 409);
});

test("删除工具返回自动备份文件名", async () => {
  const del = await mcp("tools/call", { name: "delete_tool", arguments: { id: "redir-site", confirm: true } });
  const sc = del.body.result.structuredContent;
  assert.equal(del.body.result.isError, undefined, JSON.stringify(del.body));
  assert.ok(sc.backup && /^tools-redir-site-.*\.zip$/.test(sc.backup), "应包含单工具备份: " + sc.backup);
});

test("吊销令牌:立即 401", async () => {
  const rv = await post("/api/admin/ai-tokens/revoke", { id: writeTokenId });
  assert.equal(rv.status, 200);
  const r = await mcp("ping", null, writeToken);
  assert.equal(r.status, 401);
});