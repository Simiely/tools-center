// lib/mcp/index.js - MCP Streamable HTTP 协议适配（无状态、仅 JSON-RPC，不做业务）
// 规范要点：单一 POST 端点；无会话（不依赖 Mcp-Session-Id）；202 accepted 用于通知；
// 工具/资源能力声明；Origin 校验由路由层完成。协议与业务（ai-tools.js）解耦。
// 双时代协议：legacy（initialize 版本协商，2025-06-18 / 2025-11-25）与 modern（2026-07-28，
// 请求 _meta["io.modelcontextprotocol/protocolVersion"] 声明版本 + server/discover 发现）。
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "../core/config.js";
import { listAiToolSchemas, getAiTool, invokeAiTool, readGuide } from "../ai/tools.js";
import { authorizeAiInvocation } from "../ai/policy.js";
import { listAllDataSources } from "../ai/catalog.js";
import { readToolData } from "../ai/read.js";
import { formatMime } from "../ai/contract.js";
import { buildCapabilityCatalog } from "../capabilities/catalog.js";

export const MODERN_PROTOCOL = "2026-07-28";
export const LEGACY_PROTOCOLS = ["2025-11-25", "2025-06-18"];
export const SUPPORTED_PROTOCOLS = [MODERN_PROTOCOL, ...LEGACY_PROTOCOLS];
const DEFAULT_LEGACY_PROTOCOL = "2025-06-18";
const LATEST_LEGACY_PROTOCOL = LEGACY_PROTOCOLS[0];
const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(DIRS.root, "package.json"), "utf8")).version || "0.0.0"; }
  catch { return "0.0.0"; }
})();

export function isSupportedProtocolVersion(v) {
  return SUPPORTED_PROTOCOLS.includes(String(v || "").trim());
}

