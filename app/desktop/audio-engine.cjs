'use strict';
/**
 * 原生音频引擎接入层。
 *
 * 引擎本体是上游 Apache-2.0 项目的官方 Windows 预编译产物（许可与来源见
 * <resources>/audio-engine/licenses/），放在 <resources>/audio-engine/ 下：
 *
 *   anemone-audio-engine.dll    C++20 核心（FFmpeg 解码、WASAPI 共享/独占、ASIO、DSD/DoP、DSP）
 *   anemone_audio_node.node     N-API 桥接，函数直接返回 JSON 字符串
 *   anemone-asio-helper.exe     独立的 x64 ASIO 宿主（x86 变体给 32 位驱动用）
 *   libanemone-soxr.dll         SoX 重采样
 *   msvcp140 / vcruntime140*    MSVC 运行时
 *
 * 这里只做三件事：加载、按白名单转发调用、把 JSON 解析好交给渲染层。
 * 播放策略仍然留在这个进程之上，不塞进引擎层。
 *
 * ⚠️ 这份 N-API 模块在主进程里 require 会**永久挂起**（上游 2.0.2 原版同样如此），
 * 所以默认走 `utilityProcess` 承载：子进程卡死也不影响主进程，调用侧按超时降级。
 * 想回退到"直接 require"（例如拿到一版兼容的构建）传 mode: 'inline'。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

/** 允许渲染层调用的方法。其余一律拒绝，避免误触销毁类接口。 */
const ALLOWED = new Set([
  // 只读
  'EnumerateBackends', 'EnumerateDevices', 'GetEngineCapabilities',
  'GetPlaybackInfo', 'GetDspConfig', 'GetDspGraphStatus', 'GetDspPluginStatus',
  'GetMetadata', 'GetQueue', 'GetQueueState', 'GetUpcomingTrack',
  'GetSpectrumData', 'GetVisualizationData', 'GetConvolverInfo',
  'GetLastError', 'GetDiagnosticLog',
  // 输出配置
  'SetOutputBackend', 'SetOutputDevice', 'SetOutputConfig', 'SetVolume',
  // 传输控制
  'Play', 'Pause', 'Stop', 'Seek', 'SetPaused', 'SetPlaybackRate', 'SetPlayMode',
  // DSP / 均衡 / 分析
  'SetDspConfig', 'SetDspGraph', 'ApplyDspState', 'SetEqBands', 'SetEqPreset',
  'SetCrossfeedStrength', 'SetReplayGainMode', 'AnalyzeLoudness', 'AnalyzeBpm',
  'SetVisualizationDemand', 'LoadImpulseResponse', 'UnloadImpulseResponse',
  // 队列
  'LoadQueue', 'Next', 'Previous', 'SelectQueueIndex', 'AppendQueueItems',
]);

const ADDON_FILE = 'anemone_audio_node.node';
const READY_TIMEOUT_MS = 6000;
const CALL_TIMEOUT_MS = 5000;

function resolveEngineDir(hint) {
  const candidates = [
    hint,
    // 正常启动：process.resourcesPath 就是 <安装目录>\resources
    process.resourcesPath && path.join(process.resourcesPath, 'audio-engine'),
    // 直接用 electron.exe 跑 main.cjs 时，resourcesPath 指向 electron 自己的 resources；
    // 本文件在 <resources>\app\app\desktop 下，往上三层才是 <resources>。
    path.join(__dirname, '..', '..', '..', 'audio-engine'),
    // 开发树：<仓库>\resources\audio-engine
    path.join(__dirname, '..', '..', 'resources', 'audio-engine'),
    path.join(path.dirname(process.execPath), 'resources', 'audio-engine'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, ADDON_FILE))) return dir;
    } catch { /* 权限问题就当没有 */ }
  }
  return '';
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return value;
  if (text[0] !== '{' && text[0] !== '[') return value;
  try { return JSON.parse(text); } catch { return value; }
}

