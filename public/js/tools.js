// public/js/tools.js - 工具首页:分组/筛选/卡片/概览、拖拽排序、工具详情、添加工具、删除工具
let tools = [];
let uiOrder = { groupOrder: [], toolOrder: {} };
let activeGroup = "all";
let activeCap = "";
let searchText = "";
let curDetailId = null;

// 公共能力状态(供首页概览、能力页、顶栏胶囊共用)
let publicCaps = [];
let aiReadSources = [];
let capsLoaded = false;

/* ---------- 工具状态/标签助手 ---------- */
function toolSt(t) { return (t && t.status) || {}; }

function capLabel(c) {
  if (c === "storage") return "💾 存储";
  if (c === "browser:read") return "🌐 浏览器只读";
  if (c === "browser:interact") return "🖱 浏览器交互";
  return c;
}
function capRawChip(c) {
  const ico = c === "storage" ? "💾" : String(c).startsWith("browser:") ? "🌐" : "⚙";
  return `<span class="cap-chip">${ico} ${esc(c)}</span>`;
}
function typeLabel(t) {
  return t.type === "app" ? "托管进程" : t.type === "static" ? "静态站点" : "外部跳转";
}
function typeTagShort(t) {
  return t.type === "app" ? "托管" : t.type === "static" ? "静态" : "链接";
}
function toolDot(t) {
  const st = toolSt(t);
  if (t.type === "app") {
    if (st.paused) return "warn";
    if (!t.valid || st.status === "error" || st.status === "invalid") return "bad";
    return st.status === "running" && (!st.health || st.health === "ok" || st.health === "unknown") ? "ok" : "warn";
  }
  if (t.type === "static") return t.valid ? "ok" : "bad";
  return t.valid ? "ok" : "warn";
}
function toolStatusText(t) {
  const st = toolSt(t);
  if (t.type === "app") {
    if (!t.valid || st.status === "invalid") return "无效配置";
    if (st.paused) return "已暂停";
    if (st.status === "error") return "错误";
    if (st.status === "running") return "运行中";
    if (st.status === "starting") return "启动中";
    if (st.status === "stopped") return "已停止";
    return st.status || "—";
  }
  if (t.type === "static") return t.valid ? "静态" : "无效";
  return t.valid ? "链接" : "无效链接";
}
function runningCount() {
  return tools.filter((t) => t.type === "app" && t.valid && !toolSt(t).paused && toolSt(t).status === "running").length;
}
function toolTargetUrl(t) {
  if (t.type === "link") return t.url || "";
  return "/tool/" + encodeURIComponent(t.id) + "/";
}
function openToolTarget(t) {
  const url = toolTargetUrl(t);
  if (!url) { toast("该工具没有可打开的地址", true); return; }
  if (t.type === "link") {
    let u;
    try { u = new URL(url, location.href); } catch { toast("链接地址无效", true); return; }
    if (u.protocol !== "http:" && u.protocol !== "https:") { toast("已拦截:仅允许 http/https 链接", true); return; }
  }
  window.open(url, "_blank", "noopener");
}

/* ---------- 排序偏好规整 ---------- */
function normalizeOrder(o) {
  const src = o && typeof o === "object" ? o : {};
  const go = Array.isArray(src.groupOrder) ? src.groupOrder.filter((x) => typeof x === "string") : [];
  const to = {};
  if (src.toolOrder && typeof src.toolOrder === "object") {
    for (const [g, ids] of Object.entries(src.toolOrder)) {
      if (Array.isArray(ids)) to[g] = ids.filter((x) => typeof x === "string");
    }
  }
  return { groupOrder: go, toolOrder: to };
}
function sortByOrder(list, orderIds) {
  const idx = new Map((orderIds || []).map((id, i) => [id, i]));
  return [...list].sort((a, b) => {
    const ia = idx.has(a.id) ? idx.get(a.id) : 1e9;
    const ib = idx.has(b.id) ? idx.get(b.id) : 1e9;
    return ia !== ib ? ia - ib : a.id.localeCompare(b.id);
  });
}

/* ---------- 筛选区 ---------- */
const DEFAULT_GROUP_ORDER = ["工具", "监控", "家居", "服务", "生活"];
function groupOrderAll() {
  const present = [...new Set(tools.map((t) => t.group || "工具"))];
  const saved = (uiOrder.groupOrder || []).filter((g) => present.includes(g));
  const base = saved.length ? saved : DEFAULT_GROUP_ORDER.filter((g) => present.includes(g));
  const rest = present.filter((g) => !base.includes(g));
  return [...base, ...rest];
}

function renderCapFilterOptions() {
  const sel = $("capFilter");
  if (!sel) return;
  const caps = [...new Set(tools.flatMap((t) => t.capabilities || []))].sort();
  if (activeCap && !caps.includes(activeCap)) activeCap = "";
  sel.innerHTML = `<option value="">全部能力</option>` +
    caps.map((c) => `<option value="${esc(c)}" ${activeCap === c ? "selected" : ""}>${esc(capLabel(c))}（${esc(c)}）</option>`).join("");
}

function renderGroupTabs() {
  const visibleGroups = groupOrderAll();
  const activeExists = activeGroup === "all" || visibleGroups.includes(activeGroup);
  if (!activeExists) activeGroup = "all";
  $("groupTabs").innerHTML =
    `<button class="tab ${activeGroup === "all" ? "on" : ""}" data-group-tab="all">全部<span class="tab-count">${tools.length}</span></button>` +
    visibleGroups.map((g) => {
      const count = tools.filter((t) => (t.group || "工具") === g).length;
      return `<button class="tab ${activeGroup === g ? "on" : ""}" data-group-tab="${esc(g)}">${esc(g)}<span class="tab-count">${count}</span></button>`;
    }).join("");
}

