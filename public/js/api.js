// public/js/api.js - API 封装层:所有 fetch 调用集中于此
// 统一错误处理:返回 { ok:false, error } 时抛 Error;成功返回 data
// v0.16.0:管理接口统一走 X-Admin-Pass 请求头;密码只缓存在内存(不写 localStorage/Cookie),刷新清空。
const $ = (id) => document.getElementById(id);

function toast(m) { const t = $("toast"); t.textContent = m; t.classList.add("show"); setTimeout(() => t.classList.remove("show"), 2400); }

let ADMIN_PASS = ""; // 仅内存缓存,绝不落盘/写 Cookie,防同源静态页借用

function clearAdminPass() { ADMIN_PASS = ""; }
function setAdminPassCache(p) { ADMIN_PASS = p ? String(p) : ""; }

/** GET JSON;失败返回 null */
async function getJSON(url) {
  try { return await (await fetch(url, { cache: "no-store" })).json(); } catch { return null; }
}

/** POST JSON;失败返回 { ok:false, error } */
async function postJSON(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}

/**
 * 已设置管理员密码时,返回密码(否则返回空串)。用于 import / 上传等仍走 body 的写操作。
 * 密码缓存在 ADMIN_PASS 内存变量:首次提示一次,后续复用,避免每次操作都弹窗。
 */
async function adminPassFor() {
  if (ADMIN_PASS) return ADMIN_PASS;
  try {
    const r = await fetch("/api/admin/pass", { cache: "no-store" });
    if (!r.ok) return "";
    const st = await r.json();
    if (!st || !st.set) return "";
  } catch { return ""; }
  const p = window.prompt("此操作需要管理员密码:");
  if (p === null) throw new Error("已取消(需要管理员密码)");
  ADMIN_PASS = p.trim();
  return ADMIN_PASS;
}

/** 统一管理 JSON 请求:带 X-Admin-Pass 头;403 需要密码且首次时清缓存重提示一次 */
async function adminJson(url, opts = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const pass = await adminPassFor();
    const headers = { ...(opts.headers || {}) };
    if (pass) headers["X-Admin-Pass"] = pass;
    let r, j;
    try {
      r = await fetch(url, { ...opts, headers });
      j = await r.json();
    } catch { throw new Error("网络请求失败"); }
    if (r.status === 403 && j && j.needAuth && attempt === 0) {
      clearAdminPass();
      const p = window.prompt((j.error || "需要管理员密码") + "\n请重新输入管理员密码:");
      if (p === null) throw new Error("已取消(需要管理员密码)");
      ADMIN_PASS = p.trim();
      continue;
    }
    return j;
  }
}

/** 删除工具(需密码) */
async function apiDeleteTool(id, pass) {
  const j = await (await fetch("/api/tools", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, pass }) })).json();
  if (!j.ok) throw new Error(j.error);
  if (pass) setAdminPassCache(pass);
  return j;
}

/** 重启工具(需密码) */
async function apiRestart(id) {
  const j = await adminJson("/api/tools/" + encodeURIComponent(id) + "/restart", { method: "POST" });
  if (!j.ok) throw new Error(j.error);
  return j;
}

/** 暂停/恢复工具(需密码;暂停 = 停止进程且不自动拉起) */
async function apiPause(id, paused) {
  const j = await adminJson("/api/tools/" + encodeURIComponent(id) + (paused ? "/pause" : "/resume"), { method: "POST" });
  if (!j.ok) throw new Error(j.error);
  return j;
}

/** 读取 app 型工具日志(需密码) */
const apiLogs = {
  get: (id) => adminJson("/api/logs/" + encodeURIComponent(id) + "?lines=200"),
};

