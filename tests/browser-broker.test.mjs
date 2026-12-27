// tests/browser-broker.test.mjs - 受控 browser broker 端到端测试（假 worker，不依赖真实 Chromium）
// 覆盖：健康状态、open/页面上限、截图落盘、origin 白名单、页面归属隔离、两档 scope 门禁、
// 平台内置只读截图通道、worker 令牌不泄露、审计记录。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-browser-broker-"));
const DATA_DIR = path.join(tmp, "data");
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const WORKER_TOKEN = "worker-secret-test-token";
const ALLOWED = "http://allowed.test:9999";
let child, fake, logs = "", aiToken = "";
let pageSeq = 0;
const fakePages = new Map();
const fakeCalls = [];

function sendJson(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "charset": "utf-8" });
  res.end(b);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function fakeShot(url) {
  const u = new URL(url);
  return {
    data: Buffer.from("FAKEPNG:" + u.pathname).toString("base64"),
    width: 800, height: 600,
    title: "Title " + u.pathname,
    url: u.href,
    origin: u.origin,
  };
}

async function startFakeWorker() {
  fake = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, connected: true, pages: fakePages.size });
    }
    if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method" });
    if (req.headers.authorization !== "Bearer " + WORKER_TOKEN) {
      fakeCalls.push({ path: url.pathname, unauthorized: true });
      return sendJson(res, 401, { ok: false, code: "unauthorized", error: "unauthorized" });
    }
    const body = await readBody(req);
    fakeCalls.push({ path: url.pathname, body });
    const action = url.pathname.slice(1);
    if (action === "open") {
      const u = new URL(body.url);
      if (!Array.isArray(body.allowOrigins) || !body.allowOrigins.includes(u.origin)) {
        return sendJson(res, 403, { ok: false, code: "origin_denied", error: "origin denied" });
      }
      const pageId = "p" + (++pageSeq);
      fakePages.set(pageId, { url: u.href, origin: u.origin, title: "Title " + u.pathname });
      return sendJson(res, 200, { ok: true, pageId, title: "Title " + u.pathname, url: u.href, origin: u.origin });
    }
    if (action === "screenshot") {
      if (body.url) return sendJson(res, 200, { ok: true, ...fakeShot(body.url) });
      const p = fakePages.get(body.pageId);
      if (!p) return sendJson(res, 404, { ok: false, code: "page_not_found", error: "gone" });
      return sendJson(res, 200, { ok: true, ...fakeShot(p.url) });
    }
    if (action === "title" || action === "text") {
      const p = fakePages.get(body.pageId);
      if (!p) return sendJson(res, 404, { ok: false, code: "page_not_found", error: "gone" });
      return action === "title"
        ? sendJson(res, 200, { ok: true, title: p.title, url: p.url, origin: p.origin })
        : sendJson(res, 200, { ok: true, text: "hello page text", truncated: false, url: p.url, origin: p.origin });
    }
    if (action === "close") {
      const existed = fakePages.delete(body.pageId);
      return sendJson(res, 200, { ok: true, closed: existed });
    }
    if (action === "interact") {
      const p = fakePages.get(body.pageId);
      if (!p) return sendJson(res, 404, { ok: false, code: "page_not_found", error: "gone" });
      return sendJson(res, 200, { ok: true, action: body.action, url: p.url, origin: p.origin });
    }
    return sendJson(res, 404, { ok: false, error: "unknown" });
  });
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  return fake.address().port;
}

async function waitUp() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const r = await fetch(BASE + "/api/version"); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server 未在 15s 内启动:\n" + logs);
}

async function post(url, body, tok) {
  const headers = { "Content-Type": "application/json" };
  if (tok) headers.Authorization = "Bearer " + tok;
  const r = await fetch(BASE + url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, body: j, text };
}
async function aiCall(name, args, tok = aiToken) {
  return post(`/api/ai/tools/${name}/call`, args, tok);
}
async function action(act, params, tok) {
  return post("/api/capabilities/runtime/browser/action", { action: act, ...params }, tok);
}

const browserServer = `import http from "node:http";
const port = parseInt(process.argv[2] || "0", 10);
const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, {"Content-Type":"application/json"}); res.end(b); };
http.createServer((req, res) => {
  if (req.url === "/health") return send(res, 200, { ok: true });
  if (req.url === "/token") return send(res, 200, { token: process.env.CAP_TOKEN || "" });
  if (req.url === "/leak") return send(res, 200, { worker: process.env.BROWSER_WORKER_TOKEN || "", workerUrl: process.env.BROWSER_WORKER_URL || "" });
  send(res, 404, { error: "not found" });
}).listen(port, "127.0.0.1");
`;

