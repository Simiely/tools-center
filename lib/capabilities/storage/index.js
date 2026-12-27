// lib/capabilities/storage/index.js - 存储能力模块
// 提供:工具数据目录(CAP_STORAGE_DIR) + 平台级 WebDAV 备份/恢复。
// 无独立进程(目录能力由装配器直接注入),懒加载基座用于状态管理(常驻与否无资源差异)。
import fs from "node:fs";
import path from "node:path";
import { DIRS } from "../../core/config.js";
import { assertToolId } from "../../core/safe-path.js";
import { createCapabilityBase } from "../index.js";

const base = createCapabilityBase("storage", {
  async start() { /* 目录能力:无进程,无需启动 */ },
  stop() { /* 无进程 */ },
});

/** 单工具数据目录的权威路径（纯函数，不产生文件系统副作用） */
export function toolDataDir(toolId) {
  const safeId = assertToolId(toolId);
  return path.join(DIRS.data, "tools", safeId);
}

/**
 * 确保工具数据目录已在平台启动子进程前准备好。
 * 幂等：已存在目录直接成功；被普通文件占用等异常向上抛出，由调用方转成启动失败。
 * 新建目录使用 0700（Windows 上 Node 忽略 mode），只允许平台运行用户访问。
 */
export function ensureToolDataDir(toolId) {
  const dir = toolDataDir(toolId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** 数据根目录(所有工具数据) */
base.base = () => DIRS.data;
/** 单工具数据目录 */
base.toolDir = toolDataDir;

export const storageCap = base;
