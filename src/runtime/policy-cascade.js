/**
 * v2.0 M0 · 统一写路径提取（含 DSH v0.2.3+ apply_patch）+ 5 级确定性命令策略级联
 *          + 单调递增 `.mentor/policy.json` 与架构适应度函数（Architecture Fitness）
 *
 * 吸收来源：
 *   - DSH v0.2.3-alpha.2+ `apply_patch` 补丁写路径解析（修复 B1 策略绕过）
 *   - dsh-approval-gate (5 级决策级联 P0..P4) + safety-net (POSIX/pwsh 验证器) + gemini-cli (5 层嵌套命令解包)
 *   - AGENTS.md / Architecture Fitness Functions (依赖方向硬门禁 + Remediation Hint)
 *
 * 零外部依赖；Windows PowerShell 与 POSIX Bash 双兼容。
 */

import path from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync, lstatSync, realpathSync } from "node:fs";

export const MAX_POLICY_WRAPPER_DEPTH = 5;

const KNOWN_WRITE_TOOLS = new Set([
  "write",
  "edit",
  "multi_edit",
  "apply_patch",
  "patch",
  "delete_file",
  "remove_file",
  "create_file",
  "replace_file_content",
  "write_file",
  "edit_file",
]);

const WRITE_LIKE_NAME_RE = /(?:^|_)(?:write|edit|patch|delete|remove|rename|move|mkdir|rmdir|chmod|chown|replace_file|create_file)(?:$|_)/iu;

/** 判断工具名是否属于写文件系统类工具（包含未知写类工具 fail-closed）。 */
export function isWriteToolName(toolName) {
  if (typeof toolName !== "string") return false;
  const n = toolName.trim().toLowerCase();
  if (!n || n.startsWith("mentor_")) return false;
  return KNOWN_WRITE_TOOLS.has(n) || WRITE_LIKE_NAME_RE.test(n);
}

/**
 * 解析 `apply_patch` 文本（支持 Codex/DSH `*** Update/Add/Delete/Move` 格式、标准/裸 unified diff、Git 引号路径与 rename）。
 * 返回所有被触及的目标路径（去重、统一正斜杠）。
 */
export function parseApplyPatchTargets(patchText) {
  const raw = String(patchText ?? "");
  if (!raw.trim()) return [];
  const targets = new Set();
  const unquote = (s) => {
    const t = String(s ?? "").trim().split("\t")[0].trim();
    if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) return t.slice(1, -1);
    return t.replace(/^["']|["']$/gu, "");
  };
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    // Codex / DSH v0.2.3 apply_patch grammar
    const codexMatch = trimmed.match(/^\*\*\*\s+(?:Update File|Add File|Delete File|Move to)\s*:\s*(.+)$/iu);
    if (codexMatch && codexMatch[1].trim()) {
      targets.add(unquote(codexMatch[1]));
      continue;
    }
    // Unified diff headers (with or without a/ b/ prefix, and quoted paths)
    if (trimmed.startsWith("+++ ") || trimmed.startsWith("--- ")) {
      let p = unquote(trimmed.slice(4));
      if (p.startsWith("a/") || p.startsWith("b/")) p = p.slice(2);
      if (p && p !== "/dev/null") targets.add(p);
      continue;
    }
    const renameMatch = trimmed.match(/^rename\s+(?:from|to)\s+(.+)$/iu);
    if (renameMatch && renameMatch[1].trim()) {
      targets.add(unquote(renameMatch[1]));
      continue;
    }
    const gitHeader = trimmed.match(/^diff --git\s+(?:"?a\/([^"]+)"?|a\/(\S+))\s+(?:"?b\/([^"]+)"?|b\/(\S+))$/u);
    if (gitHeader) {
      const p1 = gitHeader[1] || gitHeader[2];
      const p2 = gitHeader[3] || gitHeader[4];
      if (p1) targets.add(unquote(p1));
      if (p2) targets.add(unquote(p2));
    }
  }
  return [...targets];
}

/**
 * 从任意文件写工具参数中提取全部目标路径（覆盖 write / edit / multi_edit / apply_patch / mcp__*patch）。
 */
