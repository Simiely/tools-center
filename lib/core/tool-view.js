// lib/core/tool-view.js - 工具对外视图（供路由层与 AI 接口共用，单一实现）
import * as manager from "./manager.js";
import { getToolOwner } from "./tool-meta.js";

/** 对外工具视图:隐藏内部字段,附运行状态 */
export function publicTool(t) {
  return {
    id: t.id, name: t.name, desc: t.desc, group: t.group, icon: t.icon,
    type: t.type, url: t.url, port: t.port, valid: t.valid, error: t.error, hidden: !!t.hidden,
    capabilities: t.capabilities || [],
    status: manager.statusOf(t),
    owner: getToolOwner(t.id).owner,
  };
}