/* ---------- 工具卡片 ---------- */
function toolCardHtml(t) {
  const st = toolSt(t);
  const caps = (t.capabilities || []).map((c) => `<span class="cap-chip">${esc(capLabel(c))}</span>`).join("");
  const ctl = t.type === "app"
    ? `<button class="mini-btn" data-act="pause" data-id="${esc(t.id)}" title="${st.paused ? "恢复运行" : "暂停（停止自动运行）"}">${st.paused ? "▶" : "⏸"}</button>
       <button class="mini-btn" data-act="restart" data-id="${esc(t.id)}" title="重启">↻</button>`
    : "";
  return `<article class="tool-card" data-id="${esc(t.id)}">
    <div class="tool-top">
      <div class="tool-icon">${iconHtml(t.icon)}</div>
      <div class="tool-title">
        <h3>${esc(t.name || t.id)}</h3>
        <span class="tool-id">${esc(t.id)}</span>
      </div>
      <div class="card-actions">
        ${ctl}
        <button class="mini-btn" data-act="info" data-id="${esc(t.id)}" title="详情">ⓘ</button>
        <button class="mini-btn danger" data-act="delete" data-id="${esc(t.id)}" title="删除">🗑</button>
      </div>
    </div>
    <p class="tool-desc">${esc(t.desc || "")}</p>
    <div class="tool-meta">
      <span class="type-tag ${esc(t.type)}">${typeTagShort(t)}</span>
      ${caps}
      <span class="drag-handle" title="拖动排序">⋮⋮</span>
    </div>
    <div class="tool-foot">
      <span class="dot ${toolDot(t)}"></span><span>${esc(toolStatusText(t))}</span>
      ${t.owner === "ai" ? '<span class="ai-owner" title="由 AI 令牌创建">AI 创建</span>' : ""}
    </div>
  </article>`;
}

