// lib/capabilities/catalog.js - 统一能力目录（单一聚合器）
// 目录 = 平台能力（scope 注册表 + 运行时健康） + 已部署 app 的 ai.read 数据源（自动发现，无需登记）。
// 不暴露 worker 地址、内部端口、工具内部 path 或任何令牌。
import { getTool } from "../core/registry.js";
import * as manager from "../core/manager.js";
import { listAllDataSources } from "../ai/catalog.js";
import { platformCapabilityDefs } from "./scopes.js";
import { browserStatus } from "./browser-broker.js";
import { hasCapability } from "./index.js";

function toolStatus(tool) {
  try {
    const st = manager.statusOf(tool);
    return { status: st.status, health: st.health, paused: !!st.paused };
  } catch {
    return { status: "unknown", health: "unknown", paused: false };
  }
}

/** 聚合平台能力与工具只读数据源 */
export async function buildCapabilityCatalog() {
  const b = await browserStatus();
  const platform = platformCapabilityDefs().map((def) => {
    if (def.id === "browser") {
      return {
        ...def,
        status: b.state,
        ...(b.reason ? { reason: b.reason } : {}),
        ...(Number.isFinite(b.pages) ? { openPages: b.pages } : {}),
      };
    }
    if (def.id === "storage") {
      const ok = hasCapability("storage");
      return { ...def, status: ok ? "available" : "unavailable", ...(ok ? {} : { reason: "storage 模块未注册" }) };
    }
    return { ...def, status: "available" };
  });

  const grouped = new Map();
  for (const { tool, source, mimeType } of listAllDataSources()) {
    if (!grouped.has(tool.id)) grouped.set(tool.id, { id: tool.id, name: tool.name, dataSources: [] });
    grouped.get(tool.id).dataSources.push({
      id: source.id,
      title: source.title,
      description: source.description || "",
      format: source.format,
      mimeType,
    });
  }
  const tools = [...grouped.values()].sort((a, b) => a.id.localeCompare(b.id)).map((entry) => {
    const t = getTool(entry.id);
    const st = t ? toolStatus(t) : { status: "missing", health: "unknown", paused: false };
    return { ...entry, type: "app", ...st };
  });

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    platform,
    tools,
  };
}

/** 运行时目录：附带当前工具可见范围（不暴露其他工具授权详情） */
export async function buildCatalogForToken(record) {
  const catalog = await buildCapabilityCatalog();
  return {
    ...catalog,
    thisSubject: {
      subject: record.subject,
      toolId: record.toolId || "",
      scopes: [...(record.scopes || [])],
      endpoint: "/api/capabilities/runtime",
    },
  };
}

/** 文本摘要（AI 工具/REST text 字段使用） */
export function catalogText(catalog) {
  const lines = [];
  lines.push("平台能力：");
  for (const p of catalog.platform || []) {
    lines.push(`- ${p.id}: ${p.status}；scopes=${(p.scopes || []).join(",")}${p.reason ? "；" + p.reason : ""}`);
  }
  lines.push("已部署工具只读数据源：");
  if (!catalog.tools || !catalog.tools.length) lines.push("- （暂无）");
  for (const t of catalog.tools || []) {
    const src = (t.dataSources || []).map((s) => `${s.id}(${s.format})`).join(", ");
    lines.push(`- ${t.id} ${t.name} [${t.status}]：${src}`);
  }
  lines.push("读取工具数据请调用 read_tool_data / 运行时 readData；browser 两档需管理员按 revision 授权。");
  return lines.join("\n");
}