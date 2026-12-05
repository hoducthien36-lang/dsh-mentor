#!/usr/bin/env node
/**
 * 全仓零依赖语法检查脚本（供 `npm run check` 调用）。
 * 自动遍历 src/、lib/、test/ 下所有 .js 与 .mjs 文件执行 `node --check`，
 * 避免新增模块被静态硬编码列表遗漏。
 */

import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET_DIRS = ["src", "lib", "test", "scripts"];
const files = [];

function walk(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full);
    else if (ent.isFile() && /\.(?:m?js)$/iu.test(ent.name)) files.push(full);
  }
}

for (const d of TARGET_DIRS) walk(path.join(ROOT, d));
files.sort();

let failed = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status !== 0) {
    failed += 1;
    process.stderr.write(`[check-syntax] FAIL: ${path.relative(ROOT, file)}\n${res.stderr || res.stdout}\n`);
  }
}

if (failed > 0) {
  process.stderr.write(`[check-syntax] ${failed}/${files.length} files failed syntax check.\n`);
  process.exit(1);
}
process.stdout.write(`[check-syntax] OK: ${files.length}/${files.length} JS/MJS files passed.\n`);