function renderToolCards() {
  const q = searchText.trim().toLowerCase();
  const filtered = tools.filter((t) => {
    if (activeGroup !== "all" && (t.group || "工具") !== activeGroup) return false;
    if (activeCap && !(t.capabilities || []).includes(activeCap)) return false;
    if (q) {
      const hay = `${t.name || ""} ${t.id} ${t.desc || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const box = $("toolGroups");
  if (!filtered.length) {
    box.innerHTML = `<div class="empty-state"><b>${tools.length ? "没有匹配的工具" : "还没有工具"}</b>${tools.length ? "调整分组/能力筛选或搜索关键词，或点击右上角「添加工具」。" : "点击右上角「添加工具」，通过 Git / zip / 外链或空白模板创建第一个工具。"}</div>`;
    return;
  }
  const groups = {};
  filtered.forEach((t) => {
    const g = t.group || "工具";
    (groups[g] = groups[g] || []).push(t);
  });
  const names = groupOrderAll().filter((g) => groups[g]);
  let html = names.map((g) => {
    const span = Math.min(groups[g].length, 3);
    const cards = sortByOrder(groups[g], uiOrder.toolOrder[g]);
    return `
    <section class="group-block span-${span}" data-group="${esc(g)}">
      <div class="group-head">
        <span class="group-handle" title="拖动排序分组">⋮⋮</span>
        <h2>${esc(g)}<span class="count">${groups[g].length}</span></h2>
      </div>
      <div class="tool-grid">${cards.map(toolCardHtml).join("")}</div>
    </section>`;
  }).join("");

  const showOverview = !q && activeGroup === "all" && !activeCap;
  if (showOverview) {
    html += `
    <section class="group-block span-2 platform-block" data-overview>
      <div class="group-head">
        <span class="group-handle" style="visibility:hidden" aria-hidden="true">⋮⋮</span>
        <h2>平台概览</h2>
      </div>
      <div class="overview-card">
        <button class="overview-item" data-overview-page="caps">
          <span class="ov-label">能力运行时</span>
          <span class="ov-value"><span class="dot ok" id="ovCapsDot"></span><span id="ovCapsValue">storage · —</span></span>
          <span class="ov-sub">按需启动 · 空闲 600s 回收</span>
        </button>
        <button class="overview-item" data-overview-page="ai">
          <span class="ov-label">AI 接口</span>
          <span class="ov-value">MCP /mcp</span>
          <span class="ov-sub"><span id="ovTokens">令牌管理</span> · REST /api/ai</span>
        </button>
        <button class="overview-item" data-overview-page="backup">
          <span class="ov-label">备份与恢复</span>
          <span class="ov-value" id="ovBackups">备份与恢复</span>
          <span class="ov-sub" id="ovBackupSub">WebDAV 云同步</span>
        </button>
      </div>
    </section>`;
  }
  box.innerHTML = html;
  bindDnd();
  refreshOverview();
}

/* ---------- 拖拽排序(SortableJS) ---------- */
let _saveOrderTimer = null;
const sortables = [];
function bindDnd() {
  for (const s of sortables) { try { s.destroy(); } catch {} }
  sortables.length = 0;
  if (typeof Sortable === "undefined") return;
  const mainEl = $("toolGroups");
  if (!mainEl) return;
  sortables.push(Sortable.create(mainEl, {
    draggable: ".group-block",
    handle: ".group-handle",
    filter: ".platform-block",
    animation: 100,
    ghostClass: "s-ghost",
    chosenClass: "s-chosen",
    forceFallback: true,
    fallbackClass: "s-fallback",
    fallbackOnBody: true,
    onEnd: () => {
      const groups = [...mainEl.querySelectorAll(":scope > .group-block[data-group]")].map((s) => s.dataset.group);
      if (!groups.length) return;
      uiOrder.groupOrder = groups;
      saveUiOrderDebounced();
      renderGroupTabs();
    },
  }));
  mainEl.querySelectorAll(".tool-grid").forEach((grid) => {
    sortables.push(Sortable.create(grid, {
      draggable: ".tool-card",
      group: "tools",
      animation: 100,
      ghostClass: "s-ghost",
      chosenClass: "s-chosen",
      forceFallback: true,
      fallbackClass: "s-fallback",
      fallbackOnBody: true,
      onUpdate: (evt) => {
        const group = evt.to.closest(".group-block").dataset.group;
        syncToolOrder(group);
        saveUiOrderDebounced();
      },
      onAdd: async (evt) => {
        const id = evt.item.dataset.id;
        const toGroup = evt.to.closest(".group-block").dataset.group;
        const fromGroup = evt.from.closest(".group-block").dataset.group;
        try {
          await apiToolMeta.update(id, { group: toGroup });
        } catch (err) {
          toast("移动失败：" + err.message, true);
          await loadTools();
          return;
        }
        const memTool = tools.find((x) => x.id === id);
        if (memTool) memTool.group = toGroup;
        if (fromGroup) syncToolOrder(fromGroup);
        syncToolOrder(toGroup);
        saveUiOrderNow();
        renderGroupTabs();
        renderCapFilterOptions();
        updatePageMeta();
      },
    }));
  });
}
function syncToolOrder(group) {
  const grid = document.querySelector(`#toolGroups .group-block[data-group="${CSS.escape(group)}"] .tool-grid`);
  if (!grid) return;
  const ids = [...grid.querySelectorAll(":scope > .tool-card")].map((c) => c.dataset.id);
  if (ids.length) uiOrder.toolOrder[group] = ids;
  else delete uiOrder.toolOrder[group];
}
function saveUiOrderDebounced() {
  clearTimeout(_saveOrderTimer);
  _saveOrderTimer = setTimeout(saveUiOrderNow, 500);
}
function saveUiOrderNow() {
  clearTimeout(_saveOrderTimer);
  apiUiOrder.save(uiOrder).catch((e) => toast("顺序保存失败：" + e.message, true));
}

/* ---------- 工具数据加载 ---------- */
async function loadTools() {
  try {
    const [j, oj] = await Promise.all([getJSON("/api/tools"), apiUiOrder.get()]);
    if (!j || !j.ok) throw new Error((j && j.error) || "工具列表加载失败");
    tools = (j.tools || []).filter((t) => !t.hidden);
    if (oj && oj.ok && oj.order) uiOrder = normalizeOrder(oj.order);
    renderCapFilterOptions();
    renderGroupTabs();
    renderToolCards();
    updatePageMeta();
  } catch (e) {
    $("toolGroups").innerHTML = `<div class="empty-state"><b>加载失败</b>${esc(e.message || "请检查平台服务是否正常")}</div>`;
  }
}

/** 拉取公共能力状态(能力页、首页概览、顶栏胶囊共用) */
async function loadPublicCapabilities() {
  try {
    const j = await apiCaps.get();
    if (j && j.ok) {
      publicCaps = Array.isArray(j.capabilities) ? j.capabilities : [];
      aiReadSources = Array.isArray(j.aiReadSources) ? j.aiReadSources : [];
    } else {
      publicCaps = [];
      aiReadSources = [];
    }
  } catch {
    publicCaps = [];
    aiReadSources = [];
  }
  capsLoaded = true;
  refreshCapPill();
  refreshOverview();
  return publicCaps;
}

function refreshCapPill() {
  const el = $("capPill");
  if (!el) return;
  const cp = publicCaps[0];
  if (!cp) { el.textContent = "能力 —"; el.className = "cap-pill"; return; }
  const st = cp.status || "idle";
  const errCount = publicCaps.filter((c) => c.status === "error").length;
  el.textContent = errCount ? `能力 ${errCount} 异常` : `能力 ${cp.name || "storage"} · ${st}`;
  el.className = "cap-pill " + (errCount ? "err" : st === "running" || st === "on" ? "ok" : "idle");
}

/* ---------- 首页概览联动 ---------- */
async function refreshOverview() {
  // 能力
  const cp = publicCaps.find((c) => c.name === "storage") || publicCaps[0];
  const cv = $("ovCapsValue"), cd = $("ovCapsDot");
  if (cv) {
    cv.textContent = cp ? `${cp.name || "storage"} · ${cp.status || "idle"}` : (capsLoaded ? "未启用" : "加载中…");
    if (cd) cd.className = "dot " + (!cp ? "warn" : cp.status === "error" ? "bad" : cp.status === "idle" ? "warn" : "ok");
  }
  const tokEl = $("ovTokens"), bkEl = $("ovBackups"), bkSub = $("ovBackupSub");
  if (!tokEl && !bkEl) return;
  // 只有未设密码或已缓存密码时才静默读取管理接口,避免首页自动弹密码框
  const [tj, bj] = await Promise.all([
    tokEl ? peekAdminJson("/api/admin/ai-tokens") : null,
    bkEl ? peekAdminJson("/api/tools/backup") : null,
  ]);
  if (tokEl && tj && tj.ok) {
    const arr = tj.tokens || [];
    const active = arr.filter((t) => !t.revokedAt).length;
    tokEl.textContent = arr.length ? `${active}/${arr.length} 把令牌启用` : "尚未生成令牌";
  }
  if (bkEl && bj && bj.ok) {
    const arr = [...(bj.backups || [])].sort((a, b) => backupSortKey(b.ts || b.file).localeCompare(backupSortKey(a.ts || a.file)));
    bkEl.textContent = arr.length ? `${arr.length} 份工具备份` : "暂无工具备份";
    if (bkSub) bkSub.textContent = arr.length ? `最近 ${fmtBackupTs(arr[0].ts || arr[0].file)}` : "WebDAV 云同步";
  }
}

/* ---------- 卡片操作 ---------- */
async function pauseToggle(id) {
  const t = tools.find((x) => x.id === id);
  if (!t) return;
  const paused = !!toolSt(t).paused;
  try {
    await apiPause(id, !paused);
    toast(paused ? "已恢复运行" : "已暂停（不再自动运行）");
    await loadTools();
    if (curDetailId === id || document.querySelector("#modalBox #detPause")) {
      const fresh = tools.find((x) => x.id === id);
      if (fresh && $("modalMask").classList.contains("show") && $("detLog")) openDetail(fresh);
    }
  } catch (e) { toast(e.message, true); }
}

async function restartTool(id) {
  const t = tools.find((x) => x.id === id);
  if (!t) return;
  try {
    await apiRestart(id);
    toast(`已重启：${t.name || id}`);
    await loadTools();
    if ($("modalMask").classList.contains("show") && $("detLog")) {
      const fresh = tools.find((x) => x.id === id);
      if (fresh) openDetail(fresh);
    }
  } catch (e) { toast(e.message, true); }
}

async function isAdminPassSet() {
  try {
    const st = await apiPass.status();
    return !!(st && st.set);
  } catch { return false; }
}

async function deleteToolFlow(t) {
  let ghost = false, needPass = false;
  try {
    const [probe, pst] = await Promise.all([
      getJSON("/api/tools/" + encodeURIComponent(t.id)),
      apiPass.status().catch(() => null),
    ]);
    ghost = !(probe && probe.ok && probe.tool);
    needPass = !!(pst && pst.set);
  } catch { ghost = true; }
  const desc = ghost
    ? `该工具已不存在（残留卡片），删除仅清理前端记录，不影响数据。<br><br>确认清理 <b>${esc(t.name || t.id)}</b>？`
    : `删除前会自动备份到 <code>data/backups</code>，然后移除 <b>${esc(t.name || t.id)}</b>（${esc(t.id)}）的程序与配置。`;
  const res = await confirmDialog({
    title: "删除工具 · " + (t.name || t.id),
    desc,
    confirmText: "确认删除",
    danger: true,
    needPass,
  });
  if (!res.ok) return;
  try {
    const j = await apiDeleteTool(t.id, res.pass || "");
    if (ghost) toast("已清理残留卡片");
    else if (j.dirKept) toast("已解除托管（挂载目录保留）");
    else toast(`已删除：${t.name || t.id}`);
    if (j.backup && j.backup.file) toast(`已自动备份：${j.backup.file}`);
  } catch (e) { toast(e.message, true); }
  await loadTools();
  if (typeof currentPage !== "undefined" && currentPage === "storage" && typeof loadStoragePage === "function") loadStoragePage();
}

/* ---------- 工具详情弹层 ---------- */
function detailHtml(t, logsHtml, loadingLogs) {
  const st = toolSt(t);
  const isApp = t.type === "app";
  const dot = toolDot(t);
  const statusLine = `${esc(toolStatusText(t))}${st.health ? ` · ${esc(st.health)}` : ""}${isApp && st.status === "running" ? ` · :${esc(t.port ?? "—")}` : ""}`;
  const portUrl = isApp ? String(t.port ?? "—") : t.type === "static" ? "静态托管（无进程）" : (t.url || "—");
  const caps = (t.capabilities || []).map((c) => `<span class="cap-chip">${esc(capLabel(c))}</span>`).join("") || '<span class="muted">—</span>';
  const errText = t.error || st.error || "";
  const openLabel = t.type === "link" ? "打开链接" : t.type === "static" ? "打开页面" : "打开界面";
  const logContent = loadingLogs
    ? '<span class="log-empty">正在读取日志…</span>'
    : logsHtml;
  return `
    <div class="modal-head">
      <div class="detail-title">
        <span class="detail-icon">${iconHtml(t.icon)}</span>
        <div><h3>${esc(t.name || t.id)}</h3><span class="muted">${esc(t.id)}</span></div>
      </div>
      <button class="icon-btn" data-close title="关闭">✕</button>
    </div>
    <div class="modal-body">
      <div class="detail-grid">
        <div><span class="k">类型</span><span class="v">${typeLabel(t)}${t.owner === "ai" ? " · AI 创建" : ""}</span></div>
        <div><span class="k">端口 / URL</span><span class="v">${esc(portUrl)}</span></div>
        <div><span class="k">状态</span><span class="v"><span class="dot ${dot}"></span>${statusLine}</span></div>
        <div><span class="k">能力</span><span class="v">${caps}</span></div>
        <div class="wide"><span class="k">描述</span><span class="v">${esc(t.desc || "—")}</span></div>
        <div class="wide"><span class="k">错误</span><span class="v ${errText ? "muted" : "muted"}">${errText ? esc(errText) : "—"}</span></div>
      </div>
      <div class="log-head"><span>进程日志（最近 200 行）</span><button class="btn sm" id="detLogRefresh">刷新日志</button></div>
      <pre class="log-box" id="detLog">${logContent}</pre>
    </div>
    <div class="modal-foot detail-foot">
      <button class="btn" data-close>关闭</button>
      <div class="foot-actions">
        ${isApp ? `<button class="btn" id="detPause">${st.paused ? "恢复" : "暂停"}</button>` : ""}
        ${isApp && !st.paused ? '<button class="btn" id="detRestart">重启</button>' : ""}
        <button class="btn primary" id="detOpen">${openLabel}</button>
      </div>
    </div>`;
}

function fillDetailLogs(t, logsHtml) {
  if (curDetailId !== t.id) return;
  const box = $("detLog");
  if (box) {
    box.innerHTML = logsHtml;
    box.scrollTop = box.scrollHeight;
  }
}

function openDetail(t) {
  curDetailId = t.id;
  const isApp = t.type === "app";
  const staticNoLogs = t.type === "static" ? '<span class="log-empty">静态站点无进程日志</span>' : '<span class="log-empty">链接型无日志</span>';
  openModal(detailHtml(t, isApp ? "" : staticNoLogs, isApp), "", {
    onClose: () => { curDetailId = null; },
  });
  $("detLogRefresh").onclick = () => loadDetailLogs(t);
  if ($("detPause")) $("detPause").onclick = () => pauseToggle(t.id);
  if ($("detRestart")) $("detRestart").onclick = () => restartTool(t.id);
  $("detOpen").onclick = () => openToolTarget(t);
  if (isApp) loadDetailLogs(t);
}

async function loadDetailLogs(t) {
  if (t.type !== "app") return;
  const box = $("detLog");
  if (box) { box.innerHTML = '<span class="log-empty">正在读取日志…</span>'; }
  try {
    const j = await apiLogs.get(t.id);
    if (curDetailId !== t.id) return;
    if (!j || !j.ok) {
      fillDetailLogs(t, `<span class="log-empty">${esc((j && j.error) || "日志获取失败")}</span>`);
      return;
    }
    const lines = Array.isArray(j.lines) ? j.lines : [];
    fillDetailLogs(t, lines.length ? esc(lines.join("\n")) : '<span class="log-empty">（暂无日志）</span>');
  } catch (e) {
    if (curDetailId === t.id) fillDetailLogs(t, `<span class="log-empty">${esc(e.message || "日志获取失败")}</span>`);
  }
}

/* ---------- 添加工具弹层 ---------- */
let addAdvOpen = false;
let addSelZip = null;
let addBusy = false;
let addImportTimer = null;

const GIT_URL_RE = /github\.com|github\.cn|gitlab|gitee|gitcode|bitbucket|codeberg|sourceforge|\.git(\/|$)/i;
function detectAddMode(text) {
  const t = (text || "").trim();
  if (!t) return { mode: "app", label: "托管进程", hint: "留空地址：命名创建空白模板，或拖入 zip 自动创建" };
  if (/^https?:\/\//i.test(t)) {
    if (/\.zip($|\?)/i.test(t)) return { mode: "zip", label: "zip 链接", hint: "将下载 zip 并从 tool.json 自动创建/更新" };
    if (GIT_URL_RE.test(t)) return { mode: "git", label: "Git 导入", hint: "将克隆仓库并自动托管运行" };
    return { mode: "link", label: "外部跳转", hint: "将创建跳转卡片（不托管进程）" };
  }
  return { mode: "app", label: "空白模板", hint: "将创建空白模板（可拖入 zip 覆盖代码）" };
}

function openAddModal() {
  addAdvOpen = false; addSelZip = null; addBusy = false;
  const importOn = !!(typeof appliedModules !== "undefined" && appliedModules.import);
  openModal(`
    <div class="modal-head">
      <div><h3>添加工具</h3><div class="modal-sub">单一输入自动识别：Git 仓库 / zip 链接 / 外链 / 托管 app</div></div>
      <button class="icon-btn" data-close title="关闭">✕</button>
    </div>
    <div class="modal-body">
      <label class="field">
        <span>名称</span>
        <input id="addName" placeholder="例如：我的页面" autocomplete="off">
      </label>
      <label class="field">
        <span>地址（Git 仓库 / zip 链接 / 外链；留空则创建空白托管 app）</span>
        <input id="addInput" placeholder="https://github.com/user/repo 或 https://example.com/page.zip" spellcheck="false">
      </label>
      <div class="detect-line" id="addDetect"></div>
      <label class="field" id="addBranchRow" hidden>
        <span>分支</span>
        <input id="addBranch" placeholder="默认分支，可留空" spellcheck="false">
      </label>
      <div class="zip-box" id="addZipBox" ${importOn ? "" : "hidden"}>
        <input type="file" id="addZipFile" accept=".zip" hidden>
        <div class="zip-text"><b>拖入或选择 zip 包</b><span>包含 tool.json，可自动创建 / 覆盖更新工具</span></div>
        <button type="button" class="btn" id="addPickZip">选择 zip</button>
        <span class="zip-info" id="addZipInfo">未选择文件</span>
      </div>
      ${importOn ? "" : '<div class="inline-note">在线导入与 zip 上传已关闭（功能开关 → import 可开启）；仍可创建外链或空白 app。</div>'}
      <div class="import-bar" id="addImportBar" hidden>
        <div class="import-top"><span id="addImportMsg">正在导入…</span><span id="addImportPct">0%</span></div>
        <div class="bar"><i id="addImportFill"></i></div>
      </div>
      <button type="button" class="adv-toggle" id="addAdvToggle">▸ 高级设置</button>
      <div class="adv-fields" id="addAdvFields" hidden>
        <label class="field"><span>ID（留空自动生成）</span><input id="addId" placeholder="小写字母、数字、-"></label>
        <label class="field"><span>分组</span><input id="addGroup" value="工具"></label>
        <label class="field"><span>图标</span><input id="addIcon" value="🔧" maxlength="8" placeholder="emoji 或图标 URL"></label>
        <label class="field"><span>端口（仅 app）</span><input id="addPort" placeholder="例如 8120" inputmode="numeric"></label>
        <label class="field full"><span>描述</span><input id="addDesc" placeholder="一句话描述"></label>
        <label class="field full"><span>启动命令（仅 app，JSON 数组）</span><input id="addCmd" placeholder='["python3","server.py"]' spellcheck="false"></label>
        <label class="field full"><span>健康检查路径（仅 app）</span><input id="addHealth" placeholder="/health" spellcheck="false"></label>
      </div>
      <label class="field">
        <span>预览（提交配置）</span>
        <pre class="json-preview" id="addPreview"></pre>
      </label>
      <div class="validate-row">
        <button type="button" class="btn sm" id="addValidate">校验配置</button>
        <span id="addValidateResult" hidden></span>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="addSave">保存并启用 <span class="btn-hint">(自动识别输入)</span></button>
    </div>`, "wide", {
    onClose: () => {
      if (addImportTimer) { clearInterval(addImportTimer); addImportTimer = null; }
      addBusy = false;
    },
  });

  const updatePreview = () => {
    const inputVal = $("addInput").value.trim();
    const det = detectAddMode(inputVal);
    const s = collectAddSpec();
    $("addPreview").textContent = JSON.stringify(s, null, 2);
  };
  const renderDetect = () => {
    const det = detectAddMode($("addInput").value);
    const d = $("addDetect");
    d.className = "detect-line " + det.mode;
    d.innerHTML = `<span class="detect-tag">${esc(det.label)}</span><span>${esc(det.hint)}</span>`;
    $("addBranchRow").hidden = det.mode !== "git";
    $("addValidateResult").hidden = true;
    updatePreview();
  };
  ["addName", "addInput", "addBranch", "addId", "addGroup", "addIcon", "addDesc", "addCmd", "addPort", "addHealth"].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener("input", () => { if (id === "addInput") renderDetect(); else updatePreview(); });
  });
  $("addAdvToggle").onclick = () => {
    addAdvOpen = !addAdvOpen;
    $("addAdvFields").hidden = !addAdvOpen;
    $("addAdvToggle").textContent = (addAdvOpen ? "▾" : "▸") + " 高级设置";
  };
  const setZip = (file) => {
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) { toast("请选择 .zip 文件", true); return; }
    addSelZip = file;
    $("addZipInfo").textContent = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
  };
  $("addPickZip").onclick = () => { $("addZipFile").value = ""; $("addZipFile").click(); };
  $("addZipFile").onchange = () => setZip($("addZipFile").files[0]);
  const zipBox = $("addZipBox");
  zipBox.addEventListener("dragover", (e) => { e.preventDefault(); zipBox.classList.add("drag-over"); });
  zipBox.addEventListener("dragleave", () => zipBox.classList.remove("drag-over"));
  zipBox.addEventListener("drop", (e) => {
    e.preventDefault(); zipBox.classList.remove("drag-over");
    setZip(e.dataTransfer.files && e.dataTransfer.files[0]);
  });
  $("addValidate").onclick = validateAddConfig;
  $("addSave").onclick = saveAdd;
  renderDetect();
}

