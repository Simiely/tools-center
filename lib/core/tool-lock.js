// lib/core/tool-lock.js - per-tool 异步串行锁
// 同一工具 id 的 stop/替换/重启/删除必须串行，避免 await 期间交错导致重复进程/写进已删目录。
const tails = new Map(); // id -> Promise(队尾)

/**
 * 在指定工具 id 的锁内执行 fn；同 id 排队，不同 id 并行。
 * @template T
 * @param {string} id
 * @param {() => Promise<T>|T} fn
 * @returns {Promise<T>}
 */
export async function withToolLock(id, fn) {
  const key = String(id);
  const prev = tails.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  tails.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/** 当前等待/持有中的锁数量（测试/诊断用） */
export function activeLockCount() {
  return tails.size;
}