// public/js/ui.js - 基础 UI 工具:DOM 助手/转义/轻提示/复制/弹窗/确认框/管理员验证框/尺寸与时间格式化
const $ = (id) => document.getElementById(id);

/** HTML 转义(防注入) */
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------- 轻提示 ---------- */
function toast(msg, isErr = false) {
  const wrap = $("toastWrap");
  if (!wrap) return;
  const el = document.createElement("div");
  el.className = "toast" + (isErr ? " err" : "");
  el.textContent = String(msg ?? "");
  wrap.appendChild(el);
  setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity .2s"; }, 2600);
  setTimeout(() => el.remove(), 2900);
}

/** 复制文本:安全上下文用 Clipboard API,非安全上下文(如 http://192.168.x.x)回退 textarea + execCommand */
async function copyText(text, okMsg = "已复制") {
  const val = String(text ?? "");
  if (!val) { toast("没有可复制的内容", true); return false; }
  let ok = false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try { await navigator.clipboard.writeText(val); ok = true; } catch {}
  }
  if (!ok) {
    const ta = document.createElement("textarea");
    ta.value = val;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, val.length);
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
  }
  if (ok) toast(okMsg);
  else toast("复制失败，请手动选择复制", true);
  return ok;
}

/** 工具图标渲染:支持 emoji 文本或 http(s)/data:image 图片 */
function iconHtml(icon, cls = "") {
  const s = String(icon || "");
  if (!s) return "🧰";
  if (/^(https?:\/\/|data:image\/)/.test(s)) {
    return `<img class="${esc(cls)}" src="${esc(s)}" alt="" loading="lazy" onerror="this.style.display='none'">`;
  }
  return esc(s);
}

/* ---------- 尺寸/时间格式化 ---------- */
function fmtSize(n) {
  const v = Number(n) || 0;
  if (v <= 0) return "0 B";
  if (v < 1024) return v + " B";
  if (v < 1048576) return Math.round(v / 1024) + " KB";
  if (v < 1073741824) return (v / 1048576).toFixed(1) + " MB";
  return (v / 1073741824).toFixed(2) + " GB";
}

function _pad2(n) { return String(n).padStart(2, "0"); }
function fmtDateTime(date, withSec = true) {
  if (!(date instanceof Date) || isNaN(date.getTime())) return "";
  const base = `${date.getFullYear()}-${_pad2(date.getMonth() + 1)}-${_pad2(date.getDate())} ${_pad2(date.getHours())}:${_pad2(date.getMinutes())}`;
  return withSec ? `${base}:${_pad2(date.getSeconds())}` : base;
}

/** ISO 时间(令牌创建/使用等) → 本地可读时间 */
function fmtIsoTime(iso, withSec = false) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso).replace("T", " ").replace("Z", "").slice(0, withSec ? 19 : 16);
  return fmtDateTime(d, withSec);
}

/** 备份名/ts 中提取可排序的 ISO 时间键(AI 工具备份 ts 可能带 tool-<id>- 前缀) */
function backupSortKey(tsOrFile) {
  const s = String(tsOrFile || "");
  const m = s.match(/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/);
  return m ? m[1] : s;
}

/** 备份目录名/文件名中的时间戳 → 本地可读时间 */
function fmtBackupTs(ts) {
  const raw = String(ts || "").replace(/^tools-/, "").replace(/\.zip$/, "");
  if (!raw) return "—";
  const m = raw.match(/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/);
  if (m) {
    const p = m[1].match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/);
    const d = new Date(`${p[1]}T${p[2]}:${p[3]}:${p[4]}.${p[5]}Z`);
    if (!isNaN(d.getTime())) return fmtDateTime(d, true);
  }
  return raw.replace("T", " ").replace("Z", "").slice(0, 19);
}

/* ---------- 通用弹窗 ---------- */
let modalOpen = false;
let modalOnClose = null;

function openModal(html, cls = "", opts = {}) {
  if (modalOpen) closeModal();
  const box = $("modalBox");
  box.className = "modal" + (cls ? " " + cls : "");
  box.innerHTML = html;
  modalOnClose = typeof opts.onClose === "function" ? opts.onClose : null;
  $("modalMask").classList.add("show");
  document.body.classList.add("modal-open");
  modalOpen = true;
}

function closeModal() {
  if (!modalOpen) return;
  modalOpen = false;
  const cb = modalOnClose;
  modalOnClose = null;
  $("modalMask").classList.remove("show");
  $("modalBox").innerHTML = "";
  $("modalBox").className = "modal";
  document.body.classList.remove("modal-open");
  if (cb) { try { cb(); } catch {} }
}

