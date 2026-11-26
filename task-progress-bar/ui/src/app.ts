import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

interface StageHistoryItem {
  index: number;
  name: string;
  started_ts: number;
  ended_ts: number | null;
  note?: string;
}

interface ProgressState {
  task_id?: string;
  task?: string;
  start_ts?: number;
  updated_ts?: number;
  stage_start_ts?: number;
  est_total_sec?: number;
  calibrated_total_sec?: number;
  stage_est_sec?: number;
  stages?: string[];
  current_index?: number;
  note?: string;
  custom_pct?: number | null;
  override_remain_sec?: number | null;
  override_remain_ts?: number | null;
  item_current?: number | null;
  item_total?: number | null;
  item_unit?: string;
  stage_history?: StageHistoryItem[];
  auto_close_sec?: number;
  status?: "in_progress" | "done" | "idle";
  done_ts?: number | null;
}

interface Snapshot {
  state: ProgressState | null;
  serverNow: number;
  overlayRunning: boolean;
  overlaySupported?: boolean;
}

function fmtDuration(seconds: number, compact = false): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (compact) {
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }
  return h > 0 ? `${pad(h)}h ${pad(m)}m ${pad(s)}s` : `${pad(m)}m ${pad(s)}s`;
}

function fmtClock(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function computeLiveMetrics(state: ProgressState | null, nowSec: number) {
  if (!state) {
    return {
      status: "idle" as const,
      task: "暂无进行中的任务",
      taskId: "",
      pct: 0,
      elapsedSec: 0,
      remainSec: 0,
      overtimeSec: 0,
      isOvertime: false,
      etaTs: nowSec,
      startTs: nowSec,
      currentIndex: 0,
      totalStages: 0,
      stages: [] as string[],
      stageName: "空闲",
      note: "启动任意多步骤任务后，此处将自动实时显示进度条与剩余时间",
      itemRate: null as number | null,
      itemText: null as string | null,
      autoCloseSec: 8,
    };
  }

  const status = state.status || "in_progress";
  const startTs = Number(state.start_ts ?? nowSec);
  const stages = Array.isArray(state.stages) && state.stages.length > 0 ? state.stages : ["执行中"];
  const totalStages = stages.length;
  const curIdx = Math.max(1, Math.min(totalStages, Number(state.current_index ?? 1)));
  const stageName = stages[curIdx - 1];
  const note = state.note || "";
  const estTotalSec = Math.max(15, Number(state.est_total_sec ?? 300));
  const calibratedTotalSec = Math.max(15, Number(state.calibrated_total_sec ?? estTotalSec));
  const stageStartTs = Number(state.stage_start_ts ?? state.updated_ts ?? startTs);
  const stageEstSec = Math.max(12, Number(state.stage_est_sec ?? calibratedTotalSec / totalStages));
  const autoCloseSec = Number(state.auto_close_sec ?? 8);

  const itemCurrent = state.item_current;
  const itemTotal = state.item_total;
  const itemUnit = state.item_unit || "项";
  let itemRate: number | null = null;
  let itemText: string | null = null;

  if (status === "done") {
    const doneTs = Number(state.done_ts ?? nowSec);
    const elapsedSec = Math.max(0, doneTs - startTs);
    if (itemTotal != null && Number(itemTotal) > 0) {
      const curV = itemCurrent == null ? Number(itemTotal) : Number(itemCurrent);
      itemText = `${curV}/${itemTotal} ${itemUnit}`;
      if (elapsedSec > 0.2) itemRate = curV / elapsedSec;
    }
    return {
      status: "done" as const,
      task: state.task || "Agent 任务",
      taskId: state.task_id || String(startTs),
      pct: 100,
      elapsedSec,
      remainSec: 0,
      overtimeSec: 0,
      isOvertime: false,
      etaTs: doneTs,
      startTs,
      currentIndex: totalStages,
      totalStages,
      stages,
      stageName,
      note: note || "全部阶段执行完毕",
      itemRate,
      itemText,
      autoCloseSec,
    };
  }

  const elapsedSec = Math.max(0, nowSec - startTs);
  const stageElapsed = Math.max(0, nowSec - stageStartTs);

  let pct = 0;
  const hasItems = itemTotal != null && Number(itemTotal) > 0 && itemCurrent != null;
  if (hasItems) {
    const curF = Math.max(0, Number(itemCurrent));
    const totF = Math.max(1, Number(itemTotal));
    pct = Math.max(0, Math.min(99.9, (curF / totF) * 100));
    itemText = `${curF}/${totF} ${itemUnit}`;
    if (curF > 0 && elapsedSec > 0.5) {
      itemRate = curF / elapsedSec;
    }
  } else {
    let stageFloor = ((curIdx - 1) / totalStages) * 100;
    let stageCeil = (curIdx / totalStages) * 100;
    if (curIdx === totalStages) stageCeil = Math.min(stageCeil, 99.0);

    if (state.custom_pct != null) {
      const cp = Math.max(0, Math.min(98.5, Number(state.custom_pct)));
      stageFloor = Math.max(stageFloor, cp);
      if (stageCeil <= stageFloor + 0.5) {
        stageCeil = Math.min(99.0, stageFloor + Math.max(2.0, (100 - stageFloor) * 0.5));
      }
    }

    const u = stageElapsed / Math.max(10, stageEstSec);
    const frac = u <= 0.82 ? u : 0.82 + 0.15 * (1 - Math.exp(-(u - 0.82) * 1.15));
    pct = Math.max(0.5, Math.min(99.0, stageFloor + frac * (stageCeil - stageFloor)));
  }

  let isOvertime = false;
  let overtimeSec = 0;
  let remainSec = 0;

  if (state.override_remain_sec != null && state.override_remain_ts != null) {
    const rawRemain = Number(state.override_remain_sec) - Math.max(0, nowSec - Number(state.override_remain_ts));
    if (rawRemain >= 0) {
      remainSec = rawRemain;
    } else {
      isOvertime = true;
      overtimeSec = -rawRemain;
    }
  } else if (hasItems && itemRate && itemRate > 0) {
    remainSec = Math.max(0, (Number(itemTotal) - Number(itemCurrent)) / itemRate);
  } else {
    const rawRemain = calibratedTotalSec - elapsedSec;
    if (rawRemain >= 0) {
      remainSec = rawRemain;
    } else {
      isOvertime = true;
      overtimeSec = -rawRemain;
    }
  }

  return {
    status: "in_progress" as const,
    task: state.task || "Agent 任务",
    taskId: state.task_id || String(startTs),
    pct,
    elapsedSec,
    remainSec,
    overtimeSec,
    isOvertime,
    etaTs: nowSec + remainSec,
    startTs,
    currentIndex: curIdx,
    totalStages,
    stages,
    stageName,
    note,
    itemRate,
    itemText,
    autoCloseSec,
  };
}

// ---- UI DOM References ----
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const elRoot = $("root-card");
const elDot = $("status-dot");
const elTaskTitle = $("task-title");
const elStatusPill = $("status-pill");
const elPctValue = $("pct-value");
const elBarFill = $("bar-fill");
const elBarShimmer = $("bar-shimmer");
const elElapsed = $("metric-elapsed");
const elStartClk = $("metric-start");
const elRemain = $("metric-remain");
const elRemainLabel = $("metric-remain-label");
const elEta = $("metric-eta");
const elEtaSub = $("metric-eta-sub");
const elCurrentNote = $("current-note");
const elStageList = $("stage-list");
const elStageSection = $("stage-section");
const elDoneBanner = $("done-banner");
const elDoneBannerText = $("done-banner-text");
const elBtnOverlay = $("btn-overlay") as HTMLButtonElement;
const elBtnPin = $("btn-pin") as HTMLButtonElement;
const elBtnExpand = $("btn-expand") as HTMLButtonElement;

// ---- Runtime State ----
let currentState: ProgressState | null = null;
let clockOffsetSec = 0; // serverNow - localNow
let overlayRunning = false;
let overlaySupported = true;
let displayPct = 0;
let lastTaskId = "";
let pinned = false;
let hovering = false;
let collapsedAfterDone = false;
let doneCountdown: number | null = null;
let doneInitTaskId: string | null = null;
let lastFrameMs = performance.now();
let pollInFlight = false;
let lastStagesKey = "";

const app = new App({ name: "task-progress-bar", version: "1.0.0" }, {});

function applySnapshot(snap: Snapshot | undefined | null) {
  if (!snap) return;
  if (typeof snap.serverNow === "number") {
    clockOffsetSec = snap.serverNow - Date.now() / 1000;
  }
  if (typeof snap.overlaySupported === "boolean") {
    overlaySupported = snap.overlaySupported;
  }
  if (typeof snap.overlayRunning === "boolean") {
    overlayRunning = snap.overlayRunning;
    updateOverlayBtn();
  }
  const incoming = snap.state ?? null;
  const tid = incoming?.task_id || String(incoming?.start_ts ?? "");
  if (tid && tid !== lastTaskId) {
    lastTaskId = tid;
    doneCountdown = null;
    doneInitTaskId = null;
    collapsedAfterDone = false;
    if (incoming?.status !== "done") {
      displayPct = 0;
    }
    lastStagesKey = "";
  }
  currentState = incoming;
}

function updateOverlayBtn() {
  if (!overlaySupported) {
    elBtnOverlay.textContent = "桌面浮窗：需Python";
    elBtnOverlay.title = "当前设备未检测到 Python 环境；侧边栏面板可正常独立运行";
    elBtnOverlay.disabled = true;
    elBtnOverlay.classList.remove("active");
    return;
  }
  elBtnOverlay.disabled = false;
  elBtnOverlay.title = "一键开启或关闭桌面悬浮条";
  if (overlayRunning) {
    elBtnOverlay.textContent = "桌面浮窗：已开";
    elBtnOverlay.classList.add("active");
  } else {
    elBtnOverlay.textContent = "桌面浮窗：已关";
    elBtnOverlay.classList.remove("active");
  }
}

function updatePinBtn() {
  if (pinned) {
    elBtnPin.textContent = "★ 已固定";
    elBtnPin.classList.add("active");
  } else {
    elBtnPin.textContent = "☆ 固定";
    elBtnPin.classList.remove("active");
  }
}

function renderStages(state: ProgressState | null, m: ReturnType<typeof computeLiveMetrics>) {
  const history = state?.stage_history || [];
  const key = JSON.stringify({
    stages: m.stages,
    cur: m.currentIndex,
    status: m.status,
    note: m.note,
    histLen: history.length,
  });
  if (key === lastStagesKey) return;
  lastStagesKey = key;

  elStageList.innerHTML = "";
  if (m.stages.length === 0) {
    elStageSection.style.display = "none";
    return;
  }
  elStageSection.style.display = collapsedAfterDone ? "none" : "block";

  m.stages.forEach((name, idx0) => {
    const idx = idx0 + 1;
    const isDoneStage = m.status === "done" || idx < m.currentIndex;
    const isActiveStage = m.status === "in_progress" && idx === m.currentIndex;

    const histEntry = [...history].reverse().find((h) => h.index === idx);
    let durText = "";
    if (histEntry && histEntry.started_ts && histEntry.ended_ts) {
      durText = fmtDuration(Math.max(0, histEntry.ended_ts - histEntry.started_ts), true);
    }

    const li = document.createElement("li");
    li.className = `stage-item ${isDoneStage ? "done" : isActiveStage ? "active" : "pending"}`;

    const badge = document.createElement("span");
    badge.className = "stage-badge";
    badge.textContent = isDoneStage ? "✓" : String(idx);

    const body = document.createElement("div");
    body.className = "stage-body";

    const nameEl = document.createElement("div");
    nameEl.className = "stage-name";
    nameEl.textContent = name;
    body.appendChild(nameEl);

    if (isActiveStage && m.note) {
      const noteEl = document.createElement("div");
      noteEl.className = "stage-sub";
      noteEl.textContent = m.note;
      body.appendChild(noteEl);
    }

    const right = document.createElement("span");
    right.className = "stage-meta";
    right.textContent = isDoneStage ? durText || "完成" : isActiveStage ? "进行中" : "待执行";

    li.appendChild(badge);
    li.appendChild(body);
    li.appendChild(right);
    elStageList.appendChild(li);
  });
}

function renderFrame(nowMs: number) {
  const dt = Math.max(0.008, Math.min(0.2, (nowMs - lastFrameMs) / 1000));
  lastFrameMs = nowMs;

  const nowSec = Date.now() / 1000 + clockOffsetSec;
  const m = computeLiveMetrics(currentState, nowSec);
  const isDone = m.status === "done";
  const isIdle = m.status === "idle";

  // 平滑插值百分比
  if (m.pct < displayPct - 25) {
    displayPct = m.pct;
  } else {
    const ease = isDone ? 0.22 : 0.14;
    displayPct += (m.pct - displayPct) * ease;
    if (Math.abs(m.pct - displayPct) < 0.04) displayPct = m.pct;
  }

  // 完成后 8 秒倒计时收起详情（悬停暂停 / 固定跳过）
  if (isDone) {
    if (doneInitTaskId !== m.taskId) {
      doneInitTaskId = m.taskId;
      doneCountdown = m.autoCloseSec > 0 ? m.autoCloseSec : null;
      collapsedAfterDone = false;
    }
    elDoneBanner.style.display = "flex";
    if (pinned) {
      elDoneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)} · ★ 已固定展示`;
      elBtnExpand.style.display = "none";
    } else if (collapsedAfterDone) {
      elDoneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)} · 详情已自动收起`;
      elBtnExpand.style.display = "inline-flex";
    } else if (doneCountdown !== null) {
      if (hovering) {
        elDoneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)} · 悬停已暂停倒计时`;
      } else {
        doneCountdown -= dt;
        if (doneCountdown <= 0) {
          collapsedAfterDone = true;
          lastStagesKey = "";
        } else {
          elDoneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)} · ${Math.ceil(doneCountdown)}s 后自动收起详情`;
        }
      }
      elBtnExpand.style.display = "none";
    } else {
      elDoneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)}`;
      elBtnExpand.style.display = "none";
    }
  } else {
    elDoneBanner.style.display = "none";
    collapsedAfterDone = false;
  }

  elRoot.classList.toggle("is-done", isDone);
  elRoot.classList.toggle("is-idle", isIdle);

  elDot.className = `status-dot ${isDone ? "done" : isIdle ? "idle" : "running"}`;
  elTaskTitle.textContent = m.task;

  if (isDone) {
    elStatusPill.textContent = "已完成";
    elStatusPill.className = "status-pill done";
  } else if (isIdle) {
    elStatusPill.textContent = "空闲";
    elStatusPill.className = "status-pill idle";
  } else {
    elStatusPill.textContent = `阶段 ${m.currentIndex}/${m.totalStages}`;
    elStatusPill.className = "status-pill running";
  }

  const pctStr = isDone && displayPct >= 99.8 ? "100%" : `${displayPct.toFixed(1)}%`;
  elPctValue.textContent = pctStr;
  elBarFill.style.width = `${Math.max(0, Math.min(100, displayPct)).toFixed(2)}%`;
  elBarShimmer.style.display = isDone || isIdle || displayPct < 2 ? "none" : "block";

  elElapsed.textContent = fmtDuration(m.elapsedSec, true);
  elStartClk.textContent = isIdle ? "--:--:--" : `始于 ${fmtClock(m.startTs)}`;

  if (isDone) {
    elRemainLabel.textContent = "总耗时";
    elRemain.textContent = fmtDuration(m.elapsedSec, true);
    elRemain.className = "metric-val done";
    elEta.textContent = fmtClock(m.etaTs);
    elEtaSub.textContent = "完成时刻";
  } else if (isIdle) {
    elRemainLabel.textContent = "预计剩余";
    elRemain.textContent = "--:--";
    elRemain.className = "metric-val";
    elEta.textContent = "--:--:--";
    elEtaSub.textContent = "等待任务";
  } else if (m.isOvertime) {
    elRemainLabel.textContent = "状态";
    elRemain.textContent = `收尾 +${fmtDuration(m.overtimeSec, true)}`;
    elRemain.className = "metric-val warn";
    elEta.textContent = "即将完成";
    elEtaSub.textContent = "超出初估时间";
  } else {
    elRemainLabel.textContent = "预计剩余";
    elRemain.textContent = `~${fmtDuration(m.remainSec, true)}`;
    elRemain.className = "metric-val accent";
    if (m.itemRate && m.itemText) {
      elEta.textContent = `${m.itemRate.toFixed(1)}/s`;
      elEtaSub.textContent = m.itemText;
    } else {
      elEta.textContent = `约 ${fmtClock(m.etaTs)}`;
      elEtaSub.textContent = "预计完成";
    }
  }

  elCurrentNote.textContent = isIdle
    ? m.note
    : `[${m.currentIndex}/${m.totalStages}] ${m.stageName}${m.note ? " — " + m.note : ""}`;

  renderStages(currentState, m);
  requestAnimationFrame(renderFrame);
}

async function pollServer() {
  if (pollInFlight) return;
  const caps = app.getHostCapabilities();
  if (!caps?.serverTools) return;
  pollInFlight = true;
  try {
    const res = await app.callServerTool({ name: "app_get_progress", arguments: {} });
    applySnapshot((res as { structuredContent?: Snapshot })?.structuredContent);
  } catch {
    // 忽略瞬时中断，下一秒继续轮询
  } finally {
    pollInFlight = false;
  }
}

elRoot.addEventListener("mouseenter", () => {
  hovering = true;
});
elRoot.addEventListener("mouseleave", () => {
  hovering = false;
});

elBtnPin.addEventListener("click", () => {
  pinned = !pinned;
  if (pinned) {
    collapsedAfterDone = false;
    lastStagesKey = "";
  }
  updatePinBtn();
});

elBtnExpand.addEventListener("click", () => {
  collapsedAfterDone = false;
  pinned = true;
  lastStagesKey = "";
  updatePinBtn();
});

elBtnOverlay.addEventListener("click", async () => {
  const caps = app.getHostCapabilities();
  if (!caps?.serverTools) return;
  elBtnOverlay.disabled = true;
  try {
    const res = await app.callServerTool({
      name: "app_toggle_overlay",
      arguments: { action: "toggle" },
    });
    applySnapshot((res as { structuredContent?: Snapshot })?.structuredContent);
  } catch {
    // ignore
  } finally {
    elBtnOverlay.disabled = false;
  }
});

// 注册 MCP App 生命周期回调（必须在 connect() 前注册）
app.ontoolinput = () => {
  // 保持已有视图平滑过渡，无需清空闪屏
};

app.ontoolresult = (result) => {
  applySnapshot((result as { structuredContent?: Snapshot })?.structuredContent);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function bootstrap() {
  updatePinBtn();
  updateOverlayBtn();
  requestAnimationFrame(renderFrame);
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    await pollServer();
    setInterval(pollServer, 1000);
  } catch (err) {
    elCurrentNote.textContent = `连接宿主失败：${String(err)}`;
  }
}

bootstrap();
