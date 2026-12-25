// lib/routes/webdav.js - WebDAV 域路由(云同步配置 + 备份上传/下载)
// v0.16.0:配置读取、保存、测试、上传/下载备份均要求管理员密码。
import path from "node:path";
import { sendJson, jsonBody, requireAdmin } from "./helpers.js";
import { loadSyncConfig, saveSyncConfig, testConnection } from "../core/webdav.js";
import * as backup from "../core/backup.js";

export const webdavRoutes = [
  {
    m: "GET", p: "/api/webdav",
    handler: (req, res) => {
      if (!requireAdmin(req, res)) return;
      const cfg = loadSyncConfig();
      return sendJson(res, 200, { ok: true, configured: !!cfg, url: cfg ? cfg.url : "" });
    },
  },
  {
    m: "POST", p: "/api/webdav",
    handler: async (req, res) => {
      try {
        const b = await jsonBody(req);
        if (!requireAdmin(req, res, b)) return;
        if (!b.url || !b.user || !b.pass) return sendJson(res, 400, { ok: false, error: "需要 url/user/pass" });
        saveSyncConfig({ url: String(b.url), user: String(b.user), pass: String(b.pass) });
        return sendJson(res, 200, { ok: true });
      } catch { return sendJson(res, 400, { ok: false, error: "JSON 解析失败" }); }
    },
  },
  {
    m: "POST", p: "/api/webdav/test",
    handler: async (req, res) => {
      try {
        if (!requireAdmin(req, res)) return;
        const cfg = loadSyncConfig();
        if (!cfg) return sendJson(res, 400, { ok: false, error: "未配置 WebDAV" });
        await testConnection(cfg.url, cfg.user, cfg.pass);
        return sendJson(res, 200, { ok: true });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    },
  },
  {
    m: "POST", p: "/api/webdav/upload",
    handler: async (req, res) => {
      try {
        let b = {};
        try { b = await jsonBody(req); } catch {}
        if (!requireAdmin(req, res, b)) return;
        const cfg = loadSyncConfig();
        if (!cfg) return sendJson(res, 400, { ok: false, error: "未配置 WebDAV" });
        const bl = backup.listBackups();
        const ts = b.backup && bl.includes(b.backup) ? b.backup : (bl.length ? bl[bl.length - 1] : null);
        if (!ts) { const nb = backup.localBackup(); return sendJson(res, 200, { ok: true, ...(await backup.webdavUpload(cfg, nb.dir)) }); }
        return sendJson(res, 200, { ok: true, ...(await backup.webdavUpload(cfg, path.join(backup.BACKUPS_ROOT, ts))) });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    },
  },
  {
    m: "POST", p: "/api/webdav/download",
    handler: async (req, res) => {
      try {
        const b = await jsonBody(req);
        if (!requireAdmin(req, res, b)) return;
        const cfg = loadSyncConfig();
        if (!cfg) return sendJson(res, 400, { ok: false, error: "未配置 WebDAV" });
        if (!b.ts) return sendJson(res, 400, { ok: false, error: "缺少 ts(云端备份时间戳)" });
        const dl = await backup.webdavDownload(cfg, String(b.ts));
        return sendJson(res, 200, { ok: true, ...dl });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    },
  },
];
