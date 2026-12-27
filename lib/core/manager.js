// lib/core/manager.js - 进程监督/对账器（仅 app 型）
// 唯一对账入口 reconcile/reconcileAll：比较配置指纹与真实进程，串行于 per-tool 锁内：
//   - 启动/停止/配置变更（cmd/port/env/health/restart/cwd/目录）统一走同一状态机
//   - 子进程退出/错误回调校验 generation 与 rec.proc === child，旧进程不会污染新状态
//   - 停止等待真正退出（SIGTERM grace → SIGKILL），不提前清 rec.proc，避免并发双进程
//   - 健康探测统一 probeHealth 并立即写回 rec.health；retries 仅健康稳定运行后重置
//   - 崩溃拉起指数退避；连续失败标记 error 停止拉起，等待手动重启/配置变更
import { spawn } from "node:child_process";
import path from "node:path";
import { CONFIG } from "./config.js";
import { listTools, getTool } from "./registry.js";
import { attachLog, detachLog } from "./logger.js";
import { withToolLock } from "./tool-lock.js";
import { revisionOfTool } from "./tool-revision.js";
import { issueToken, revokeForTool } from "../capabilities/tokens.js";
import { effectiveBrowserScope } from "../capabilities/grants.js";
import { BASE_RUNTIME_SCOPES } from "../capabilities/scopes.js";
import { ensureToolDataDir } from "../capabilities/storage/index.js";

// id -> { proc, gen, retries, timer, stableTimer, stopped, status, health, error, fingerprint, startedAt }
const run = new Map();
const RETRIES_STABLE_MS = 3000; // 健康运行超过该时长才清零 crash 计数（禁止 spawn 即重置）
const HEALTH_WAIT_MS = CONFIG.HEALTH_WAIT_MS || 8000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function newRec() {
  return {
    proc: null, gen: 0, retries: 0, timer: null, stableTimer: null,
    stopped: true, status: "stopped", health: "unknown", error: "",
    fingerprint: "", startedAt: 0, toolId: "",
  };
}

function sortedEnv(env) {
  return Object.keys(env || {}).sort().map((k) => [k, String(env[k])]);
}

/** 归一化配置指纹：决定是否需要重启进程 */
function fingerprint(tool) {
  return JSON.stringify({
    type: tool.type,
    dir: tool.dir || "",
    cmd: Array.isArray(tool.cmd) ? tool.cmd : [],
    cwd: tool.cwd || ".",
    env: sortedEnv(tool.env),
    port: tool.port ?? null,
    health: tool.health || "",
    restart: tool.restart || "always",
    paused: !!tool.paused,
    valid: !!tool.valid,
  });
}

function clearTimers(rec) {
  if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
  if (rec.stableTimer) { clearTimeout(rec.stableTimer); rec.stableTimer = null; }
}

function isHealthyState(tool, rec) {
  if (!rec || !rec.proc || rec.status !== "running") return false;
  if (!tool.health) return true;
  return rec.health === "ok";
}

/** 停止子进程并等待退出：SIGTERM → grace 后 SIGKILL → 再等 1s；保留 rec.proc 直到真正退出 */
function stopChild(rec) {
  return new Promise((resolve) => {
    if (!rec) return resolve();
    rec.stopped = true;
    if (rec.toolId) revokeForTool(rec.toolId);
    clearTimers(rec);
    const child = rec.proc;
    if (!child) {
      rec.proc = null;
      rec.status = "stopped";
      rec.health = "unknown";
      return resolve();
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      rec.proc = null;
      rec.gen += 1;
      rec.status = "stopped";
      rec.health = "unknown";
      return resolve();
    }
    rec.status = "stopping";
    let done = false;
    let grace = null;
    let hard = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (grace) clearTimeout(grace);
      if (hard) clearTimeout(hard);
      try { child.removeListener("exit", finish); } catch {}
      try { child.removeListener("error", finish); } catch {}
      resolve();
    };
    child.once("exit", finish);
    child.once("error", finish);
    try { child.kill("SIGTERM"); } catch { finish(); return; }
    grace = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* 可能已退出 */ }
      hard = setTimeout(finish, 1000);
    }, CONFIG.SIGTERM_GRACE_MS);
  }).then(() => {
    if (!rec) return;
    rec.proc = null;
    rec.gen += 1; // 使旧进程迟到的 exit/error 回调失效
    rec.status = "stopped";
    rec.health = "unknown";
    clearTimers(rec);
  });
}

/** 子进程基础环境：过滤平台自身密钥/内部配置，避免工具进程直接继承 worker 令牌等平台秘密 */
function childBaseEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION/i.test(k)) { delete env[k]; continue; }
    if (k.startsWith("CAP_") || k.startsWith("BROWSER_")) delete env[k];
  }
  return env;
}

