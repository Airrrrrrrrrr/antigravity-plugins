import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.basename(__dirname) === "dist" ? path.resolve(__dirname, "..") : __dirname;

const APP_URI = "ui://progress/app.html";
const APP_MIME = "text/html;profile=mcp-app";
const DEFAULT_AUTO_CLOSE_SEC = 8;
const MAX_DONE_HISTORY = 8;
const DONE_TTL_SEC = 4 * 3600;

const HOME_DIR = os.homedir();
const DATA_DIR =
  process.env.AGENT_PROGRESS_DIR || path.join(HOME_DIR, ".config", "opencode");
const STATE_FILE =
  process.env.AGENT_PROGRESS_STATE_FILE ||
  path.join(DATA_DIR, "agent-progress-state.json");
const STATE_LOCK_FILE = `${STATE_FILE}.lock`;

function resolveFirstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return candidates.find(Boolean) || "";
}

const HTML_PATH = resolveFirstExisting([
  process.env.PROGRESS_APP_HTML,
  path.join(PLUGIN_ROOT, "dist", "app.html"),
  path.join(PLUGIN_ROOT, "ui", "dist", "app.html"),
]);

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, ms);
}

function withFileLock(fn) {
  const dir = path.dirname(STATE_LOCK_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  let fd = null;
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(STATE_LOCK_FILE, "wx");
      fs.writeSync(fd, `${process.pid}:${Date.now()}`);
      break;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const st = fs.statSync(STATE_LOCK_FILE);
          if (Date.now() - st.mtimeMs > 5000) {
            fs.unlinkSync(STATE_LOCK_FILE);
            continue;
          }
        } catch {
          // lock just disappeared, retry immediately
          continue;
        }
        sleepSync(15);
      } else {
        break;
      }
    }
  }

  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(STATE_LOCK_FILE);
      } catch {
        // ignore
      }
    }
  }
}

function readJsonSafe(filePath) {
  for (let i = 0; i < 4; i++) {
    try {
      if (!fs.existsSync(filePath)) return null;
      const raw = fs.readFileSync(filePath, "utf8");
      if (!raw.trim()) return null;
      return JSON.parse(raw);
    } catch {
      sleepSync(15);
    }
  }
  return null;
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmp, payload, "utf8");
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch {
      sleepSync(20);
    }
  }
  try {
    fs.writeFileSync(filePath, payload, "utf8");
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== "object") {
    return { version: 2, active_task_id: null, tasks: {} };
  }
  // 已是 v2 多任务结构
  if (raw.version === 2 && raw.tasks && typeof raw.tasks === "object" && !Array.isArray(raw.tasks)) {
    const cleanTasks = {};
    for (const [k, v] of Object.entries(raw.tasks)) {
      if (v && typeof v === "object") {
        const tid = String(v.task_id || k);
        cleanTasks[tid] = { ...v, task_id: tid };
      }
    }
    return {
      version: 2,
      active_task_id: raw.active_task_id && cleanTasks[raw.active_task_id] ? raw.active_task_id : null,
      tasks: cleanTasks,
    };
  }
  // 自动兼容迁移 v1 单任务扁平结构
  if (raw.task || raw.stages || raw.status) {
    const tid = String(raw.task_id || `legacy-${Math.floor(Number(raw.start_ts || Date.now() / 1000) * 1000)}`);
    return {
      version: 2,
      active_task_id: tid,
      tasks: {
        [tid]: { ...raw, task_id: tid },
      },
    };
  }
  return { version: 2, active_task_id: null, tasks: {} };
}

function readStore() {
  return normalizeStore(readJsonSafe(STATE_FILE));
}

function pruneStore(store, nowSec) {
  const doneList = Object.values(store.tasks).filter((t) => t.status === "done");
  // 移除超过 TTL 的陈旧已完成任务
  for (const t of doneList) {
    const refTs = Number(t.done_ts ?? t.updated_ts ?? t.start_ts ?? 0);
    if (nowSec - refTs > DONE_TTL_SEC) {
      delete store.tasks[t.task_id];
    }
  }
  // 最多保留最近 MAX_DONE_HISTORY 条已完成任务
  const remainingDone = Object.values(store.tasks)
    .filter((t) => t.status === "done")
    .sort((a, b) => Number(b.done_ts ?? b.updated_ts ?? 0) - Number(a.done_ts ?? a.updated_ts ?? 0));
  if (remainingDone.length > MAX_DONE_HISTORY) {
    for (const old of remainingDone.slice(MAX_DONE_HISTORY)) {
      delete store.tasks[old.task_id];
    }
  }
  if (store.active_task_id && !store.tasks[store.active_task_id]) {
    const active = Object.values(store.tasks)
      .filter((t) => t.status !== "done")
      .sort((a, b) => Number(b.updated_ts ?? b.start_ts ?? 0) - Number(a.updated_ts ?? a.start_ts ?? 0));
    store.active_task_id = active[0]?.task_id || null;
  }
}

