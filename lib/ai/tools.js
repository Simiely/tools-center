// lib/ai/tools.js - AI 工具声明表（唯一来源）
// MCP tools/list、REST /api/ai/tools、OpenAPI 都从这里派生；每个工具的 handler 也是唯一实现。
// 正交依赖：本模块只调用 deploy/registry/logger/manager，不知道 MCP/REST 协议细节。
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "../core/config.js";
import { getTool } from "../core/registry.js";

import { readLog } from "../core/logger.js";
import { requestBaseUrl } from "../core/settings.js";
import {
  deployAiTool, updateToolFiles, readToolFile, listToolsForAi, deleteToolSafe, restartToolSafe,
} from "../core/deploy.js";
import { describeToolData } from "./catalog.js";
import { readToolData } from "./read.js";
import { AI_CONTRACT_SCHEMA } from "./contract.js";
import { authorizeAiInvocation } from "./policy.js";
import { appendAiAudit } from "../core/audit.js";
import { buildCapabilityCatalog } from "../capabilities/catalog.js";
import { platformScreenshot } from "../capabilities/browser-broker.js";
import { MANIFEST_CAPABILITY_SCOPES } from "../capabilities/scopes.js";

export { requestBaseUrl };

/** 接入规范正文（单一来源：docs/AI接口.md；MCP resource / get_guide / 文档共用同一文件） */
export function readGuide() {
  try { return fs.readFileSync(path.join(DIRS.root, "docs", "AI接口.md"), "utf8"); }
  catch { return "# tools-center AI 接入规范缺失\n请查看仓库 docs/AI接口.md"; }
}

const readOnlyAnn = (title) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const writeAnn = (title, idempotent = false) => ({ title, readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: false });

const FILE_ITEM = {
  type: "object",
  properties: {
    path: { type: "string", description: "相对路径（static 相对站点根，如 index.html / assets/app.js；app 相对工具根，如 server.mjs）" },
    content: { type: "string", description: "文件内容（encoding=utf8 时为文本；base64 时为 base64）" },
    encoding: { type: "string", enum: ["utf8", "base64"], default: "utf8" },
  },
  required: ["path", "content"],
  additionalProperties: false,
};

