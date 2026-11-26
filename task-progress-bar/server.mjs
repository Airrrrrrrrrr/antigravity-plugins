import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.basename(__dirname) === "dist" ? path.resolve(__dirname, "..") : __dirname;

const APP_URI = "ui://progress/app.html";
const APP_MIME = "text/html;profile=mcp-app";
const DEFAULT_AUTO_CLOSE_SEC = 8;
const BAR_WIDTH = 20;

const HOME_DIR = os.homedir();
const DATA_DIR =
  process.env.AGENT_PROGRESS_DIR || path.join(HOME_DIR, ".config", "opencode");
const STATE_FILE =
  process.env.AGENT_PROGRESS_STATE_FILE ||
  path.join(DATA_DIR, "agent-progress-state.json");
const LOCK_FILE =
  process.env.AGENT_PROGRESS_LOCK_FILE ||
  path.join(DATA_DIR, "agent-progress-ui.lock");
const MCP_LOCK_FILE =
  process.env.AGENT_PROGRESS_MCP_LOCK_FILE ||
  path.join(DATA_DIR, "agent-progress-mcp.lock");

function resolveFirstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return candidates.find(Boolean) || "";
}

const OVERLAY_SCRIPT = resolveFirstExisting([
  process.env.AGENT_PROGRESS_OVERLAY_SCRIPT,
  path.join(PLUGIN_ROOT, "scripts", "progress_overlay.py"),
  path.join(DATA_DIR, "skills", "task-progress-bar", "scripts", "progress_overlay.py"),
]);

const HTML_PATH = resolveFirstExisting([
  process.env.PROGRESS_APP_HTML,
  path.join(PLUGIN_ROOT, "dist", "app.html"),
  path.join(PLUGIN_ROOT, "ui", "dist", "app.html"),
]);

function resolvePythonGuiExecutable() {
  if (process.platform === "win32") {
    for (const cmd of ["pythonw", "python"]) {
      try {
        const out = execFileSync("where.exe", [cmd], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 3000,
        });
        const candidates = out
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s && fs.existsSync(s));
        // 优先跳过 Microsoft Store 占位存根
        const preferred = candidates.find((p) => !/WindowsApps/i.test(p)) || candidates[0];
        if (preferred) return preferred;
      } catch {
        // continue
      }
    }
    return null;
  }

  for (const cmd of ["python3", "python"]) {
    try {
      const out = execFileSync("which", [cmd], { encoding: "utf8", timeout: 3000 });
      const first = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s && fs.existsSync(s));
      if (first) return first;
    } catch {
      // continue
    }
  }
  return null;
}

const PYTHON_GUI_EXE = resolvePythonGuiExecutable();
const OVERLAY_SUPPORTED = Boolean(
  PYTHON_GUI_EXE &&
    OVERLAY_SCRIPT &&
    fs.existsSync(OVERLAY_SCRIPT) &&
    (process.platform === "win32" ||
      process.platform === "darwin" ||
      process.env.DISPLAY ||
      process.env.WAYLAND_DISPLAY)
);

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    } catch {
      // ignore
    }
  }
}

function isOverlayRunning() {
  const lock = readJsonSafe(LOCK_FILE);
  if (!lock || !lock.pid || !lock.heartbeat_ts) return false;
  const ageSec = Date.now() / 1000 - Number(lock.heartbeat_ts);
  if (ageSec > 8) return false;
  try {
    process.kill(Number(lock.pid), 0);
    return true;
  } catch {
    return false;
  }
}

