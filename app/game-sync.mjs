/**
 * 游戏本体 → Anemone 资料库：发现新角色并补齐。
 *
 * 扫描不需要任何外部工具：Addressables catalog 与 Master 母库都直接读本机文件。
 * 补齐需要 Python（UnityPy / msgpack / addressablestools / Pillow）、
 * AssetStudioModCLI（Live2D 导出）与 ffmpeg（wav → ogg）；缺 AssetStudio 时会自动
 * 从 GitHub 取一份 CLI 放进数据目录。
 */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMPORT_SCRIPT = path.join(HERE, 'import', 'anemone_characters.py');

const LOCK_FOLDER = path.join('BankOfInnovation', 'MementoMori-Windows');
const CATALOG_FOLDER = 'com.unity.addressables';
const ASSET_STUDIO_RELEASE = 'https://api.github.com/repos/aelurum/AssetStudio/releases/latest';
const ASSET_STUDIO_ASSET = /AssetStudioModCLI_net472_win32_64\.zip$/i;
const JOB_LOG_LIMIT = 600;

/* ── msgpack ─────────────────────────────────────────────────────────────
 * 母库是 msgpack 二进制，这里只需要读，不写；支持 Unity 导出的那几种类型。
 */
export function decodeMsgpack(buffer) {
  let offset = 0;
  const total = buffer.length;

  const need = (count) => {
    if (offset + count > total) throw new Error('msgpack: 数据被截断');
  };

  function readString(size) {
    need(size);
    const value = buffer.toString('utf8', offset, offset + size);
    offset += size;
    return value;
  }

  function readBinary(size) {
    need(size);
    const value = buffer.subarray(offset, offset + size);
    offset += size;
    return value;
  }

  function readNumber(size, reader) {
    need(size);
    const value = reader();
    offset += size;
    return value;
  }

  function readMap(size) {
    const out = {};
    for (let index = 0; index < size; index += 1) {
      const key = readValue();
      out[String(key)] = readValue();
    }
    return out;
  }

  function readArray(size) {
    const out = new Array(size);
    for (let index = 0; index < size; index += 1) out[index] = readValue();
    return out;
  }

  function readValue() {
    need(1);
    const byte = buffer[offset];
    offset += 1;
    if (byte <= 0x7f) return byte;
    if (byte >= 0xe0) return byte - 0x100;
    if ((byte & 0xf0) === 0x80) return readMap(byte & 0x0f);
    if ((byte & 0xf0) === 0x90) return readArray(byte & 0x0f);
    if ((byte & 0xe0) === 0xa0) return readString(byte & 0x1f);
    switch (byte) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return readBinary(readNumber(1, () => buffer.readUInt8(offset)));
      case 0xc5: return readBinary(readNumber(2, () => buffer.readUInt16BE(offset)));
      case 0xc6: return readBinary(readNumber(4, () => buffer.readUInt32BE(offset)));
      case 0xca: return readNumber(4, () => buffer.readFloatBE(offset));
      case 0xcb: return readNumber(8, () => buffer.readDoubleBE(offset));
      case 0xcc: return readNumber(1, () => buffer.readUInt8(offset));
      case 0xcd: return readNumber(2, () => buffer.readUInt16BE(offset));
      case 0xce: return readNumber(4, () => buffer.readUInt32BE(offset));
      case 0xcf: return readNumber(8, () => Number(buffer.readBigUInt64BE(offset)));
      case 0xd0: return readNumber(1, () => buffer.readInt8(offset));
      case 0xd1: return readNumber(2, () => buffer.readInt16BE(offset));
      case 0xd2: return readNumber(4, () => buffer.readInt32BE(offset));
      case 0xd3: return readNumber(8, () => Number(buffer.readBigInt64BE(offset)));
      case 0xd9: return readString(readNumber(1, () => buffer.readUInt8(offset)));
      case 0xda: return readString(readNumber(2, () => buffer.readUInt16BE(offset)));
      case 0xdb: return readString(readNumber(4, () => buffer.readUInt32BE(offset)));
      case 0xdc: return readArray(readNumber(2, () => buffer.readUInt16BE(offset)));
      case 0xdd: return readArray(readNumber(4, () => buffer.readUInt32BE(offset)));
      case 0xde: return readMap(readNumber(2, () => buffer.readUInt16BE(offset)));
      case 0xdf: return readMap(readNumber(4, () => buffer.readUInt32BE(offset)));
      default:
        throw new Error(`msgpack: 不支持的标记 0x${byte.toString(16)} @ ${offset - 1}`);
    }
  }

  return readValue();
}

