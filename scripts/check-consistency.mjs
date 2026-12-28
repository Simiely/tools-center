// scripts/check-consistency.mjs - 离线文档一致性检查 + 可选线上 /api/tools 核对（零依赖）
// 用法:
//   node scripts/check-consistency.mjs                 # 离线校验（CI / npm run check 使用，不联网）
//   node scripts/check-consistency.mjs --live <url>    # 额外对比线上 GET <url>/api/tools（手动验收使用）
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const liveIdx = args.indexOf("--live");
const liveUrl = liveIdx >= 0 ? String(args[liveIdx + 1] || "").replace(/\/+$/, "") : "";

const errors = [];
const oks = [];
const ok = (msg) => oks.push(msg);
const fail = (msg) => errors.push(msg);

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const pkg = JSON.parse(read("package.json"));
const registry = JSON.parse(read("docs/tools.registry.json"));
const tools = Array.isArray(registry.tools) ? registry.tools : [];
const ids = tools.map((t) => t.id);
const retired = Array.isArray(registry.retired) ? registry.retired : [];

function section(text, startMark, endMark) {
  const i = text.indexOf(startMark);
  if (i < 0) return "";
  const rest = text.slice(i + startMark.length);
  const j = endMark ? rest.indexOf(endMark) : -1;
  return j < 0 ? rest : rest.slice(0, j);
}

function tableRows(text) {
  const lines = text.split(/\r?\n/);
  const rows = [];
  let seenSeparator = false;
  for (const line of lines) {
    const s = line.trim();
    if (!s.startsWith("|")) {
      if (rows.length) break;
      continue;
    }
    if (/^\|\s*:?-{2,}/.test(s)) { seenSeparator = true; continue; }
    if (!seenSeparator) continue;
    rows.push(s);
  }
  return rows;
}

// 1) 版本一致
if (registry.version !== pkg.version) fail(`docs/tools.registry.json 版本 ${registry.version} ≠ package.json ${pkg.version}`);
else ok(`版本一致: v${pkg.version}`);

const readme = read("README.md");
if (!new RegExp(`当前状态[:：]\\s*v${pkg.version.replace(/\./g, "\\.")}`).test(readme)) fail(`README.md 当前状态未写 v${pkg.version}`);
const readmeTools = section(readme, "## 接入的工具", "\n## ");
if (!readmeTools) fail("README.md 缺少「## 接入的工具」章节");
else {
  const n = tools.length;
  if (!new RegExp(`共\\s*${n}\\s*个`).test(readmeTools)) fail(`README.md 工具表未写「共 ${n} 个」`);
  const rows = tableRows(readmeTools);
  if (rows.length !== n) fail(`README.md 工具表行数 ${rows.length} ≠ 清单 ${n}`);
  for (const id of ids) if (!new RegExp(`(^|[^a-z0-9-])${id}([^a-z0-9-]|$)`).test(readmeTools)) fail(`README.md 工具表缺少 ${id}`);
  for (const id of retired) if (rows.some((r) => new RegExp(`(^|[^a-z0-9-])${id}([^a-z0-9-]|$)`).test(r))) fail(`README.md 工具表仍列已下线工具 ${id}`);
}

const guide = read("docs/接入使用说明.md");
if (!new RegExp(`当前版本\\s*\\*\\*v${pkg.version.replace(/\./g, "\\.")}\\*\\*`).test(guide)) fail(`docs/接入使用说明.md 当前版本未写 v${pkg.version}`);
const guideTools = section(guide, "## 7. 平台已挂载服务使用说明", "\n## 8.");
if (!guideTools) fail("docs/接入使用说明.md 缺少第 7 节");
else {
  const n = tools.length;
  if (!new RegExp(`共\\s*${n}\\s*个`).test(guideTools)) fail(`docs/接入使用说明.md 第 7 节未写「共 ${n} 个」`);
  const rows = tableRows(guideTools);
  if (rows.length !== n) fail(`docs/接入使用说明.md 第 7 节工具表行数 ${rows.length} ≠ 清单 ${n}`);
  for (const id of ids) if (!guideTools.includes("`" + id + "`")) fail(`docs/接入使用说明.md 第 7 节缺少 ${id}`);
  for (const id of retired) if (rows.some((r) => r.includes("`" + id + "`"))) fail(`docs/接入使用说明.md 第 7 节仍列已下线工具 ${id}`);
}

const agents = read("AGENTS.md");
if (!new RegExp(`v${pkg.version.replace(/\./g, "\\.")}`).test(agents)) fail(`AGENTS.md 文档基线未写 v${pkg.version}`);

// 2) 端口表一致
const portsDoc = read("docs/ports.md");
const alloc = section(portsDoc, "## 二、已分配端口", "### 测试端口");
if (!alloc) fail("docs/ports.md 缺少已分配端口表");
else {
  const portToId = new Map();
  for (const row of tableRows(alloc)) {
    const cells = row.split("|").map((c) => c.trim()).filter(Boolean);
    const port = (cells[0] || "").replace(/`/g, "");
    const id = (cells[1] || "").replace(/`/g, "");
    if (/^\d+$/.test(port)) portToId.set(Number(port), id);
  }
  for (const t of tools) {
    if (t.type !== "app" || t.port == null) continue;
    const got = portToId.get(Number(t.port));
    if (got !== t.id) fail(`docs/ports.md 端口 ${t.port} 归属 ${got || "缺失"} ≠ ${t.id}`);
  }
  ok(`端口表核对完成（${tools.filter((t) => t.type === "app" && t.port != null).length} 个 app 端口）`);
}

// 3) 可选线上核对
if (liveUrl) {
  try {
    const res = await fetch(`${liveUrl}/api/tools`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const live = Array.isArray(data.tools) ? data.tools : [];
    const liveMap = new Map(live.map((t) => [t.id, t]));
    const regMap = new Map(tools.map((t) => [t.id, t]));
    for (const t of tools) {
      const l = liveMap.get(t.id);
      if (!l) { fail(`线上缺少工具 ${t.id}`); continue; }
      if ((l.type || "") !== t.type) fail(`${t.id} 类型不一致: 线上 ${l.type} ≠ 清单 ${t.type}`);
      if ((l.port ?? null) !== (t.port ?? null)) fail(`${t.id} 端口不一致: 线上 ${l.port} ≠ 清单 ${t.port}`);
      if ((l.owner || "") !== t.owner) fail(`${t.id} owner 不一致: 线上 ${l.owner} ≠ 清单 ${t.owner}`);
      const lc = Array.isArray(l.capabilities) ? l.capabilities.slice().sort().join(",") : "";
      const rc = (t.capabilities || []).slice().sort().join(",");
      if (lc !== rc) fail(`${t.id} capabilities 不一致: 线上 [${lc}] ≠ 清单 [${rc}]`);
    }
    for (const l of live) if (!regMap.has(l.id)) fail(`线上多出未登记工具 ${l.id}`);
    if (!errors.length) ok(`线上核对通过: ${live.length} 个工具与清单一致（${liveUrl}）`);
  } catch (e) {
    fail(`线上核对失败（${liveUrl}）: ${e.message}`);
  }
}

for (const m of oks) console.log(`✓ ${m}`);
for (const m of errors) console.error(`✕ ${m}`);
if (errors.length) {
  console.error(`✕ 文档一致性检查未通过（${errors.length} 项）`);
  process.exit(1);
}
console.log("✓ 文档一致性检查通过");
