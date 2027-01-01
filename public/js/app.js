// public/js/app.js - 页面切换/模块开关/移动端底部导航/初始化
const PAGE_TITLES = {
  tools: "工具",
  ai: "AI 接口",
  storage: "应用管理",
  backup: "备份与恢复",
  caps: "能力与授权",
  modules: "功能开关",
  auth: "管理员密码",
};
const PAGE_SUBS = {
  ai: "仅外部 AI 通过 MCP / REST 接入，平台不内置 AI 模型与对话",
  storage: "程序 / 数据分列清理 · 应用信息编辑 · 操作前自动备份",
  backup: "工具备份 · WebDAV 云同步 · 平台数据备份",
  caps: "能力运行时状态 · ai.read 只读数据源 · browser 授权",
  modules: "7 个平台模块按需开启，保存后即时生效",
  auth: "管理员密码仅用于管理接口校验，与 AI 令牌相互独立",
};
const PAGE_MODULE = { ai: "ai", storage: "storage", backup: "backup", caps: "capabilities", auth: "auth" };
const DEFAULT_MODULES = {
  storage: true, backup: true, webdav: true, auth: true, capabilities: true, import: true, ai: true,
};

let currentPage = "tools";
let publicModules = { ...DEFAULT_MODULES };
let appliedModules = { ...DEFAULT_MODULES };
let savedModules = { ...DEFAULT_MODULES };
let publicBaseUrl = "";

/* ---------- 模块开关应用(隐藏入口/联动 WebDAV 卡片) ---------- */
function applyModulesFromServer(mods) {
  publicModules = { ...DEFAULT_MODULES, ...(mods || {}) };
  appliedModules = { ...publicModules };
  savedModules = { ...publicModules };
  applyModules();
}

function applyModules() {
  document.querySelectorAll(".nav-item[data-module], .tbar-item[data-module], .sheet-item[data-module]").forEach((el) => {
    el.hidden = !appliedModules[el.dataset.module];
  });
  const wdCard = $("webdavCard");
  if (wdCard) wdCard.hidden = !appliedModules.webdav;
  const grid = $("backupBottomGrid");
  if (grid) grid.classList.toggle("single", !appliedModules.webdav);
  const offNote = $("webdavOffNote");
  if (offNote) offNote.hidden = !!appliedModules.webdav;
  if (PAGE_MODULE[currentPage] && !appliedModules[PAGE_MODULE[currentPage]]) {
    currentPage = "tools";
    goPage("tools");
  }
}

async function loadPublicConfig() {
  try {
    const j = await apiSettings.getPublic();
    if (j && j.ok) {
      publicBaseUrl = j.publicBaseUrl || "";
      applyModulesFromServer(j.modules || {});
      return;
    }
  } catch {}
  applyModulesFromServer({});
}

async function loadVersion() {
  try {
    const j = await getJSON("/api/version");
    const v = j && (j.version || j.v) ? String(j.version || j.v) : "";
    if ($("footVer")) $("footVer").textContent = v ? "v" + v : "—";
  } catch {
    if ($("footVer")) $("footVer").textContent = "—";
  }
}

/* ---------- 页面标题/副标题 ---------- */
function updatePageMeta() {
  const titleEl = $("pageTitle"), subEl = $("pageSub");
  if (titleEl) titleEl.textContent = PAGE_TITLES[currentPage] || "工具";
  if (subEl) {
    if (currentPage === "tools") {
      const run = runningCount();
      subEl.textContent = tools.length
        ? `${tools.length} 个工具 · ${run} 个运行中 · 外部 AI 通过 MCP / REST 接入`
        : "外部 AI 通过 MCP / REST 接入";
    } else {
      subEl.textContent = PAGE_SUBS[currentPage] || "";
    }
  }
  const navCount = $("navToolCount");
  if (navCount) navCount.textContent = String(tools.length || 0);
}

/* ---------- 页面切换 ---------- */
function goPage(page) {
  if (!PAGE_TITLES[page]) page = "tools";
  if (PAGE_MODULE[page] && !appliedModules[PAGE_MODULE[page]]) {
    page = "tools";
  }
  currentPage = page;
  document.querySelectorAll(".page-view").forEach((v) => { v.hidden = v.id !== "page-" + page; });
  document.querySelectorAll(".nav-item").forEach((el) => {
    el.classList.toggle("on", el.dataset.page === page);
  });
  const tbarKey = ["caps", "modules", "auth"].includes(page) ? "more" : page;
  document.querySelectorAll(".tbar-item").forEach((el) => {
    el.classList.toggle("on", el.dataset.page === tbarKey);
  });
  closeSheet();
  updatePageMeta();
  try { window.scrollTo(0, 0); } catch {}
  loadPageData(page);
}

function refreshCurrentPage() {
  if (currentPage === "tools") {
    loadTools();
    loadPublicCapabilities();
  } else {
    loadPageData(currentPage);
  }
}

/* ---------- 移动端底部 TabBar 与更多面板 ---------- */
function openSheet() {
  const sheet = $("moreSheet"), mask = $("sheetMask");
  if (sheet) sheet.classList.add("open");
  if (mask) mask.classList.add("show");
}
function closeSheet() {
  const sheet = $("moreSheet"), mask = $("sheetMask");
  if (sheet) sheet.classList.remove("open");
  if (mask) mask.classList.remove("show");
}

/* ---------- 全局事件 ---------- */
(function bindAppEvents() {
  document.querySelectorAll(".nav-item, .sheet-item").forEach((el) => {
    el.addEventListener("click", () => {
      if (el.dataset.page) goPage(el.dataset.page);
    });
  });
  const tbar = $("mobileTbar");
  if (tbar) {
    tbar.addEventListener("click", (e) => {
      const btn = e.target.closest(".tbar-item");
      if (!btn) return;
      if (btn.dataset.page === "more") openSheet();
      else if (btn.dataset.page) goPage(btn.dataset.page);
    });
  }
  const sheetMask = $("sheetMask");
  if (sheetMask) sheetMask.addEventListener("click", closeSheet);
  const capPill = $("capPill");
  if (capPill) capPill.addEventListener("click", () => goPage("caps"));
  const refreshBtn = $("btnRefresh");
  if (refreshBtn) refreshBtn.addEventListener("click", () => {
    refreshBtn.disabled = true;
    refreshCurrentPage();
    setTimeout(() => { refreshBtn.disabled = false; }, 600);
  });
})();

/* ---------- 初始化 ---------- */
async function initApp() {
  await loadPublicConfig();
  loadVersion();
  goPage("tools");
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initApp);
else initApp();