/** 唯一工具声明表（9 个） */
export const AI_TOOLS = [
  {
    name: "get_guide",
    description: "读取 tools-center AI 接入规范：端点/鉴权/网络地址、static 与 app 的目录约定、文件写法、完整示例。首次接入或不确定字段时先调用。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnlyAnn("接入规范"),
    handler: async () => readGuide(),
  },
  {
    name: "list_tools",
    description: "列出平台上已有的工具（id/名称/类型/状态/浏览器访问 URL）；若工具声明了 ai.read 只读数据源，会附带 dataSources（id/title/description/format），非法声明附带 aiError；同时返回平台能力可用状态 platformCapabilities。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnlyAnn("列出工具"),
    handler: async (_args, ctx) => {
      const catalog = await buildCapabilityCatalog();
      return {
        tools: listToolsForAi(ctx.baseUrl).map((t) => ({ ...t, ...describeToolData(t.id) })),
        platformCapabilities: catalog.platform,
      };
    },
  },
  {
    name: "capture_platform_page",
    description: "用平台受控 headless 浏览器对平台自身页面截图（只读通道：仅允许平台 origin，如 /、/tool/<id>/；不执行任意 JS、不访问外部站点、不接受 file/javascript URL）。需平台已启用 browser worker；返回截图 URL（/api/captures/platform/...）与尺寸/标题/实际 origin。",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "要截图的平台页面 URL（必须属于平台自身 origin：PUBLIC_BASE_URL 或 127.0.0.1/localhost:<PORT>）" },
        fullPage: { type: "boolean", description: "可选：是否截整页（默认只截视口）" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    annotations: readOnlyAnn("平台页面截图"),
    handler: async (args, ctx) => {
      const out = await platformScreenshot({ url: args.url, fullPage: !!args.fullPage }, { baseUrl: ctx.baseUrl || "" });
      return { capture: out.capture };
    },
  },
  {
    name: "get_capability_catalog",
    description: "读取统一能力目录：平台能力（storage、browser:read / browser:interact 及可用状态）与已部署 app 工具通过 ai.read 暴露的只读数据源。目录自动发现新工具；不暴露内部路径/端口/令牌。browser 需工具声明并由管理员按 revision 授权，声明不等于授权。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnlyAnn("能力目录"),
    handler: async () => buildCapabilityCatalog(),
  },
  {
    name: "deploy_tool",
    description: "创建（或 overwrite:true 覆盖）一个工具。展示类网页用 type=static（纯静态或前端交互，零进程零端口）；需要后端/持久化/定时/能力调用才用 type=app（node 入口 server.mjs，自动分配端口）；外部链接用 type=link。app 型可选传 capabilities 声明平台能力需求（storage / browser:read / browser:interact；browser 需管理员另授权），可选传 ai 声明 AI 只读数据源（v1：ai.version=1 + ai.read 数组，每个数据源含 id/title/path/format）。返回可直接给用户在浏览器打开的 URL。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "工具 id，仅 [a-z0-9-]" },
        type: { type: "string", enum: ["static", "app", "link"], description: "工具类型" },
        name: { type: "string", description: "显示名称（留空用 id）" },
        desc: { type: "string", description: "一句话描述" },
        icon: { type: "string", description: "emoji 图标，如 🌐" },
        group: { type: "string", description: "分组名，默认 工具" },
        files: { type: "array", items: FILE_ITEM, description: "static/app 必填；static 必须含 index.html，app 必须含入口文件（默认 server.mjs）" },
        entry: { type: "string", description: "app 入口文件，默认 server.mjs" },
        health: { type: "string", description: "app 健康检查路径，默认 /health" },
        url: { type: "string", description: "link 型目标地址 http(s)://" },
        overwrite: { type: "boolean", description: "覆盖已存在的工具（覆盖前自动快照旧程序文件，数据文件保留）" },
        expectedRevision: { type: "string", description: "覆盖已有工具时必填（author 令牌强制执行）：list_tools 返回的当前 revision；版本不一致返回 409 revision_conflict" },
        requestId: { type: "string", description: "可选：本次写请求的唯一标识；相同令牌+工具+requestId 重复提交会返回首次结果，避免网络重试重复执行" },
        capabilities: {
          type: "array",
          items: { type: "string", enum: MANIFEST_CAPABILITY_SCOPES },
          description: "可选（仅 app）：声明需要的平台能力：storage / browser:read / browser:interact。声明只是需求，browser 两档须管理员按工具 revision 显式授权后才生效；static/link 不允许声明。",
        },
        ai: AI_CONTRACT_SCHEMA,
      },
      required: ["id", "type"],
      additionalProperties: false,
    },
    annotations: writeAnn("部署工具", true),
    handler: async (args, ctx) => deployAiTool(args, ctx),
  },
  {
    name: "update_tool_files",
    description: "增量更新工具文件：put 写入/覆盖，remove 删除。static 即时生效；app 自动重启并等待健康检查。不能改 tool.json/manifest.json。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        put: { type: "array", items: FILE_ITEM, description: "要写入/覆盖的文件" },
        remove: { type: "array", items: { type: "string" }, description: "要删除的相对路径" },
        expectedRevision: { type: "string", description: "建议/author 令牌必填：list_tools 返回的当前 revision；版本不一致返回 409 revision_conflict" },
        requestId: { type: "string", description: "可选：本次写请求的唯一标识；重复提交返回首次结果" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: writeAnn("更新工具文件", true),
    handler: async (args, ctx) => updateToolFiles(args, ctx),
  },
  {
    name: "read_tool_file",
    description: "读取工具文件内容（static 读站点文件；app 读工具目录文件）。用于迭代修改前确认现状。只读令牌不能读取 manifest.json / tool.json / .env / data 目录。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        path: { type: "string", description: "相对路径（static 相对站点根；app 相对工具根）" },
      },
      required: ["id", "path"],
      additionalProperties: false,
    },
    annotations: readOnlyAnn("读取工具文件"),
    handler: async (args, ctx) => {
      // 敏感读取限制统一在 deploy.readToolFile 内按「请求路径 + realpath 相对路径」双检并禁止硬链接读取
      const scope = ctx && ctx.token ? ctx.token.scope : "";
      const restricted = scope === "read" || scope === "author";
      return readToolFile(args, { restricted, label: scope === "author" ? "author 令牌" : "只读令牌" });
    },
  },
  {
    name: "read_tool_data",
    description: "读取某工具声明好的只读业务数据源（tool + source 取自 list_tools 返回的 dataSources）。平台只对工具本机端口发起 GET，返回 { tool, source, title, format, data|text, fetchedAt }；不会访问任意 URL/路径，也不转发调用方令牌。",
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string", description: "工具 id（见 list_tools）" },
        source: { type: "string", description: "数据源 id（见 list_tools 中该工具的 dataSources）" },
      },
      required: ["tool", "source"],
      additionalProperties: false,
    },
    annotations: readOnlyAnn("读取工具数据"),
    handler: async (args, ctx) => readToolData(
      String(args.tool || "").trim(),
      String(args.source || "").trim(),
      { caller: ctx && ctx.token ? ctx.token.id : "" },
    ),
  },
  {
    name: "get_logs",
    description: "读取 app 型工具的最近日志（排查启动失败/报错用）。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        lines: { type: "integer", minimum: 1, maximum: 500, description: "返回最近 N 行，默认 100" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: readOnlyAnn("读取日志"),
    handler: async (args) => {
      const t = getTool(String(args.id || ""));
      if (!t) throw Object.assign(new Error("工具不存在: " + args.id), { status: 404 });
      if (t.type !== "app") throw new Error("只有 app 型工具才有进程日志");
      const n = Math.max(1, Math.min(500, parseInt(args.lines, 10) || 100));
      return { id: t.id, lines: readLog(t.id, n) };
    },
  },
  {
    name: "restart_tool",
    description: "重启 app 型工具，并等待健康检查结果。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        requestId: { type: "string", description: "可选：本次写请求的唯一标识；重复提交返回首次结果" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: writeAnn("重启工具", true),
    handler: async (args, ctx) => restartToolSafe(String(args.id || ""), ctx),
  },
  {
    name: "delete_tool",
    description: "删除（注销）一个工具。破坏性操作：必须显式传 confirm:true。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        confirm: { type: "boolean", description: "必须为 true 才会执行删除" },
        expectedRevision: { type: "string", description: "可选（建议提供）：list_tools 返回的当前 revision；版本不一致返回 409 revision_conflict" },
        requestId: { type: "string", description: "可选：本次写请求的唯一标识；重复提交返回首次结果" },
      },
      required: ["id", "confirm"],
      additionalProperties: false,
    },
    annotations: { title: "删除工具", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (args, ctx) => {
      if (args.confirm !== true) throw new Error("删除工具需要显式传 confirm:true");
      const id = String(args.id || "");
      const r = await deleteToolSafe(id, { ...ctx, expectedRevision: args.expectedRevision });
      return { ok: true, removed: id, dirKept: !!r.dirKept, ghost: !!r.ghost, backup: r.backup || null, ...(r.warnings && r.warnings.length ? { warnings: r.warnings } : {}) };
    },
  },
];

