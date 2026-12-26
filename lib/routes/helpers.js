// lib/routes/helpers.js - 路由共享工具(JSON 响应 / body 解析 / 工具视图 / 静态首页)
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "../core/config.js";
import { listTools, scanTools } from "../core/registry.js";
import * as manager from "../core/manager.js";
import { readBody } from "../core/upload.js";
import { publicTool } from "../core/tool-view.js";
import { passOk } from "../core/auth.js";

export { publicTool };

/** 管理接口统一密码门：接受 body.pass/adminPass 或 X-Admin-Pass 头；未设密码/auth 模块关闭时放行 */
export function requireAdmin(req, res, body) {
  if (passOk(body, req.headers)) return true;
  sendJson(res, 403, { ok: false, error: "需要管理员密码", needAuth: true });
  return false;
}

/** JSON 响应(统一 Content-Type/Cache-Control) */
export const sendJson = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };

/** 读取 JSON body(文本),解析失败抛错 */
export async function jsonBody(req) {
  const raw = (await readBody(req)).toString("utf8");
  return JSON.parse(raw || "{}");
}

/** 对外工具视图已移至 core/tool-view.js（此处 re-export 保持旧导入路径兼容） */

/** 工具目录扫描节流:距上次扫描 < 500ms 则跳过(避免前端轮询触发全量重扫) */
let lastScanAt = 0;
export function refreshTools() {
  const now = Date.now();
  if (now - lastScanAt > 500) {
    lastScanAt = now;
    scanTools();
    manager.sync().catch(() => {});
  }
}

/** 首页 HTML(缺失时给出提示) */
export function serveIndex(res) {
  const f = path.join(DIRS.public, "index.html");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  return res.end(fs.existsSync(f) ? fs.readFileSync(f) : "<h1>public/index.html 缺失</h1>");
}
