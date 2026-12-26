// lib/routes/backup.js - 备份域路由:数据级备份(/api/backup)+ 工具级备份(/api/tools/backup)
// v0.16.0:备份列表/下载含代码与数据,统一要求管理员密码(X-Admin-Pass 或 body.pass)。
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "../core/config.js";
import { sendJson, jsonBody, requireAdmin } from "./helpers.js";
import * as backup from "../core/backup.js";
import * as toolbackup from "../core/toolbackup.js";

export const backupRoutes = [
  // ---- API:数据级备份/恢复(工具存储数据 data/tools/*) ----
  {
    m: "POST", p: "/api/backup",
    handler: (req, res) => {
      if (!requireAdmin(req, res)) return;
      try { return sendJson(res, 200, { ok: true, ...backup.localBackup() }); } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    },
  },
  {
    m: "GET", p: "/api/backup",
    handler: (req, res) => {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, 200, { ok: true, backups: backup.listBackups() });
    },
  },
  {
    m: "POST", p: "/api/restore",
    handler: async (req, res) => {
      try {
        const b = await jsonBody(req);
        if (!requireAdmin(req, res, b)) return;
        if (!b.backup) return sendJson(res, 400, { ok: false, error: "缺少 backup(备份目录名)" });
        return sendJson(res, 200, { ok: true, ...(await backup.localRestore(b.backup)) });
      } catch (e) {
        return sendJson(res, e.status || 500, {
          ok: false, error: e.message,
          ...(e.rolledBack !== undefined ? { rolledBack: !!e.rolledBack } : {}),
          ...(e.rollbackHealthy !== undefined ? { rollbackHealthy: !!e.rollbackHealthy } : {}),
          ...(e.rollbackError ? { rollbackError: String(e.rollbackError) } : {}),
          ...(e.manualInterventionRequired ? { manualInterventionRequired: true } : {}),
        });
      }
    },
  },
  // ---- API:工具级备份/恢复(代码+数据全包 zip) ----
  {
    m: "POST", p: "/api/tools/backup",
    handler: (req, res) => {
      if (!requireAdmin(req, res)) return;
      try { return sendJson(res, 200, { ok: true, ...toolbackup.backupTools() }); }
      catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    },
  },
  {
    m: "GET", p: "/api/tools/backup",
    handler: (req, res) => {
      if (!requireAdmin(req, res)) return;
      try { return sendJson(res, 200, { ok: true, backups: toolbackup.listToolBackups() }); }
      catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    },
  },
  {
    m: "DELETE", p: "/api/tools/backup",
    handler: async (req, res) => {
      try {
        const b = await jsonBody(req);
        if (!requireAdmin(req, res, b)) return;
        if (!b.file) return sendJson(res, 400, { ok: false, error: "缺少 file(备份文件名)" });
        const r = toolbackup.deleteToolBackup(String(b.file));
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    },
  },
  {
    m: "POST", p: "/api/tools/backup/restore",
    handler: async (req, res) => {
      try {
        const b = await jsonBody(req);
        if (!requireAdmin(req, res, b)) return;
        if (!b.backup) return sendJson(res, 400, { ok: false, error: "缺少 backup(备份文件名)" });
        const r = await toolbackup.restoreFromZip(String(b.backup), b.tools);
        return sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        return sendJson(res, e.status || 400, {
          ok: false, error: e.message,
          rolledBack: !!e.rolledBack,
          ...(e.rollbackHealthy !== undefined ? { rollbackHealthy: !!e.rollbackHealthy } : {}),
          ...(e.rollbackError ? { rollbackError: String(e.rollbackError) } : {}),
          ...(e.manualInterventionRequired ? { manualInterventionRequired: true } : {}),
        });
      }
    },
  },
  {
    m: "GET", p: "/api/tools/backup/download",
    handler: (req, res, url) => {
      try {
        if (!requireAdmin(req, res)) return;
        const name = String(url.searchParams.get("file") || "");
        if (!name || !name.startsWith("tools-") || !name.endsWith(".zip")) return sendJson(res, 400, { ok: false, error: "非法备份文件名" });
        const f = path.join(DIRS.data, "backups", path.basename(name));
        if (!fs.existsSync(f)) return sendJson(res, 404, { ok: false, error: "备份不存在" });
        const buf = fs.readFileSync(f);
        res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="${name}"` });
        return res.end(buf);
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    },
  },
];