export function getAiTool(name) {
  return AI_TOOLS.find((t) => t.name === name) || null;
}

/** 面向前端/协议的工具元数据（不含 handler） */
export function listAiToolSchemas() {
  return AI_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
  }));
}

/** 零依赖 JSON Schema 子集校验（与 inputSchema 同一来源；MCP / REST 共用） */
export function validateToolArgs(schema, args) {
  const errs = [];
  const check = (s, v, p) => {
    if (!s || typeof s !== "object") return;
    const t = s.type;
    if (t === "object") {
      if (!v || typeof v !== "object" || Array.isArray(v)) { errs.push(`${p} 需为对象`); return; }
      const props = s.properties || {};
      for (const req of s.required || []) {
        if (!(req in v) || v[req] === undefined) errs.push(`${p}.${req} 为必填`);
      }
      for (const k of Object.keys(v)) {
        if (!(k in props)) {
          if (s.additionalProperties === false) errs.push(`${p}.${k} 不是允许的字段`);
          continue;
        }
        check(props[k], v[k], `${p}.${k}`);
      }
      return;
    }
    if (t === "array") {
      if (!Array.isArray(v)) { errs.push(`${p} 需为数组`); return; }
      if (s.items) v.forEach((item, i) => check(s.items, item, `${p}[${i}]`));
      return;
    }
    if (t === "string") {
      if (typeof v !== "string") { errs.push(`${p} 需为字符串`); return; }
    } else if (t === "boolean") {
      if (typeof v !== "boolean") { errs.push(`${p} 需为布尔值`); return; }
    } else if (t === "integer") {
      if (!Number.isInteger(v)) { errs.push(`${p} 需为整数`); return; }
    } else if (t === "number") {
      if (typeof v !== "number" || !Number.isFinite(v)) { errs.push(`${p} 需为数字`); return; }
    }
    if (Array.isArray(s.enum) && !s.enum.includes(v)) errs.push(`${p} 仅支持 ${s.enum.join(" / ")}`);
    if (typeof v === "number") {
      if (typeof s.minimum === "number" && v < s.minimum) errs.push(`${p} 不能小于 ${s.minimum}`);
      if (typeof s.maximum === "number" && v > s.maximum) errs.push(`${p} 不能大于 ${s.maximum}`);
    }
  };
  check(schema, args, "arguments");
  if (errs.length) throw Object.assign(new Error("参数校验失败: " + errs.join("; ")), { status: 400 });
  return args;
}