function sortTasksForDisplay(tasksMap) {
  const all = Object.values(tasksMap);
  const running = all
    .filter((t) => t.status !== "done")
    .sort((a, b) => Number(a.start_ts ?? 0) - Number(b.start_ts ?? 0));
  const done = all
    .filter((t) => t.status === "done")
    .sort((a, b) => Number(b.done_ts ?? b.updated_ts ?? 0) - Number(a.done_ts ?? a.updated_ts ?? 0));
  return [...running, ...done];
}

function makeTaskId(nowSec) {
  return `t-${Math.floor(nowSec * 1000)}-${crypto.randomBytes(3).toString("hex")}`;
}

function calibrateOnStep(taskObj, newIndex, remainMin, now) {
  const stages = Array.isArray(taskObj.stages) && taskObj.stages.length > 0 ? taskObj.stages : ["执行中"];
  const totalStages = stages.length;
  const estTotalSec = Math.max(15, Number(taskObj.est_total_sec ?? 300));
  const startTs = Number(taskObj.start_ts ?? now);
  const elapsed = Math.max(0, now - startTs);
  const remainingStages = Math.max(1, totalStages - newIndex + 1);

  if (remainMin !== undefined && remainMin !== null) {
    const remSec = Math.max(5, Number(remainMin) * 60);
    taskObj.override_remain_sec = remSec;
    taskObj.override_remain_ts = now;
    taskObj.calibrated_total_sec = elapsed + remSec;
    taskObj.stage_est_sec = Math.max(10, remSec / remainingStages);
  } else {
    taskObj.override_remain_sec = null;
    taskObj.override_remain_ts = null;
    if (newIndex > 1) {
      const completedRatio = (newIndex - 1) / totalStages;
      const paceTotal = elapsed / Math.max(0.05, completedRatio);
      const clampedPace = Math.max(estTotalSec * 0.45, Math.min(estTotalSec * 2.5, paceTotal));
      const blendedTotal = 0.55 * estTotalSec + 0.45 * clampedPace;
      const minRem = Math.max(
        12 * remainingStages,
        (estTotalSec / totalStages) * 0.35 * remainingStages
      );
      const remBudget = Math.max(minRem, blendedTotal - elapsed);
      taskObj.calibrated_total_sec = elapsed + remBudget;
      taskObj.stage_est_sec = Math.max(10, remBudget / remainingStages);
    } else {
      const remBudget = Math.max(15, estTotalSec - elapsed);
      taskObj.calibrated_total_sec = elapsed + remBudget;
      taskObj.stage_est_sec = Math.max(10, remBudget / totalStages);
    }
  }
}

// 可选会话绑定：若宿主为不同对话传入独立 sessionId，自动记住该会话的默认 taskId
const sessionTaskMap = new Map();

function resolveTargetTask(store, args, sessionKey) {
  const explicitId = typeof args.taskId === "string" ? args.taskId.trim() : "";
  if (explicitId) {
    return { taskId: explicitId, taskObj: store.tasks[explicitId] || null, ambiguous: null };
  }

  const explicitTitle = typeof args.task === "string" ? args.task.trim() : "";
  if (explicitTitle) {
    const runningMatches = Object.values(store.tasks)
      .filter((t) => t.status !== "done" && t.task === explicitTitle)
      .sort((a, b) => Number(b.updated_ts ?? b.start_ts ?? 0) - Number(a.updated_ts ?? a.start_ts ?? 0));
    if (runningMatches.length > 0) {
      return { taskId: runningMatches[0].task_id, taskObj: runningMatches[0], ambiguous: null };
    }
    const anyMatches = Object.values(store.tasks)
      .filter((t) => t.task === explicitTitle)
      .sort((a, b) => Number(b.updated_ts ?? b.start_ts ?? 0) - Number(a.updated_ts ?? a.start_ts ?? 0));
    if (anyMatches.length > 0) {
      return { taskId: anyMatches[0].task_id, taskObj: anyMatches[0], ambiguous: null };
    }
  }

  if (sessionKey && sessionTaskMap.has(sessionKey)) {
    const boundId = sessionTaskMap.get(sessionKey);
    if (store.tasks[boundId]) {
      return { taskId: boundId, taskObj: store.tasks[boundId], ambiguous: null };
    }
  }

  const runningAll = Object.values(store.tasks).filter((t) => t.status !== "done");
  if (runningAll.length === 1) {
    return { taskId: runningAll[0].task_id, taskObj: runningAll[0], ambiguous: null };
  }
  if (runningAll.length > 1) {
    // 多个并行任务且未指定 taskId / task：拒绝猜错，防止标题与阶段错位！
    return { taskId: null, taskObj: null, ambiguous: runningAll };
  }

  if (store.active_task_id && store.tasks[store.active_task_id]) {
    return {
      taskId: store.active_task_id,
      taskObj: store.tasks[store.active_task_id],
      ambiguous: null,
    };
  }
  return { taskId: null, taskObj: null, ambiguous: null };
}

