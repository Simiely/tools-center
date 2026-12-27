// lib/core/settings.js - 功能开关配置(2026-08-06,v0.11.7;v0.11.8 模块清单改引 modules.js)
// 管理所有附加模块是否启用;主干框架(registry/manager/proxy/logger)不可关,固定常开。
// 存储:data/settings.json;环境变量可覆盖(如 MODULES_STORAGE=0 / MODULES_WEBDAV=false)。
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "./config.js";
import { MODULE_DEFAULTS, MODULE_INFO, MODULE_KEYS } from "./modules.js";

const FILE = path.join(DIRS.data, "settings.json");

function loadRaw() {
  try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return {}; }
}
function saveRaw(raw) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(raw, null, 2) + "\n", "utf8");
}

/** 对外访问基址（用于生成给用户点击的浏览器 URL）:
 *  环境变量 PUBLIC_BASE_URL > settings.json 的 publicBaseUrl > 空串（调用方回退到请求 Host） */
export function getPublicBaseUrl() {
  const env = process.env.PUBLIC_BASE_URL;
  if (env && String(env).trim()) return String(env).trim().replace(/\/+$/, "");
  const raw = loadRaw();
  return typeof raw.publicBaseUrl === "string" ? raw.publicBaseUrl.trim().replace(/\/+$/, "") : "";
}

/** 保存对外访问基址（空串 = 清除；需 http(s):// 开头） */
export function setPublicBaseUrl(url) {
  const raw = loadRaw();
  const v = String(url ?? "").trim().replace(/\/+$/, "");
  if (v && !/^https?:\/\//i.test(v)) throw new Error("对外访问地址需 http(s):// 开头");
  raw.publicBaseUrl = v;
  saveRaw(raw);
  return v;
}

/** 读取当前模块开关(env 优先 > settings.json > 默认) */
export function getModules() {
  const raw = loadRaw().modules || {};
  const out = {};
  for (const k of MODULE_KEYS) {
    const env = process.env["MODULES_" + k.toUpperCase()];
    if (env !== undefined) out[k] = env !== "0" && env.toLowerCase() !== "false";
    else out[k] = raw[k] !== undefined ? !!raw[k] : MODULE_DEFAULTS[k];
  }
  return out;
}

/** 更新模块开关(仅接受注册表内的模块;未提供的沿用现值)并落盘 */
export function setModules(next) {
  const raw = loadRaw();
  const cur = raw.modules || {};
  const merged = {};
  for (const k of MODULE_KEYS) {
    merged[k] = next[k] !== undefined ? !!next[k] : (cur[k] !== undefined ? !!cur[k] : MODULE_DEFAULTS[k]);
  }
  raw.modules = merged;
  saveRaw(raw);
  return merged;
}

export { MODULE_INFO }; // 前端设置页展示信息(转发自注册表)

/** 当前请求的对外基址：PUBLIC_BASE_URL / settings > 请求 Host（供返回给用户的浏览器 URL 用） */
export function requestBaseUrl(req) {
  const configured = getPublicBaseUrl();
  if (configured) return configured;
  const h = (req && req.headers) || {};
  const proto = String(h["x-forwarded-proto"] || "http").split(",")[0].trim() || "http";
  const host = String(h["x-forwarded-host"] || h.host || "").split(",")[0].trim();
  return host ? `${proto}://${host}` : "";
}
