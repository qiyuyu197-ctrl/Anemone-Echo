import { forwardAbort } from './forward-abort.mjs';
/**
 * server-lib/pet-voice.mjs — Memento 桌宠的角色克隆语音
 * ------------------------------------------------------------------
 * 角色克隆声线：本机 GPT-SoVITS / SakuraTTS 的 POST /tts。
 *   · 只接受回环地址；参考音频和转写来自 Memento 资源；
 *   · 127.0.0.1:9880 没在监听时，如果本机装了白羽的 SakuraTTS 运行时
 *     （D:\Shiroha-Portable-1.3.6\tts\Shiroha\runtime-data\v1），会自动把它启动起来；
 *   · 没有可用的引擎时 AI 回复不发声，点击角色仍播放本地原声。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { normalizeSpeechWav, wavDurationMs } from './wav-tools.mjs';

const CONFIG_FILE = 'pet-voice.json';
const CACHE_MAX_FILES = 120;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const CONFIG_KEYS = new Set(['url', 'engineDir']);
const DEFAULT_TTS_URL = 'http://127.0.0.1:9880';
const DEFAULT_ENGINE_PORT = 9880;
const ENGINE_START_TIMEOUT = 180_000;
const ENGINE_POLL_MS = 800;
const DEFAULT_VOICE_SEED = 100002;
// 语速由桌宠前端按 delivery.rate 用 playbackRate 控制；服务端只负责语气参考和句间停顿。
const VOICE_PARAMS = {
  top_k: 5,
  top_p: 1,
  temperature: 0.6,
  repetition_penalty: 1.35,
  // SakuraTTS 的原生后端不支持 speed_factor != 1（会返回 400 unsupported_feature）。
  speed_factor: 1,
  text_split_method: 'cut5',
};
// 采样步数按引擎给：v5turbo 是为 4 步蒸馏的（仓库默认也是 4），
// 强行给 32 步只是多烧 3 倍算力，音色并不会更好；v2ProPlus 才需要 32 步。
const SAMPLE_STEPS = { v5: 4, sakura: 32 };
// 语速由桌宠前端按 delivery.rate 和用户偏好用 playbackRate 做很小的修正；
// 服务端只负责语气参考和句间停顿。
// 服务端只负责语气参考和句间停顿，speed 仅作为状态与日志里的实际请求值。
const VOICE_SPEED_MIN = 0.6;
const VOICE_SPEED_MAX = 2.2;
const VOICE_SPEED_DEFAULT = 1.5;
// 句间停顿：柔软 / 认真的句子留得长一点，日常 0.20 秒；模型合成本身偶尔
// 会插入 1~2 秒死寂，wav-tools 会把它们压回这个尺度。
const FRAGMENT_INTERVAL_MIN = 0.12;
const FRAGMENT_INTERVAL_MAX = 0.32;
const DEFAULT_FRAGMENT_INTERVAL = 0.2;
// 合成音频里「过长停顿」的目标长度：跟着情绪走，软/认真留白，开心/傲娇紧凑。
const MOOD_GAP_TARGET = { neutral: 300, happy: 240, soft: 420, tsun: 250, serious: 400 };
// 不同参考音的咬字快慢差很多：GPT-SoVITS 官方把语速交给 speed_factor（模型 decode 阶段），
// 但本机 SakuraTTS 原生后端没实现 speed_factor。播放端再做 time-stretch 会有明显电音，
// 所以这里只在合成结果慢到不能用时换回她的平静问候；正常句子保持引擎原速。
// 低于 4.0 字/秒（30 字要念 7.5 秒以上）就认为这条参考不适合用。
const PATHOLOGICAL_CPS = 4.0;
const MOOD_ALIASES = {
  neutral: 'neutral',
  calm: 'neutral',
  default: 'neutral',
  relaxed: 'neutral',
  happy: 'happy',
  excited: 'happy',
  joy: 'happy',
  cheerful: 'happy',
  glad: 'happy',
  proud: 'happy',
  soft: 'soft',
  sad: 'soft',
  gentle: 'soft',
  lonely: 'soft',
  worried: 'soft',
  tender: 'soft',
  sleepy: 'soft',
  tired: 'soft',
  tsun: 'tsun',
  tsundere: 'tsun',
  shy: 'tsun',
  pout: 'tsun',
  embarrassed: 'tsun',
  bashful: 'tsun',
  serious: 'serious',
  angry: 'serious',
  determined: 'serious',
  firm: 'serious',
  solemn: 'serious',
  平静: 'neutral',
  日常: 'neutral',
  开心: 'happy',
  高兴: 'happy',
  柔软: 'soft',
  难过: 'soft',
  温柔: 'soft',
  傲娇: 'tsun',
  害羞: 'tsun',
  认真: 'serious',
  严肃: 'serious',
};
// 没有对应情绪的参考时的回退顺序：傲娇借用开心的能量，认真和柔软不串色。
const MOOD_REFERENCE_FALLBACKS = {
  neutral: ['neutral'],
  happy: ['happy', 'neutral'],
  soft: ['soft', 'neutral'],
  tsun: ['tsun', 'happy', 'neutral'],
  serious: ['serious', 'neutral'],
};

function clampSpeed(value) {
  const speed = Number(value);
  if (!Number.isFinite(speed)) return VOICE_SPEED_DEFAULT;
  return Math.min(VOICE_SPEED_MAX, Math.max(VOICE_SPEED_MIN, Math.round(speed * 100) / 100));
}

function clampInterval(value) {
  const interval = Number(value);
  if (!Number.isFinite(interval)) return DEFAULT_FRAGMENT_INTERVAL;
  return Math.min(
    FRAGMENT_INTERVAL_MAX,
    Math.max(FRAGMENT_INTERVAL_MIN, Math.round(interval * 100) / 100),
  );
}

function normalizeMood(value) {
  return MOOD_ALIASES[String(value || '').toLowerCase()] || 'neutral';
}

function gapTargets(mood) {
  const targetGapMs = MOOD_GAP_TARGET[normalizeMood(mood)] ?? MOOD_GAP_TARGET.neutral;
  return { targetGapMs, maxGapMs: Math.min(750, targetGapMs + 260) };
}

function textLength(value) {
  return [...String(value || '').trim()].length;
}

/** 合成结果的实际语速：字数 / 整理过停顿后的总时长；只用于识别慢到不可用的参考。 */
function charsPerSecond(text, buffer) {
  const durationMs = wavDurationMs(buffer);
  if (!durationMs) return 0;
  return textLength(text) / (durationMs / 1000);
}

