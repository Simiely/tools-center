// lib/routes/tools-prefix.js - 单工具操作路由:/api/tools/<id> 的查询/重启/暂停/恢复
// 职责:单个工具的运行时控制(restart/pause/resume)与状态查询。
// 注意:通配前缀必须排在 backup 的 /api/tools/backup* 精确路由之后(index.js 保证)。
import { sendJson, publicTool, requireAdmin } from "./helpers.js";
import { scanTools, getTool } from "../core/registry.js";
import { setPaused } from "../core/lifecycle.js";
import * as manager from "../core/manager.js";
import { withToolLock } from "../core/tool-lock.js";

export const toolsPrefixRoutes = [
  {
    prefix: "/api/tools/",
    handler: async (req, res, url) => {
      const parts = url.pathname.split("/"); // ["","api","tools",id,maybe action]
      const id = decodeURIComponent(parts[3] || "");
      const action = parts[4];
      const isControl = (action === "restart" || action === "pause" || action === "resume") && req.method === "POST";
      if (isControl && !requireAdmin(req, res)) return; // 控制类写操作先过密码门，再查工具
      const t = getTool(id);
      if (!t) return sendJson(res, 404, { ok: false, error: "tool not found" });
      if (action === "restart" && req.method === "POST") {
        if (t.type !== "app") return sendJson(res, 400, { ok: false, error: "只有 app 型工具支持重启" });
        return await withToolLock(t.id, async () => {
          try {
            const cur = getTool(t.id) || t;
            const r = await manager.restart(cur);
            return sendJson(res, 200, { ok: true, healthy: !!r.healthy, status: r.status, paused: !!r.paused });
          } catch (e) {
            return sendJson(res, 500, { ok: false, error: e.message || String(e) });
          }
        });
      }
      // 暂停:停止进程且不再自动拉起(start 跳过 paused);恢复:清标记并重新启动
      if ((action === "pause" || action === "resume") && req.method === "POST") {
        if (t.type !== "app") return sendJson(res, 400, { ok: false, error: "只有 app 型工具支持暂停/恢复" });
        const paused = action === "pause";
        try {
          return await withToolLock(t.id, async () => {
            setPaused(t.id, paused);
            scanTools();
            // 暂停 → 锁内停止并等待退出；恢复 → 按当前配置对账启动并等健康；不会与退出回调并发重复拉起
            const nt = getTool(t.id);
            const r = nt ? await manager.reconcile(nt) : null;
            return sendJson(res, 200, {
              ok: true, paused, id: t.id,
              healthy: !!(r && r.healthy),
              status: r ? r.status : "stopped",
            });
          });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: e.message || String(e) });
        }
      }
      return sendJson(res, 200, { ok: true, tool: publicTool(t) });
    },
  },
];