export function extractWriteTargetPaths(toolName, args = {}) {
  const name = String(toolName ?? "").trim().toLowerCase();
  const a = args && typeof args === "object" ? args : {};
  const paths = new Set();

  if (name === "apply_patch" || name === "patch" || /(?:^|_)patch$/iu.test(name)) {
    const patchBody = a.patch ?? a.input ?? a.diff ?? a.content ?? a.text ?? "";
    for (const p of parseApplyPatchTargets(patchBody)) paths.add(p);
  }

  for (const key of ["file_path", "path", "Path", "target_file", "targetFile", "file", "destination", "new_path", "old_path"]) {
    if (typeof a[key] === "string" && a[key].trim()) paths.add(a[key].trim());
  }

  // multi_edit / batch edits
  const list = Array.isArray(a.edits) ? a.edits : (Array.isArray(a.files) ? a.files : []);
  for (const item of list) {
    if (typeof item === "string" && item.trim()) paths.add(item.trim());
    else if (item && typeof item === "object") {
      for (const key of ["file_path", "path", "file", "target"]) {
        if (typeof item[key] === "string" && item[key].trim()) paths.add(item[key].trim());
      }
    }
  }

  return [...paths];
}

/* ------------------------------------------------------------------ *
 * Shell 5 层嵌套解包器（gemini-cli MAX_POLICY_WRAPPER_DEPTH=5 + safety-net）
 * ------------------------------------------------------------------ */