function referenceKey(reference) {
  if (!reference) return '';
  return `${reference.audioPath || reference.audio || ''}|${reference.prompt || ''}`;
}

/** 参考字幕密度：音轨 9.6 秒却配了整句字幕时，这个值会高到 8~9。 */
function referenceDensity(reference) {
  const seconds = Number(reference?.seconds) || 0;
  const chars = textLength(reference?.prompt);
  if (!seconds || !chars) return 0;
  return chars / seconds;
}
const ENGINE_CANDIDATES = (() => {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const shiroha = (root) => path.join(root, 'tts', 'Shiroha', 'runtime-data', 'v1');
  const list = [
    process.env.KOI_TTS_ENGINE_DIR,
    'D:\\Shiroha-Portable-1.3.6\\tts\\Shiroha\\runtime-data\\v1',
    'D:\\SakuraTTS',
    path.join(os.homedir(), 'SakuraTTS'),
    path.join(os.homedir(), 'Shiroha-Portable-1.3.6', 'tts', 'Shiroha', 'runtime-data', 'v1'),
    // 常见安装位置：绿色包被挪到用户目录 / Program Files / 程序自己的 tts 子目录。
    path.join(localAppData, 'Programs', 'SakuraTTS'),
    path.join(localAppData, 'SakuraTTS'),
    path.join(localAppData, 'Programs', 'Shiroha-Portable-1.3.6', 'tts', 'Shiroha', 'runtime-data', 'v1'),
    path.join(programFiles, 'SakuraTTS'),
    path.join(path.dirname(process.execPath), 'tts', 'SakuraTTS'),
    path.join(path.dirname(process.execPath), 'SakuraTTS'),
    path.resolve(process.cwd(), 'SakuraTTS'),
  ];
  // 用户把整合包放在别的盘符时，逐盘检查两个最常见的根目录名。
  for (const letter of ['C', 'D', 'E', 'F', 'G', 'H']) {
    list.push(`${letter}:\\SakuraTTS`);
    list.push(shiroha(`${letter}:\\Shiroha-Portable-1.3.6`));
  }
  return list.filter(Boolean);
})();

/** Anemone 自己微调的 GPT-SoVITS v5 仓库（优先于通用整合包）。 */
const ANEMONE_ENGINE_CANDIDATES = (() => {
  const list = [
    process.env.ANEMONE_TTS_ENGINE_DIR,
    'D:\\GPT-SoVITS',
    path.join(os.homedir(), 'GPT-SoVITS'),
    path.join(path.dirname(process.execPath), 'GPT-SoVITS'),
    path.resolve(process.cwd(), 'GPT-SoVITS'),
  ];
  for (const letter of ['C', 'D', 'E', 'F', 'G', 'H']) {
    list.push(`${letter}:\\GPT-SoVITS`);
    list.push(`${letter}:\\AnemoneTTS`);
  }
  return list.filter(Boolean);
})();

