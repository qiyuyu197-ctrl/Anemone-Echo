#!/usr/bin/env node
'use strict';
/**
 * Dev launcher: uses the Electron binary already available on this machine
 * (or a normal `electron` package) without requiring a second Chromium install.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const local = path.join(__dirname, 'node_modules', 'electron', 'dist', 'electron.exe');
const cached = path.join(__dirname, '..', '..', '.cache', 'electron-path.txt');
const candidates = [process.env.ELECTRON_BIN, local];
try {
  candidates.push(fs.readFileSync(cached, 'utf8').trim());
} catch { /* no cache */ }

let binary = candidates.find((candidate) => candidate && fs.existsSync(candidate));
if (!binary) {
  try { binary = require('electron'); } catch { /* not installed */ }
}
if (!binary || !fs.existsSync(binary)) {
  console.error(`
  找不到 Electron。两种解决方法：

  1) 在这台机器上复用 LUCKY KOI 的 Electron：
     cmd /c mklink /J "app\\desktop\\node_modules" "D:\\lucky-koi\\app\\desktop\\node_modules"

  2) 或在 app\\desktop 中执行：
     npm install
  `);
  process.exit(1);
}
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(binary, [path.join(__dirname, 'main.cjs'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
  windowsHide: false,
});
child.on('exit', (code) => process.exit(code ?? 0));
