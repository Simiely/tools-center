// tests/backup-mirror.test.mjs - 备份校验、离卷副本、校验失败拒绝恢复、离卷失败告警不阻塞
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-mirror-"));
process.env.DATA_DIR = path.join(tmp, "data");
process.env.TOOLS_DIR = path.join(tmp, "tools");
process.env.BACKUP_MIRROR_DIR = path.join(tmp, "mirror");

const { CONFIG, DIRS } = await import("../lib/core/config.js");
const deploy = await import("../lib/core/deploy.js");
const tb = await import("../lib/core/toolbackup.js");
const bm = await import("../lib/core/backup-mirror.js");

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

test("覆盖前快照与工具备份写入离卷目录，带 sha256 校验", async () => {
  await deploy.deployAiTool({
    id: "mirror-site", type: "static",
    files: [{ path: "index.html", content: "<h1>v1</h1>" }],
  }, { baseUrl: "http://nas.local:2626" });
  const up = await deploy.updateToolFiles({ id: "mirror-site", put: [{ path: "index.html", content: "<h1>v2</h1>" }] }, { baseUrl: "http://nas.local:2626" });
  assert.equal(up.ok, true);
  const preMirror = path.join(CONFIG.BACKUP_MIRROR_DIR, "pre-overwrite");
  assert.ok(fs.existsSync(preMirror), "应写入覆盖前快照离卷目录");
  assert.ok(fs.readdirSync(preMirror).some((n) => n.startsWith("mirror-site-")), "离卷快照应含工具 id");

  const r = tb.backupTool("mirror-site");
  assert.ok(r.file.endsWith(".zip"));
  assert.equal(fs.existsSync(path.join(CONFIG.BACKUP_MIRROR_DIR, "tool-backups", r.file)), true, "离卷副本应存在");
  assert.equal(r.mirror, true);
  const sha = bm.sha256File(path.join(DIRS.data, "backups", r.file));
  assert.equal(r.sha256, sha);
  assert.equal(bm.verifyChecksumSidecar(path.join(DIRS.data, "backups", r.file)), true);
  assert.equal(bm.verifyChecksumSidecar(path.join(CONFIG.BACKUP_MIRROR_DIR, "tool-backups", r.file)), true);
});

test("备份内容被篡改时 restoreFromZip 拒绝恢复", async () => {
  const list = tb.listToolBackups();
  assert.ok(list.length >= 1);
  const file = path.join(DIRS.data, "backups", list[0].file);
  fs.appendFileSync(file, "tampered");
  await assert.rejects(() => tb.restoreFromZip(list[0].file, ["mirror-site"]), /校验失败/);
});

test("离卷目录不可写时本地备份仍成功，但返回明确告警", async () => {
  const bad = path.join(tmp, "mirror-is-a-file");
  fs.writeFileSync(bad, "x", "utf8");
  CONFIG.BACKUP_MIRROR_DIR = bad;
  const r = tb.backupTool("mirror-site");
  assert.ok(r.file && fs.existsSync(path.join(DIRS.data, "backups", r.file)), "本地备份应成功");
  assert.ok(Array.isArray(r.warnings) && r.warnings.some((w) => /离卷备份失败/.test(w)), "应返回离卷告警");
});