/** 不支持的版本统一 JSON-RPC 错误（-32022） */
export function protocolVersionError(id, requested) {
  return {
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: {
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: SUPPORTED_PROTOCOLS, requested: String(requested || "") },
    },
  };
}

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const err = (id, code, message, data) => ({
  jsonrpc: "2.0",
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

/** 取请求里声明的 modern 协议版本（params._meta 或顶层 _meta） */
function metaProtocolVersion(msg) {
  const metas = [msg && msg.params && msg.params._meta, msg && msg._meta];
  for (const m of metas) {
    if (m && typeof m === "object") {
      const v = m["io.modelcontextprotocol/protocolVersion"];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return "";
}

const SERVER_INSTRUCTIONS = "tools-center 工具宿主。先调用 get_guide 阅读接入规范；需要平台能力/已部署工具数据源时调用 get_capability_catalog；展示类网页用 deploy_tool(type=static) 部署，返回的 url 可直接在浏览器打开。需要读取已部署工具的业务数据时，先调用 list_tools 查看 dataSources，再调用 read_tool_data(tool, source)；只读资源也可通过 resources/list + resources/read 访问。";

const TOOL_DATA_URI_RE = /^tc:\/\/tools\/([a-z0-9][a-z0-9-]*)\/data\/([a-z0-9][a-z0-9-]*)$/;

function discoverResult() {
  return {
    resultType: "complete",
    supportedVersions: SUPPORTED_PROTOCOLS,
    capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "tools-center", version: VERSION } },
    instructions: SERVER_INSTRUCTIONS,
    ttlMs: 3600000,
    cacheScope: "public",
  };
}

async function handleOne(msg, ctx) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return err(msg && msg.id !== undefined ? msg.id : null, -32600, "Invalid Request");
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  // 通知（如 notifications/initialized）无需响应
  if (method.startsWith("notifications/")) return null;
  const metaVersion = metaProtocolVersion(msg);
  if (metaVersion && !isSupportedProtocolVersion(metaVersion)) {
    return protocolVersionError(id, metaVersion);
  }
  const effectiveVersion = metaVersion || ctx.protocolVersionHeader || "";
  const modern = effectiveVersion === MODERN_PROTOCOL;
  // 2026-07-28 CacheableResult 字段：列表给短 TTL，数据读取不长期缓存（ttlMs=0）
  const wrap = (result, cache) => modern
    ? { ...result, resultType: "complete", ...(cache ? { ttlMs: cache.ttlMs, cacheScope: cache.cacheScope } : {}) }
    : result;
  try {
    if (method === "initialize") {
      const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      // 只回显服务端支持的版本；不支持/缺省时回落到最新 legacy，不原样回显任意字符串
      const protocolVersion = isSupportedProtocolVersion(requested)
        ? requested
        : (requested ? LATEST_LEGACY_PROTOCOL : DEFAULT_LEGACY_PROTOCOL);
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: { name: "tools-center", version: VERSION },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    if (method === "server/discover") {
      if (effectiveVersion !== MODERN_PROTOCOL) return err(id, -32601, "Method not found: " + method);
      return ok(id, discoverResult());
    }
    if (method === "ping") return ok(id, wrap({}));
    if (method === "tools/list") {
      return ok(id, wrap({ tools: listAiToolSchemas() }, { ttlMs: 3600000, cacheScope: "public" }));
    }
    if (method === "tools/call") {
      const name = params && params.name;
      const args = (params && params.arguments && typeof params.arguments === "object") ? params.arguments : {};
      const def = getAiTool(name);
      if (!def) return err(id, -32602, "未知工具: " + name);
      const callCache = { ttlMs: 0, cacheScope: "private" };
      try { authorizeAiInvocation(ctx.token, def); }
      catch (e) { return ok(id, wrap({ content: [{ type: "text", text: e.message }], isError: true }, callCache)); }
      try {
        const out = await invokeAiTool(name, args, ctx);
        const result = { content: [{ type: "text", text: out.text }] };
        if (out.data && typeof out.data === "object" && !Array.isArray(out.data)) result.structuredContent = out.data;
        return ok(id, wrap(result, callCache));
      } catch (e) {
        const result = { content: [{ type: "text", text: e.message || String(e) }], isError: true };
        const detail = {};
        if (e && e.code && typeof e.code === "string") detail.code = e.code;
        if (e && e.currentRevision) detail.currentRevision = String(e.currentRevision);
        if (e && e.rolledBack !== undefined) detail.rolledBack = !!e.rolledBack;
        if (e && e.rollbackHealthy !== undefined) detail.rollbackHealthy = !!e.rollbackHealthy;
        if (e && e.rollbackError) detail.rollbackError = String(e.rollbackError);
        if (e && e.manualInterventionRequired) detail.manualInterventionRequired = true;
        if (Object.keys(detail).length) result.structuredContent = detail;
        return ok(id, wrap(result, callCache));
      }
    }
    if (method === "resources/list") {
      const dataResources = listAllDataSources().map(({ tool, source, mimeType }) => ({
        uri: `tc://tools/${tool.id}/data/${source.id}`,
        name: `${tool.name || tool.id} · ${source.title}`,
        description: source.description || `只读数据源（${source.format}）`,
        mimeType,
      }));
      return ok(id, wrap({
        resources: [
          { uri: "tc://guide", name: "tools-center AI 接入规范", description: "端点、鉴权、static/app 部署约定、模板与只读数据源说明", mimeType: "text/markdown" },
          { uri: "tc://capabilities", name: "tools-center 能力目录", description: "平台能力（storage/browser 两档）与已部署工具只读数据源", mimeType: "application/json" },
          ...dataResources,
        ],
      }, { ttlMs: 30000, cacheScope: "private" }));
    }
    if (method === "resources/templates/list") {
      return ok(id, wrap({ resourceTemplates: [] }, { ttlMs: 3600000, cacheScope: "public" }));
    }
    if (method === "resources/read") {
      const uri = params && params.uri;
      if (uri === "tc://guide") {
        return ok(id, wrap(
          { contents: [{ uri: "tc://guide", mimeType: "text/markdown", text: readGuide() }] },
          { ttlMs: 3600000, cacheScope: "public" },
        ));
      }
      if (uri === "tc://capabilities") {
        const catalog = await buildCapabilityCatalog();
        return ok(id, wrap(
          { contents: [{ uri: "tc://capabilities", mimeType: "application/json", text: JSON.stringify(catalog, null, 2) }] },
          { ttlMs: 30000, cacheScope: "private" },
        ));
      }
      const m = TOOL_DATA_URI_RE.exec(String(uri || ""));
      if (!m) return err(id, -32602, "未知资源: " + uri);
      let result;
      try {
        result = await readToolData(m[1], m[2], { caller: ctx.token ? ctx.token.id : "" });
      } catch (e) {
        if (e && e.status === 404) return err(id, -32602, "未知资源: " + uri);
        return err(id, -32603, e && e.message ? e.message : String(e));
      }
      const text = result.format === "json" ? JSON.stringify(result.data, null, 2) : String(result.text ?? "");
      return ok(id, wrap(
        { contents: [{ uri, mimeType: formatMime(result.format), text }] },
        { ttlMs: 0, cacheScope: "private" },
      ));
    }
    if (method === "prompts/list") {
      return ok(id, wrap({ prompts: [] }, { ttlMs: 3600000, cacheScope: "public" }));
    }
    return err(id, -32601, "Method not found: " + method);
  } catch (e) {
    return isNotification ? null : err(id, -32603, e.message || "Internal error");
  }
}

/**
 * 处理一条或多条 JSON-RPC 消息。
 * @returns {Promise<object|Array|null>} null = 全部为通知（HTTP 202 无 body）
 */
export async function handleMcpBody(body, ctx = {}) {
  if (Array.isArray(body)) {
    if (!body.length) return err(null, -32600, "Invalid Request");
    const out = [];
    for (const m of body) {
      const r = await handleOne(m, ctx);
      if (r) out.push(r);
    }
    return out.length ? out : null;
  }
  return handleOne(body, ctx);
}