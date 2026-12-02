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
    padding: 10px 12px 16px;
    max-width: 720px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .toolbar {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 2px 2px 0;
  }
  .toolbar-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .count-pill {
    display: inline-flex;
    align-items: center;
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
  }
  .count-pill.running {
    background: rgba(56, 189, 248, 0.16);
    color: #38bdf8;
  }
  .count-pill.done {
    background: rgba(16, 185, 129, 0.16);
    color: #10b981;
  }

  .cards-container {
    display: none;
    flex-direction: column;
    gap: 10px;
  }
  .card {
    background: var(--color-background-secondary, #162032);
    border: 1px solid var(--color-border-primary, rgba(148, 163, 184, 0.22));
    border-radius: 12px;
    padding: 12px 14px;
    transition: border-color 0.25s ease;
  }
  .card.is-done {
    border-color: var(--color-border-success, rgba(16, 185, 129, 0.65));
  }
  .card.is-compact-done {
    padding: 9px 12px;
  }

  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }
  .card.is-compact-done .header {
    margin-bottom: 5px;
  }
  .title-group {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex: 1;
  }
  .status-dot {
    width: 9px;
    height: 9px;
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
    font-size: 13.5px;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status-pill {
    font-size: 11px;
    font-weight: 600;
    padding: 1px 7px;
    border-radius: 999px;
    flex-shrink: 0;
    background: rgba(148, 163, 184, 0.16);
    color: var(--color-text-secondary, #94a3b8);
    font-variant-numeric: tabular-nums;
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
    gap: 4px;
    flex-shrink: 0;
  }
  .btn {
    appearance: none;
    border: 1px solid var(--color-border-primary, rgba(148, 163, 184, 0.25));
    background: transparent;
    color: var(--color-text-secondary, #cbd5e1);
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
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
  .btn.btn-close:hover {
    border-color: rgba(239, 68, 68, 0.5);
    background: rgba(239, 68, 68, 0.16);
    color: #f87171;
  }
  .btn:disabled { opacity: 0.55; cursor: wait; }

  .compact-done-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    color: #10b981;
  }
  .compact-done-text {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .bar-row {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
  }
  .bar-track {
    position: relative;
    flex: 1;
    height: 14px;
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
    font-size: 17px;
    font-weight: 800;
    min-width: 58px;
    text-align: right;
    color: #38bdf8;
  }
  .card.is-done .pct-value { color: #10b981; }

  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 6px;
    margin-bottom: 8px;
  }
  .metric-box {
    background: var(--color-background-primary, rgba(15, 23, 42, 0.45));
    border: 1px solid var(--color-border-primary, rgba(148, 163, 184, 0.14));
    border-radius: 8px;
    padding: 6px 8px;
    min-width: 0;
  }
  .metric-label {
    font-size: 10.5px;
    color: var(--color-text-secondary, #94a3b8);
    margin-bottom: 1px;
  }
  .metric-val {
    font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 13px;
    font-weight: 700;
    color: var(--color-text-primary, #f8fafc);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .metric-val.accent { color: #38bdf8; }
  .metric-val.done { color: #10b981; }
  .metric-val.warn { color: #f59e0b; }
  .metric-sub {
    font-size: 10.5px;
    color: var(--color-text-tertiary, #64748b);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .done-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 9px;
    margin-bottom: 8px;
    border-radius: 7px;
    background: rgba(16, 185, 129, 0.14);
    border: 1px solid rgba(16, 185, 129, 0.35);
    color: #10b981;
    font-size: 11.5px;
    font-weight: 600;
  }

  .current-note {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11.5px;
    color: var(--color-text-secondary, #cbd5e1);
    padding: 6px 9px;
    border-radius: 7px;
    background: var(--color-background-primary, rgba(15, 23, 42, 0.35));
    border-left: 3px solid #38bdf8;
    word-break: break-word;
  }
  .card.is-done .current-note { border-left-color: #10b981; }
  .stage-dots {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .mini-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.35);
  }
  .mini-dot.dot-done { background: #10b981; }
  .mini-dot.dot-active { background: #38bdf8; width: 7px; height: 7px; }
  .note-text {
    flex: 1;
    min-width: 0;
  }

  .stage-section {
    margin-top: 8px;
  }
  .stage-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .stage-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 7px;
    border-radius: 7px;
    border: 1px solid transparent;
  }
  .stage-item.active {
    background: rgba(56, 189, 248, 0.10);
    border-color: rgba(56, 189, 248, 0.28);
  }
  .stage-item.done { opacity: 0.85; }
  .stage-item.pending { opacity: 0.55; }
  .stage-badge {
    width: 18px;
    height: 18px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10.5px;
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

  .idle-card {
    background: var(--color-background-secondary, #162032);
    border: 1px dashed var(--color-border-primary, rgba(148, 163, 184, 0.28));
    border-radius: 12px;
    padding: 18px 16px;
    text-align: center;
  }
  .idle-title {
    font-size: 13.5px;
    font-weight: 700;
    margin-bottom: 6px;
  }
  .idle-note {
    font-size: 12px;
    color: var(--color-text-secondary, #94a3b8);
  }
  @media (max-width: 340px) {
    .metrics-grid { grid-template-columns: 1fr 1fr; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <div id="toolbar" class="toolbar">
      <div class="toolbar-badges">
        <span id="count-running" class="count-pill running">进行中 0</span>
        <span id="count-done" class="count-pill done">已完成 0</span>
      </div>
      <button id="btn-clear-done" class="btn" type="button">清空已完成</button>
    </div>

    <div id="idle-card" class="idle-card">
      <div class="idle-title">实时动态任务进度条</div>
      <div id="idle-note" class="idle-note">暂无进行中的任务 · 支持多任务并行分卡片展示</div>
    </div>

    <div id="cards-container" class="cards-container"></div>
  </div>
  <script>${jsCode}</script>
</body>
</html>`;

fs.writeFileSync(outHtml, html, "utf8");
console.log(`Built ${outHtml} (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KiB)`);