/** 存储管理:磁盘残留清单 / 清理 / 恢复托管 */
const apiDisk = {
  list: () => adminJson("/api/admin/disk"),
  clean: async (dirs, pass) => {
    const j = await (await fetch("/api/admin/disk/clean", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dirs, pass }) })).json();
    if (!j.ok) throw new Error(j.error);
    return j;
  },
  restore: async (id) => {
    const j = await adminJson("/api/admin/disk/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
  cleanData: async (dir, pass) => {
    const j = await (await fetch("/api/admin/disk/clean-data", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dir, pass }) })).json();
    if (!j.ok) throw new Error(j.error);
    return j;
  },
};

/** 抓取目标站 favicon（管理员密码门；返回 { ok, icon }，抓不到 icon=null） */
const apiFavicon = {
  get: (url) => adminJson("/api/favicon?url=" + encodeURIComponent(url), { cache: "no-store" }),
};

/** 校验 manifest */
async function apiValidate(manifest) {
  return (await fetch("/api/tools/validate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest }) })).json();
}

/** 创建工具(app/link,需密码) */
async function apiCreate(spec) {
  const j = await adminJson("/api/tools", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(spec) });
  if (!j.ok) throw new Error(j.error);
  return j;
}

/** Git 导入工具 */
/** 导入工具(Git 仓库或 .zip 链接)。v0.11.4 起后端异步任务化:立即返回 taskId,轮询进度,完成返回 {ok,created,tool} */
let onImportProgress = null; // 进度回调(status/message/progress),由 UI 层设置
async function apiImport(url, branch, id, confirm) {
  // adminJson 自动携带 X-Admin-Pass 头，并在密码错误时清缓存重提示一次
  const j = await adminJson("/api/tools/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, branch: branch || undefined, id: id || undefined, ...(confirm ? { confirm: true } : {}) }),
  });
  if (!j.ok) throw new Error(j.error);
  if (!j.taskId) return j; // 兼容同步返回
  if (onImportProgress) onImportProgress({ status: "queued", message: "任务已创建", progress: 0 });
  const deadline = Date.now() + 6 * 60 * 1000; // 总超时 6 分钟
  for (;;) {
    await new Promise((r) => setTimeout(r, 1000));
    let s;
    try {
      s = await adminJson("/api/tools/import/status/" + j.taskId, { cache: "no-store" });
    } catch (e) {
      if (e && /已取消/.test(e.message || "")) throw e;
      continue;
    }
    if (onImportProgress) onImportProgress(s);
    if (s.status === "done") return s.result ? { ok: true, ...s.result } : { ok: true };
    if (s.status === "error") {
      // 降级保护:后端返回 needConfirm(版本回退) → 抛带标记的错误,UI 弹确认后可重试(confirm:true)
      if (s.result && s.result.needConfirm) {
        const err = new Error(s.result.error || "版本回退需确认");
        err.needConfirm = true;
        err.upgrade = s.result.upgrade;
        throw err;
      }
      throw new Error(s.message || "导入失败");
    }
    if (Date.now() > deadline) throw new Error("导入超时(超过 6 分钟),请检查网络/代理后重试");
  }
}

/** 零输入上传(2026-08-06):纯 zip 不带 path,后端从 zip 内 tool.json 自动创建/更新工具 */
async function apiUploadZipAuto(zip, confirm) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const fd = new FormData();
    fd.append("file", zip, zip.name);
    if (confirm) fd.append("confirm", "1");
    const pass = await adminPassFor();
    const headers = pass ? { "X-Admin-Pass": pass } : {};
    const r = await fetch("/api/files", { method: "POST", headers, body: fd });
    let j;
    try { j = await r.json(); } catch { throw new Error("上传响应解析失败"); }
    if (r.status === 403 && j && j.needAuth && attempt === 0) {
      clearAdminPass();
      const p = window.prompt((j.error || "需要管理员密码") + "\n请重新输入管理员密码:");
      if (p === null) throw new Error("已取消(需要管理员密码)");
      ADMIN_PASS = p.trim();
      continue;
    }
    if (!j.ok && !j.needConfirm) throw new Error(j.error); // needConfirm(版本回退)由调用方弹确认
    return j;
  }
}

