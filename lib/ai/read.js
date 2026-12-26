// lib/ai/read.js - 只读数据执行器（仅访问本机工具 127.0.0.1:<port>）
// 安全边界：固定 GET、禁止重定向、5s 超时、512KB 上限、内容类型白名单、
// 不转发调用方 Authorization/Cookie；任何声明错误/未运行/异常响应都 fail closed。
import { getReadSource } from "./catalog.js";
import { AI_READ_TIMEOUT_MS, AI_READ_MAX_BYTES } from "./contract.js";
import * as manager from "../core/manager.js";

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function checkContentType(format, contentType) {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!ct) return "响应缺少 Content-Type";
  if (format === "json") {
    if (ct === "application/json" || ct.endsWith("+json")) return "";
    return `期望 JSON 响应，实际 Content-Type=${ct}`;
  }
  if (format === "markdown") {
    if (ct === "text/markdown" || ct === "text/x-markdown" || ct === "text/plain") return "";
    return `期望 Markdown/纯文本响应，实际 Content-Type=${ct}`;
  }
  if (ct === "text/plain") return "";
  return `期望纯文本响应，实际 Content-Type=${ct}`;
}

async function readLimitedBody(res, maxBytes) {
  const lenHeader = res.headers && res.headers.get ? res.headers.get("content-length") : null;
  const declared = lenHeader === null || lenHeader === undefined ? NaN : Number(lenHeader);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel?.(); } catch {}
    throw httpError(502, `工具响应过大（声明 ${declared} 字节，上限 ${maxBytes} 字节）`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw httpError(502, `工具响应过大（超过 ${maxBytes} 字节上限）`);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (e) {
    if (e && Number.isInteger(e.status)) throw e;
    throw httpError(502, "读取工具响应失败: " + (e && e.message ? e.message : String(e)));
  }
  return Buffer.concat(chunks, total);
}

/**
 * 对单个已声明 source 执行只读 GET。假定调用方已完成声明校验；
 * opts 仅供内部/测试调整超时与上限，不暴露给 AI 工具参数。
 */
export async function readSource(tool, source, opts = {}) {
  if (!tool || !Number.isInteger(tool.port) || tool.port <= 0 || tool.port > 65535) {
    throw httpError(503, "工具端口无效，无法读取数据");
  }
  if (!source || !source.path || !source.format) throw httpError(400, "数据源声明不完整");
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : AI_READ_TIMEOUT_MS;
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : AI_READ_MAX_BYTES;
  const fetchImpl = opts.fetchImpl || fetch;
  const url = `http://127.0.0.1:${tool.port}${source.path}`;

  let res;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/json, text/markdown;q=0.9, text/plain;q=0.8",
        "User-Agent": "tools-center-ai-read/1",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw httpError(504, `读取工具数据超时（${timeoutMs}ms）`);
    }
    throw httpError(502, "请求本地工具失败: " + (e && e.message ? e.message : String(e)));
  }

  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    try { await res.body?.cancel?.(); } catch {}
    throw httpError(502, "工具返回重定向，已拒绝（只读执行器不跟随重定向）");
  }
  if (res.status !== 200) {
    try { await res.body?.cancel?.(); } catch {}
    throw httpError(502, `工具返回 HTTP ${res.status}`);
  }
  const ctErr = checkContentType(source.format, res.headers && res.headers.get ? res.headers.get("content-type") : "");
  if (ctErr) {
    try { await res.body?.cancel?.(); } catch {}
    throw httpError(502, `${ctErr}（数据源 ${tool.id}/${source.id}）`);
  }
  const buf = await readLimitedBody(res, maxBytes);
  const text = buf.toString("utf8");
  const base = {
    tool: tool.id,
    source: source.id,
    title: source.title,
    format: source.format,
    fetchedAt: new Date().toISOString(),
  };
  if (source.format === "json") {
    let data;
    try { data = JSON.parse(text); }
    catch { throw httpError(502, `数据源 ${tool.id}/${source.id} 返回不是合法 JSON`); }
    return { ...base, data };
  }
  return { ...base, text };
}

/** 平台 AI/MCP 调用入口：先确认工具存在、声明合法且正在运行，再执行只读 GET */
export async function readToolData(toolId, sourceId, opts = {}) {
  const { tool, source } = getReadSource(toolId, sourceId);
  const st = manager.statusOf(tool);
  if (st.paused || st.status !== "running") {
    throw httpError(503, `工具未运行，无法读取数据（${tool.id} 当前状态：${st.status}${st.paused ? " / paused" : ""}）`);
  }
  if (st.health === "down") {
    throw httpError(503, `工具健康检查未通过，暂不读取数据（${tool.id}）`);
  }
  const audit = (result, error) => {
    if (opts.quiet) return;
    const who = opts.caller ? ` token=${String(opts.caller).slice(0, 12)}` : "";
    if (error) console.log(`[ai-read]${who} ${tool.id}/${source.id} error=${error.status || ""} ${error.message || String(error)}`);
    else console.log(`[ai-read]${who} ${tool.id}/${source.id} ok format=${result.format}`);
  };
  try {
    const result = await readSource(tool, source, opts);
    audit(result, null);
    return result;
  } catch (e) {
    audit(null, e);
    throw e;
  }
}