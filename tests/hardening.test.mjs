// tests/hardening.test.mjs - v0.15.0 安全/事务/并发/参数校验回归
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-harden-"));
process.env.TOOLS_DIR = path.join(tmp, "tools");
process.env.DATA_DIR = path.join(tmp, "data");

const { initCapabilities } = await import("../lib/capabilities/index.js");
const registry = await import("../lib/core/registry.js");
const deploy = await import("../lib/core/deploy.js");
const aiTools = await import("../lib/core/ai-tools.js");
const { withToolLock } = await import("../lib/core/tool-lock.js");
const tokens = await import("../lib/core/ai-tokens.js");
const toolbackup = await import("../lib/core/toolbackup.js");

before(async () => { await initCapabilities(); registry.scanTools(); });
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

function tempDirsLeft() {
  try {
    return fs.readdirSync(process.env.TOOLS_DIR).filter((n) => n.startsWith(".tmp-") || n.startsWith(".old-"));
  } catch { return []; }
}

test("P-01:removeTool 路径穿越 id 被拒绝且不删除受害文件", () => {
  fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
  const victim = path.join(process.env.DATA_DIR, "victim.txt");
  fs.writeFileSync(victim, "keep");
  for (const bad of ["../data", "a/b", "..", ".hidden"]) {
    assert.throws(() => registry.removeTool(bad), /工具 id|非法/);
    assert.throws(() => registry.createTool({ name: "x", type: "static", id: bad }), /工具 id|非法/);
  }
  assert.throws(() => registry.removeTool(""), /工具 id|非法/);
  assert.equal(fs.existsSync(victim), true, "受害文件必须仍在");
  assert.equal(fs.readFileSync(victim, "utf8"), "keep");
});

test("P-05/参数校验:deploy_tool 缺 type 或未知字段被拒绝(不再默认 static 覆盖)", async () => {
  await assert.rejects(
    () => aiTools.invokeAiTool("deploy_tool", { id: "no-type", files: [{ path: "index.html", content: "x" }] }),
    (e) => /参数校验失败/.test(e.message) && /type/.test(e.message) && e.status === 400
  );
  await assert.rejects(
    () => aiTools.invokeAiTool("deploy_tool", {
      id: "bad-field", type: "static", files: [{ path: "index.html", content: "x" }], evil: 1,
    }),
    /参数校验失败/
  );
  assert.equal(registry.getTool("no-type"), null);
  assert.equal(registry.getTool("bad-field"), null);
  // 已存在的 static 站点不会被缺 type 的调用覆盖
  await deploy.deployAiTool({ id: "keep-site", type: "static", files: [{ path: "index.html", content: "KEEP" }] });
  await assert.rejects(
    () => aiTools.invokeAiTool("deploy_tool", {
      id: "keep-site", overwrite: true, files: [{ path: "index.html", content: "WRONG" }],
    }),
    /参数校验失败/
  );
  assert.ok(deploy.readToolFile({ id: "keep-site", path: "index.html" }).content.includes("KEEP"));
});

test("P-02:update 校验失败时旧站保持原样（不再先删后校验）", async () => {
  await deploy.deployAiTool({ id: "tx-site", type: "static", files: [{ path: "index.html", content: "OLD-TX" }] });
  await assert.rejects(
    () => deploy.updateToolFiles({ id: "tx-site", remove: ["index.html"] }),
    /更新后工具配置无效/
  );
  assert.equal(fs.readFileSync(path.join(process.env.TOOLS_DIR, "tx-site", "site", "index.html"), "utf8"), "OLD-TX");
  const t = registry.getTool("tx-site");
  assert.equal(t.valid, true);
  assert.deepEqual(tempDirsLeft(), [], "失败事务不得残留 .tmp/.old 目录");
});

test("P-03:同一工具 id 串行锁按顺序执行；并发部署同名只成功一次", async () => {
  const order = [];
  await Promise.all([
    withToolLock("lock-key", async () => {
      order.push(1);
      await new Promise((r) => setTimeout(r, 30));
      order.push(2);
    }),
    withToolLock("lock-key", async () => { order.push(3); }),
  ]);
  assert.deepEqual(order, [1, 2, 3]);

  const results = await Promise.allSettled([
    deploy.deployAiTool({ id: "race-site", type: "static", files: [{ path: "index.html", content: "RACE-1" }] }),
    deploy.deployAiTool({ id: "race-site", type: "static", files: [{ path: "index.html", content: "RACE-2" }] }),
  ]);
  const ok = results.filter((r) => r.status === "fulfilled");
  const bad = results.filter((r) => r.status === "rejected");
  assert.equal(ok.length, 1);
  assert.equal(bad.length, 1);
  assert.match(bad[0].reason.message, /overwrite/);
  assert.equal(registry.getTool("race-site").valid, true);
  assert.ok(/RACE-[12]/.test(deploy.readToolFile({ id: "race-site", path: "index.html" }).content));
  assert.deepEqual(tempDirsLeft(), []);
});

test("P-02:deleteToolSafe 删除前自动备份单工具 zip，页面磁盘扫描跳过点目录", async () => {
  await deploy.deployAiTool({
    id: "del-site", type: "static",
    files: [{ path: "index.html", content: "TO-DELETE" }],
  });
  const r = await deploy.deleteToolSafe("del-site");
  assert.equal(r.ghost, false);
  assert.equal(registry.getTool("del-site"), null);
  assert.ok(r.backup && r.backup.startsWith("tools-del-site-") && r.backup.endsWith(".zip"), "应返回备份文件名: " + r.backup);
  const backups = toolbackup.listToolBackups();
  assert.ok(backups.some((b) => b.file === r.backup && b.tools.includes("del-site")));
  // 部署事务内部临时目录不会被当成工具/磁盘残留
  fs.mkdirSync(path.join(process.env.TOOLS_DIR, ".tmp-internal"), { recursive: true });
  const disk = await import("../lib/core/disk-ops.js");
  const items = disk.scanDisk();
  assert.equal(items.some((i) => i.dir.startsWith(".")), false);
  assert.equal(items.some((i) => i.dir === "keep-site" && i.type === "static"), true);
  fs.rmSync(path.join(process.env.TOOLS_DIR, ".tmp-internal"), { recursive: true, force: true });
});

test("P-11:令牌文件原子写、无临时残留、lastUsedAt 首次落盘后续节流", async () => {
  const { token } = tokens.createToken({ name: "atomic", scope: "read" });
  assert.equal(tokens.verifyToken(token).name, "atomic");
  const used1 = tokens.listTokens().find((t) => t.name === "atomic").lastUsedAt;
  assert.ok(used1, "首次使用应立即可见");
  const raw1 = fs.readFileSync(tokens.AI_TOKEN_FILE, "utf8");
  assert.ok(!raw1.includes(token), "不得落明文");
  // 60s 内再次校验不重写（节流）
  tokens.verifyToken(token);
  const raw2 = fs.readFileSync(tokens.AI_TOKEN_FILE, "utf8");
  assert.equal(raw2, raw1, "节流窗口内不应重写令牌文件");
  const names = fs.readdirSync(process.env.DATA_DIR);
  assert.equal(names.some((n) => n.includes(".tmp")), false, "原子写不得残留临时文件: " + names.join(","));
});