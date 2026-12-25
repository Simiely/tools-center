// lib/routes/mcp.js - MCP Streamable HTTP 入口：POST /mcp
// 只做传输/鉴权/Origin 校验，协议与业务由 lib/mcp/index.js + lib/core/ai-tools.js 处理。
// 鉴权：Authorization: Bearer <tc_ai_...>（令牌来自「功能 → AI 接口」生成）；无效统一 401。
// 关闭「AI 接口」模块时整组路由不注册（404）。
import { readBody } from "../core/upload.js";
import { verifyToken, bearerFromHeaders } from "../core/ai-tokens.js";
import { requestBaseUrl } from "../core/ai-tools.js";
import { getPublicBaseUrl } from "../core/settings.js";
import { handleMcpBody, isSupportedProtocolVersion, protocolVersionError } from "../mcp/index.js";

function firstMessageId(body) {
  if (Array.isArray(body)) {
    const m = body.find((x) => x && typeof x === "object" && x.id !== undefined);
    return m ? m.id : null;
  }
  return body && typeof body === "object" && body.id !== undefined ? body.id : null;
}

function originOf(u) {
  try { return new URL(u).origin; } catch { return ""; }
}

/** 浏览器来源校验（仅当请求带 Origin 时）：允许同 Host 或 PUBLIC_BASE_URL 对应来源；非浏览器客户端无 Origin 直接放行 */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const allowed = new Set();
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  if (host) allowed.add(originOf(`${req.headers["x-forwarded-proto"] || "http"}://${String(host).split(",")[0].trim()}`));
  const cfg = getPublicBaseUrl();
  if (cfg) allowed.add(originOf(cfg));
  return allowed.has(origin);
}

function writeJson(res, code, obj, extraHeaders = {}) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders });
  res.end(JSON.stringify(obj));
}

export const mcpRoutes = [
  {
    p: "/mcp",
    handler: async (req, res) => {
      if (req.method !== "POST") {
        return writeJson(res, 405, { ok: false, error: "method not allowed（无状态 Streamable HTTP 仅支持 POST /mcp）" }, { Allow: "POST" });
      }
      if (!originAllowed(req)) return writeJson(res, 403, { ok: false, error: "origin not allowed" });
      const token = verifyToken(bearerFromHeaders(req.headers));
      if (!token) return writeJson(res, 401, { ok: false, error: "unauthorized: 需要 Authorization: Bearer <AI 令牌>" }, { "WWW-Authenticate": "Bearer" });
      let body;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8") || "null");
      } catch {
        return writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      const versionHeader = String(req.headers["mcp-protocol-version"] || "").trim();
      if (versionHeader && !isSupportedProtocolVersion(versionHeader)) {
        // 规范：客户端携带不支持的 MCP-Protocol-Version 头 → HTTP 400 + JSON-RPC -32022
        return writeJson(res, 400, protocolVersionError(firstMessageId(body), versionHeader));
      }
      const out = await handleMcpBody(body, { token, baseUrl: requestBaseUrl(req), protocolVersionHeader: versionHeader });
      if (out === null) { res.writeHead(202, { "Cache-Control": "no-store" }); return res.end(); }
      return writeJson(res, 200, out);
    },
  },
];