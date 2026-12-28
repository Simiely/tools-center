// scripts/check-mcp.mjs - 只读 MCP 基线探针（零依赖；不调用 tools/call，不修改任何工具状态）
// 用法:
//   node scripts/check-mcp.mjs --url http://192.168.2.1:2626
// 密令通过环境变量注入（按工具 id 大写、连字符换下划线）：TOKEN_HA_HUB / TOKEN_LATTICE_BOARD / TOKEN_REPO_GATEWAY
// 无密令时只做端点发现与鉴权基线（401 视为需鉴权，不算失败）；严禁把密令写入命令行参数或日志。
const args = process.argv.slice(2);
function arg(name, def = "") {
  const i = args.indexOf(name);
  return i >= 0 ? String(args[i + 1] ?? def) : def;
}
const base = (arg("--url", process.env.TOOLS_CENTER_URL || "http://192.168.2.1:2626")).replace(/\/+$/, "");

async function post(url, body, headers = {}, timeoutMs = 10000) {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, text, json };
  } catch (e) {
    return { status: 0, text: String(e.message || e), json: null };
  }
}

function tokenFor(id) {
  const key = "TOKEN_" + id.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return process.env[key] || "";
}

function summarize(p) {
  if (!p.json) return p.text.slice(0, 120);
  if (p.json.error) return `JSON-RPC ${p.json.error.code} ${p.json.error.message || ""}`.trim();
  return "ok";
}

const findings = [];
const info = [];

const toolsRes = await fetch(`${base}/api/tools`, { signal: AbortSignal.timeout(10000) }).then((r) => r.json()).catch(() => null);
if (!toolsRes || !Array.isArray(toolsRes.tools)) {
  console.error(`✕ 无法读取 ${base}/api/tools`);
  process.exit(1);
}
const tools = toolsRes.tools.filter((t) => t.type === "app");
info.push(`发现 ${tools.length} 个 app 工具，逐个探测 /mcp（只读，不调用 tools/call）`);

for (const t of tools) {
  const id = t.id;
  const url = `${base}/tool/${id}/mcp`;
  const token = tokenFor(id);
  const auth = token ? { Authorization: `Bearer ${token}` } : {};
  const init = await post(url, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tc-mcp-probe", version: "1.0.0" } },
  }, auth);

  if (init.status === 404) { info.push(`${id}: N/A（无 /mcp 端点）`); continue; }
  if (init.status === 401 && !token) { info.push(`${id}: 需要工具自有密令（401），跳过深检`); continue; }
  if (init.status !== 200) { findings.push(`${id}: initialize 返回 HTTP ${init.status}（${summarize(init)}）`); continue; }
  if (!init.json || !init.json.result) { findings.push(`${id}: initialize 响应缺少 result（${summarize(init)}）`); continue; }
  const ver = init.json.result.protocolVersion || "?";
  info.push(`${id}: initialize ok（protocolVersion=${ver}）`);

  // 通知必须 202
  const notif = await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, auth);
  if (notif.status !== 202) findings.push(`${id}: notifications/initialized 返回 HTTP ${notif.status}（规范期望 202）`);

  // tools/list 结构
  const list = await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, auth);
  if (list.status !== 200 || !list.json || !Array.isArray(list.json.result?.tools)) {
    findings.push(`${id}: tools/list 异常（HTTP ${list.status}，${summarize(list)}）`);
  } else {
    const names = list.json.result.tools.map((x) => x && x.name);
    if (new Set(names).size !== names.length) findings.push(`${id}: tools/list 存在重复工具名`);
    if (names.some((n) => !n)) findings.push(`${id}: tools/list 存在缺少 name 的工具`);
    info.push(`${id}: tools/list ok（${names.length} 个工具）`);
  }

  // Origin 校验：恶意 Origin 应 403
  const evil = await post(url, {
    jsonrpc: "2.0", id: 3, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tc-mcp-probe", version: "1.0.0" } },
  }, { ...auth, Origin: "https://evil.example" });
  if (evil.status === 403) info.push(`${id}: Origin 校验通过（恶意 Origin → 403）`);
  else findings.push(`${id}: 恶意 Origin 未拒绝（HTTP ${evil.status}，规范要求 403）`);

  // 不支持的协议版本头应 400 / -32022
  const badVer = await post(url, {
    jsonrpc: "2.0", id: 4, method: "tools/list", params: {},
  }, { ...auth, "MCP-Protocol-Version": "1999-01-01" });
  const isVersionErr = badVer.status === 400 && badVer.json?.error?.code === -32022;
  if (isVersionErr) info.push(`${id}: 非法协议版本头被拒绝（400 / -32022）`);
  else findings.push(`${id}: 非法协议版本头未被拒绝（HTTP ${badVer.status}，${summarize(badVer)}）`);

  // modern 2026-07-28 能力（信息项，不强制）
  const disc = await post(url, {
    jsonrpc: "2.0", id: 5, method: "server/discover",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  }, { ...auth, "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" });
  if (disc.status === 200 && disc.json?.result) info.push(`${id}: 支持 modern server/discover`);
  else info.push(`${id}: 未支持 modern server/discover（${summarize(disc)}）`);
}

for (const m of info) console.log(`• ${m}`);
for (const m of findings) console.error(`✕ ${m}`);
console.log(findings.length ? `✕ MCP 探针发现 ${findings.length} 项不符合项` : "✓ MCP 探针未发现不符合项");
process.exit(findings.length ? 1 : 0);
