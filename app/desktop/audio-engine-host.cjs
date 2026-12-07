'use strict';
/**
 * 音频引擎的宿主进程。
 *
 * 为什么不在主进程里 require：
 * 上游这份 N-API 模块在 Electron 主进程里会挂死/直接退出（上游原版同样如此）。
 * 所以引擎跑在独立进程里，主进程只通过消息代理调用，卡死或崩溃都不影响界面。
 *
 * 两种承载方式都支持：
 *   1. `ELECTRON_RUN_AS_NODE=1` 拉起同一个 exe（纯 Node 环境，实测引擎在这种宿主里正常）
 *      → 走 `process.send` / `process.on('message')`
 *   2. Electron 的 utilityProcess → 走 `process.parentPort`
 *
 * 协议（JSON）：
 *   子 → 父：{ type:'ready', version } / { type:'fatal', error }
 *            { id, ok:true, data } / { id, ok:false, error }
 *   父 → 子：{ id, method, args }
 * 方法白名单在父进程的 audio-engine.cjs 里，这里不承载播放策略。
 */
const fs = require('node:fs');
const path = require('node:path');

const logFile = path.join(process.env.TEMP || '.', 'anemone-audio-host.log');
const logLine = (line) => {
  try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`); } catch { /* 日志失败不影响引擎 */ }
};

// 统一的收发口：Node IPC 或 utilityProcess parentPort
let transport = null;
if (process.parentPort) {
  transport = {
    post: (message) => { try { process.parentPort.postMessage(message); } catch { /* 父进程已退出 */ } },
    on: (handler) => process.parentPort.on('message', (event) => handler(event?.data ?? event)),
    kind: 'utilityProcess',
  };
} else if (typeof process.send === 'function') {
  transport = {
    post: (message) => { try { process.send(message); } catch { /* 父进程已退出 */ } },
    on: (handler) => process.on('message', handler),
    kind: 'node-ipc',
  };
}

if (!transport) {
  logLine('没有可用的 IPC 通道（既不是 utilityProcess 也没有 process.send）');
  process.exit(1);
}

const engineDir = process.argv[2] || '';
const addonFile = path.join(engineDir, 'anemone_audio_node.node');
logLine(`start kind=${transport.kind} dir=${engineDir}`);
process.on('uncaughtException', (error) => logLine(`uncaught ${error && (error.stack || error.message || error)}`));

try {
  // 引擎的依赖 DLL 与 .node 同目录：Windows 只在"宿主 exe 目录 + PATH"里找，
  // 所以先把引擎目录塞进 PATH 再 require。
  const parts = String(process.env.PATH || '').split(';').filter(Boolean);
  if (engineDir && !parts.includes(engineDir)) {
    process.env.PATH = `${engineDir};${process.env.PATH || ''}`;
  }
  logLine('before require');
  const addon = require(addonFile);
  logLine('after require');
  let version = '';
  try {
    const raw = addon.GetEngineCapabilities?.();
    if (typeof raw === 'string' && raw.trim().startsWith('{')) {
      version = String((JSON.parse(raw) || {}).version || '');
    }
  } catch { /* 版本号拿不到不影响可用性 */ }
  transport.post({ type: 'ready', version });
  logLine(`ready version=${version || '?'}`);
  transport.on((message) => {
    if (!message || !message.method) return;
    const fn = addon[message.method];
    if (typeof fn !== 'function') {
      transport.post({ id: message.id, ok: false, error: `引擎没有 ${message.method} 接口` });
      return;
    }
    try {
      const args = Array.isArray(message.args) ? message.args : [];
      transport.post({ id: message.id, ok: true, data: fn(...args) });
    } catch (error) {
      transport.post({ id: message.id, ok: false, error: String(error?.message || error).slice(0, 400) });
    }
  });
} catch (error) {
  logLine(`fatal ${error && (error.stack || error.message || error)}`);
  transport.post({ type: 'fatal', error: String(error?.message || error) });
}
