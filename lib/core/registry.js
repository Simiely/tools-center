// lib/core/registry.js - 工具注册表:扫描 tools/*/tool.json → Map<id, ToolSpec>
// 区分 app(托管:监听端口+平台反代)/ link(跳转);校验字段、类型、端口段与端口冲突。
// 生命周期状态(已解除托管/已暂停)由 lib/core/lifecycle.js 独立管理,本模块只读状态。
import fs from "node:fs";
import path from "node:path";
import { CONFIG, DIRS } from "./config.js";
import { loadManifest, normalizeManifest } from "./manifest.js";
import { capabilityEnv, checkCapabilities } from "./capability.js";
import { isRemoved, isPaused, markRemoved, restoreTool } from "./lifecycle.js";
import { TOOL_ID_RE, assertToolId, toolDir, realInside, safeRelPath } from "./safe-path.js";
import { MANIFEST_CAPABILITY_SCOPES, validateCapabilityDeclaration } from "../capabilities/scopes.js";

let map = new Map();    // id -> ToolSpec
let byPort = new Map(); // port -> id(app 型,冲突检测)
let byDir = new Map();  // dir(目录名) -> ToolSpec(scanDisk 按目录名查,2026-08-09 走查 P-1:目录名≠id 时编辑/管理失效)

/** link 型跳转地址白名单：仅 http/https 且可被 URL 解析出主机名（单一校验来源） */
export function isValidLinkUrl(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname;
  } catch { return false; }
}

/** 校验并返回规范化(去首尾空白) link URL；非法抛错（文案含 http(s) 兼容既有提示） */
export function assertLinkUrl(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!isValidLinkUrl(s)) throw new Error("链接需 http(s):// 开头且为合法网址");
  return s;
}

/** 读取 JSON,失败返回 null(容错:非法 tool.json 标记为无效工具而非崩溃) */
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

/** 字段校验,返回错误数组(空 = 通过) */
export function validate(spec) {
  const errs = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return ["需要 tool.json/manifest 内容(JSON 对象)"];
  if (!TOOL_ID_RE.test(spec.id || "")) errs.push("id 需为 [a-z0-9-]");
  if (!spec.name || !String(spec.name).trim()) errs.push("缺少 name");
  const type = spec.type === "link" ? "link" : spec.type === "static" ? "static" : "app";
  if (type === "link") {
    if (!isValidLinkUrl(spec.url || spec.linkUrl)) errs.push("link 型需 url(http(s):// 且为合法网址)");
  } else if (type === "static") {
    // static 型:无进程无端口,站点文件放 <工具目录>/site/（index.html 由 scanTools 按目录检查）
  } else {
    const hasCmd = Array.isArray(spec.cmd) && spec.cmd.length;
    if (!hasCmd) {
      // 入口由 cmd 或 runtime+entry 提供;归一化后 spec 的 entry 恒为 null(cmd 已生成),因此只在无 cmd 时检查
      if (!(spec.runtime && spec.entry)) errs.push("app 型需 cmd(命令数组) 或 runtime+entry");
    }
    const p = spec.port;
    if (!Number.isInteger(p) || p < CONFIG.TOOL_PORT_MIN || p > CONFIG.TOOL_PORT_MAX) {
      errs.push(`port 需在 ${CONFIG.TOOL_PORT_MIN}-${CONFIG.TOOL_PORT_MAX} 之间`);
    }
    // V2 manifest 字段(runtime/entry 二者其一,或 cmd)
    if (spec.entry && !spec.runtime) errs.push("有 entry 但缺 runtime");
    if (spec.runtime && !["node", "python", "deno", "bun"].includes(spec.runtime)) {
      errs.push(`runtime 仅支持 node/python/deno/bun(当前: ${spec.runtime})`);
    }
  }
  // capabilities 检查：仅 app 型可声明；scope 白名单 + storage 模块是否注册
  errs.push(...validateCapabilityDeclaration(type, spec.capabilities));
  if (type === "app" && Array.isArray(spec.capabilities) && spec.capabilities.length) {
    const missing = checkCapabilities(spec);
    for (const m of missing) errs.push(`能力未注册或声明不支持: ${m}(可用: ${MANIFEST_CAPABILITY_SCOPES.join("/")})`);
  }
  return errs;
}

/** 在线校验:返回 { ok, errors, normalized }(normalized = V1→V2 归一化视图,不写盘) */
export function validateManifest(raw) {
  const errors = validate(raw);
  const ok = errors.length === 0;
  let normalized = null;
  if (ok) {
    const norm = normalizeManifest(raw, "validate");
    normalized = {
      id: norm.id, name: norm.name, type: norm.type, port: norm.port,
      capabilities: norm.capabilities, runtime: norm.runtime, entry: norm.entry, cmd: norm.cmd,
      ...(norm.ai !== undefined ? { ai: norm.ai } : {}),
    };
  }
  return { ok, errors, normalized };
}

