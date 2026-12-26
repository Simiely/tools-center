// lib/core/tool-lock.js - per-tool 异步串行锁（支持同一异步调用链内重入）
// 同一工具 id 的 stop/替换/重启/删除必须串行，避免 await 期间交错导致重复进程/写进已删目录。
// 重入：事务内核已持锁时，内部再调用 manager.reconcile/stop/restart 不会自我死锁。
import { AsyncLocalStorage } from "node:async_hooks";

const tails = new Map(); // id -> Promise(队尾)
const held = new AsyncLocalStorage(); // 当前异步上下文已持有的锁集合

/**
 * 在指定工具 id 的锁内执行 fn；同 id 排队，不同 id 并行；同一调用链内重入直接执行。
 * @template T
 * @param {string} id
 * @param {() => Promise<T>|T} fn
 * @returns {Promise<T>}
 */
export async function withToolLock(id, fn) {
  const key = String(id);
  const current = held.getStore();
  if (current && current.has(key)) return await fn();

  const prev = tails.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  tails.set(key, tail);
  await prev.catch(() => {});
  const next = new Set(current || []);
  next.add(key);
  try {
    return await held.run(next, fn);
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/** 当前等待/持有中的锁数量（测试/诊断用） */
export function activeLockCount() {
  return tails.size;
}