function withEngineDirOnPath(dir) {
  try {
    const parts = String(process.env.PATH || '').split(';').filter(Boolean);
    if (!parts.includes(dir)) process.env.PATH = `${dir};${process.env.PATH || ''}`;
  } catch { /* 改不了 PATH 就只能靠同目录加载 */ }
}

/* ── 进程内模式（兼容旧构建 / 测试用） ────────────────────────────────── */

function createInlineEngine(dir, log, state) {
  withEngineDirOnPath(dir);
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    state.addon = require(path.join(dir, ADDON_FILE));
    state.available = true;
    try {
      const caps = parseMaybeJson(state.addon.GetEngineCapabilities());
      state.version = String(caps?.version || '');
    } catch { /* 能力表拿不到不影响加载成功 */ }
    log.log?.('[audio-engine] 引擎已在主进程内加载', dir, state.version ? `v${state.version}` : '');
  } catch (error) {
    state.reason = `加载 ${ADDON_FILE} 失败：${error.message}`;
    log.warn?.('[audio-engine]', state.reason);
  }
}

/* ── utilityProcess 模式（默认） ──────────────────────────────────────── */

function createProcessEngine({ dir, hostPath, utilityProcess, log, state }) {
  let child = null;
  let seq = 0;
  let settled = false;
  const pending = new Map();
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });

  const fail = (reason) => {
    state.available = false;
    state.reason = reason;
    if (!settled) { settled = true; resolveReady(false); }
    for (const [id, reply] of pending) {
      pending.delete(id);
      reply({ id, ok: false, error: reason });
    }
  };

  try {
    // 宿主运行时：优先用随包带的 node.exe（引擎的 N-API 模块在 Electron 的 Node 里
    // 会直接崩掉，只有真正的 Node 运行时能加载），其次系统装好的 node，最后才退回
    // 以 ELECTRON_RUN_AS_NODE 跑自己（大概率不可用，但至少不会卡住界面）。
    const bundled = path.join(dir, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
    const useBundled = fs.existsSync(bundled);
    const runtime = useBundled ? bundled : (process.platform === 'win32' ? 'node.exe' : 'node');
    const env = { ...process.env };
    if (useBundled) {
      env.ELECTRON_RUN_AS_NODE = '';
      delete env.ELECTRON_RUN_AS_NODE;
    } else {
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    const execPath = useBundled ? runtime : (process.platform === 'win32' ? runtime : process.execPath);
    try {
      child = spawn(execPath, ['--no-warnings', hostPath, dir], {
        env,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        windowsHide: true,
      });
    } catch (spawnError) {
      // 系统里没有 node：最后退回自己当 Node 宿主
      child = spawn(process.execPath, ['--no-warnings', hostPath, dir], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        windowsHide: true,
      });
    }
  } catch (error) {
    fail(`无法启动引擎进程：${error.message}`);
    return null;
  }

  child.on('message', (message) => {
    if (!message) return;
    if (message.type === 'ready') {
      state.available = true;
      state.reason = '';
      state.version = String(message.version || '');
      if (!settled) { settled = true; resolveReady(true); }
      log.log?.('[audio-engine] 引擎进程已就绪', dir, state.version ? `v${state.version}` : '');
      return;
    }
    if (message.type === 'fatal') {
      fail(`引擎进程启动失败：${message.error || '未知原因'}`);
      return;
    }
    const reply = pending.get(message.id);
    if (reply) { pending.delete(message.id); reply(message); }
  });
  child.on('exit', (code) => {
    fail(`引擎进程已退出（code ${code}）`);
  });

  const timer = setTimeout(() => {
    if (!settled) fail(`引擎进程 ${Math.round(READY_TIMEOUT_MS / 1000)} 秒内没有响应`);
  }, READY_TIMEOUT_MS);
  timer.unref?.();

  const call = async (method, args = [], timeout = CALL_TIMEOUT_MS) => {
    await ready;
    if (!state.available || !child) return { ok: false, error: state.reason || '音频引擎不可用' };
    const id = ++seq;
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        pending.delete(id);
        fail(`${method} 超时（${Math.round(timeout / 1000)} 秒）`);
        resolve({ ok: false, error: state.reason });
      }, timeout);
      t.unref?.();
      pending.set(id, (message) => { clearTimeout(t); resolve(message); });
      try {
        child.send({ id, method, args });
      } catch (error) {
        clearTimeout(t);
        pending.delete(id);
        resolve({ ok: false, error: String(error?.message || error) });
      }
    });
  };

  return { call, dispose: () => { try { child?.kill(); } catch { /* 已经退出 */ } } };
}

