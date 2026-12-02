# 实时动态任务进度条 (`task-progress-bar`) — 侧边栏多任务卡片便携版 (`v1.3.0`)

本插件已打包为**零 `node_modules` 依赖、零 Python 依赖、零硬编码路径**的跨设备便携版，仅在 **Antigravity 右侧边栏** 单一面板内展示：单任务显示完整卡片，**多任务并行时自动按独立卡片并排纵向展示**，不在对话中内联多开卡片，也不在系统桌面弹出悬浮窗。

## 核心特性

- **多任务并发隔离（彻底杜绝错位）**：采用 `v2` 多任务状态存储 + 跨进程独占文件锁，每个任务分配唯一 `taskId`；并行调用 `step` / `tick` / `done` 严格按 `taskId` 路由，未传 `taskId` 且存在多并行任务时拒绝盲目覆盖，彻底避免标题、阶段与说明串台。
- **侧边栏多卡片独立刷新**：多个任务同时进行时，侧边栏顶部展示「进行中 N · 已完成 M」与「清空已完成」，每张卡片独立运行 60 FPS 平滑百分比、流光动画、每秒倒计时 ETA、阶段点阵、展开/收起阶段清单、固定（`☆/★`）与单独关闭（`✕`）。
- **完成后自动收起**：单张卡片到达 `100%` 变绿显示总耗时，8 秒后自动折叠为单行绿色摘要条（悬停暂停倒计时，点击 `☆` 固定），不挤占其他进行中任务的视野。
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
│   └── app.html        # 单文件自包含侧边栏多卡片面板
└── scripts/
    └── progress_timer.py  # 可选：供外部脚本静默写入同一多任务状态文件
```

复制后 Antigravity 会自动发现并启用插件（无需重启），点击右侧边栏 **`+` 菜单 → 实时进度条** 即可打开。

## 数据路径

默认存储在 `<当前用户主目录>/.config/opencode/agent-progress-state.json`，可通过环境变量 `AGENT_PROGRESS_DIR` 或 `AGENT_PROGRESS_STATE_FILE` 覆盖。

## 二次开发重新打包

```bash
npm install
npm run build
```
