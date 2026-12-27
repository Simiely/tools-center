// lib/routes/cap.js - 能力域路由 + 静态资源(能力状态/ensure、/js/、首页)
// v0.11.7 拆分:capRoutes(能力模块,可开关)+ staticRoutes(主干静态/版本,不可关)
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "../core/config.js";
import { sendJson, serveIndex, requireAdmin, jsonBody } from "./helpers.js";
import { capabilitiesStatus, ensureCapability } from "../core/capability.js";
import { requestBaseUrl } from "../core/settings.js";
import { getTool, listTools } from "../core/registry.js";
import { revisionOfTool } from "../core/tool-revision.js";
import * as manager from "../core/manager.js";
import {
  grantScope, revokeScope, revokeTool, listGrants, grantCoversRequest, effectiveBrowserScope,
} from "../capabilities/grants.js";
import { revokeForTool } from "../capabilities/tokens.js";
import {
  authenticateRuntimeRequest, runtimeCatalog, runtimeReadData, runtimeBrowserAction,
} from "../capabilities/runtime.js";

function capError(res, e) {
  const status = e && Number.isInteger(e.status) ? e.status : 400;
  return sendJson(res, status, {
    ok: false,
    error: e && e.message ? e.message : String(e),
    ...(e && e.code ? { code: e.code } : {}),
  });
}

function currentBrowserStatus(tool) {
  const rev = revisionOfTool(tool);
  return { revision: rev, effectiveBrowserScope: effectiveBrowserScope(tool, rev) };
}

const SUBJECT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CAPTURE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.png$/;

