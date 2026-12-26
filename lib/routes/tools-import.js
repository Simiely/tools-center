// lib/routes/tools-import.js - 在线导入域路由（Git 仓库 / zip 链接，异步任务 + 进度轮询）
// v0.13.0 从 tools-files.js 拆出：与文件上传(/api/files)按职责分离，日志读取独立为 tools-logs.js。
// 本组挂 module:"import"（可关）；关闭后 /api/tools/import 与 /api/tools/import/status 均 404。
// 核心业务：zipToTool（纯 zip 零输入创建/覆盖工具，/api/files 与链接导入共用）。
import { sendJson, jsonBody, publicTool, requireAdmin } from "./helpers.js";
import { getTool } from "../core/registry.js";
import { passOk } from "../core/auth.js"; // 高危写面密码门(2026-08-06 审计加固)
import { importFromGit } from "../core/git.js"; // Git 仓库导入
import { deployFromZip } from "../core/deploy.js"; // 唯一部署事务内核(AI 接口共用)
import { downloadOutbound } from "../core/outbound-http.js"; // 统一出站 HTTP 安全边界
import { MAX_UPLOAD_BYTES } from "../core/upload.js";

/** 纯 zip 零输入兼容入口：实际实现已迁至 lib/core/deploy.js（zipToTool 与 AI deploy 共用同一事务内核） */
export function zipToTool(data, filename = "tool.zip", opts = {}) {
  return deployFromZip(data, filename, opts);
}

/**
 * 下载 URL（统一走 outbound-http）：私网拦截、DNS 全解析、固定 IP、逐跳重定向校验、
 * 拒绝 HTTPS→HTTP 降级、证书校验、响应大小/超时上限；支持 HTTPS_PROXY/HTTP_PROXY。
 * @param {string} url 目标地址
 * @param {number} timeoutMs 超时(毫秒)
 * @param {(receivedBytes:number)=>void} [onProgress] 收到数据回调(字节累计,进度 UI 用)
 */
async function downloadUrl(url, timeoutMs = 60000, onProgress = null) {
  const r = await downloadOutbound(url, {
    method: "GET", timeoutMs, maxBytes: MAX_UPLOAD_BYTES, maxRedirects: 3, onProgress,
  });
  return r.body;
}

/**
 * 解包 multipart 包裹的响应(个别代理/中间层会把下载内容包成 form-data,2026-08-06 实测遇到)。
 * 检测到 Content-Disposition: form-data + filename 时,提取 file 段内容;否则原样返回。
 */
function unwrapMultipart(buf) {
  const head = buf.subarray(0, Math.min(300, buf.length)).toString("utf8");
  if (head.includes("Content-Disposition: form-data") && head.includes("filename=")) {
    const sep = buf.indexOf(Buffer.from("\r\n\r\n"));
    const end = buf.indexOf(Buffer.from("\r\n------"));
    if (sep > 0) return end > sep ? buf.subarray(sep + 4, end) : buf.subarray(sep + 4);
  }
  return buf;
}

/** 从 URL 下载 zip 并自动创建/更新工具(供 /api/tools/import 填链接导入,2026-08-06) */
export async function importZipFromUrl(url, res) {
  try {
    const buf = unwrapMultipart(await downloadUrl(url));
    const name = (url.split("?")[0].split("/").pop() || "tool.zip");
    const out = await zipToTool(buf, name);
    return sendJson(res, out.code, out.body);
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: "下载失败: " + e.message });
  }
}

// ---- 导入异步任务(2026-08-06):下载/解压/启动可能耗时数十秒,前端轮询进度,避免干等 ----
const importTasks = new Map();
let importTaskSeq = 0;

/**
 * 创建 zip 链接导入异步任务,立即返回 taskId;后台执行 下载→解压创建→启动。
 * @param {string} url zip 下载链接
 * @returns {{id:string}} 任务句柄(可再 getImportTask 查询)
 */
export function createZipImportTask(url, opts = {}) {
  pruneImportTasks();
  const id = "imp-" + Date.now().toString(36) + "-" + (importTaskSeq++);
  const task = { id, status: "queued", message: "排队中", progress: 0, downloaded: 0, createdAt: Date.now() };
  importTasks.set(id, task);
  const name = (url.split("?")[0].split("/").pop() || "tool.zip");
  (async () => {
    try {
      task.status = "downloading";
      task.message = "正在下载 " + name + "…";
      task.progress = 5;
      const buf = unwrapMultipart(await downloadUrl(url, 180000, (n) => {
        task.downloaded = n;
        task.progress = Math.min(40, 5 + Math.log10(Math.max(1, n)) * 6); // 1B→5%,10KB→29%,1MB→41%,封顶 40%
      }));
      task.status = "extracting";
      task.message = "解压并创建工具…";
      task.progress = 55;
      const out = await zipToTool(buf, name, { confirm: !!opts.confirm });
      if (!out.body || !out.body.ok) {
        if (out.body && out.body.needConfirm) { task.result = out.body; throw new Error(out.body.error); }
        throw new Error(out.body?.error || "导入失败");
      }
      // deployFromZip 内部已等待健康检查/回滚，直接上报完成
      task.status = "done";
      task.message = "完成";
      task.progress = 100;
      task.result = { ok: true, created: out.body.created === true, tool: out.body.tool };
    } catch (e) {
      task.status = "error";
      task.message = e.message || "导入失败";
    } finally {
      task.finishedAt = Date.now();
    }
  })();
  return { id };
}