/* ── 路径解析 ───────────────────────────────────────────────────────── */

function expandFolder(value) {
  const text = String(value || '').trim().replace(/^"|"$/g, '');
  return text ? path.normalize(text) : '';
}

function looksLikeDataFolder(folder) {
  return existsSync(path.join(folder, 'Master')) && existsSync(path.join(folder, CATALOG_FOLDER));
}

function looksLikeGameFolder(folder) {
  return existsSync(path.join(folder, 'MementoMori.exe'))
    || existsSync(path.join(folder, 'MementoMori_Data'))
    || existsSync(path.join(folder, LOCK_FOLDER));
}

export function defaultDataFolder() {
  return path.join(os.homedir(), 'AppData', 'LocalLow', LOCK_FOLDER);
}

/** 猜几个常见位置，给「自动查找」用。 */
export function candidateGameFolders() {
  const list = [
    process.env.MEMENTOMORI_DIR,
    'D:\\MementoMori',
    'C:\\MementoMori',
    'C:\\Program Files (x86)\\Steam\\steamapps\\common\\MementoMori',
    'C:\\Program Files\\Steam\\steamapps\\common\\MementoMori',
    'D:\\SteamLibrary\\steamapps\\common\\MementoMori',
    'E:\\SteamLibrary\\steamapps\\common\\MementoMori',
  ];
  const out = [];
  for (const entry of list) {
    const folder = expandFolder(entry);
    if (folder && !out.includes(folder) && looksLikeGameFolder(folder)) out.push(folder);
  }
  return out;
}

export function resolveGamePaths(input) {
  const raw = expandFolder(input) || expandFolder(process.env.MEMENTOMORI_DIR);
  const dataFolderDefault = defaultDataFolder();
  let dataFolder = '';
  let gameFolder = '';

  if (raw && looksLikeDataFolder(raw)) {
    dataFolder = raw;
    gameFolder = path.dirname(path.dirname(raw));
    while (gameFolder && !looksLikeGameFolder(gameFolder) && path.dirname(gameFolder) !== gameFolder) {
      gameFolder = path.dirname(gameFolder);
    }
  } else if (raw && looksLikeGameFolder(raw)) {
    gameFolder = raw;
    dataFolder = looksLikeDataFolder(path.join(raw, LOCK_FOLDER)) ? path.join(raw, LOCK_FOLDER) : dataFolderDefault;
  } else if (raw) {
    // 用户可能选了 LocalLow 上层目录
    const maybe = path.join(raw, LOCK_FOLDER);
    if (looksLikeDataFolder(maybe)) {
      dataFolder = maybe;
      gameFolder = raw;
    } else {
      return {
        ok: false,
        input: raw,
        reason: '这个位置里既没有 MementoMori.exe / MementoMori_Data，也没有 Master 母库目录。',
      };
    }
  } else {
    dataFolder = dataFolderDefault;
    const candidates = candidateGameFolders();
    gameFolder = candidates[0] || '';
  }

  const master = path.join(dataFolder, 'Master');
  const catalogFolder = path.join(dataFolder, CATALOG_FOLDER);
  const ok = existsSync(master) && existsSync(catalogFolder);
  return {
    ok,
    input: raw,
    gameFolder,
    dataFolder,
    master,
    catalogFolder,
    reason: ok ? '' : `缺少母库：${dataFolder}（请先启动一次游戏，让客户端把 Master 与 Addressables 目录下下来）。`,
  };
}

