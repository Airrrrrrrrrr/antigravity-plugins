#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
task-progress-bar: Agent 任务实施实时动态进度条引擎 (progress_timer.py)
兼容 Python 3.6+，零第三方依赖。

核心能力：
  1. `start`  : 初始化任务阶段与预估时长，写入原子状态文件，自动拉起 Windows 桌面实时悬浮条，输出 Markdown 横幅。
  2. `step`   : 推进阶段（或调整剩余时长 / 精确进度），动态校准节奏，悬浮条与 Antigravity 面板同步平滑过渡。
  3. `tick`   : 不切换阶段，实时更新子项进度（如 --current 42 --total 100 --unit 页）或百分比/说明。
  4. `status` : 实时计算并打印当前进度条与精确已耗时 / 剩余时间。
  5. `done`   : 标记任务 100% 完成，浮窗变绿显示总耗时并按设定秒数（默认 8s）自动倒计时关闭。
  6. `ui`     : 手动打开 / 关闭 / 查询 Windows 桌面悬浮条 (`ui open` / `ui close` / `ui status`)。
"""

import argparse
import ctypes
import datetime
import io
import json
import math
import os
import subprocess
import sys
import time
import uuid

def _default_data_dir():
    env_dir = os.environ.get("AGENT_PROGRESS_DIR", "").strip()
    if env_dir:
        return os.path.expanduser(env_dir)
    return os.path.join(os.path.expanduser("~"), ".config", "opencode")


DEFAULT_DATA_DIR = _default_data_dir()
DEFAULT_STATE_FILE = os.environ.get("AGENT_PROGRESS_STATE_FILE") or os.path.join(
    DEFAULT_DATA_DIR, "agent-progress-state.json"
)
DEFAULT_LOCK_FILE = os.environ.get("AGENT_PROGRESS_LOCK_FILE") or os.path.join(
    DEFAULT_DATA_DIR, "agent-progress-ui.lock"
)
DEFAULT_MCP_LOCK_FILE = os.environ.get("AGENT_PROGRESS_MCP_LOCK_FILE") or os.path.join(
    DEFAULT_DATA_DIR, "agent-progress-mcp.lock"
)
DEFAULT_PREFS_FILE = os.environ.get("AGENT_PROGRESS_PREFS_FILE") or os.path.join(
    DEFAULT_DATA_DIR, "agent-progress-ui-prefs.json"
)
BAR_WIDTH = 20
DEFAULT_AUTO_CLOSE_SEC = 8


def _setup_utf8():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
            sys.stderr.reconfigure(encoding="utf-8")
            return
        except Exception:
            pass
    try:
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8")
    except Exception:
        pass


def fmt_duration(seconds, compact=False):
    seconds = max(0, int(round(seconds)))
    m, s = divmod(seconds, 60)
    h, m = divmod(m, 60)
    if compact:
        if h > 0:
            return "{:d}:{:02d}:{:02d}".format(h, m, s)
        return "{:02d}:{:02d}".format(m, s)
    if h > 0:
        return "{:02d}h {:02d}m {:02d}s".format(h, m, s)
    return "{:02d}m {:02d}s".format(m, s)


def fmt_clock(ts):
    return datetime.datetime.fromtimestamp(ts).strftime("%H:%M:%S")


def build_bar(pct):
    pct = max(0.0, min(100.0, float(pct)))
    filled = int(round((pct / 100.0) * BAR_WIDTH))
    filled = max(0, min(BAR_WIDTH, filled))
    return "█" * filled + "░" * (BAR_WIDTH - filled)


def load_json_safe(path):
    if not path or not os.path.exists(path):
        return None
    for _ in range(4):
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            time.sleep(0.015)
    return None


def save_json_atomic(path, data):
    parent = os.path.dirname(os.path.abspath(path))
    if parent and not os.path.exists(parent):
        os.makedirs(parent, exist_ok=True)
    tmp_path = "{}.{}.tmp".format(path, os.getpid())
    payload = json.dumps(data, ensure_ascii=False, indent=2)
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(payload)
        f.flush()
    for i in range(6):
        try:
            os.replace(tmp_path, path)
            return
        except Exception:
            if i == 5:
                try:
                    with open(path, "w", encoding="utf-8") as f:
                        f.write(payload)
                finally:
                    if os.path.exists(tmp_path):
                        try:
                            os.remove(tmp_path)
                        except Exception:
                            pass
            time.sleep(0.02)


def is_pid_alive(pid):
    if not pid or pid <= 0:
        return False
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        try:
            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if not handle:
                return False
            try:
                exit_code = ctypes.c_ulong(0)
                if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return exit_code.value == STILL_ACTIVE
                return False
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    else:
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False


def is_overlay_running(lock_file=DEFAULT_LOCK_FILE):
    info = load_json_safe(lock_file)
    if not info:
        return False, None
    pid = info.get("pid")
    heartbeat = float(info.get("heartbeat_ts", 0))
    now = time.time()
    if pid and is_pid_alive(pid) and (now - heartbeat) < 8.0:
        return True, int(pid)
    return False, None


def is_mcp_host_running(mcp_lock_file=DEFAULT_MCP_LOCK_FILE):
    info = load_json_safe(mcp_lock_file)
    if not info:
        return False, None
    pid = info.get("pid")
    heartbeat = float(info.get("heartbeat_ts", 0))
    now = time.time()
    if pid and is_pid_alive(pid) and (now - heartbeat) < 10.0:
        return True, int(pid)
    return False, None


def _find_pythonw():
    exe = sys.executable
    if os.name == "nt" and exe:
        base_dir = os.path.dirname(exe)
        candidate = os.path.join(base_dir, "pythonw.exe")
        if os.path.exists(candidate):
            return candidate
    return exe


def ensure_overlay_running(state_file=DEFAULT_STATE_FILE, lock_file=DEFAULT_LOCK_FILE, via_open_request=False):
    """确保桌面悬浮条在后台运行；若常驻 MCP 宿主在线，交由其拉起以避免命令退出回收子进程。"""
    if os.environ.get("AGENT_PROGRESS_NO_UI", "").strip() in ("1", "true", "TRUE", "yes"):
        return False
    if os.name != "nt" and sys.platform != "darwin" and not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY"):
        return False
    running, _ = is_overlay_running(lock_file)
    if running:
        return True

    mcp_alive, _ = is_mcp_host_running()
    if mcp_alive:
        if via_open_request:
            st = load_json_safe(state_file) or {}
            st["open_requested_ts"] = time.time()
            st["no_ui"] = False
            save_json_atomic(state_file, st)
        return True

    script_dir = os.path.dirname(os.path.abspath(__file__))
    overlay_script = os.path.join(script_dir, "progress_overlay.py")
    if not os.path.exists(overlay_script):
        return False

    py_exe = _find_pythonw()
    popen_kwargs = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
    }
    if os.name == "nt":
        DETACHED_PROCESS = 0x00000008
        CREATE_NEW_PROCESS_GROUP = 0x00000200
        CREATE_NO_WINDOW = 0x08000000
        # Win32 限制：DETACHED_PROCESS 与 CREATE_NO_WINDOW 互斥，组合会报 ERROR_INVALID_PARAMETER
        if py_exe.lower().endswith("pythonw.exe"):
            flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        else:
            flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        popen_kwargs["creationflags"] = flags
    else:
        popen_kwargs["close_fds"] = True
        popen_kwargs["start_new_session"] = True

    try:
        subprocess.Popen(
            [py_exe, overlay_script, "--state-file", state_file, "--lock-file", lock_file],
            **popen_kwargs
        )
        return True
    except Exception:
        return False


def request_overlay_close(state_file=DEFAULT_STATE_FILE, lock_file=DEFAULT_LOCK_FILE):
    state = load_json_safe(state_file) or {}
    state["close_requested_ts"] = time.time()
    save_json_atomic(state_file, state)
    running, pid = is_overlay_running(lock_file)
    return running, pid


def compute_live_metrics(state, now=None):
    """
    核心实时动态指标计算（Python 浮窗、CLI 横幅与 Antigravity MCP App 共用同一数学模型）。
    返回平滑百分比 pct (0.0~100.0)、已用秒数 elapsed、实时倒计时剩余秒数 remain_sec 等。
    """
    if now is None:
        now = time.time()
    if not state:
        return {
            "status": "idle",
            "task": "暂无进行中的任务",
            "pct": 0.0,
            "elapsed_sec": 0.0,
            "remain_sec": 0.0,
            "overtime_sec": 0.0,
            "is_overtime": False,
            "eta_ts": now,
            "start_ts": now,
            "current_index": 0,
            "total_stages": 0,
            "stage_name": "空闲",
            "note": "",
            "item_rate": None,
            "item_text": None,
            "auto_close_sec": DEFAULT_AUTO_CLOSE_SEC,
        }

    status = state.get("status", "in_progress")
    start_ts = float(state.get("start_ts", now))
    stages = state.get("stages") or ["执行中"]
    total_stages = len(stages)
    cur_idx = max(1, min(total_stages, int(state.get("current_index", 1))))
    stage_name = stages[cur_idx - 1]
    note = state.get("note") or ""
    est_total_sec = max(15.0, float(state.get("est_total_sec", 300.0)))
    calibrated_total_sec = max(15.0, float(state.get("calibrated_total_sec", est_total_sec)))
    stage_start_ts = float(state.get("stage_start_ts", state.get("updated_ts", start_ts)))
    stage_est_sec = max(12.0, float(state.get("stage_est_sec", calibrated_total_sec / float(total_stages))))
    auto_close_sec = int(state.get("auto_close_sec", DEFAULT_AUTO_CLOSE_SEC))

    item_current = state.get("item_current")
    item_total = state.get("item_total")
    item_unit = state.get("item_unit") or "项"
    item_rate = None
    item_text = None

    if status == "done":
        done_ts = float(state.get("done_ts", now))
        elapsed_sec = max(0.0, done_ts - start_ts)
        if item_total and float(item_total) > 0:
            cur_v = item_total if item_current is None else item_current
            item_text = "{}/{} {}".format(cur_v, item_total, item_unit)
            if elapsed_sec > 0.2:
                item_rate = float(cur_v) / elapsed_sec
        return {
            "status": "done",
            "task": state.get("task", "Agent 任务"),
            "task_id": state.get("task_id", ""),
            "pct": 100.0,
            "elapsed_sec": elapsed_sec,
            "remain_sec": 0.0,
            "overtime_sec": 0.0,
            "is_overtime": False,
            "eta_ts": done_ts,
            "done_ts": done_ts,
            "start_ts": start_ts,
            "current_index": total_stages,
            "total_stages": total_stages,
            "stage_name": stage_name,
            "note": note or "全部阶段执行完毕",
            "item_rate": item_rate,
            "item_text": item_text,
            "auto_close_sec": auto_close_sec,
        }

    elapsed_sec = max(0.0, now - start_ts)
    stage_elapsed = max(0.0, now - stage_start_ts)

    has_items = item_total is not None and float(item_total) > 0 and item_current is not None
    if has_items:
        cur_f = max(0.0, float(item_current))
        tot_f = max(1.0, float(item_total))
        pct = max(0.0, min(99.9, (cur_f / tot_f) * 100.0))
        item_text = "{}/{} {}".format(
            int(cur_f) if cur_f.is_integer() else round(cur_f, 1),
            int(tot_f) if tot_f.is_integer() else round(tot_f, 1),
            item_unit,
        )
        if cur_f > 0 and elapsed_sec > 0.5:
            item_rate = cur_f / elapsed_sec
    else:
        stage_floor = ((cur_idx - 1) / float(total_stages)) * 100.0
        stage_ceil = (cur_idx / float(total_stages)) * 100.0
        if cur_idx == total_stages:
            stage_ceil = min(stage_ceil, 99.0)

        custom_pct = state.get("custom_pct")
        if custom_pct is not None:
            cp = max(0.0, min(98.5, float(custom_pct)))
            stage_floor = max(stage_floor, cp)
            if stage_ceil <= stage_floor + 0.5:
                stage_ceil = min(99.0, stage_floor + max(2.0, (100.0 - stage_floor) * 0.5))

        u = stage_elapsed / max(10.0, stage_est_sec)
        if u <= 0.82:
            frac = u
        else:
            frac = 0.82 + 0.15 * (1.0 - math.exp(-(u - 0.82) * 1.15))
        pct = stage_floor + frac * (stage_ceil - stage_floor)
        pct = max(0.5, min(99.0, pct))

    is_overtime = False
    overtime_sec = 0.0
    override_remain = state.get("override_remain_sec")
    override_ts = state.get("override_remain_ts")

    if override_remain is not None and override_ts is not None:
        raw_remain = float(override_remain) - max(0.0, now - float(override_ts))
        if raw_remain >= 0.0:
            remain_sec = raw_remain
        else:
            is_overtime = True
            overtime_sec = -raw_remain
            remain_sec = 0.0
    elif has_items and item_rate and item_rate > 0:
        remain_items = max(0.0, float(item_total) - float(item_current))
        remain_sec = remain_items / item_rate
    else:
        raw_remain = calibrated_total_sec - elapsed_sec
        if raw_remain >= 0.0:
            remain_sec = raw_remain
        else:
            is_overtime = True
            overtime_sec = -raw_remain
            remain_sec = 0.0

    eta_ts = now + remain_sec

    return {
        "status": status,
        "task": state.get("task", "Agent 任务"),
        "task_id": state.get("task_id", ""),
        "pct": pct,
        "elapsed_sec": elapsed_sec,
        "remain_sec": remain_sec,
        "overtime_sec": overtime_sec,
        "is_overtime": is_overtime,
        "eta_ts": eta_ts,
        "start_ts": start_ts,
        "current_index": cur_idx,
        "total_stages": total_stages,
        "stage_name": stage_name,
        "note": note,
        "item_rate": item_rate,
        "item_text": item_text,
        "auto_close_sec": auto_close_sec,
    }


def render_banner(state, note=None, is_done=False):
    temp_state = dict(state) if state else {}
    if note is not None:
        temp_state["note"] = note
    if is_done:
        temp_state["status"] = "done"
    m = compute_live_metrics(temp_state)
    pct = m["pct"]
    pct_str = "100%" if m["status"] == "done" else "{:.1f}%".format(pct)
    bar_str = build_bar(pct)

    if m["status"] == "done":
        eta_str = "{} (已完成)".format(fmt_clock(m["eta_ts"]))
        stage_label = "已完成 ({}/{})：{}".format(m["total_stages"], m["total_stages"], m["note"])
    else:
        if m["is_overtime"]:
            eta_str = "收尾中 (超出预估 +{})".format(fmt_duration(m["overtime_sec"]))
        else:
            eta_str = "约 {} (剩余 ~{})".format(fmt_clock(m["eta_ts"]), fmt_duration(m["remain_sec"]))
        extra_item = (" · " + m["item_text"]) if m["item_text"] else ""
        stage_label = "[{}/{}] {}{}{}".format(
            m["current_index"],
            m["total_stages"],
            m["stage_name"],
            extra_item,
            (" — " + m["note"]) if m["note"] else "",
        )

    lines = [
        "> 📊 **实施进度**：`[{bar}] {pct}` | **任务**：{task}".format(
            bar=bar_str, pct=pct_str, task=m["task"]
        ),
        "> ⏱️ **已执行时间**：`{elapsed}` (始于 `{start_clk}`) | 🏁 **预计完成时间**：`{eta}` | 📍 **当前阶段**：{stage}".format(
            elapsed=fmt_duration(m["elapsed_sec"]),
            start_clk=fmt_clock(m["start_ts"]),
            eta=eta_str,
            stage=stage_label,
        ),
    ]
    return "\n".join(lines)


def _calibrate_on_step(state, new_index, remain_min, now):
    stages = state.get("stages") or ["执行中"]
    total_stages = len(stages)
    est_total_sec = max(15.0, float(state.get("est_total_sec", 300.0)))
    start_ts = float(state.get("start_ts", now))
    elapsed = max(0.0, now - start_ts)
    remaining_stages = max(1, total_stages - new_index + 1)

    if remain_min is not None:
        rem_sec = max(5.0, float(remain_min) * 60.0)
        state["override_remain_sec"] = rem_sec
        state["override_remain_ts"] = now
        state["calibrated_total_sec"] = elapsed + rem_sec
        state["stage_est_sec"] = max(10.0, rem_sec / float(remaining_stages))
    else:
        state["override_remain_sec"] = None
        state["override_remain_ts"] = None
        if new_index > 1:
            completed_ratio = (new_index - 1) / float(total_stages)
            pace_total = elapsed / max(0.05, completed_ratio)
            clamped_pace = max(est_total_sec * 0.45, min(est_total_sec * 2.5, pace_total))
            blended_total = 0.55 * est_total_sec + 0.45 * clamped_pace
            min_rem = max(12.0 * remaining_stages, (est_total_sec / float(total_stages)) * 0.35 * remaining_stages)
            rem_budget = max(min_rem, blended_total - elapsed)
            state["calibrated_total_sec"] = elapsed + rem_budget
            state["stage_est_sec"] = max(10.0, rem_budget / float(remaining_stages))
        else:
            rem_budget = max(15.0, est_total_sec - elapsed)
            state["calibrated_total_sec"] = elapsed + rem_budget
            state["stage_est_sec"] = max(10.0, rem_budget / float(total_stages))


def main():
    _setup_utf8()
    ap = argparse.ArgumentParser(description="Agent 任务实施实时动态进度条与计时器")
    ap.add_argument("--state-file", default=DEFAULT_STATE_FILE, help="状态文件路径")
    ap.add_argument("--lock-file", default=DEFAULT_LOCK_FILE, help="浮窗锁文件路径")
    sub = ap.add_subparsers(dest="cmd")

    p_start = sub.add_parser("start", help="启动新任务计时并自动唤起实时动态悬浮条")
    p_start.add_argument("--task", required=True, help="任务简短名称")
    p_start.add_argument("--est-min", type=float, default=5.0, help="预计总耗时（分钟，默认 5）")
    p_start.add_argument("--stages", required=True, help="逗号分隔的阶段名称列表")
    p_start.add_argument("--note", default="", help="当前阶段附加说明")
    p_start.add_argument("--total", type=float, default=None, help="可选：精确子项总数（如总页数/文件数）")
    p_start.add_argument("--unit", default="项", help="可选：子项单位（默认 项）")
    p_start.add_argument("--auto-close", type=int, default=DEFAULT_AUTO_CLOSE_SEC, help="完成后自动关闭倒计时秒数（默认 8）")
    p_start.add_argument("--no-ui", action="store_true", help="禁止自动弹出桌面悬浮条")

    p_step = sub.add_parser("step", help="推进到第 N 阶段并平滑刷新实时进度条")
    p_step.add_argument("--index", type=int, required=True, help="当前处于第几阶段（从 1 开始）")
    p_step.add_argument("--pct", type=float, default=None, help="可选：手动指定完成百分比下限 (0~99)")
    p_step.add_argument("--remain-min", type=float, default=None, help="可选：手动修正剩余预计分钟数")
    p_step.add_argument("--current", type=float, default=None, help="可选：当前已完成子项数")
    p_step.add_argument("--total", type=float, default=None, help="可选：总子项数")
    p_step.add_argument("--unit", default=None, help="可选：子项单位")
    p_step.add_argument("--note", default=None, help="当前阶段附加说明")
    p_step.add_argument("--no-ui", action="store_true", help="不自动补拉桌面悬浮条")

    p_tick = sub.add_parser("tick", help="阶段内微调进度/子项计数/动作说明")
    p_tick.add_argument("--current", type=float, default=None, help="当前已完成子项数")
    p_tick.add_argument("--total", type=float, default=None, help="总子项数")
    p_tick.add_argument("--unit", default=None, help="子项单位")
    p_tick.add_argument("--pct", type=float, default=None, help="手动指定百分比 (0~99)")
    p_tick.add_argument("--remain-min", type=float, default=None, help="手动修正剩余预计分钟数")
    p_tick.add_argument("--note", default=None, help="动作说明")

    p_stat = sub.add_parser("status", help="查看当前阶段实时进度条")
    p_stat.add_argument("--note", default=None, help="附加说明")

    p_done = sub.add_parser("done", help="完成任务并输出 100%% 结算进度条")
    p_done.add_argument("--note", default="全部验收通过", help="完成总结说明")
    p_done.add_argument("--auto-close", type=int, default=None, help="完成后自动关闭倒计时秒数")

    p_ui = sub.add_parser("ui", help="手动控制 Windows 桌面悬浮条")
    p_ui.add_argument("action", choices=["open", "close", "status"], help="open=打开 | close=关闭 | status=状态")

    args = ap.parse_args()
    if not args.cmd:
        ap.print_help()
        sys.exit(1)

    now = time.time()

    if args.cmd == "ui":
        if args.action == "open":
            ok = ensure_overlay_running(args.state_file, args.lock_file, via_open_request=True)
            print("Desktop overlay:", "running/launched" if ok else "failed or disabled")
        elif args.action == "close":
            was_running, pid = request_overlay_close(args.state_file, args.lock_file)
            print("Desktop overlay close requested (was_running={}, pid={})".format(was_running, pid))
        elif args.action == "status":
            running, pid = is_overlay_running(args.lock_file)
            mcp_alive, mcp_pid = is_mcp_host_running()
            print("Desktop overlay running={} pid={} | MCP host alive={} pid={}".format(running, pid, mcp_alive, mcp_pid))
        return

    if args.cmd == "start":
        stages = [s.strip() for s in args.stages.split(",") if s.strip()]
        if not stages:
            stages = ["阶段 1"]
        est_total_sec = max(20.0, float(args.est_min) * 60.0)
        state = {
            "task_id": "{}-{}".format(int(now * 1000), uuid.uuid4().hex[:6]),
            "task": args.task,
            "start_ts": now,
            "updated_ts": now,
            "stage_start_ts": now,
            "est_total_sec": est_total_sec,
            "calibrated_total_sec": est_total_sec,
            "stage_est_sec": max(12.0, est_total_sec / float(len(stages))),
            "stages": stages,
            "current_index": 1,
            "note": args.note or "",
            "custom_pct": None,
            "override_remain_sec": None,
            "override_remain_ts": None,
            "item_current": 0 if args.total is not None else None,
            "item_total": args.total,
            "item_unit": args.unit,
            "stage_history": [
                {"index": 1, "name": stages[0], "started_ts": now, "ended_ts": None, "note": args.note or ""}
            ],
            "auto_close_sec": max(0, int(args.auto_close)),
            "no_ui": bool(args.no_ui),
            "status": "in_progress",
            "done_ts": None,
            "close_requested_ts": 0,
        }
        save_json_atomic(args.state_file, state)
        if not args.no_ui:
            ensure_overlay_running(args.state_file, args.lock_file)
        print(render_banner(state, note=args.note, is_done=False))

    elif args.cmd == "step":
        state = load_json_safe(args.state_file)
        if not state or state.get("status") == "done":
            stages = ["阶段 {}".format(i) for i in range(1, max(args.index, 4) + 1)]
            state = {
                "task_id": "{}-{}".format(int(now * 1000), uuid.uuid4().hex[:6]),
                "task": "当前任务",
                "start_ts": now,
                "updated_ts": now,
                "stage_start_ts": now,
                "est_total_sec": 300.0,
                "calibrated_total_sec": 300.0,
                "stage_est_sec": 75.0,
                "stages": stages,
                "current_index": 1,
                "stage_history": [],
                "auto_close_sec": DEFAULT_AUTO_CLOSE_SEC,
                "no_ui": False,
                "status": "in_progress",
            }
        stages = state.get("stages") or ["执行中"]
        prev_idx = int(state.get("current_index", 1))
        new_idx = max(1, min(len(stages), int(args.index)))
        history = state.get("stage_history") or []
        if new_idx != prev_idx:
            for h in history:
                if h.get("index") == prev_idx and h.get("ended_ts") is None:
                    h["ended_ts"] = now
            state["stage_start_ts"] = now
            history.append({
                "index": new_idx,
                "name": stages[new_idx - 1],
                "started_ts": now,
                "ended_ts": None,
                "note": args.note or "",
            })
        elif args.note is not None and history:
            history[-1]["note"] = args.note

        state["stage_history"] = history[-30:]
        state["current_index"] = new_idx
        state["updated_ts"] = now
        if args.note is not None:
            state["note"] = args.note
        if args.pct is not None:
            state["custom_pct"] = args.pct
        else:
            state["custom_pct"] = None
        if args.current is not None:
            state["item_current"] = args.current
        if args.total is not None:
            state["item_total"] = args.total
        if args.unit is not None:
            state["item_unit"] = args.unit

        _calibrate_on_step(state, new_idx, args.remain_min, now)
        state["status"] = "in_progress"
        state["done_ts"] = None
        state["close_requested_ts"] = 0
        save_json_atomic(args.state_file, state)
        if not args.no_ui:
            ensure_overlay_running(args.state_file, args.lock_file)
        print(render_banner(state, note=state.get("note"), is_done=False))

    elif args.cmd == "tick":
        state = load_json_safe(args.state_file)
        if not state:
            print("> 📊 **实施进度**：暂无进行中的计时任务（请先运行 `progress_timer.py start`）")
            return
        state["updated_ts"] = now
        if args.current is not None:
            state["item_current"] = args.current
        if args.total is not None:
            state["item_total"] = args.total
        if args.unit is not None:
            state["item_unit"] = args.unit
        if args.pct is not None:
            state["custom_pct"] = args.pct
        if args.remain_min is not None:
            rem_sec = max(5.0, float(args.remain_min) * 60.0)
            state["override_remain_sec"] = rem_sec
            state["override_remain_ts"] = now
            state["calibrated_total_sec"] = max(0.0, now - float(state.get("start_ts", now))) + rem_sec
        if args.note is not None:
            state["note"] = args.note
        save_json_atomic(args.state_file, state)
        print(render_banner(state, note=state.get("note"), is_done=(state.get("status") == "done")))

    elif args.cmd == "status":
        state = load_json_safe(args.state_file)
        if not state:
            print("> 📊 **实施进度**：暂无进行中的计时任务（请先运行 `progress_timer.py start`）")
            return
        print(render_banner(state, note=args.note, is_done=(state.get("status") == "done")))

    elif args.cmd == "done":
        state = load_json_safe(args.state_file)
        if not state:
            state = {
                "task_id": "{}-{}".format(int(now * 1000), uuid.uuid4().hex[:6]),
                "task": "当前任务",
                "start_ts": now,
                "est_total_sec": 0.0,
                "stages": ["完成"],
                "current_index": 1,
                "stage_history": [],
            }
        history = state.get("stage_history") or []
        for h in history:
            if h.get("ended_ts") is None:
                h["ended_ts"] = now
        state["stage_history"] = history
        state["status"] = "done"
        state["done_ts"] = now
        state["updated_ts"] = now
        state["current_index"] = len(state.get("stages") or ["完成"])
        if args.note is not None:
            state["note"] = args.note
        if args.auto_close is not None:
            state["auto_close_sec"] = max(0, int(args.auto_close))
        elif "auto_close_sec" not in state:
            state["auto_close_sec"] = DEFAULT_AUTO_CLOSE_SEC
        if state.get("item_total") is not None:
            state["item_current"] = state["item_total"]
        save_json_atomic(args.state_file, state)
        print(render_banner(state, note=state.get("note"), is_done=True))


if __name__ == "__main__":
    main()