/** 校验磁盘上的候选工具目录（事务替换前/恢复前）：声明 id 一致、字段合法、入口文件存在、端口不冲突 */
export function validateToolDir(id, dir, prefix = "", { checkPort = true } = {}) {
  const declFile = ["manifest.json", "tool.json"].map((n) => path.join(dir, n)).find((f) => fs.existsSync(f));
  if (!declFile) throw new Error(prefix + "缺少声明文件(tool.json/manifest.json)");
  let raw;
  try { raw = JSON.parse(fs.readFileSync(declFile, "utf8")); }
  catch { throw new Error(prefix + "声明文件解析失败"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(prefix + "声明文件需为 JSON 对象");
  if (raw.id != null && String(raw.id) !== "" && String(raw.id) !== id) throw new Error(prefix + `声明 id(${raw.id}) 与工具目录 id(${id}) 不一致`);
  const errs = validate(raw);
  if (errs.length) throw new Error(prefix + errs.join("; "));
  const norm = normalizeManifest(raw, id);
  if (norm.type === "static") {
    const idx = path.join(dir, "site", "index.html");
    try {
      const real = realInside(dir, idx);
      if (!fs.statSync(real).isFile()) throw new Error("not file");
    } catch { throw new Error(prefix + "static 型缺少 site/index.html"); }
  } else if (norm.type === "app") {
    let entryRel = "";
    if (raw.entry) entryRel = String(raw.entry);
    else if (Array.isArray(norm.cmd) && typeof norm.cmd[1] === "string" && /\.(m?js|cjs|py|ts)$/i.test(norm.cmd[1])) entryRel = norm.cmd[1];
    if (entryRel) {
      let rel;
      try { rel = safeRelPath(entryRel.replace(/^\.\//, "")); }
      catch { throw new Error(prefix + "app 入口路径非法: " + entryRel); }
      const f = path.join(dir, ...rel.split("/"));
      try {
        const real = realInside(dir, f);
        if (!fs.statSync(real).isFile()) throw new Error("not file");
      } catch { throw new Error(prefix + "app 型缺少入口文件 " + entryRel); }
    }
    if (checkPort) {
      const owner = getByPort(norm.port);
      if (owner && owner !== id) throw new Error(prefix + `端口 ${norm.port} 与 ${owner} 冲突`);
    }
  }
  return norm;
}

/**
 * 扫描 tools/ 目录,重建注册表。
 * @returns {Map<string, object>} id -> ToolSpec
 */
export function scanTools() {
  const found = new Map();
  const ports = new Map();
  if (fs.existsSync(DIRS.tools)) {
    for (const name of fs.readdirSync(DIRS.tools)) {
      if (name.startsWith(".")) continue; // 事务临时/旧目录（.tmp-/.old-）不是工具
      if (name.includes(".pre-restore-")) continue; // 恢复前旧目录快照,不是可托管工具(防同 id 覆盖新目录)
      const dir = path.join(DIRS.tools, name);
      let isDir = false;
      try { isDir = fs.statSync(dir).isDirectory(); } catch { continue; }
      if (!isDir) continue;
      if (isRemoved(name)) continue;  // 已解除托管(挂载型工具),重扫跳过
      const m = loadManifest(dir, name);
      if (!m) continue;
      if (isRemoved(m.id)) continue; // 解除托管标记按声明 id 判断（目录名可能≠id）
      const spec = {
        id: m.id,
        name: m.name,
        desc: m.desc,
        group: m.group,
        icon: m.icon,
        type: m.type,
        url: m.type === "link" ? m.linkUrl : "",
        cmd: m.cmd,
        cwd: m.cwd,
        port: m.port,
        health: m.health,
        env: { ...m.env, ...capabilityEnv(m) },   // manifest env + 能力注入
        restart: m.restart,
        hidden: m.hidden,
        dataFiles: m.dataFiles,                        // 数据文件声明(存储管理识别/升级保留,2026-08-06)
        ai: m.ai,                              // AI 只读数据源声明（lib/ai 校验；无效只关闭 AI 读取，不影响工具托管）
        paused: isPaused(m.id),              // 手动暂停标记(不自动拉起)
        // V2 附加
        runtime: m.runtime,
        capabilities: m.capabilities,
        unknownCaps: m.unknownCaps || [],
        dir,
        valid: true,
        error: "",
        state: { status: "stopped", health: "unknown", error: "" },
      };
      const errs = validate(spec);
      if (spec.type === "static" && !fs.existsSync(path.join(dir, "site", "index.html"))) {
        errs.push("static 型缺少 site/index.html");
      }
      const miss = checkCapabilities(m);
      if (miss.length) errs.push("缺少能力: " + miss.join(","));
      if (errs.length) {
        spec.valid = false;
        spec.error = errs.join("; ");
      } else if (spec.type === "app") {
        if (ports.has(spec.port)) {
          spec.valid = false;
          spec.error = `端口 ${spec.port} 与 ${ports.get(spec.port)} 冲突`;
        } else {
          ports.set(spec.port, spec.id);
        }
      }
      found.set(spec.id, spec);
    }
  }
  map = found;
  byPort = ports;
  // 目录名索引(与 id 可能不同:手动放置时目录名只是目录,id 来自声明文件)
  byDir = new Map();
  for (const spec of map.values()) if (spec.dir) byDir.set(path.basename(spec.dir), spec);
  return map;
}

// 自动生成的最小可运行示例(app 型在线添加的起点;用户可覆盖成自己的工具)
const EXAMPLE_SERVER = `// 自动生成的示例工具(可替换成你的代码)
// 规则:监听 127.0.0.1:<端口>,提供一个 /health 健康检查。
import http from "node:http";

const port = parseInt(process.argv[2] || "8100", 10);

http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: true, path: req.url, time: new Date().toISOString() }));
}).listen(port, "127.0.0.1", () => {
  console.log("example tool listening on :" + port);
});
`;


export function getTool(id) { return map.get(id) || null; }
export function listTools() { return [...map.values()]; }
export function getByPort(port) { return byPort.get(port) || null; }
/** 按目录名查工具(scanDisk 等磁盘管理用;目录名≠id 时仍可定位,2026-08-09 P-1) */
export function getToolByDir(dir) { return byDir.get(dir) || null; }

/** 在线创建工具:先整体校验 → 建目录 + 写 tool.json → 重扫；任何失败清理新建目录 */
export function createTool(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("需要 tool.json 内容(JSON 对象)");
  const type = spec.type === "link" ? "link" : spec.type === "static" ? "static" : "app";
  if (!spec.name || !String(spec.name).trim()) throw new Error("缺少 name(工具名称)");
  let id = String(spec.id || "");
  if (!id) id = "tool-" + Date.now().toString(36);
  id = assertToolId(id);
  if (map.has(id)) throw new Error("工具已存在: " + id);
  const dir = toolDir(DIRS.tools, id);
  if (fs.existsSync(dir)) throw new Error("目录已存在(冲突): " + dir);

  const eff = { ...spec, id, type };
  // 自动分配端口(app 型未指定时,取端口段最小空闲)
  if (type === "app" && !eff.port) {
    for (let p = CONFIG.TOOL_PORT_MIN; p <= CONFIG.TOOL_PORT_MAX; p++) {
      if (!byPort.has(p)) { eff.port = p; break; }
    }
    if (!eff.port) throw new Error("工具端口段(" + CONFIG.TOOL_PORT_MIN + "-" + CONFIG.TOOL_PORT_MAX + ")已满");
  }
  const hasDeclaredEntry = type === "app" && eff.runtime && eff.entry && !(Array.isArray(eff.cmd) && eff.cmd.length);
  const needExample = type === "app" && !hasDeclaredEntry && !(Array.isArray(eff.cmd) && eff.cmd.length);
  // 校验阶段：空 app 目录会自动生成示例 server.mjs，按生成后的 cmd 参与校验；写盘前拒绝非法配置（不留空目录）
  const toValidate = { ...eff };
  if (needExample) toValidate.cmd = ["node", "server.mjs", String(eff.port)];
  const errs = validate(toValidate);
  if (type === "app" && eff.port && byPort.has(eff.port)) errs.push(`端口 ${eff.port} 与 ${byPort.get(eff.port)} 冲突`);
  if (errs.length) throw new Error("配置无效: " + errs.join("; "));

  try {
    fs.mkdirSync(dir, { recursive: true });
    // 自动生成最小可运行示例(app 型且未给 cmd/entry)→ 用户保存后立即能跑,再替换成自己的代码
    if (needExample) {
      fs.writeFileSync(path.join(dir, "server.mjs"), EXAMPLE_SERVER, "utf8");
      eff.cmd = ["node", "server.mjs", String(eff.port)];
    }
    // static 型空目录 → 写最小站点占位（供网页手动创建时立即能打开）
    if (type === "static") {
      fs.mkdirSync(path.join(dir, "site"), { recursive: true });
      if (!fs.existsSync(path.join(dir, "site", "index.html"))) {
        fs.writeFileSync(path.join(dir, "site", "index.html"), `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${String(eff.name || id)}</title></head><body><h1>${String(eff.name || id)}</h1></body></html>\n`, "utf8");
      }
    }
    // V2 声明（runtime+entry 且无 cmd）不写 type，避免被当作 V1 丢掉 runtime/entry
    const writeSpec = { ...eff };
    if (type === "app" && hasDeclaredEntry) delete writeSpec.type;
    fs.writeFileSync(path.join(dir, "tool.json"), JSON.stringify(writeSpec, null, 2), "utf8");
    scanTools();
    const t = map.get(id);
    if (!t || !t.valid) throw new Error("配置无效: " + (t ? t.error : "未知"));
    return t;
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    scanTools();
    throw e;
  }
}

/** 在线删除工具:删目录(含 tool.json)→ 重扫。
 * 挂载点目录(独立仓库 bind mount,如 wb-credits)无法物理删除(EBUSY):
 * 此时仅解除托管(注册表移除 + 记录忽略标记,重扫跳过),物理目录保留(由 git 仓库管理,符合独立性原则)。
 * 兜底:注册表查不到(id 不在 map——工具配置损坏未扫描进来 / 目录被外部移除 / 挂载失效的"幽灵卡片")也幂等删除:
 *   目录存在则物理删除;目录不存在则视为已删除(清理 removedSet 记录)。保证前端卡片一定能删掉。
 * 幽灵删除(ghost=true)与正常删除区分,前端可据此提示"残留卡片已清理"。
 * @returns {{removed: boolean, dirKept: boolean, ghost?: boolean}} dirKept=true 表示目录保留(挂载型工具)
 */
export function removeTool(id) {
  // 安全:id 必须先过白名单；幽灵分支也会拼路径并 rmSync,不能信任调用方。
  const safeId = assertToolId(id);
  const t = map.get(safeId);
  let dirKept = false;
  if (!t) {
    // 幽灵工具:注册表没有该 id。目录存在 → 尝试物理删除(可能是 tool.json 损坏未进注册表);
    // 目录不存在 → 纯幽灵,直接清理忽略标记,幂等视为删除成功。
    const dir = toolDir(DIRS.tools, safeId);
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      dirKept = true;
      markRemoved(safeId);
    }
    restoreTool(safeId);
    scanTools();
    return { removed: true, dirKept, ghost: true };
  }
  try {
    fs.rmSync(t.dir, { recursive: true, force: true });
  } catch {
    // 挂载点/占用目录删除失败:解除托管 + 记录忽略标记(重扫跳过),保留物理目录
    dirKept = true;
    markRemoved(safeId);
  }
  scanTools();
  return { removed: true, dirKept };
}


/** 更新工具显示信息(应用管理:v0.12.2 —— 名称/图标/分组/描述)。
 * 只改「显示在外面的内容」,不动 cmd/port/entry 等运行配置;写回声明文件后重扫注册表。
 * 声明文件与 loadManifest 一致:优先 manifest.json,否则 tool.json。
 * @param {string} id 工具 id
 * @param {{name?:string, icon?:string, group?:string, desc?:string}} patch 要更新的字段(白名单)
 * @returns {object} 更新后的 ToolSpec
 */
export function updateToolMeta(id, patch) {
  const t = getTool(id);
  if (!t || !t.valid) throw new Error("工具不存在或配置无效: " + id);
  const file = fs.existsSync(path.join(t.dir, "manifest.json"))
    ? path.join(t.dir, "manifest.json")
    : path.join(t.dir, "tool.json");
  if (!fs.existsSync(file)) throw new Error("缺少声明文件: " + file);
  const spec = readJson(file);
  if (!spec || typeof spec !== "object") throw new Error("声明文件解析失败");
  const n = {};
  if ("name" in patch) {
    const name = String(patch.name || "").trim();
    if (!name) throw new Error("名称不能为空");
    n.name = name;
  }
  if ("icon" in patch) n.icon = String(patch.icon || "").trim() || "🧰";
  if ("group" in patch) n.group = String(patch.group || "").trim() || "工具";
  if ("desc" in patch) n.desc = String(patch.desc || "").trim();
  // link 型专属:修改跳转目标 url(v0.12.6);app 型忽略 url 字段
  if ("url" in patch) {
    if (spec.type !== "link") throw new Error("仅 link 型(快捷方式)支持修改链接");
    n.url = assertLinkUrl(patch.url);
  }
  if (!Object.keys(n).length) throw new Error("没有可更新的字段");
  Object.assign(spec, n);
  fs.writeFileSync(file, JSON.stringify(spec, null, 2) + "\n", "utf8");
  scanTools();
  const nt = getTool(id);
  if (!nt || !nt.valid) throw new Error("更新后工具配置无效: " + (nt ? nt.error : "未知"));
  return nt;
}