/** 能力模块路由(capabilities 开关控制) */
export const capRoutes = [
  // ---- API:能力 ----
  {
    m: "GET", p: "/api/capabilities",
    handler: (req, res) => sendJson(res, 200, { ok: true, capabilities: capabilitiesStatus() }),
  },
  {
    m: "POST", prefix: "/api/capabilities/", suffix: "/ensure",
    handler: async (req, res, url) => {
      if (!requireAdmin(req, res)) return;
      const name = decodeURIComponent(url.pathname.split("/")[3]);
      try {
        const info = await ensureCapability(name);
        return sendJson(res, 200, { ok: true, ...info });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
  // ---- 能力运行时（工具进程凭 CAP_TOKEN 调用，不走管理员密码） ----
  {
    m: "GET", p: "/api/capabilities/runtime/catalog",
    handler: async (req, res) => {
      try {
        const record = authenticateRuntimeRequest(req);
        const out = await runtimeCatalog(record);
        return sendJson(res, 200, { ok: true, result: out });
      } catch (e) { return capError(res, e); }
    },
  },
  {
    m: "POST", p: "/api/capabilities/runtime/data/read",
    handler: async (req, res) => {
      try {
        const record = authenticateRuntimeRequest(req);
        let body;
        try { body = await jsonBody(req); } catch { throw Object.assign(new Error("JSON 解析失败"), { status: 400, code: "invalid_json" }); }
        const out = await runtimeReadData(record, body);
        return sendJson(res, 200, { ok: true, result: out });
      } catch (e) { return capError(res, e); }
    },
  },
  {
    m: "POST", p: "/api/capabilities/runtime/browser/action",
    handler: async (req, res) => {
      try {
        const record = authenticateRuntimeRequest(req);
        let body;
        try { body = await jsonBody(req); } catch { throw Object.assign(new Error("JSON 解析失败"), { status: 400, code: "invalid_json" }); }
        const out = await runtimeBrowserAction(record, body, { baseUrl: requestBaseUrl(req) });
        return sendJson(res, 200, { ok: true, result: out });
      } catch (e) { return capError(res, e); }
    },
  },
  // ---- 平台截图落盘访问（只读 png，不允许路径穿越） ----
  {
    m: "GET", prefix: "/api/captures/",
    handler: (req, res, url) => {
      const parts = url.pathname.split("/").filter(Boolean); // ["api","captures",subject,file]
      if (parts.length !== 4) return sendJson(res, 404, { ok: false, error: "not found" });
      const subject = decodeURIComponent(parts[2] || "");
      const file = decodeURIComponent(parts[3] || "");
      if (!SUBJECT_RE.test(subject) || !CAPTURE_FILE_RE.test(file)) return sendJson(res, 403, { ok: false, error: "forbidden" });
      const base = path.join(DIRS.data, "captures", subject);
      const full = path.join(base, file);
      if (!full.startsWith(base + path.sep)) return sendJson(res, 403, { ok: false, error: "forbidden" });
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return sendJson(res, 404, { ok: false, error: "not found" });
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      return res.end(fs.readFileSync(full));
    },
  },
  // ---- 管理员能力授权（按 toolId + revision 绑定；声明≠授权） ----
  {
    m: "GET", p: "/api/admin/capability-grants",
    handler: (req, res) => {
      if (!requireAdmin(req, res)) return;
      const grants = listGrants();
      const tools = listTools().filter((t) => t.type === "app").map((t) => ({
        id: t.id, name: t.name, valid: t.valid,
        capabilities: t.capabilities || [],
        ...currentBrowserStatus(t),
      }));
      return sendJson(res, 200, { ok: true, grants, tools });
    },
  },
  {
    m: "POST", p: "/api/admin/capability-grants",
    handler: async (req, res) => {
      let b;
      try { b = await jsonBody(req); } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      if (!requireAdmin(req, res, b)) return;
      try {
        const toolId = String(b.toolId || "").trim();
        const scope = String(b.scope || "").trim();
        const tool = getTool(toolId);
        if (!tool) return sendJson(res, 404, { ok: false, error: "工具不存在: " + toolId });
        if (tool.type !== "app") return sendJson(res, 400, { ok: false, error: "能力授权仅支持 app 型工具" });
        if (!grantCoversRequest(tool, scope)) {
          return sendJson(res, 400, { ok: false, error: `工具未声明 ${scope}，请先在 manifest/deploy_tool 中声明需求` });
        }
        const currentRev = revisionOfTool(tool);
        if (!currentRev) return sendJson(res, 400, { ok: false, error: "无法计算工具 revision" });
        if (b.revision && String(b.revision) !== currentRev) {
          return sendJson(res, 409, { ok: false, error: "工具版本已变化，请刷新后重试", code: "revision_conflict", currentRevision: currentRev });
        }
        const grant = grantScope(toolId, scope, currentRev, { by: "admin" });
        revokeForTool(toolId);
        const st = manager.statusOf(tool);
        let restarted = false;
        if (["running", "starting", "restarting"].some((x) => String(st.status).startsWith(x))) {
          const r = await manager.restart(tool);
          restarted = !!r.ok;
        }
        return sendJson(res, 200, { ok: true, grant, revision: currentRev, effectiveBrowserScope: effectiveBrowserScope(tool, currentRev), restarted });
      } catch (e) { return capError(res, e); }
    },
  },
  {
    m: "POST", p: "/api/admin/capability-grants/revoke",
    handler: async (req, res) => {
      let b;
      try { b = await jsonBody(req); } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      if (!requireAdmin(req, res, b)) return;
      try {
        const toolId = String(b.toolId || "").trim();
        if (!toolId) return sendJson(res, 400, { ok: false, error: "缺少 toolId" });
        const revoked = b.scope ? revokeScope(toolId, String(b.scope)) : revokeTool(toolId);
        revokeForTool(toolId);
        let restarted = false;
        const tool = getTool(toolId);
        if (tool && tool.type === "app") {
          const st = manager.statusOf(tool);
          if (["running", "starting", "restarting"].some((x) => String(st.status).startsWith(x))) {
            const r = await manager.restart(tool);
            restarted = !!r.ok;
          }
        }
        return sendJson(res, 200, { ok: true, revoked, toolId, restarted });
      } catch (e) { return capError(res, e); }
    },
  },
];

/** 主干静态/版本路由(不可关:无此前端不可访问) */
export const staticRoutes = [
  // ---- API:版本(前端底部显示,便于确认更新是否生效) ----
  {
    m: "GET", p: "/api/version",
    handler: (req, res) => {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(DIRS.root, "package.json"), "utf8"));
        return sendJson(res, 200, { ok: true, version: pkg.version || "?", name: pkg.name || "" });
      } catch { return sendJson(res, 200, { ok: true, version: "?" }); }
    },
  },
  // ---- 网站图标(public/favicon.png,二进制,2026-08-09) ----
  {
    m: "GET", p: "/favicon.png",
    handler: (req, res) => {
      const f = path.join(DIRS.public, "favicon.png");
      if (!fs.existsSync(f)) return sendJson(res, 404, { ok: false, error: "not found" });
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
      return res.end(fs.readFileSync(f));
    },
  },
  // ---- 静态资源(public/js 等,防路径穿越) ----
  {
    prefix: "/js/",
    handler: (req, res, url) => {
      const name = decodeURIComponent(url.pathname.slice(4)); // 去掉 /js/ 前缀
      const f = path.join(DIRS.public, "js", name);
      if (!f.startsWith(path.join(DIRS.public, "js") + path.sep)) return sendJson(res, 403, { ok: false, error: "forbidden" });
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return sendJson(res, 404, { ok: false, error: "not found" });
      const ext = path.extname(f).toLowerCase();
      const ct = { ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml" }[ext] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": ct, "Cache-Control": "no-store" });
      return res.end(fs.readFileSync(f));
    },
  },
  // ---- 独立页面(public/*.html,防路径穿越;存储管理 /disk.html 等,2026-08-06) ----
  {
    prefix: "/", suffix: ".html",
    handler: (req, res, url) => {
      const name = decodeURIComponent(url.pathname.slice(1)); // 去前导 /
      if (!name || name.includes("/") || name.includes("\\")) return sendJson(res, 404, { ok: false, error: "not found" });
      const f = path.join(DIRS.public, name);
      if (!f.startsWith(DIRS.public + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return sendJson(res, 404, { ok: false, error: "not found" });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(fs.readFileSync(f));
    },
  },
  // ---- 首页/静态 ----
  {
    p: "/",
    handler: (req, res) => serveIndex(res),
  },
  {
    p: "/index.html",
    handler: (req, res) => serveIndex(res),
  },
];