function summarizeTask(t) {
  if (!t) return "无任务";
  const stages = Array.isArray(t.stages) ? t.stages : [];
  const idx = Math.max(1, Math.min(stages.length || 1, Number(t.current_index || 1)));
  const stageName = stages[idx - 1] || "执行中";
  const statusLabel =
    t.status === "done"
      ? "已完成 (100%)"
      : `进行中 [${idx}/${stages.length || 1}] ${stageName}`;
  return `[taskId=${t.task_id}] 任务「${t.task || "Agent 任务"}」${statusLabel}${
    t.note ? " — " + t.note : ""
  }`;
}

function applyProgressAction(args, sessionKey) {
  return withFileLock(() => {
    const now = Date.now() / 1000;
    const store = readStore();
    const action = args.action;

    if (action === "status") {
      const sorted = sortTasksForDisplay(store.tasks);
      const running = sorted.filter((t) => t.status !== "done");
      return {
        ok: true,
        store,
        targetTask: running[0] || sorted[0] || null,
        message:
          running.length > 0
            ? `当前并行任务 (${running.length} 个)：${running.map(summarizeTask).join(" | ")}`
            : sorted.length > 0
            ? `当前无进行中任务，最近完成：${summarizeTask(sorted[0])}`
            : "当前暂无进行中的进度条任务。",
      };
    }

    if (action === "clear_done") {
      let removed = 0;
      for (const [tid, t] of Object.entries(store.tasks)) {
        if (t.status === "done") {
          delete store.tasks[tid];
          removed++;
        }
      }
      pruneStore(store, now);
      writeJsonAtomic(STATE_FILE, store);
      return {
        ok: true,
        store,
        targetTask: null,
        message: `ok (clear_done) — 已清理 ${removed} 条已完成任务卡片。`,
      };
    }

    if (action === "remove") {
      const resolved = resolveTargetTask(store, args, sessionKey);
      if (resolved.ambiguous) {
        const list = resolved.ambiguous.map((t) => `${t.task_id}(${t.task})`).join(", ");
        return {
          ok: false,
          store,
          targetTask: null,
          message: `未执行 remove：当前有多个并行任务 [${list}]，请显式传入 taskId。`,
        };
      }
      if (resolved.taskId && store.tasks[resolved.taskId]) {
        const name = store.tasks[resolved.taskId].task;
        delete store.tasks[resolved.taskId];
        pruneStore(store, now);
        writeJsonAtomic(STATE_FILE, store);
        return {
          ok: true,
          store,
          targetTask: null,
          message: `ok (remove) — 已移除任务卡片「${name}」(${resolved.taskId})。`,
        };
      }
      return { ok: true, store, targetTask: null, message: "ok (remove) — 未找到对应任务。" };
    }

    if (action === "start") {
      const stages = (args.stages || "准备,执行,验证")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (stages.length === 0) stages.push("阶段 1");
      const estTotalSec = Math.max(20, Number(args.estMin ?? 5) * 60);
      const requestedId = typeof args.taskId === "string" ? args.taskId.trim() : "";
      const taskId = requestedId || makeTaskId(now);
      const taskObj = {
        task_id: taskId,
        task: (args.task || "Agent 任务").trim(),
        start_ts: now,
        updated_ts: now,
        stage_start_ts: now,
        est_total_sec: estTotalSec,
        calibrated_total_sec: estTotalSec,
        stage_est_sec: Math.max(12, estTotalSec / stages.length),
        stages,
        current_index: 1,
        note: args.note || "",
        custom_pct: null,
        override_remain_sec: null,
        override_remain_ts: null,
        item_current: args.total !== undefined ? 0 : null,
        item_total: args.total ?? null,
        item_unit: args.unit || "项",
        stage_history: [
          { index: 1, name: stages[0], started_ts: now, ended_ts: null, note: args.note || "" },
        ],
        auto_close_sec: DEFAULT_AUTO_CLOSE_SEC,
        status: "in_progress",
        done_ts: null,
      };
      store.tasks[taskId] = taskObj;
      store.active_task_id = taskId;
      if (sessionKey) sessionTaskMap.set(sessionKey, taskId);
      pruneStore(store, now);
      writeJsonAtomic(STATE_FILE, store);
      const activeCount = Object.values(store.tasks).filter((t) => t.status !== "done").length;
      return {
        ok: true,
        store,
        targetTask: taskObj,
        message: `ok (start) ${summarizeTask(taskObj)}（当前并行 ${activeCount} 个任务；后续 step/tick/done 请务必传 taskId="${taskId}" 避免并发错位；请勿在对话正文输出文本进度横幅）。`,
      };
    }

    if (action === "step") {
      const resolved = resolveTargetTask(store, args, sessionKey);
      if (resolved.ambiguous) {
        const list = resolved.ambiguous.map((t) => `${t.task_id}：「${t.task}」`).join("；");
        return {
          ok: false,
          store,
          targetTask: null,
          message: `拒绝更新（防止并发错位）：当前有 ${resolved.ambiguous.length} 个并行任务（${list}），调用 step 时必须传入 taskId（或与 start 一致的 task 名称）！`,
        };
      }

      let taskId = resolved.taskId;
      let taskObj = resolved.taskObj;
      if (!taskObj || taskObj.status === "done") {
        taskId = taskId || makeTaskId(now);
        const count = Math.max(args.index ?? 1, 4);
        const stages =
          args.stages && args.stages.trim()
            ? args.stages
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : Array.from({ length: count }, (_, i) => `阶段 ${i + 1}`);
        taskObj = {
          task_id: taskId,
          task: (args.task || "当前任务").trim(),
          start_ts: now,
          updated_ts: now,
          stage_start_ts: now,
          est_total_sec: 300,
          calibrated_total_sec: 300,
          stage_est_sec: 75,
          stages,
          current_index: 1,
          stage_history: [],
          auto_close_sec: DEFAULT_AUTO_CLOSE_SEC,
          status: "in_progress",
        };
        store.tasks[taskId] = taskObj;
      }

      const stages = Array.isArray(taskObj.stages) && taskObj.stages.length > 0 ? taskObj.stages : ["执行中"];
      const prevIdx = Number(taskObj.current_index ?? 1);
      const newIdx = Math.max(1, Math.min(stages.length, Number(args.index ?? prevIdx)));
      const history = Array.isArray(taskObj.stage_history) ? taskObj.stage_history : [];

      if (newIdx !== prevIdx) {
        for (const h of history) {
          if (h.index === prevIdx && h.ended_ts == null) h.ended_ts = now;
        }
        taskObj.stage_start_ts = now;
        history.push({
          index: newIdx,
          name: stages[newIdx - 1],
          started_ts: now,
          ended_ts: null,
          note: args.note || "",
        });
      } else if (args.note !== undefined && history.length > 0) {
        history[history.length - 1].note = args.note;
      }

      taskObj.stage_history = history.slice(-30);
      taskObj.current_index = newIdx;
      taskObj.updated_ts = now;
      if (args.note !== undefined) taskObj.note = args.note;
      taskObj.custom_pct = args.pct !== undefined ? args.pct : null;
      if (args.current !== undefined) taskObj.item_current = args.current;
      if (args.total !== undefined) taskObj.item_total = args.total;
      if (args.unit !== undefined) taskObj.item_unit = args.unit;
      calibrateOnStep(taskObj, newIdx, args.remainMin, now);
      taskObj.status = "in_progress";
      taskObj.done_ts = null;

      store.active_task_id = taskId;
      if (sessionKey) sessionTaskMap.set(sessionKey, taskId);
      pruneStore(store, now);
      writeJsonAtomic(STATE_FILE, store);
      return {
        ok: true,
        store,
        targetTask: taskObj,
        message: `ok (step) ${summarizeTask(taskObj)}。进度仅在侧边栏展示，请勿在对话正文输出文本进度横幅。`,
      };
    }

    if (action === "tick") {
      const resolved = resolveTargetTask(store, args, sessionKey);
      if (resolved.ambiguous) {
        const list = resolved.ambiguous.map((t) => `${t.task_id}：「${t.task}」`).join("；");
        return {
          ok: false,
          store,
          targetTask: null,
          message: `拒绝更新（防止并发错位）：当前有 ${resolved.ambiguous.length} 个并行任务（${list}），调用 tick 时必须传入 taskId！`,
        };
      }
      const taskObj = resolved.taskObj;
      if (!taskObj) {
        return { ok: false, store, targetTask: null, message: "未找到对应任务，请先调用 start。" };
      }
      taskObj.updated_ts = now;
      if (args.current !== undefined) taskObj.item_current = args.current;
      if (args.total !== undefined) taskObj.item_total = args.total;
      if (args.unit !== undefined) taskObj.item_unit = args.unit;
      if (args.pct !== undefined) taskObj.custom_pct = args.pct;
      if (args.remainMin !== undefined) {
        const remSec = Math.max(5, Number(args.remainMin) * 60);
        taskObj.override_remain_sec = remSec;
        taskObj.override_remain_ts = now;
        taskObj.calibrated_total_sec = Math.max(0, now - Number(taskObj.start_ts ?? now)) + remSec;
      }
      if (args.note !== undefined) taskObj.note = args.note;
      writeJsonAtomic(STATE_FILE, store);
      return {
        ok: true,
        store,
        targetTask: taskObj,
        message: `ok (tick) ${summarizeTask(taskObj)}。`,
      };
    }

    if (action === "done") {
      const resolved = resolveTargetTask(store, args, sessionKey);
      if (resolved.ambiguous) {
        const list = resolved.ambiguous.map((t) => `${t.task_id}：「${t.task}」`).join("；");
        return {
          ok: false,
          store,
          targetTask: null,
          message: `拒绝完成（防止误关其他任务）：当前有 ${resolved.ambiguous.length} 个并行任务（${list}），调用 done 时必须传入 taskId！`,
        };
      }
      let taskId = resolved.taskId;
      let taskObj = resolved.taskObj;
      if (!taskObj) {
        taskId = taskId || makeTaskId(now);
        taskObj = {
          task_id: taskId,
          task: (args.task || "当前任务").trim(),
          start_ts: now,
          est_total_sec: 0,
          stages: ["完成"],
          current_index: 1,
          stage_history: [],
        };
        store.tasks[taskId] = taskObj;
      }
      const history = Array.isArray(taskObj.stage_history) ? taskObj.stage_history : [];
      for (const h of history) {
        if (h.ended_ts == null) h.ended_ts = now;
      }
      taskObj.stage_history = history;
      taskObj.status = "done";
      taskObj.done_ts = now;
      taskObj.updated_ts = now;
      taskObj.current_index =
        Array.isArray(taskObj.stages) && taskObj.stages.length > 0 ? taskObj.stages.length : 1;
      if (args.note !== undefined) taskObj.note = args.note;
      if (taskObj.auto_close_sec == null) taskObj.auto_close_sec = DEFAULT_AUTO_CLOSE_SEC;
      if (taskObj.item_total != null) taskObj.item_current = taskObj.item_total;
      if (sessionKey && sessionTaskMap.get(sessionKey) === taskId) {
        sessionTaskMap.delete(sessionKey);
      }
      pruneStore(store, now);
      writeJsonAtomic(STATE_FILE, store);
      return {
        ok: true,
        store,
        targetTask: taskObj,
        message: `ok (done) ${summarizeTask(taskObj)}。进度仅在侧边栏展示，请勿在对话正文输出文本进度横幅。`,
      };
    }

    return { ok: false, store, targetTask: null, message: `未知 action: ${action}` };
  });
}