/** 在引擎目录里找它能用的 Python：打包版、venv、conda 环境、系统 PATH 都认。 */
function pythonIn(dir) {
  // 允许在引擎目录里放一个 engine-python.txt，写明用哪个解释器（便携环境常见做法）。
  try {
    const hint = path.join(dir, 'engine-python.txt');
    if (fs.existsSync(hint)) {
      const value = fs.readFileSync(hint, 'utf8').split(/\r?\n/)[0].trim();
      if (value && fs.existsSync(value)) return value;
    }
  } catch { /* 提示文件坏了就当没有 */ }
  const candidates = [
    path.join(dir, 'env', 'python.exe'),
    path.join(dir, 'venv', 'Scripts', 'python.exe'),
    path.join(dir, '.venv', 'Scripts', 'python.exe'),
    path.join(dir, 'runtime', 'main', 'python.exe'),
    path.join(dir, 'python.exe'),
    path.join(dir, 'runtime', 'python.exe'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

/** PATH 上的 python 只有真的装了 torch 才算——不然起了也跑不动。
 *  This used to block the main process for up to 15 s during startup; the
 *  check is now asynchronous and caches the promise per interpreter. */
const pythonCheck = new Map();
function pythonHasTorch(exe) {
  if (!exe) return Promise.resolve(false);
  if (pythonCheck.has(exe)) return pythonCheck.get(exe);
  const promise = new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, ['-c', 'import torch'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      resolve(false);
    }, 15_000);
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
  pythonCheck.set(exe, promise);
  return promise;
}

/** PATH 上的 python（别的地方装过 GPT-SoVITS 时也能用）。 */
function pythonOnPath() {
  const exts = ['', '.exe'];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `python${ext}`);
      try {
        if (path.basename(candidate).startsWith('python') && fs.statSync(candidate).isFile()) return candidate;
      } catch { /* 继续找 */ }
    }
  }
  return '';
}

/**
 * 找到本机可用的语音引擎。
 * 顺序：用户手动指定的目录（pet-voice.json 的 engineDir）→ Anemone 的 GPT-SoVITS
 * 仓库 → SakuraTTS 整合包。找不到就返回 null，界面会用她的原声台词而不是报错。
 */
async function findEngine(configuredDir = '') {
  const explicit = String(configuredDir || '').trim();
  if (explicit) {
    let dir;
    try { dir = path.resolve(explicit); } catch { dir = ''; }
    if (dir) {
      const python = pythonIn(dir) || (await pythonHasTorch(pythonOnPath()) ? pythonOnPath() : '');
      if (fs.existsSync(path.join(dir, 'anemone_serve.py')) && fs.existsSync(path.join(dir, 'api_v2.py')) && python) {
        return { dir, python, launcher: path.join(dir, 'anemone_serve.py'), kind: 'gpt-sovits' };
      }
      for (const candidate of [dir, path.join(dir, 'v1')]) {
        const launcher = path.join(candidate, 'launcher.py');
        const pythonSakura = path.join(candidate, 'runtime', 'main', 'python.exe');
        if (fs.existsSync(pythonSakura) && fs.existsSync(launcher)) {
          return { dir: candidate, python: pythonSakura, launcher, kind: 'sakura' };
        }
      }
    }
  }
  // 优先用 Anemone 自己微调的 GPT-SoVITS v5：装个完整的仓库比整合包更值得信任，
  // 而且它自带 `anemone_serve.py`，会把最新一版权重直接喂给 api_v2.py。
  const pathPython = pythonOnPath();
  for (const root of ANEMONE_ENGINE_CANDIDATES) {
    let dir;
    try { dir = path.resolve(String(root)); } catch { continue; }
    const serve = path.join(dir, 'anemone_serve.py');
    const api = path.join(dir, 'api_v2.py');
    // 仓库自带的解释器可以直接信；系统 PATH 上的必须真的能 import torch。
    const exe = pythonIn(dir) || (await pythonHasTorch(pathPython) ? pathPython : '');
    if (fs.existsSync(serve) && fs.existsSync(api) && exe) {
      return { dir, python: exe, launcher: serve, kind: 'gpt-sovits' };
    }
  }
  for (const raw of ENGINE_CANDIDATES) {
    let dir;
    try { dir = path.resolve(String(raw)); } catch { continue; }
    for (const candidate of [dir, path.join(dir, 'v1')]) {
      const python = path.join(candidate, 'runtime', 'main', 'python.exe');
      const launcher = path.join(candidate, 'launcher.py');
      const config = path.join(candidate, 'configs', 'tts_infer.yaml');
      if (fs.existsSync(python) && fs.existsSync(launcher) && fs.existsSync(config)) {
        return { dir: candidate, python, launcher, kind: 'sakura' };
      }
    }
  }
  return null;
}

function loopbackTarget(raw) {
  try {
    const url = new URL(String(raw || ''));
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    const host = url.hostname === '[::1]' ? '::1' : url.hostname;
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return null;
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return { host, port };
  } catch {
    return null;
  }
}

function waitForPort(host, port, timeout = ENGINE_START_TIMEOUT) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host, port });
      let settled = false;
      const done = (ok, error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (ok) {
          resolve();
        } else if (Date.now() - started > timeout) {
          reject(new Error(`语音引擎 ${Math.round(timeout / 1000)} 秒内没有开始监听 ${host}:${port}`));
        } else {
          setTimeout(attempt, ENGINE_POLL_MS);
        }
      };
      socket.setTimeout(900);
      socket.once('connect', () => done(true));
      socket.once('error', (error) => done(false, error));
      socket.once('timeout', () => done(false, new Error('timeout')));
    };
    attempt();
  });
}

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function cleanText(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function localTtsUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  if (!value) return '';
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('TTS 地址只支持 http/https');
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
    throw new Error('TTS 地址只能指向本机回环地址（127.0.0.1 / localhost）');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('TTS 地址不能包含登录信息、查询参数或片段');
  return url.href.replace(/\/+$/, '');
}

