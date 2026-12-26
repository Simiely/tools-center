// lib/routes/ai.js - AI 接口 REST 适配 + 令牌管理（/api/ai/* 需 Bearer 令牌）
// 协议适配只做鉴权/参数/响应包装；工具声明与执行在 lib/ai/tools.js（唯一来源）。
// 管理接口 /api/admin/ai-tokens 走与 settings 相同的管理员密码门（未设密码时免密）。
import { sendJson, jsonBody, requireAdmin } from "./helpers.js";
import { readBody } from "../core/upload.js";
import { listTokens, createToken, revokeToken, verifyToken, bearerFromHeaders } from "../core/ai-tokens.js";
import { listAiToolSchemas, getAiTool, invokeAiTool, requestBaseUrl } from "../ai/tools.js";
import { authorizeAiInvocation } from "../ai/policy.js";

function aiAuth(req, res) {
  const token = verifyToken(bearerFromHeaders(req.headers));
  if (!token) {
    res.writeHead(401, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "WWW-Authenticate": "Bearer" });
    res.end(JSON.stringify({ ok: false, error: "unauthorized: 需要 Authorization: Bearer <AI 令牌>" }));
    return null;
  }
  return token;
}

function buildOpenApi(req) {
  const base = requestBaseUrl(req) || "http://localhost:8080";
  const paths = {
    "/api/ai/tools": {
      get: {
        summary: "列出 AI 可调用的工具及其 JSON Schema",
        responses: { "200": { description: "工具清单" }, "401": { description: "未授权" } },
      },
    },
    "/api/ai/openapi.json": {
      get: { summary: "本 OpenAPI 文档", responses: { "200": { description: "OpenAPI 3.1" } } },
    },
  };
  for (const def of listAiToolSchemas()) {
    paths[`/api/ai/tools/${def.name}/call`] = {
      post: {
        summary: def.description,
        requestBody: {
          required: true,
          content: { "application/json": { schema: def.inputSchema } },
        },
        responses: {
          "200": { description: "工具执行成功：{ ok:true, result }" },
          "400": { description: "参数校验失败或业务失败：{ ok:false, error }" },
          "401": { description: "未授权" },
          "403": { description: "只读令牌调用写工具" },
          "404": { description: "工具或文件不存在" },
          "409": { description: "冲突（如工具已存在/版本回退）" },
          "500": { description: "服务端/磁盘 IO 错误" },
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "tools-center AI 接口", version: "1.0.0", description: "外部 AI 调用 tools-center 部署/更新/管理展示网页与 app 工具。MCP 入口：POST /mcp（Streamable HTTP，双时代：legacy initialize + modern 2026-07-28 / server/discover）。" },
    servers: [{ url: base }],
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "tc_ai_*" } } },
    security: [{ bearerAuth: [] }],
    paths,
  };
}

/** 错误 → HTTP 状态：显式 status 优先；fs 系统错误 500；其余业务/参数错误 400 */
function errorStatus(e) {
  if (e && Number.isInteger(e.status)) return e.status;
  if (e && typeof e.code === "string" && /^E[A-Z0-9_]+$/.test(e.code)) return 500;
  return 400;
}

export const aiRoutes = [
  {
    m: "GET", p: "/api/ai/tools",
    handler: (req, res) => {
      if (!aiAuth(req, res)) return;
      return sendJson(res, 200, { ok: true, tools: listAiToolSchemas() });
    },
  },
  {
    m: "POST", prefix: "/api/ai/tools/", suffix: "/call",
    handler: async (req, res, url) => {
      const token = aiAuth(req, res);
      if (!token) return;
      const parts = url.pathname.split("/"); // ["","api","ai","tools",name,"call"]
      const name = decodeURIComponent(parts[4] || "");
      const def = getAiTool(name);
      if (!def) return sendJson(res, 404, { ok: false, error: "未知工具: " + name });
      try { authorizeAiInvocation(token, def); }
      catch (e) { return sendJson(res, errorStatus(e), { ok: false, error: e.message }); }
      let args;
      try {
        const raw = (await readBody(req)).toString("utf8");
        args = raw.trim() ? JSON.parse(raw) : {};
      } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      if (!args || typeof args !== "object" || Array.isArray(args)) return sendJson(res, 400, { ok: false, error: "请求体需为 JSON 对象（工具参数）" });
      try {
        const out = await invokeAiTool(name, args, { token, baseUrl: requestBaseUrl(req) });
        return sendJson(res, 200, { ok: true, result: out.data, text: out.text });
      } catch (e) {
        const body = { ok: false, error: e.message || String(e) };
        if (e && e.rolledBack !== undefined) body.rolledBack = !!e.rolledBack;
        if (e && e.rollbackHealthy !== undefined) body.rollbackHealthy = !!e.rollbackHealthy;
        if (e && e.rollbackError) body.rollbackError = String(e.rollbackError);
        if (e && e.manualInterventionRequired) body.manualInterventionRequired = true;
        if (e && e.code && typeof e.code === "string") body.code = e.code;
        if (e && e.currentRevision) body.currentRevision = String(e.currentRevision);
        return sendJson(res, errorStatus(e), body);
      }
    },
  },
  {
    m: "GET", p: "/api/ai/openapi.json",
    handler: (req, res) => {
      if (!aiAuth(req, res)) return;
      return sendJson(res, 200, buildOpenApi(req));
    },
  },
  // ---- 令牌管理（管理密码门，同 settings 模式） ----
  {
    m: "GET", p: "/api/admin/ai-tokens",
    handler: (req, res) => {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, 200, { ok: true, tokens: listTokens() });
    },
  },
  {
    m: "POST", p: "/api/admin/ai-tokens",
    handler: async (req, res) => {
      let b;
      try { b = await jsonBody(req); } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      if (!requireAdmin(req, res, b)) return;
      try {
        const out = createToken({ name: b.name, scope: b.scope });
        return sendJson(res, 201, { ok: true, token: out.token, record: out.record });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
  {
    m: "POST", p: "/api/admin/ai-tokens/revoke",
    handler: async (req, res) => {
      let b;
      try { b = await jsonBody(req); } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      if (!requireAdmin(req, res, b)) return;
      const r = revokeToken(b.id);
      if (!r) return sendJson(res, 404, { ok: false, error: "令牌不存在" });
      return sendJson(res, 200, { ok: true, record: r });
    },
  },
];