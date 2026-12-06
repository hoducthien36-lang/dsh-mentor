import { createHash } from "node:crypto";
import { readdir, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { calibrateWork } from "./work-history.js";
import { writeState } from "../persist/store.js";
import { queryAcceptedLessons, listProjectLessons, recordLessonFeedback } from "./lessons.js";

export async function createSessionStores(factory, config) {
  const stores = new Map();
  const creating = new Map();
  let closing = false;
  const legacy = await factory(config.stateDir);
  let selected = legacy;
  const applySettings = (store) => {
    store.settings = Object.freeze({ ...config, requireCheckpointReviews: true });
    store.shuttingDown = closing;
    return store;
  };
  applySettings(legacy);
  stores.set("legacy", legacy);
  const base = config.stateDir ? path.join(config.stateDir, "sessions") : null;
  if (base) {
    await mkdir(base, { recursive: true });
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9]{32}$/.test(entry.name)) stores.set(entry.name, applySettings(await factory(path.join(base, entry.name))));
    }
  }
  // v0.4 防脑裂：若崩溃导致同一 task.id 落在多个会话目录，启动期按 (ownershipGeneration, revision, updatedAt) 保留最新一份并清理旧副本
  const byTaskId = new Map();
  const rank = (t) => [Number.isInteger(t?.ownershipGeneration) ? t.ownershipGeneration : 0, Number(t?.revision) || 0, Number(t?.updatedAt) || 0];
  const isNewer = (a, b) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i += 1) { if (ra[i] !== rb[i]) return ra[i] > rb[i]; }
    return false;
  };
  for (const s of new Set(stores.values())) {
    const t = s.get();
    if (!t?.id) continue;
    const prev = byTaskId.get(t.id);
    if (!prev) { byTaskId.set(t.id, s); continue; }
    if (isNewer(t, prev.get())) {
      await (prev.removePersisted ? prev.removePersisted() : prev.clear?.());
      if (selected === prev) selected = s;
      byTaskId.set(t.id, s);
    } else {
      await (s.removePersisted ? s.removePersisted() : s.clear?.());
      if (selected === s) selected = prev;
    }
  }
  const all = () => [...new Set(stores.values())];
  const taskStore = (id) => all().find(s => s.get()?.id === id);
  const findSession = sessionId => all().find(s => {
      const t = s.get();
      return t && (t.mainSessionId === sessionId || t.reviewJobs?.some(j => j.sessionId === sessionId) || t.nodeRuns?.some(r => r.workerSessionId === sessionId));
    });
  const forSession = async (sessionId) => {
    if (closing) throw new Error("插件正在卸载，不能创建或选择会话");
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("当前操作缺少宿主会话身份");
    const found = findSession(sessionId);
    if (found) { selected = found; return found; }
    const key = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
    if (!stores.has(key)) {
      if (!creating.has(key)) {
        creating.set(
          key,
          factory(base ? path.join(base, key) : "")
            .then((s) => {
              applySettings(s);
              stores.set(key, s);
              return s;
            })
            .finally(() => creating.delete(key)),
        );
      }
      await creating.get(key);
    }
    if (closing) throw new Error("插件正在卸载，不能创建或选择会话");
    selected = stores.get(key);
    return selected;
  };
  const selectReadOnly = (payload) => {
    const safe = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    const targetTaskId = safe.taskId || safe.params?.taskId;
    if (targetTaskId) {
      const s = taskStore(targetTaskId);
      if (!s) throw new Error("任务不存在或尚未加载，请刷新任务列表");
      return s;
    }
    if (typeof safe.sessionId === "string" && safe.sessionId.trim()) {
      const found = findSession(safe.sessionId);
      if (found) return found;
      const key = createHash("sha256").update(safe.sessionId).digest("hex").slice(0, 32);
      const byKey = stores.get(key);
      if (byKey) return byKey;
      // 显式按 sessionId 查询未知会话时返回空只读视图，绝不回退到其他会话的全局 selected 误导归属
      return { get: () => null, settings: config };
    }
    return selected;
  };
  // 2026-11-13 修：tasks 列表不过滤终态，导致面板把早已归档的任务（含其停在 rework 的阶段进度）
  // 当成进行中的任务一直显示。归档 = 不再关心，从 summaries 里剔除；all()/select()/get() 不受影响，
  // 归档任务仍可按 id 选中与读取。
  const summarize = () => all().map(s => s.get()).filter(t => t && t.phase !== "archived").sort((a,b) => b.updatedAt-a.updatedAt).map(t => ({ taskId:t.id, mainSessionId:t.mainSessionId??null, objective:t.objective, phase:t.phase, revision:t.revision }));
  async function projectHistory(current) {
    if (typeof current?.workspaceRoot !== "string" || !current.workspaceRoot.trim()) return [];
    const rootKey = value => {
      const resolved = path.resolve(value);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const root = rootKey(current.workspaceRoot);

    const MAX_PROJECT_HISTORY = 30;
    const MAX_ARCHIVE_SCAN = 500;
    const candidates = all().map(store => store.get()).filter(
      (t) => t && typeof t.workspaceRoot === "string" && t.workspaceRoot.trim() && rootKey(t.workspaceRoot) === root,
    );
    const seenIds = new Set([current.id, ...candidates.map((t) => t.id)]);
    if (config.stateDir) {
      const dir = path.join(config.stateDir, "history");
      try {
        const names = (await readdir(dir, { withFileTypes: true }))
          .filter(entry => entry.isFile() && /^[a-f0-9]{64}\.json$/u.test(entry.name));
        const files = await Promise.all(names.map(async entry => {
          const file = path.join(dir, entry.name);
          try { return { file, time: (await stat(file)).mtimeMs }; }
          catch { return null; }
        }));
        const sortedFiles = files.filter(Boolean).sort((a, b) => b.time - a.time).slice(0, MAX_ARCHIVE_SCAN);
        let matchedArchiveCount = 0;
        // 先按项目过滤，再截断至 30 条本项目历史，避免其他项目的归档把本项目样本全部挤掉
        for (const item of sortedFiles) {
          if (matchedArchiveCount >= MAX_PROJECT_HISTORY) break;
          try {
            const parsed = JSON.parse(await readFile(item.file, "utf8"));
            if (!parsed || typeof parsed.workspaceRoot !== "string" || !parsed.workspaceRoot.trim()) continue;
            if (rootKey(parsed.workspaceRoot) !== root) continue;
            if (seenIds.has(parsed.id)) continue;
            seenIds.add(parsed.id);
            candidates.push(parsed);
            matchedArchiveCount += 1;
          } catch {}
        }
      } catch (error) { if (error?.code !== "ENOENT") throw error; }
    }
    const history = [];
    const seen = new Set([current.id]);
    for (const task of candidates.filter(Boolean).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))) {
      if (seen.has(task.id) || typeof task.workspaceRoot !== "string" || !task.workspaceRoot.trim() || rootKey(task.workspaceRoot) !== root) continue;
      seen.add(task.id);
      history.push(task);
      if (history.length >= MAX_PROJECT_HISTORY) break;
    }
    return history;
  }
  async function lessons(current, query = "", { touchedPaths = null } = {}) {
    const keyword = String(query).trim().toLowerCase();
    const results = [];
    const seenLesson = new Set();
    if (config.stateDir && current?.workspaceRoot) {
      // v0.5 修复：持久化模式严格遵守 candidate-first，绝不经 projectHistory 泄漏未采纳历史 finding
      try {
        const accepted = await queryAcceptedLessons(config.stateDir, {
          workspaceRoot: current.workspaceRoot,
          query,
          touchedPaths,
          limit: 5,
        });
        for (const item of accepted) {
          const text = String(item.lesson ?? "").trim();
          if (!text || seenLesson.has(text.toLowerCase())) continue;
          seenLesson.add(text.toLowerCase());
          results.push({
            source: "accepted-lesson",
            fingerprint: item.fingerprint,
            kind: item.kind ?? item.source,
            taskId: item.sourceTaskIds?.at(-1) ?? null,
            stageId: item.stageId ?? null,
            lesson: text,
            rule: item.rule ?? text,
            ...(item.fileMatch?.length ? { fileMatch: item.fileMatch } : {}),
            occurrences: item.occurrences ?? 1,
            helpful: item.helpful ?? 0,
            harmful: item.harmful ?? 0,
          });
          if (results.length === 5) break;
        }
        if (results.length > 0) {
          try {
            await recordLessonFeedback(config.stateDir, {
              fingerprints: results.map((r) => r.fingerprint),
              outcome: "injected",
              workspaceRoot: current.workspaceRoot,
            });
          } catch {}
        }
      } catch {
        /* 读取异常不阻断主流程 */
      }
      return results;
    }
    // 仅纯内存模式（无 stateDir，兼容隔离单测）才回退检索内存会话历史闭环 finding
    for (const task of await projectHistory(current)) {
      for (const finding of task.findings ?? []) {
        if (finding.status !== "closed") continue;
        const review = task.reviews?.find(item => item.id === finding.resolvedByReviewId && item.verdict === "pass" && !item.selfReviewed);
        if (!review || (keyword && ![task.objective, finding.text].some(value => String(value).toLowerCase().includes(keyword)))) continue;
        const text = String(finding.text ?? "").trim();
        if (seenLesson.has(text.toLowerCase())) continue;
        seenLesson.add(text.toLowerCase());
        results.push({ taskId: task.id, planVersion: review.scope?.planVersion ?? task.planVersion, reviewId: review.id,
          findingId: finding.id, lesson: finding.text, response: finding.responses?.at(-1)?.summary ?? null,
          check: review.checks?.find(item => item.findingIds?.includes(finding.id))?.observation ?? null });
        if (results.length === 5) return results;
      }
    }
    return results;
  }
  async function projectLessons(workspaceRoot) {
    if (!config.stateDir || !workspaceRoot) return { accepted: [], candidates: [], dismissedCount: 0 };
    return listProjectLessons(config.stateDir, { workspaceRoot });
  }
  return {
    get shuttingDown() { return closing; },
    async close() {
      closing = true;
      for (const store of all()) store.shuttingDown = true;
      await Promise.allSettled([...creating.values()]);
      // 再次兜底标记，彻底封堵 creating 微任务窗口逃逸
      for (const store of all()) store.shuttingDown = true;
    },
    lessons,
    projectHistory,
    projectLessons,
    async calibration(current, workClass, stageCount) {
      return workClass ? calibrateWork(await projectHistory(current),workClass,stageCount) : null;
    },
    settings: Object.freeze({ ...config, requireCheckpointReviews: true }),
    get: () => selected.get(), set: (next, meta) => selected.set(next, meta), clear: () => selected.clear(),
    all, summaries: summarize, forSession, findSession, selectReadOnly,
    async forAgent(agent) { return forSession(agent?.session?.id); },
    async select(payload = {}) {
      const safe = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
      const targetTaskId = safe.taskId || safe.params?.taskId;
      if (targetTaskId) {
        const s = taskStore(targetTaskId);
        if (!s) throw new Error("任务不存在或尚未加载，请刷新任务列表");
        return s;
      }
      if (typeof safe.sessionId === "string" && safe.sessionId.trim()) return forSession(safe.sessionId);
      return selected;
    },
    async archiveBeforeReplace(store) {
      const t=store.get();
      if (config.stateDir && t) await writeState(path.join(config.stateDir,"history",createHash("sha256").update(t.id).digest("hex")+".json"),t);
    },
    flush: () => Promise.all(all().map(s => s.flush?.())),
    async drain() {
      let stable = false;
      for (let round = 0; !stable && round < 16; round += 1) {
        await Promise.allSettled([...creating.values()]);
        const current = all();
        const seen = current.map(s => s.flush?.());
        await Promise.allSettled(current.map(s => s.drain?.() ?? s.flush?.()));
        const latest = all();
        stable = creating.size === 0 && latest.length === current.length &&
          latest.every((s, i) => s === current[i] && s.flush?.() === seen[i]);
      }
    },
  };
}