function buildSnapshot(storeOverride = null) {
  const store = storeOverride || readStore();
  const tasks = sortTasksForDisplay(store.tasks);
  return {
    version: 2,
    serverNow: Date.now() / 1000,
    tasks,
    state: tasks[0] || null,
  };
}

function getSessionKey(extra) {
  if (extra && typeof extra.sessionId === "string" && extra.sessionId.trim()) {
    return extra.sessionId.trim();
  }
  return null;
}

const server = new McpServer(
  {
    name: "task-progress-bar",
    version: "1.3.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

server.registerResource(
  "progress_app_html",
  APP_URI,
  {
    title: "实时进度条",
    description:
      "Antigravity 侧边栏单实例实时动态进度条（支持多任务并行多卡片展示、独立计时、平滑百分比、流光动画与倒计时 ETA）。",
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    let html = "";
    try {
      html = fs.readFileSync(HTML_PATH, "utf8");
    } catch (err) {
      html = `<!doctype html><html><body><p>Progress UI bundle missing (${HTML_PATH}): ${String(
        err
      )}</p></body></html>`;
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  }
);

server.registerTool(
  "open_progress_panel",
  {
    title: "实时进度条",
    description:
      "在 Antigravity 侧边栏打开（或聚焦刷新）实时动态进度条面板；多任务并行时在同一侧边栏内分卡片展示，不在对话中内联显示，也不弹出系统桌面窗口。支持空参数调用。",
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: "实时进度条" }],
      },
    },
  },
  async () => {
    const snap = buildSnapshot();
    const runningCount = snap.tasks.filter((t) => t.status !== "done").length;
    return {
      content: [
        {
          type: "text",
          text: `ok — 侧边栏实时进度条已就绪（当前进行中 ${runningCount} 个，总卡片 ${snap.tasks.length} 个）。仅在侧边栏展示，请勿在对话正文复述文本进度横幅。`,
        },
      ],
      structuredContent: snap,
    };
  }
);