/** 每次进程启动时动态签发运行时令牌（不写入 scanTools 生成的 tool.env，随停止/重启失效） */
function runtimeCapabilityEnv(tool) {
  const revision = revisionOfTool(tool);
  const scopes = [...BASE_RUNTIME_SCOPES];
  const caps = Array.isArray(tool.capabilities) ? tool.capabilities : [];
  if (caps.includes("storage")) scopes.push("storage");
  const browserScope = effectiveBrowserScope(tool, revision);
  if (browserScope) scopes.push(browserScope);
  revokeForTool(tool.id);
  const { token } = issueToken({
    subject: `tool:${tool.id}`,
    toolId: tool.id,
    revision: revision || "",
    scopes,
  });
  return {
    CAP_BROKER_URL: `http://127.0.0.1:${CONFIG.PORT}/api/capabilities/runtime`,
    CAP_TOKEN: token,
  };
}

/** 拉起一个子进程；返回 child（失败返回 null，rec.status=error） */
function spawnChild(tool, rec, { resetRetries = false } = {}) {
  clearTimers(rec);
  if (resetRetries) rec.retries = 0;
  rec.stopped = false;
  rec.error = "";
  rec.status = "starting";
  rec.health = "unknown";
  rec.fingerprint = fingerprint(tool);
  rec.startedAt = Date.now();
  rec.toolId = tool.id;

  if (!Array.isArray(tool.cmd) || !tool.cmd.length || typeof tool.cmd[0] !== "string") {
    rec.status = "error";
    rec.error = "cmd 配置无效";
    return null;
  }
  const argv0 = tool.cmd[0];
  const args = tool.cmd.slice(1);
  const exe = (argv0 === "node" || argv0 === "node.exe") ? process.execPath : argv0;
  // storage 声明即保证：先准备专属数据目录，再签发令牌/启动进程；失败则拒绝启动并暴露明确错误
  const caps = Array.isArray(tool.capabilities) ? tool.capabilities : [];
  if (caps.includes("storage")) {
    try {
      ensureToolDataDir(tool.id);
    } catch (e) {
      rec.status = "error";
      rec.health = "down";
      rec.error = "存储目录准备失败: " + (e && e.message ? e.message : String(e));
      return null;
    }
  }
  let child;
  try {
    const capEnv = runtimeCapabilityEnv(tool);
    child = spawn(exe, args, {
      cwd: path.join(tool.dir, tool.cwd),
      env: { ...childBaseEnv(), WB_COLLECTOR: "file", ...tool.env, ...capEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    revokeForTool(tool.id);
    rec.status = "error";
    rec.error = e.message || String(e);
    return null;
  }
  const gen = ++rec.gen;
  rec.proc = child;
  try { attachLog(tool, child); } catch { /* 日志失败不影响进程托管 */ }

  let gone = false;
  const onGone = (kind, code, err = null) => {
    if (gone) return;
    gone = true;
    // 核心校验：旧 generation / 已被替换的 child 不得改动当前运行记录
    if (rec.proc !== child || rec.gen !== gen) return;
    if (rec.toolId) revokeForTool(rec.toolId);
    rec.proc = null;
    if (rec.stableTimer) { clearTimeout(rec.stableTimer); rec.stableTimer = null; }
    if (kind === "error") {
      rec.status = "error";
      rec.error = err && err.message ? err.message : String(err || "子进程错误");
      rec.health = "down";
      return;
    }
    if (rec.stopped) { rec.status = "stopped"; rec.health = "unknown"; return; }
    const latest = getTool(tool.id) || tool;
    if (latest.paused) { rec.status = "stopped"; rec.health = "unknown"; return; }
    const shouldRestart = latest.restart === "always" || (latest.restart === "on-failure" && code !== 0);
    if (!shouldRestart) { rec.status = "stopped"; rec.health = "down"; return; }
    rec.retries += 1;
    if (rec.retries > CONFIG.RESTART_MAX_FAILS) {
      rec.status = "error";
      rec.error = `连续启动失败 ${rec.retries} 次,已停止拉起`;
      rec.health = "down";
      return;
    }
    const delay = Math.min(CONFIG.RESTART_BACKOFF_BASE_MS * 2 ** (rec.retries - 1), CONFIG.RESTART_BACKOFF_MAX_MS);
    rec.status = `restarting(${rec.retries})`;
    rec.health = "down";
    rec.timer = setTimeout(() => {
      rec.timer = null;
      if (rec.gen !== gen || rec.stopped) return;
      reconcile(latest.id).catch(() => {});
    }, delay);
  };

  child.on("spawn", () => {
    if (rec.proc !== child || rec.gen !== gen) return;
    rec.status = "running";
    rec.health = tool.health ? "unknown" : "unknown";
    // 稳定计时器：运行足够久且健康（无 health 声明视为健康）后清零崩溃计数
    rec.stableTimer = setTimeout(() => {
      if (rec.proc !== child || rec.gen !== gen || rec.status !== "running") return;
      if (!tool.health || rec.health === "ok") rec.retries = 0;
    }, RETRIES_STABLE_MS);
    if (rec.stableTimer.unref) rec.stableTimer.unref();
  });
  child.on("error", (e) => onGone("error", null, e));
  child.on("exit", (code) => onGone("exit", code));
  return child;
}

/** 单次健康探测：立即写回 rec.health；健康且已稳定运行才清零 retries */
async function probeHealthInternal(tool, rec, child) {
  if (!rec || rec.proc !== child) return false;
  if (!tool.health) {
    const ok = rec.status === "running";
    rec.health = ok ? "ok" : "down";
    if (ok && Date.now() - rec.startedAt >= RETRIES_STABLE_MS) rec.retries = 0;
    return ok;
  }
  let ok = false;
  try {
    const r = await fetch(`http://127.0.0.1:${tool.port}${tool.health}`, {
      signal: AbortSignal.timeout(CONFIG.HEALTH_TIMEOUT_MS),
    });
    ok = r.ok;
  } catch { ok = false; }
  if (rec.proc === child && rec.gen !== undefined) {
    rec.health = ok ? "ok" : "down";
    if (ok && rec.status === "running" && Date.now() - rec.startedAt >= RETRIES_STABLE_MS) rec.retries = 0;
  }
  return ok;
}

/** 对外：对当前运行中的 app 工具做一次健康探测（健康检查轮询用） */
export async function probeHealth(tool) {
  if (!tool || tool.type !== "app") return false;
  const rec = run.get(tool.id);
  if (!rec || !rec.proc) return false;
  return probeHealthInternal(tool, rec, rec.proc);
}

async function waitHealthyFor(tool, rec, child, timeoutMs = HEALTH_WAIT_MS) {
  if (!tool.health) {
    await sleep(300);
    if (rec.proc !== child) return false;
    if (rec.status !== "running") return false;
    rec.health = "ok";
    return true;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (rec.proc !== child || rec.status === "error") return false;
    if (await probeHealthInternal(tool, rec, child)) return true;
    await sleep(250);
  }
  return false;
}

/** 对外：等待当前进程健康（无进程时先对账启动） */
export async function waitHealthy(tool, timeoutMs = HEALTH_WAIT_MS) {
  if (!tool || tool.type !== "app") return true;
  const rec = run.get(tool.id);
  if (rec && rec.proc) return waitHealthyFor(tool, rec, rec.proc, timeoutMs);
  const r = await reconcile(tool);
  return !!(r && r.healthy);
}

/**
 * 统一对账：串行于 per-tool 锁内，使真实进程与 tool spec 一致。
 * 返回 { changed, started, healthy, ok, status, health, paused?, error? } 或 null（非 app/已删除）
 */
export async function reconcile(toolOrId) {
  const id = typeof toolOrId === "string" ? toolOrId : (toolOrId && toolOrId.id);
  if (!id) return null;
  return withToolLock(id, async () => {
    const tool = getTool(id);
    let rec = run.get(id);
    if (!tool || tool.type !== "app" || !tool.valid) {
      if (rec) {
        await stopChild(rec);
        try { detachLog(id); } catch {}
        run.delete(id);
      }
      return null;
    }
    if (!rec) { rec = newRec(); run.set(id, rec); }

    const fp = fingerprint(tool);
    const fpChanged = rec.fingerprint !== fp;

    if (tool.paused) {
      if (rec.proc) await stopChild(rec);
      clearTimers(rec);
      rec.fingerprint = fp;
      rec.status = "stopped";
      rec.health = "unknown";
      return { changed: true, started: false, healthy: false, ok: true, paused: true, status: rec.status, health: rec.health };
    }

    if (rec.proc) {
      if (!fpChanged) {
        return {
          changed: false, started: false, healthy: isHealthyState(tool, rec), ok: true,
          status: rec.status, health: rec.health, error: rec.error || "",
        };
      }
      // 配置变更（cmd/port/env/health/cwd/目录等）：等待旧进程退出后再按新配置拉起
      await stopChild(rec);
    } else if (rec.timer) {
      // 正在退避等待：不要抢先打断退避
      return {
        changed: false, started: false, healthy: false, ok: true,
        status: rec.status, health: rec.health, error: rec.error || "",
      };
    } else if (!fpChanged && rec.status === "error") {
      // 连续失败/启动失败已停止拉起：仅手动 restart 或配置变更才重新尝试
      return {
        changed: false, started: false, healthy: false, ok: false,
        status: rec.status, health: rec.health, error: rec.error || "",
      };
    }

    if (fpChanged) rec.retries = 0;
    const child = spawnChild(tool, rec, { resetRetries: fpChanged });
    if (!child) {
      return { changed: true, started: false, healthy: false, ok: false, status: rec.status, health: rec.health, error: rec.error };
    }
    const healthy = await waitHealthyFor(tool, rec, child);
    return {
      changed: true, started: true, healthy, ok: healthy,
      status: rec.status, health: rec.health, error: rec.error || "",
    };
  });
}

/** 对所有已注册 app 工具对账（并行各工具锁内执行） */
export async function reconcileAll() {
  const tools = listTools().filter((t) => t.type === "app");
  const alive = new Set(tools.filter((t) => t.valid).map((t) => t.id));
  // 清理已被删除/无效的旧进程记录
  const orphanIds = [...run.keys()].filter((id) => !alive.has(id));
  await Promise.all(orphanIds.map((id) => withToolLock(id, async () => {
    const rec = run.get(id);
    if (!rec) return;
    await stopChild(rec);
    try { detachLog(id); } catch {}
    run.delete(id);
  })));
  const results = await Promise.all(tools.map((t) => (t.valid ? reconcile(t) : null)));
  return results.filter(Boolean);
}

/** 优雅停止（锁内）：等待进程真正退出，取消退避定时器 */
export async function stop(toolOrId) {
  const id = typeof toolOrId === "string" ? toolOrId : (toolOrId && toolOrId.id);
  if (!id) return { id: "", status: "stopped", health: "unknown" };
  return withToolLock(id, async () => {
    const rec = run.get(id);
    if (rec) await stopChild(rec);
    return { id, status: "stopped", health: "unknown" };
  });
}

/** 启动全部有效 app 型工具（兼容旧调用；异步对账，不阻塞启动） */
export function startAll() {
  return reconcileAll();
}

/** reload / 扫描后同步（兼容旧接口）：返回 Promise，旧调用方不 await 也会异步完成 */
export function sync() {
  return reconcileAll();
}

/** 重启（锁内、等待健康）：手动操作无条件清零崩溃计数并重新拉起 */
export async function restart(toolOrId) {
  const id = typeof toolOrId === "string" ? toolOrId : (toolOrId && toolOrId.id);
  if (!id) return { ok: false, healthy: false, error: "缺少工具 id" };
  return withToolLock(id, async () => {
    const tool = getTool(id) || (typeof toolOrId === "object" ? toolOrId : null);
    if (!tool || tool.type !== "app" || !tool.valid) {
      return { ok: false, healthy: false, error: "工具不存在或不是有效 app 型" };
    }
    let rec = run.get(id);
    if (!rec) { rec = newRec(); run.set(id, rec); }
    await stopChild(rec);
    rec.retries = 0;
    rec.error = "";
    if (tool.paused) {
      rec.fingerprint = fingerprint(tool);
      rec.status = "stopped";
      rec.health = "unknown";
      return { ok: true, healthy: false, paused: true, status: rec.status, health: rec.health };
    }
    const child = spawnChild(tool, rec, { resetRetries: true });
    if (!child) return { ok: false, healthy: false, status: rec.status, health: rec.health, error: rec.error };
    const healthy = await waitHealthyFor(tool, rec, child);
    return { ok: healthy, healthy, status: rec.status, health: rec.health, error: rec.error || "" };
  });
}

/** 健康检查轮询：对 running 且声明 health 的工具 GET http://127.0.0.1:<port><health> */
export function startHealthLoop() {
  setInterval(healthCheck, CONFIG.HEALTH_INTERVAL_MS);
  setTimeout(healthCheck, 1500); // 启动后先探一次
}

async function healthCheck() {
  await Promise.all(listTools().map(async (t) => {
    if (t.type !== "app" || !t.valid || !t.health || t.paused) return;
    const rec = run.get(t.id);
    if (!rec) return;
    if (!rec.proc) {
      if (rec.status === "running" || rec.status === "starting") { rec.health = "down"; if (rec.status === "running") rec.status = "stopped"; }
      return;
    }
    await probeHealth(t);
  }));
}

/** 对外状态视图(从 run 读取,与 spec 解耦) */
export function statusOf(tool) {
  if (tool.type === "link") return { id: tool.id, status: tool.valid ? "link" : "invalid", health: "unknown", error: "", paused: false };
  if (tool.type === "static") return { id: tool.id, status: tool.valid ? "static" : "invalid", health: tool.valid ? "ok" : "unknown", error: "", paused: false };
  const rec = run.get(tool.id);
  return {
    id: tool.id,
    status: rec ? rec.status : "stopped",
    health: rec ? rec.health : "unknown",
    error: rec ? rec.error : "",
    paused: !!tool.paused,
  };
}
