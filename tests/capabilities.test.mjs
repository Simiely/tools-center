// tests/capabilities.test.mjs - 统一能力运行时端到端测试
// 覆盖：scope 注册表/校验、令牌不落明文、目录聚合、app 令牌动态注入与撤销、
// 管理员按 revision 授权、只读数据桥、浏览器 scope 门禁与审计。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateCapabilityDeclaration,
  scopeSatisfies,
  requiredScopeForBrowserAction,
  browserActionAllowed,
  BASE_RUNTIME_SCOPES,
} from "../lib/capabilities/scopes.js";
import {
  issueToken, verifyToken, revokeForTool, revokeForSubject, listActiveTokens, tokenCount, resetTokens,
} from "../lib/capabilities/tokens.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-capabilities-"));
const DATA_DIR = path.join(tmp, "data");
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
let child, logs = "", token = "";

async function waitUp() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const r = await fetch(BASE + "/api/version"); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server 未在 15s 内启动:\n" + logs);
}

async function post(url, body, tok, extraHeaders = {}) {
  const headers = { "Content-Type": "application/json", ...extraHeaders };
  if (tok) headers.Authorization = "Bearer " + tok;
  const r = await fetch(BASE + url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: j, text };
}

async function aiCall(name, args, tok = token) {
  return post(`/api/ai/tools/${name}/call`, args, tok);
}

