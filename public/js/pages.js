// public/js/pages.js - 管理页面:AI 接口、应用管理、备份与恢复、能力与授权、功能开关、管理员密码
// 所有数据均来自真实后端接口;管理接口首次需要时弹出管理员密码验证框并缓存到内存。

/* ======================================================================
   AI 接口页(仅外部接入:MCP / REST / 令牌 / 对外能力)
   ====================================================================== */
const MCP_TOOLS = [
  ["get_guide", "只读", "读取 AI 接入规范:端点、鉴权、目录约定与示例"],
  ["list_tools", "只读", "列出平台工具及声明的 ai.read 数据源"],
  ["capture_platform_page", "只读", "用受控 headless 浏览器截取平台自身页面"],
  ["get_capability_catalog", "只读", "读取平台能力与已部署工具的只读数据源目录"],
  ["deploy_tool", "写", "创建或覆盖工具(static / app)"],
  ["update_tool_files", "写", "增量写入或删除工具文件"],
  ["read_tool_file", "只读", "读取工具文件内容(只读令牌不可读配置/数据)"],
  ["read_tool_data", "只读", "读取工具声明好的只读业务数据源"],
  ["get_logs", "只读", "读取 app 型工具最近日志"],
  ["restart_tool", "写", "重启 app 型工具并等待健康检查"],
  ["delete_tool", "危险", "删除工具(必须显式传 confirm:true)"],
];

let aiTokens = [];
let aiLastToken = "";
let aiTokensLocked = false;

function currentBaseUrl() {
  const el = $("baseUrlInput");
  const v = el ? el.value.trim() : "";
  return (v || location.origin).replace(/\/+$/, "");
}

function updateAiEndpoints() {
  const base = currentBaseUrl();
  document.querySelectorAll("#page-ai .endpoint code[data-ep-path]").forEach((code) => {
    const method = code.dataset.epMethod || "";
    const path = code.dataset.epPath || "";
    code.textContent = path.includes("<工具名>")
      ? `POST ${base}/api/ai/tools/<工具名>/call`
      : `${method} ${base}${path}`;
  });
  const pre = $("mcpConfig");
  if (pre) {
    pre.textContent =
`{
  "mcpServers": {
    "tools-center": {
      "type": "http",
      "url": "${base}/mcp",
      "headers": {
        "Authorization": "Bearer tc_ai_..."
      }
    }
  }
}`;
  }
}

function renderMcpTable() {
  const body = $("mcpTableBody");
  if (!body) return;
  body.innerHTML = MCP_TOOLS.map(([name, perm, desc]) => {
    const cls = perm === "只读" ? "read" : perm === "写" ? "write" : "danger";
    return `<tr>
      <td><code class="tool-code">${esc(name)}</code></td>
      <td><span class="perm ${cls}">${esc(perm)}</span></td>
      <td>${esc(desc)}</td>
    </tr>`;
  }).join("");
}

function groupAiSources() {
  const map = new Map();
  aiReadSources.forEach((s) => {
    const key = s.toolId || "unknown";
    if (!map.has(key)) map.set(key, { toolId: key, toolName: s.toolName || key, items: [] });
    map.get(key).items.push(s);
  });
  return [...map.values()];
}

function renderAiSources() {
  const groups = groupAiSources();
  const list = $("aiSourceList");
  if (list) {
    if (!groups.length) {
      list.innerHTML = '<div><span>暂无工具声明 ai.read 数据源</span></div>';
    } else {
      list.innerHTML = groups.map((g) =>
        `<div><b>${esc(g.toolId)}</b><span>${g.items.map((s) => esc(s.id)).join(" · ")}</span></div>`
      ).join("");
    }
  }
  const title = $("aiSourceTitle");
  if (title) title.textContent = `AI 只读数据源（ai.read${aiReadSources.length ? " · " + aiReadSources.length + " 项" : ""}）`;
  const grid = $("aiSources");
  if (grid) {
    if (!groups.length) {
      grid.innerHTML = '<div class="source-card"><b>暂无声明</b><div class="chips"><span class="muted">已部署 app 工具声明 ai.read 后会显示在这里</span></div></div>';
    } else {
      grid.innerHTML = groups.map((g) => `
        <div class="source-card">
          <b>${esc(g.toolId)}${g.toolName && g.toolName !== g.toolId ? " · " + esc(g.toolName) : ""}</b>
          <div class="chips">${g.items.map((s) => `<span class="cap-chip" title="${esc(s.title || "")}">${esc(s.id)}</span>`).join("")}</div>
        </div>`).join("");
    }
  }
}

function renderAiTokens() {
  const box = $("tokenList");
  if (!box) return;
  if (!aiTokens.length) {
    box.innerHTML = '<div class="token-empty">还没有 AI 令牌。生成一把后，外部 AI 即可通过 MCP / REST 接入。</div>';
    return;
  }
  box.innerHTML = aiTokens.map((t) => {
    const revoked = !!t.revokedAt;
    const scopeCls = t.scope === "read" ? "read" : t.scope === "write" ? "write" : "";
    const lastUsed = t.lastUsedAt ? ` · 最近使用 ${fmtIsoTime(t.lastUsedAt)}` : " · 尚未使用";
    const meta = revoked ? `已吊销 ${fmtIsoTime(t.revokedAt)}` : `创建 ${fmtIsoTime(t.createdAt)}${lastUsed}`;
    return `<div class="token-row ${revoked ? "is-revoked" : ""}">
      <div class="token-main">
        <div class="token-name">${esc(t.name || "未命名")}<span class="scope-tag ${scopeCls}">${esc(t.scope || "author")}</span>${revoked ? '<span class="scope-tag write">已吊销</span>' : ""}</div>
        <div class="token-prefix">${esc(t.prefix || "")}… · ${esc(meta)}</div>
      </div>
      ${revoked ? "" : `<button class="btn sm" data-token-act="revoke" data-id="${esc(t.id)}">吊销</button>`}
    </div>`;
  }).join("");
}

