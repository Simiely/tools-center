// lib/capabilities/scopes.js - 能力作用域唯一事实源
// 约束：本文件零依赖（不 import 其他模块），供 manifest 校验、部署、令牌、broker、目录与测试共用。
// 语义：manifest.capabilities 是“工具声明需要什么”，管理员授权是“允许到什么范围”，
// 两者权限交集后才签发运行时令牌；声明本身不等于授权。

export const CAPABILITY_SCOPES = {
  "catalog:read": {
    id: "catalog:read",
    capability: "catalog",
    title: "能力目录只读",
    description: "查看平台能力与已部署工具的只读数据源清单",
    actions: ["catalog"],
    manifest: false,
    defaultForApp: true,
    requiresGrant: false,
  },
  "tool-data:read": {
    id: "tool-data:read",
    capability: "tool-data",
    title: "工具数据只读",
    description: "读取已部署 app 工具声明的 ai.read 只读数据源",
    actions: ["read"],
    manifest: false,
    defaultForApp: true,
    requiresGrant: false,
  },
  "storage": {
    id: "storage",
    capability: "storage",
    title: "工具存储目录",
    description: "使用工具专属数据目录（平台挂载卷）",
    actions: ["storage"],
    manifest: true,
    defaultForApp: false,
    requiresGrant: false,
  },
  "browser:read": {
    id: "browser:read",
    capability: "browser",
    title: "浏览器只读",
    description: "打开白名单页面、截图、读取标题与正文",
    actions: ["open", "screenshot", "title", "text", "close"],
    manifest: true,
    defaultForApp: false,
    requiresGrant: true,
  },
  "browser:interact": {
    id: "browser:interact",
    capability: "browser",
    title: "浏览器交互",
    description: "在只读基础上允许点击、输入、按键、滚动（仍限制在白名单 origin 内）",
    actions: ["click", "fill", "press", "scroll"],
    implies: ["browser:read"],
    manifest: true,
    defaultForApp: false,
    requiresGrant: true,
  },
};

/** 可由工具 manifest / deploy_tool 声明的能力（仅 app 型；storage 与 browser 两档） */
export const MANIFEST_CAPABILITY_SCOPES = ["storage", "browser:read", "browser:interact"];

/** 管理员可授权的浏览器档位（按工具 + revision 绑定） */
export const GRANTABLE_SCOPES = ["browser:read", "browser:interact"];

/** 所有运行时可签发 token 的 scope（基础只读 + 可选能力） */
export const ALL_SCOPES = Object.keys(CAPABILITY_SCOPES);

export const BROWSER_READ_ACTIONS = ["open", "screenshot", "title", "text", "close"];
export const BROWSER_INTERACT_ACTIONS = ["click", "fill", "press", "scroll"];

const ACTION_SCOPE = {};
for (const s of CAPABILITY_SCOPES["browser:read"].actions) ACTION_SCOPE[s] = "browser:read";
for (const s of CAPABILITY_SCOPES["browser:interact"].actions) ACTION_SCOPE[s] = "browser:interact";

export function isScope(scope) {
  return typeof scope === "string" && Object.prototype.hasOwnProperty.call(CAPABILITY_SCOPES, scope);
}

export function isBrowserScope(scope) {
  return scope === "browser:read" || scope === "browser:interact";
}

export function isManifestCapability(scope) {
  return MANIFEST_CAPABILITY_SCOPES.includes(scope);
}

/** scope A 是否覆盖 required scope（browser:interact 蕴含 browser:read） */
export function scopeSatisfies(granted, required) {
  if (!isScope(granted) || !isScope(required)) return false;
  if (granted === required) return true;
  const implies = CAPABILITY_SCOPES[granted].implies || [];
  return implies.includes(required);
}

/** 浏览器动作所需的最小 scope；未知动作返回 null（fail closed） */
export function requiredScopeForBrowserAction(action) {
  return ACTION_SCOPE[action] || null;
}

/** 给定已授予的最高浏览器 scope，返回该动作是否允许 */
export function browserActionAllowed(grantedScope, action) {
  const need = requiredScopeForBrowserAction(action);
  return !!need && scopeSatisfies(grantedScope, need);
}

/** 校验 manifest/deploy 声明的 capabilities；返回错误数组（空 = 通过） */
export function validateCapabilityDeclaration(type, capabilities) {
  if (capabilities === undefined) return [];
  if (!Array.isArray(capabilities)) return ["capabilities 需为数组"];
  if (type !== "app" && capabilities.length) return ["capabilities 仅支持 app 型工具"];
  const errs = [];
  const seen = new Set();
  for (const c of capabilities) {
    if (typeof c !== "string" || !c.trim()) {
      errs.push("capabilities 每项需为非空字符串");
      continue;
    }
    if (!isManifestCapability(c)) {
      const hint = c === "browser" ? "旧 browser 已拆分为 browser:read / browser:interact" : `可用: ${MANIFEST_CAPABILITY_SCOPES.join(" / ")}`;
      errs.push(`能力声明不支持: ${c}（${hint}）`);
    }
    if (seen.has(c)) errs.push(`capabilities 重复: ${c}`);
    seen.add(c);
  }
  // 同时声明两档没有安全问题，但显式提示可简化；不视为错误（有效范围取更高档）
  return errs;
}

/** 平台能力目录元数据（供统一目录展示；不含运行状态） */
export function platformCapabilityDefs() {
  return [
    {
      id: "storage",
      title: "工具存储目录",
      description: "app 工具专属数据目录；声明即可使用，平台不授予跨工具目录访问。",
      scopes: ["storage"],
      actions: ["storage"],
    },
    {
      id: "browser",
      title: "受控浏览器",
      description: "独立 headless worker；按工具授权 scope 与 revision，禁止原始 CDP/JS 执行。",
      scopes: ["browser:read", "browser:interact"],
      actions: {
        "browser:read": [...BROWSER_READ_ACTIONS],
        "browser:interact": [...BROWSER_INTERACT_ACTIONS],
      },
    },
  ];
}

/** 基础 token scope（所有 app 工具默认获得，只读） */
export const BASE_RUNTIME_SCOPES = ["catalog:read", "tool-data:read"];