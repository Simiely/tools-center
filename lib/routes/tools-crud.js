// lib/routes/tools-crud.js - 工具 CRUD 路由:列表/创建/删除/校验/重载/恢复托管
// 职责:工具注册表的增删查操作(不涉及进程控制,进程由 manager 在业务后同步)。
// 注意:在线导入(Git 仓库 / zip 链接)路由已迁至 tools-files.js(import 模块,2026-08-06)。
import { sendJson, jsonBody, publicTool, refreshTools, requireAdmin } from "./helpers.js";
import { scanTools, listTools, createTool, validateManifest, updateToolMeta, getTool } from "../core/registry.js";
import { deleteToolSafe } from "../core/deploy.js";
import { restoreTool } from "../core/lifecycle.js";
import { fetchFavicon } from "../core/favicon.js";
import * as manager from "../core/manager.js";
import { passOk } from "../core/auth.js";

export const toolsCrudRoutes = [
  {
    m: "GET", p: "/api/tools",
    handler: (req, res) => { refreshTools(); return sendJson(res, 200, { ok: true, tools: listTools().map(publicTool) }); },
  },
  {
    m: "POST", p: "/api/tools",
    handler: async (req, res) => {
      let spec;
      try { spec = await jsonBody(req); } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      // 密码门(v0.13.0 审计补漏):创建工具可携带任意 cmd = 执行任意命令,设置密码后必须校验。
      // 与 import/files 同款:未设置密码时仍放行(内网单用户默认),设置后拦截无凭证请求。
      if (!passOk(spec, req.headers)) return sendJson(res, 403, { ok: false, error: "需要管理员密码", needAuth: true });
      try {
        const t = createTool(spec);
        await manager.reconcile(t);
        return sendJson(res, 201, { ok: true, tool: publicTool(getTool(t.id) || t) });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
  {
    m: "DELETE", p: "/api/tools",
    handler: async (req, res) => {
      let b = {};
      try { b = await jsonBody(req); } catch {}
      const id = String(b.id || "");
      if (!requireAdmin(req, res, b)) return;
      if (!id) return sendJson(res, 400, { ok: false, error: "缺少 id" });
      try {
        const r = await deleteToolSafe(id);
        return sendJson(res, 200, { ok: true, removed: id, dirKept: r.dirKept, ghost: r.ghost || false, backup: r.backup || null });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
  {
    m: "POST", p: "/api/tools/validate",
    handler: async (req, res) => {
      let raw;
      try { raw = await jsonBody(req); } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      const r = validateManifest(raw.manifest || raw);
      return sendJson(res, r.ok ? 200 : 400, { ok: r.ok, errors: r.errors, normalized: r.normalized });
    },
  },
  // 自动抓取网站图标(添加 link 快捷方式时调用,v0.12.6):目标 url → 解析首页 <link rel=icon> 或兜底 /favicon.ico
  {
    m: "GET", p: "/api/favicon",
    handler: async (req, res, url) => {
      if (!requireAdmin(req, res)) return; // 出站抓取属于管理员能力，防未鉴权被当作公网探测/SSRF 跳板
      const target = url.searchParams.get("url") || "";
      if (!/^https?:\/\//.test(target)) return sendJson(res, 400, { ok: false, error: "需要 http(s):// 目标地址" });
      try {
        const icon = await fetchFavicon(target);
        return sendJson(res, 200, { ok: true, icon });  // icon 可为 null(抓不到,前端静默降级)
      } catch (e) { return sendJson(res, 200, { ok: true, icon: null, error: e.message }); }
    },
  },
  {
    m: "POST", p: "/api/reload",
    handler: async (req, res) => {
      if (!requireAdmin(req, res)) return;
      scanTools();
      const rs = await manager.reconcileAll();
      return sendJson(res, 200, {
        ok: true, total: listTools().length,
        unhealthy: rs.filter((r) => r && r.healthy === false && !r.paused).length,
      });
    },
  },
  // 恢复已解除托管的工具(清掉忽略标记,挂载型工具重新识别)
  {
    m: "POST", p: "/api/tools/restore",
    handler: async (req, res) => {
      try {
        const b = await jsonBody(req);
        if (!requireAdmin(req, res, b)) return;
        const id = b.id;
        if (!id) return sendJson(res, 400, { ok: false, error: "缺少 id" });
        restoreTool(String(id));
        scanTools();   // lifecycle.restoreTool 只清标记,扫描由调用方负责
        await manager.sync();
        return sendJson(res, 200, { ok: true, restored: String(id) });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
  // 应用管理(v0.12.2):更新工具显示信息(名称/图标/分组/描述),写回声明文件后重扫
  {
    m: "POST", p: "/api/tools/meta",
    handler: async (req, res) => {
      let b;
      try { b = await jsonBody(req); } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      if (!requireAdmin(req, res, b)) return;
      const id = String(b.id || "");
      if (!id) return sendJson(res, 400, { ok: false, error: "缺少 id" });
      try {
        const t = updateToolMeta(id, b);
        await manager.sync();
        return sendJson(res, 200, { ok: true, tool: publicTool(t) });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
];
