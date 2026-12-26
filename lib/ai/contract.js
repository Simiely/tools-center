// lib/ai/contract.js - AI 只读数据声明契约（唯一校验与归一化入口）
// 设计：manifest.json 的 ai.read 是唯一权威声明源；本模块不依赖注册表/HTTP/MCP，
// 便于 catalog、read、deploy 与测试共用，避免循环依赖与重复校验。
// v1 封闭字段集，未知字段直接拒绝，避免拼写错误被静默忽略（Crash Early）。

export const AI_CONTRACT_VERSION = 1;
export const AI_READ_FORMATS = ["json", "text", "markdown"];
export const AI_MAX_READ_SOURCES = 20;
export const AI_READ_TIMEOUT_MS = 5000;
export const AI_READ_MAX_BYTES = 512 * 1024;

const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PATH_RE = /^\/[A-Za-z0-9._~\-/]*$/;
const ALLOWED_AI_KEYS = new Set(["version", "read"]);
const ALLOWED_SOURCE_KEYS = new Set(["id", "title", "description", "path", "format"]);

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function validatePath(raw) {
  if (typeof raw !== "string") return { ok: false, error: "path 需为字符串" };
  const p = raw.trim();
  if (!p) return { ok: false, error: "path 不能为空" };
  if (p.length > 200) return { ok: false, error: "path 过长（最多 200 字符）" };
  if (!p.startsWith("/")) return { ok: false, error: "path 需以 / 开头" };
  if (p.endsWith("/")) return { ok: false, error: "path 不能以 / 结尾" };
  if (!PATH_RE.test(p)) return { ok: false, error: "path 含不允许字符（仅允许字母、数字、._~- 与 /，拒绝 ? # % \\ 等）" };
  if (p.includes("//")) return { ok: false, error: "path 不能包含连续斜杠" };
  const segs = p.slice(1).split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || s.startsWith("."))) {
    return { ok: false, error: "path 不能包含空段、. / .. 或点开头隐藏段" };
  }
  return { ok: true, path: p };
}

/**
 * 校验并归一化 ai 声明。
 * @returns {{ok:boolean, present:boolean, ai:null|{version:number, read:Array}, errors:string[]}}
 */
export function validateAiContract(raw) {
  if (raw === undefined) return { ok: true, present: false, ai: null, errors: [] };
  const errors = [];
  if (!isPlainObject(raw)) {
    return { ok: false, present: true, ai: null, errors: ["ai 需为对象"] };
  }
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_AI_KEYS.has(k)) errors.push(`ai.${k} 不是 v1 允许的字段`);
  }
  if (raw.version !== AI_CONTRACT_VERSION) {
    errors.push(`ai.version 仅支持 ${AI_CONTRACT_VERSION}（当前：${String(raw.version)}）`);
  }
  let read = [];
  if (!Array.isArray(raw.read)) {
    errors.push("ai.read 需为数组");
  } else if (raw.read.length > AI_MAX_READ_SOURCES) {
    errors.push(`ai.read 最多 ${AI_MAX_READ_SOURCES} 个数据源`);
  } else {
    const seen = new Set();
    raw.read.forEach((item, i) => {
      const prefix = `ai.read[${i}]`;
      if (!isPlainObject(item)) {
        errors.push(`${prefix} 需为对象`);
        return;
      }
      for (const k of Object.keys(item)) {
        if (!ALLOWED_SOURCE_KEYS.has(k)) errors.push(`${prefix}.${k} 不是 v1 允许的字段`);
      }
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!SOURCE_ID_RE.test(id)) errors.push(`${prefix}.id 需匹配 [a-z0-9-] 且不超过 40 字符`);
      else if (seen.has(id)) errors.push(`${prefix}.id 重复：${id}`);
      else seen.add(id);

      const title = typeof item.title === "string" ? item.title.trim() : "";
      if (!title) errors.push(`${prefix}.title 不能为空`);
      else if (title.length > 80) errors.push(`${prefix}.title 过长（最多 80 字符）`);

      let description = "";
      if (item.description !== undefined) {
        if (typeof item.description !== "string") errors.push(`${prefix}.description 需为字符串`);
        else {
          description = item.description.trim();
          if (description.length > 240) errors.push(`${prefix}.description 过长（最多 240 字符）`);
        }
      }

      const pathCheck = validatePath(item.path);
      if (!pathCheck.ok) errors.push(`${prefix}.path ${pathCheck.error}`);

      const format = item.format;
      if (!AI_READ_FORMATS.includes(format)) errors.push(`${prefix}.format 仅支持 ${AI_READ_FORMATS.join(" / ")}`);

      if (SOURCE_ID_RE.test(id) && title && pathCheck.ok && AI_READ_FORMATS.includes(format)) {
        read.push({ id, title, description, path: pathCheck.path, format });
      }
    });
  }
  if (errors.length) return { ok: false, present: true, ai: null, errors };
  return { ok: true, present: true, ai: { version: AI_CONTRACT_VERSION, read }, errors: [] };
}

export function formatMime(format) {
  if (format === "json") return "application/json";
  if (format === "markdown") return "text/markdown";
  return "text/plain";
}

/** 对外工具 schema：与校验逻辑保持字段一致；实际语义（路径安全/唯一性）由 validateAiContract 兜底 */
export const AI_CONTRACT_SCHEMA = {
  type: "object",
  description: "可选：声明 AI 可只读访问的数据源（仅 app 型工具，v1 固定 version:1）。每个数据源只允许站内路径，平台只向 127.0.0.1:<工具端口> 发 GET。",
  properties: {
    version: { type: "integer", enum: [AI_CONTRACT_VERSION], description: "契约版本，v1 固定为 1" },
    read: {
      type: "array",
      description: `只读数据源列表（最多 ${AI_MAX_READ_SOURCES} 个）`,
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "数据源 id（[a-z0-9-]），工具内唯一" },
          title: { type: "string", description: "数据源显示名称（最多 80 字）" },
          description: { type: "string", description: "数据源说明（可选，最多 240 字）" },
          path: { type: "string", description: "站内只读路径，以 / 开头，如 /api/metrics；拒绝 ..、?、#、协议/主机/端口" },
          format: { type: "string", enum: AI_READ_FORMATS, description: "返回格式" },
        },
        required: ["id", "title", "path", "format"],
        additionalProperties: false,
      },
    },
  },
  required: ["version", "read"],
  additionalProperties: false,
};