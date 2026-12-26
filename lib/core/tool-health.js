// lib/core/tool-health.js - 回滚后旧版本健康校验（deploy / toolbackup / backup 共用）
import * as manager from "./manager.js";

/**
 * 回滚旧版本目录后，确认旧 app 真正重启且健康。
 * 非 app 或已暂停工具无需进程健康检查，视为健康。
 * @returns {Promise<{healthy:boolean,error:string}>}
 */
export async function verifyToolHealthAfterRollback(tool) {
  if (!tool) return { healthy: false, error: "回滚后未找到工具" };
  if (tool.type !== "app" || tool.paused) return { healthy: true, error: "" };
  try {
    const rr = await manager.restart(tool);
    if (rr && rr.healthy) return { healthy: true, error: "" };
    return { healthy: false, error: (rr && rr.error) || "回滚后旧版本健康检查未通过" };
  } catch (e) {
    return { healthy: false, error: e && e.message ? e.message : String(e) };
  }
}

/** 把回滚结果写到错误对象，并生成统一的提示后缀（禁止假阳性“已回滚”） */
export function attachRollbackResult(err, result, { oldExisted = false, healthFailure = false } = {}) {
  if (!err || typeof err !== "object" || !result) return err;
  err.rolledBack = !!result.rolledBack;
  err.rollbackHealthy = !!result.rollbackHealthy;
  if (result.rollbackError) err.rollbackError = result.rollbackError;
  if (result.manualInterventionRequired) err.manualInterventionRequired = true;
  const base = String(err.message || "操作失败");
  if (result.rolledBack) {
    if (healthFailure && !/已回滚旧版本|已清理失败的新版本/.test(base)) {
      err.message = base + (oldExisted ? "，已回滚旧版本" : "，已清理失败的新版本");
    }
  } else {
    const detail = result.rollbackError ? `（${result.rollbackError}）` : "";
    err.message = `${base}；回滚未完全成功，需人工介入${detail}`;
  }
  return err;
}