function launchOverlayFromMcp() {
  if (!OVERLAY_SUPPORTED) return false;
  if (isOverlayRunning()) return true;
  try {
    const child = spawn(
      PYTHON_GUI_EXE,
      [OVERLAY_SCRIPT, "--state-file", STATE_FILE, "--lock-file", LOCK_FILE],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function requestOverlayCloseFromMcp() {
  const state = readJsonSafe(STATE_FILE) || {};
  state.close_requested_ts = Date.now() / 1000;
  writeJsonAtomic(STATE_FILE, state);
}

// ---- 纯 Node.js 内置进度状态引擎（与 progress_timer.py 完全同构，无 Python 亦可独立运行） ----

function fmtDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}h ${pad(m)}m ${pad(s)}s` : `${pad(m)}m ${pad(s)}s`;
}

function fmtClock(tsSec) {
  const d = new Date(tsSec * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function buildBar(pct) {
  const p = Math.max(0, Math.min(100, Number(pct)));
  const filled = Math.max(0, Math.min(BAR_WIDTH, Math.round((p / 100) * BAR_WIDTH)));
  return "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
}

function calibrateOnStep(state, newIndex, remainMin, now) {
  const stages = Array.isArray(state.stages) && state.stages.length > 0 ? state.stages : ["执行中"];
  const totalStages = stages.length;
  const estTotalSec = Math.max(15, Number(state.est_total_sec ?? 300));
  const startTs = Number(state.start_ts ?? now);
  const elapsed = Math.max(0, now - startTs);
  const remainingStages = Math.max(1, totalStages - newIndex + 1);

  if (remainMin !== undefined && remainMin !== null) {
    const remSec = Math.max(5, Number(remainMin) * 60);
    state.override_remain_sec = remSec;
    state.override_remain_ts = now;
    state.calibrated_total_sec = elapsed + remSec;
    state.stage_est_sec = Math.max(10, remSec / remainingStages);
  } else {
    state.override_remain_sec = null;
    state.override_remain_ts = null;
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
      state.calibrated_total_sec = elapsed + remBudget;
      state.stage_est_sec = Math.max(10, remBudget / remainingStages);
    } else {
      const remBudget = Math.max(15, estTotalSec - elapsed);
      state.calibrated_total_sec = elapsed + remBudget;
      state.stage_est_sec = Math.max(10, remBudget / totalStages);
    }
  }
}

function renderMarkdownBanner(state, now = Date.now() / 1000) {
  if (!state) {
    return "> 📊 **实施进度**：暂无进行中的计时任务";
  }
  const stages = Array.isArray(state.stages) && state.stages.length > 0 ? state.stages : ["执行中"];
  const totalStages = stages.length;
  const curIdx = Math.max(1, Math.min(totalStages, Number(state.current_index ?? 1)));
  const startTs = Number(state.start_ts ?? now);
  const isDone = state.status === "done";
  const doneTs = Number(state.done_ts ?? now);
  const elapsed = isDone ? Math.max(0, doneTs - startTs) : Math.max(0, now - startTs);

  let pct = 100;
  let remainSec = 0;
  let isOvertime = false;
  let overtimeSec = 0;

  if (!isDone) {
    const hasItems =
      state.item_total != null && Number(state.item_total) > 0 && state.item_current != null;
    if (hasItems) {
      pct = Math.max(0, Math.min(99.9, (Number(state.item_current) / Number(state.item_total)) * 100));
    } else {
      let floor = ((curIdx - 1) / totalStages) * 100;
      let ceil = (curIdx / totalStages) * 100;
      if (curIdx === totalStages) ceil = Math.min(ceil, 99.0);
      if (state.custom_pct != null) {
        floor = Math.max(floor, Math.min(98.5, Number(state.custom_pct)));
        if (ceil <= floor + 0.5) ceil = Math.min(99.0, floor + Math.max(2.0, (100 - floor) * 0.5));
      }
      const stageStart = Number(state.stage_start_ts ?? state.updated_ts ?? startTs);
      const stageEst = Math.max(10, Number(state.stage_est_sec ?? 60));
      const u = Math.max(0, now - stageStart) / stageEst;
      const frac = u <= 0.82 ? u : 0.82 + 0.15 * (1 - Math.exp(-(u - 0.82) * 1.15));
      pct = Math.max(0.5, Math.min(99.0, floor + frac * (ceil - floor)));
    }

    if (state.override_remain_sec != null && state.override_remain_ts != null) {
      const raw = Number(state.override_remain_sec) - Math.max(0, now - Number(state.override_remain_ts));
      if (raw >= 0) remainSec = raw;
      else {
        isOvertime = true;
        overtimeSec = -raw;
      }
    } else {
      const cal = Math.max(15, Number(state.calibrated_total_sec ?? state.est_total_sec ?? 300));
      const raw = cal - elapsed;
      if (raw >= 0) remainSec = raw;
      else {
        isOvertime = true;
        overtimeSec = -raw;
      }
    }
  }

  const pctStr = isDone ? "100%" : `${pct.toFixed(1)}%`;
  const bar = buildBar(pct);
  const etaStr = isDone
    ? `${fmtClock(doneTs)} (已完成)`
    : isOvertime
    ? `收尾中 (超出预估 +${fmtDuration(overtimeSec)})`
    : `约 ${fmtClock(now + remainSec)} (剩余 ~${fmtDuration(remainSec)})`;
  const stageLabel = isDone
    ? `已完成 (${totalStages}/${totalStages})：${state.note || "全部阶段执行完毕"}`
    : `[${curIdx}/${totalStages}] ${stages[curIdx - 1]}${state.note ? " — " + state.note : ""}`;

  return [
    `> 📊 **实施进度**：\`[${bar}] ${pctStr}\` | **任务**：${state.task || "Agent 任务"}`,
    `> ⏱️ **已执行时间**：\`${fmtDuration(elapsed)}\` (始于 \`${fmtClock(startTs)}\`) | 🏁 **预计完成时间**：\`${etaStr}\` | 📍 **当前阶段**：${stageLabel}`,
  ].join("\n");
}