async function deployAndAuthorize(id, capabilities) {
  const dep = await aiCall("deploy_tool", {
    id, type: "app", name: id, capabilities,
    files: [{ path: "server.mjs", content: browserServer }],
  });
  assert.equal(dep.status, 200, dep.text);
  const url = String(dep.body.result.url).replace(/\/?$/, "/");
  const list = await (await fetch(BASE + "/api/admin/capability-grants")).json();
  const tool = list.tools.find((t) => t.id === id);
  assert.ok(tool, "工具应出现在授权列表");
  const grant = await post("/api/admin/capability-grants", { toolId: id, scope: capabilities[0], revision: tool.revision }, "");
  assert.equal(grant.status, 200, grant.text);
  const tok = (await (await fetch(url + "token")).json()).token;
  assert.ok(tok.startsWith("tc_cap_"));
  return { url, token: tok };
}

before(async () => {
  const fakePort = await startFakeWorker();
  child = spawn(process.execPath, ["server.mjs", String(PORT)], {
    cwd: repo,
    env: {
      ...process.env,
      TOOLS_DIR: path.join(tmp, "tools"),
      DATA_DIR,
      BROWSER_ENABLED: "true",
      BROWSER_WORKER_URL: `http://127.0.0.1:${fakePort}`,
      BROWSER_WORKER_TOKEN: WORKER_TOKEN,
      BROWSER_ALLOWED_ORIGINS: ALLOWED,
      BROWSER_MAX_CONTEXTS_PER_TOOL: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });
  await waitUp();
  const t = await post("/api/admin/ai-tokens", { name: "browser-e2e", scope: "write" }, "");
  assert.equal(t.status, 201, t.text);
  aiToken = t.body.token;
});
after(() => {
  try { fake && fake.close(); } catch {}
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  try { child.kill("SIGKILL"); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("目录:worker 可用时 browser=available；不泄露 worker 地址/令牌", async () => {
  const r = await aiCall("get_capability_catalog", {});
  const b = r.body.result.platform.find((p) => p.id === "browser");
  assert.equal(b.status, "available");
  const raw = JSON.stringify(r.body);
  assert.ok(!raw.includes(WORKER_TOKEN), "目录不得泄露 worker 令牌");
  assert.ok(!raw.includes("127.0.0.1:" + fake.address().port), "目录不得泄露 worker 地址");
});

test("browser:read：open 上限、截图落盘/访问、title/text、origin 拒绝、页面归属隔离、关闭", async () => {
  const a1 = await deployAndAuthorize("browser-app", ["browser:read"]);
  const a2 = await deployAndAuthorize("browser-app2", ["browser:read"]);
  const leak = await (await fetch(a1.url + "leak")).json();
  assert.equal(leak.worker, "", "工具进程不得继承 worker 令牌");
  assert.equal(leak.workerUrl, "", "工具进程不得继承 worker 地址");

  const open = await action("open", { url: ALLOWED + "/hello" }, a1.token);
  assert.equal(open.status, 200, open.text);
  const pageId = open.body.result.pageId;
  assert.ok(pageId);

  const open2 = await action("open", { url: ALLOWED + "/second" }, a1.token);
  assert.equal(open2.status, 429, open2.text);
  assert.equal(open2.body.code, "too_many_pages");

  const shot = await action("screenshot", { pageId, fullPage: true }, a1.token);
  assert.equal(shot.status, 200, shot.text);
  const cap = shot.body.result.capture;
  assert.ok(cap.url.startsWith(BASE + "/api/captures/browser-app/"));
  assert.equal(cap.width, 800);
  assert.equal(cap.height, 600);
  assert.equal(cap.origin, ALLOWED);
  const img = await fetch(cap.url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await img.arrayBuffer()).toString(), "FAKEPNG:/hello");

  // 直接按 URL 截图：不占用页面名额
  const shotUrl = await action("screenshot", { url: ALLOWED + "/direct" }, a1.token);
  assert.equal(shotUrl.status, 200, shotUrl.text);
  assert.equal(shotUrl.body.result.capture.origin, ALLOWED);
  assert.ok(fs.existsSync(path.join(DATA_DIR, "captures", "browser-app", path.basename(shotUrl.body.result.capture.urlPath))));

  const denied = await action("screenshot", { url: "http://evil.test/" }, a1.token);
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.body.code, "origin_denied");
  const badProto = await action("screenshot", { url: "file:///etc/passwd" }, a1.token);
  assert.equal(badProto.status, 400);
  assert.equal(badProto.body.code, "invalid_url");

  const title = await action("title", { pageId }, a1.token);
  assert.equal(title.status, 200, title.text);
  assert.equal(title.body.result.title, "Title /hello");
  const text = await action("text", { pageId }, a1.token);
  assert.equal(text.status, 200, text.text);
  assert.equal(text.body.result.text, "hello page text");

  const clickDenied = await action("click", { pageId, selector: "#x" }, a1.token);
  assert.equal(clickDenied.status, 403, clickDenied.text);
  assert.equal(clickDenied.body.code, "scope_denied");

  const otherShot = await action("screenshot", { pageId }, a2.token);
  assert.equal(otherShot.status, 403, otherShot.text);
  assert.equal(otherShot.body.code, "page_forbidden");
  const otherClose = await action("close", { pageId }, a2.token);
  assert.equal(otherClose.status, 403, otherClose.text);

  const closed = await action("close", { pageId }, a1.token);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.body.result.closed, true);
  const gone = await action("title", { pageId }, a1.token);
  assert.equal(gone.status, 404, gone.text);
  assert.equal(gone.body.code, "page_not_found");
  const reopen = await action("open", { url: ALLOWED + "/again" }, a1.token);
  assert.equal(reopen.status, 200, reopen.text);
});

test("browser:interact：交互动作可用、只读动作继承、eval/cmd 永不暴露", async () => {
  const a = await deployAndAuthorize("browser-interact", ["browser:interact"]);
  const open = await action("open", { url: ALLOWED + "/form" }, a.token);
  assert.equal(open.status, 200, open.text);
  const pageId = open.body.result.pageId;
  for (const [act, params] of [
    ["click", { pageId, selector: "#btn" }],
    ["fill", { pageId, selector: "#name", text: "abc" }],
    ["press", { pageId, key: "Enter" }],
    ["scroll", { pageId, y: 500 }],
  ]) {
    const r = await action(act, params, a.token);
    assert.equal(r.status, 200, act + ": " + r.text);
    assert.equal(r.body.result.ok, true);
  }
  const shot = await action("screenshot", { pageId }, a.token);
  assert.equal(shot.status, 200, "browser:interact 蕴含 browser:read: " + shot.text);
  for (const badAct of ["eval", "cmd", "newtab"]) {
    const r = await action(badAct, { pageId }, a.token);
    assert.equal(r.status, 400, badAct + ": " + r.text);
    assert.equal(r.body.code, "invalid_action");
  }
});

test("平台内置截图：只允许平台 origin，写 audit，不接受外部白名单 origin", async () => {
  const ok = await aiCall("capture_platform_page", { url: BASE + "/", fullPage: true });
  assert.equal(ok.status, 200, ok.text);
  const cap = ok.body.result.capture;
  assert.ok(cap.url.startsWith(BASE + "/api/captures/platform/"));
  const img = await fetch(cap.url);
  assert.equal(img.status, 200);
  assert.equal(Buffer.from(await img.arrayBuffer()).toString(), "FAKEPNG:/");
  const external = await aiCall("capture_platform_page", { url: ALLOWED + "/hello" });
  assert.equal(external.status, 403, external.text);
  assert.equal(external.body.code, "origin_denied");
  const fileUrl = await aiCall("capture_platform_page", { url: "file:///etc/passwd" });
  assert.equal(fileUrl.status, 400, fileUrl.text);

  assert.ok(fakeCalls.length > 0);
  assert.ok(fakeCalls.every((c) => !c.unauthorized), "平台调用 worker 必须带正确令牌");
  const audit = fs.readFileSync(path.join(DATA_DIR, "audit", "capabilities.jsonl"), "utf8");
  assert.ok(audit.includes('"kind":"browser"'));
  assert.ok(audit.includes('"subject":"platform"'));
  assert.ok(!audit.includes(WORKER_TOKEN), "审计不得含 worker 令牌");
  assert.ok(!audit.includes("tc_cap_"), "审计不得含运行令牌");
});