export function createPetVoice({ dataDir, publicDir = '', log = () => {} }) {
  const configPath = path.join(dataDir, CONFIG_FILE);
  const cacheDir = path.join(dataDir, 'pet-voice-cache');
  let chain = Promise.resolve();
  let probe = { at: 0, url: '', ok: false, error: '', status: 0 };
  let engine = { child: null, startPromise: null, error: '' };
  let detectPromise = null;
  let voiceProfiles = null;
  // 某些情绪参考是「9.6 秒裁切 + 整句字幕」，合成出来慢到没法用；这次进程里记住，
  // 之后遇到同一个参考直接改用她的平静问候，不再多花一次合成时间。
  const badReferences = new Set();
  let last = { at: 0, cached: false, ms: 0, chars: 0 };
  let cacheStat = { at: 0, files: 0, bytes: 0 };
  const initial = loadInitialConfig();
  let config = initial.config;
  if (initial.changed) saveConfig();

  function loadInitialConfig() {
    let raw = {};
    let existed = false;
    try {
      raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      existed = Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
      if (!existed) raw = {};
    } catch {
      raw = {};
    }
    let changed = !existed;
    const fillEmpty = (key, value) => {
      if (value && !String(raw[key] ?? '').trim()) {
        raw[key] = value;
        changed = true;
      }
    };
    fillEmpty('url', DEFAULT_TTS_URL);
    return { config: normalizeConfig(raw), changed };
  }

  function normalizeConfig(raw = {}) {
    let url = '';
    try { url = localTtsUrl(raw.url); } catch { /* 损坏的旧配置由 configure 重新校验 */ }
    return {
      url,
      engineDir: String(raw.engineDir || '').trim().slice(0, 320),
    };
  }

  function saveConfig() {
    fs.mkdirSync(dataDir, { recursive: true });
    const temp = `${configPath}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, configPath);
  }

  /**
   * 没配引擎目录时自动找一次并写进 pet-voice.json：
   * 换台机器只要引擎装在常见位置，装好就能用，不用手动填路径。
   */
  function autodetectEngine() {
    if (config.engineDir) return Promise.resolve(config.engineDir);
    if (!detectPromise) {
      detectPromise = (async () => {
        const info = await findEngine('');
        if (!info) return '';
        const previous = config;
        config = { ...config, engineDir: info.dir };
        try {
          saveConfig();
        } catch {
          config = previous;
          return '';
        }
        log('info', '自动识别到语音引擎', { dir: info.dir, kind: info.kind || 'sakura' });
        return info.dir;
      })().finally(() => { detectPromise = null; });
    }
    return detectPromise;
  }

  function configure(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('配置格式不正确');
    }
    for (const key of Object.keys(patch)) {
      if (!CONFIG_KEYS.has(key)) throw new Error(`未知的 TTS 配置项：${key}`);
    }
    const next = normalizeConfig({ ...config, ...patch });
    if (Object.prototype.hasOwnProperty.call(patch, 'url')) {
      next.url = localTtsUrl(patch.url);
    }
    config = next;
    saveConfig();
    probe = { at: 0, url: '', ok: false, error: '', status: 0 };
    return publicConfig();
  }

  function publicConfig() {
    return {
      url: config.url,
      engineDir: config.engineDir,
    };
  }

  async function probeUrl({ force = false } = {}) {
    if (!config.url) {
      probe = { at: Date.now(), url: '', ok: false, error: '还没有配置 GPT-SoVITS 地址', status: 0 };
      return probe;
    }
    const { url } = config;
    const now = Date.now();
    if (!force && probe.url === url && now - probe.at < 15_000) return probe;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2200);
    try {
      const response = await fetch(url, { redirect: 'error', signal: controller.signal });
      try { await response.body?.cancel(); } catch { /* 不读正文 */ }
      // GPT-SoVITS 不同发行版根路径的返回不一：只要 TCP/HTTP 服务有响应，
      // 后续 /tts 失败会给出更具体的错误。404 也说明服务确实在监听。
      probe = {
        at: now,
        url,
        ok: true,
        error: '',
        status: response.status,
      };
    } catch (err) {
      const message = err?.name === 'AbortError' ? '连接 GPT-SoVITS 超时' : String(err?.message || err);
      probe = {
        at: now,
        url,
        ok: false,
        error: /fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(message)
          ? `连不上本机 GPT-SoVITS（${config.url}）：先启动它，或在设置里改地址`
          : message.slice(0, 180),
        status: 0,
      };
    } finally {
      clearTimeout(timer);
    }
    return probe;
  }

  function cacheSize() {
    const now = Date.now();
    if (now - cacheStat.at < 12_000) return cacheStat;
    let files = 0;
    let bytes = 0;
    try {
      for (const name of fs.readdirSync(cacheDir)) {
        if (!name.endsWith('.wav')) continue;
        try {
          const stat = fs.statSync(path.join(cacheDir, name));
          if (!stat.isFile()) continue;
          files += 1;
          bytes += stat.size;
        } catch { /* 缓存可能正在被替换 */ }
      }
    } catch { /* 目录还没建 */ }
    cacheStat = { at: now, files, bytes };
    return cacheStat;
  }

  function pruneCache() {
    let names = [];
    try { names = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.wav')); } catch { return; }
    const entries = [];
    let bytes = 0;
    for (const name of names) {
      const file = path.join(cacheDir, name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) continue;
        entries.push({ file, size: stat.size, at: stat.mtimeMs });
        bytes += stat.size;
      } catch { /* noop */ }
    }
    if (entries.length <= CACHE_MAX_FILES && bytes <= CACHE_MAX_BYTES) return;
    entries.sort((a, b) => a.at - b.at);
    while (entries.length && (entries.length > CACHE_MAX_FILES || bytes > CACHE_MAX_BYTES)) {
      const entry = entries.shift();
      try {
        fs.unlinkSync(entry.file);
        bytes -= entry.size;
      } catch { /* noop */ }
    }
    cacheStat = { at: 0, files: 0, bytes: 0 };
  }

  function loadVoiceProfiles() {
    if (voiceProfiles) return voiceProfiles;
    voiceProfiles = {};
    if (!publicDir) return voiceProfiles;
    try {
      const file = path.join(publicDir, 'assets', 'memento', 'personas', 'voices.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data?.characters && typeof data.characters === 'object') {
        voiceProfiles = data.characters;
      }
    } catch { /* 没有角色语音档案时回退到全局参考音频 */ }
    return voiceProfiles;
  }

  function resolveReference(ref) {
    if (!ref?.audio || !ref?.prompt) return null;
    const audioPath = path.join(publicDir, 'assets', 'memento', ref.audio);
    try {
      const stat = fs.statSync(audioPath);
      if (!stat.isFile() || stat.size < 1000) return null;
      return {
        ...ref,
        audioPath,
        audioSize: stat.size,
        audioMtime: stat.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  /** 每个角色的参考音频 + 官方日文字幕；refs 里是不同情绪的另一条台词。 */
  function profileFor(characterId) {
    const id = String(characterId || '').trim().toUpperCase();
    if (!/^CHR_\d{6}$/.test(id)) return null;
    const profile = loadVoiceProfiles()[id];
    if (!profile?.audio || !profile?.prompt) return null;
    const baseRef = resolveReference(profile);
    if (!baseRef) return null;
    const refs = {};
    for (const [mood, ref] of Object.entries(profile.refs || {})) {
      const resolved = resolveReference(ref);
      if (resolved) refs[mood] = { ...resolved, mood };
    }
    if (!refs.neutral) refs.neutral = { ...baseRef, mood: 'neutral' };
    return {
      ...profile,
      ...baseRef,
      characterId: id,
      baseRef: { ...baseRef, mood: 'neutral' },
      refs,
    };
  }

  function chooseReference(profile, mood) {
    if (!profile) return null;
    const key = normalizeMood(mood);
    // 有同情绪参考就用；没有就按「近邻」回退，而不是一律回到最亮的登录问候。
    const order = MOOD_REFERENCE_FALLBACKS[key] || [key, 'neutral'];
    for (const candidate of order) {
      if (profile.refs?.[candidate]) return profile.refs[candidate];
    }
    return profile.baseRef || null;
  }

  /** 缓存里也要带上引擎身份：同一句用 v2Pro 和 v5 合成是不同的音频。 */
  let engineTagCache = '';
  async function engineTag() {
    if (engineTagCache) return engineTagCache;
    const info = await findEngine(config.engineDir || await autodetectEngine());
    if (!info) return (engineTagCache = 'none');
    if (info.kind === 'gpt-sovits') {
      // v5 走底座 SoVITS + 微调 GPT，用 GPT 权重名区分不同训练批次。
      try {
        const gpt = path.join(info.dir, 'GPT_weights');
        const files = fs.readdirSync(gpt).filter((name) => /\.ckpt$/i.test(name));
        const newest = files
          .map((name) => ({ name, at: fs.statSync(path.join(gpt, name)).mtimeMs }))
          .sort((a, b) => b.at - a.at)[0];
        engineTagCache = newest ? `v5:${newest.name}` : 'v5';
      } catch {
        engineTagCache = 'v5';
      }
      return engineTagCache;
    }
    return (engineTagCache = `sakura:${info.dir}`);
  }

  /** 当前引擎该用多少采样步。 */
  async function sampleSteps() {
    const info = await findEngine(config.engineDir || await autodetectEngine());
    return info?.kind === 'gpt-sovits' ? SAMPLE_STEPS.v5 : SAMPLE_STEPS.sakura;
  }

  async function cacheFile(text, profile, reference = null, fragmentInterval = DEFAULT_FRAGMENT_INTERVAL, mood = 'neutral') {
    let refStamp = '';
    let prompt = '';
    let promptLang = 'ja';
    let textLang = 'ja';
    if (profile) {
      const ref = reference || profile.baseRef || profile;
      refStamp = `${ref.audioPath || profile.audioPath}|${ref.audioSize || profile.audioSize}|${ref.audioMtime || profile.audioMtime}`;
      prompt = ref.prompt || profile.prompt;
      promptLang = ref.lang || profile.lang || 'ja';
      textLang = ref.lang || profile.lang || 'ja';
    }
    const key = sha1(JSON.stringify({
      // 6：引擎从 v2ProPlus 换成 GPT-SoVITS v5，旧缓存不能再用。
      version: 6,
      engine: await engineTag(),
      ref: refStamp,
      prompt,
      promptLang,
      textLang,
      text,
      params: { ...VOICE_PARAMS, sample_steps: await sampleSteps(), fragment_interval: fragmentInterval },
      mood: reference?.mood || 'neutral',
      seed: profile?.seed ?? DEFAULT_VOICE_SEED,
      trim: gapTargets(mood),
    }));
    return path.join(cacheDir, `${key.slice(0, 36)}.wav`);
  }

  async function engineStatus() {
    // 状态查询是最早发生的入口：没配目录就顺手自动识别并保存。
    await autodetectEngine();
    const info = await findEngine(config.engineDir);
    const target = loopbackTarget(config.url);
    if (config.url && (!probe.at || probe.url !== config.url || (!probe.ok && Date.now() - probe.at > 25_000))) {
      void probeUrl().catch(() => {});
    }
    const running = Boolean(config.url && probe.ok && probe.url === config.url);
    return {
      found: Boolean(info),
      kind: info?.kind || '',
      dir: info?.dir || '',
      running,
      port: target?.port || 0,
      canStart: Boolean(info) && !running && !engine.startPromise
        && target?.port === DEFAULT_ENGINE_PORT,
      starting: Boolean(engine.startPromise),
      error: engine.error || '',
      // 没引擎时界面要能说清楚：原声台词照常，只是没有实时合成。
      hint: info
        ? ''
        : '没检测到本机语音引擎。点击角色仍会播放她的原声台词；想让她用自己的声音读任意文字，需要在「语音」里指定 GPT-SoVITS 目录。',
    };
  }

  async function startEngine() {
    if (!config.url) throw new Error('还没有配置本机 TTS 地址');
    const { url } = config;
    const target = loopbackTarget(url);
    if (!target) throw new Error('TTS 地址只能指向本机回环地址');
    if (target.port !== DEFAULT_ENGINE_PORT) {
      throw new Error(`本机语音引擎默认监听 ${DEFAULT_ENGINE_PORT}；请把地址改成 http://127.0.0.1:${DEFAULT_ENGINE_PORT}`);
    }
    if (engine.startPromise) return engine.startPromise;
    const current = await probeUrl({ force: true });
    if (engine.startPromise) return engine.startPromise;
    if (url !== config.url) throw new Error('语音地址已修改，请重试。');
    if (current.ok) return await engineStatus();
    const info = await findEngine(config.engineDir || await autodetectEngine());
    if (!info) {
      const error = new Error('没有找到本机语音引擎（GPT-SoVITS 或 SakuraTTS）');
      engine.error = error.message;
      throw error;
    }
    engine.error = '';
    engine.startPromise = (async () => {
      log('info', '启动本机语音引擎', { dir: info.dir, kind: info.kind || 'sakura' });
      let child;
      try {
        if (info.kind === 'gpt-sovits') {
          // 完整仓库：anemone_serve.py 自己挑最新权重再交给 api_v2.py。
          // 这里不能用 -I（隔离模式会丢掉 PYTHONPATH 和第三方包）。
          child = spawn(
            info.python,
            ['-X', 'utf8', '-B', '-u', info.launcher],
            { cwd: info.dir, windowsHide: true, stdio: 'ignore' },
          );
        } else {
          child = spawn(
            info.python,
            ['-I', '-X', 'utf8', '-B', '-u', info.launcher, 'serve'],
            { cwd: info.dir, windowsHide: true, stdio: 'ignore' },
          );
        }
      } catch (error) {
        throw new Error(`无法启动本机语音引擎：${error?.message || error}`);
      }
      engine.child = child;
      child.once('error', (error) => {
        engine.error = String(error?.message || error).slice(0, 200);
      });
      child.once('exit', (code) => {
        if (engine.child === child) engine.child = null;
        if (code && !engine.startPromise) engine.error = `语音引擎已退出（${code}）`;
      });
      try {
        // v5 第一次要加载 600MB 级 SoVITS 权重，启动比整合包慢，给足时间。
        await waitForPort(target.host, target.port, info.kind === 'gpt-sovits' ? 300_000 : ENGINE_START_TIMEOUT);
        if (url !== config.url) throw new Error('语音地址已修改，请重试。');
        const ready = await probeUrl({ force: true });
        if (!ready.ok) throw new Error(ready.error || '语音引擎启动了但没有响应');
        log('info', '本机语音引擎已就绪', { port: target.port });
        return await engineStatus();
      } catch (error) {
        engine.error = String(error?.message || error).slice(0, 220);
        throw error;
      } finally {
        engine.startPromise = null;
      }
    })();
    return engine.startPromise;
  }

  async function stopEngine() {
    const child = engine.child;
    engine.child = null;
    if (child && child.pid) {
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {
        try { child.kill(); } catch { /* noop */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
    probe = { at: 0, url: '', ok: false, error: '', status: 0 };
    return await engineStatus();
  }

  /** 默认端口没在监听时，自动拉起本机整合包（首次可能要转换权重）。 */
  async function ensureEngine() {
    if (!config.url) return;
    const target = loopbackTarget(config.url);
    if (!target || target.port !== DEFAULT_ENGINE_PORT) return;
    const current = await probeUrl();
    if (current.ok) return;
    if (!await findEngine(config.engineDir || await autodetectEngine())) return;
    await startEngine();
  }

  async function synthesize(rawText, {
    characterId = '',
    force = false,
    mood = 'neutral',
    speed = VOICE_SPEED_DEFAULT,
    fragmentInterval = DEFAULT_FRAGMENT_INTERVAL,
    signal,
    autoStart = true,
  } = {}) {
    const text = cleanText(rawText).slice(0, 180);
    if (!text) throw new Error('没有要合成的文本');
    if (!config.url) throw new Error('实时角色语音未配置：请填写本机 GPT-SoVITS 地址');
    const speedFactor = clampSpeed(speed);
    const interval = clampInterval(fragmentInterval);
    const moodKey = normalizeMood(mood);
    const trimTargets = gapTargets(moodKey);
    const profile = profileFor(characterId);
    if (!profile) throw new Error('当前角色缺少语音参考，仅支持本地原声。');
    const { url } = config;
    const neutralReference = profile?.refs?.neutral || profile?.baseRef || null;
    let reference = profile ? chooseReference(profile, moodKey) : null;
    // 两种参考会合成得慢到没法听：①字幕密度明显不像 9.6 秒能说完的；
    // ②本进程里已经实测过慢的。都直接退回她的平静问候，别让用户等一句 15 秒的台词。
    if (reference && neutralReference && referenceKey(reference) !== referenceKey(neutralReference)) {
      if (badReferences.has(referenceKey(reference)) || referenceDensity(reference) > 6.6) {
        reference = neutralReference;
      }
    }
    const referenceMood = reference?.mood || 'neutral';
    signal?.throwIfAborted();
    if (autoStart) await ensureEngine();
    signal?.throwIfAborted();

    const job = chain.then(async () => {
      signal?.throwIfAborted();
      const file = await cacheFile(text, profile, reference, interval, moodKey);
      const finish = (buffer, { cached, ms = 0, trim = null, usedMood = referenceMood, fallback = '' } = {}) => {
        const cps = Math.round(charsPerSecond(text, buffer) * 100) / 100;
        const moodUsed = usedMood || 'neutral';
        last = {
          at: Date.now(), cached, ms, chars: textLength(text),
          engine: 'gpt', characterId: profile?.characterId || '', profile: Boolean(profile),
          mood: moodUsed, speed: speedFactor, interval,
          cps, fallback, trim,
        };
        return {
          buffer, cached, ms, engine: 'gpt',
          characterId: profile?.characterId || '', profile: Boolean(profile),
          mood: moodUsed, speed: speedFactor, interval,
          cps, fallback, trim,
        };
      };
      if (!force) {
        try {
          const stat = fs.statSync(file);
          if (stat.isFile() && stat.size > 44) {
            return finish(fs.readFileSync(file), {
              cached: true,
              usedMood: referenceMood,
              fallback: referenceMood !== moodKey ? 'neutral-reference' : '',
            });
          }
        } catch { /* miss */ }
      }

      const seed = profile?.seed ?? DEFAULT_VOICE_SEED;
      const requestOnce = async (ref) => {
        const controller = new AbortController();
        // 第一次用新的参考音频时，SakuraTTS 要先把参考音编码进缓存，实测可能 60 秒以上；
        // 之后的请求通常 1 秒内完成。
        const detach = forwardAbort(signal, controller);
        const timer = setTimeout(() => controller.abort(), 120_000);
        try {
          const response = await fetch(`${url}/tts`, {
            redirect: 'error',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              text,
              text_lang: 'ja',
              ref_audio_path: ref.audioPath,
              prompt_text: ref.prompt,
              prompt_lang: ref.lang || 'ja',
              ...VOICE_PARAMS,
              sample_steps: await sampleSteps(),
              fragment_interval: interval,
              seed,
              parallel_infer: false,
              streaming_mode: false,
              media_type: 'wav',
            }),
          });
          if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw new Error(`GPT-SoVITS HTTP ${response.status}${detail ? `：${detail.slice(0, 180)}` : ''}`);
          }
          const raw = Buffer.from(await response.arrayBuffer());
          if (raw.length <= 44 || raw.subarray(0, 4).toString('ascii') !== 'RIFF' || raw.subarray(8, 12).toString('ascii') !== 'WAVE') {
            throw new Error('GPT-SoVITS 返回的不是有效 WAV');
          }
          // 模型会在句子中间塞 1~2 秒死寂，开头也可能静默两秒：剪掉死寂、保留呼吸，
          // 这样即使不把 playbackRate 拉高，听感也不会「一停一顿、一开口就赶」。
          const normalized = normalizeSpeechWav(raw, {
            targetGapMs: trimTargets.targetGapMs,
            maxGapMs: trimTargets.maxGapMs,
          });
          return normalized;
        } catch (err) {
          signal?.throwIfAborted();
          if (err?.name === 'AbortError') throw new Error('语音合成超时（120 秒；首次使用新参考音频需要先编码）');
          const message = String(err?.message || err);
          if (/fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(message)) {
            throw new Error(`连不上本机 GPT-SoVITS（${config.url}）：先启动它，再点「测试合成」`);
          }
          throw err;
        } finally {
          clearTimeout(timer);
          detach();
        }
      };

      const started = Date.now();
      let usedReference = reference;
      let usedMood = referenceMood;
      let fallback = referenceMood !== moodKey ? 'neutral-reference' : '';
      let normalized = await requestOnce(usedReference);
      // 实测还会遇到「参考本身没问题、合成却拖成 1.5 字/秒」的情况：再换平静问候念一次，
      // 宁可少一点情绪参考，也不让她用 15 秒念一句安慰。
      // 太短的句子（预热用的「こんにちは。」）字/秒波动太大，不参与这个判断，
      // 否则会把本来正常的情绪参考误标成坏参考。
      const reliable = textLength(text) >= 12;
      let cps = charsPerSecond(text, normalized.buffer);
      if (
        reliable
        && cps > 0 && cps < PATHOLOGICAL_CPS
        && usedMood !== 'neutral'
        && neutralReference
        && referenceKey(neutralReference) !== referenceKey(usedReference)
      ) {
        log('warning', '桌宠情绪参考合成过慢，改用平静问候重合成', {
          characterId: profile?.characterId || '', mood: usedMood, cps: Math.round(cps * 100) / 100,
        });
        // 这种参考不要再反复尝试：本次会话里记住它，后续直接走平静问候。
        if (usedReference) badReferences.add(referenceKey(usedReference));
        usedReference = neutralReference;
        usedMood = 'neutral';
        fallback = 'neutral-reference';
        normalized = await requestOnce(usedReference);
        cps = charsPerSecond(text, normalized.buffer);
      }

      const buffer = normalized.buffer;
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        const temp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, buffer);
        fs.renameSync(temp, file);
        pruneCache();
      } catch (err) {
        log('warning', '桌宠语音缓存写入失败', { error: String(err?.message || err).slice(0, 160) });
      }
      return finish(buffer, {
        cached: false,
        ms: Date.now() - started,
        trim: normalized.stats,
        usedMood,
        fallback,
      });
    });
    chain = job.catch(() => {});
    return job;
  }

  async function status(characterId) {
    const size = cacheSize();
    if (config.url && (!probe.at || probe.url !== config.url || (!probe.ok && Date.now() - probe.at > 25_000))) {
      void probeUrl().catch(() => {});
    }
    return {
      configured: Boolean(config.url && profileFor(characterId)),
      hasProfile: Boolean(profileFor(characterId)),
      available: Boolean(config.url && probe.ok && probe.url === config.url),
      error: probe.url === config.url ? probe.error : '',
      httpStatus: probe.status,
      cache: { files: size.files, bytes: size.bytes },
      engine: await engineStatus(),
      profiles: Object.keys(loadVoiceProfiles()).length,
      last,
    };
  }

  function resetProbe() {
    probe = { at: 0, url: '', ok: false, error: '', status: 0 };
  }

  function killEngineOnExit() {
    const child = engine.child;
    if (!child?.pid) return;
    engine.child = null;
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      try { child.kill(); } catch { /* noop */ }
    }
  }
  process.once('exit', killEngineOnExit);

  // 引擎目录在后台识别：设置里打开时通常已经认好，但不许阻塞主进程启动。
  void autodetectEngine().catch((error) => {
    log('warning', '自动识别语音引擎失败', { error: String(error?.message || error) });
  });

  return {
    configure,
    config: publicConfig,
    status,
    startEngine,
    stopEngine,
    engineStatus,
    probe: probeUrl,
    synthesize,
    resetProbe,
    autodetectEngine,
    _paths: { configPath, cacheDir },
  };
}