function applyProgressAction(args) {
  const now = Date.now() / 1000;
  const action = args.action;

  if (action === "status") {
    const cur = readJsonSafe(STATE_FILE);
    return renderMarkdownBanner(cur, now);
  }

  if (action === "start") {
    const stages = (args.stages || "准备,执行,验证")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (stages.length === 0) stages.push("阶段 1");
    const estTotalSec = Math.max(20, Number(args.estMin ?? 5) * 60);
    const taskId = `${Math.floor(now * 1000)}-${crypto.randomBytes(3).toString("hex")}`;
    const state = {
      task_id: taskId,
      task: args.task || "Agent 任务",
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
      no_ui: Boolean(args.noUi),
      status: "in_progress",
      done_ts: null,
      close_requested_ts: 0,
    };
    writeJsonAtomic(STATE_FILE, state);
    return renderMarkdownBanner(state, now);
  }

  if (action === "step") {
    let state = readJsonSafe(STATE_FILE);
    if (!state || state.status === "done") {
      const count = Math.max(args.index ?? 1, 4);
      const stages = Array.from({ length: count }, (_, i) => `阶段 ${i + 1}`);
      state = {
        task_id: `${Math.floor(now * 1000)}-${crypto.randomBytes(3).toString("hex")}`,
        task: args.task || "当前任务",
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
        no_ui: Boolean(args.noUi),
        status: "in_progress",
      };
    }
    const stages = Array.isArray(state.stages) && state.stages.length > 0 ? state.stages : ["执行中"];
    const prevIdx = Number(state.current_index ?? 1);
    const newIdx = Math.max(1, Math.min(stages.length, Number(args.index ?? prevIdx)));
    const history = Array.isArray(state.stage_history) ? state.stage_history : [];

    if (newIdx !== prevIdx) {
      for (const h of history) {
        if (h.index === prevIdx && h.ended_ts == null) h.ended_ts = now;
      }
      state.stage_start_ts = now;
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

    state.stage_history = history.slice(-30);
    state.current_index = newIdx;
    state.updated_ts = now;
    if (args.note !== undefined) state.note = args.note;
    state.custom_pct = args.pct !== undefined ? args.pct : null;
    if (args.current !== undefined) state.item_current = args.current;
    if (args.total !== undefined) state.item_total = args.total;
    if (args.unit !== undefined) state.item_unit = args.unit;
    calibrateOnStep(state, newIdx, args.remainMin, now);
    state.status = "in_progress";
    state.done_ts = null;
    state.close_requested_ts = 0;
    writeJsonAtomic(STATE_FILE, state);
    return renderMarkdownBanner(state, now);
  }

  if (action === "tick") {
    const state = readJsonSafe(STATE_FILE);
    if (!state) return "> 📊 **实施进度**：暂无进行中的计时任务";
    state.updated_ts = now;
    if (args.current !== undefined) state.item_current = args.current;
    if (args.total !== undefined) state.item_total = args.total;
    if (args.unit !== undefined) state.item_unit = args.unit;
    if (args.pct !== undefined) state.custom_pct = args.pct;
    if (args.remainMin !== undefined) {
      const remSec = Math.max(5, Number(args.remainMin) * 60);
      state.override_remain_sec = remSec;
      state.override_remain_ts = now;
      state.calibrated_total_sec = Math.max(0, now - Number(state.start_ts ?? now)) + remSec;
    }
    if (args.note !== undefined) state.note = args.note;
    writeJsonAtomic(STATE_FILE, state);
    return renderMarkdownBanner(state, now);
  }

  if (action === "done") {
    const state = readJsonSafe(STATE_FILE) || {
      task_id: `${Math.floor(now * 1000)}-${crypto.randomBytes(3).toString("hex")}`,
      task: "当前任务",
      start_ts: now,
      est_total_sec: 0,
      stages: ["完成"],
      current_index: 1,
      stage_history: [],
    };
    const history = Array.isArray(state.stage_history) ? state.stage_history : [];
    for (const h of history) {
      if (h.ended_ts == null) h.ended_ts = now;
    }
    state.stage_history = history;
    state.status = "done";
    state.done_ts = now;
    state.updated_ts = now;
    state.current_index = Array.isArray(state.stages) && state.stages.length > 0 ? state.stages.length : 1;
    if (args.note !== undefined) state.note = args.note;
    if (state.auto_close_sec == null) state.auto_close_sec = DEFAULT_AUTO_CLOSE_SEC;
    if (state.item_total != null) state.item_current = state.item_total;
    writeJsonAtomic(STATE_FILE, state);
    return renderMarkdownBanner(state, now);
  }

  return "";
}

// ---- 持久化心跳 + 状态文件监听（自动托管桌面悬浮条） ----

let lastWatchedMtime = 0;
let lastAutoLaunchedTaskId = "";
let lastHandledOpenTs = Date.now() / 1000;

function writeMcpHeartbeat() {
  writeJsonAtomic(MCP_LOCK_FILE, {
    pid: process.pid,
    heartbeat_ts: Date.now() / 1000,
  });
}

function cleanupMcpLock() {
  try {
    const cur = readJsonSafe(MCP_LOCK_FILE);
    if (cur && Number(cur.pid) === process.pid) {
      fs.unlinkSync(MCP_LOCK_FILE);
    }
  } catch {
    // ignore
  }
}

function checkStateForOverlayAutoLaunch() {
  if (!OVERLAY_SUPPORTED) return;
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const stat = fs.statSync(STATE_FILE);
    if (stat.mtimeMs === lastWatchedMtime) return;
    lastWatchedMtime = stat.mtimeMs;

    const state = readJsonSafe(STATE_FILE);
    if (!state) return;

    const nowSec = Date.now() / 1000;
    const openReq = Number(state.open_requested_ts || 0);
    if (openReq > lastHandledOpenTs && nowSec - openReq < 15) {
      lastHandledOpenTs = openReq;
      launchOverlayFromMcp();
      if (state.task_id) lastAutoLaunchedTaskId = String(state.task_id);
      return;
    }

    if (
      state.status === "in_progress" &&
      state.no_ui !== true &&
      state.task_id &&
      String(state.task_id) !== lastAutoLaunchedTaskId
    ) {
      const updatedTs = Number(state.updated_ts || state.start_ts || 0);
      if (nowSec - updatedTs < 7200) {
        lastAutoLaunchedTaskId = String(state.task_id);
        launchOverlayFromMcp();
      }
    }
  } catch {
    // ignore
  }
}

