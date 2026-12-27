// lib/core/capability.js - 能力装配器
// 读取工具 manifest.capabilities → 检查能力注册表 → 生成该工具的能力环境(env)。
// 懒加载:工具启动时只注入能力入口 env,不立即拉起能力进程;SDK 首次调用时由 ensure() 触发。
import { hasCapability, listCapabilities, getCapability } from "../capabilities/index.js";
import { toolDataDir } from "../capabilities/storage/index.js";
import { isManifestCapability } from "../capabilities/scopes.js";

/**
 * 为工具生成能力注入(env 附加项)。
 * @param {object} m 归一化 manifest
 * @returns {object} 追加到工具进程 env 的键值
 * 约定: CAP_<NAME>_PORT / CAP_<NAME>_DIR / CAP_<NAME>_BASE(能力内部 API 地址)
 */
export function capabilityEnv(m) {
  const env = {};
  if (m.type !== "app") return env; // 静态页/链接不注入任何能力环境
  const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
  for (const name of caps) {
    // 目录:工具专属数据目录(存储能力,见 M2)；路径统一由 storage 模块生成，实际创建在 manager 启动前完成
    if (name === "storage") {
      env.CAP_STORAGE_DIR = toolDataDir(m.id);
    }
    // browser 档位令牌与平台 broker 地址由 manager 在每次进程启动时动态注入，
    // 不写进 scanTools 生成的 tool.env（否则会跨重启复用、撤销不生效）。
  }
  return env;
}

/** 能力声明检查：未知 scope / storage 模块未注册才报错；browser 范围可用性由运行时 broker 校验 */
export function checkCapabilities(m) {
  const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
  if (m.type !== "app") return [];
  return caps.filter((c) => {
    if (!isManifestCapability(c)) return true;
    if (c === "storage") return !hasCapability("storage");
    return false;
  });
}

/** 能力状态视图(门户展示 idle/running) */
export function capabilitiesStatus() {
  return listCapabilities();
}

/** 懒加载触发:确保能力模块运行,返回能力入口信息 */
export async function ensureCapability(name) {
  if (!hasCapability(name)) throw new Error("能力未注册: " + name);
  const mod = getCapability(name);
  if (mod.ensure) await mod.ensure();
  // 能力基址:模块自报(如 browser 的 HTTP 端口)
  const base = mod.base ? mod.base() : "";
  return { name, status: mod.status(), base };
}