const WRITE_RATE_WINDOW_MS = 60 * 1000;
const WRITE_RATE_LIMIT = Math.max(1, parseInt(process.env.AI_WRITE_RATE_LIMIT || "120", 10) || 120);
const writeHits = new Map();
const IDEM_TTL_MS = 10 * 60 * 1000;
const idemResults = new Map();
const idemInFlight = new Map();

function isWriteDef(def) { return !(def.annotations && def.annotations.readOnlyHint === true); }

function checkWriteRate(token) {
  if (!token) return;
  const now = Date.now();
  const key = token.id || "anonymous";
  const arr = (writeHits.get(key) || []).filter((t) => now - t < WRITE_RATE_WINDOW_MS);
  if (arr.length >= WRITE_RATE_LIMIT) {
    const e = new Error(`写操作过于频繁（${WRITE_RATE_LIMIT} 次/分钟），请稍后重试`);
    e.status = 429; e.code = "rate_limited";
    throw e;
  }
  arr.push(now);
  writeHits.set(key, arr);
  if (writeHits.size > 500) {
    for (const [k, v] of writeHits) if (!v.length || now - v[v.length - 1] >= WRITE_RATE_WINDOW_MS) writeHits.delete(k);
  }
}

function pruneIdem(now) {
  if (idemResults.size <= 200) return;
  for (const [k, v] of idemResults) if (now - v.ts >= IDEM_TTL_MS) idemResults.delete(k);
}

function auditErrorFields(e) {
  const out = {};
  if (!e || typeof e !== "object") return out;
  if (e.code && typeof e.code === "string") out.code = e.code;
  if (e.status) out.status = e.status;
  if (e.rolledBack !== undefined) out.rolledBack = !!e.rolledBack;
  if (e.rollbackHealthy !== undefined) out.rollbackHealthy = !!e.rollbackHealthy;
  if (e.manualInterventionRequired) out.manualInterventionRequired = true;
  if (e.currentRevision) out.currentRevision = e.currentRevision;
  return out;
}

function writeAudit(name, input, ctx, started, ok, extra = {}) {
  const token = ctx && ctx.token;
  if (!token) return;
  appendAiAudit({
    ts: new Date().toISOString(),
    tokenId: token.id || null,
    tokenScope: token.scope || null,
    tool: name,
    toolId: input && input.id ? String(input.id) : null,
    ok,
    durationMs: Date.now() - started,
    ...(input && input.requestId ? { requestId: String(input.requestId) } : {}),
    ...extra,
  });
}

/** 统一执行入口：鉴权 → 校验参数 → 幂等/限流 → 执行 handler → 审计 → 返回 {text, data}（MCP/REST 共用） */
export async function invokeAiTool(name, args, ctx = {}) {
  const def = getAiTool(name);
  if (!def) throw Object.assign(new Error("未知工具: " + name), { status: 404 });
  authorizeAiInvocation(ctx.token, def);
  const input = args === undefined ? {} : args;
  validateToolArgs(def.inputSchema, input);
  const write = isWriteDef(def);
  const started = Date.now();
  const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
  if (requestId.length > 128) throw Object.assign(new Error("requestId 过长（最多 128 字符）"), { status: 400 });
  const token = ctx.token;
  const idemKey = write && token && requestId ? `${token.id}:${name}:${requestId}` : "";
  if (idemKey) {
    const prev = idemResults.get(idemKey);
    if (prev && Date.now() - prev.ts < IDEM_TTL_MS) return prev.out;
    if (prev) idemResults.delete(idemKey);
    if (idemInFlight.has(idemKey)) return idemInFlight.get(idemKey);
  }
  if (write) checkWriteRate(token);
  const run = async () => {
    try {
      const out = await def.handler(input, ctx);
      const result = typeof out === "string"
        ? { text: out, data: { text: out } }
        : { text: JSON.stringify(out, null, 2), data: out };
      if (idemKey) {
        idemResults.set(idemKey, { ts: Date.now(), out: result });
        pruneIdem(Date.now());
      }
      if (write) writeAudit(name, input, ctx, started, true, {
        ...(result.data && typeof result.data === "object" && !Array.isArray(result.data) ? {
          ...(result.data.revision ? { revision: result.data.revision } : {}),
          ...(result.data.created !== undefined ? { created: !!result.data.created } : {}),
        } : {}),
      });
      return result;
    } catch (e) {
      if (write) writeAudit(name, input, ctx, started, false, {
        error: String(e && e.message ? e.message : e).slice(0, 500),
        ...auditErrorFields(e),
      });
      throw e;
    }
  };
  if (!idemKey) return run();
  const p = run();
  idemInFlight.set(idemKey, p);
  try { return await p; } finally { idemInFlight.delete(idemKey); }
}