/**
 * 确认弹窗(Promise):resolve { ok:boolean, pass:string }
 * needPass=true 时显示管理员密码输入框;desc 以 HTML 插入(调用方负责转义用户输入)
 */
function confirmDialog(opts = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (settled) return; settled = true; resolve(val); };
    const {
      title = "确认操作", desc = "", confirmText = "确认", cancelText = "取消",
      danger = false, needPass = false,
    } = opts;
    openModal(`
      <div class="modal-head">
        <div><h3>${esc(title)}</h3></div>
        <button class="icon-btn" data-close title="关闭">✕</button>
      </div>
      <div class="modal-body">
        <div class="warn-box">${desc}</div>
        ${needPass ? `
          <label class="field"><span>管理员密码</span>
            <input type="password" id="confirmPass" placeholder="输入管理员密码确认" autocomplete="current-password">
            <span class="field-hint">已设置管理员密码，敏感操作需要验证。</span>
          </label>` : '<div class="field-hint">当前未设置管理员密码，无需密码即可执行。</div>'}
      </div>
      <div class="modal-foot">
        <button class="btn" data-close>${esc(cancelText)}</button>
        <button class="btn ${danger ? "danger" : "primary"}" id="confirmDlgOk">${esc(confirmText)}</button>
      </div>`, "narrow", { onClose: () => done({ ok: false, pass: "" }) });

    const submit = () => {
      const passEl = $("confirmPass");
      const pass = passEl ? passEl.value.trim() : "";
      if (needPass && !pass) { toast("请输入管理员密码", true); if (passEl) passEl.focus(); return; }
      done({ ok: true, pass });
      closeModal();
    };
    $("confirmDlgOk").onclick = submit;
    const passEl = $("confirmPass");
    if (passEl) {
      passEl.onkeydown = (e) => { if (e.key === "Enter") submit(); };
      setTimeout(() => passEl.focus(), 60);
    }
  });
}

/* ---------- 管理员密码验证框(独立顶层弹窗) ---------- */
let passPromptResolve = null;

function submitPassPrompt() {
  const input = $("passPromptInput");
  const val = (input && input.value || "").trim();
  if (!val) { toast("请输入管理员密码", true); if (input) input.focus(); return; }
  const r = passPromptResolve;
  passPromptResolve = null;
  $("passPromptMask").classList.remove("show");
  if (input) input.value = "";
  if (r) r(val);
}

function cancelPassPrompt() {
  const r = passPromptResolve;
  passPromptResolve = null;
  $("passPromptMask").classList.remove("show");
  const input = $("passPromptInput");
  if (input) input.value = "";
  if (r) r(null);
}

/** 弹出管理员密码输入框;resolve 输入值或 null(取消) */
function askAdminPass(message) {
  return new Promise((resolve) => {
    if (passPromptResolve) { const old = passPromptResolve; passPromptResolve = null; old(null); }
    passPromptResolve = resolve;
    $("passPromptMsg").textContent = message || "请输入管理员密码以继续。";
    const input = $("passPromptInput");
    input.value = "";
    $("passPromptMask").classList.add("show");
    setTimeout(() => input.focus(), 60);
  });
}
window.askAdminPass = askAdminPass;

/* ---------- 弹窗/验证框事件绑定 ---------- */
document.addEventListener("click", (e) => {
  const mask = e.target.closest ? e.target.closest(".modal-mask") : null;
  if (!mask) return;
  // 点击遮罩空白处关闭
  if (e.target === mask) {
    if (mask.id === "modalMask") closeModal();
    else if (mask.id === "passPromptMask") cancelPassPrompt();
    return;
  }
  if (mask.id === "modalMask") {
    const closeBtn = e.target.closest("[data-close]");
    if (closeBtn) { closeModal(); return; }
  } else if (mask.id === "passPromptMask") {
    if (e.target.closest("#passPromptOk")) submitPassPrompt();
    else if (e.target.closest("#passPromptCancel")) cancelPassPrompt();
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (passPromptResolve) { cancelPassPrompt(); return; }
  if (modalOpen) { closeModal(); return; }
  if (typeof closeSheet === "function") closeSheet();
});

(function bindPassPromptKeys() {
  const input = $("passPromptInput");
  if (input) input.addEventListener("keydown", (e) => { if (e.key === "Enter") submitPassPrompt(); });
})();