function collectAddSpec() {
  const inputVal = ($("addInput") ? $("addInput").value : "").trim();
  const det = detectAddMode(inputVal);
  const spec = { name: ($("addName") ? $("addName").value : "").trim() };
  if (["zip", "git", "link"].includes(det.mode) && inputVal) spec.url = inputVal;
  if (det.mode === "git" && $("addBranch") && $("addBranch").value.trim()) spec.branch = $("addBranch").value.trim();
  const id = $("addId") ? $("addId").value.trim() : "";
  const desc = $("addDesc") ? $("addDesc").value.trim() : "";
  const group = $("addGroup") ? $("addGroup").value.trim() : "";
  const icon = $("addIcon") ? $("addIcon").value.trim() : "";
  const cmd = $("addCmd") ? $("addCmd").value.trim() : "";
  const port = $("addPort") ? $("addPort").value.trim() : "";
  const health = $("addHealth") ? $("addHealth").value.trim() : "";
  if (id) spec.id = id;
  if (desc) spec.desc = desc;
  if (group && group !== "工具") spec.group = group;
  if (icon && icon !== "🔧") spec.icon = icon;
  if (det.mode === "app") {
    if (cmd) { try { const c = JSON.parse(cmd); if (Array.isArray(c)) spec.cmd = c; } catch {} }
    if (port) spec.port = Number(port);
    if (health) spec.health = health;
  }
  return spec;
}
function updateAddImportBar(s) {
  const msg = $("addImportMsg"), pct = $("addImportPct"), fill = $("addImportFill");
  if (!msg || !s) return;
  if (s.message) msg.textContent = s.message;
  const p = typeof s.progress === "number" ? Math.max(0, Math.min(100, Math.round(s.progress))) : null;
  if (p !== null) { pct.textContent = p + "%"; fill.style.width = p + "%"; }
}

