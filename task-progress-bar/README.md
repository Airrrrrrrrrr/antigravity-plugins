# 实时动态任务进度条 (`task-progress-bar`) — 侧边栏单实例便携版

本插件已打包为**零 `node_modules` 依赖、零 Python 依赖、零硬编码路径**的跨设备便携版，仅在 **Antigravity 右侧边栏** 单实例展示，不在对话中内联多开卡片，也不在系统桌面弹出悬浮窗。

## 特性

- **纯侧边栏单开展示**：仅 `open_progress_panel` 注册 `aux_pane` 侧边栏入口，重复调用复用同一标签页；`update_progress` 为纯静默状态更新工具，绝不在对话流中插入多个内联进度卡片。
- **60 FPS 类下载进度条体验**：平滑插值百分比、流光扫描动画、每秒跳动已执行时间、每秒倒计时预计剩余时间（ETA）与完整阶段时间线。
- **完成后自动收起**：到达 `100%` 变绿显示总耗时，8 秒后自动收起阶段详情（鼠标悬停暂停倒计时，点击 `☆` 固定常驻）。
- **零外部依赖**：纯 Node.js（v18+）即可在 Windows / macOS / Linux 上直接运行，无需安装 Python，也无需执行 `npm install`。

## 跨设备迁移（无需 `npm install`）

将以下最小文件集复制到目标设备的 `~/.gemini/config/plugins/task-progress-bar/`（总大小约 1 MB，**无需拷贝 `node_modules/`**）：

```text
~/.gemini/config/plugins/task-progress-bar/
├── plugin.json
├── mcp_config.json
├── assets/
│   └── logo.svg
├── dist/
│   ├── server.mjs      # 单文件零依赖 MCP 服务
│   └── app.html        # 单文件自包含侧边栏面板
└── scripts/
    └── progress_timer.py  # 可选：供外部脚本静默写入同一状态文件（无弹窗）
```

复制后 Antigravity 会自动发现并启用插件（无需重启），点击右侧边栏 **`+` 菜单 → 实时进度条** 即可打开。

## 数据路径

默认存储在 `<当前用户主目录>/.config/opencode/agent-progress-state.json`，可通过环境变量 `AGENT_PROGRESS_DIR` 或 `AGENT_PROGRESS_STATE_FILE` 覆盖。

## 二次开发重新打包

```bash
npm install
npm run build
```
