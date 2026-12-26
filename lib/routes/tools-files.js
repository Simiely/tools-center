// lib/routes/tools-files.js - 工具文件域路由:零输入 zip 上传(/api/files)
// v0.16.x 安全复审：移除历史 /api/files 的任意 path 直写与 JSON 直写旁路
//   （旧旁路绕过事务/锁/快照/健康检查，可任意覆盖 tools/data 下文件）。
// 本组挂 module:"import"(可关)；直写请求返回 410 并指引到统一事务入口。
import { sendJson } from "./helpers.js";
import { parseMultipart } from "../core/upload.js";
import { passOk } from "../core/auth.js";
import { zipToTool } from "./tools-import.js";

export const toolsFilesRoutes = [
  {
    m: "POST", p: "/api/files",
    handler: async (req, res) => {
      const contentType = req.headers["content-type"] || "";
      if (!contentType.includes("multipart/form-data")) {
        return sendJson(res, 410, {
          ok: false,
          error: "/api/files 已停用直写模式；请通过 AI update_tool_files 更新文件，或上传含 tool.json 的 zip 自动部署",
        });
      }
      try {
        const { fields, files } = await parseMultipart(req, contentType);
        if (!passOk(fields, req.headers)) return sendJson(res, 403, { ok: false, error: "需要管理员密码", needAuth: true });
        if (fields.path) {
          return sendJson(res, 410, {
            ok: false,
            error: "/api/files 不再支持按 path 直写；请使用 AI update_tool_files 或上传含 tool.json 的 zip 自动部署",
          });
        }
        const f = files[0];
        if (!f) return sendJson(res, 400, { ok: false, error: "缺少 file" });
        if (!f.filename || !f.filename.toLowerCase().endsWith(".zip")) {
          return sendJson(res, 400, { ok: false, error: "需上传 .zip 包(zip 内含 tool.json/manifest.json 自动创建/更新工具)" });
        }
        const out = await zipToTool(f.data, f.filename, { confirm: fields.confirm === "1" || fields.confirm === "true" });
        return sendJson(res, out.code, out.body);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
    },
  },
];