function upgradeToast(j, createdText, updatedText) {
  if (j.created) return createdText;
  const u = j.upgrade;
  if (!u || u.direction === "unknown") return updatedText;
  if (u.direction === "up") return `已升级 ${u.from || "?"} → ${u.to || "?"}`;
  if (u.direction === "down") return `已回退 ${u.from || "?"} → ${u.to || "?"}（旧版覆盖了新版）`;
  return `已覆盖（同版本 ${u.to || ""}）`;
}
function confirmDowngrade(upgrade) {
  const from = upgrade && upgrade.from ? upgrade.from : "?";
  const to = upgrade && upgrade.to ? upgrade.to : "?";
  return window.confirm(`检测到版本回退\n\n将用 ${to} 覆盖当前版本 ${from}，确定继续吗？`);
}

async function validateAddConfig() {
  const spec = collectAddSpec();
  const det = detectAddMode($("addInput") ? $("addInput").value : "");
  if (det.mode === "git" || det.mode === "zip") { toast("Git / zip 导入无需校验配置"); return; }
  const cmdVal = $("addCmd") ? $("addCmd").value.trim() : "";
  if (cmdVal) {
    let c;
    try { c = JSON.parse(cmdVal); } catch { showValidateResult(false, "启动命令需为 JSON 数组，例如 [\"python3\",\"server.py\"]"); return; }
    if (!Array.isArray(c)) { showValidateResult(false, "启动命令需为 JSON 数组，例如 [\"python3\",\"server.py\"]"); return; }
    spec.cmd = c;
  }
  if (det.mode === "link") { spec.type = "link"; }
  else { spec.type = "app"; }
  try {
    const j = await apiValidate(spec);
    if (j && j.ok) {
      const n = j.normalized || {};
      const caps = n.capabilities && n.capabilities.length ? ` · 能力 ${n.capabilities.join("/")}` : "";
      const runtime = n.runtime ? ` · ${n.runtime}` : "";
      showValidateResult(true, `配置有效 · ${n.type || spec.type}${n.port ? " · :" + n.port : ""}${caps}${runtime}`);
    } else {
      showValidateResult(false, (j && j.errors && j.errors.length ? j.errors.join("; ") : "配置无效"));
    }
  } catch (e) { showValidateResult(false, "校验失败：" + e.message); }
}
function showValidateResult(ok, text) {
  const el = $("addValidateResult");
  if (!el) { toast(text, !ok); return; }
  el.hidden = false;
  el.className = ok ? "ok" : "bad";
  el.textContent = (ok ? "✓ " : "✕ ") + text;
}

