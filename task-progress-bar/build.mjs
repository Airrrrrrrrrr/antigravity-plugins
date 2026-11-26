import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const distDir = path.join(__dirname, "dist");
fs.mkdirSync(distDir, { recursive: true });

// 1. 打包单文件前端 UI (ui/dist/app.html -> dist/app.html)
execFileSync(process.execPath, [path.join(__dirname, "ui", "build.mjs")], {
  stdio: "inherit",
});
const uiDistHtml = path.join(__dirname, "ui", "dist", "app.html");
const portableHtml = path.join(distDir, "app.html");
fs.copyFileSync(uiDistHtml, portableHtml);

// 2. 打包单文件零依赖 MCP 服务端 (server.mjs -> dist/server.mjs)
const serverOut = path.join(distDir, "server.mjs");
await esbuild.build({
  entryPoints: [path.join(__dirname, "server.mjs")],
  outfile: serverOut,
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node18"],
  minify: false,
  banner: {
    js: [
      'import { createRequire as __createRequire } from "node:module";',
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
});

const serverSizeKb = (fs.statSync(serverOut).size / 1024).toFixed(1);
const htmlSizeKb = (fs.statSync(portableHtml).size / 1024).toFixed(1);
console.log(`Portable bundle ready:`);
console.log(`  - ${serverOut} (${serverSizeKb} KiB, zero node_modules needed)`);
console.log(`  - ${portableHtml} (${htmlSizeKb} KiB, self-contained HTML)`);