async function loadAiTokens(forcePrompt = false) {
  const box = $("tokenList");
  if (!box) return;
  try {
    let j;
    if (forcePrompt) {
      await adminPassFor();
      j = await apiAi.listTokens();
    } else {
      j = await peekAdminJson("/api/admin/ai-tokens");
    }
    if (!j || !j.ok) {
      aiTokensLocked = true;
      if (forcePrompt) {
        box.innerHTML = `<div class="token-empty">${esc((j && j.error) || "令牌加载失败")}</div>`;
      } else {
        box.innerHTML = '<div class="token-empty">管理员密码已设置，<button class="btn sm" data-token-unlock>验证管理员密码</button> 后查看与管理令牌。</div>';
      }
      return;
    }
    aiTokensLocked = false;
    aiTokens = Array.isArray(j.tokens) ? j.tokens : [];
    renderAiTokens();
    refreshOverview();
  } catch (e) {
    box.innerHTML = `<div class="token-empty">${esc(e.message || "令牌加载失败")}</div>`;
  }
}

async function loadAiPage() {
  renderMcpTable();
  const input = $("baseUrlInput");
  if (input) input.value = publicBaseUrl || "";
  updateAiEndpoints();
  renderAiSources();
  await loadPublicCapabilities();
  renderAiSources();
  await loadAiTokens(false);
}

/* ======================================================================
   应用管理页(磁盘扫描:程序 / 数据分列,编辑信息、删除、恢复托管、清理目录/数据)
   ====================================================================== */
let storageItems = [];

const DISK_KIND = {
  managed: { label: "托管中", cls: "on" },
  invalid: { label: "无效配置", cls: "idle" },
  removed: { label: "已解除托管", cls: "off" },
  ghost: { label: "幽灵目录", cls: "err" },
};

function diskTypeLabel(i) {
  if (i.type === "app") return `托管 app${i.port ? " :" + i.port : ""}`;
  if (i.type === "static") return "静态站点";
  if (i.type === "link") return "外部跳转";
  return "未知类型";
}

function renderStorage() {
  const metrics = $("storageMetrics");
  const body = $("storageTableBody");
  if (!body) return;
  const items = storageItems;
  const managed = items.filter((i) => i.kind === "managed").length;
  // 磁盘清单不含 manifest 能力字段,storage 声明数从 /api/tools 真实能力统计
  const storageCount = tools.filter((t) => t.type === "app" && (t.capabilities || []).includes("storage")).length;
  const progTotal = items.reduce((s, i) => s + (Number(i.progSize) || 0), 0);
  const dataTotal = items.reduce((s, i) => s + (Number(i.dataSize) || 0), 0);
  if (metrics) {
    metrics.innerHTML = `
      <div class="metric"><span class="metric-label">托管应用</span><span class="metric-value">${managed}<small> 项 · 目录共 ${items.length} 项</small></span></div>
      <div class="metric"><span class="metric-label">声明 storage</span><span class="metric-value">${storageCount}<small> 个 app</small></span></div>
      <div class="metric"><span class="metric-label">程序占用</span><span class="metric-value">${fmtSize(progTotal)}</span></div>
      <div class="metric"><span class="metric-label">数据占用</span><span class="metric-value">${fmtSize(dataTotal)}</span></div>`;
  }
  if (!items.length) {
    body.innerHTML = '<tr><td colspan="5" class="muted">暂无应用目录（tools/ 下为空）</td></tr>';
    return;
  }
  body.innerHTML = items.map((i) => {
    const kind = DISK_KIND[i.kind] || { label: i.kind || "—", cls: "off" };
    const typeCls = i.type === "app" ? "app" : i.type === "static" ? "static" : "link";
    const progNote = i.progSize > 0 ? (i.hasManifest ? "可重建" : "无声明") : "";
    const progCell = `<div class="data-cell"><span class="data-size">${fmtSize(i.progSize)}</span>${progNote ? `<span class="muted">${progNote}</span>` : ""}</div>`;
    const dataCell = i.dataSize > 0 || i.junkSize > 0
      ? `<div class="data-cell">
          <span class="data-size">${i.dataSize > 0 ? fmtSize(i.dataSize) : "—"}</span>
          ${i.dataSize > 0 ? `<button class="btn sm" data-disk-act="clean-data" data-key="${esc(i.dir)}">清理</button>` : ""}
          ${i.dataAlone ? '<span class="status-tag idle">程序已移除</span>' : ""}
          ${i.junkSize > 0 ? `<span class="muted">回收站 ${fmtSize(i.junkSize)}</span>` : ""}
        </div>`
      : '<span class="muted">—</span>';
    const acts = [];
    if (i.kind === "managed") {
      acts.push(`<button class="btn sm" data-disk-act="edit" data-key="${esc(i.dir)}">编辑信息</button>`);
      acts.push(`<button class="btn sm" data-disk-act="delete" data-key="${esc(i.dir)}">删除</button>`);
    } else if (i.kind === "removed" || i.kind === "invalid") {
      acts.push(`<button class="btn sm" data-disk-act="restore" data-key="${esc(i.dir)}">恢复托管</button>`);
      if (!i.mount) acts.push(`<button class="btn sm" data-disk-act="clean-dir" data-key="${esc(i.dir)}">清理目录</button>`);
    } else if (i.kind === "ghost") {
      if (!i.mount) acts.push(`<button class="btn sm" data-disk-act="clean-dir" data-key="${esc(i.dir)}">清理目录</button>`);
      else acts.push('<span class="muted">独立挂载点</span>');
    }
    return `<tr>
      <td>
        <div class="cell-main">
          <div class="cell-icon">${iconHtml(i.icon)}</div>
          <div>
            <div class="cell-name">${esc(i.name || i.dir)}</div>
            <div class="cell-sub">${esc(i.dir)}${i.mount ? " · 挂载" : ""}</div>
            ${i.error ? `<div class="cell-warn">${esc(i.error)}</div>` : ""}
          </div>
        </div>
      </td>
      <td>
        <span class="type-tag ${typeCls}">${esc(diskTypeLabel(i))}</span>
        <div style="margin-top:4px"><span class="status-tag ${kind.cls}">${esc(kind.label)}</span></div>
      </td>
      <td>${progCell}</td>
      <td>${dataCell}</td>
      <td><div class="cell-actions">${acts.join("") || '<span class="muted">—</span>'}</div></td>
    </tr>`;
  }).join("");
}