function buildSnapshot() {
  const state = readJsonSafe(STATE_FILE);
  return {
    state,
    serverNow: Date.now() / 1000,
    overlayRunning: isOverlayRunning(),
    overlaySupported: OVERLAY_SUPPORTED,
  };
}

function summarizeSnapshot(snap) {
  const s = snap.state;
  if (!s) {
    return "当前暂无进行中的进度条任务。调用 update_progress 或 progress_timer.py start 即可开始实时跟踪。";
  }
  const stages = Array.isArray(s.stages) ? s.stages : [];
  const idx = Math.max(1, Math.min(stages.length || 1, Number(s.current_index || 1)));
  const stageName = stages[idx - 1] || "执行中";
  const statusLabel =
    s.status === "done"
      ? "已完成 (100%)"
      : `进行中 [${idx}/${stages.length || 1}] ${stageName}`;
  const overlayLabel = !snap.overlaySupported
    ? "未检测到 Python 浮窗环境"
    : snap.overlayRunning
    ? "已开启"
    : "未开启";
  return `任务「${s.task || "Agent 任务"}」状态：${statusLabel}${
    s.note ? " — " + s.note : ""
  } | 桌面悬浮条：${overlayLabel}`;
}

const server = new McpServer(
  {
    name: "task-progress-bar",
    version: "1.1.0",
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
    title: "实时动态任务进度条",
    description:
      "类文件下载风格的实时动态任务进度条界面（平滑百分比、流光动画、实时倒计时 ETA）。",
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
      "打开或刷新 Antigravity 实时动态进度条侧边栏面板（跨设备免配置，实时跳动百分比与预计剩余时间）。支持空参数调用。",
    inputSchema: {
      ensureDesktopOverlay: z
        .boolean()
        .optional()
        .describe("可选：是否同时确保桌面悬浮进度条已开启"),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "实时进度条" },
          { type: "global", title: "实时进度条" },
        ],
      },
    },
  },
  async (args) => {
    if (args && args.ensureDesktopOverlay && OVERLAY_SUPPORTED) {
      launchOverlayFromMcp();
      await new Promise((r) => setTimeout(r, 400));
    }
    const snap = buildSnapshot();
    return {
      content: [{ type: "text", text: summarizeSnapshot(snap) }],
      structuredContent: snap,
    };
  }
);

