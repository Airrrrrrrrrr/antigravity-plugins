# 实时动态任务进度条 (`task-progress-bar`) — 跨设备便携版

本插件已打包为**零 `node_modules` 依赖、零硬编码路径**的便携版本，可在任意安装了 **Antigravity + Node.js (v18+)** 的 Windows / macOS / Linux 设备上即拷即用。

## 跨设备迁移步骤（无需 `npm install`）

将以下最小运行文件复制到目标设备的 `~/.gemini/config/plugins/task-progress-bar/` 目录即可（总大小约 1 MB，**无需拷贝 `node_modules/`**）：

```text
~/.gemini/config/plugins/task-progress-bar/
├── plugin.json
├── mcp_config.json
├── assets/
│   └── logo.svg
├── dist/
│   ├── server.mjs      # 单文件零依赖 MCP 服务（纯 Node.js 原生状态引擎）
│   └── app.html        # 单文件自包含侧边栏实时面板
└── scripts/            # 可选：目标机装有 Python + Tkinter 时自动启用桌面悬浮条
    ├── progress_timer.py
    └── progress_overlay.py
```

复制完成后，Antigravity 会自动发现并加载插件（无需重启）：
- **侧边栏实时面板**：点击右侧边栏 **`+` 菜单 → 实时进度条** 或从左侧栏打开，**不依赖 Python** 即可独立运行。
- **桌面悬浮条**（可选增强）：若目标设备装有带 `tkinter` 的 Python，任务启动时会自动弹出置顶悬浮进度条；也可在侧边栏面板点击「桌面浮窗」按钮一键开关。

## 数据路径（自动按当前用户解析）

默认存储在 `<当前用户主目录>/.config/opencode/` 下，支持环境变量覆盖：
- `AGENT_PROGRESS_DIR`：覆盖默认数据目录
- `AGENT_PROGRESS_STATE_FILE`：覆盖状态文件路径（默认 `agent-progress-state.json`）
- `AGENT_PROGRESS_NO_UI=1`：全局禁用桌面悬浮条

## 二次开发重新打包

若修改了 `server.mjs` 或 `ui/src/app.ts`，在插件目录执行：

```bash
npm install
npm run build
```
