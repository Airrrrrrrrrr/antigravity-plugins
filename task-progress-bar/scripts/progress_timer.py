#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
task-progress-bar: 多任务并发无弹窗状态写入 CLI (progress_timer.py, v1.3.0)
兼容 Python 3.6+，零第三方依赖。

与 MCP 服务端共用 v2 多任务状态文件 (~/.config/opencode/agent-progress-state.json) 及跨进程文件锁：
  - 每个并行任务拥有独立 task_id，互不覆盖、标题与阶段永不错位；
  - 供 Antigravity 侧边栏面板分卡片实时渲染，不弹出任何系统桌面窗口。
"""

import argparse
import io
import json
import os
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
DEFAULT_AUTO_CLOSE_SEC = 8
MAX_DONE_HISTORY = 8
DONE_TTL_SEC = 4 * 3600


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


class _FileLock(object):
    def __init__(self, state_file):
        self.lock_path = state_file + ".lock"
        self.fd = None

    def __enter__(self):
        parent = os.path.dirname(os.path.abspath(self.lock_path))
        if parent and not os.path.exists(parent):
            os.makedirs(parent, exist_ok=True)
        deadline = time.time() + 2.5
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY
        while time.time() < deadline:
            try:
                self.fd = os.open(self.lock_path, flags)
                os.write(self.fd, "{}:{}".format(os.getpid(), int(time.time() * 1000)).encode("ascii"))
                return self
            except FileExistsError:
                try:
                    if time.time() - os.path.getmtime(self.lock_path) > 5.0:
                        os.remove(self.lock_path)
                        continue
                except Exception:
                    continue
                time.sleep(0.015)
            except Exception:
                break
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        if self.fd is not None:
            try:
                os.close(self.fd)
            except Exception:
                pass
            try:
                os.remove(self.lock_path)
            except Exception:
                pass


def load_json_safe(path):
    if not path or not os.path.exists(path):
        return None
    for _ in range(4):
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = f.read().strip()
                return json.loads(raw) if raw else None
        except Exception:
            time.sleep(0.015)
    return None


def save_json_atomic(path, data):
    parent = os.path.dirname(os.path.abspath(path))
    if parent and not os.path.exists(parent):
        os.makedirs(parent, exist_ok=True)
    tmp_path = "{}.{}.{}.tmp".format(path, os.getpid(), uuid.uuid4().hex[:6])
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


def normalize_store(raw):
    if not raw or not isinstance(raw, dict):
        return {"version": 2, "active_task_id": None, "tasks": {}}
    if raw.get("version") == 2 and isinstance(raw.get("tasks"), dict):
        clean = {}
        for k, v in raw["tasks"].items():
            if isinstance(v, dict):
                tid = str(v.get("task_id") or k)
                v = dict(v)
                v["task_id"] = tid
                clean[tid] = v
        aid = raw.get("active_task_id")
        return {"version": 2, "active_task_id": aid if aid in clean else None, "tasks": clean}
    if any(k in raw for k in ("task", "stages", "status")):
        tid = str(raw.get("task_id") or "legacy-{}".format(int(float(raw.get("start_ts", time.time())) * 1000)))
        obj = dict(raw)
        obj["task_id"] = tid
        return {"version": 2, "active_task_id": tid, "tasks": {tid: obj}}
    return {"version": 2, "active_task_id": None, "tasks": {}}


def prune_store(store, now):
    tasks = store["tasks"]
    for tid, t in list(tasks.items()):
        if t.get("status") == "done":
            ref_ts = float(t.get("done_ts") or t.get("updated_ts") or t.get("start_ts") or 0)
            if now - ref_ts > DONE_TTL_SEC:
                tasks.pop(tid, None)
    done_sorted = sorted(
        [t for t in tasks.values() if t.get("status") == "done"],
        key=lambda x: float(x.get("done_ts") or x.get("updated_ts") or 0),
        reverse=True,
    )
    for old in done_sorted[MAX_DONE_HISTORY:]:
        tasks.pop(old["task_id"], None)
    if store.get("active_task_id") not in tasks:
        running = sorted(
            [t for t in tasks.values() if t.get("status") != "done"],
            key=lambda x: float(x.get("updated_ts") or x.get("start_ts") or 0),
            reverse=True,
        )
        store["active_task_id"] = running[0]["task_id"] if running else None


def resolve_target(store, task_id=None, task_name=None):
    tasks = store["tasks"]
    if task_id:
        tid = str(task_id).strip()
        return tid, tasks.get(tid), None
    if task_name:
        tname = str(task_name).strip()
        run_m = sorted(
            [t for t in tasks.values() if t.get("status") != "done" and t.get("task") == tname],
            key=lambda x: float(x.get("updated_ts") or x.get("start_ts") or 0),
            reverse=True,
        )
        if run_m:
            return run_m[0]["task_id"], run_m[0], None
        any_m = sorted(
            [t for t in tasks.values() if t.get("task") == tname],
            key=lambda x: float(x.get("updated_ts") or x.get("start_ts") or 0),
            reverse=True,
        )
        if any_m:
            return any_m[0]["task_id"], any_m[0], None
    running = [t for t in tasks.values() if t.get("status") != "done"]
    if len(running) == 1:
        return running[0]["task_id"], running[0], None
    if len(running) > 1:
        return None, None, running
    aid = store.get("active_task_id")
    if aid and aid in tasks:
        return aid, tasks[aid], None
    return None, None, None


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
    ap = argparse.ArgumentParser(description="Agent 多任务并发进度状态更新器（无桌面弹窗）")
    ap.add_argument("--state-file", default=DEFAULT_STATE_FILE, help="状态文件路径")
    sub = ap.add_subparsers(dest="cmd")

    p_start = sub.add_parser("start", help="启动新任务卡片")
    p_start.add_argument("--task-id", default=None, help="可选：自定义唯一 taskId")
    p_start.add_argument("--task", required=True)
    p_start.add_argument("--est-min", type=float, default=5.0)
    p_start.add_argument("--stages", required=True)
    p_start.add_argument("--note", default="")
    p_start.add_argument("--total", type=float, default=None)
    p_start.add_argument("--unit", default="项")
    p_start.add_argument("--auto-close", type=int, default=DEFAULT_AUTO_CLOSE_SEC)

    p_step = sub.add_parser("step", help="推进到第 N 阶段")
    p_step.add_argument("--task-id", default=None, help="任务唯一 ID（并发时必填）")
    p_step.add_argument("--task", default=None, help="可选：按任务标题匹配")
    p_step.add_argument("--index", type=int, required=True)
    p_step.add_argument("--pct", type=float, default=None)
    p_step.add_argument("--remain-min", type=float, default=None)
    p_step.add_argument("--current", type=float, default=None)
    p_step.add_argument("--total", type=float, default=None)
    p_step.add_argument("--unit", default=None)
    p_step.add_argument("--note", default=None)

    p_tick = sub.add_parser("tick", help="阶段内更新子项进度/说明")
    p_tick.add_argument("--task-id", default=None)
    p_tick.add_argument("--task", default=None)
    p_tick.add_argument("--current", type=float, default=None)
    p_tick.add_argument("--total", type=float, default=None)
    p_tick.add_argument("--unit", default=None)
    p_tick.add_argument("--pct", type=float, default=None)
    p_tick.add_argument("--remain-min", type=float, default=None)
    p_tick.add_argument("--note", default=None)

    p_stat = sub.add_parser("status", help="列出当前全部任务摘要")
    p_stat.add_argument("--note", default=None)

    p_done = sub.add_parser("done", help="标记指定任务 100%% 完成")
    p_done.add_argument("--task-id", default=None)
    p_done.add_argument("--task", default=None)
    p_done.add_argument("--note", default="全部验收通过")
    p_done.add_argument("--auto-close", type=int, default=None)

    p_rm = sub.add_parser("remove", help="移除指定任务卡片")
    p_rm.add_argument("--task-id", default=None)
    p_rm.add_argument("--task", default=None)

    sub.add_parser("clear-done", help="清空所有已完成任务卡片")

    args = ap.parse_args()
    if not args.cmd:
        ap.print_help()
        sys.exit(1)

    now = time.time()

    with _FileLock(args.state_file):
        store = normalize_store(load_json_safe(args.state_file))

        if args.cmd == "status":
            tasks = list(store["tasks"].values())
            if not tasks:
                print("idle")
                return
            for t in sorted(tasks, key=lambda x: (x.get("status") == "done", float(x.get("start_ts") or 0))):
                print("{} | {} | {} [{}/{}]".format(
                    t.get("task_id"),
                    t.get("status"),
                    t.get("task"),
                    t.get("current_index"),
                    len(t.get("stages") or []),
                ))
            return

        if args.cmd == "clear-done":
            removed = 0
            for tid, t in list(store["tasks"].items()):
                if t.get("status") == "done":
                    store["tasks"].pop(tid, None)
                    removed += 1
            prune_store(store, now)
            save_json_atomic(args.state_file, store)
            print("ok (clear-done): removed={}".format(removed))
            return

        if args.cmd == "remove":
            tid, tobj, amb = resolve_target(store, args.task_id, args.task)
            if amb:
                print("ERROR: multiple active tasks, specify --task-id:", ", ".join(t["task_id"] for t in amb))
                sys.exit(2)
            if tid and tid in store["tasks"]:
                store["tasks"].pop(tid, None)
                prune_store(store, now)
                save_json_atomic(args.state_file, store)
                print("ok (remove): {}".format(tid))
            else:
                print("not found")
            return

        if args.cmd == "start":
            stages = [s.strip() for s in args.stages.split(",") if s.strip()] or ["阶段 1"]
            est_total_sec = max(20.0, float(args.est_min) * 60.0)
            tid = (args.task_id or "").strip() or "t-{}-{}".format(int(now * 1000), uuid.uuid4().hex[:6])
            state = {
                "task_id": tid,
                "task": args.task.strip(),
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
                "status": "in_progress",
                "done_ts": None,
            }
            store["tasks"][tid] = state
            store["active_task_id"] = tid
            prune_store(store, now)
            save_json_atomic(args.state_file, store)
            print("ok (start) [taskId={}]: {} [1/{}]".format(tid, state["task"], len(stages)))
            return

        if args.cmd == "step":
            tid, state, amb = resolve_target(store, args.task_id, args.task)
            if amb:
                desc = "; ".join("{}({})".format(t["task_id"], t.get("task")) for t in amb)
                print("ERROR: multiple active tasks ({}), pass --task-id".format(desc))
                sys.exit(2)
            if not state or state.get("status") == "done":
                tid = tid or "t-{}-{}".format(int(now * 1000), uuid.uuid4().hex[:6])
                stages = ["阶段 {}".format(i) for i in range(1, max(args.index, 4) + 1)]
                state = {
                    "task_id": tid,
                    "task": (args.task or "当前任务").strip(),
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
                    "status": "in_progress",
                }
                store["tasks"][tid] = state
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
            state["custom_pct"] = args.pct if args.pct is not None else None
            if args.current is not None:
                state["item_current"] = args.current
            if args.total is not None:
                state["item_total"] = args.total
            if args.unit is not None:
                state["item_unit"] = args.unit

            _calibrate_on_step(state, new_idx, args.remain_min, now)
            state["status"] = "in_progress"
            state["done_ts"] = None
            store["active_task_id"] = tid
            prune_store(store, now)
            save_json_atomic(args.state_file, store)
            print("ok (step) [taskId={}]: {} [{}/{}]".format(tid, state["task"], new_idx, len(stages)))
            return

        if args.cmd == "tick":
            tid, state, amb = resolve_target(store, args.task_id, args.task)
            if amb:
                desc = "; ".join("{}({})".format(t["task_id"], t.get("task")) for t in amb)
                print("ERROR: multiple active tasks ({}), pass --task-id".format(desc))
                sys.exit(2)
            if not state:
                print("idle")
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
            save_json_atomic(args.state_file, store)
            print("ok (tick) [taskId={}]: {}".format(tid, state.get("task", "")))
            return

        if args.cmd == "done":
            tid, state, amb = resolve_target(store, args.task_id, args.task)
            if amb:
                desc = "; ".join("{}({})".format(t["task_id"], t.get("task")) for t in amb)
                print("ERROR: multiple active tasks ({}), pass --task-id".format(desc))
                sys.exit(2)
            if not state:
                tid = tid or "t-{}-{}".format(int(now * 1000), uuid.uuid4().hex[:6])
                state = {
                    "task_id": tid,
                    "task": (args.task or "当前任务").strip(),
                    "start_ts": now,
                    "est_total_sec": 0.0,
                    "stages": ["完成"],
                    "current_index": 1,
                    "stage_history": [],
                }
                store["tasks"][tid] = state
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
            prune_store(store, now)
            save_json_atomic(args.state_file, store)
            print("ok (done) [taskId={}]: {}".format(tid, state["task"]))


if __name__ == "__main__":
    main()