server.registerTool(
  "update_progress",
  {
    title: "更新任务实时进度",
    description:
      "直接启动、推进、微调或完成实时任务进度条（纯 Node.js 原生写入共享状态，不依赖 Python；若本机有 Python+Tkinter 则自动联动桌面悬浮条）。",
    inputSchema: {
      action: z.enum(["start", "step", "tick", "done", "status"]).describe("操作类型"),
      task: z.string().optional().describe("start 时必填：任务简称"),
      estMin: z.number().optional().describe("start 时可选：预计总耗时（分钟）"),
      stages: z.string().optional().describe("start 时必填：逗号分隔阶段名称列表"),
      index: z.number().int().optional().describe("step 时必填：当前阶段序号（从 1 开始）"),
      pct: z.number().optional().describe("可选：手动指定百分比下限 (0~99)"),
      remainMin: z.number().optional().describe("可选：手动修正剩余预计分钟数"),
      current: z.number().optional().describe("可选：当前已完成子项数"),
      total: z.number().optional().describe("可选：子项总数"),
      unit: z.string().optional().describe("可选：子项单位，如 页/条/文件"),
      note: z.string().optional().describe("当前阶段动作简述"),
      noUi: z.boolean().optional().describe("可选：不自动拉起桌面悬浮条"),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
    },
  },
  async (args) => {
    const banner = applyProgressAction(args);
    if ((args.action === "start" || args.action === "step") && !args.noUi && OVERLAY_SUPPORTED) {
      launchOverlayFromMcp();
      await new Promise((r) => setTimeout(r, 300));
    }
    const snap = buildSnapshot();
    return {
      content: [{ type: "text", text: banner || summarizeSnapshot(snap) }],
      structuredContent: snap,
    };
  }
);

server.registerTool(
  "app_get_progress",
  {
    title: "获取实时进度快照",
    description: "供 MCP App 面板内部轮询最新进度状态文件。",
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
  "app_toggle_overlay",
  {
    title: "切换桌面悬浮进度条",
    description: "供 MCP App 面板一键开启或关闭桌面悬浮进度条。",
    inputSchema: {
      action: z.enum(["open", "close", "toggle"]).optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async (args) => {
    const running = isOverlayRunning();
    const act = args?.action || "toggle";
    const target = act === "toggle" ? (running ? "close" : "open") : act;
    if (target === "open") {
      launchOverlayFromMcp();
    } else {
      requestOverlayCloseFromMcp();
    }
    await new Promise((r) => setTimeout(r, 500));
    const snap = buildSnapshot();
    return {
      content: [{ type: "text", text: target }],
      structuredContent: snap,
    };
  }
);

writeMcpHeartbeat();
const hbTimer = setInterval(writeMcpHeartbeat, 3000);
hbTimer.unref();
const watchTimer = setInterval(checkStateForOverlayAutoLaunch, 400);
watchTimer.unref();

process.on("exit", cleanupMcpLock);
process.on("SIGINT", () => {
  cleanupMcpLock();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanupMcpLock();
  process.exit(0);
});

const transport = new StdioServerTransport();
await server.connect(transport);