before(async () => {
  child = spawn(process.execPath, ["server.mjs", String(PORT)], {
    cwd: repo,
    env: {
      ...process.env,
      TOOLS_DIR: path.join(tmp, "tools"),
      DATA_DIR,
      BROWSER_ENABLED: "false",
      BROWSER_WORKER_URL: "",
      BROWSER_WORKER_TOKEN: "super-secret-worker-token",
      SOME_PLATFORM_TOKEN: "super-secret-platform-token",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });
  await waitUp();
  const t = await post("/api/admin/ai-tokens", { name: "cap-e2e", scope: "write" }, "");
  assert.equal(t.status, 201, t.text);
  token = t.body.token;
});
after(() => {
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  try { child.kill("SIGKILL"); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("scopes:白名单校验、继承关系与浏览器动作映射", () => {
  assert.deepEqual(validateCapabilityDeclaration("app", ["storage", "browser:read", "browser:interact"]), []);
  assert.ok(validateCapabilityDeclaration("app", ["browser"]).some((e) => e.includes("browser:read / browser:interact")));
  assert.ok(validateCapabilityDeclaration("static", ["storage"]).some((e) => e.includes("仅支持 app")));
  assert.ok(validateCapabilityDeclaration("app", ["storage", "storage"]).some((e) => e.includes("重复")));
  assert.equal(validateCapabilityDeclaration("app", "storage")[0], "capabilities 需为数组");
  assert.equal(scopeSatisfies("browser:interact", "browser:read"), true);
  assert.equal(scopeSatisfies("browser:read", "browser:interact"), false);
  assert.equal(browserActionAllowed("browser:read", "screenshot"), true);
  assert.equal(browserActionAllowed("browser:read", "click"), false);
  assert.equal(browserActionAllowed("browser:interact", "click"), true);
  assert.equal(requiredScopeForBrowserAction("eval"), null);
  assert.equal(requiredScopeForBrowserAction("cmd"), null);
  assert.deepEqual(BASE_RUNTIME_SCOPES, ["catalog:read", "tool-data:read"]);
});

test("tokens:随机不透明、按工具/主体撤销、快照不含明文", () => {
  resetTokens();
  const a = issueToken({ subject: "tool:a", toolId: "a", revision: "r1", scopes: ["catalog:read", "browser:read"] });
  const b = issueToken({ subject: "tool:b", toolId: "b", revision: "r1", scopes: ["tool-data:read"] });
  const p = issueToken({ subject: "platform", scopes: ["catalog:read"], ttlMs: 10000 });
  assert.ok(a.token.startsWith("tc_cap_"));
  assert.equal(tokenCount(), 3);
  assert.equal(verifyToken(a.token).toolId, "a");
  assert.equal(verifyToken("tc_cap_wrong"), null);
  const snap = listActiveTokens();
  assert.equal(snap.length, 3);
  assert.ok(!JSON.stringify(snap).includes(a.token), "快照不得含明文令牌");
  assert.ok(!JSON.stringify(snap).includes("hash"), "快照不得含哈希");
  assert.equal(revokeForTool("a"), 1);
  assert.equal(verifyToken(a.token), null);
  assert.ok(verifyToken(b.token));
  assert.equal(revokeForSubject("platform"), 1);
  assert.equal(verifyToken(p.token), null);
  assert.equal(verifyToken(b.token).toolId, "b");
  resetTokens();
});

test("目录:无 worker 时 browser=disabled，storage=available；未部署工具时 tools 为空", async () => {
  const r = await aiCall("get_capability_catalog", {});
  assert.equal(r.status, 200, r.text);
  const cat = r.body.result;
  assert.equal(cat.version, 1);
  const browser = cat.platform.find((p) => p.id === "browser");
  assert.equal(browser.status, "disabled");
  assert.ok(browser.scopes.includes("browser:read") && browser.scopes.includes("browser:interact"));
  assert.equal(cat.platform.find((p) => p.id === "storage").status, "available");
  assert.deepEqual(cat.tools, []);
  assert.ok(!JSON.stringify(cat).includes("8201"), "目录不得泄露 worker 内部端口");
  assert.ok(!JSON.stringify(cat).includes("CAP_TOKEN"));
});

test("MCP 资源 tc://capabilities 与 get_capability_catalog 同源", async () => {
  const rl = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "resources/list" }, token);
  const uris = rl.body.result.resources.map((r) => r.uri);
  assert.ok(uris.includes("tc://capabilities"));
  const rr = await post("/mcp", { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "tc://capabilities" } }, token);
  const data = JSON.parse(rr.body.result.contents[0].text);
  assert.equal(data.version, 1);
  assert.ok(data.platform.some((p) => p.id === "browser"));
});

test("部署校验：static 不得声明能力；旧 browser 声明被拒绝", async () => {
  const staticDep = await aiCall("deploy_tool", {
    id: "bad-static", type: "static", files: [{ path: "index.html", content: "<h1>x</h1>" }], capabilities: ["storage"],
  });
  assert.notEqual(staticDep.status, 200, staticDep.text);
  const legacy = await aiCall("deploy_tool", {
    id: "legacy-browser", type: "app",
    files: [{ path: "server.mjs", content: "import http from 'node:http'; http.createServer((q,s)=>s.end('ok')).listen(process.argv[2]);" }],
    capabilities: ["browser"],
  });
  assert.notEqual(legacy.status, 200, legacy.text);
  assert.ok(legacy.text.includes("browser:read"));
});

test("app 令牌动态注入：基础只读 scope + storage；目录、数据桥、撤销与 revision 失效", async () => {
  const dataServer = `import http from "node:http";
const port = parseInt(process.argv[2] || "0", 10);
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, {"Content-Type":"application/json"}); return res.end('{"ok":true}'); }
  if (req.url === "/api/metrics") { res.writeHead(200, {"Content-Type":"application/json"}); return res.end(JSON.stringify({ cpu: 42 })); }
  res.writeHead(404); res.end();
}).listen(port, "127.0.0.1");
`;
  const d = await aiCall("deploy_tool", {
    id: "data-app", type: "app", name: "数据应用",
    ai: { version: 1, read: [{ id: "metrics", title: "指标", path: "/api/metrics", format: "json" }] },
    files: [{ path: "server.mjs", content: dataServer }],
  });
  assert.equal(d.status, 200, d.text);

  const capServer = `import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const port = parseInt(process.argv[2] || "0", 10);
const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, {"Content-Type":"application/json"}); res.end(b); };
http.createServer(async (req, res) => {
  if (req.url === "/health") return send(res, 200, { ok: true });
  if (req.url === "/token") return send(res, 200, { token: process.env.CAP_TOKEN || "" });
  if (req.url === "/write") {
    const dir = process.env.CAP_STORAGE_DIR || "";
    const f = path.join(dir, "probe.txt");
    try {
      fs.writeFileSync(f, "ok", "utf8");
      return send(res, 200, { ok: true, content: fs.readFileSync(f, "utf8"), dirExists: fs.statSync(dir).isDirectory() });
    } catch (e) {
      return send(res, 200, { ok: false, error: e.code + ": " + e.message, dirExists: fs.existsSync(dir) });
    }
  }
  if (req.url === "/check") {
    const r = await fetch(process.env.CAP_BROKER_URL + "/catalog", { headers: { Authorization: "Bearer " + process.env.CAP_TOKEN } });
    const j = await r.json().catch(() => null);
    return send(res, 200, {
      hasBroker: !!process.env.CAP_BROKER_URL,
      tokenPrefix: (process.env.CAP_TOKEN || "").slice(0, 7),
      hasStorage: !!process.env.CAP_STORAGE_DIR,
      leaksWorkerToken: !!process.env.BROWSER_WORKER_TOKEN,
      leaksPlatformToken: !!process.env.SOME_PLATFORM_TOKEN,
      status: r.status,
      body: j,
    });
  }
  send(res, 404, { error: "not found" });
}).listen(port, "127.0.0.1");
`;
  const c = await aiCall("deploy_tool", {
    id: "cap-app", type: "app", name: "能力应用", capabilities: ["storage"],
    files: [{ path: "server.mjs", content: capServer }],
  });
  assert.equal(c.status, 200, c.text);
  const toolUrl = String(c.body.result.url).replace(/\/?$/, "/");

  const check = await (await fetch(toolUrl + "check")).json();
  assert.equal(check.hasBroker, true);
  assert.equal(check.tokenPrefix, "tc_cap_");
  assert.equal(check.hasStorage, true, "storage 声明即注入 CAP_STORAGE_DIR");
  const capStorageDir = path.join(DATA_DIR, "tools", "cap-app");
  assert.equal(fs.existsSync(capStorageDir), true, "storage 声明后平台必须在启动前创建工具数据目录");
  assert.equal(fs.statSync(capStorageDir).isDirectory(), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(capStorageDir).mode & 0o777, 0o700, "工具数据目录应使用最小权限 0700");
  }
  const writeRes = await (await fetch(toolUrl + "write")).json();
  assert.equal(writeRes.ok, true, JSON.stringify(writeRes));
  assert.equal(writeRes.dirExists, true);
  assert.equal(writeRes.content, "ok");
  assert.equal(fs.readFileSync(path.join(capStorageDir, "probe.txt"), "utf8"), "ok");
  assert.equal(fs.existsSync(path.join(DATA_DIR, "tools", "data-app")), false, "未声明 storage 的 app 不得被创建数据目录");
  assert.equal(check.leaksWorkerToken, false, "工具不得继承 BROWSER_WORKER_TOKEN");
  assert.equal(check.leaksPlatformToken, false, "工具不得继承平台 TOKEN 类环境变量");
  assert.equal(check.status, 200, JSON.stringify(check));
  assert.deepEqual(check.body.result.catalog.thisSubject.scopes, ["catalog:read", "tool-data:read", "storage"]);
  const cat = check.body.result.catalog;
  assert.ok(cat.tools.some((t) => t.id === "data-app" && t.dataSources.some((s) => s.id === "metrics")));
  assert.ok(!JSON.stringify(cat).includes("/api/metrics"), "目录不暴露内部 path");

  const raw = (await (await fetch(toolUrl + "token")).json()).token;
  assert.ok(raw.startsWith("tc_cap_"));
  // 直接用运行时令牌读取另一个工具的数据源
  const rd = await post("/api/capabilities/runtime/data/read", { tool: "data-app", source: "metrics" }, raw);
  assert.equal(rd.status, 200, rd.text);
  assert.deepEqual(rd.body.result.data, { cpu: 42 });
  // 无令牌/伪造令牌 401
  const noAuth = await post("/api/capabilities/runtime/data/read", { tool: "data-app", source: "metrics" }, "");
  assert.equal(noAuth.status, 401);
  const bad = await post("/api/capabilities/runtime/data/read", { tool: "data-app", source: "metrics" }, "tc_cap_fake");
  assert.equal(bad.status, 401);
  // 无 browser scope 调浏览器动作 403
  const denied = await post("/api/capabilities/runtime/browser/action", { action: "screenshot", url: BASE + "/" }, raw);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "scope_denied");

  // 代码文件直接变化（未重启）时 revision 已变：旧令牌被新鲜度检查立即作废
  const serverFile = path.join(tmp, "tools", "cap-app", "server.mjs");
  fs.appendFileSync(serverFile, "\n// revision changed\n");
  const stale = await post("/api/capabilities/runtime/data/read", { tool: "data-app", source: "metrics" }, raw);
  assert.equal(stale.status, 401, stale.text);
  assert.equal(stale.body.code, "token_stale");

  // 数据目录被外部移除后，重启工具必须重新创建目录并保持可写
  fs.rmSync(capStorageDir, { recursive: true, force: true });
  const restart = await post("/api/tools/cap-app/restart", {});
  assert.equal(restart.status, 200, restart.text);
  assert.equal(restart.body.healthy, true, restart.text);
  assert.equal(fs.existsSync(capStorageDir), true, "重启时必须重新准备 CAP_STORAGE_DIR");
  const writeAfter = await (await fetch(toolUrl + "write")).json();
  assert.equal(writeAfter.ok, true, JSON.stringify(writeAfter));
  assert.equal(writeAfter.content, "ok");
});

