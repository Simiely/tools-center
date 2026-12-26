// lib/ai/catalog.js - 从注册表与 manifest.ai 聚合只读数据源目录
// 单一职责：声明解析（contract）→ 工具可见的 dataSources / 资源清单。
// 不改写工具运行状态、不接触 MCP URI 或 HTTP，协议适配层自行映射。
import { listTools, getTool } from "../core/registry.js";
import { validateAiContract, formatMime } from "./contract.js";

function aiError(msg, status = 400) {
  return Object.assign(new Error(msg), { status });
}

/** 校验单个工具的 ai 声明；静态/链接型在 v1 不支持只读数据源 */
export function validateToolAi(tool) {
  if (!tool) return { ok: false, present: false, ai: null, errors: ["工具不存在"] };
  const v = validateAiContract(tool.ai);
  if (!v.present) return v;
  if (!v.ok) return v;
  if (!tool.valid) return { ok: false, present: true, ai: null, errors: ["工具配置无效，无法读取数据源"] };
  if (tool.type !== "app") {
    return { ok: false, present: true, ai: null, errors: [`v1 仅支持 app 型工具声明 ai.read（当前类型：${tool.type}）`] };
  }
  return v;
}

/** 给 list_tools 的单工具条目附加 dataSources 摘要（不暴露内部 path） */
export function describeToolData(toolOrId) {
  const t = typeof toolOrId === "string" ? getTool(toolOrId) : toolOrId;
  if (!t || t.ai === undefined) return {};
  const v = validateToolAi(t);
  if (!v.ok) return { aiError: v.errors.join("; ") };
  return {
    dataSources: v.ai.read.map((s) => ({
      id: s.id,
      title: s.title,
      description: s.description,
      format: s.format,
    })),
  };
}

/** 供资源适配层列出全部工具数据源（稳定排序：tool.id 再 source.id） */
export function listAllDataSources() {
  const out = [];
  const tools = [...listTools()].sort((a, b) => a.id.localeCompare(b.id));
  for (const t of tools) {
    const v = validateToolAi(t);
    if (!v.ok || !v.ai) continue;
    const sources = [...v.ai.read].sort((a, b) => a.id.localeCompare(b.id));
    for (const source of sources) {
      out.push({
        tool: { id: t.id, name: t.name },
        source,
        mimeType: formatMime(source.format),
      });
    }
  }
  return out;
}

/** 读取前按 tool + source 定位声明；所有校验失败都在这里 fail closed */
export function getReadSource(toolId, sourceId) {
  const id = String(toolId || "").trim();
  const sid = String(sourceId || "").trim();
  const t = getTool(id);
  if (!t) throw aiError("工具不存在: " + id, 404);
  if (!t.valid) throw aiError("工具配置无效，无法读取数据: " + (t.error || id), 400);
  const v = validateToolAi(t);
  if (!v.present) throw aiError("工具未声明 AI 只读数据源: " + id, 404);
  if (!v.ok) throw aiError("工具 AI 声明无效: " + v.errors.join("; "), 400);
  const source = v.ai.read.find((s) => s.id === sid);
  if (!source) throw aiError("数据源不存在: " + id + "/" + sid, 404);
  return { tool: t, source };
}