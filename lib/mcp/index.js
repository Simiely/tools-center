// lib/mcp/index.js - MCP Streamable HTTP 协议适配（无状态、仅 JSON-RPC，不做业务）
// 规范要点：单一 POST 端点；无会话（不依赖 Mcp-Session-Id）；202 accepted 用于通知；
// 工具/资源能力声明；Origin 校验由路由层完成。协议与业务（ai-tools.js）解耦。
// 双时代协议：legacy（initialize 版本协商，2025-06-18 / 2025-11-25）与 modern（2026-07-28，
// 请求 _meta["io.modelcontextprotocol/protocolVersion"] 声明版本 + server/discover 发现）。
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "../core/config.js";
import { listAiToolSchemas, getAiTool, invokeAiTool, readGuide } from "../core/ai-tools.js";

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

function discoverResult() {
  return {
    resultType: "complete",
    supportedVersions: SUPPORTED_PROTOCOLS,
    capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "tools-center", version: VERSION } },
    instructions: "tools-center 工具宿主。先调用 get_guide 阅读接入规范；展示类网页用 deploy_tool(type=static) 部署，返回的 url 可直接在浏览器打开。",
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
        instructions: "tools-center 工具宿主。先调用 get_guide 阅读接入规范；展示类网页用 deploy_tool(type=static) 部署，返回的 url 可直接在浏览器打开。",
      });
    }
    if (method === "server/discover") {
      if (effectiveVersion !== MODERN_PROTOCOL) return err(id, -32601, "Method not found: " + method);
      return ok(id, discoverResult());
    }
    if (method === "ping") return ok(id, {});
    if (method === "tools/list") return ok(id, { tools: listAiToolSchemas() });
    if (method === "tools/call") {
      const name = params && params.name;
      const args = (params && params.arguments && typeof params.arguments === "object") ? params.arguments : {};
      const def = getAiTool(name);
      if (!def) return err(id, -32602, "未知工具: " + name);
      if (ctx.token && ctx.token.scope === "read" && def.annotations && def.annotations.readOnlyHint === false) {
        return ok(id, { content: [{ type: "text", text: "令牌为只读(scope=read)，不能调用写工具: " + name }], isError: true });
      }
      try {
        const out = await invokeAiTool(name, args, ctx);
        const result = { content: [{ type: "text", text: out.text }] };
        if (out.data && typeof out.data === "object" && !Array.isArray(out.data)) result.structuredContent = out.data;
        return ok(id, result);
      } catch (e) {
        return ok(id, { content: [{ type: "text", text: e.message || String(e) }], isError: true });
      }
    }
    if (method === "resources/list") {
      return ok(id, {
        resources: [
          { uri: "tc://guide", name: "tools-center AI 接入规范", description: "端点、鉴权、static/app 部署约定与模板", mimeType: "text/markdown" },
        ],
      });
    }
    if (method === "resources/templates/list") return ok(id, { resourceTemplates: [] });
    if (method === "resources/read") {
      const uri = params && params.uri;
      if (uri !== "tc://guide") return err(id, -32602, "未知资源: " + uri);
      return ok(id, { contents: [{ uri: "tc://guide", mimeType: "text/markdown", text: readGuide() }] });
    }
    if (method === "prompts/list") return ok(id, { prompts: [] });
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