test("storage 目录准备失败：拒绝启动并暴露明确错误，不留下半成品工具", async () => {
  const blockedData = path.join(DATA_DIR, "tools", "blocked-app");
  fs.mkdirSync(path.dirname(blockedData), { recursive: true });
  fs.writeFileSync(blockedData, "occupied-by-file");
  const miniServer = `import http from "node:http";
const port = parseInt(process.argv[2] || "0", 10);
http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); }).listen(port, "127.0.0.1");
`;
  const dep = await aiCall("deploy_tool", {
    id: "blocked-app", type: "app", name: "目录冲突应用", capabilities: ["storage"],
    files: [{ path: "server.mjs", content: miniServer }],
  });
  assert.notEqual(dep.status, 200, dep.text);
  assert.ok(dep.text.includes("存储目录准备失败"), dep.text);
  assert.equal(fs.readFileSync(blockedData, "utf8"), "occupied-by-file", "失败启动不得改动占位文件");
  assert.equal(fs.existsSync(path.join(tmp, "tools", "blocked-app")), false, "启动失败应回滚工具目录");
});

test("管理员授权：声明≠授权、按 revision 绑定、授权后重启注入 browser scope、撤销/更新失效", async () => {
  const browserServer = `import http from "node:http";
const port = parseInt(process.argv[2] || "0", 10);
const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, {"Content-Type":"application/json"}); res.end(b); };
http.createServer((req, res) => {
  if (req.url === "/health") return send(res, 200, { ok: true });
  if (req.url === "/token") return send(res, 200, { token: process.env.CAP_TOKEN || "" });
  if (req.url === "/scopes") {
    return fetch(process.env.CAP_BROKER_URL + "/catalog", { headers: { Authorization: "Bearer " + process.env.CAP_TOKEN } })
      .then((r) => r.json()).then((j) => send(res, 200, j));
  }
  send(res, 404, { error: "not found" });
}).listen(port, "127.0.0.1");
`;
  const dep = await aiCall("deploy_tool", {
    id: "browser-app", type: "app", name: "浏览器应用", capabilities: ["browser:read"],
    files: [{ path: "server.mjs", content: browserServer }],
  });
  assert.equal(dep.status, 200, dep.text);
  const toolUrl = String(dep.body.result.url).replace(/\/?$/, "/");
  const beforeCat = await (await fetch(toolUrl + "scopes")).json();
  assert.deepEqual(beforeCat.result.catalog.thisSubject.scopes, ["catalog:read", "tool-data:read"]);
  const tokenBefore = (await (await fetch(toolUrl + "token")).json()).token;
  const denied = await post("/api/capabilities/runtime/browser/action", { action: "screenshot", url: BASE + "/" }, tokenBefore);
  assert.equal(denied.status, 403, "仅声明未授权时无 browser scope");

  const list0 = await (await fetch(BASE + "/api/admin/capability-grants")).json();
  const bt = list0.tools.find((t) => t.id === "browser-app");
  assert.equal(bt.effectiveBrowserScope, "");
  const rev0 = bt.revision;

  const notDeclared = await post("/api/admin/capability-grants", { toolId: "browser-app", scope: "browser:interact" }, "");
  assert.equal(notDeclared.status, 400, notDeclared.text);
  const staleRev = await post("/api/admin/capability-grants", { toolId: "browser-app", scope: "browser:read", revision: "old" }, "");
  assert.equal(staleRev.status, 409, staleRev.text);

  const grant = await post("/api/admin/capability-grants", { toolId: "browser-app", scope: "browser:read", revision: rev0 }, "");
  assert.equal(grant.status, 200, grant.text);
  assert.equal(grant.body.grant.revision, rev0);
  assert.equal(grant.body.effectiveBrowserScope, "browser:read");

  // 授权后重启，新进程获得 browser:read；无 worker 时动作走 503 而非 403
  const afterCat = await (await fetch(toolUrl + "scopes")).json();
  assert.deepEqual(afterCat.result.catalog.thisSubject.scopes, ["catalog:read", "tool-data:read", "browser:read"]);
  const tokenAfter = (await (await fetch(toolUrl + "token")).json()).token;
  assert.notEqual(tokenAfter, tokenBefore, "重启后签发新令牌");
  const oldGone = await post("/api/capabilities/runtime/data/read", { tool: "data-app", source: "metrics" }, tokenBefore);
  assert.equal(oldGone.status, 401, "重启后旧令牌失效");
  const disabled = await post("/api/capabilities/runtime/browser/action", { action: "screenshot", url: BASE + "/" }, tokenAfter);
  assert.equal(disabled.status, 503, disabled.text);
  assert.equal(disabled.body.code, "browser_disabled");
  const clickDenied = await post("/api/capabilities/runtime/browser/action", { action: "click", pageId: "p1", selector: "a" }, tokenAfter);
  assert.equal(clickDenied.status, 403, "browser:read 不含交互动作");

  // 更新代码 → revision 变化 → 旧授权失效，需重新授权
  const up = await aiCall("update_tool_files", { id: "browser-app", put: [{ path: "v2.txt", content: "v2" }] });
  assert.equal(up.status, 200, up.text);
  const list1 = await (await fetch(BASE + "/api/admin/capability-grants")).json();
  const bt1 = list1.tools.find((t) => t.id === "browser-app");
  assert.notEqual(bt1.revision, rev0);
  assert.equal(bt1.effectiveBrowserScope, "");
  const afterUpdate = await (await fetch(toolUrl + "scopes")).json();
  assert.deepEqual(afterUpdate.result.catalog.thisSubject.scopes, ["catalog:read", "tool-data:read"]);

  // 重新授权后撤销
  const g2 = await post("/api/admin/capability-grants", { toolId: "browser-app", scope: "browser:read" }, "");
  assert.equal(g2.status, 200, g2.text);
  const rev = await post("/api/admin/capability-grants/revoke", { toolId: "browser-app", scope: "browser:read" }, "");
  assert.equal(rev.status, 200, rev.text);
  assert.equal(rev.body.revoked, true);
  const list2 = await (await fetch(BASE + "/api/admin/capability-grants")).json();
  assert.equal(list2.tools.find((t) => t.id === "browser-app").effectiveBrowserScope, "");
  assert.equal(fs.statSync(path.join(DATA_DIR, "capability-grants.json")).mode & 0o777, 0o600);
});

test("审计与截图访问：capabilities.jsonl 有记录且不含明文令牌；captures 拒绝路径穿越", async () => {
  const auditFile = path.join(DATA_DIR, "audit", "capabilities.jsonl");
  assert.ok(fs.existsSync(auditFile), "能力审计文件应存在");
  const audit = fs.readFileSync(auditFile, "utf8");
  assert.ok(audit.includes('"kind":"catalog"'));
  assert.ok(audit.includes('"kind":"browser"'));
  assert.ok(!audit.includes("tc_cap_"), "审计不得包含明文令牌");
  const bad = await fetch(BASE + "/api/captures/../secret.png");
  assert.ok(bad.status === 403 || bad.status === 404);
  const bad2 = await fetch(BASE + "/api/captures/platform/evil..png");
  assert.equal(bad2.status, 404); // 合法文件名校验通过但文件不存在，说明不允许 .. 目录穿越
});