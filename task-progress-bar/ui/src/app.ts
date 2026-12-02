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

interface ProgressTask {
  task_id: string;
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
  version?: number;
  serverNow: number;
  tasks?: ProgressTask[];
  state?: ProgressTask | null;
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

function computeLiveMetrics(task: ProgressTask, nowSec: number) {
  const status = task.status || "in_progress";
  const startTs = Number(task.start_ts ?? nowSec);
  const stages = Array.isArray(task.stages) && task.stages.length > 0 ? task.stages : ["执行中"];
  const totalStages = stages.length;
  const curIdx = Math.max(1, Math.min(totalStages, Number(task.current_index ?? 1)));
  const stageName = stages[curIdx - 1];
  const note = task.note || "";
  const estTotalSec = Math.max(15, Number(task.est_total_sec ?? 300));
  const calibratedTotalSec = Math.max(15, Number(task.calibrated_total_sec ?? estTotalSec));
  const stageStartTs = Number(task.stage_start_ts ?? task.updated_ts ?? startTs);
  const stageEstSec = Math.max(12, Number(task.stage_est_sec ?? calibratedTotalSec / totalStages));
  const autoCloseSec = Number(task.auto_close_sec ?? 8);

  const itemCurrent = task.item_current;
  const itemTotal = task.item_total;
  const itemUnit = task.item_unit || "项";
  let itemRate: number | null = null;
  let itemText: string | null = null;

  if (status === "done") {
    const doneTs = Number(task.done_ts ?? nowSec);
    const elapsedSec = Math.max(0, doneTs - startTs);
    if (itemTotal != null && Number(itemTotal) > 0) {
      const curV = itemCurrent == null ? Number(itemTotal) : Number(itemCurrent);
      itemText = `${curV}/${itemTotal} ${itemUnit}`;
      if (elapsedSec > 0.2) itemRate = curV / elapsedSec;
    }
    return {
      status: "done" as const,
      task: task.task || "Agent 任务",
      taskId: task.task_id,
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

    if (task.custom_pct != null) {
      const cp = Math.max(0, Math.min(98.5, Number(task.custom_pct)));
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

  if (task.override_remain_sec != null && task.override_remain_ts != null) {
    const rawRemain =
      Number(task.override_remain_sec) - Math.max(0, nowSec - Number(task.override_remain_ts));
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
    task: task.task || "Agent 任务",
    taskId: task.task_id,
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

interface CardDom {
  root: HTMLDivElement;
  dot: HTMLSpanElement;
  title: HTMLSpanElement;
  pill: HTMLSpanElement;
  btnStages: HTMLButtonElement;
  btnPin: HTMLButtonElement;
  btnClose: HTMLButtonElement;
  body: HTMLDivElement;
  barFill: HTMLDivElement;
  barShimmer: HTMLDivElement;
  pctValue: HTMLDivElement;
  elapsed: HTMLDivElement;
  startClk: HTMLDivElement;
  remainLabel: HTMLDivElement;
  remain: HTMLDivElement;
  eta: HTMLDivElement;
  etaSub: HTMLDivElement;
  doneBanner: HTMLDivElement;
  doneBannerText: HTMLSpanElement;
  btnExpandDone: HTMLButtonElement;
  noteRow: HTMLDivElement;
  stageDots: HTMLDivElement;
  noteText: HTMLSpanElement;
  stageSection: HTMLDivElement;
  stageList: HTMLUListElement;
  compactDoneSummary: HTMLDivElement;
  compactDoneText: HTMLSpanElement;
  btnReopenDone: HTMLButtonElement;
}

interface CardRuntime {
  taskId: string;
  dom: CardDom;
  displayPct: number;
  pinned: boolean;
  hovering: boolean;
  doneCountdown: number | null;
  doneInitialized: boolean;
  doneCollapsed: boolean;
  userToggledStages: boolean | null;
  lastStagesKey: string;
  lastDotsKey: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const elToolbar = $("toolbar");
const elCountRunning = $("count-running");
const elCountDone = $("count-done");
const elBtnClearDone = $("btn-clear-done") as HTMLButtonElement;
const elIdleCard = $("idle-card");
const elIdleNote = $("idle-note");
const elCardsContainer = $("cards-container");

let currentTasks: ProgressTask[] = [];
let clockOffsetSec = 0;
let lastFrameMs = performance.now();
let pollInFlight = false;
const cardMap = new Map<string, CardRuntime>();

const app = new App({ name: "task-progress-bar", version: "1.3.0" }, {});

function normalizeSnapshotTasks(snap: Snapshot | undefined | null): ProgressTask[] {
  if (!snap) return [];
  if (Array.isArray(snap.tasks)) {
    return snap.tasks.filter((t): t is ProgressTask => Boolean(t && t.task_id));
  }
  if (snap.state && snap.state.task) {
    return [{ ...snap.state, task_id: snap.state.task_id || String(snap.state.start_ts || "default") }];
  }
  return [];
}

function applySnapshot(snap: Snapshot | undefined | null) {
  if (!snap) return;
  if (typeof snap.serverNow === "number") {
    clockOffsetSec = snap.serverNow - Date.now() / 1000;
  }
  currentTasks = normalizeSnapshotTasks(snap);
}

async function dismissTask(taskId: string) {
  currentTasks = currentTasks.filter((t) => t.task_id !== taskId);
  const caps = app.getHostCapabilities();
  if (!caps?.serverTools) return;
  try {
    const res = await app.callServerTool({ name: "app_dismiss_task", arguments: { taskId } });
    applySnapshot((res as { structuredContent?: Snapshot })?.structuredContent);
  } catch {
    // ignore
  }
}

async function clearAllDone() {
  currentTasks = currentTasks.filter((t) => t.status !== "done");
  const caps = app.getHostCapabilities();
  if (!caps?.serverTools) return;
  elBtnClearDone.disabled = true;
  try {
    const res = await app.callServerTool({ name: "app_clear_done", arguments: {} });
    applySnapshot((res as { structuredContent?: Snapshot })?.structuredContent);
  } catch {
    // ignore
  } finally {
    elBtnClearDone.disabled = false;
  }
}

elBtnClearDone.addEventListener("click", clearAllDone);

function createCardRuntime(task: ProgressTask): CardRuntime {
  const root = document.createElement("div");
  root.className = "card";
  root.dataset.taskId = task.task_id;

  root.innerHTML = `
    <div class="header">
      <div class="title-group">
        <span class="status-dot running"></span>
        <span class="task-title"></span>
        <span class="status-pill running"></span>
      </div>
      <div class="actions">
        <button class="btn btn-stages" type="button" title="展开或收起阶段清单">▾ 阶段</button>
        <button class="btn btn-pin" type="button" title="完成后保持展开不自动收起">☆</button>
        <button class="btn btn-close" type="button" title="关闭该任务卡片">✕</button>
      </div>
    </div>
    <div class="compact-done-bar" style="display:none">
      <span class="compact-done-text"></span>
      <button class="btn btn-reopen-done" type="button">展开</button>
    </div>
    <div class="card-body">
      <div class="bar-row">
        <div class="bar-track">
          <div class="bar-fill"><div class="bar-shimmer"></div></div>
        </div>
        <div class="pct-value">0.0%</div>
      </div>
      <div class="metrics-grid">
        <div class="metric-box">
          <div class="metric-label">已执行</div>
          <div class="metric-val metric-elapsed">00:00</div>
          <div class="metric-sub metric-start">--:--:--</div>
        </div>
        <div class="metric-box">
          <div class="metric-label metric-remain-label">预计剩余</div>
          <div class="metric-val accent metric-remain">--:--</div>
          <div class="metric-sub">实时倒计时</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">完成节点</div>
          <div class="metric-val metric-eta">--:--:--</div>
          <div class="metric-sub metric-eta-sub">预计完成</div>
        </div>
      </div>
      <div class="done-banner" style="display:none">
        <span class="done-banner-text"></span>
        <button class="btn btn-expand-done" type="button" style="display:none">展开阶段</button>
      </div>
      <div class="current-note">
        <div class="stage-dots"></div>
        <span class="note-text"></span>
      </div>
      <div class="stage-section">
        <ul class="stage-list"></ul>
      </div>
    </div>
  `;

  const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
  const dom: CardDom = {
    root,
    dot: q(".status-dot"),
    title: q(".task-title"),
    pill: q(".status-pill"),
    btnStages: q(".btn-stages"),
    btnPin: q(".btn-pin"),
    btnClose: q(".btn-close"),
    body: q(".card-body"),
    barFill: q(".bar-fill"),
    barShimmer: q(".bar-shimmer"),
    pctValue: q(".pct-value"),
    elapsed: q(".metric-elapsed"),
    startClk: q(".metric-start"),
    remainLabel: q(".metric-remain-label"),
    remain: q(".metric-remain"),
    eta: q(".metric-eta"),
    etaSub: q(".metric-eta-sub"),
    doneBanner: q(".done-banner"),
    doneBannerText: q(".done-banner-text"),
    btnExpandDone: q(".btn-expand-done"),
    noteRow: q(".current-note"),
    stageDots: q(".stage-dots"),
    noteText: q(".note-text"),
    stageSection: q(".stage-section"),
    stageList: q(".stage-list"),
    compactDoneSummary: q(".compact-done-bar"),
    compactDoneText: q(".compact-done-text"),
    btnReopenDone: q(".btn-reopen-done"),
  };

  const rt: CardRuntime = {
    taskId: task.task_id,
    dom,
    displayPct: task.status === "done" ? 100 : 0,
    pinned: false,
    hovering: false,
    doneCountdown: null,
    doneInitialized: false,
    doneCollapsed: false,
    userToggledStages: null,
    lastStagesKey: "",
    lastDotsKey: "",
  };

  root.addEventListener("mouseenter", () => {
    rt.hovering = true;
  });
  root.addEventListener("mouseleave", () => {
    rt.hovering = false;
  });

  dom.btnPin.addEventListener("click", () => {
    rt.pinned = !rt.pinned;
    if (rt.pinned) {
      rt.doneCollapsed = false;
      rt.lastStagesKey = "";
    }
    dom.btnPin.textContent = rt.pinned ? "★" : "☆";
    dom.btnPin.classList.toggle("active", rt.pinned);
  });

  dom.btnStages.addEventListener("click", () => {
    const currentlyShown = dom.stageSection.style.display !== "none";
    rt.userToggledStages = !currentlyShown;
    if (!currentlyShown && rt.doneCollapsed) {
      rt.doneCollapsed = false;
      rt.pinned = true;
      dom.btnPin.textContent = "★";
      dom.btnPin.classList.add("active");
    }
    rt.lastStagesKey = "";
  });

  dom.btnExpandDone.addEventListener("click", () => {
    rt.doneCollapsed = false;
    rt.pinned = true;
    rt.userToggledStages = true;
    dom.btnPin.textContent = "★";
    dom.btnPin.classList.add("active");
    rt.lastStagesKey = "";
  });

  dom.btnReopenDone.addEventListener("click", () => {
    rt.doneCollapsed = false;
    rt.pinned = true;
    dom.btnPin.textContent = "★";
    dom.btnPin.classList.add("active");
    rt.lastStagesKey = "";
  });

  dom.btnClose.addEventListener("click", () => {
    dismissTask(task.task_id);
  });

  return rt;
}

function updateStageDots(rt: CardRuntime, curIdx: number, total: number, isDone: boolean) {
  const key = `${curIdx}:${total}:${isDone ? 1 : 0}`;
  if (key === rt.lastDotsKey) return;
  rt.lastDotsKey = key;
  const wrap = rt.dom.stageDots;
  wrap.innerHTML = "";
  const count = Math.min(total, 10);
  for (let i = 1; i <= count; i++) {
    const sp = document.createElement("span");
    const cls = isDone || i < curIdx ? "dot-done" : i === curIdx ? "dot-active" : "dot-pending";
    sp.className = `mini-dot ${cls}`;
    wrap.appendChild(sp);
  }
}

function updateStageList(
  rt: CardRuntime,
  task: ProgressTask,
  m: ReturnType<typeof computeLiveMetrics>,
  shouldShowStages: boolean
) {
  const history = task.stage_history || [];
  const key = JSON.stringify({
    stages: m.stages,
    cur: m.currentIndex,
    status: m.status,
    note: m.note,
    histLen: history.length,
    show: shouldShowStages,
  });
  if (key === rt.lastStagesKey) return;
  rt.lastStagesKey = key;

  rt.dom.btnStages.textContent = shouldShowStages ? "▴ 阶段" : "▾ 阶段";
  rt.dom.stageSection.style.display = shouldShowStages && m.stages.length > 0 ? "block" : "none";
  if (!shouldShowStages || m.stages.length === 0) return;

  rt.dom.stageList.innerHTML = "";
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
    rt.dom.stageList.appendChild(li);
  });
}

function renderFrame(nowMs: number) {
  const dt = Math.max(0.008, Math.min(0.2, (nowMs - lastFrameMs) / 1000));
  lastFrameMs = nowMs;
  const nowSec = Date.now() / 1000 + clockOffsetSec;

  const totalCount = currentTasks.length;
  const runningCount = currentTasks.filter((t) => t.status !== "done").length;
  const doneCount = totalCount - runningCount;

  if (totalCount === 0) {
    elToolbar.style.display = "none";
    elIdleCard.style.display = "block";
    elCardsContainer.style.display = "none";
  } else {
    elToolbar.style.display = "flex";
    elIdleCard.style.display = "none";
    elCardsContainer.style.display = "flex";
    elCountRunning.textContent = `进行中 ${runningCount}`;
    elCountRunning.style.display = runningCount > 0 ? "inline-flex" : "none";
    elCountDone.textContent = `已完成 ${doneCount}`;
    elCountDone.style.display = doneCount > 0 ? "inline-flex" : "none";
    elBtnClearDone.style.display = doneCount > 0 ? "inline-flex" : "none";
  }

  // 1. 移除已不存在的任务卡片
  const aliveIds = new Set(currentTasks.map((t) => t.task_id));
  for (const [tid, rt] of cardMap.entries()) {
    if (!aliveIds.has(tid)) {
      rt.dom.root.remove();
      cardMap.delete(tid);
    }
  }

  const isMulti = totalCount > 1;

  // 2. 按稳定顺序创建/更新每个任务卡片
  currentTasks.forEach((task, orderIdx) => {
    let rt = cardMap.get(task.task_id);
    if (!rt) {
      rt = createCardRuntime(task);
      cardMap.set(task.task_id, rt);
    }
    const existingAtPos = elCardsContainer.children[orderIdx];
    if (existingAtPos !== rt.dom.root) {
      elCardsContainer.insertBefore(rt.dom.root, existingAtPos || null);
    }

    const m = computeLiveMetrics(task, nowSec);
    const isDone = m.status === "done";
    const d = rt.dom;

    // 独立平滑插值
    if (m.pct < rt.displayPct - 25) {
      rt.displayPct = m.pct;
    } else {
      const ease = isDone ? 0.22 : 0.14;
      rt.displayPct += (m.pct - rt.displayPct) * ease;
      if (Math.abs(m.pct - rt.displayPct) < 0.04) rt.displayPct = m.pct;
    }

    // 独立 8s 完成收起倒计时
    if (isDone) {
      if (!rt.doneInitialized) {
        rt.doneInitialized = true;
        rt.doneCountdown = m.autoCloseSec > 0 ? m.autoCloseSec : null;
        rt.doneCollapsed = false;
      }
      if (rt.pinned) {
        d.doneBanner.style.display = "flex";
        d.doneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)} · ★ 已固定`;
        d.btnExpandDone.style.display = "none";
      } else if (rt.doneCollapsed) {
        d.doneBanner.style.display = "none";
      } else if (rt.doneCountdown !== null) {
        d.doneBanner.style.display = "flex";
        if (rt.hovering) {
          d.doneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)} · 悬停暂停`;
        } else {
          rt.doneCountdown -= dt;
          if (rt.doneCountdown <= 0) {
            rt.doneCollapsed = true;
            rt.lastStagesKey = "";
          } else {
            d.doneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)} · ${Math.ceil(rt.doneCountdown)}s 后收起`;
          }
        }
        d.btnExpandDone.style.display = "none";
      } else {
        d.doneBanner.style.display = "flex";
        d.doneBannerText.textContent = `已完成 · 总耗时 ${fmtDuration(m.elapsedSec)}`;
        d.btnExpandDone.style.display = "none";
      }
    } else {
      rt.doneInitialized = false;
      rt.doneCountdown = null;
      rt.doneCollapsed = false;
      d.doneBanner.style.display = "none";
    }

    d.root.classList.toggle("is-done", isDone);
    d.root.classList.toggle("is-compact-done", isDone && rt.doneCollapsed);
    d.dot.className = `status-dot ${isDone ? "done" : "running"}`;
    d.title.textContent = m.task;
    d.title.title = `${m.task} (${m.taskId})`;

    if (isDone) {
      d.pill.textContent = "100%";
      d.pill.className = "status-pill done";
    } else {
      d.pill.textContent = `${m.currentIndex}/${m.totalStages}`;
      d.pill.className = "status-pill running";
    }

    // 多任务或完成后自动折叠态：展示单行紧凑绿色总结条，释放侧边栏空间给进行中卡片
    if (isDone && rt.doneCollapsed) {
      d.body.style.display = "none";
      d.compactDoneSummary.style.display = "flex";
      d.compactDoneText.textContent = `✓ 总耗时 ${fmtDuration(m.elapsedSec)} · ${m.note}`;
      d.btnStages.style.display = "none";
      return;
    }

    d.body.style.display = "block";
    d.compactDoneSummary.style.display = "none";
    d.btnStages.style.display = "inline-flex";

    const pctStr = isDone && rt.displayPct >= 99.8 ? "100%" : `${rt.displayPct.toFixed(1)}%`;
    d.pctValue.textContent = pctStr;
    d.barFill.style.width = `${Math.max(0, Math.min(100, rt.displayPct)).toFixed(2)}%`;
    d.barShimmer.style.display = isDone || rt.displayPct < 2 ? "none" : "block";

    d.elapsed.textContent = fmtDuration(m.elapsedSec, true);
    d.startClk.textContent = `始于 ${fmtClock(m.startTs)}`;

    if (isDone) {
      d.remainLabel.textContent = "总耗时";
      d.remain.textContent = fmtDuration(m.elapsedSec, true);
      d.remain.className = "metric-val done";
      d.eta.textContent = fmtClock(m.etaTs);
      d.etaSub.textContent = "完成时刻";
    } else if (m.isOvertime) {
      d.remainLabel.textContent = "状态";
      d.remain.textContent = `收尾 +${fmtDuration(m.overtimeSec, true)}`;
      d.remain.className = "metric-val warn";
      d.eta.textContent = "即将完成";
      d.etaSub.textContent = "超出初估";
    } else {
      d.remainLabel.textContent = "预计剩余";
      d.remain.textContent = `~${fmtDuration(m.remainSec, true)}`;
      d.remain.className = "metric-val accent";
      if (m.itemRate && m.itemText) {
        d.eta.textContent = `${m.itemRate.toFixed(1)}/s`;
        d.etaSub.textContent = m.itemText;
      } else {
        d.eta.textContent = `约 ${fmtClock(m.etaTs)}`;
        d.etaSub.textContent = "预计完成";
      }
    }

    updateStageDots(rt, m.currentIndex, m.totalStages, isDone);
    d.noteText.textContent = `[${m.currentIndex}/${m.totalStages}] ${m.stageName}${
      m.note ? " — " + m.note : ""
    }`;

    // 单任务默认展开阶段清单；多任务并行时默认折叠阶段清单（可随时点“▾ 阶段”展开任意卡片）
    const defaultShowStages = !isMulti && !isDone;
    const shouldShowStages =
      rt.userToggledStages !== null ? rt.userToggledStages : defaultShowStages;
    updateStageList(rt, task, m, shouldShowStages);
  });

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
    // ignore transient errors
  } finally {
    pollInFlight = false;
  }
}

app.ontoolinput = () => {};

app.ontoolresult = (result) => {
  applySnapshot((result as { structuredContent?: Snapshot })?.structuredContent);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function bootstrap() {
  requestAnimationFrame(renderFrame);
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    await pollServer();
    setInterval(pollServer, 1000);
  } catch (err) {
    elIdleNote.textContent = `连接宿主失败：${String(err)}`;
  }
}

bootstrap();