/** 管理员密码:查询是否已设置 / 首次设置 / 修改(成功后同步内存缓存) */
const apiPass = {
  status: () => getJSON("/api/admin/pass"),
  set: async (pass) => {
    const j = await postJSON("/api/admin/pass", { pass });
    if (j && j.ok) setAdminPassCache(pass);
    return j;
  },
  change: async (oldPass, newPass) => {
    const j = await postJSON("/api/admin/pass/change", { oldPass, newPass });
    if (j && j.ok) setAdminPassCache(newPass);
    return j;
  },
};

/** 功能开关(v0.11.7):读取模块开关 / 保存(密码);v0.14.0 增加 PUBLIC_BASE_URL */
const apiSettings = {
  // 首页只需模块开关决定入口显隐,公开只读;完整配置走认证的 /api/admin/settings
  getPublic: () => getJSON("/api/public-config"),
  get: () => adminJson("/api/admin/settings"),
  save: async (modules, publicBaseUrl) => {
    const body = { modules };
    if (publicBaseUrl !== undefined) body.publicBaseUrl = publicBaseUrl;
    const j = await adminJson("/api/admin/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
};

/** AI 接口令牌管理(v0.14.0):列表 / 生成(明文只返回一次) / 吊销(需密码) */
const apiAi = {
  listTokens: () => adminJson("/api/admin/ai-tokens"),
  createToken: async (name, scope) => {
    const j = await adminJson("/api/admin/ai-tokens", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, scope }) });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
  revokeToken: async (id) => {
    const j = await adminJson("/api/admin/ai-tokens/revoke", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
};

/** 应用管理(v0.12.2):更新工具显示信息(名称/图标/分组/描述,需密码) */
const apiToolMeta = {
  update: async (id, patch) => {
    const j = await adminJson("/api/tools/meta", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, ...patch }) });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
};

/** 工具级备份:执行备份 / 列表 / 恢复所选工具 / 下载 zip(全部需密码) */
const apiToolBackup = {
  create: async () => {
    const j = await adminJson("/api/tools/backup", { method: "POST" });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
  list: () => adminJson("/api/tools/backup"),
  restore: async (backup, tools) => {
    const j = await adminJson("/api/tools/backup/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ backup, tools }) });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
  download: async (file) => {
    const url = "/api/tools/backup/download?file=" + encodeURIComponent(file);
    for (let attempt = 0; attempt < 2; attempt++) {
      const pass = await adminPassFor();
      const headers = pass ? { "X-Admin-Pass": pass } : {};
      const r = await fetch(url, { headers, cache: "no-store" });
      if (r.ok) {
        const blob = await r.blob();
        const a = document.createElement("a");
        const obj = URL.createObjectURL(blob);
        a.href = obj;
        a.download = file;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(obj), 5000);
        return;
      }
      let j = null;
      try { j = await r.json(); } catch {}
      if (r.status === 403 && j && j.needAuth && attempt === 0) {
        clearAdminPass();
        const p = window.prompt((j.error || "需要管理员密码") + "\n请重新输入管理员密码:");
        if (p === null) throw new Error("已取消(需要管理员密码)");
        ADMIN_PASS = p.trim();
        continue;
      }
      throw new Error((j && j.error) || "下载失败");
    }
  },
  del: async (file) => {
    const j = await adminJson("/api/tools/backup", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file }) });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
};

/** UI 排序偏好(2026-08-13):首页分组顺序 + 组内卡片顺序,拖动后自动保存(需密码,首次提示一次) */
const apiUiOrder = {
  get: () => getJSON("/api/ui-order"),
  save: async (order) => {
    const j = await adminJson("/api/ui-order", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ order }) });
    if (!j.ok) throw new Error(j.error);
    return j;
  },
};