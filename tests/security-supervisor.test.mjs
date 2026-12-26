// tests/security-supervisor.test.mjs - 第二轮走查修复回归：
// 进程监督/对账（pause/resume 不重复拉起、端口/配置变更生效、健康失败回滚、崩溃退避）
// 出站 HTTP 安全边界、只读文件双检/硬链接、link URL 白名单、恢复事务回滚、/api/files 旁路关闭、Git 导入事务
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sec2-"));
const DATA = path.join(tmp, "data");
const TOOLS = path.join(tmp, "tools");
process.env.DATA_DIR = DATA;
process.env.TOOLS_DIR = TOOLS;

const { CONFIG } = await import("../lib/core/config.js");
CONFIG.HEALTH_WAIT_MS = 700;
CONFIG.HEALTH_TIMEOUT_MS = 300;
CONFIG.RESTART_BACKOFF_BASE_MS = 80;
CONFIG.RESTART_BACKOFF_MAX_MS = 400;
CONFIG.RESTART_MAX_FAILS = 3;
CONFIG.SIGTERM_GRACE_MS = 200;
CONFIG.BACKUP_KEEP = 2;

const registry = await import("../lib/core/registry.js");
const manager = await import("../lib/core/manager.js");
const lifecycle = await import("../lib/core/lifecycle.js");
const deploy = await import("../lib/core/deploy.js");
const toolbackup = await import("../lib/core/toolbackup.js");
const backup = await import("../lib/core/backup.js");
const { readToolFile } = deploy;
const { isValidLinkUrl, scanTools, getTool, createTool, updateToolMeta } = registry;
const { isPrivateIp, safeTargetUrl, fetchOutbound } = await import("../lib/core/outbound-http.js");
const { precheckZipBuffer } = await import("../lib/core/upload.js");
const { zipPackDir } = await import("../lib/core/zip.js");
const { importFromGit, deriveIdFromUrl } = await import("../lib/core/git.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SERVER_SRC = `
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const port = Number(process.argv[2]);
let v = "V1";
try { v = fs.readFileSync(path.join(process.cwd(), "version.txt"), "utf8").trim() || "V1"; } catch {}
http.createServer((req, res) => {
  if (req.url === "/health") {
    const ok = !v.startsWith("BAD");
    res.writeHead(ok ? 200 : 500, { "Content-Type": "text/plain" });
    res.end(v);
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end(v);
}).listen(port, "127.0.0.1");
try { fs.appendFileSync(path.join(process.cwd(), "starts.log"), process.pid + "\\n"); } catch {}
`;
const CRASH_SRC = `
import fs from "node:fs";
import path from "node:path";
fs.appendFileSync(path.join(process.cwd(), "starts.log"), process.pid + "\\n");
setTimeout(() => process.exit(1), 25);
`;
function writeAppDir(id, port, version = "V1", src = SERVER_SRC) {
  const dir = path.join(TOOLS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "tool.json"), JSON.stringify({
    id, name: id, type: "app", cmd: ["node", "server.mjs", String(port)], port, health: "/health",
  }, null, 2), "utf8");
  fs.writeFileSync(path.join(dir, "server.mjs"), src, "utf8");
  fs.writeFileSync(path.join(dir, "version.txt"), version, "utf8");
  return dir;
}

async function waitHealth(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(300) });
      if (r.ok) return await r.text();
    } catch {}
    await sleep(50);
  }
  throw new Error("等待 health 超时: " + port);
}

before(async () => { registry.scanTools(); });
after(async () => {
  for (const t of registry.listTools()) {
    if (t.type === "app") { try { await manager.stop(t); } catch {} }
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

// ---------------- 出站 HTTP 安全边界 ----------------
test("outbound: IPv4/IPv6 私网、映射/NAT64/6to4 与非法地址全部拦截", async () => {
  const blocked = [
    "127.0.0.1", "10.0.0.1", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:192.168.1.1", "64:ff9b::7f00:1", "64:ff9b::a00:1",
    "2002:7f00:1::1", "2001:db8::1", "not-an-ip", "",
  ];
  for (const ip of blocked) assert.equal(isPrivateIp(ip), true, "应拦截 " + ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(isPrivateIp(ip), false, "公网地址不应被拦截: " + ip);
  }
  // DNS 全量解析：只要有一个私网地址就拒绝
  const lookupMixed = async () => ([{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }]);
  assert.equal(await safeTargetUrl("http://example.test/", lookupMixed), false);
  const lookupPublic = async () => ([{ address: "93.184.216.34", family: 4 }]);
  assert.equal(await safeTargetUrl("http://example.test/", lookupPublic), true);
  await assert.rejects(() => fetchOutbound("http://127.0.0.1:8080/"), /内网|保留地址|拒绝/);
  await assert.rejects(() => fetchOutbound("http://[::ffff:127.0.0.1]:8080/"), /内网|保留地址|拒绝/);
  await assert.rejects(() => fetchOutbound("ftp://example.com/a.zip"), /http\/https/);
});

// ---------------- 进程监督/对账 ----------------
test("manager: pause/resume 不重复拉起；配置(端口/cmd)变更 reload 生效", async () => {
  const dir = writeAppDir("sup-app", 8180, "V1");
  scanTools();
  let r = await manager.reconcile(getTool("sup-app"));
  assert.equal(r.healthy, true, "首次启动应健康");
  assert.equal(await waitHealth(8180), "V1");
  assert.equal(fs.readFileSync(path.join(dir, "starts.log"), "utf8").trim().split("\n").length, 1);

  // 幂等对账：配置未变不重启
  r = await manager.reconcile(getTool("sup-app"));
  assert.equal(r.changed, false);

  // 暂停：等待退出，端口关闭，启动次数不变
  lifecycle.setPaused("sup-app", true);
  scanTools();
  r = await manager.reconcile(getTool("sup-app"));
  assert.equal(r.paused, true);
  assert.equal(manager.statusOf(getTool("sup-app")).status, "stopped");
  await assert.rejects(() => fetch("http://127.0.0.1:8180/health", { signal: AbortSignal.timeout(300) }));
  await sleep(400);
  assert.equal(fs.readFileSync(path.join(dir, "starts.log"), "utf8").trim().split("\n").length, 1, "暂停不应重复拉起");

  // 恢复：只拉起一次
  lifecycle.setPaused("sup-app", false);
  scanTools();
  r = await manager.reconcile(getTool("sup-app"));
  assert.equal(r.healthy, true);
  await sleep(600);
  assert.equal(fs.readFileSync(path.join(dir, "starts.log"), "utf8").trim().split("\n").length, 2, "恢复只应拉起一次");

  // 修改端口（模拟 reload 检测到配置变更）：旧端口停、新端口起
  fs.writeFileSync(path.join(dir, "tool.json"), JSON.stringify({
    id: "sup-app", name: "sup-app", type: "app", cmd: ["node", "server.mjs", "8181"], port: 8181, health: "/health",
  }, null, 2), "utf8");
  scanTools();
  r = await manager.reconcile(getTool("sup-app"));
  assert.equal(r.changed, true);
  assert.equal(r.healthy, true);
  assert.equal(await waitHealth(8181), "V1");
  await assert.rejects(() => fetch("http://127.0.0.1:8180/health", { signal: AbortSignal.timeout(300) }));
  assert.equal(fs.readFileSync(path.join(dir, "starts.log"), "utf8").trim().split("\n").length, 3);
});

test("manager: 崩溃退避有上限；连续失败后停止拉起，手动重启清零", async () => {
  const dir = writeAppDir("crash-app", 8184, "V1", CRASH_SRC);
  scanTools();
  await manager.reconcile(getTool("crash-app"));
  await sleep(1300);
  const lines = () => (fs.existsSync(path.join(dir, "starts.log")) ? fs.readFileSync(path.join(dir, "starts.log"), "utf8").trim().split("\n").filter(Boolean).length : 0);
  assert.equal(manager.statusOf(getTool("crash-app")).status, "error", "连续失败应停止拉起");
  assert.equal(lines(), CONFIG.RESTART_MAX_FAILS + 1, "最多尝试 MAX+1 次");
  const before = lines();
  await sleep(500);
  // 普通 sync 不应绕过 error 状态继续风暴拉起
  await manager.sync();
  assert.equal(lines(), before, "error 状态 sync 不应重启");
  await manager.stop(getTool("crash-app"));
});

test("deploy: 健康失败回滚旧版本（updateToolFiles 快照事务）", async () => {
  const dep = await deploy.deployAiTool({
    id: "apply-app", type: "app", name: "apply", entry: "server.mjs", health: "/health",
    files: [
      { path: "server.mjs", content: SERVER_SRC },
      { path: "version.txt", content: "GOOD1" },
    ],
  }, { baseUrl: "http://nas.local:2626" });
  assert.equal(dep.ok, true);
  const t = getTool("apply-app");
  const port = t.port;
  assert.equal(await waitHealth(port), "GOOD1");

  await assert.rejects(
    () => deploy.updateToolFiles({ id: "apply-app", put: [{ path: "version.txt", content: "BAD2" }] }, { baseUrl: "http://nas.local:2626" }),
    /健康检查未通过|已回滚/,
  );
  assert.equal(await waitHealth(port), "GOOD1", "回滚后旧进程应恢复并保持健康");
  assert.equal(fs.readFileSync(path.join(t.dir, "version.txt"), "utf8").trim(), "GOOD1", "旧文件应换回");
  assert.equal(getTool("apply-app").valid, true);
});

test("deploy: 回滚后旧版本仍不健康时不得假阳性，需人工介入并保留真实错误", async () => {
  const dep = await deploy.deployAiTool({
    id: "rollback-fail", type: "app", name: "rollback-fail", entry: "server.mjs", health: "/health",
    files: [
      { path: "server.mjs", content: SERVER_SRC },
      { path: "version.txt", content: "GOOD1" },
    ],
  }, { baseUrl: "http://nas.local:2626" });
  assert.equal(dep.ok, true);
  const t = getTool("rollback-fail");
  // 模拟“旧目录里的代码已损坏但旧进程还在跑”：新版本健康失败后回滚到这份坏旧代码，重启必然失败
  fs.writeFileSync(path.join(t.dir, "server.mjs"), "process.exit(1);\n", "utf8");
  await assert.rejects(
    () => deploy.updateToolFiles({ id: "rollback-fail", put: [{ path: "version.txt", content: "BAD2" }] }, { baseUrl: "http://nas.local:2626" }),
    (e) => {
      assert.match(e.message, /健康检查未通过/);
      assert.equal(e.rolledBack, false, "旧版本不健康时 rolledBack 不能为 true");
      assert.equal(e.rollbackHealthy, false);
      assert.equal(e.manualInterventionRequired, true);
      assert.match(e.message, /人工介入/);
      return true;
    },
  );
  try { await manager.stop(getTool("rollback-fail")); } catch {}
});

test("manager: 无 health 声明但进程立即退出视为启动失败", async () => {
  const dir = path.join(TOOLS, "exit-app");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "tool.json"), JSON.stringify({
    id: "exit-app", name: "exit-app", type: "app", cmd: ["node", "server.mjs"], port: 8185,
  }), "utf8");
  fs.writeFileSync(path.join(dir, "server.mjs"), "process.exit(1);\n", "utf8");
  scanTools();
  const r = await manager.reconcile(getTool("exit-app"));
  assert.equal(r.healthy, false);
  await manager.stop(getTool("exit-app"));
});

// ---------------- 读权限 & link URL ----------------
test("read_tool_file: 只读令牌双检 data/.env/声明文件、拒绝符号链接目标与硬链接", async () => {
  await deploy.deployAiTool({
    id: "ro-static", type: "static", name: "ro",
    files: [{ path: "index.html", content: "<h1>ok</h1>" }, { path: "a.txt", content: "A" }],
  }, { baseUrl: "http://nas.local:2626" });
  const site = path.join(getTool("ro-static").dir, "site");
  fs.writeFileSync(path.join(site, ".env"), "SECRET=1", "utf8");
  fs.mkdirSync(path.join(site, "data"), { recursive: true });
  fs.writeFileSync(path.join(site, "data", "secret.txt"), "S", "utf8");
  fs.mkdirSync(path.join(site, "DATA"), { recursive: true });
  fs.writeFileSync(path.join(site, "DATA", "s2.txt"), "S2", "utf8");
  fs.symlinkSync(".env", path.join(site, "link.txt"));
  fs.linkSync(path.join(site, "a.txt"), path.join(site, "b.txt"));

  assert.equal(readToolFile({ id: "ro-static", path: "index.html" }, { readOnly: true }).ok, true);
  for (const p of [".env", "data/secret.txt", "DATA/s2.txt", "manifest.json", "tool.json", "link.txt", "b.txt"]) {
    assert.throws(() => readToolFile({ id: "ro-static", path: p }, { readOnly: true }), (e) => e.status === 403, "应 403: " + p);
  }
  assert.equal(readToolFile({ id: "ro-static", path: ".env" }, { readOnly: false }).content, "SECRET=1");
});

test("link URL: createTool/updateToolMeta 拒绝非 http(s) 且 create 失败不留目录", () => {
  for (const bad of ["javascript:alert(1)", "data:text/html,<h1>x</h1>", "ftp://example.com", "http://", "//example.com", "http://exa mple.com"]) {
    assert.equal(isValidLinkUrl(bad), false, "应拒绝 " + bad);
    assert.throws(() => createTool({ name: "bad-link", type: "link", url: bad }), /http\(s\)/);
    assert.ok(!fs.existsSync(path.join(TOOLS, "tool-link-bad")), "失败不应遗留目录");
  }
  const t = createTool({ id: "good-link", name: "good", type: "link", url: "https://example.com/a?b=1" });
  assert.equal(t.valid, true);
  assert.throws(() => updateToolMeta("good-link", { url: "javascript:void(0)" }), /http\(s\)/);
  assert.equal(getTool("good-link").url, "https://example.com/a?b=1", "非法更新不应改旧值");

  // 存量非法 manifest：scanTools 标为 invalid，不自动删除
  const badDir = path.join(TOOLS, "legacy-bad-link");
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, "tool.json"), JSON.stringify({ id: "legacy-bad-link", name: "legacy", type: "link", url: "javascript:alert(1)" }), "utf8");
  scanTools();
  const bad = getTool("legacy-bad-link");
  assert.ok(bad && bad.valid === false);
  assert.ok(fs.existsSync(badDir), "存量非法 link 不应被自动删除");
});

// ---------------- 恢复事务 ----------------
test("restoreFromZip: 备份内容健康检查失败 → 回滚旧版本并恢复旧服务", async () => {
  const dir = writeAppDir("rb-app", 8183, "GOOD-RB");
  scanTools();
  let r = await manager.reconcile(getTool("rb-app"));
  assert.equal(r.healthy, true);
  const port = getTool("rb-app").port;
  assert.equal(await waitHealth(port), "GOOD-RB");

  // 构造一个含坏版本(health 500)的备份 zip
  const badSrc = path.join(tmp, "bad-src");
  fs.mkdirSync(badSrc, { recursive: true });
  fs.writeFileSync(path.join(badSrc, "tool.json"), fs.readFileSync(path.join(dir, "tool.json"), "utf8"));
  fs.writeFileSync(path.join(badSrc, "server.mjs"), SERVER_SRC, "utf8");
  fs.writeFileSync(path.join(badSrc, "version.txt"), "BAD-RB", "utf8");
  const zipBuf = zipPackDir(badSrc, "tools/rb-app");
  const backupDir = path.join(DATA, "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const zipFile = "tools-bad-rb.zip";
  fs.writeFileSync(path.join(backupDir, zipFile), zipBuf);

  await assert.rejects(
    () => toolbackup.restoreFromZip(zipFile, ["rb-app"]),
    (e) => /健康检查|回滚/.test(e.message) && e.rolledBack === true,
  );
  assert.equal(getTool("rb-app").valid, true);
  assert.equal(fs.readFileSync(path.join(dir, "version.txt"), "utf8").trim(), "GOOD-RB", "文件应换回旧版本");
  assert.equal(await waitHealth(port), "GOOD-RB", "旧服务应重新健康");
  assert.equal(fs.readdirSync(TOOLS).filter((n) => n.startsWith("rb-app.pre-restore-")).length, 0, "回滚后不应残留 pre-restore");
});

const DATA_SERVER_SRC = `
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
const port = Number(process.argv[2]);
http.createServer((req, res) => {
  let v = "";
  try {
    const root = process.env.DATA_DIR ? path.join(process.env.DATA_DIR, "tools", "local-data-app") : path.join(process.cwd(), "data");
    v = fs.readFileSync(path.join(root, "value.txt"), "utf8").trim();
  } catch {}
  const ok = !v.startsWith("BAD");
  res.writeHead(ok ? 200 : 500, { "Content-Type": "text/plain" });
  res.end(v);
}).listen(port, "127.0.0.1");
`;

test("localRestore: 数据恢复原子换入并重启；健康失败换回旧数据并恢复服务", async () => {
  const id = "local-data-app";
  writeAppDir(id, 8186, "V1", DATA_SERVER_SRC);
  const dataDir = path.join(DATA, "tools", id);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "value.txt"), "GOOD1", "utf8");
  scanTools();
  const r = await manager.reconcile(getTool(id));
  assert.equal(r.healthy, true);
  assert.equal(await waitHealth(8186), "GOOD1");

  // 本地备份（包含 GOOD1）
  const bk = backup.localBackup();
  // 当前数据改为 GOOD2，再恢复 → 应回到 GOOD1，且恢复前快照保存 GOOD2
  fs.writeFileSync(path.join(dataDir, "value.txt"), "GOOD2", "utf8");
  const lr = await backup.localRestore(bk.ts);
  assert.ok(lr.restored.includes(id));
  assert.equal(fs.readFileSync(path.join(dataDir, "value.txt"), "utf8"), "GOOD1");
  assert.equal(await waitHealth(8186), "GOOD1", "恢复后 app 应重启并健康");
  const preSnap = path.join(DATA, "backups", lr.snapshot, id, "value.txt");
  assert.equal(fs.readFileSync(preSnap, "utf8"), "GOOD2", "恢复前数据快照应保留旧值");

  // 构造一个会让新版本健康失败(health 500)的数据备份 → 应回滚到 GOOD1 并恢复旧服务
  const root = path.join(DATA, "backups");
  const badBackup = "2026-12-26T00-00-00-000Z";
  fs.mkdirSync(path.join(root, badBackup, id), { recursive: true });
  fs.writeFileSync(path.join(root, badBackup, "_manifest.json"), JSON.stringify({ tools: [{ id }] }), "utf8");
  fs.writeFileSync(path.join(root, badBackup, id, "value.txt"), "BAD-DATA", "utf8");
  await assert.rejects(
    () => backup.localRestore(badBackup),
    (e) => /健康检查|回滚/.test(e.message) && e.rolledBack === true,
  );
  assert.equal(fs.readFileSync(path.join(dataDir, "value.txt"), "utf8"), "GOOD1", "回滚应换回旧数据");
  assert.equal(await waitHealth(8186), "GOOD1", "回滚后旧服务应健康");
});

test("backup: listBackups 不混入内部快照，清理时用户备份与内部快照分开保留", () => {
  const root = path.join(DATA, "backups");
  fs.mkdirSync(root, { recursive: true });
  for (const n of ["pre-overwrite-1", "pre-overwrite-2", "pre-restore-data-x"]) fs.mkdirSync(path.join(root, n), { recursive: true });
  fs.mkdirSync(path.join(root, "2026-01-01T00-00-00-000Z"), { recursive: true });
  fs.writeFileSync(path.join(root, "2026-01-01T00-00-00-000Z", "_manifest.json"), "{}", "utf8");
  backup.localBackup();
  backup.localBackup();
  const list = backup.listBackups();
  assert.ok(list.every((n) => !n.startsWith("pre-")), "列表不含内部快照");
  assert.ok(list.length <= CONFIG.BACKUP_KEEP, "用户备份按 BACKUP_KEEP 保留");
  const dirs = fs.readdirSync(root);
  assert.ok(dirs.some((n) => n.startsWith("pre-overwrite")), "内部快照不应被用户备份清理误删");
});

test("zip 预检: 中央目录解压体积超限在落盘前拒绝", async () => {
  const dir = path.join(tmp, "zip-src");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "a.txt"), "x".repeat(100), "utf8");
  const buf = zipPackDir(dir, "root");
  assert.doesNotThrow(() => precheckZipBuffer(buf, { maxBytes: 1024 * 1024, maxEntries: 100 }));
  assert.throws(() => precheckZipBuffer(buf, { maxBytes: 10, maxEntries: 100 }), /解压体积超限/);
  assert.throws(() => precheckZipBuffer(buf, { maxBytes: 1024, maxEntries: 0 }), /条目数超限/);
});

test("/api/files 旧 path/JSON 直写旁路返回 410", async () => {
  const { toolsFilesRoutes } = await import("../lib/routes/tools-files.js");
  const route = toolsFilesRoutes[0];
  const call = async (headers) => {
    let code = 0, body = null;
    const res = { writeHead(c) { code = c; }, end(b) { body = JSON.parse(String(b)); } };
    await route.handler({ headers }, res);
    return { code, body };
  };
  const r1 = await call({ "content-type": "application/json" });
  assert.equal(r1.code, 410);
  assert.match(r1.body.error, /停用直写/);
});

test("importFromGit: 本地仓库导入走事务校验并登记注册表，不复制 .git", async () => {
  const repo = path.join(tmp, "repo-static");
  fs.mkdirSync(path.join(repo, "site"), { recursive: true });
  fs.writeFileSync(path.join(repo, "tool.json"), JSON.stringify({ id: "git-import-test", name: "git-import-test", type: "static" }), "utf8");
  fs.writeFileSync(path.join(repo, "site", "index.html"), "<h1>git ok</h1>", "utf8");
  const git = (args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "test"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);

  assert.equal(deriveIdFromUrl("https://github.com/u/My_Repo.git"), "my-repo");
  const r = await importFromGit(repo, "git-import-test");
  assert.equal(r.id, "git-import-test");
  const t = getTool("git-import-test");
  assert.ok(t && t.valid && t.type === "static");
  assert.equal(fs.readFileSync(path.join(t.dir, "site", "index.html"), "utf8"), "<h1>git ok</h1>");
  assert.equal(fs.existsSync(path.join(t.dir, ".git")), false, "不应把 .git 带入工具目录");
});
