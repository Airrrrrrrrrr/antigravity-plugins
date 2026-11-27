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

const HOME_DIR = os.homedir();
const DATA_DIR =
  process.env.AGENT_PROGRESS_DIR || path.join(HOME_DIR, ".config", "opencode");
const STATE_FILE =
  process.env.AGENT_PROGRESS_STATE_FILE ||
  path.join(DATA_DIR, "agent-progress-state.json");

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

function applyProgressAction(args) {
  const now = Date.now() / 1000;
  const action = args.action;

  if (action === "status") {
    return readJsonSafe(STATE_FILE);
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
      status: "in_progress",
      done_ts: null,
    };
    writeJsonAtomic(STATE_FILE, state);
    return state;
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
    writeJsonAtomic(STATE_FILE, state);
    return state;
  }

  if (action === "tick") {
    const state = readJsonSafe(STATE_FILE);
    if (!state) return null;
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
    return state;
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
    return state;
  }

  return null;
}

function buildSnapshot() {
  return {
    state: readJsonSafe(STATE_FILE),
    serverNow: Date.now() / 1000,
  };
}

function summarizeSnapshot(snap) {
  const s = snap.state;
  if (!s) {
    return "当前暂无进行中的进度条任务。";
  }
  const stages = Array.isArray(s.stages) ? s.stages : [];
  const idx = Math.max(1, Math.min(stages.length || 1, Number(s.current_index || 1)));
  const stageName = stages[idx - 1] || "执行中";
  const statusLabel =
    s.status === "done"
      ? "已完成 (100%)"
      : `进行中 [${idx}/${stages.length || 1}] ${stageName}`;
  return `任务「${s.task || "Agent 任务"}」${statusLabel}${s.note ? " — " + s.note : ""}`;
}

const server = new McpServer(
  {
    name: "task-progress-bar",
    version: "1.2.0",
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
      "Antigravity 侧边栏单实例实时动态进度条（平滑百分比、流光动画、实时倒计时 ETA）。",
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

// 仅声明 aux_pane（侧边栏单实例入口）：不在对话中内联渲染、不弹桌面窗、重复调用复用同一侧边栏标签
server.registerTool(
  "open_progress_panel",
  {
    title: "实时进度条",
    description:
      "在 Antigravity 侧边栏打开（或聚焦刷新）单一实时动态进度条面板；不会在对话中内联显示，也不会弹出系统桌面窗口。支持空参数调用。",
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
    return {
      content: [
        {
          type: "text",
          text: `ok — 侧边栏实时进度条已就绪（${summarizeSnapshot(snap)}）。仅在侧边栏展示，请勿在对话正文复述文本进度横幅。`,
        },
      ],
      structuredContent: snap,
    };
  }
);

// 纯状态更新工具（不绑定 ui.resourceUri）：更新后由侧边栏面板每秒自动轮询刷新，绝不在对话中多开内联卡片
server.registerTool(
  "update_progress",
  {
    title: "更新任务实时进度",
    description:
      "静默更新共享进度状态（start/step/tick/done/status），由侧边栏单一实时进度条面板自动刷新；不在对话中渲染卡片，也不弹出桌面悬浮窗。",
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
    },
  },
  async (args) => {
    applyProgressAction(args);
    const snap = buildSnapshot();
    return {
      content: [
        {
          type: "text",
          text: `ok (${args.action}) — ${summarizeSnapshot(snap)}。进度仅在侧边栏实时展示，请勿在对话正文输出文本进度横幅。`,
        },
      ],
      structuredContent: snap,
    };
  }
);

// App 专用只读轮询工具（模型不可见）：侧边栏面板每秒调用一次，实时同步最新状态
server.registerTool(
  "app_get_progress",
  {
    title: "获取实时进度快照",
    description: "供侧边栏面板内部轮询最新进度状态文件。",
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

const transport = new StdioServerTransport();
await server.connect(transport);
