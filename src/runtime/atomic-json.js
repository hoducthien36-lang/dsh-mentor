/**
 * 共享原子持久化原语（Per-File Serialized Queue + Atomic Rename with Windows Retry + Cleanup）。
 * 统一服务 lessons.js / rule-compiler.js / review-roi.js，杜绝并发写丢失与孤儿 .tmp 残留。
 */

import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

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

/** 原子写 JSON：写临时文件 → 重命名替换（Windows 瞬态锁退避重试）→ 失败必清理临时文件并抛错。 */
export async function atomicWriteJson(file, payload) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
  let lastErr = null;
  for (let i = 0; i < 6; i += 1) {
    try {
      await rename(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      if (process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(err?.code)) {
        await new Promise((r) => setTimeout(r, 20 * (i + 1)));
        continue;
      }
      break;
    }
  }
  await rm(tmp, { force: true }).catch(() => {});
  throw lastErr ?? new Error(`atomicWriteJson failed for ${file}`);
}