server.registerTool(
  "update_progress",
  {
    title: "更新任务实时进度",
    description:
      "静默更新多任务并发进度状态（start/step/tick/done/status/remove/clear_done），由侧边栏单一面板按 taskId 分卡片实时刷新；多任务并行时，start 会返回唯一 taskId（也可自定义传入 taskId），后续 step/tick/done 务必传入同一 taskId 以彻底避免标题与阶段错位。",
    inputSchema: {
      action: z
        .enum(["start", "step", "tick", "done", "status", "remove", "clear_done"])
        .describe("操作类型"),
      taskId: z
        .string()
        .optional()
        .describe("任务唯一 ID：start 时可自定义或留空自动生成；后续 step/tick/done/remove 强烈建议传回 start 返回的 taskId，确保并行多任务互不串台"),
      task: z.string().optional().describe("start 时必填：任务简称；step/done 未传 taskId 时也可作精确匹配回退"),
      estMin: z.number().optional().describe("start 时可选：预计总耗时（分钟）"),
      stages: z.string().optional().describe("start 时必填：逗号分隔阶段名称列表"),
      index: z.number().int().optional().describe("step 时必填：当前阶段序号（从 1 开始）"),
      pct: z.number().optional().describe("可选：手动指定百分比下限 (0~99)"),
      remainMin: z.number().optional().describe("可选：手动修正剩余预计分钟数"),
      current: z.number().optional().describe("可选：当前已完成子项数"),
      total: z.number().optional().describe("可选：子项总数"),
      unit: z.string().optional().describe("可选：子项单位，如 页/条/文件"),
      note: z.string().optional().describe("当前阶段动作简述"),
    },
  },
  async (args, extra) => {
    const res = applyProgressAction(args, getSessionKey(extra));
    const snap = buildSnapshot(res.store);
    return {
      content: [{ type: "text", text: res.message }],
      structuredContent: {
        ...snap,
        taskId: res.targetTask?.task_id || null,
      },
    };
  }
);

server.registerTool(
  "app_get_progress",
  {
    title: "获取实时进度快照",
    description: "供侧边栏面板内部轮询最新多任务进度状态。",
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async () => {
    const snap = buildSnapshot();
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snap,
    };
  }
);

server.registerTool(
  "app_dismiss_task",
  {
    title: "关闭单个任务卡片",
    description: "供侧边栏面板内部移除指定 taskId 的任务卡片。",
    inputSchema: {
      taskId: z.string().describe("要移除的任务 ID"),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const res = applyProgressAction({ action: "remove", taskId: args.taskId }, null);
    const snap = buildSnapshot(res.store);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snap,
    };
  }
);

server.registerTool(
  "app_clear_done",
  {
    title: "清空全部已完成卡片",
    description: "供侧边栏面板内部一键清空已完成任务卡片。",
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async () => {
    const res = applyProgressAction({ action: "clear_done" }, null);
    const snap = buildSnapshot(res.store);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snap,
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
