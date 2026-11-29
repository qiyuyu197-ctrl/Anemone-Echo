// Minimal CDP screenshot driver: node tools/shot.mjs <url> <out.png> [waitSelector] [clickSelector] [waitMs] [w] [h]
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const [, , url = 'http://127.0.0.1:5290/', out = 'shot.png', waitSelector = '', clickSelector = '', waitMs = '2500', w = '1600', h = '900'] = process.argv;

const port = 9333;
const usableClick = clickSelector === '-' ? '' : clickSelector;
console.log('args', { url, out, waitSelector, clickSelector: usableClick, waitMs, w, h });const profile = `C:\\Users\\Qiyuyu\\.dsh\\shot-profile-${Date.now()}`;
const child = spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--disable-gpu',
  '--hide-scrollbars',
  '--use-gl=swiftshader',
  '--enable-unsafe-swiftshader',
  '--autoplay-policy=no-user-gesture-required',
  `--window-size=${w},${h}`,
  'about:blank',
], { stdio: 'ignore' });

async function getWs() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* retry */ }
    await delay(120);
  }
  throw new Error('no ws');
}

let id = 0;
function send(ws, method, params = {}) {
  return new Promise((resolve, reject) => {
    const msgId = ++id;
    const onMessage = (ev) => {
      const data = JSON.parse(ev.data);
      if (data.id !== msgId) return;
      ws.removeEventListener('message', onMessage);
      if (data.error) reject(new Error(JSON.stringify(data.error)));
      else resolve(data.result);
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });
}

const sleep = (ms) => delay(ms);

try {
  const wsUrl = await getWs();
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await send(ws, 'Page.enable');
  await send(ws, 'Runtime.enable');
  const consoleErrors = [];
  ws.addEventListener('message', (ev) => {
    const data = JSON.parse(ev.data);
    if (data.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(data.params.exceptionDetails?.exception?.description || data.params.exceptionDetails?.text || 'exception');
    }
    if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error') {
      consoleErrors.push(data.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
    }
  });
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: Number(w), height: Number(h), deviceScaleFactor: 1, mobile: false, screenWidth: Number(w), screenHeight: Number(h) });
  await send(ws, 'Page.navigate', { url });
  await sleep(1500);
  await send(ws, 'Emulation.setDeviceMetricsOverride', { width: Number(w), height: Number(h), deviceScaleFactor: 1, mobile: false, screenWidth: Number(w), screenHeight: Number(h) });
  await sleep(700);
  if (waitSelector) {
    for (let i = 0; i < 120; i += 1) {
      const r = await send(ws, 'Runtime.evaluate', { expression: `(() => { const el = document.querySelector(${JSON.stringify(waitSelector)}); if (!el) return 'missing'; if (el.hidden) return 'hidden'; const s = getComputedStyle(el); return s.display === 'none' || s.visibility === 'hidden' ? 'hidden' : 'ready'; })()`, returnByValue: true });
      if (r.result?.value === 'ready') break;
      await sleep(250);
    }
  }
  if (usableClick) {
    for (const sel of usableClick.split('>')) {
      await send(ws, 'Runtime.evaluate', { expression: `(() => { const el = document.querySelector(${JSON.stringify(sel.trim())}); if (!el) return 'no'; el.click(); return 'ok'; })()`, returnByValue: true });
      await sleep(900);
    }
  }
  await sleep(Number(waitMs) || 2500);
  if (process.env.SHOT_EVAL) {
    const r = await send(ws, 'Runtime.evaluate', { expression: process.env.SHOT_EVAL, returnByValue: true, awaitPromise: true });
    console.log('eval', JSON.stringify(r.result?.value));
  }
  const shot = await send(ws, 'Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  const dim = await send(ws, 'Runtime.evaluate', { expression: 'window.innerWidth + "x" + window.innerHeight', returnByValue: true });
  const state = await send(ws, 'Runtime.evaluate', { expression: `JSON.stringify({boot: document.querySelector('#boot')?.className, route: document.querySelector('#app')?.dataset.currentRoute, err: window.__lastError || null, memory: (() => { const t = window.__anemone?.memoryTheater; if (!t) return null; return { open: t.root && !t.root.hidden, idx: t.index, beats: t.chapter?.beats?.length, actor: Boolean(t.actor), ready: Boolean(t.actor?.ready), model: Boolean(t.actor?.model), artOpacity: t.nodes?.art?.style?.opacity || null, canvas: Boolean(t.nodes?.host?.querySelector('canvas')) }; })()})`, returnByValue: true });
  console.log('saved', out, state.result?.value, 'viewport', dim.result?.value);
  if (consoleErrors.length) console.log('console errors:\n' + consoleErrors.slice(0, 12).join('\n'));
  ws.close();
} catch (error) {
  console.error('shot failed', error);
  process.exitCode = 1;
} finally {
  child.kill();
}

