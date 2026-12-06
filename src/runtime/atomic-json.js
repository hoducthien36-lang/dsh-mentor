/**
 * 共享原子持久化原语（Per-File Serialized Queue + 复用 persist/store.js fsync 原子写）。
 * 统一服务 lessons.js / rule-compiler.js / review-roi.js / task-passport.js / trust-battery.js，
 * 杜绝并发写丢失、孤儿 .tmp 残留与跨模块耐久度分裂。
 */

import path from "node:path";
import { atomicWriteJson as persistAtomicWriteJson } from "../persist/store.js";

const writeChains = new Map();

function fileQueueKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 按规范文件路径串行化异步读写操作，防止并发读-改-写丢数据。 */
export function serializeFileOp(filePath, fn) {
  const key = fileQueueKey(filePath);
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  writeChains.set(key, tail);
  tail.finally(() => {
    if (writeChains.get(key) === tail) writeChains.delete(key);
  });
  return next;
}

/** 原子写 JSON（委托 persist/store.js：UUID 临时文件 + fsync + Windows 退避重命名 + 失败清理）。 */
export async function atomicWriteJson(file, payload) {
  return persistAtomicWriteJson(file, payload);
}
