# Antigravity Plugins

个人自用的 [Antigravity](https://antigravity.google/) 插件集合，所有插件均已做**跨设备便携化打包**（零硬编码路径、零 `node_modules` 运行依赖），下载即可直接放入 `~/.gemini/config/plugins/` 使用。

## 插件列表

| 插件目录 | 名称 | 版本 | 简介 |
| :--- | :--- | :--- | :--- |
| [`task-progress-bar/`](./task-progress-bar/) | 实时动态任务进度条 | `1.1.0` | 类文件下载进度条：Antigravity 侧边栏 / 全局实时面板（60 FPS 平滑百分比、流光进度条、每秒倒计时 ETA、阶段时间线），目标设备装有 Python + Tkinter 时自动联动桌面置顶悬浮条。 |

---

## 快速安装（无需 `npm install`）

前提：目标设备已安装 **Antigravity** 与 **Node.js (v18+)**。

### Windows (PowerShell)

```powershell
git clone https://github.com/Airrrrrrrrrr/antigravity-plugins.git "$env:TEMP\antigravity-plugins"
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
Copy-Item -Recurse -Force "$env:TEMP\antigravity-plugins\task-progress-bar" "$env:USERPROFILE\.gemini\config\plugins\task-progress-bar"
```

### macOS / Linux

```bash
git clone https://github.com/Airrrrrrrrrr/antigravity-plugins.git /tmp/antigravity-plugins
mkdir -p ~/.gemini/config/plugins
cp -r /tmp/antigravity-plugins/task-progress-bar ~/.gemini/config/plugins/task-progress-bar
```

放入目录后，Antigravity 会自动发现并加载插件（无需重启）：
- 点击右侧边栏 **`+` 菜单 → 实时进度条** 或左侧栏即可打开实时进度条面板。
- 若本机同时装有 Python（内置 `tkinter`），任务开始时会自动弹出可拖拽的桌面悬浮进度条；也可在侧边栏面板内一键开关。
