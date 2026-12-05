#!/usr/bin/env node
/**
 * 0 依赖客户端组装器：将 src/client/01..07 模块化源码确定性组装为 DSH 浏览器独立脚本 lib/client.js。
 *
 * 用法：
 *   node scripts/build-client.mjs         # 重新生成 lib/client.js
 *   node scripts/build-client.mjs --check # 校验 lib/client.js 与 src/client/* 严格一致（无漂移）
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_SRC_DIR = path.join(ROOT, "src", "client");
const OUTPUT_FILE = path.join(ROOT, "lib", "client.js");

export const CLIENT_MODULES = Object.freeze([
  "01-bootstrap-and-hot-ui.js",
  "02-styles.js",
  "03-rpc-and-dag.js",
  "04-mindmap-studio.js",
  "05-live-and-sections.js",
  "06-surface-and-motion.js",
  "07-shell-and-entry.js",
]);

const PREAMBLE = `/**
 * dsh-mentor 客户端入口 —— 督导状态面板。
 *
 * 注意：本文件由 \`node scripts/build-client.mjs\` 从 \`src/client/01..07\` 模块化源码自动组装生成，
 * 请修改 \`src/client/*.js\` 后执行 \`npm run build:client\`，勿直接手改生成物。
 *
 * 形态：CJS factory。宿主按 package.json 的 \`exports["./client"]\` 取本文件，
 *       以静态 bundle 形式 serve 给浏览器；末尾用 \`window.__ModuleLoader__.load\`
 *       注册。不需要 bundler —— factory 依赖宿主的 \`react\` / \`react-dom\` seed 模块。
 *
 * 依赖的服务（见模块级 \`inject\`）：
 *   - slots      挂载点注册表
 *   - connection 取数通道（rpc.call）
 *
 * 数据来源：服务端 \`/api/mentor/state\`（fetch 注册表路由），404 时回退 \`/mentor\`
 * RPC 通道。返回结构与 mentor_task_status 逐字段一致（由服务端 test/rpc.test.mjs
 * 深度相等锁死），面板只负责渲染它的子集。
 *
 * 本文件不参考、不包含任何上游未授权实现的代码。挂载点与 factory 形式来自
 * DSH 公开的 client 插件约定（第三方 MIT/Apache 插件的声明与官方模块名）。
 */

const factory = (require) => {
  const module = { exports: {} };
  const exports = module.exports;
`;

const EPILOGUE = `  return module.exports;
};

window.__ModuleLoader__.load({ id: "dsh-mentor/client", factory });
`;

export function assembleClientBundle() {
  const parts = CLIENT_MODULES.map((file) => {
    const full = path.join(CLIENT_SRC_DIR, file);
    const raw = fs.readFileSync(full, "utf8").replace(/\r\n/gu, "\n").replace(/\n+$/u, "");
    return `  /* === module: src/client/${file} === */\n${raw}`;
  });
  return `${PREAMBLE}\n${parts.join("\n\n")}\n${EPILOGUE}`;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const checkOnly = process.argv.includes("--check");
  const assembled = assembleClientBundle();
  if (checkOnly) {
    const existing = fs.existsSync(OUTPUT_FILE)
      ? fs.readFileSync(OUTPUT_FILE, "utf8").replace(/\r\n/gu, "\n")
      : "";
    if (existing !== assembled) {
      process.stderr.write("[build-client] FAIL: lib/client.js is out of sync with src/client/*.js. Run `npm run build:client`.\n");
      process.exit(1);
    }
    process.stdout.write(`[build-client] OK: lib/client.js matches ${CLIENT_MODULES.length} modules under src/client/.\n`);
  } else {
    fs.writeFileSync(OUTPUT_FILE, assembled, "utf8");
    const lines = assembled.split("\n").length - 1;
    process.stdout.write(`[build-client] Built lib/client.js (${lines} lines from ${CLIENT_MODULES.length} src/client/* modules).\n`);
  }
}
