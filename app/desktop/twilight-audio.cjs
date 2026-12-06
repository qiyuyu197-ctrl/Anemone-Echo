'use strict';
/**
 * Twilight Audio Engine 接入层。
 *
 * 引擎本体是从 Twilight Echo（Apache-2.0）官方 Windows 构建里取出的预编译产物，
 * 放在 <resources>/audio-engine/ 下：
 *
 *   twilight-audio-engine.dll   C++20 核心（FFmpeg 解码、WASAPI 共享/独占、ASIO、DSD/DoP、DSP）
 *   twilight_audio_node.node    N-API 桥接，函数直接返回 JSON 字符串
 *   twilight-asio-helper.exe    独立的 x64 ASIO 宿主（x86 变体给 32 位驱动用）
 *   libtwilight-soxr.dll        SoX 重采样
 *   msvcp140 / vcruntime140*    MSVC 运行库
 *
 * 这里只做三件事：加载、按白名单转发调用、把 JSON 解析好交给渲染层。
 * 播放策略仍然留在这个进程之上，不塞进引擎层。
 */
const fs = require('node:fs');
const path = require('node:path');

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

let cached = null;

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
      if (fs.existsSync(path.join(dir, 'twilight_audio_node.node'))) return dir;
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

/**
 * @param {object} options
 * @param {string} [options.engineDir] 显式指定引擎目录
 * @param {string} [options.asioHelperDir]
 * @param {Console} [options.log]
 */
function createTwilightAudio({ engineDir, asioHelperDir, log = console } = {}) {
  const dir = resolveEngineDir(engineDir);
  const state = { available: false, reason: '', dir, addon: null, version: '' };

  if (!dir) {
    state.reason = '没有找到 audio-engine 目录（twilight_audio_node.node 缺失）';
    return { ...api(state, log), state };
  }

  // 依赖 DLL 与 .node 同目录：Windows 只会在"宿主 exe 目录 + PATH"里找，
  // 所以先把引擎目录塞进 PATH，再 require。
  try {
    const parts = String(process.env.PATH || '').split(';').filter(Boolean);
    if (!parts.includes(dir)) process.env.PATH = `${dir};${process.env.PATH || ''}`;
  } catch { /* 改不了 PATH 就只能靠同目录加载 */ }

  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    state.addon = require(path.join(dir, 'twilight_audio_node.node'));
    state.available = true;
    try {
      const caps = parseMaybeJson(state.addon.GetEngineCapabilities());
      state.version = String(caps?.version || '');
    } catch { /* 能力表拿不到不影响加载成功 */ }
    log.log?.('[twilight] 引擎已加载', dir, state.version ? `v${state.version}` : '');
  } catch (error) {
    state.reason = `加载 twilight_audio_node.node 失败：${error.message}`;
    log.warn?.('[twilight]', state.reason);
  }

  return { ...api(state, log), state };
}

function api(state, log) {
  const run = (method, args = []) => {
    if (!state.available || !state.addon) {
      return { ok: false, error: state.reason || '音频引擎不可用' };
    }
    if (!ALLOWED.has(method)) {
      return { ok: false, error: `接口未开放：${method}` };
    }
    const fn = state.addon[method];
    if (typeof fn !== 'function') {
      return { ok: false, error: `引擎没有 ${method} 接口` };
    }
    try {
      const raw = fn(...args);
      return { ok: true, data: parseMaybeJson(raw) };
    } catch (error) {
      // 引擎用 JSON 描述失败原因，这里尽量把原文带出去
      const detail = String(error?.message || error);
      log.warn?.('[twilight]', method, 'failed:', detail.slice(0, 200));
      return { ok: false, error: detail };
    }
  };

  return {
    available: () => state.available,
    reason: () => state.reason,
    run,

    /** 一次性取回界面需要的全部静态信息。 */
    overview() {
      const caps = run('GetEngineCapabilities');
      const backends = run('EnumerateBackends');
      const devices = run('EnumerateDevices');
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

    analysis() {
      return {
        playback: run('GetPlaybackInfo').data || null,
        dsp: run('GetDspConfig').data || null,
      };
    },
  };
}

module.exports = { createTwilightAudio };