/** 查询导入任务状态(状态机:queued/downloading/extracting/starting/done/error) */
export function getImportTask(id) {
  const t = importTasks.get(id);
  if (!t) return null;
  return { id: t.id, status: t.status, message: t.message, progress: t.progress, downloaded: t.downloaded, createdAt: t.createdAt, finishedAt: t.finishedAt, result: t.result || undefined };
}

/** 清理超过 1 小时的已完成/失败任务(防内存膨胀)；zip 与 Git 任务统一清理 */
export function pruneImportTasks() {
  const cutoff = Date.now() - 3600000;
  for (const [k, t] of importTasks) if (t.finishedAt && t.finishedAt < cutoff) importTasks.delete(k);
  for (const [k, t] of gitImportTasks) if (t.finishedAt && t.finishedAt < cutoff) gitImportTasks.delete(k);
}

// ---- Git 仓库导入异步任务(与 zip 任务同模式;2026-08-06 从 tools-crud 迁入,统一 import 模块) ----
const gitImportTasks = new Map();
let gitTaskSeq = 0;
function createGitImportTask(url, id, branch) {
  pruneImportTasks();
  const taskId = "git-" + Date.now().toString(36) + "-" + (gitTaskSeq++);
  const task = { id: taskId, status: "cloning", message: "克隆仓库…", progress: 10, createdAt: Date.now() };
  gitImportTasks.set(taskId, task);
  (async () => {
    try {
      const r = await importFromGit(url, String(id || ""), {
        branch: branch || undefined,
        exists: (tid) => !!getTool(tid),
      });
      task.status = "starting";
      task.message = "启动工具…";
      task.progress = 70;
      // importFromGit 内部走统一部署事务（已扫描注册 + 健康检查/失败回滚）
      const t = r.tool || getTool(r.id);
      if (!t) throw new Error("工具未注册: " + r.id);
      task.status = "done";
      task.message = "完成";
      task.progress = 100;
      task.result = { ok: true, created: true, tool: publicTool(t) };
    } catch (e) {
      task.status = "error";
      task.message = e.message || "导入失败";
    } finally {
      task.finishedAt = Date.now();
    }
  })();
  return { id: taskId };
}
function getGitImportTask(id) {
  const t = gitImportTasks.get(id);
  if (!t) return null;
  return { id: t.id, status: t.status, message: t.message, progress: t.progress, createdAt: t.createdAt, finishedAt: t.finishedAt, result: t.result || undefined };
}

export const toolsImportRoutes = [
  // 在线导入(Git 仓库 / zip 链接,异步任务 + 进度轮询)
  {
    m: "POST", p: "/api/tools/import",
    handler: async (req, res) => {
      let b;
      try { b = await jsonBody(req); } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
      // 密码门(2026-08-06):设置密码后导入必须携带有效密码——导入即拉起进程,是最高危写面之一
      if (!passOk(b, req.headers)) return sendJson(res, 403, { ok: false, error: "需要管理员密码", needAuth: true });
      if (!b.url) return sendJson(res, 400, { ok: false, error: "缺少 url" });
      try {
        if (/\.zip($|\?)/i.test(String(b.url))) {
          const { id: taskId } = createZipImportTask(String(b.url), { confirm: !!b.confirm });
          return sendJson(res, 202, { ok: true, taskId });
        }
        const { id: taskId } = createGitImportTask(String(b.url), String(b.id || ""), String(b.branch || ""));
        return sendJson(res, 202, { ok: true, taskId });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
  {
    prefix: "/api/tools/import/status/",
    handler: (req, res, url) => {
      if (!requireAdmin(req, res)) return;
      const tid = decodeURIComponent(url.pathname.split("/").pop() || "");
      pruneImportTasks();
      const t = getImportTask(tid) || getGitImportTask(tid);
      if (!t) return sendJson(res, 404, { ok: false, error: "任务不存在或已过期" });
      return sendJson(res, 200, t);
    },
  },
];