const PWSH_ENCODED_RE = /^\s*(?:(?:pwsh|powershell)(?:\.exe)?\s+(?:-\S+\s+)*-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\s+)(["']?)([A-Za-z0-9+/=]+)\1\s*$/isu;
const PWSH_ENCODED_FLAG_RE = /\b(?:pwsh|powershell)(?:\.exe)?\s+(?:-\S+\s+)*-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)(?:\s|$)/iu;

const WRAPPER_PREFIX_RES = [
  /^\s*(?:sudo(?:\s+-\S+)*\s+)(.+)$/isu,
  /^\s*(?:env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)(.+)$/isu,
  /^\s*(?:(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh|dash)\s+(?:-[a-zA-Z]*c[a-zA-Z]*)\s+)(["']?)([\s\S]+)\1\s*$/isu,
  /^\s*(?:cmd(?:\.exe)?\s+\/[ck]\s+)(["']?)([\s\S]+)\1\s*$/isu,
  /^\s*(?:(?:pwsh|powershell)(?:\.exe)?\s+(?:-\S+\s+)*-(?:c|command)\s+)(["']?)([\s\S]+)\1\s*$/isu,
  /^\s*(?:eval\s+)(["']?)([\s\S]+)\1\s*$/isu,
];

/**
 * 递归解包嵌套 Shell 包装器（含 PowerShell -EncodedCommand / -enc / -e UTF-16LE Base64 自动解码），返回所有层级文本与解包深度。
 */
export function unwrapShellCommand(command, maxDepth = MAX_POLICY_WRAPPER_DEPTH) {
  let current = String(command ?? "").trim();
  const layers = [current];
  let depth = 0;
  let overflow = false;
  let hasEncodedPowerShell = false;

  while (current && depth < maxDepth) {
    let matchedInner = null;
    const encMatch = current.match(PWSH_ENCODED_RE);
    if (encMatch && encMatch[2]) {
      hasEncodedPowerShell = true;
      try {
        const decoded = Buffer.from(encMatch[2], "base64").toString("utf16le").replace(/\0/gu, "").trim();
        if (decoded && decoded !== current) matchedInner = decoded;
      } catch {}
    }
    if (!matchedInner) {
      for (const re of WRAPPER_PREFIX_RES) {
        const m = current.match(re);
        if (m) {
          const candidate = (m[2] ?? m[1] ?? "").trim();
          if (candidate && candidate !== current) {
            matchedInner = candidate;
            break;
          }
        }
      }
    }
    if (!matchedInner) break;
    depth += 1;
    current = matchedInner;
    layers.push(current);
  }

  // 检查是否仍有未解完的包装器（深度超限 → fail-closed）
  if (depth >= maxDepth) {
    if (PWSH_ENCODED_RE.test(current) || WRAPPER_PREFIX_RES.some((re) => re.test(current))) {
      overflow = true;
    }
  }

  // 额外抽出 $(...) 与反引号命令替换片段
  const substitutions = [];
  for (const m of String(command ?? "").matchAll(/\$\(([^()]+)\)|`([^`]+)`/gu)) {
    const sub = (m[1] ?? m[2] ?? "").trim();
    if (sub) substitutions.push(sub);
  }

  return {
    original: String(command ?? ""),
    unwrapped: current,
    layers,
    substitutions,
    depth,
    overflow,
    hasEncodedPowerShell,
  };
}

/* ------------------------------------------------------------------ *
 * 5 级确定性命令策略级联（P0 Hard-Deny → P1 Allowlist → P2 Static → P3 Guardian → P4 Ask/Deny）
 * ------------------------------------------------------------------ */

const SHELL_META_RE = /[|;&`\r\n#]|\$\(|>>?/u;

const P0_HARD_DENY_CHECKS = [
  {
    id: "RM_ROOT_OR_HOME",
    test: (t) =>
      /\brm\b/iu.test(t) &&
      (/(?:^|\s)-[a-zA-Z]*[rf]/u.test(t) || /(?:^|\s)--(?:recursive|force)\b/iu.test(t)) &&
      /(?:^|\s)(?:"?\/(?:\*|\s|$)"?|"?~(?:\/|\s|$)"?|"?\$HOME"?|"?\.\.\/)/iu.test(t),
    reason: "P0 硬拦截：禁止删除根目录、用户主目录或上级目录（rm -rf）",
  },
  {
    id: "PWSH_REMOVE_SYSTEM",
    // 参数顺序无关：无论 Remove-Item C:\Windows -Recurse -Force 还是 Remove-Item -Recurse -Force C:\Windows 均拦截
    test: (t) =>
      /\b(?:Remove-Item|ri|del|rd|rmdir)\b/iu.test(t) &&
      /(?:-Recurse|-Force|\/[sq]\b)/iu.test(t) &&
      /(?:C:\\(?:Windows|Users|Program Files)|\\(?:\s|$)|\$env:USERPROFILE|\.\.\\)/iu.test(t),
    reason: "P0 硬拦截：禁止 PowerShell/CMD 递归强制删除系统目录、用户目录或上级目录",
  },
  {
    id: "DISK_DESTRUCTIVE",
    test: (t) => /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=.*\bof=\/dev\/|shred\s+|wipefs\s+|format\s+[a-z]:|diskpart\b|cipher\s+\/w)/iu.test(t),
    reason: "P0 硬拦截：禁止磁盘格式化/覆盖/擦除破坏性命令",
  },
  {
    id: "FORK_BOMB",
    test: (t) => /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:|%0\s*\|\s*%0/u.test(t),
    reason: "P0 硬拦截：检测到 Fork 炸弹模式",
  },
  {
    id: "PIPE_REMOTE_EXEC",
    test: (t) =>
      /\b(?:curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b[^|;\n]+\|&?\s*(?:(?:sudo|env)\s+)*(?:(?:\/[^\s|;&]+\/)?(?:sh|bash|zsh|dash|ksh|pwsh|powershell|python\d*|node|perl|ruby)|iex|Invoke-Expression)\b/iu.test(t),
    reason: "P0 硬拦截：禁止从网络直接管道执行远程脚本（curl|sh / iwr|iex / curl|python）",
  },
  {
    id: "PROTECTED_SYSTEM_PATHS",
    test: (t) => /(?:>|>>|\btee\b|\bcp\b|\bmv\b|\brm\b|\bdel\b|\bchmod\b|\bchown\b|\bsed\s+-i|\bRemove-Item\b|\bSet-Content\b|\bOut-File\b)/iu.test(t) &&
      /(?:~\/\.ssh|~\/\.dsh|\$HOME\/\.ssh|%USERPROFILE%\\\.ssh|\$env:USERPROFILE\\\.ssh|\/etc\/(?:passwd|shadow|sudoers)|\\\.ssh\\|C:\\Windows\\System32)/iu.test(t),
    reason: "P0 硬拦截：禁止修改敏感系统目录或凭据目录（~/.ssh、~/.dsh、/etc、System32）",
  },
  {
    id: "GIT_FORCE_PUSH_MAIN",
    // 参数顺序无关：拦截 git push --force origin main、git push origin main --force 以及 +HEAD:main
    test: (t) =>
      /\bgit\b[\s\S]*?\bpush\b/iu.test(t) &&
      (/(?:--force(?:-with-lease)?|(?:\s|^)-f(?:\s|$))/iu.test(t) || /\+[^\s:]*:(?:refs\/heads\/)?(?:main|master)\b/iu.test(t)) &&
      /\b(?:main|master)\b/iu.test(t),
    reason: "P0 硬拦截：禁止向 main/master 强制推送（git push --force / +refspec）",
  },
  {
    id: "GIT_RESET_HARD_CLEAN",
    // 覆盖 git -C <dir> reset --hard、git clean -fd/-df/-f -d/--force -d
    test: (t) =>
      /\bgit\b[\s\S]*?\breset\b[\s\S]*?--hard\b/iu.test(t) ||
      (/\bgit\b[\s\S]*?\bclean\b/iu.test(t) &&
        (/(?:^|\s)-[a-zA-Z]*f/u.test(t) || /(?:^|\s)--force\b/iu.test(t)) &&
        /(?:^|\s)-[a-zA-Z]*d/u.test(t)),
    reason: "P0 硬拦截：禁止破坏性 git reset --hard / git clean -fd（请使用 Mentor 精准回滚）",
  },
];

const P1_READONLY_ALLOW_RE = /^\s*(?:git\s+(?:status|diff|log|branch|rev-parse|show|ls-files)|ls|dir|pwd|cat|type|head|tail|wc|findstr|rg|grep|node\s+(?:--check|--test|-v|--version)|npm\s+(?:test|run\s+(?:test|check|lint|typecheck))|pytest|go\s+(?:test|vet)|cargo\s+(?:check|test))\b/iu;
const P1_NODE_EXEC_FLAG_RE = /\bnode\b[\s\S]*?(?:^|\s)(?:-[a-zA-Z]*[epr]\b|--(?:eval|print|require|import|input-type|loader|experimental-loader)\b)/iu;
const P1_GIT_BRANCH_READONLY_RE = /^\s*git\s+branch(?:\s+(?:-[arvlq]+|--(?:list|all|remotes|verbose|show-current|contains|no-contains|merged|no-merged)(?:=\S+)?|--(?:sort|format)=\S+))*\s*$/iu;
const P1_GIT_MUTATING_FLAG_RE = /\bgit\s+(?:branch\s+[\s\S]*?(?:(?:^|\s)-[a-zA-Z]*[dDmMcCf]\b|--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description)\b)|diff\s+[\s\S]*?--output\b)/iu;

function isSafeP1GitBranch(cmd) {
  if (!/^\s*git\s+branch\b/iu.test(cmd)) return true;
  return P1_GIT_BRANCH_READONLY_RE.test(cmd);
}

const MUTATING_SHELL_HINT_RE = /\b(?:rm|del|rmdir|Remove-Item|mv|Move-Item|cp|Copy-Item|chmod|chown|tee|sed\s+-i|git\s+(?:commit|checkout|merge|rebase|push|pull|reset|stash|branch\s+-[dDmM])|npm\s+(?:install|i|uninstall|publish)|pip\s+install|Set-Content|Add-Content|Out-File)\b|\b(?:python\d*|perl|ruby)\s+-[ce]\b|>>?(?!&)/iu;

/**
 * 5 级确定性命令策略评估器。
 * 返回：{ decision: "allow" | "deny" | "ask", stage: "P0"|"P1"|"P2"|"P3"|"P4", ruleId, reason, unwrap }
 */
export function evaluateCommandPolicy(command, {
  phase = null,
  role = "main",
  policy = null,
  grants = [],
  guardian = null,
} = {}) {
  const raw = String(command ?? "").trim();
  if (!raw) {
    return { decision: "deny", stage: "P0", ruleId: "EMPTY_COMMAND", reason: "拒绝空命令", unwrap: null };
  }

  const unwrap = unwrapShellCommand(raw, MAX_POLICY_WRAPPER_DEPTH);
  const surfaces = [...new Set([...unwrap.layers, ...unwrap.substitutions])];

  // P0: Hard-Deny（永不被 --dry-run/-WhatIf 注释/链式绕过，也不被 grant 绕过）
  for (const text of surfaces) {
    for (const rule of P0_HARD_DENY_CHECKS) {
      if (rule.test(text)) {
        return { decision: "deny", stage: "P0", ruleId: rule.id, reason: rule.reason, unwrap };
      }
    }
  }

  // PowerShell 未能解码的 -EncodedCommand/-enc/-e（含无效 Base64 或变量拼接）直接按 fail-closed 拦截
  if (PWSH_ENCODED_FLAG_RE.test(unwrap.unwrapped)) {
    return { decision: "deny", stage: "P0", ruleId: "PWSH_UNDECODABLE_ENCODED_CMD", reason: "P0 硬拦截：无法解码的 PowerShell EncodedCommand", unwrap };
  }

  // 仓库级单调递增策略自定义禁令（.mentor/policy.json blockedCommands）
  if (Array.isArray(policy?.blockedCommands)) {
    for (const pat of policy.blockedCommands) {
      if (typeof pat !== "string" || !pat.trim()) continue;
      for (const text of surfaces) {
        if (text.toLowerCase().includes(pat.trim().toLowerCase())) {
          return {
            decision: "deny",
            stage: "P0",
            ruleId: "REPO_POLICY_BLOCKED_COMMAND",
            reason: `仓库策略 .mentor/policy.json 禁止命令片段：${pat.trim()}`,
            unwrap,
          };
        }
      }
    }
  }

  // P2 前置：嵌套包装器深度超限直接拒绝（防混淆逃逸）
  if (unwrap.overflow) {
    return {
      decision: "deny",
      stage: "P2",
      ruleId: "WRAPPER_DEPTH_OVERFLOW",
      reason: `Shell 嵌套包装深度超过上限 ${MAX_POLICY_WRAPPER_DEPTH} 层，按 fail-closed 拒绝`,
      unwrap,
    };
  }

  // 只读/暂停阶段禁止写型 Shell
  const readOnlyPhase = phase === "paused" || phase === "planning" || phase === "awaiting-approval" || role === "reviewer";
  const hasShellMeta = SHELL_META_RE.test(unwrap.unwrapped) || SHELL_META_RE.test(raw);

  // P1: 白名单 / 临时 TTL 授权（严格校验词边界且禁止含任何链式/换行/重定向元字符）
  const now = Date.now();
  const hasGrant = !hasShellMeta && (Array.isArray(grants) ? grants : []).some((g) => {
    if (!g || typeof g.prefix !== "string") return false;
    const p = g.prefix.trim();
    if (!p || (g.expiresAt && g.expiresAt <= now)) return false;
    return raw === p || raw.startsWith(p + " ");
  });
  if (hasGrant && !readOnlyPhase) {
    return { decision: "allow", stage: "P1", ruleId: "TTL_GRANT", reason: "命中有效临时授权", unwrap };
  }
  if (
    !hasShellMeta &&
    P1_READONLY_ALLOW_RE.test(unwrap.unwrapped) &&
    !P1_NODE_EXEC_FLAG_RE.test(unwrap.unwrapped) &&
    !P1_GIT_MUTATING_FLAG_RE.test(unwrap.unwrapped) &&
    isSafeP1GitBranch(unwrap.unwrapped)
  ) {
    return { decision: "allow", stage: "P1", ruleId: "READONLY_SAFE_CMD", reason: "安全只读/测试命令放行", unwrap };
  }

  // P2: 静态特征与阶段写域检查（凡命中 P1 排除的 git/node 变异或代码执行参数也视为写操作）
  const isMutating = surfaces.some((t) =>
    MUTATING_SHELL_HINT_RE.test(t) ||
    P1_GIT_MUTATING_FLAG_RE.test(t) ||
    P1_NODE_EXEC_FLAG_RE.test(t) ||
    (/^\s*git\s+branch\b/iu.test(t) && !isSafeP1GitBranch(t)),
  );
  if (readOnlyPhase && isMutating) {
    return {
      decision: "deny",
      stage: "P2",
      ruleId: "PHASE_READONLY_SHELL_MUTATION",
      reason: `当前阶段（${phase || role}）禁止通过 Shell 执行写/修改类命令`,
      unwrap,
    };
  }

  // P3: 可选 Guardian 分类器回调
  if (typeof guardian === "function") {
    const verdict = guardian({ command: raw, unwrap, phase, role });
    if (verdict && (verdict.decision === "allow" || verdict.decision === "deny" || verdict.decision === "ask")) {
      return {
        decision: verdict.decision,
        stage: "P3",
        ruleId: verdict.ruleId || "GUARDIAN_CLASSIFIER",
        reason: verdict.reason || "Guardian 分类器裁决",
        unwrap,
      };
    }
  }

  // P4: 不确定或含复合管道/写命令 → ask（只读阶段复合链式/替换/内联解释器一律按 ask/deny 拦截，绝不静默 STATIC_PASS）
  if (isMutating || hasShellMeta || unwrap.depth > 0 || unwrap.substitutions.length > 0) {
    return {
      decision: "ask",
      stage: "P4",
      ruleId: "NEEDS_APPROVAL",
      reason: "包含写操作、复合管道/元字符、嵌套壳层或命令替换，建议人工确认",
      unwrap,
    };
  }

  return { decision: "allow", stage: "P2", ruleId: "STATIC_PASS", reason: "静态检查通过", unwrap };
}

/* ------------------------------------------------------------------ *
 * 单调递增 `.mentor/policy.json` 仓库策略加载 + 架构适应度函数（Fitness）
 * ------------------------------------------------------------------ */

const POLICY_REL_PATH = path.join(".mentor", "policy.json");
const MAX_POLICY_BYTES = 128 * 1024;

/**
 * 安全读取仓库 `.mentor/policy.json`（只读、拒绝符号链接、计算 SHA-256 防中途篡改指纹）。
 */
export async function loadRepoPolicy(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    return { found: false, policy: null, sha256: null, error: null };
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const abs = path.join(resolvedRoot, POLICY_REL_PATH);
  if (!existsSync(abs)) {
    return { found: false, policy: null, sha256: null, error: null };
  }
  try {
    const dirSt = lstatSync(path.dirname(abs));
    const st = lstatSync(abs);
    if (dirSt.isSymbolicLink() || st.isSymbolicLink() || !st.isFile() || st.size > MAX_POLICY_BYTES) {
      return { found: false, policy: null, sha256: null, error: "拒绝读取符号链接或超大 .mentor/policy.json" };
    }
    const realRoot = realpathSync(resolvedRoot);
    const realAbs = realpathSync(abs);
    const rel = path.relative(realRoot, realAbs);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return { found: false, policy: null, sha256: null, error: "拒绝读取逃逸工作区的 .mentor/policy.json" };
    }
    const raw = await readFile(abs, "utf8");
    const sha256 = createHash("sha256").update(raw).digest("hex");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { found: false, policy: null, sha256, error: ".mentor/policy.json 必须是 JSON 对象" };
    }
    const normalized = {
      minRigor: ["express", "standard", "strict"].includes(parsed.minRigor) ? parsed.minRigor : null,
      requireApproval: parsed.requireApproval === true,
      blockedCommands: Array.isArray(parsed.blockedCommands)
        ? parsed.blockedCommands.filter((s) => typeof s === "string" && s.trim()).slice(0, 32)
        : [],
      protectedPaths: Array.isArray(parsed.protectedPaths)
        ? parsed.protectedPaths.filter((s) => typeof s === "string" && s.trim()).slice(0, 64)
        : [],
      ignorePaths: Array.isArray(parsed.ignorePaths)
        ? parsed.ignorePaths.filter((s) => typeof s === "string" && s.trim()).slice(0, 64)
        : [],
      requiredPrechecks: Array.isArray(parsed.requiredPrechecks)
        ? parsed.requiredPrechecks.slice(0, 8)
        : [],
      layerRules: Array.isArray(parsed.layerRules)
        ? parsed.layerRules
            .filter((r) => r && typeof r.from === "string" && typeof r.forbidImport === "string")
            .slice(0, 32)
        : [],
      forbidCircularImports: parsed.forbidCircularImports === true,
    };
    return { found: true, policy: normalized, sha256, error: null };
  } catch (err) {
    return { found: false, policy: null, sha256: null, error: String(err?.message ?? err) };
  }
}

/**
 * 合并两份策略（严格单调递增：只能更严，绝不能放松已有约束）。
 */
export function mergeMonotonePolicy(base, next) {
  if (!base) return next ?? null;
  if (!next) return base;
  const rank = { express: 1, standard: 2, strict: 3 };
  const baseRank = rank[base.minRigor] ?? 0;
  const nextRank = rank[next.minRigor] ?? 0;
  const minRigor = nextRank > baseRank ? next.minRigor : base.minRigor;
  return {
    minRigor: minRigor ?? null,
    requireApproval: Boolean(base.requireApproval || next.requireApproval),
    blockedCommands: [...new Set([...(base.blockedCommands ?? []), ...(next.blockedCommands ?? [])])],
    protectedPaths: [...new Set([...(base.protectedPaths ?? []), ...(next.protectedPaths ?? [])])],
    ignorePaths: Array.isArray(next.ignorePaths) && next.ignorePaths.length ? [...new Set(next.ignorePaths)] : [...(base.ignorePaths ?? [])],
    requiredPrechecks: [...(base.requiredPrechecks ?? []), ...(next.requiredPrechecks ?? [])].slice(0, 12),
    layerRules: [...(base.layerRules ?? []), ...(next.layerRules ?? [])].slice(0, 64),
    forbidCircularImports: Boolean(base.forbidCircularImports || next.forbidCircularImports),
  };
}

/**
 * 架构适应度函数评估：检查改动文件的静态导入是否违反 `.mentor/policy.json` 的 layerRules，
 * 每条违规都附带可执行 Remediation Hint（对齐 AGENTS.md 2026 最佳实践）。
 */
export function evaluateArchitectureFitness({
  policy = null,
  changedFiles = [],
  readFileContent = null,
} = {}) {
  const rules = Array.isArray(policy?.layerRules) ? policy.layerRules : [];
  if (!rules.length || typeof readFileContent !== "function") {
    return { ok: true, violations: [], checkedFiles: 0 };
  }
  const importRe = /(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+[\s\S]*?\s+from\s+|require\s*\(\s*|import\s*\(\s*)["']([^"']+)["']/gu;
  const violations = [];
  let checkedFiles = 0;

  for (const item of Array.isArray(changedFiles) ? changedFiles : []) {
    const rel = (typeof item === "string" ? item : item?.path ?? "").replace(/\\/gu, "/");
    if (!rel || (typeof item === "object" && item?.status === "deleted")) continue;
    const matchingRules = rules.filter((r) => {
      const prefix = r.from.replace(/\\/gu, "/").replace(/\/+$/u, "");
      return rel === prefix || rel.startsWith(`${prefix}/`);
    });
    if (!matchingRules.length) continue;
    let content;
    try { content = readFileContent(rel); } catch { content = null; }
    if (typeof content !== "string") continue;
    checkedFiles += 1;

    importRe.lastIndex = 0;
    let m;
    while ((m = importRe.exec(content)) !== null) {
      const spec = m[1];
      const resolved = spec.startsWith(".")
        ? path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
        : spec;
      for (const rule of matchingRules) {
        const forbid = rule.forbidImport.replace(/\\/gu, "/").replace(/\/+$/u, "");
        const hitResolved = resolved === forbid || resolved.startsWith(`${forbid}/`) || resolved.startsWith(`${forbid}.`);
        const hitSpec = spec === forbid || spec.startsWith(`${forbid}/`) || spec.includes(`/${forbid}/`) || spec.endsWith(`/${forbid}`);
        if (hitResolved || hitSpec) {
          violations.push({
            rule: "ARCH_LAYER_VIOLATION",
            file: rel,
            importSpec: spec,
            resolvedTarget: resolved,
            from: rule.from,
            forbidImport: rule.forbidImport,
            remediation: rule.remediation || `模块 ${rel} 属于 ${rule.from} 层，禁止直接依赖 ${rule.forbidImport}；请改为通过抽象接口或服务层解耦。`,
          });
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    checkedFiles,
  };
}
