// lib/routes/ui-order.js - UI 排序偏好路由(主干,不可关)
// 2026-08-13:首页卡片分组拖拽排序的保存/读取。
// v0.16.0:写入需管理员密码(前端内存缓存,拖拽只在首次提示一次);读取保持公开供首页渲染。
import { sendJson, jsonBody, requireAdmin } from "./helpers.js";
import { loadUiOrder, saveUiOrder } from "../core/ui-order.js";

export const uiOrderRoutes = [
  {
    m: "GET", p: "/api/ui-order",
    handler: (req, res) => sendJson(res, 200, { ok: true, order: loadUiOrder() }),
  },
  {
    m: "POST", p: "/api/ui-order",
    handler: async (req, res) => {
      try {
        const b = await jsonBody(req);
        if (!requireAdmin(req, res, b)) return;
        const order = saveUiOrder(b.order || {});
        return sendJson(res, 200, { ok: true, order });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
];