/* ── 统一对外的 API ──────────────────────────────────────────────────── */

function buildApi(state, log, call) {
  const run = async (method, args = []) => {
    if (!ALLOWED.has(method)) return { ok: false, error: `接口未开放：${method}` };
    if (!state.available) return { ok: false, error: state.reason || '音频引擎不可用' };
    try {
      const reply = await call(method, args);
      if (!reply?.ok) {
        const detail = String(reply?.error || '调用失败');
        log.warn?.('[audio-engine]', method, 'failed:', detail.slice(0, 200));
        return { ok: false, error: detail };
      }
      return { ok: true, data: parseMaybeJson(reply.data) };
    } catch (error) {
      const detail = String(error?.message || error);
      log.warn?.('[audio-engine]', method, 'failed:', detail.slice(0, 200));
      return { ok: false, error: detail };
    }
  };

  return {
    state,
    available: () => state.available,
    reason: () => state.reason,
    run,

    /** 一次性取回界面需要的全部静态信息。 */
    async overview() {
      const [caps, backends, devices] = await Promise.all([
        run('GetEngineCapabilities'),
        run('EnumerateBackends'),
        run('EnumerateDevices'),
      ]);
      return {
        ok: caps.ok || backends.ok || devices.ok,
        available: state.available,
        reason: state.reason,
        dir: state.dir,
        version: state.version,
        capabilities: caps.data || null,
        backends: backends.data || [],
        devices: devices.data || [],
      };
    },

    async analysis() {
      const [playback, dsp] = await Promise.all([run('GetPlaybackInfo'), run('GetDspConfig')]);
      return { playback: playback.data || null, dsp: dsp.data || null };
    },
  };
}

/**
 * @param {object} options
 * @param {string} [options.engineDir] 显式指定引擎目录
 * @param {string} [options.hostPath] utilityProcess 宿主脚本路径
 * @param {object} [options.utilityProcess] electron 的 utilityProcess
 * @param {'process'|'inline'} [options.mode]
 * @param {Console} [options.log]
 */
function createAudioEngine({ engineDir, asioHelperDir, hostPath, utilityProcess, mode = 'process', log = console } = {}) {
  const dir = resolveEngineDir(engineDir);
  const state = { available: false, reason: '', dir, addon: null, version: '' };

  if (!dir) {
    state.reason = '没有找到 audio-engine 目录（anemone_audio_node.node 缺失）';
    return { ...buildApi(state, log, async () => ({ ok: false, error: state.reason })), state, dispose: () => {} };
  }

  if (mode === 'inline' || !utilityProcess || !hostPath) {
    createInlineEngine(dir, log, state);
    const syncCall = async (method, args) => {
      const fn = state.addon?.[method];
      if (typeof fn !== 'function') return { ok: false, error: `引擎没有 ${method} 接口` };
      try { return { ok: true, data: fn(...args) }; } catch (error) { return { ok: false, error: String(error?.message || error) }; }
    };
    return { ...buildApi(state, log, syncCall), state, dispose: () => {} };
  }

  const engine = createProcessEngine({ dir, hostPath, utilityProcess, log, state });
  const call = engine ? engine.call : async () => ({ ok: false, error: state.reason });
  return { ...buildApi(state, log, call), state, dispose: engine ? engine.dispose : () => {} };
}

module.exports = { createAudioEngine };