async function saveAdd() {
  if (addBusy) return;
  const inputVal = $("addInput").value.trim();
  const det = detectAddMode(inputVal);
  const mode = det.mode;
  const name = $("addName").value.trim();
  const importOn = !!(typeof appliedModules !== "undefined" && appliedModules.import);

  // ① 拖入/选择 zip 优先
  if (addSelZip) {
    if (!importOn) { toast("zip 上传已关闭（功能开关 → import 可开启）", true); return; }
    addBusy = true;
    const saveBtn = $("addSave"); if (saveBtn) saveBtn.disabled = true;
    const bar = $("addImportBar");
    bar.hidden = false; bar.classList.remove("err");
    $("addImportFill").style.width = "6%"; $("addImportPct").textContent = "…";
    $("addImportMsg").textContent = "正在上传 zip 并部署…";
    let pct = 6;
    if (addImportTimer) clearInterval(addImportTimer);
    addImportTimer = setInterval(() => {
      pct = Math.min(90, pct + 5);
      $("addImportFill").style.width = pct + "%"; $("addImportPct").textContent = pct + "%";
    }, 260);
    try {
      let j = await apiUploadZipAuto(addSelZip);
      if (j.needConfirm) {
        if (addImportTimer) { clearInterval(addImportTimer); addImportTimer = null; }
        if (!confirmDowngrade(j.upgrade)) { toast("已取消导入"); return; }
        j = await apiUploadZipAuto(addSelZip, true);
      }
      if (addImportTimer) { clearInterval(addImportTimer); addImportTimer = null; }
      $("addImportFill").style.width = "100%"; $("addImportPct").textContent = "100%";
      $("addImportMsg").textContent = "导入完成";
      closeModal();
      toast(upgradeToast(j, "已从 zip 自动创建", "已用 zip 覆盖更新"));
      await loadTools();
      if (typeof currentPage !== "undefined" && currentPage === "storage" && typeof loadStoragePage === "function") loadStoragePage();
    } catch (e) {
      if (addImportTimer) { clearInterval(addImportTimer); addImportTimer = null; }
      bar.classList.add("err");
      $("addImportMsg").textContent = e.message || "上传失败";
      $("addImportPct").textContent = "失败";
      toast(e.message || "上传失败", true);
    } finally {
      addBusy = false;
      if (saveBtn) saveBtn.disabled = false;
    }
    return;
  }

  // ② 在线导入受 import 模块控制
  if ((mode === "zip" || mode === "git") && !importOn) {
    toast("在线导入已关闭（功能开关 → import 可开启）", true);
    return;
  }

  // ③ 在线导入 zip 链接 / Git 仓库
  if (mode === "zip" || mode === "git") {
    if (!/^https?:\/\//.test(inputVal)) { toast("Git 仓库 / zip 链接需 http(s) 地址", true); return; }
    if (mode === "zip" && !/\.zip($|\?)/i.test(inputVal)) { toast("zip 链接需以 .zip 结尾", true); return; }
    addBusy = true;
    const saveBtn = $("addSave"); if (saveBtn) saveBtn.disabled = true;
    const bar = $("addImportBar");
    bar.hidden = false; bar.classList.remove("err");
    $("addImportFill").style.width = "0%"; $("addImportPct").textContent = "0%";
    $("addImportMsg").textContent = mode === "git" ? "正在克隆仓库…" : "正在下载 zip…";
    onImportProgress = updateAddImportBar;
    try {
      let j;
      try {
        j = await apiImport(inputVal, $("addBranch").value.trim(), specIdFromForm());
      } catch (e) {
        if (e && e.needConfirm) {
          if (!confirmDowngrade(e.upgrade)) { toast("已取消导入"); return; }
          j = await apiImport(inputVal, $("addBranch").value.trim(), specIdFromForm(), true);
        } else throw e;
      }
      closeModal();
      toast(upgradeToast(j, mode === "git" ? "已从 Git 自动创建" : "已从链接自动创建", "已覆盖更新"));
      await loadTools();
      if (typeof currentPage !== "undefined" && currentPage === "storage" && typeof loadStoragePage === "function") loadStoragePage();
    } catch (e) {
      bar.classList.add("err");
      $("addImportMsg").textContent = e.message || "导入失败";
      $("addImportPct").textContent = "失败";
      toast(e.message || "导入失败", true);
    } finally {
      onImportProgress = null;
      addBusy = false;
      if (saveBtn) saveBtn.disabled = false;
    }
    return;
  }

  // ④ 本地创建:外链 / 空白托管 app
  if (mode === "link" && !/^https?:\/\//.test(inputVal)) { toast("外部跳转需 http(s) 地址", true); return; }
  if (mode === "link" && !name) { toast("请填写工具名称", true); return; }
  if (mode === "app" && !name) { toast("请填写工具名称（或输入 URL / 拖入 zip）", true); return; }
  const cmdVal = $("addCmd").value.trim();
  if (mode === "app" && cmdVal) {
    let c;
    try { c = JSON.parse(cmdVal); } catch { toast("启动命令需为 JSON 数组，例如 [\"python3\",\"server.py\"]", true); return; }
    if (!Array.isArray(c)) { toast("启动命令需为 JSON 数组，例如 [\"python3\",\"server.py\"]", true); return; }
  }
  const portVal = $("addPort").value.trim();
  if (mode === "app" && portVal && (!/^\d+$/.test(portVal) || Number(portVal) < 1 || Number(portVal) > 65535)) {
    toast("端口需为 1-65535 的数字", true); return;
  }
  const spec = collectAddSpec();
  const idVal = (spec.id || "").trim();
  if (idVal && !/^[a-z0-9-]+$/.test(idVal)) { toast("工具 ID 仅支持小写字母、数字、-", true); return; }
  if (idVal && tools.some((x) => x.id === idVal)) { toast("工具 ID 已存在，请修改高级设置中的 ID", true); return; }
  addBusy = true;
  const saveBtn = $("addSave"); if (saveBtn) saveBtn.disabled = true;
  try {
    let j;
    if (mode === "link") {
      const body = { name, type: "link", url: inputVal };
      if (spec.id) body.id = spec.id;
      if (spec.group) body.group = spec.group;
      if (spec.desc) body.desc = spec.desc;
      if (spec.icon) body.icon = spec.icon;
      else {
        try {
          const fj = await apiFavicon.get(inputVal);
          if (fj && fj.ok && fj.icon) { body.icon = fj.icon; toast("已自动抓取网站图标"); }
        } catch {}
      }
      j = await apiCreate(body);
    } else {
      const body = { name, type: "app" };
      if (spec.id) body.id = spec.id;
      if (spec.group) body.group = spec.group;
      if (spec.desc) body.desc = spec.desc;
      if (spec.icon) body.icon = spec.icon;
      if (spec.port) body.port = spec.port;
      if (spec.health) body.health = spec.health;
      if (spec.cmd) body.cmd = spec.cmd;
      j = await apiCreate(body);
    }
    closeModal();
    toast(mode === "link" ? `已创建外链：${name}` : `已创建并启用：${name}`);
    await loadTools();
    if (typeof currentPage !== "undefined" && currentPage === "storage" && typeof loadStoragePage === "function") loadStoragePage();
  } catch (e) {
    toast(e.message, true);
  } finally {
    addBusy = false;
    if (saveBtn) saveBtn.disabled = false;
  }
}
function specIdFromForm() {
  const el = $("addId");
  return el ? el.value.trim() : "";
}

/* ---------- 工具页事件绑定 ---------- */
(function initToolsEvents() {
  const groupsEl = $("toolGroups");
  if (groupsEl) {
    groupsEl.addEventListener("click", (e) => {
      const ov = e.target.closest("[data-overview-page]");
      if (ov) { if (typeof goPage === "function") goPage(ov.dataset.overviewPage); return; }
      const act = e.target.closest("[data-act]");
      if (act) {
        const t = tools.find((x) => x.id === act.dataset.id);
        if (!t) return;
        if (act.dataset.act === "pause") pauseToggle(t.id);
        else if (act.dataset.act === "restart") restartTool(t.id);
        else if (act.dataset.act === "info") openDetail(t);
        else if (act.dataset.act === "delete") deleteToolFlow(t);
        return;
      }
      const card = e.target.closest(".tool-card");
      if (card) {
        if (e.target.closest(".drag-handle")) return;
        const t = tools.find((x) => x.id === card.dataset.id);
        if (t) openToolTarget(t);
      }
    });
  }
  const tabsEl = $("groupTabs");
  if (tabsEl) {
    tabsEl.addEventListener("click", (e) => {
      const tab = e.target.closest("[data-group-tab]");
      if (!tab) return;
      activeGroup = tab.dataset.groupTab;
      renderGroupTabs();
      renderToolCards();
    });
  }
  const capSel = $("capFilter");
  if (capSel) capSel.addEventListener("change", () => { activeCap = capSel.value; renderToolCards(); });
  const searchEl = $("toolSearch");
  if (searchEl) searchEl.addEventListener("input", () => { searchText = searchEl.value; renderToolCards(); });
  const addBtn = $("btnAdd");
  if (addBtn) addBtn.addEventListener("click", openAddModal);
})();
