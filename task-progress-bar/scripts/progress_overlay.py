#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
task-progress-bar: Windows 桌面实时悬浮进度条 (progress_overlay.py)
纯 Python 3.6+ 标准库 (Tkinter)，零第三方依赖。

特性：
  - 类似文件下载进度条的实时动态效果：25 FPS 平滑插值百分比、渐变流光动画、实时跳秒已用时间与倒计时剩余时间
  - 无边框暗色玻璃卡片，置顶可拖拽并记忆窗口位置，支持一键折叠为极简迷你条（双击也可切换）
  - 任务到达 100% 变绿展示总耗时，默认 8 秒自动关闭；鼠标悬停自动暂停倒计时，点击 ☆ 可固定常驻
  - 单实例心跳锁：多次任务自动复用同一浮窗，绝不重复弹窗
"""

import argparse
import ctypes
import math
import os
import sys
import time

try:
    import tkinter as tk
except ImportError:
    sys.exit(0)

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import progress_timer as pt  # noqa: E402


def _enable_dpi_awareness():
    if os.name != "nt":
        return
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def _get_work_area(root):
    """获取不含 Windows 任务栏的可用桌面区域 (left, top, right, bottom)。"""
    if os.name == "nt":
        try:
            class RECT(ctypes.Structure):
                _fields_ = [
                    ("left", ctypes.c_long),
                    ("top", ctypes.c_long),
                    ("right", ctypes.c_long),
                    ("bottom", ctypes.c_long),
                ]

            rect = RECT()
            SPI_GETWORKAREA = 0x0030
            if ctypes.windll.user32.SystemParametersInfoW(SPI_GETWORKAREA, 0, ctypes.byref(rect), 0):
                return rect.left, rect.top, rect.right, rect.bottom
        except Exception:
            pass
    return 0, 0, root.winfo_screenwidth(), root.winfo_screenheight() - 48


def _hex_lerp(c1, c2, t):
    t = max(0.0, min(1.0, float(t)))
    r1, g1, b1 = int(c1[1:3], 16), int(c1[3:5], 16), int(c1[5:7], 16)
    r2, g2, b2 = int(c2[1:3], 16), int(c2[3:5], 16), int(c2[5:7], 16)
    r = int(round(r1 + (r2 - r1) * t))
    g = int(round(g1 + (g2 - g1) * t))
    b = int(round(b1 + (b2 - b1) * t))
    return "#{:02x}{:02x}{:02x}".format(r, g, b)


def _bmp_safe(text):
    """Tcl/Tk 8.6 (Python 3.6) 仅支持 U+0000~U+FFFF，过滤 4 字节 Emoji 避免 TclError。"""
    if not text:
        return ""
    return "".join(ch for ch in str(text) if ord(ch) <= 0xFFFF)


def _truncate(text, max_chars):
    if not text:
        return ""
    text = _bmp_safe(text).replace("\r", " ").replace("\n", " ").strip()
    if len(text) <= max_chars:
        return text
    return text[: max(1, max_chars - 1)] + "…"


class FloatingProgressHUD(object):
    BG_OUTER = "#334155"
    BG_OUTER_DONE = "#10B981"
    BG_CARD = "#0F172A"
    BG_TRACK = "#1E293B"
    BG_BTN_HOVER = "#1E293B"
    BG_CLOSE_HOVER = "#DC2626"

    FG_PRIMARY = "#F8FAFC"
    FG_SECONDARY = "#CBD5E1"
    FG_MUTED = "#94A3B8"
    FG_ACCENT = "#38BDF8"
    FG_DONE = "#34D399"
    FG_WARN = "#FBBF24"
    FG_PINNED = "#38BDF8"

    def __init__(self, state_file, lock_file, prefs_file):
        self.state_file = state_file
        self.lock_file = lock_file
        self.prefs_file = prefs_file
        self.launch_ts = time.time()
        self.pid = os.getpid()

        self.root = tk.Tk()
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        try:
            self.root.attributes("-alpha", 0.95)
        except Exception:
            pass
        self.root.configure(bg=self.BG_OUTER)

        try:
            dpi = float(self.root.winfo_fpixels("1i"))
            self.scale = max(1.0, min(1.8, dpi / 96.0))
        except Exception:
            self.scale = 1.0

        self.normal_w = int(round(416 * self.scale))
        self.normal_h = int(round(138 * self.scale))
        self.mini_w = int(round(350 * self.scale))
        self.mini_h = int(round(40 * self.scale))

        prefs = pt.load_json_safe(self.prefs_file) or {}
        self.mini_mode = bool(prefs.get("mini_mode", False))
        self.topmost = bool(prefs.get("topmost", True))
        self.root.attributes("-topmost", self.topmost)
        self.pinned = False

        self.state = None
        self.last_state_mtime = 0.0
        self.last_state_poll = 0.0
        self.last_heartbeat = 0.0
        self.last_frame_ts = time.time()

        self.current_task_id = None
        self.display_pct = 0.0
        self.shimmer_phase = 0.0
        self.pulse_phase = 0.0
        self.done_countdown = None
        self.done_initialized_for_task = None

        self._drag_ox = 0
        self._drag_oy = 0
        self._dragging = False

        self._build_ui()
        self._build_context_menu()
        self._place_window(prefs)
        self._write_heartbeat(force=True)

        self._poll_state(force=True)
        self.root.after(20, self._tick_loop)

    def _s(self, px):
        return int(round(px * self.scale))

    def _font(self, size, weight="normal", family=None):
        if family is None:
            if os.name == "nt":
                family = "Microsoft YaHei UI"
            elif sys.platform == "darwin":
                family = "PingFang SC"
            else:
                family = "Sans"
        elif family == "Consolas" and os.name != "nt":
            family = "Menlo" if sys.platform == "darwin" else "DejaVu Sans Mono"
        return (family, size, weight)

    def _build_ui(self):
        pad = 1
        self.outer = tk.Frame(self.root, bg=self.BG_OUTER, bd=0, highlightthickness=0)
        self.outer.pack(fill="both", expand=True)

        self.card = tk.Frame(self.outer, bg=self.BG_CARD, bd=0, highlightthickness=0)
        self.card.pack(fill="both", expand=True, padx=pad, pady=pad)

        # ---- 正常模式容器 ----
        self.normal_frame = tk.Frame(self.card, bg=self.BG_CARD)

        self.header = tk.Frame(self.normal_frame, bg=self.BG_CARD)
        self.header.pack(fill="x", padx=self._s(12), pady=(self._s(9), self._s(4)))

        dot_sz = self._s(14)
        self.dot_canvas = tk.Canvas(
            self.header, width=dot_sz, height=dot_sz, bg=self.BG_CARD, highlightthickness=0, bd=0
        )
        self.dot_canvas.pack(side="left", padx=(0, self._s(6)))

        self.lbl_task = tk.Label(
            self.header,
            text="准备中...",
            fg=self.FG_PRIMARY,
            bg=self.BG_CARD,
            font=self._font(10, "bold"),
            anchor="w",
        )
        self.lbl_task.pack(side="left", fill="x", expand=True)

        ctrl = tk.Frame(self.header, bg=self.BG_CARD)
        ctrl.pack(side="right")

        self.btn_pin = self._make_icon_btn(ctrl, "☆", self._toggle_pin, self.FG_MUTED, self.BG_BTN_HOVER)
        self.btn_pin.pack(side="left", padx=(self._s(2), 0))

        self.btn_mini = self._make_icon_btn(ctrl, "—", self._toggle_mini, self.FG_MUTED, self.BG_BTN_HOVER)
        self.btn_mini.pack(side="left", padx=(self._s(2), 0))

        self.btn_close = self._make_icon_btn(ctrl, "✕", self.close, self.FG_MUTED, self.BG_CLOSE_HOVER)
        self.btn_close.pack(side="left", padx=(self._s(2), 0))

        bar_row = tk.Frame(self.normal_frame, bg=self.BG_CARD)
        bar_row.pack(fill="x", padx=self._s(12), pady=(self._s(4), self._s(4)))

        self.bar_h = self._s(14)
        self.bar_canvas = tk.Canvas(
            bar_row,
            height=self.bar_h,
            bg=self.BG_CARD,
            highlightthickness=0,
            bd=0,
        )
        self.bar_canvas.pack(side="left", fill="x", expand=True, padx=(0, self._s(10)))

        self.lbl_pct = tk.Label(
            bar_row,
            text="0.0%",
            fg=self.FG_ACCENT,
            bg=self.BG_CARD,
            font=self._font(12, "bold", "Consolas"),
            width=6,
            anchor="e",
        )
        self.lbl_pct.pack(side="right")

        metrics_row = tk.Frame(self.normal_frame, bg=self.BG_CARD)
        metrics_row.pack(fill="x", padx=self._s(12), pady=(self._s(2), self._s(4)))

        self.lbl_elapsed = tk.Label(
            metrics_row,
            text="已用 00:00",
            fg=self.FG_SECONDARY,
            bg=self.BG_CARD,
            font=self._font(8, "normal", "Consolas"),
            anchor="w",
        )
        self.lbl_elapsed.pack(side="left")

        self.lbl_eta = tk.Label(
            metrics_row,
            text="预计 --:--:--",
            fg=self.FG_MUTED,
            bg=self.BG_CARD,
            font=self._font(8, "normal", "Consolas"),
            anchor="e",
        )
        self.lbl_eta.pack(side="right")

        self.lbl_remain = tk.Label(
            metrics_row,
            text="剩余计算中",
            fg=self.FG_ACCENT,
            bg=self.BG_CARD,
            font=self._font(8, "bold", "Consolas"),
            anchor="center",
        )
        self.lbl_remain.pack(side="left", fill="x", expand=True, padx=self._s(6))

        sep = tk.Frame(self.normal_frame, bg="#1E293B", height=1)
        sep.pack(fill="x", padx=self._s(12), pady=(self._s(2), self._s(5)))

        stage_row = tk.Frame(self.normal_frame, bg=self.BG_CARD)
        stage_row.pack(fill="x", padx=self._s(12), pady=(0, self._s(8)))

        self.dots_canvas = tk.Canvas(
            stage_row,
            width=self._s(66),
            height=self._s(14),
            bg=self.BG_CARD,
            highlightthickness=0,
            bd=0,
        )
        self.dots_canvas.pack(side="left", padx=(0, self._s(6)))

        self.lbl_stage = tk.Label(
            stage_row,
            text="等待任务开始...",
            fg=self.FG_MUTED,
            bg=self.BG_CARD,
            font=self._font(8, "normal"),
            anchor="w",
        )
        self.lbl_stage.pack(side="left", fill="x", expand=True)

        # ---- 极简迷你条容器 ----
        self.mini_frame = tk.Frame(self.card, bg=self.BG_CARD)

        self.mini_dot = tk.Canvas(
            self.mini_frame, width=self._s(12), height=self._s(12), bg=self.BG_CARD, highlightthickness=0, bd=0
        )
        self.mini_dot.pack(side="left", padx=(self._s(10), self._s(6)))

        self.mini_bar_h = self._s(10)
        self.mini_bar = tk.Canvas(
            self.mini_frame, height=self.mini_bar_h, bg=self.BG_CARD, highlightthickness=0, bd=0
        )
        self.mini_bar.pack(side="left", fill="x", expand=True, padx=(0, self._s(8)))

        self.mini_pct = tk.Label(
            self.mini_frame,
            text="0.0%",
            fg=self.FG_ACCENT,
            bg=self.BG_CARD,
            font=self._font(9, "bold", "Consolas"),
            width=6,
            anchor="e",
        )
        self.mini_pct.pack(side="left")

        self.mini_remain = tk.Label(
            self.mini_frame,
            text="00:00",
            fg=self.FG_MUTED,
            bg=self.BG_CARD,
            font=self._font(8, "normal", "Consolas"),
            width=9,
            anchor="e",
        )
        self.mini_remain.pack(side="left", padx=(self._s(4), self._s(4)))

        self.mini_btn_exp = self._make_icon_btn(self.mini_frame, "▢", self._toggle_mini, self.FG_MUTED, self.BG_BTN_HOVER)
        self.mini_btn_exp.pack(side="left")

        self.mini_btn_close = self._make_icon_btn(self.mini_frame, "✕", self.close, self.FG_MUTED, self.BG_CLOSE_HOVER)
        self.mini_btn_close.pack(side="left", padx=(self._s(2), self._s(6)))

        drag_widgets = [
            self.card, self.normal_frame, self.header, self.lbl_task,
            self.bar_canvas, self.lbl_pct, self.lbl_elapsed, self.lbl_remain,
            self.lbl_eta, self.lbl_stage, self.dots_canvas, self.dot_canvas,
            self.mini_frame, self.mini_dot, self.mini_bar, self.mini_pct, self.mini_remain,
        ]
        for w in drag_widgets:
            w.bind("<ButtonPress-1>", self._on_drag_start)
            w.bind("<B1-Motion>", self._on_drag_move)
            w.bind("<ButtonRelease-1>", self._on_drag_end)
            w.bind("<Double-Button-1>", lambda e: self._toggle_mini())
            w.bind("<Button-3>", self._show_context_menu)

        self._apply_mode_layout()

    def _make_icon_btn(self, parent, text, cmd, fg, hover_bg):
        lbl = tk.Label(
            parent,
            text=text,
            fg=fg,
            bg=self.BG_CARD,
            font=self._font(9, "normal"),
            padx=self._s(4),
            pady=self._s(1),
            cursor="hand2",
        )
        lbl.bind("<Button-1>", lambda e: cmd())
        lbl.bind("<Enter>", lambda e: lbl.configure(bg=hover_bg, fg="#FFFFFF"))
        lbl.bind("<Leave>", lambda e: self._restore_btn_style(lbl, fg))
        return lbl

    def _restore_btn_style(self, lbl, default_fg):
        if lbl is self.btn_pin and self.pinned:
            lbl.configure(text="★", bg="#1E3A5F", fg=self.FG_PINNED)
        elif lbl is self.btn_pin:
            lbl.configure(text="☆", bg=self.BG_CARD, fg=default_fg)
        else:
            lbl.configure(bg=self.BG_CARD, fg=default_fg)

    def _build_context_menu(self):
        self.menu = tk.Menu(self.root, tearoff=0, bg="#1E293B", fg="#F8FAFC", activebackground="#334155")
        self.menu.add_command(label="切换 迷你模式 / 完整模式", command=self._toggle_mini)
        self.menu.add_command(label="固定窗口（取消完成后自动关闭）", command=self._toggle_pin)
        self.menu.add_command(label="切换 置顶显示", command=self._toggle_topmost)
        self.menu.add_command(label="重置位置到右下角", command=self._reset_position)
        self.menu.add_separator()
        self.menu.add_command(label="关闭悬浮进度条", command=self.close)

    def _show_context_menu(self, event):
        try:
            self.menu.tk_popup(event.x_root, event.y_root)
        finally:
            self.menu.grab_release()

    def _apply_mode_layout(self):
        self.normal_frame.pack_forget()
        self.mini_frame.pack_forget()
        if self.mini_mode:
            self.mini_frame.pack(fill="both", expand=True)
            w, h = self.mini_w, self.mini_h
        else:
            self.normal_frame.pack(fill="both", expand=True)
            w, h = self.normal_w, self.normal_h
        x = self.root.winfo_x()
        y = self.root.winfo_y()
        if x > 0 or y > 0:
            x, y = self._clamp_xy(x, y, w, h)
            self.root.geometry("{}x{}+{}+{}".format(w, h, x, y))
        else:
            self.root.geometry("{}x{}".format(w, h))

    def _place_window(self, prefs):
        w = self.mini_w if self.mini_mode else self.normal_w
        h = self.mini_h if self.mini_mode else self.normal_h
        wl, wt, wr, wb = _get_work_area(self.root)
        if isinstance(prefs.get("x"), int) and isinstance(prefs.get("y"), int):
            x, y = self._clamp_xy(prefs["x"], prefs["y"], w, h)
        else:
            x = wr - w - self._s(18)
            y = wb - h - self._s(18)
        self.root.geometry("{}x{}+{}+{}".format(w, h, x, y))

    def _clamp_xy(self, x, y, w, h):
        wl, wt, wr, wb = _get_work_area(self.root)
        x = max(wl + 4, min(x, wr - w - 4))
        y = max(wt + 4, min(y, wb - h - 4))
        return int(x), int(y)

    def _save_prefs(self):
        try:
            data = {
                "x": int(self.root.winfo_x()),
                "y": int(self.root.winfo_y()),
                "mini_mode": bool(self.mini_mode),
                "topmost": bool(self.topmost),
            }
            pt.save_json_atomic(self.prefs_file, data)
        except Exception:
            pass

    def _reset_position(self):
        w = self.mini_w if self.mini_mode else self.normal_w
        h = self.mini_h if self.mini_mode else self.normal_h
        _, _, wr, wb = _get_work_area(self.root)
        x = wr - w - self._s(18)
        y = wb - h - self._s(18)
        self.root.geometry("{}x{}+{}+{}".format(w, h, x, y))
        self._save_prefs()

    def _on_drag_start(self, event):
        self._dragging = True
        self._drag_ox = event.x_root - self.root.winfo_x()
        self._drag_oy = event.y_root - self.root.winfo_y()

    def _on_drag_move(self, event):
        if not self._dragging:
            return
        w = self.mini_w if self.mini_mode else self.normal_w
        h = self.mini_h if self.mini_mode else self.normal_h
        nx, ny = self._clamp_xy(event.x_root - self._drag_ox, event.y_root - self._drag_oy, w, h)
        self.root.geometry("+%d+%d" % (nx, ny))

    def _on_drag_end(self, event):
        if self._dragging:
            self._dragging = False
            self._save_prefs()

    def _toggle_mini(self):
        old_w = self.mini_w if self.mini_mode else self.normal_w
        old_h = self.mini_h if self.mini_mode else self.normal_h
        right_edge = self.root.winfo_x() + old_w
        bottom_edge = self.root.winfo_y() + old_h

        self.mini_mode = not self.mini_mode
        new_w = self.mini_w if self.mini_mode else self.normal_w
        new_h = self.mini_h if self.mini_mode else self.normal_h
        nx, ny = self._clamp_xy(right_edge - new_w, bottom_edge - new_h, new_w, new_h)
        self.normal_frame.pack_forget()
        self.mini_frame.pack_forget()
        if self.mini_mode:
            self.mini_frame.pack(fill="both", expand=True)
        else:
            self.normal_frame.pack(fill="both", expand=True)
        self.root.geometry("{}x{}+{}+{}".format(new_w, new_h, nx, ny))
        self._save_prefs()

    def _toggle_pin(self):
        self.pinned = not self.pinned
        self._restore_btn_style(self.btn_pin, self.FG_MUTED)

    def _toggle_topmost(self):
        self.topmost = not self.topmost
        self.root.attributes("-topmost", self.topmost)
        self._save_prefs()

    def _is_mouse_inside(self):
        try:
            px, py = self.root.winfo_pointerxy()
            rx = self.root.winfo_rootx()
            ry = self.root.winfo_rooty()
            rw = self.root.winfo_width()
            rh = self.root.winfo_height()
            return (rx <= px <= rx + rw) and (ry <= py <= ry + rh)
        except Exception:
            return False

    def _write_heartbeat(self, force=False):
        now = time.time()
        if not force and (now - self.last_heartbeat) < 1.5:
            return
        self.last_heartbeat = now
        try:
            pt.save_json_atomic(
                self.lock_file,
                {"pid": self.pid, "started_ts": self.launch_ts, "heartbeat_ts": now},
            )
        except Exception:
            pass

    def _cleanup_lock(self):
        try:
            info = pt.load_json_safe(self.lock_file)
            if info and int(info.get("pid", -1)) == self.pid:
                os.remove(self.lock_file)
        except Exception:
            pass

    def close(self):
        self._save_prefs()
        self._cleanup_lock()
        try:
            self.root.destroy()
        except Exception:
            pass

    def _poll_state(self, force=False):
        now = time.time()
        if not force and (now - self.last_state_poll) < 0.25:
            return
        self.last_state_poll = now
        try:
            if not os.path.exists(self.state_file):
                return
            mtime = os.path.getmtime(self.state_file)
            if not force and mtime == self.last_state_mtime:
                return
            data = pt.load_json_safe(self.state_file)
            if not data:
                return
            self.last_state_mtime = mtime
            self.state = data

            close_ts = float(data.get("close_requested_ts") or 0)
            if close_ts > self.launch_ts and (now - close_ts) < 10.0:
                self.close()
                return

            tid = data.get("task_id") or str(data.get("start_ts", ""))
            if tid != self.current_task_id:
                self.current_task_id = tid
                self.done_countdown = None
                self.done_initialized_for_task = None
                if data.get("status") != "done":
                    self.display_pct = 0.0
                    self.pinned = False
                    self._restore_btn_style(self.btn_pin, self.FG_MUTED)
        except Exception:
            pass

    def _draw_pill_bar(self, canvas, pct, is_done, shimmer_pos):
        canvas.delete("all")
        w = canvas.winfo_width()
        h = canvas.winfo_height()
        if w < 20 or h < 4:
            return
        r = h / 2.0

        self._draw_capsule(canvas, 0, 0, w, h, self.BG_TRACK)

        fill_w = max(0.0, min(float(w), (pct / 100.0) * float(w)))
        if fill_w < 2.0:
            return

        c_left = "#059669" if is_done else "#0EA5E9"
        c_mid = "#10B981" if is_done else "#3B82F6"
        c_right = "#34D399" if is_done else "#818CF8"

        if fill_w <= h:
            self._draw_capsule(canvas, 0, 0, max(h * 0.7, fill_w), h, c_mid)
        else:
            canvas.create_oval(0, 0, h, h, fill=c_left, outline="")
            canvas.create_oval(fill_w - h, 0, fill_w, h, fill=c_right, outline="")
            inner_l = r
            inner_r = fill_w - r
            span = max(1.0, inner_r - inner_l)
            steps = max(8, min(28, int(span // 6)))
            dx = span / float(steps)
            for i in range(steps):
                t = (i + 0.5) / float(steps)
                color = _hex_lerp(c_left, c_mid, t * 2.0) if t < 0.5 else _hex_lerp(c_mid, c_right, (t - 0.5) * 2.0)
                x1 = inner_l + i * dx
                x2 = inner_l + (i + 1) * dx + 0.8
                canvas.create_rectangle(x1, 0, min(inner_r + 0.5, x2), h, fill=color, outline="")

            if not is_done and fill_w > h * 1.4:
                wave_w = max(28.0, w * 0.22)
                cx = -wave_w + shimmer_pos * (fill_w + wave_w * 2.0)
                band_slices = 10
                for j in range(band_slices):
                    u = (j + 0.5) / float(band_slices)
                    intensity = math.sin(u * math.pi) ** 1.6
                    bx1 = cx - wave_w / 2.0 + (j / float(band_slices)) * wave_w
                    bx2 = cx - wave_w / 2.0 + ((j + 1) / float(band_slices)) * wave_w
                    clamped_x1 = max(r * 0.7, bx1)
                    clamped_x2 = min(fill_w - r * 0.7, bx2)
                    if clamped_x2 > clamped_x1:
                        pos_t = max(0.0, min(1.0, (clamped_x1 / max(1.0, fill_w))))
                        base_c = _hex_lerp(c_left, c_mid, pos_t * 2.0) if pos_t < 0.5 else _hex_lerp(c_mid, c_right, (pos_t - 0.5) * 2.0)
                        glow_c = _hex_lerp(base_c, "#E0F2FE", intensity * 0.55)
                        canvas.create_rectangle(clamped_x1, 1, clamped_x2 + 0.5, h - 1, fill=glow_c, outline="")

        if fill_w > h:
            hl = "#A7F3D0" if is_done else "#BAE6FD"
            canvas.create_line(r, 1, fill_w - r, 1, fill=hl, width=1)

    @staticmethod
    def _draw_capsule(canvas, x1, y1, x2, y2, color):
        h = y2 - y1
        r = h / 2.0
        if (x2 - x1) <= h:
            canvas.create_oval(x1, y1, x2, y2, fill=color, outline="")
            return
        canvas.create_oval(x1, y1, x1 + h, y2, fill=color, outline="")
        canvas.create_oval(x2 - h, y1, x2, y2, fill=color, outline="")
        canvas.create_rectangle(x1 + r, y1, x2 - r, y2, fill=color, outline="")

    def _draw_pulse_dot(self, canvas, is_done):
        canvas.delete("all")
        w = canvas.winfo_width()
        h = canvas.winfo_height()
        if w < 4:
            return
        cx, cy = w / 2.0, h / 2.0
        if is_done:
            r = min(w, h) * 0.36
            canvas.create_oval(cx - r, cy - r, cx + r, cy + r, fill=self.FG_DONE, outline="")
        else:
            pulse = 0.5 + 0.5 * math.sin(self.pulse_phase)
            r_outer = min(w, h) * (0.30 + 0.16 * pulse)
            halo = _hex_lerp(self.BG_CARD, self.FG_ACCENT, 0.25 + 0.35 * pulse)
            canvas.create_oval(cx - r_outer, cy - r_outer, cx + r_outer, cy + r_outer, fill=halo, outline="")
            r_inner = min(w, h) * 0.24
            canvas.create_oval(cx - r_inner, cy - r_inner, cx + r_inner, cy + r_inner, fill=self.FG_ACCENT, outline="")

    def _draw_stage_dots(self, cur_idx, total, is_done):
        c = self.dots_canvas
        c.delete("all")
        if total <= 0:
            return
        n = min(total, 8)
        w = c.winfo_width()
        h = c.winfo_height()
        if w < 10:
            return
        cy = h / 2.0
        spacing = min(self._s(12), max(self._s(7), (w - self._s(8)) / float(max(1, n - 1)))) if n > 1 else 0
        start_x = self._s(4)
        for i in range(1, n + 1):
            x = start_x + (i - 1) * spacing
            if is_done or i < cur_idx:
                r = self._s(3)
                color = self.FG_DONE
            elif i == cur_idx:
                r = self._s(3.5)
                color = self.FG_ACCENT
            else:
                r = self._s(2.5)
                color = "#334155"
            c.create_oval(x - r, cy - r, x + r, cy + r, fill=color, outline="")

    def _tick_loop(self):
        now = time.time()
        dt = max(0.01, min(0.2, now - self.last_frame_ts))
        self.last_frame_ts = now

        self._write_heartbeat()
        self._poll_state()

        m = pt.compute_live_metrics(self.state, now=now)
        is_done = (m["status"] == "done")
        target_pct = m["pct"]

        if target_pct < self.display_pct - 25.0:
            self.display_pct = target_pct
        else:
            ease = 0.28 if is_done else 0.16
            self.display_pct += (target_pct - self.display_pct) * ease
            if abs(target_pct - self.display_pct) < 0.05:
                self.display_pct = target_pct

        self.shimmer_phase = (self.shimmer_phase + dt * 0.72) % 1.0
        self.pulse_phase = (self.pulse_phase + dt * 4.2) % (2.0 * math.pi)

        auto_close_msg = None
        if is_done:
            if self.done_initialized_for_task != self.current_task_id:
                self.done_initialized_for_task = self.current_task_id
                ac = int(m.get("auto_close_sec", pt.DEFAULT_AUTO_CLOSE_SEC))
                self.done_countdown = float(ac) if ac > 0 else None

            if self.pinned:
                auto_close_msg = "★ 已固定"
            elif self.done_countdown is not None:
                if self._is_mouse_inside():
                    auto_close_msg = "悬停暂停 (点☆固定)"
                else:
                    self.done_countdown -= dt
                    if self.done_countdown <= 0.0:
                        self.close()
                        return
                    auto_close_msg = "{}s 后自动关闭".format(int(math.ceil(self.done_countdown)))
        else:
            self.done_countdown = None

        border_color = self.BG_OUTER_DONE if is_done else self.BG_OUTER
        if self.outer.cget("bg") != border_color:
            self.outer.configure(bg=border_color)
            self.root.configure(bg=border_color)

        pct_str = "100%" if (is_done and self.display_pct >= 99.8) else "{:.1f}%".format(self.display_pct)
        pct_fg = self.FG_DONE if is_done else self.FG_ACCENT

        if self.mini_mode:
            self._draw_pulse_dot(self.mini_dot, is_done)
            self._draw_pill_bar(self.mini_bar, self.display_pct, is_done, self.shimmer_phase)
            self.mini_pct.configure(text=pct_str, fg=pct_fg)
            if is_done:
                self.mini_remain.configure(
                    text=("✓ " + pt.fmt_duration(m["elapsed_sec"], compact=True)), fg=self.FG_DONE
                )
            elif m["is_overtime"]:
                self.mini_remain.configure(
                    text=("+" + pt.fmt_duration(m["overtime_sec"], compact=True)), fg=self.FG_WARN
                )
            else:
                self.mini_remain.configure(
                    text=("剩 " + pt.fmt_duration(m["remain_sec"], compact=True)), fg=self.FG_MUTED
                )
        else:
            self._draw_pulse_dot(self.dot_canvas, is_done)
            self._draw_pill_bar(self.bar_canvas, self.display_pct, is_done, self.shimmer_phase)
            self.lbl_task.configure(text=_truncate(m["task"], 26))
            self.lbl_pct.configure(text=pct_str, fg=pct_fg)
            self.lbl_elapsed.configure(text="已用 " + pt.fmt_duration(m["elapsed_sec"], compact=True))

            if is_done:
                self.lbl_remain.configure(
                    text="✓ 已完成" + (" · " + auto_close_msg if auto_close_msg else ""),
                    fg=self.FG_DONE,
                )
                self.lbl_eta.configure(text="完成 " + pt.fmt_clock(m["eta_ts"]), fg=self.FG_DONE)
            elif m["is_overtime"]:
                self.lbl_remain.configure(
                    text="收尾中 +" + pt.fmt_duration(m["overtime_sec"], compact=True),
                    fg=self.FG_WARN,
                )
                self.lbl_eta.configure(text="即将完成", fg=self.FG_WARN)
            else:
                self.lbl_remain.configure(
                    text="剩余 ~" + pt.fmt_duration(m["remain_sec"], compact=True),
                    fg=self.FG_ACCENT,
                )
                if m["item_rate"] and m["item_text"]:
                    self.lbl_eta.configure(
                        text=_bmp_safe("{:.1f}/s · {}".format(m["item_rate"], m["item_text"])), fg=self.FG_SECONDARY
                    )
                else:
                    self.lbl_eta.configure(text="预计 " + pt.fmt_clock(m["eta_ts"]), fg=self.FG_MUTED)

            self._draw_stage_dots(m["current_index"], m["total_stages"], is_done)
            if is_done:
                stage_txt = "全部完成 ({}/{}) — {}".format(m["total_stages"], m["total_stages"], m["note"])
            elif m["total_stages"] > 0:
                note_part = (" — " + m["note"]) if m["note"] else ""
                stage_txt = "[{}/{}] {}{}".format(m["current_index"], m["total_stages"], m["stage_name"], note_part)
            else:
                stage_txt = "等待任务开始..."
            self.lbl_stage.configure(text=_truncate(stage_txt, 34))

        self.root.after(40, self._tick_loop)

    def run(self):
        try:
            self.root.mainloop()
        finally:
            self._cleanup_lock()


def main():
    _enable_dpi_awareness()
    ap = argparse.ArgumentParser(description="Windows 桌面实时动态悬浮进度条")
    ap.add_argument("--state-file", default=pt.DEFAULT_STATE_FILE)
    ap.add_argument("--lock-file", default=pt.DEFAULT_LOCK_FILE)
    ap.add_argument("--prefs-file", default=pt.DEFAULT_PREFS_FILE)
    args = ap.parse_args()

    running, _ = pt.is_overlay_running(args.lock_file)
    if running:
        sys.exit(0)

    hud = FloatingProgressHUD(args.state_file, args.lock_file, args.prefs_file)
    hud.run()


if __name__ == "__main__":
    main()
