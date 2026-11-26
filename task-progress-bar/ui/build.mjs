import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const entry = path.join(__dirname, "src", "app.ts");
const outDir = path.join(__dirname, "dist");
const outHtml = path.join(outDir, "app.html");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  write: false,
});

const jsCode = built.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>实时动态任务进度条</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--color-background-primary, #0f172a);
    color: var(--color-text-primary, #f8fafc);
    font-family: var(--font-sans, "Microsoft YaHei UI", system-ui, -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    padding: 12px;
    max-width: 720px;
    margin: 0 auto;
  }
  .card {
    background: var(--color-background-secondary, #162032);
    border: 1px solid var(--color-border-primary, rgba(148, 163, 184, 0.22));
    border-radius: 12px;
    padding: 14px 16px;
    transition: border-color 0.25s ease;
  }
  .card.is-done {
    border-color: var(--color-border-success, #10b981);
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 12px;
  }
  .title-group {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }
  .status-dot {
    width: 10px;
    height: 10px;
    border-radius: 999px;
    flex-shrink: 0;
    background: #64748b;
  }
  .status-dot.running {
    background: #38bdf8;
    box-shadow: 0 0 0 0 rgba(56, 189, 248, 0.65);
    animation: pulse-ring 1.6s ease-out infinite;
  }
  .status-dot.done {
    background: #10b981;
    box-shadow: 0 0 8px rgba(16, 185, 129, 0.55);
  }
  @keyframes pulse-ring {
    0% { box-shadow: 0 0 0 0 rgba(56, 189, 248, 0.65); }
    70% { box-shadow: 0 0 0 7px rgba(56, 189, 248, 0); }
    100% { box-shadow: 0 0 0 0 rgba(56, 189, 248, 0); }
  }
  .task-title {
    font-size: 14px;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status-pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    flex-shrink: 0;
    background: rgba(148, 163, 184, 0.16);
    color: var(--color-text-secondary, #94a3b8);
  }
  .status-pill.running {
    background: rgba(56, 189, 248, 0.16);
    color: #38bdf8;
  }
  .status-pill.done {
    background: rgba(16, 185, 129, 0.18);
    color: #10b981;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .btn {
    appearance: none;
    border: 1px solid var(--color-border-primary, rgba(148, 163, 184, 0.28));
    background: transparent;
    color: var(--color-text-secondary, #cbd5e1);
    font-size: 11px;
    padding: 3px 8px;
    border-radius: 7px;
    cursor: pointer;
    transition: all 0.16s ease;
    white-space: nowrap;
  }
  .btn:hover:not(:disabled) {
    background: rgba(148, 163, 184, 0.14);
    color: var(--color-text-primary, #f8fafc);
  }
  .btn.active {
    border-color: rgba(56, 189, 248, 0.55);
    background: rgba(56, 189, 248, 0.14);
    color: #38bdf8;
  }
  .btn:disabled { opacity: 0.55; cursor: wait; }

  .bar-row {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 12px;
  }
  .bar-track {
    position: relative;
    flex: 1;
    height: 16px;
    border-radius: 999px;
    overflow: hidden;
    background: var(--color-background-tertiary, rgba(148, 163, 184, 0.18));
  }
  .bar-fill {
    position: relative;
    height: 100%;
    width: 0%;
    border-radius: 999px;
    background: linear-gradient(90deg, #0ea5e9 0%, #3b82f6 55%, #818cf8 100%);
    overflow: hidden;
    transition: background 0.3s ease;
  }
  .card.is-done .bar-fill {
    background: linear-gradient(90deg, #059669 0%, #10b981 55%, #34d399 100%);
  }
  .bar-shimmer {
    position: absolute;
    inset: 0;
    background: linear-gradient(
      110deg,
      rgba(255, 255, 255, 0) 20%,
      rgba(255, 255, 255, 0.42) 50%,
      rgba(255, 255, 255, 0) 80%
    );
    transform: translateX(-100%);
    animation: shimmer-slide 1.5s linear infinite;
  }
  @keyframes shimmer-slide {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(120%); }
  }
  .pct-value {
    font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 20px;
    font-weight: 800;
    min-width: 68px;
    text-align: right;
    color: #38bdf8;
  }
  .card.is-done .pct-value { color: #10b981; }
  .card.is-idle .pct-value { color: var(--color-text-secondary, #94a3b8); }

  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
    margin-bottom: 10px;
  }
  .metric-box {
    background: var(--color-background-primary, rgba(15, 23, 42, 0.45));
    border: 1px solid var(--color-border-primary, rgba(148, 163, 184, 0.16));
    border-radius: 9px;
    padding: 8px 10px;
  }
  .metric-label {
    font-size: 11px;
    color: var(--color-text-secondary, #94a3b8);
    margin-bottom: 2px;
  }
  .metric-val {
    font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 14px;
    font-weight: 700;
    color: var(--color-text-primary, #f8fafc);
  }
  .metric-val.accent { color: #38bdf8; }
  .metric-val.done { color: #10b981; }
  .metric-val.warn { color: #f59e0b; }
  .metric-sub {
    font-size: 11px;
    color: var(--color-text-tertiary, #64748b);
    margin-top: 1px;
  }

  .current-note {
    font-size: 12px;
    color: var(--color-text-secondary, #cbd5e1);
    padding: 7px 10px;
    border-radius: 8px;
    background: var(--color-background-primary, rgba(15, 23, 42, 0.35));
    border-left: 3px solid #38bdf8;
    margin-bottom: 10px;
    word-break: break-word;
  }
  .card.is-done .current-note { border-left-color: #10b981; }

  .done-banner {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    margin-bottom: 10px;
    border-radius: 8px;
    background: rgba(16, 185, 129, 0.14);
    border: 1px solid rgba(16, 185, 129, 0.38);
    color: #10b981;
    font-size: 12px;
    font-weight: 600;
  }

  .stage-section-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--color-text-secondary, #94a3b8);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin: 2px 0 6px;
  }
  .stage-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .stage-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 8px;
    border: 1px solid transparent;
  }
  .stage-item.active {
    background: rgba(56, 189, 248, 0.10);
    border-color: rgba(56, 189, 248, 0.30);
  }
  .stage-item.done {
    opacity: 0.85;
  }
  .stage-item.pending {
    opacity: 0.55;
  }
  .stage-badge {
    width: 20px;
    height: 20px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 700;
    flex-shrink: 0;
    background: rgba(148, 163, 184, 0.18);
    color: var(--color-text-secondary, #94a3b8);
  }
  .stage-item.done .stage-badge {
    background: rgba(16, 185, 129, 0.2);
    color: #10b981;
  }
  .stage-item.active .stage-badge {
    background: #38bdf8;
    color: #0f172a;
  }
  .stage-body {
    flex: 1;
    min-width: 0;
  }
  .stage-name {
    font-size: 12px;
    font-weight: 600;
  }
  .stage-sub {
    font-size: 11px;
    color: var(--color-text-secondary, #94a3b8);
    margin-top: 1px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .stage-meta {
    font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    color: var(--color-text-secondary, #94a3b8);
    flex-shrink: 0;
  }
  @media (max-width: 420px) {
    .metrics-grid { grid-template-columns: 1fr 1fr; }
    .header { flex-wrap: wrap; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <div id="root-card" class="card is-idle">
      <div class="header">
        <div class="title-group">
          <span id="status-dot" class="status-dot idle"></span>
          <span id="task-title" class="task-title">实时动态进度条</span>
          <span id="status-pill" class="status-pill idle">空闲</span>
        </div>
        <div class="actions">
          <button id="btn-overlay" class="btn" type="button" title="一键开启或关闭 Windows 桌面悬浮条">桌面浮窗：已关</button>
          <button id="btn-pin" class="btn" type="button" title="完成后保持展开不自动收起">☆ 固定</button>
        </div>
      </div>

      <div class="bar-row">
        <div class="bar-track">
          <div id="bar-fill" class="bar-fill">
            <div id="bar-shimmer" class="bar-shimmer"></div>
          </div>
        </div>
        <div id="pct-value" class="pct-value">0.0%</div>
      </div>

      <div class="metrics-grid">
        <div class="metric-box">
          <div class="metric-label">已执行时间</div>
          <div id="metric-elapsed" class="metric-val">00:00</div>
          <div id="metric-start" class="metric-sub">--:--:--</div>
        </div>
        <div class="metric-box">
          <div id="metric-remain-label" class="metric-label">预计剩余</div>
          <div id="metric-remain" class="metric-val accent">--:--</div>
          <div class="metric-sub">每秒实时倒计时</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">完成节点</div>
          <div id="metric-eta" class="metric-val">--:--:--</div>
          <div id="metric-eta-sub" class="metric-sub">预计完成</div>
        </div>
      </div>

      <div id="done-banner" class="done-banner">
        <span id="done-banner-text">已完成</span>
        <button id="btn-expand" class="btn" type="button" style="display:none">展开阶段详情</button>
      </div>

      <div id="current-note" class="current-note">正在同步实时状态...</div>

      <div id="stage-section">
        <div class="stage-section-title">实施阶段清单</div>
        <ul id="stage-list" class="stage-list"></ul>
      </div>
    </div>
  </div>
  <script>${jsCode}</script>
</body>
</html>`;

fs.writeFileSync(outHtml, html, "utf8");
console.log(`Built ${outHtml} (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KiB)`);