async function loadStoragePage() {
  const body = $("storageTableBody");
  if (!body) return;
  body.innerHTML = '<tr><td colspan="5" class="muted">加载中…</td></tr>';
  try {
    const j = await apiDisk.list();
    if (!j || !j.ok) throw new Error((j && j.error) || "加载失败");
    storageItems = Array.isArray(j.items) ? j.items : [];
    renderStorage();
  } catch (e) {
    body.innerHTML = `<tr><td colspan="5" class="muted">${esc(e.message || "加载失败")}</td></tr>`;
  }
}

function openEditAppInfo(item) {
  const key = item.id || item.dir;
  const isLink = item.type === "link";
  openModal(`
    <div class="modal-head">
      <div><h3>编辑应用信息</h3><div class="modal-sub">${esc(key)}</div></div>
      <button class="icon-btn" data-close title="关闭">✕</button>
    </div>
    <div class="modal-body">
      <label class="field"><span>名称</span><input id="editName" value="${esc(item.name || "")}"></label>
      <div class="field-grid-2">
        <label class="field"><span>图标</span><input id="editIcon" value="${esc(item.icon || "🔧")}" maxlength="120" placeholder="emoji 或图标 URL"></label>
        <label class="field"><span>分组</span><input id="editGroup" value="${esc(item.group || "工具")}"></label>
      </div>
      <label class="field"><span>描述</span><input id="editDesc" value="${esc(item.desc || "")}"></label>
      ${isLink ? `<label class="field"><span>跳转链接</span><input id="editUrl" value="${esc(item.url || "")}" spellcheck="false"></label>` : ""}
    </div>
    <div class="modal-foot">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="saveEditApp">保存</button>
    </div>`);
  $("saveEditApp").onclick = async () => {
    const name = $("editName").value.trim();
    if (!name) { toast("请填写应用名称", true); return; }
    const patch = {
      name,
      icon: $("editIcon").value.trim() || "🔧",
      group: $("editGroup").value.trim() || "工具",
      desc: $("editDesc").value.trim(),
    };
    if (isLink) {
      const url = $("editUrl").value.trim();
      if (!/^https?:\/\//i.test(url)) { toast("外部跳转需 http(s) 地址", true); return; }
      patch.url = url;
    }
    const btn = $("saveEditApp");
    btn.disabled = true;
    try {
      await apiToolMeta.update(key, patch);
      closeModal();
      toast(`已更新应用信息：${name}`);
      await loadStoragePage();
      await loadTools();
    } catch (e) {
      toast(e.message, true);
      btn.disabled = false;
    }
  };
}

async function storageAction(act, key) {
  const item = storageItems.find((i) => i.dir === key || i.id === key);
  if (!item) return;
  const targetKey = item.id || item.dir || key;
  if (act === "edit") { openEditAppInfo(item); return; }
  if (act === "delete") {
    await deleteToolFlow({ id: targetKey, name: item.name || targetKey });
    if (typeof currentPage !== "undefined" && currentPage === "storage") await loadStoragePage();
    return;
  }
  if (act === "restore") {
    try {
      const j = await apiDisk.restore(item.dir || targetKey);
      toast(`已恢复托管：${j.restored || item.name || targetKey}`);
      await loadStoragePage();
      await loadTools();
    } catch (e) { toast(e.message, true); }
    return;
  }
  const passSet = await isAdminPassSet();
  if (act === "clean-dir") {
    const res = await confirmDialog({
      title: "清理目录 · " + (item.name || item.dir),
      desc: `将清理目录 <code>${esc(item.dir)}</code> 下的残留文件，清理前会自动备份。确认继续？`,
      confirmText: "清理目录", danger: true, needPass: passSet,
    });
    if (!res.ok) return;
    try {
      const j = await apiDisk.clean([item.dir], res.pass || "");
      const r0 = (j.results && j.results[0]) || {};
      if (r0.error) toast("清理失败：" + r0.error, true);
      else if (j.backup && j.backup.file) toast(`已清理目录，并自动备份：${j.backup.file}`);
      else toast("已清理目录");
      await loadStoragePage();
      await loadTools();
    } catch (e) { toast(e.message, true); }
    return;
  }
  if (act === "clean-data") {
    const files = Array.isArray(item.dataFiles) && item.dataFiles.length
      ? item.dataFiles.map((f) => `<code>${esc(f)}</code>`).join("、")
      : "该应用的数据目录";
    const res = await confirmDialog({
      title: "清理数据 · " + (item.name || item.dir),
      desc: `将移除 ${files}，并先自动备份到 <code>data/backups</code>。数据清理后无法从程序恢复（可从备份恢复）。确认继续？`,
      confirmText: "清理数据", danger: true, needPass: passSet,
    });
    if (!res.ok) return;
    try {
      const j = await apiDisk.cleanData(item.dir, res.pass || "");
      if (j.error) { toast("清理数据失败：" + j.error, true); return; }
      const removed = Array.isArray(j.removed) ? j.removed.length : 0;
      toast(`已清理数据（${removed} 项）${j.backup && j.backup.file ? "，自动备份 " + j.backup.file : ""}`);
      await loadStoragePage();
    } catch (e) { toast(e.message, true); }
    return;
  }
}

/* ======================================================================
   备份与恢复页(工具备份 + WebDAV + 平台数据备份)
   ====================================================================== */
let toolBackups = [];
let platformBackups = [];
let webdavCfg = { configured: false, url: "" };
const tbSelected = {}; // { fileName: Set(toolIds) }

function updateBackupSelectionUI() {
  const total = Object.values(tbSelected).reduce((s, set) => s + set.size, 0);
  const allToolCount = toolBackups.reduce((s, b) => s + ((b.tools && b.tools.length) || 0), 0);
  const hint = $("backupSelectionHint");
  if (hint) hint.textContent = total ? `已选择 ${total} 个工具（来自 ${Object.values(tbSelected).filter((s) => s.size).length} 份备份）` : "未选择工具";
  const restoreBtn = $("btnRestoreSelected");
  if (restoreBtn) restoreBtn.disabled = total === 0;
  const checkAll = $("backupCheckAll");
  if (checkAll) {
    checkAll.disabled = allToolCount === 0;
    checkAll.checked = allToolCount > 0 && total === allToolCount;
  }
}

function renderToolBackups() {
  const list = $("backupList");
  if (!list) return;
  if (!toolBackups.length) {
    list.innerHTML = '<div class="backup-empty">暂无工具备份，点击「立即备份」创建。</div>';
    updateBackupSelectionUI();
    return;
  }
  // 按备份时间倒序(AI 工具备份 ts 可能带 tool-<id>- 前缀,需提取时间)
  toolBackups.sort((a, b) => backupSortKey(b.ts || b.file).localeCompare(backupSortKey(a.ts || a.file)));
  list.innerHTML = toolBackups.map((b) => {
    const file = b.file || ("tools-" + b.ts + ".zip");
    const toolsArr = Array.isArray(b.tools) ? b.tools : [];
    const sel = tbSelected[file] || new Set();
    const allOn = toolsArr.length > 0 && toolsArr.every((id) => sel.has(id));
    const chips = toolsArr.map((id) => {
      const checked = sel.has(id) ? "checked" : "";
      return `<label class="bk-tool"><input type="checkbox" data-bk-tool="${esc(file)}" data-tool="${esc(id)}" ${checked}><span>${esc(id)}</span></label>`;
    }).join("");
    return `<div class="backup-row">
      <input type="checkbox" data-bk-all="${esc(file)}" ${allOn ? "checked" : ""} title="选择该备份内全部工具">
      <div class="backup-info">
        <div class="backup-file">${esc(file)}</div>
        <div class="backup-meta">${esc(fmtBackupTs(b.ts))} · ${toolsArr.length} 个工具 · ${fmtSize(b.size)}</div>
        ${chips ? `<div class="backup-tools">${chips}</div>` : ""}
      </div>
      <div class="backup-actions">
        <button class="btn sm" data-bk-act="download" data-file="${esc(file)}">下载</button>
        <button class="btn sm" data-bk-act="delete" data-file="${esc(file)}">删除</button>
      </div>
    </div>`;
  }).join("");
  updateBackupSelectionUI();
}

function renderPlatformBackup() {
  const latest = $("platformLatest"), count = $("platformCount");
  const sel = $("platformRestoreSelect"), restoreBtn = $("btnPlatformRestore");
  platformBackups.sort((a, b) => backupSortKey(b).localeCompare(backupSortKey(a)));
  if (latest) latest.textContent = platformBackups.length ? fmtBackupTs(platformBackups[0]) : "暂无";
  if (count) count.textContent = `${platformBackups.length} 份`;
  if (sel) {
    if (!platformBackups.length) {
      sel.innerHTML = '<option value="">暂无备份</option>';
      sel.disabled = true;
    } else {
      sel.innerHTML = platformBackups.map((ts) => `<option value="${esc(ts)}">${esc(fmtBackupTs(ts))}</option>`).join("");
      sel.disabled = false;
    }
  }
  if (restoreBtn) restoreBtn.disabled = platformBackups.length === 0;
}

function renderWebdav() {
  const tag = $("webdavStatus"), hint = $("webdavHint");
  if (tag) {
    tag.textContent = webdavCfg.configured ? "已配置" : "未配置";
    tag.className = "status-tag " + (webdavCfg.configured ? "on" : "off");
  }
  const urlEl = $("wdUrl");
  if (urlEl && webdavCfg.url) urlEl.value = webdavCfg.url;
  if (hint) {
    hint.textContent = webdavCfg.configured
      ? `当前地址：${webdavCfg.url}（密码不回显，保存需重新填写 url / user / pass）`
      : "保存需完整填写 url / user / pass；对应 /api/webdav、/test、/upload";
  }
}

async function loadBackupPage() {
  const list = $("backupList");
  if (list) list.innerHTML = '<div class="backup-empty">加载中…</div>';
  try {
    await adminPassFor();
  } catch (e) {
    if (list) list.innerHTML = `<div class="backup-empty">${esc(e.message || "需要管理员密码")}</div>`;
    return;
  }
  const webdavOn = !!(typeof appliedModules !== "undefined" && appliedModules.webdav);
  const [tb, pb, wd] = await Promise.all([
    apiToolBackup.list().catch((e) => ({ ok: false, error: e.message })),
    apiPlatformBackup.list().catch((e) => ({ ok: false, error: e.message })),
    webdavOn ? apiWebdav.get().catch((e) => ({ ok: false, error: e.message })) : Promise.resolve({ ok: true, configured: false, url: "" }),
  ]);
  if (tb && tb.ok) {
    toolBackups = Array.isArray(tb.backups) ? tb.backups : [];
    Object.keys(tbSelected).forEach((k) => delete tbSelected[k]);
    renderToolBackups();
  } else if (list) {
    list.innerHTML = `<div class="backup-empty">${esc((tb && tb.error) || "工具备份加载失败")}</div>`;
  }
  if (pb && pb.ok) {
    platformBackups = Array.isArray(pb.backups) ? pb.backups : [];
  } else {
    platformBackups = [];
  }
  renderPlatformBackup();
  if (webdavOn && wd && wd.ok) {
    webdavCfg = { configured: !!wd.configured, url: wd.url || "" };
  }
  renderWebdav();
  refreshOverview();
}

async function backupCreateNow() {
  const btn = $("btnBackupNow");
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try {
    const j = await apiToolBackup.create();
    toast(`已备份 ${Array.isArray(j.tools) ? j.tools.length : 0} 个工具：${j.file || ""}`);
    await loadBackupPage();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function collectRestoreSelection() {
  const groups = [];
  Object.entries(tbSelected).forEach(([file, set]) => {
    if (set && set.size) groups.push({ backup: file, tools: [...set] });
  });
  return groups;
}

async function backupRestoreSelected() {
  const groups = collectRestoreSelection();
  if (!groups.length) { toast("请先勾选要恢复的工具", true); return; }
  const total = groups.reduce((s, g) => s + g.tools.length, 0);
  const res = await confirmDialog({
    title: "恢复所选工具",
    desc: `将从 ${groups.length} 份备份恢复 <b>${total}</b> 个工具：${groups.map((g) => `<code>${esc(g.backup)}</code>`).join("、")}。<br><br>恢复前会先保存当前快照，确认继续？`,
    confirmText: "恢复所选",
  });
  if (!res.ok) return;
  const btn = $("btnRestoreSelected");
  if (btn) btn.disabled = true;
  try {
    let restored = 0, errors = [];
    for (const g of groups) {
      try {
        const j = await apiToolBackup.restore(g.backup, g.tools);
        restored += Array.isArray(j.restored) ? j.restored.length : g.tools.length;
      } catch (e) {
        errors.push(e.message);
      }
    }
    if (errors.length) toast(`已恢复 ${restored} 个工具；${errors.length} 项失败：${errors[0]}`, true);
    else toast(`已恢复 ${restored} 个工具`);
    await loadTools();
    await loadBackupPage();
  } finally {
    updateBackupSelectionUI();
  }
}

async function platformBackupCreate() {
  const btn = $("btnPlatformBackup");
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try {
    const j = await apiPlatformBackup.create();
    toast(`平台数据已备份：${fmtBackupTs(j.ts || "")}`);
    await loadBackupPage();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function platformRestoreSelected() {
  const sel = $("platformRestoreSelect");
  const backup = sel ? sel.value : "";
  if (!backup) { toast("请选择要恢复的平台备份", true); return; }
  const res = await confirmDialog({
    title: "恢复平台数据",
    desc: `将使用平台备份 <code>${esc(backup)}</code> 恢复平台数据目录。恢复前建议先执行一次「立即备份平台数据」。确认继续？`,
    confirmText: "恢复所选", danger: true,
  });
  if (!res.ok) return;
  const btn = $("btnPlatformRestore");
  if (btn) btn.disabled = true;
  try {
    const j = await apiPlatformBackup.restore(backup);
    const n = Array.isArray(j.restored) ? j.restored.length : 0;
    toast(`平台数据已恢复${n ? "：" + n + " 项" : ""}`);
    await loadBackupPage();
    await loadTools();
  } catch (e) {
    toast(e.message, true);
  } finally {
    renderPlatformBackup();
  }
}

async function webdavSaveConfig() {
  const url = $("wdUrl").value.trim();
  const user = $("wdUser").value.trim();
  const pass = $("wdPass").value;
  if (!url || !user || !pass) { toast("保存需完整填写 WebDAV 地址、用户名和密码", true); return; }
  if (!/^https?:\/\//i.test(url)) { toast("WebDAV 地址需为 http(s) 链接", true); return; }
  try {
    await apiWebdav.save(url, user, pass);
    $("wdPass").value = "";
    $("wdUser").value = "";
    toast("WebDAV 配置已保存");
    await loadBackupPage();
  } catch (e) { toast(e.message, true); }
}

async function webdavTest() {
  try {
    await apiWebdav.test();
    toast("WebDAV 连接正常");
  } catch (e) { toast(e.message, true); }
}

async function webdavUploadLatest() {
  const btn = $("btnUploadWebdav");
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try {
    const j = await apiWebdav.upload();
    toast(`已上传最新平台备份${j.ts ? "：" + fmtBackupTs(j.ts) : ""}`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ======================================================================
   能力与授权页
   ====================================================================== */
let capGrantsCache = null;

function renderRuntimeCaps() {
  const body = $("runtimeCapsBody");
  if (!body) return;
  if (!publicCaps.length) {
    body.innerHTML = '<tr><td colspan="3" class="muted">暂无可用的运行时能力</td></tr>';
    return;
  }
  body.innerHTML = publicCaps.map((c) => {
    const st = c.status || "idle";
    const cls = st === "error" ? "err" : st === "idle" ? "idle" : "on";
    const desc = c.name === "storage"
      ? "向工具注入 <code>CAP_STORAGE_DIR</code>；启动前校验 0700 目录"
      : c.name && c.name.startsWith("browser:")
        ? "受控浏览器能力；需管理员按 toolId + revision 授权"
        : "平台运行时能力";
    return `<tr>
      <td>${capRawChip(c.name || "—")}</td>
      <td><span class="status-tag ${cls}">${esc(st)}</span></td>
      <td>${desc}${c.error ? `<div class="cell-warn">${esc(c.error)}</div>` : ""}</td>
    </tr>`;
  }).join("");
}

function renderGrants() {
  const body = $("capToolsBody");
  if (!body) return;
  const j = capGrantsCache;
  if (!j || !j.ok) {
    body.innerHTML = `<tr><td colspan="4" class="muted">${esc((j && j.error) || "授权信息加载失败")}</td></tr>`;
    return;
  }
  const list = Array.isArray(j.tools) ? j.tools : [];
  const grantsStore = (j.grants && j.grants.tools) || {};
  const rows = [];
  list.forEach((t) => {
    const caps = Array.isArray(t.capabilities) ? t.capabilities : [];
    if (!caps.length) return;
    caps.forEach((c) => {
      const isBrowser = String(c).startsWith("browser:");
      let statusHtml, actHtml;
      if (!isBrowser) {
        statusHtml = '<span class="status-tag on">已声明 · 平台注入</span>';
        actHtml = '<span class="muted">—</span>';
      } else {
        const g = grantsStore[t.id] && grantsStore[t.id][c];
        const valid = !!(g && t.revision && g.revision === t.revision);
        if (valid) {
          statusHtml = '<span class="status-tag on">已授权 · revision 匹配</span>';
          actHtml = `<button class="btn sm" data-cap-act="grant" data-id="${esc(t.id)}" data-scope="${esc(c)}" data-rev="${esc(t.revision || "")}">重新授权</button>
                     <button class="btn sm" data-cap-act="revoke" data-id="${esc(t.id)}" data-scope="${esc(c)}">撤销</button>`;
        } else if (g) {
          statusHtml = '<span class="status-tag idle">revision 已变化，需重新授权</span>';
          actHtml = `<button class="btn sm" data-cap-act="grant" data-id="${esc(t.id)}" data-scope="${esc(c)}" data-rev="${esc(t.revision || "")}">重新授权</button>
                     <button class="btn sm" data-cap-act="revoke" data-id="${esc(t.id)}" data-scope="${esc(c)}">撤销</button>`;
        } else {
          statusHtml = '<span class="status-tag off">未授权</span>';
          actHtml = `<button class="btn sm" data-cap-act="grant" data-id="${esc(t.id)}" data-scope="${esc(c)}" data-rev="${esc(t.revision || "")}">授权</button>`;
        }
      }
      rows.push(`<tr>
        <td>
          <div class="cell-main">
            <div class="cell-icon">${iconHtml(t.icon)}</div>
            <div><div class="cell-name">${esc(t.name || t.id)}</div><div class="cell-sub">${esc(t.id)} · rev ${esc(String(t.revision || "—").slice(0, 12))}</div></div>
          </div>
        </td>
        <td>${capRawChip(c)}</td>
        <td>${statusHtml}</td>
        <td><div class="cell-actions">${actHtml}</div></td>
      </tr>`);
    });
  });
  body.innerHTML = rows.length ? rows.join("") : '<tr><td colspan="4" class="muted">暂无 app 工具声明能力</td></tr>';
}

async function loadCapsPage() {
  const rt = $("runtimeCapsBody");
  if (rt) rt.innerHTML = '<tr><td colspan="3" class="muted">加载中…</td></tr>';
  await loadPublicCapabilities();
  renderRuntimeCaps();
  renderAiSources();
  const body = $("capToolsBody");
  if (body) body.innerHTML = '<tr><td colspan="4" class="muted">加载中…</td></tr>';
  try {
    await adminPassFor();
    const j = await apiCaps.listGrants();
    if (!j || !j.ok) throw new Error((j && j.error) || "授权信息加载失败");
    capGrantsCache = j;
    renderGrants();
  } catch (e) {
    capGrantsCache = { ok: false, error: e.message };
    renderGrants();
  }
}

async function capAction(act, id, scope, revision) {
  if (act === "grant") {
    try {
      const j = await apiCaps.grant(id, scope, revision);
      toast(j.restarted ? `已授权 ${scope}，并重启工具 ${id}` : `已授权 ${scope} · ${id}`);
      await loadCapsPage();
      await loadTools();
    } catch (e) {
      toast(e.message, true);
      await loadCapsPage();
    }
    return;
  }
  if (act === "revoke") {
    const res = await confirmDialog({
      title: "撤销能力授权",
      desc: `将撤销工具 <code>${esc(id)}</code> 的能力 <code>${esc(scope)}</code>。撤销后该工具再次调用能力时会被拒绝。`,
      confirmText: "撤销授权", danger: true,
    });
    if (!res.ok) return;
    try {
      await apiCaps.revoke(id, scope);
      toast(`已撤销 ${scope} · ${id}`);
      await loadCapsPage();
      await loadTools();
    } catch (e) { toast(e.message, true); }
  }
}

/* ======================================================================
   功能开关页
   ====================================================================== */
const MODULE_DEFS = [
  { key: "storage", name: "存储管理", desc: "应用管理：程序/数据清理、应用信息编辑与备份" },
  { key: "backup", name: "备份", desc: "工具与平台数据备份/恢复" },
  { key: "webdav", name: "WebDAV 云同步", desc: "备份上传/下载到 WebDAV 服务器" },
  { key: "auth", name: "管理密码", desc: "管理员密码设置与管理接口校验" },
  { key: "capabilities", name: "能力模块", desc: "storage 与浏览器能力运行时、授权管理" },
  { key: "import", name: "在线导入", desc: "通过 Git 仓库 / zip 链接导入工具" },
  { key: "ai", name: "AI 接口", desc: "外部 AI 通过 MCP / REST 接入与令牌管理" },
];
let moduleInfoCache = {};
let modulesDraft = {};

function moduleDef(key) {
  const info = moduleInfoCache[key] || {};
  const fallback = MODULE_DEFS.find((m) => m.key === key) || { key, name: key, desc: "" };
  return { key, name: info.name || fallback.name, desc: info.desc || info.description || fallback.desc };
}

function renderModules() {
  const box = $("moduleList");
  if (!box) return;
  const keys = [...new Set([...MODULE_DEFS.map((m) => m.key), ...Object.keys(modulesDraft)])];
  box.innerHTML = keys.map((key) => {
    const def = moduleDef(key);
    const on = modulesDraft[key] !== false;
    return `<label class="module-row">
      <div class="module-info">
        <div class="module-name">${esc(def.name)}<span class="module-key">${esc(key)}</span></div>
        <div class="module-desc">${esc(def.desc)}</div>
      </div>
      <span class="switch"><input type="checkbox" data-module-key="${esc(key)}" ${on ? "checked" : ""}><span class="switch-track"></span></span>
    </label>`;
  }).join("");
}

async function loadModulesPage() {
  const box = $("moduleList");
  if (box) box.innerHTML = '<div class="muted">加载中…</div>';
  try {
    await adminPassFor();
    const j = await apiSettings.get();
    if (!j || !j.ok) throw new Error((j && j.error) || "设置加载失败");
    moduleInfoCache = j.info || {};
    modulesDraft = { ...j.modules };
    applyModulesFromServer(j.modules);
    renderModules();
  } catch (e) {
    if (box) box.innerHTML = `<div class="muted">${esc(e.message || "设置加载失败")}</div>`;
  }
}

async function saveModules() {
  const next = {};
  document.querySelectorAll("#moduleList [data-module-key]").forEach((el) => {
    next[el.dataset.moduleKey] = !!el.checked;
  });
  const btn = $("btnSaveModules");
  if (btn) btn.disabled = true;
  try {
    const j = await apiSettings.save(next);
    moduleInfoCache = j.info || moduleInfoCache;
    modulesDraft = { ...j.modules };
    applyModulesFromServer(j.modules);
    toast("功能开关已保存");
    if (typeof currentPage !== "undefined" && PAGE_MODULE[currentPage] && !appliedModules[PAGE_MODULE[currentPage]]) {
      toast("当前页面所属模块已关闭，已返回工具页");
      goPage("tools");
    } else {
      renderModules();
    }
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ======================================================================
   管理员密码页
   ====================================================================== */
let adminPasswordSet = false;

async function loadAuthPage() {
  const tag = $("authStatus"), cur = $("authCurrent"), row = $("authOldRow");
  if (tag) { tag.textContent = "检查中…"; tag.className = "status-tag off"; }
  try {
    const st = await apiPass.status();
    adminPasswordSet = !!(st && st.set);
  } catch {
    adminPasswordSet = false;
  }
  if (tag) {
    tag.textContent = adminPasswordSet ? "已设置" : "未设置";
    tag.className = "status-tag " + (adminPasswordSet ? "on" : "off");
  }
  if (cur) {
    cur.textContent = adminPasswordSet
      ? "已设置管理员密码，管理、备份、日志与控制接口都会校验。"
      : "未设置密码，当前所有管理接口无需密码即可访问。";
  }
  if (row) row.hidden = !adminPasswordSet;
  if ($("authOld")) $("authOld").value = "";
  if ($("authNew")) $("authNew").value = "";
  if ($("authConfirm")) $("authConfirm").value = "";
}

async function saveAuthPassword() {
  const oldP = $("authOld") ? $("authOld").value : "";
  const newP = $("authNew") ? $("authNew").value : "";
  const cfm = $("authConfirm") ? $("authConfirm").value : "";
  if (adminPasswordSet && !oldP) { toast("请输入当前密码", true); if ($("authOld")) $("authOld").focus(); return; }
  if (newP !== cfm) { toast("两次输入的新密码不一致", true); return; }
  if (!newP && !adminPasswordSet) { toast("当前未设置密码，无需保存", true); return; }
  try {
    const j = await apiPass.change(oldP, newP);
    if (!j || !j.ok) throw new Error((j && j.error) || "保存失败");
    toast(newP ? "管理员密码已更新" : "管理员密码已清除");
    clearAdminPass();
    await loadAuthPage();
  } catch (e) {
    toast(e.message, true);
  }
}

async function clearAuthPassword() {
  if (!adminPasswordSet) { toast("当前未设置管理员密码", true); return; }
  const oldP = $("authOld") ? $("authOld").value : "";
  if (!oldP) { toast("请先在「当前密码」中填写当前密码", true); if ($("authOld")) $("authOld").focus(); return; }
  const res = await confirmDialog({
    title: "清除管理员密码",
    desc: "清除后，管理、备份、日志与控制接口将不再校验管理员密码。确认继续？",
    confirmText: "清除密码", danger: true,
  });
  if (!res.ok) return;
  try {
    const j = await apiPass.change(oldP, "");
    if (!j || !j.ok) throw new Error((j && j.error) || "清除失败");
    toast("管理员密码已清除");
    clearAdminPass();
    await loadAuthPage();
  } catch (e) {
    toast(e.message, true);
  }
}

/* ======================================================================
   页面数据按需加载入口
   ====================================================================== */
function loadPageData(page) {
  switch (page) {
    case "tools": loadTools(); loadPublicCapabilities(); break;
    case "ai": loadAiPage(); break;
    case "storage": loadStoragePage(); break;
    case "backup": loadBackupPage(); break;
    case "caps": loadCapsPage(); break;
    case "modules": loadModulesPage(); break;
    case "auth": loadAuthPage(); break;
    default: break;
  }
}

/* ======================================================================
   各页面事件绑定
   ====================================================================== */
(function initPagesEvents() {
  // AI 接口页
  const baseInput = $("baseUrlInput");
  if (baseInput) baseInput.addEventListener("input", updateAiEndpoints);
  const saveBase = $("btnSaveBase");
  if (saveBase) saveBase.onclick = async () => {
    const val = baseInput.value.trim();
    if (val && !/^https?:\/\//i.test(val)) { toast("PUBLIC_BASE_URL 需为 http(s) 地址", true); return; }
    saveBase.disabled = true;
    try {
      const j = await apiSettings.save(undefined, val);
      publicBaseUrl = j.publicBaseUrl || "";
      baseInput.value = publicBaseUrl;
      updateAiEndpoints();
      toast(publicBaseUrl ? "PUBLIC_BASE_URL 已保存" : "PUBLIC_BASE_URL 已清空（回退请求 Host）");
    } catch (e) { toast(e.message, true); }
    finally { saveBase.disabled = false; }
  };
  const copyMcp = $("btnCopyMcp");
  if (copyMcp) copyMcp.onclick = () => copyText($("mcpConfig") ? $("mcpConfig").textContent : "", "已复制 MCP 配置");
  const pageAi = $("page-ai");
  if (pageAi) pageAi.addEventListener("click", (e) => {
    const copyBtn = e.target.closest("[data-copy-ep]");
    if (copyBtn) {
      const ep = copyBtn.closest(".endpoint");
      const code = ep ? ep.querySelector("code") : null;
      if (code) copyText(code.textContent, "已复制端点地址");
      return;
    }
    if (e.target.closest("[data-token-unlock]")) { loadAiTokens(true); return; }
    const revoke = e.target.closest('[data-token-act="revoke"]');
    if (revoke) {
      const t = aiTokens.find((x) => x.id === revoke.dataset.id);
      if (!t) return;
      confirmDialog({
        title: "吊销 AI 令牌",
        desc: `将立即吊销令牌 <b>${esc(t.name || "未命名")}</b>（${esc(t.prefix || "")}…）。吊销后使用该令牌的请求会立即返回 401，且不可恢复。`,
        confirmText: "吊销令牌", danger: true,
      }).then(async (res) => {
        if (!res.ok) return;
        try {
          await apiAi.revokeToken(t.id);
          toast(`已吊销令牌：${t.name || t.id}`);
          await loadAiTokens(true);
        } catch (err) { toast(err.message, true); }
      });
    }
  });
  const genBtn = $("btnGenToken");
  if (genBtn) genBtn.onclick = async () => {
    const nameEl = $("tokenName"), scopeEl = $("tokenScope");
    const name = nameEl.value.trim();
    if (!name) { toast("请填写令牌名称", true); nameEl.focus(); return; }
    genBtn.disabled = true;
    try {
      const j = await apiAi.createToken(name, scopeEl.value);
      aiLastToken = j.token || "";
      $("newTokenValue").textContent = aiLastToken;
      $("tokenReveal").hidden = false;
      nameEl.value = "";
      toast("已生成新令牌（明文仅显示一次）");
      await loadAiTokens(true);
    } catch (e) { toast(e.message, true); }
    finally { genBtn.disabled = false; }
  };
  const copyNew = $("btnCopyNewToken");
  if (copyNew) copyNew.onclick = () => copyText(aiLastToken, "已复制新令牌");
  const tokenNameInput = $("tokenName");
  if (tokenNameInput) tokenNameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") genBtn.click(); });

  // 应用管理页
  const storageBody = $("storageTableBody");
  if (storageBody) storageBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-disk-act]");
    if (!btn) return;
    storageAction(btn.dataset.diskAct, btn.dataset.key);
  });
  const diskRefresh = $("btnDiskRefresh");
  if (diskRefresh) diskRefresh.onclick = () => loadStoragePage();
  const backupAll = $("btnBackupAll");
  if (backupAll) backupAll.onclick = async () => {
    if (backupAll.disabled) return;
    backupAll.disabled = true;
    try {
      const j = await apiToolBackup.create();
      toast(`已备份 ${Array.isArray(j.tools) ? j.tools.length : 0} 个工具：${j.file || ""}`);
      refreshOverview();
    } catch (e) { toast(e.message, true); }
    finally { backupAll.disabled = false; }
  };

  // 备份与恢复页
  const bkList = $("backupList");
  if (bkList) {
    bkList.addEventListener("change", (e) => {
      const allCb = e.target.closest("[data-bk-all]");
      if (allCb) {
        const b = toolBackups.find((x) => (x.file || ("tools-" + x.ts + ".zip")) === allCb.dataset.bkAll);
        if (!b) return;
        const file = b.file || ("tools-" + b.ts + ".zip");
        const set = new Set(Array.isArray(b.tools) ? b.tools : []);
        if (allCb.checked) tbSelected[file] = set;
        else delete tbSelected[file];
        renderToolBackups();
        return;
      }
      const toolCb = e.target.closest("[data-bk-tool]");
      if (toolCb) {
        const file = toolCb.dataset.bkTool, toolId = toolCb.dataset.tool;
        const set = tbSelected[file] || new Set();
        if (toolCb.checked) set.add(toolId); else set.delete(toolId);
        if (set.size) tbSelected[file] = set; else delete tbSelected[file];
        renderToolBackups();
      }
    });
    bkList.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-bk-act]");
      if (!btn) return;
      const file = btn.dataset.file;
      if (btn.dataset.bkAct === "download") {
        try { await apiToolBackup.download(file); toast(`已开始下载：${file}`); } catch (err) { toast(err.message, true); }
      } else if (btn.dataset.bkAct === "delete") {
        const res = await confirmDialog({
          title: "删除工具备份",
          desc: `将删除备份文件 <code>${esc(file)}</code>，删除后不可恢复。确认继续？`,
          confirmText: "删除备份", danger: true,
        });
        if (!res.ok) return;
        try {
          await apiToolBackup.del(file);
          toast(`已删除备份：${file}`);
          await loadBackupPage();
        } catch (err) { toast(err.message, true); }
      }
    });
  }
  const checkAll = $("backupCheckAll");
  if (checkAll) checkAll.addEventListener("change", () => {
    if (checkAll.checked) {
      toolBackups.forEach((b) => {
        const file = b.file || ("tools-" + b.ts + ".zip");
        tbSelected[file] = new Set(Array.isArray(b.tools) ? b.tools : []);
      });
    } else {
      Object.keys(tbSelected).forEach((k) => delete tbSelected[k]);
    }
    renderToolBackups();
  });
  const restoreSel = $("btnRestoreSelected");
  if (restoreSel) restoreSel.onclick = backupRestoreSelected;
  const bkRefresh = $("btnBackupRefresh");
  if (bkRefresh) bkRefresh.onclick = () => loadBackupPage();
  const bkNow = $("btnBackupNow");
  if (bkNow) bkNow.onclick = backupCreateNow;
  const pbNow = $("btnPlatformBackup");
  if (pbNow) pbNow.onclick = platformBackupCreate;
  const pbRestore = $("btnPlatformRestore");
  if (pbRestore) pbRestore.onclick = platformRestoreSelected;
  const wdSave = $("btnSaveWebdav");
  if (wdSave) wdSave.onclick = webdavSaveConfig;
  const wdTest = $("btnTestWebdav");
  if (wdTest) wdTest.onclick = webdavTest;
  const wdUpload = $("btnUploadWebdav");
  if (wdUpload) wdUpload.onclick = webdavUploadLatest;

  // 能力与授权页
  const capBody = $("capToolsBody");
  if (capBody) capBody.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cap-act]");
    if (!btn) return;
    capAction(btn.dataset.capAct, btn.dataset.id, btn.dataset.scope, btn.dataset.rev || "");
  });
  const capRefresh = $("btnCapRefresh");
  if (capRefresh) capRefresh.onclick = () => loadCapsPage();

  // 功能开关页
  const saveMod = $("btnSaveModules");
  if (saveMod) saveMod.onclick = saveModules;
  const resetMod = $("btnResetModules");
  if (resetMod) resetMod.onclick = () => {
    modulesDraft = { ...publicModules };
    renderModules();
    toast("已还原为已保存的开关");
  };

  // 管理员密码页
  const saveAuth = $("btnSaveAuth");
  if (saveAuth) saveAuth.onclick = saveAuthPassword;
  const clearAuth = $("btnClearAuth");
  if (clearAuth) clearAuth.onclick = clearAuthPassword;
  const authConfirm = $("authConfirm");
  if (authConfirm) authConfirm.addEventListener("keydown", (e) => { if (e.key === "Enter") saveAuthPassword(); });
})();
