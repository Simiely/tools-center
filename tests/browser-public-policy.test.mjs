// tests/browser-public-policy.test.mjs - 浏览器策略「公网直访」模式集成测试（按 NAS 文件配置路径）
// 覆盖：默认关闭时未列白名单公网 origin 被拒；写文件开启 allowPublicInternet 后热生效、任意公网域名可开；
// 字面内网/回环/localhost/userinfo 仍拒绝；平台自带截图 subject=platform 不受公网模式放宽；
// 关闭开关后立即恢复精确白名单行为。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-browser-public-"));
const DATA_DIR = path.join(tmp, "data");
const PORT = 23000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
const WORKER_TOKEN = "public-policy-worker-token";
let child, fake, aiToken = "", logs = "";
let pageSeq = 0;
const fakeCalls = [];

function sendJson(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(b);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function writePolicy(allowPublicInternet) {
  fs.writeFileSync(path.join(DATA_DIR, "browser-policy.json"), JSON.stringify({
    enabled: true,
    allowedOrigins: ["http://listed.test"],
    allowPublicInternet,
    workerUrl: `http://127.0.0.1:${fake.address().port}`,
    workerToken: WORKER_TOKEN,
  }));
}

async function startFakeWorker() {
  fake = http.createServer(async (req, res) => {
    if (req.url === "/health") return sendJson(res, 200, { ok: true, connected: true, pages: 0 });
    const body = await readBody(req);
    fakeCalls.push({ path: req.url, body });
    if (req.headers.authorization !== "Bearer " + WORKER_TOKEN) {
      return sendJson(res, 401, { ok: false, code: "unauthorized", error: "bad token" });
    }
    const action = req.url.slice(1);
    if (action === "open") {
      const u = new URL(body.url);
      const ok = body.allowPublicInternet === true || (Array.isArray(body.allowOrigins) && body.allowOrigins.includes(u.origin));
      if (!ok) return sendJson(res, 403, { ok: false, code: "origin_denied", error: "origin denied" });
      const pageId = "p" + (++pageSeq);
      return sendJson(res, 200, { ok: true, pageId, title: "T:" + u.href, url: u.href, origin: u.origin });
    }
    if (action === "screenshot") {
      const target = body.url || "http://listed.test/";
      const u = new URL(target);
      return sendJson(res, 200, { ok: true, data: Buffer.from("PNG").toString("base64"), width: 100, height: 80, title: "S", url: target, origin: u.origin });
    }
    if (action === "title") return sendJson(res, 200, { ok: true, title: "T", url: "http://listed.test/", origin: "http://listed.test" });
    if (action === "text") return sendJson(res, 200, { ok: true, text: "body", truncated: false, url: "http://listed.test/", origin: "http://listed.test" });
    if (action === "close") return sendJson(res, 200, { ok: true, closed: true });
    return sendJson(res, 404, { ok: false, error: "unknown" });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
}

async function post(url, body, tok = aiToken) {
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

async function makeToolToken(id) {
  const dep = await aiCall("deploy_tool", {
    id, type: "app", name: id, capabilities: ["browser:read"],
    files: [{ path: "server.mjs", content: `import http from "node:http";http.createServer((q,r)=>{r.setHeader("Content-Type","text/plain");if(q.url==="/t"){r.end(process.env.CAP_TOKEN||"")}else{r.end("ok")}}).listen(Number(process.argv[2]),"127.0.0.1");` }],
  });
  assert.equal(dep.status, 200, dep.text);
  const list = await (await fetch(BASE + "/api/admin/capability-grants")).json();
  const tool = list.tools.find((t) => t.id === id);
  const grant = await post("/api/admin/capability-grants", { toolId: id, scope: "browser:read", revision: tool.revision }, "");
  assert.equal(grant.status, 200, grant.text);
  const u = String(dep.body.result.url).replace(/\/?$/, "/");
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try { const r = await fetch(u + "t"); if (r.ok) return (await r.text()).trim(); } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("工具未启动: " + id);
}

before(async () => {
  await startFakeWorker();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writePolicy(false);
  child = spawn(process.execPath, ["server.mjs", String(PORT)], {
    cwd: repo,
    env: {
      ...process.env,
      TOOLS_DIR: path.join(tmp, "tools"),
      DATA_DIR,
      // 故意不设 BROWSER_ALLOWED_ORIGINS / BROWSER_ALLOW_PUBLIC_INTERNET，走与 NAS 一致的纯文件配置
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stdout.on("data", (d) => { logs += d.toString(); });
  child.stderr.on("data", (d) => { logs += d.toString(); });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const r = await fetch(BASE + "/api/version"); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  const t = await post("/api/admin/ai-tokens", { name: "public-e2e", scope: "write" }, "");
  aiToken = t.body.token;
});

after(() => {
  try { fake && fake.close(); } catch {}
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  try { child.kill("SIGKILL"); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("公网模式开关：默认关闭→文件热开启→字面内网仍拒→平台内置截图不放宽→关闭恢复", async () => {
  const tok = await makeToolToken("public-reader-test");

  // 1. 默认关闭：名单外公网 origin 被拒
  const denied = await action("open", { url: "https://unlisted.example.com/a" }, tok);
  assert.equal(denied.status, 403, denied.text);
  assert.equal(denied.body.code, "origin_denied");

  // 2. 只改 browser-policy.json 文件（不重启服务）：开启后热生效
  writePolicy(true);
  const allowed = await action("open", { url: "https://unlisted.example.com/a" }, tok);
  assert.equal(allowed.status, 200, allowed.text);
  const listed = await action("open", { url: "http://listed.test/x" }, tok);
  assert.equal(listed.status, 200, listed.text);

  // 3. 字面内网/回环/链路本地/CGNAT/localhost/userinfo 在公网模式下仍拒绝
  for (const bad of [
    "http://127.0.0.1:8080/",
    "http://192.168.2.1:2626/",
    "http://[::1]:8080/",
    "http://169.254.169.254/latest",
    "http://100.64.0.1/",
    "http://localhost:8080/",
    "https://user:pass@unlisted.example.com/",
    "file:///etc/passwd",
  ]) {
    const r = await action("open", { url: bad }, tok);
    assert.ok(r.status === 400 || r.status === 403, `${bad} 应拒绝，实得 ${r.status}`);
    assert.notEqual(r.status, 200, `${bad} 不得在公网模式放行`);
  }

  // 4. 平台内置截图 subject=platform 仍只允许平台自身 origin，且下发 worker 的 allowPublicInternet 必须为 false
  fakeCalls.length = 0;
  const ownShot = await aiCall("capture_platform_page", { url: BASE + "/" });
  assert.equal(ownShot.status, 200, ownShot.text);
  const platformCall = fakeCalls.find((c) => c.path === "/screenshot");
  assert.ok(platformCall, "fake worker 应收到平台截图请求");
  assert.equal(platformCall.body.allowPublicInternet, false, "subject=platform 必须禁用公网模式");
  assert.ok(!platformCall.body.allowOrigins.includes("https://unlisted.example.com"), "平台截图白名单不得混入外部 origin");
  const extShot = await aiCall("capture_platform_page", { url: "https://unlisted.example.com/" });
  assert.equal(extShot.status, 403, extShot.text);

  // 5. 关闭开关后立即恢复精确白名单
  writePolicy(false);
  const closedAgain = await action("open", { url: "https://unlisted.example.com/b" }, tok);
  assert.equal(closedAgain.status, 403, closedAgain.text);
});