async function newestCatalog(folder) {
  const names = await fs.readdir(folder).catch(() => []);
  const files = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json')) continue;
    const file = path.join(folder, name);
    const stat = await fs.stat(file).catch(() => null);
    if (stat?.isFile()) files.push({ file, name, mtime: stat.mtimeMs, size: stat.size });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return files[0] || null;
}

/* ── 名册解析 ───────────────────────────────────────────────────────── */

function readTextKey(strings, key) {
  const value = strings?.get?.(key) ?? strings?.[key];
  if (!value) return '';
  return String(value)
    .replace(/\ufeff/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function createGameSync({ publicDir, dataDir, version, refresh }) {
  const STATE_FILE = path.join(dataDir, 'game-sync.json');
  const ASSET_DIR = path.join(dataDir, 'tools', 'assetstudio');
  const CHARACTER_ROOT = path.join(publicDir, 'assets', 'memento', 'characters');
  const ROSTER_FILE = path.join(publicDir, 'assets', 'memento', 'characters.json');
  const APP_ROOT = path.dirname(HERE);
  // 仓库里自带的 Python 库（开发机上是 .tmp/memory-python，打包版是 .cache/pylib）。
  const PY_HELPERS = [
    process.env.ANEMONE_PY_PATH,
    path.join(APP_ROOT, '.tmp', 'memory-python'),
    path.join(APP_ROOT, '.cache', 'pylib'),
    path.join(path.dirname(publicDir), '.tmp', 'memory-python'),
    path.join(path.dirname(publicDir), '.cache', 'pylib'),
  ].filter(Boolean).filter((folder, index, list) => list.indexOf(folder) === index && existsSync(folder));

  let cache = null;
  let job = null;
  let jobSeq = 0;

  function json(status, payload) {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  async function readConfig() {
    try {
      const raw = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
      return {
        gameDir: typeof raw.gameDir === 'string' ? raw.gameDir : '',
        assetStudio: typeof raw.assetStudio === 'string' ? raw.assetStudio : '',
        ffmpeg: typeof raw.ffmpeg === 'string' ? raw.ffmpeg : '',
      };
    } catch {
      return { gameDir: '', assetStudio: '', ffmpeg: '' };
    }
  }

  async function writeConfig(next) {
    await fs.mkdir(dataDir, { recursive: true });
    const payload = {
      gameDir: String(next.gameDir ?? '').slice(0, 400),
      assetStudio: String(next.assetStudio ?? '').slice(0, 400),
      ffmpeg: String(next.ffmpeg ?? '').slice(0, 400),
    };
    await fs.writeFile(STATE_FILE, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return payload;
  }

  /* ── 外部工具探测 ─────────────────────────────────────────────────── */

  function runProbe(command, args, { env = {}, timeout = 12000 } = {}) {
    return new Promise((resolve) => {
      let text = '';
      const child = spawn(command, args, { env: { ...process.env, ...env }, windowsHide: true });
      const timer = setTimeout(() => { child.kill(); resolve({ ok: false, text: 'timeout' }); }, timeout);
      child.stdout?.on('data', (chunk) => { text += chunk.toString(); });
      child.stderr?.on('data', (chunk) => { text += chunk.toString(); });
      child.once('error', (error) => { clearTimeout(timer); resolve({ ok: false, text: String(error?.message || error) }); });
      child.once('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, text: text.slice(-800) }); });
    });
  }

  function pythonEnv() {
    const pathValue = PY_HELPERS.length
      ? [...PY_HELPERS, process.env.PYTHONPATH || ''].filter(Boolean).join(path.delimiter)
      : process.env.PYTHONPATH || '';
    return { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...(pathValue ? { PYTHONPATH: pathValue } : {}) };
  }

  const PYTHON_CANDIDATES = [
    { command: 'py', args: ['-3'] },
    { command: 'python', args: [] },
    { command: 'python3', args: [] },
  ];

  async function detectPython() {
    for (const candidate of PYTHON_CANDIDATES) {
      const probe = await runProbe(candidate.command, [
        ...candidate.args, '-c', 'import UnityPy, msgpack, addressablestools; print("ok")',
      ], { env: pythonEnv() });
      if (probe.ok && probe.text.includes('ok')) {
        return { command: candidate.command, args: candidate.args, imports: true };
      }
    }
    // 退一步：只要求有 Python，具体缺哪个库由补齐任务自己报。
    for (const candidate of PYTHON_CANDIDATES) {
      const probe = await runProbe(candidate.command, [...candidate.args, '-c', 'import sys; print(sys.version.split()[0])'],
        { env: pythonEnv() });
      if (probe.ok) {
        // 说清楚缺什么：三个库里哪个导入失败。
        const detail = await runProbe(candidate.command, [
          ...candidate.args, '-c',
          'import importlib\nfor m in ("UnityPy","msgpack","addressablestools","PIL"):\n    try:\n        importlib.import_module(m)\n    except Exception:\n        print("missing:"+m)',
        ], { env: pythonEnv() });
        const missing = (detail.text.match(/missing:(\w+)/g) || []).map((item) => item.slice(8));
        return { command: candidate.command, args: candidate.args, imports: false, missing, detail: probe.text.trim() };
      }
    }
    return null;
  }

  async function detectFfmpeg(config) {
    const configured = expandFolder(config.ffmpeg) || expandFolder(process.env.ANEMONE_FFMPEG);
    if (configured && existsSync(configured)) return configured;
    const probe = await runProbe('ffmpeg', ['-version'], { timeout: 8000 });
    if (probe.ok) return 'ffmpeg';
    // 便携整合包（Shiroha / GPT-SoVITS / SakuraTTS）自带一份 ffmpeg，顺手用上。
    const bundled = [
      path.join(dataDir, 'tools', 'ffmpeg', 'ffmpeg.exe'),
      'D:\\Shiroha-Portable-1.3.6\\tts\\Shiroha\\runtime-data\\v1\\runtime\\bin\\ffmpeg.exe',
      'D:\\GPT-SoVITS\\runtime\\ffmpeg.exe',
      'D:\\SakuraTTS\\runtime\\main\\ffmpeg.exe',
    ].map(expandFolder).filter(Boolean);
    for (const candidate of bundled) {
      if (existsSync(candidate)) return candidate;
    }
    return '';
  }

  function assetStudioPath(config) {
    const configured = expandFolder(config.assetStudio) || expandFolder(process.env.ANEMONE_ASSET_STUDIO);
    if (configured && existsSync(configured)) return configured;
    const candidates = [
      path.join(ASSET_DIR, 'AssetStudioModCLI.exe'),
      // 开发机上已经装过一份，直接复用，不用再下一次。
      path.join(APP_ROOT, '.cache', 'tools', 'assetstudio', 'AssetStudioModCLI.exe'),
    ];
    return candidates.find((candidate) => existsSync(candidate)) || '';
  }

  async function environment(config) {
    const [python, ffmpeg] = await Promise.all([detectPython(), detectFfmpeg(config)]);
    const studio = assetStudioPath(config);
    const ready = Boolean(python?.imports && studio);
    return {
      python: python ? {
        command: python.command, args: python.args, imports: Boolean(python.imports),
        label: python.imports
          ? 'Python · UnityPy 就绪'
          : `Python${python.missing?.length ? ` · 缺少 ${python.missing.join(' / ')}` : '（缺少 UnityPy / addressablestools）'}`,
        detail: python.detail || '',
        install: python.imports ? '' : 'py -m pip install UnityPy msgpack addressablestools Pillow',
      } : { command: '', args: [], imports: false, label: '没有找到 Python', detail: '', install: '' },
      assetStudio: { path: studio, label: studio ? 'AssetStudio 就绪' : '缺少 AssetStudioModCLI' },
      ffmpeg: { path: ffmpeg, label: ffmpeg ? 'ffmpeg 就绪' : '缺少 ffmpeg（语音会跳过）' },
      ready,
      helpers: PY_HELPERS,
    };
  }

  /** 自动装一份 AssetStudioModCLI（约 10 MB），装不上就返回原因。 */
  async function installAssetStudio(log = () => {}) {
    const target = path.join(ASSET_DIR, 'AssetStudioModCLI.exe');
    if (existsSync(target)) return { ok: true, path: target };
    await fs.mkdir(ASSET_DIR, { recursive: true });
    log('正在查询 AssetStudioModCLI 的最新版本…');
    let release;
    try {
      const response = await fetch(ASSET_STUDIO_RELEASE, {
        headers: { 'user-agent': 'anemone-echo', accept: 'application/vnd.github+json' },
      });
      if (!response.ok) throw new Error(`GitHub ${response.status}`);
      release = await response.json();
    } catch (error) {
      return { ok: false, error: `取不到 GitHub release：${error.message}` };
    }
    const asset = (release.assets || []).find((item) => ASSET_STUDIO_ASSET.test(item.name || ''));
    if (!asset) return { ok: false, error: '这个 release 里没有 Windows CLI 包' };
    const zip = path.join(ASSET_DIR, 'assetstudio.zip');
    log(`正在下载 ${asset.name}（${Math.round((asset.size || 0) / 1048576)} MB）…`);
    try {
      const response = await fetch(asset.browser_download_url, { headers: { 'user-agent': 'anemone-echo' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      await fs.writeFile(zip, buffer);
    } catch (error) {
      return { ok: false, error: `下载失败：${error.message}` };
    }
    log('正在解压…');
    const extracted = await runProbe('tar.exe', ['-xf', zip, '-C', ASSET_DIR], { timeout: 120000 });
    if (!extracted.ok || !existsSync(target)) {
      const fallback = await runProbe('powershell.exe', [
        '-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${ASSET_DIR}' -Force`,
      ], { timeout: 180000 });
      if (!fallback.ok || !existsSync(target)) {
        return { ok: false, error: `解压失败：${(fallback.text || extracted.text).slice(-300)}` };
      }
    }
    await fs.rm(zip, { force: true });
    return { ok: true, path: target };
  }

  /* ── 扫描 ─────────────────────────────────────────────────────────── */

  async function scan(input = {}) {
    const config = await readConfig();
    const resolved = resolveGamePaths(input.gameDir ?? config.gameDir);
    if (!resolved.ok) return { ok: false, reason: resolved.reason, resolved };

    const catalog = await newestCatalog(resolved.catalogFolder);
    if (!catalog) return { ok: false, reason: 'Addressables 目录里没有 catalog 文件。', resolved };

    const text = await fs.readFile(catalog.file, 'utf8');
    const collect = (pattern) => {
      // 正则里的第一组统一收成 CHR_xxxxxx，避免只捕获数字的地方对不上。
      const set = new Set();
      for (const match of text.matchAll(pattern)) {
        const value = match[1];
        set.add(value.startsWith('CHR_') ? value : `CHR_${value}`);
      }
      return set;
    };
    const packs = collect(/Characters\/(CHR_\d{6})\/model\//g);
    const songs = collect(/CHR_(\d{6})_SONG_/g);
    const voices = collect(/CV_JP_(\d{6})_Mypage_/g);
    const icons = collect(/CharacterIcon\/(CHR_\d{6})\//g);
    const timelines = collect(/Timeline\/[A-Za-z]+\/(?:CHR_)?(\d{6})\//g);

    const toId = (value) => `CHR_${String(value).padStart(6, '0')}`;

    const masterFile = path.join(resolved.master, 'CharacterMB');
    const masterRows = decodeMsgpack(await fs.readFile(masterFile));
    const masterIds = new Set();
    const masterByNumber = new Map();
    for (const row of masterRows || []) {
      const number = Number(row?.Id) || 0;
      if (!number) continue;
      masterIds.add(toId(String(number)));
      masterByNumber.set(number, row);
    }

    const roster = JSON.parse(await fs.readFile(ROSTER_FILE, 'utf8').catch(() => '{"characters":[]}'));
    const localIds = new Set((roster.characters || []).map((entry) => entry.id));
    const localFolders = new Set(await fs.readdir(CHARACTER_ROOT).catch(() => []));

    const catalogueIds = new Set([...packs, ...masterIds]);
    const candidates = [...new Set([...catalogueIds, ...timelines])]
      .filter((id) => /^CHR_\d{6}$/.test(id))
      .sort();

    let strings = null;
    const missingRaw = candidates.filter((id) => !localIds.has(id));
    if (missingRaw.length) {
      try {
        const rows = decodeMsgpack(await fs.readFile(path.join(resolved.master, 'TextResourceZhCnMB')));
        strings = new Map();
        for (const row of rows || []) {
          if (row?.StringKey && row?.Text) strings.set(row.StringKey, row.Text);
        }
      } catch { strings = null; }
    }

    const missing = missingRaw.map((id) => {
      const number = Number(id.slice(-6));
      const row = masterByNumber.get(number) || {};
      const name = readTextKey(strings, row.NameKey) || readTextKey(strings, row.Name2Key) || '';
      const hasPack = packs.has(id);
      const inMaster = masterIds.has(id);
      const state = hasPack ? 'importable' : inMaster ? 'pending' : 'story';
      return {
        id,
        number,
        name,
        subtitle: readTextKey(strings, row.Name2Key),
        importable: hasPack,
        inMaster,
        inTimeline: timelines.has(id),
        hasSong: songs.has(id),
        hasVoice: voices.has(id),
        hasIcon: icons.has(id),
        hasModel: localFolders.has(id) && existsSync(path.join(CHARACTER_ROOT, id, 'model3.json')),
        state,
        reason: state === 'importable'
          ? '游戏已放出素材包，可以补齐'
          : state === 'pending'
            ? '母库已有名册，等游戏放出模型素材'
            : '只在剧情时间轴里出现，不属于可游玩名册',
      };
    }).sort((a, b) => a.number - b.number);

    const report = {
      ok: true,
      generatedAt: new Date().toISOString(),
      resolved: {
        gameFolder: resolved.gameFolder,
        dataFolder: resolved.dataFolder,
        catalog: catalog.file,
        catalogName: catalog.name,
        catalogUpdatedAt: new Date(catalog.mtime).toISOString(),
      },
      counts: {
        local: localIds.size,
        master: masterIds.size,
        packs: packs.size,
        songs: songs.size,
        voices: voices.size,
        timelines: timelines.size,
        missing: missing.length,
        importable: missing.filter((entry) => entry.importable).length,
        pending: missing.filter((entry) => entry.state === 'pending').length,
        story: missing.filter((entry) => entry.state === 'story').length,
      },
      missing,
      importable: missing.filter((entry) => entry.importable).map((entry) => entry.id),
    };
    cache = report;
    return report;
  }

  /* ── 补齐任务 ─────────────────────────────────────────────────────── */

  function pushLog(line) {
    if (!job) return;
    job.lines.push({ at: new Date().toISOString(), text: String(line).slice(0, 4000) });
    if (job.lines.length > JOB_LOG_LIMIT) job.lines.splice(0, job.lines.length - JOB_LOG_LIMIT);
  }

  function jobState() {
    if (!job) return null;
    return {
      id: job.id,
      state: job.state,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      lines: job.lines.slice(-160),
      plan: job.plan,
      imported: job.imported,
      failed: job.failed,
      error: job.error,
      ids: job.ids,
    };
  }

  async function runImport({ ids = [], auto = false, skipVoice = false, installTools = true } = {}) {
    if (job && job.state === 'running') return { ok: false, reason: '已经有一个补齐任务在跑了。' };
    const config = await readConfig();
    const report = ids.length || auto ? await scan({ gameDir: config.gameDir }) : cache || await scan({ gameDir: config.gameDir });
    if (!report.ok) return { ok: false, reason: report.reason };

    const targets = ids.length
      ? ids.filter((id) => /^CHR_\d{6}$/.test(id))
      : report.importable;
    if (!targets.length) {
      return { ok: false, reason: '游戏里暂时没有可补齐的角色素材（母库与本土资料库一致）。' };
    }

    const env = await environment(config);
    jobSeq += 1;
    job = {
      id: `job-${Date.now()}-${jobSeq}`,
      state: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: '',
      lines: [],
      plan: targets,
      imported: [],
      failed: [],
      error: '',
      ids: targets,
    };
    const current = job;

    (async () => {
      try {
        let studio = env.assetStudio.path;
        if (!studio && installTools) {
          pushLog('缺少 AssetStudioModCLI，开始自动获取…');
          const installed = await installAssetStudio((line) => pushLog(line));
          if (installed.ok) {
            studio = installed.path;
            pushLog(`AssetStudio 已就位：${studio}`);
          } else {
            pushLog(`AssetStudio 获取失败：${installed.error}`);
          }
        }
        if (!env.python?.imports) {
          pushLog('提示：没有检测到带 UnityPy / addressablestools 的 Python，补齐可能失败（需要在「语音引擎目录」外单独准备 Python 环境）。');
        }
        if (!env.ffmpeg.path) pushLog('提示：没有 ffmpeg，语音与角色曲会跳过。');

        const args = [
          ...(env.python?.args || []),
          IMPORT_SCRIPT,
          '--game-dir', report.resolved.dataFolder,
          '--characters', targets.join(','),
          '--root', path.dirname(publicDir),
          ...(studio ? ['--asset-studio', studio] : []),
          ...(env.ffmpeg.path && env.ffmpeg.path !== 'ffmpeg' ? ['--ffmpeg', env.ffmpeg.path] : []),
          ...(skipVoice ? ['--skip-voice'] : []),
        ];
        if (!env.python) {
          current.state = 'failed';
          current.error = '没有找到 Python。补齐需要 Python 3 + UnityPy + addressablestools + Pillow。';
          pushLog(current.error);
          current.finishedAt = new Date().toISOString();
          return;
        }
        pushLog(`启动：${env.python.command} ${args.slice(1).join(' ')}`);
        await new Promise((resolve) => {
          const child = spawn(env.python.command, args, {
            cwd: path.dirname(publicDir),
            env: { ...process.env, ...pythonEnv() },
            windowsHide: true,
          });
          let buffer = '';
          const consume = (chunk) => {
            buffer += chunk.toString();
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const line of lines) {
              const text = line.trim();
              if (!text) continue;
              if (text.startsWith('@@')) {
                try {
                  const event = JSON.parse(text.slice(2));
                  if (event.kind === 'character' && event.state === 'done') {
                    current.imported.push({ id: event.id, name: event.name || '' });
                  }
                  if (event.kind === 'character' && event.state === 'failed') {
                    current.failed.push({ id: event.id, name: event.name || '', error: event.error || '' });
                  }
                  if (event.kind === 'plan') current.plan = (event.items || []).map((item) => item.id);
                  if (event.kind === 'error') current.error = event.message || '';
                  if (event.kind === 'progress' && event.step === 'download') {
                    pushLog(`${event.cached ? '缓存已有' : '下载'} ${event.bundle}`);
                    continue;
                  }
                  if (event.kind === 'character') {
                    pushLog(`${event.id} ${event.state === 'start' ? '开始' : event.state === 'done' ? '完成' : '失败'}${event.error ? ` · ${event.error}` : ''}`);
                    continue;
                  }
                  continue;
                } catch { /* 不是事件行就按普通日志记 */ }
              }
              pushLog(text);
            }
          };
          child.stdout?.on('data', consume);
          child.stderr?.on('data', consume);
          child.once('error', (error) => {
            current.state = 'failed';
            current.error = String(error?.message || error);
            resolve();
          });
          child.once('close', (code) => {
            if (buffer.trim()) pushLog(buffer.trim());
            if (code === 0) current.state = 'done';
            else {
              current.state = 'failed';
              if (!current.error) current.error = `补齐脚本退出码 ${code}`;
            }
            resolve();
          });
        });

        if (current.imported.length) {
          pushLog(`已补齐 ${current.imported.length} 位角色，正在刷新资料库…`);
          refresh?.();
        }
      } catch (error) {
        current.state = 'failed';
        current.error = String(error?.message || error);
        pushLog(`补齐任务异常：${current.error}`);
      } finally {
        if (current.state === 'running') current.state = 'done';
        current.finishedAt = new Date().toISOString();
      }
    })();

    return { ok: true, job: jobState() };
  }

  async function handle(request, url = new URL(request.url)) {
    const headers = request.headers;
    const origin = headers.get('origin');
    const expected = `${url.protocol}//${url.host}`;
    const site = headers.get('sec-fetch-site');
    if (headers.get('x-anemone-pet') !== '1'
      || (origin && origin !== expected)
      || (site && site !== 'same-origin')) {
      return json(403, { error: '游戏同步接口只允许应用本地访问。' });
    }
    const action = url.pathname.slice('/api/game/'.length);
    let input = {};
    if (request.method === 'POST') {
      try {
        const raw = await request.text();
        input = raw ? JSON.parse(raw) : {};
      } catch {
        return json(400, { error: '请求内容格式不正确。' });
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return json(400, { error: '请求内容格式不正确。' });
      }
    }
    try {
      if (action === 'config' && request.method === 'GET') {
        const config = await readConfig();
        const resolved = resolveGamePaths(config.gameDir);
        return json(200, {
          ok: true,
          config,
          resolved: {
            ok: resolved.ok, gameFolder: resolved.gameFolder || '', dataFolder: resolved.dataFolder || '',
            reason: resolved.reason || '',
          },
          candidates: candidateGameFolders(),
          environment: await environment(config),
          job: jobState(),
        });
      }
      if (action === 'config' && request.method === 'POST') {
        if (input.assetStudio || input.ffmpeg || input.gameDir !== undefined) {
          const current = await readConfig();
          await writeConfig({
            gameDir: input.gameDir ?? current.gameDir,
            assetStudio: input.assetStudio ?? current.assetStudio,
            ffmpeg: input.ffmpeg ?? current.ffmpeg,
          });
        }
        const config = await readConfig();
        return json(200, { ok: true, config, resolved: resolveGamePaths(config.gameDir), environment: await environment(config) });
      }
      if (action === 'scan' && request.method === 'POST') {
        if (input.gameDir) {
          const current = await readConfig();
          await writeConfig({ ...current, gameDir: input.gameDir });
        }
        const report = await scan({ gameDir: input.gameDir });
        return json(200, report);
      }
      if (action === 'import' && request.method === 'POST') {
        const result = await runImport({
          ids: Array.isArray(input.ids) ? input.ids.map((id) => String(id).toUpperCase()) : [],
          auto: Boolean(input.auto),
          skipVoice: Boolean(input.skipVoice),
          installTools: input.installTools !== false,
        });
        return json(result.ok ? 200 : 400, result);
      }
      if (action === 'job' && request.method === 'GET') {
        return json(200, { ok: true, job: jobState() });
      }
      if (action === 'tools' && request.method === 'POST') {
        const installed = await installAssetStudio(() => {});
        return json(installed.ok ? 200 : 400, installed);
      }
      return json(404, { error: '找不到游戏同步接口。' });
    } catch (error) {
      return json(400, { error: String(error?.message || error).slice(0, 300) });
    }
  }

  return {
    handle,
    scan,
    runImport,
    config: readConfig,
    environment,
    getReport: () => cache,
    version,
  };
}