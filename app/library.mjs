/** Shared local file and JSON endpoints for the desktop protocol and web preview. */
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createPetDialogue } from './pet/pet-dialogue.mjs';
import { createPetVoice } from './pet/pet-voice.mjs';
import { createPetMemory } from './pet/pet-memory.mjs';
import { createPetTools } from './pet/pet-tools.mjs';
import { createOcr } from './pet/pet-ocr.mjs';
import { createPersonaStore } from './persona-store.mjs';
import { createNeteaseService } from './netease/service.mjs';
import { createQqService } from './qq/service.mjs';
import { createGameSync } from './game-sync.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
};

export function createLibrary({ publicDir, dataDir, version }) {
  const PUBLIC_DIR = publicDir;
  const DATA_DIR = dataDir;
  const MEMORY_DIR = path.join(PUBLIC_DIR, 'assets', 'memento', 'memory');
  const LYRICS_FILE = path.join(DATA_DIR, 'lyrics-overrides.json');
  let scanResult = null;
  let lyricQueue = Promise.resolve();

  let bootstrapCache = null;
  const personaStore = createPersonaStore({
    dataDir: DATA_DIR,
    personaDir: path.join(PUBLIC_DIR, 'assets', 'memento', 'personas'),
  });
  const petMemory = createPetMemory({ dataDir: DATA_DIR });
  const petOcr = createOcr({ dataDir: DATA_DIR });
  // 工具需要名册与曲库；bootstrap 里已经有，做成惰性读取。
  const petTools = createPetTools({
    memory: petMemory,
    getLibrary: () => {
      const data = bootstrapCache;
      const songBook = data?.songs?.songs || {};
      return {
        characters: data?.characters || [],
        songs: Object.values(songBook).filter((song) => song && song.number),
      };
    },
  });
  const petDialogue = createPetDialogue({
    dataDir: DATA_DIR,
    personaDir: path.join(PUBLIC_DIR, 'assets', 'memento', 'personas'),
    personaStore,
    memory: petMemory,
    tools: petTools,
  });
  const petVoice = createPetVoice({ dataDir: DATA_DIR, publicDir: PUBLIC_DIR });
  const netease = createNeteaseService({ dataDir: DATA_DIR });
  // QQ 音乐：本地拉起一个 API 服务，登录态与音源都留在主进程这一侧。
  const qq = createQqService({ dataDir: DATA_DIR, version });
  // 补齐新角色后要让 bootstrap 重新读 characters.json / songs.json。
  const gameSync = createGameSync({
    publicDir: PUBLIC_DIR,
    dataDir: DATA_DIR,
    version,
    refresh: () => { bootstrapCache = null; },
  });

  async function readJson(file, fallback) {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
      return fallback;
    }
  }

  async function readLyrics() {
    return readJson(LYRICS_FILE, { version: 1, songs: {} });
  }

  async function writeLyrics(payload) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temp = `${LYRICS_FILE}.tmp`;
    await fs.writeFile(temp, JSON.stringify(payload, null, 2), 'utf8');
    await fs.rename(temp, LYRICS_FILE);
  }

  function json(status, payload) {
    const body = JSON.stringify(payload);
    return new Response(body, { status, headers: {
      'content-type': MIME['.json'], 'cache-control': 'no-store',
    } });
  }

  async function bodyJson(request) {
    let size = 0;
    const chunks = [];
    for await (const chunk of request.body || []) {
      size += chunk.length;
      if (size > 2_000_000) throw new Error('payload too large');
      chunks.push(Buffer.from(chunk));
    }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  async function bootstrap() {
    if (bootstrapCache) return bootstrapCache;
    const [charactersRaw, songsRaw, manifest, audit, lyrics, voiceInfo] = await Promise.all([
      readJson(path.join(PUBLIC_DIR, 'assets', 'memento', 'characters.json'), { characters: [] }),
      readJson(path.join(PUBLIC_DIR, 'assets', 'memento', 'songs.json'), { songs: {} }),
      readJson(path.join(MEMORY_DIR, 'manifest.json'), null),
      readJson(path.join(MEMORY_DIR, 'audit.json'), null),
      readLyrics(),
      readJson(path.join(PUBLIC_DIR, 'assets', 'memento', 'us-voice.json'), null),
    ]);
    const usVoice = await scanUsVoice(voiceInfo);
    const characters = await Promise.all((charactersRaw.characters || []).map(async (entry) => ({
      ...entry,
      // 英配首页语音与日配逐条同号（CV_US_<编号>_Mypage_00x），缺号时该位为空串，前端回落日配。
      voicesUs: await Promise.all((entry.voices || []).map(async (src) => {
        const us = src.replace('/CV_JP_', '/CV_US_');
        return await usVoice.has(us.replace(/^\.\//, '')) ? us : '';
      })),
      art: `/assets/memento/art/${entry.id}.png`,
      ep: Number(entry.id.slice(-6)) || 0,
    })));
    bootstrapCache = {
      version: 1,
      app: {
        name: 'Anemone Echo',
        subtitle: 'MEMENTO MEMORY PLAYER',
        version,
        source: 'MementoMori',
      },
      characters,
      songs: songsRaw,
      memory: manifest ? { ...manifest, ...scanResult?.memory } : null,
      audit: audit ? { ...audit, ...scanResult?.audit } : null,
      lyrics,
      voices: usVoice.summary,
    };
    return bootstrapCache;
  }

  /** 英配（US）语音资产清单。只做定点探测，不整树扫描。 */
  async function scanUsVoice(declared) {
    const probe = async (relative) => {
      try {
        const stat = await fs.stat(path.join(PUBLIC_DIR, 'assets', 'memento', relative));
        return stat.isFile() && stat.size > 1000;
      } catch {
        return false;
      }
    };
    const [memorySentinel, mypageSentinel] = await Promise.all([
      probe('memory/voice_us/CHR_000001/01/001.ogg'),
      probe('characters/CHR_000001/voice/CV_US_000001_Mypage_002.ogg'),
    ]);
    const present = new Map();
    const summary = {
      memory: memorySentinel,
      mypage: mypageSentinel,
      memoryClips: Number(declared?.memoryClips) || 0,
      mypageClips: Number(declared?.mypageClips) || 0,
      generatedAt: declared?.generatedAt || '',
      languages: [
        { id: 'jp', label: '日语原声', available: true },
        { id: 'us', label: '英语配音', available: memorySentinel || mypageSentinel },
      ],
    };
    return { has: async (key) => {
      if (present.has(key)) return present.get(key);
      const ok = await probe(key);
      present.set(key, ok);
      return ok;
    }, summary };
  }

  async function handlePet(request, url) {
    const origin = request.headers.get('origin');
    const expectedOrigin = `${url.protocol}//${url.host}`;
    const fetchSite = request.headers.get('sec-fetch-site');
    if (request.headers.get('x-anemone-pet') !== '1'
      || (origin && origin !== expectedOrigin)
      || (fetchSite && fetchSite !== 'same-origin')) {
      return json(403, { error: '桌宠接口只允许应用本地访问。' });
    }
    const action = `${request.method} ${url.pathname.slice('/api/pet/'.length)}`;
    const { signal } = request;
    let input = {};
    if (request.method === 'POST') {
      try { input = await bodyJson(request); } catch { return json(400, { error: '请求内容格式不正确。' }); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return json(400, { error: '请求内容格式不正确。' });
    }
    try {
      signal.throwIfAborted();
      switch (action) {
        case 'GET config': return json(200, { dialogue: petDialogue.config(), voice: petVoice.config() });
        case 'POST dialogue-config': return json(200, petDialogue.configure(input));
        case 'POST voice-config': return json(200, petVoice.configure(input));
        case 'POST models': return json(200, await petDialogue.fetchModels({ force: true, signal }));
        case 'POST start-voice': return json(200, await petVoice.startEngine());
        case 'POST warm-voice': {
          // 后台预热：不阻塞界面，先把引擎拉起来，第一条回复就不用等模型加载。
          petVoice.startEngine().catch(() => {});
          return json(200, { warming: true });
        }
        case 'POST ocr': {
          if (!petOcr.available()) return json(400, { error: '这台机器没有可用的 Windows OCR' });
          const result = await petOcr.recognize(input.image);
          return json(200, result);
        }
      }
      const characterId = request.method === 'GET' ? url.searchParams.get('characterId') : input.characterId;
      const character = (await bootstrap()).characters.find(({ id }) => id === characterId);
      if (!character) return json(404, { error: '找不到当前桌宠角色。' });
      signal.throwIfAborted();
      switch (action) {
        case 'GET history': return json(200, { turns: petDialogue.historyFor(characterId) });
        case 'POST clear':
          petDialogue.resetHistory(characterId);
          return json(200, { turns: [] });
        case 'POST chat': return json(200, await petDialogue.chat({
          characterId, character, message: input.message, attachments: input.attachments,
        }, { signal }));
        case 'POST proactive': return json(200, await petDialogue.proactive({
          characterId, character, idleMinutes: input.idleMinutes, hint: input.hint,
        }, { signal }));
        case 'POST test': return json(200, await petDialogue.testConnection(character, { signal }));
        case 'GET voice-status':
          await petVoice.probe();
          return json(200, await petVoice.status(characterId));
        case 'GET prompt':
          return json(200, {
            prompt: petDialogue.systemPromptFor(characterId, character.name || ''),
          });
        case 'GET facts':
          return json(200, { facts: petMemory.list(characterId) });
        case 'POST facts':
          if (input.clear) return json(200, petMemory.clear(characterId));
          if (input.fact) return json(200, petMemory.remember(characterId, input.fact));
          if (input.remove) return json(200, petMemory.forget(characterId, String(input.remove)));
          return json(400, { error: '要记住或删除一条事实' });
        case 'POST speak': {
          const voice = await petVoice.synthesize(input.text, {
            characterId, mood: input.mood, speed: input.rate, fragmentInterval: input.fragmentInterval,
            // 引擎还没起时顺手拉起来，而不是直接报错让她没声音。
            signal, autoStart: true,
          });
          signal.throwIfAborted();
          return new Response(voice.buffer, { headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store' } });
        }
        default: return json(404, { error: '找不到桌宠接口。' });
      }
    } catch (error) {
      if (signal.aborted) return new Response(null, { status: 499 });
      return json(400, { error: String(error?.message || error).slice(0, 300) });
    }
  }

  /**
   * 角色设定 / 角色卡 / 记忆的导入导出。
   * 只允许应用本地访问，写操作限制在 data 目录里的两份 JSON。
   */
  async function handleStudio(request, url) {
    const origin = request.headers.get('origin');
    const expectedOrigin = `${url.protocol}//${url.host}`;
    const fetchSite = request.headers.get('sec-fetch-site');
    if (request.headers.get('x-anemone-pet') !== '1'
      || (origin && origin !== expectedOrigin)
      || (fetchSite && fetchSite !== 'same-origin')) {
      return json(403, { error: '角色设定只允许应用本地访问。' });
    }
    const parts = url.pathname.split('/').filter(Boolean); // api, <group>, <action|id>, ...
    const group = parts[1];
    let input = {};
    if (request.method === 'POST' || request.method === 'PUT') {
      try { input = await bodyJson(request); } catch { return json(400, { error: '请求内容格式不正确。' }); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return json(400, { error: '请求内容格式不正确。' });
      }
    }
    try {
      if (group === 'persona') {
        const id = String(parts[2] || '').toUpperCase();
        if (request.method === 'GET') return json(200, personaStore.describe(id));
        if (request.method === 'PUT' || request.method === 'POST') {
          if (parts[3] === 'reset') return json(200, personaStore.reset(id));
          return json(200, personaStore.save(id, input));
        }
        return json(405, { error: '不支持的方法' });
      }
      if (group === 'cards') {
        const id = String(parts[2] || '').toUpperCase();
        if (request.method === 'GET' && id) return json(200, personaStore.exportCard(id));
        if (request.method === 'POST' && (parts[2] === 'import' || parts[2] === undefined)) {
          const saved = personaStore.importCard(input.card ?? input, { targetId: input.targetId });
          return json(200, saved);
        }
        return json(400, { error: '角色卡请求格式不正确' });
      }
      if (group === 'memory-io') {
        if (request.method === 'GET') {
          const id = String(url.searchParams.get('characterId') || '').toUpperCase();
          return json(200, personaStore.exportMemory(id));
        }
        if (request.method === 'POST') {
          const mode = input.mode === 'replace' ? 'replace' : 'merge';
          const result = personaStore.importMemory(input.memory ?? input, { mode, targetId: input.targetId });
          petDialogue.reloadHistory();
          return json(200, result);
        }
        return json(405, { error: '不支持的方法' });
      }
      return json(404, { error: '找不到角色设定接口' });
    } catch (error) {
      return json(400, { error: String(error?.message || error).slice(0, 240) });
    }
  }

  async function handleApi(request, url) {
    const { pathname } = url;
    if (pathname.startsWith('/api/pet/')) return handlePet(request, url);
    if (pathname.startsWith('/api/persona/')
      || pathname.startsWith('/api/cards/')
      || pathname === '/api/memory-io'
      || pathname.startsWith('/api/memory-io/')) {
      return handleStudio(request, url);
    }
    if (pathname === '/api/netease' || pathname.startsWith('/api/netease/')) return netease.handle(request, url);
    if (pathname === '/api/qq' || pathname.startsWith('/api/qq/')) return qq.handle(request, url);
    if (pathname.startsWith('/api/game/')) return gameSync.handle(request, url);
    if (pathname === '/api/health') {
      return json(200, { ok: true, app: 'anemone-echo', time: new Date().toISOString() });
    }
    if (pathname === '/api/bootstrap' && request.method === 'GET') {
      if (url.searchParams.has('refresh')) bootstrapCache = null;
      const data = await bootstrap();
      return json(200, data);
    }
    if (pathname.startsWith('/api/memory/chapter/') && request.method === 'GET') {
      const parts = pathname.split('/').filter(Boolean);
      const cid = parts[3];
      const ep = parts[4];
      if (!/^CHR_\d{6}$/.test(cid) || !/^\d{2}$/.test(ep)) {
        return json(400, { error: 'bad chapter id' });
      }
      const file = path.join(MEMORY_DIR, 'chapters', cid, `${ep}.json`);
      const data = await readJson(file, null);
      if (!data) return json(404, { error: 'chapter not found' });
      return json(200, data);
    }
    if (pathname.startsWith('/api/memory/story/') && request.method === 'GET') {
      const cid = pathname.split('/').filter(Boolean)[3];
      if (!/^CHR_\d{6}$/.test(cid)) return json(400, { error: 'bad character id' });
      const data = await readJson(path.join(MEMORY_DIR, 'stories', `${cid}.json`), null);
      if (!data) return json(404, { error: 'story not found' });
      return json(200, data);
    }
    if (pathname === '/api/lyrics' && request.method === 'GET') {
      return json(200, await readLyrics());
    }
    if (pathname === '/api/lyrics' && request.method === 'POST') {
      let incoming;
      try { incoming = await bodyJson(request); } catch { return json(400, { error: 'bad payload' }); }
      const save = lyricQueue.then(() => saveLyrics(incoming));
      lyricQueue = save.catch(() => {});
      return save;
    }
    if (pathname === '/api/audit/scan' && request.method === 'POST') {
      const summary = await scanLocalLibrary();
      bootstrapCache = null;
      return json(200, { ok: true, summary });
    }
    if (pathname === '/api/sfx' && request.method === 'GET') {
      return json(200, {
        tap: '/assets/audio/tap.wav', confirm: '/assets/audio/confirm.wav',
        back: '/assets/audio/back.wav', open: '/assets/audio/open.wav', hover: '/assets/audio/hover.wav',
      });
    }
    return json(404, { error: 'not found' });
  }

  async function saveLyrics(incoming) {
      const current = await readLyrics();
      if (!incoming || typeof incoming !== 'object') return json(400, { error: 'bad payload' });
      const songId = String(incoming.songId || '');
      const language = incoming.language === 'en' ? 'en' : 'ja';
      // Local character songs use their numeric catalogue number; NetEase and
      // imported local tracks keep a prefixed key so both worlds can coexist.
      if (!/^(?:\d{1,4}|ne-\d{1,20}|lm-[A-Za-z0-9_-]{1,80})$/.test(songId)) return json(400, { error: 'bad song id' });
      if (!current.songs) current.songs = {};
      if (!current.songs[songId]) current.songs[songId] = {};
      const operation = incoming.operation || 'save';
      if (operation === 'reset') {
        delete current.songs[songId][language];
        if (!Object.keys(current.songs[songId]).length) delete current.songs[songId];
      } else {
        const lines = Array.isArray(incoming.lines) ? incoming.lines : [];
        const normalized = lines
          .map((line) => ({
            time: Math.max(0, Number.isFinite(Number(line?.time)) ? Number(line.time) : 0),
            text: String(line?.text || '').slice(0, 600),
          }))
          .filter((line) => line.text.trim())
          .sort((a, b) => a.time - b.time);
        current.songs[songId][language] = {
          lines: normalized,
          updatedAt: new Date().toISOString(),
        };
      }
      current.updatedAt = new Date().toISOString();
      await writeLyrics(current);
      bootstrapCache = null;
      return json(200, { ok: true, songs: current.songs });
  }

  async function scanLocalLibrary() {
    const [roster, manifest, audit] = await Promise.all([
      readJson(path.join(PUBLIC_DIR, 'assets', 'memento', 'characters.json'), { characters: [] }),
      readJson(path.join(MEMORY_DIR, 'manifest.json'), null),
      readJson(path.join(MEMORY_DIR, 'audit.json'), null),
    ]);
    if (!manifest || !audit) throw new Error('名册快照无法读取');
    const entries = new Map(roster.characters.map((character) => [character.id, character]));
    const readDir = (folder) => fs.readdir(folder).catch(() => []);
    let models = 0;
    const missing = (audit.missing || []).filter((entry) => !entries.has(entry.id));
    const characters = [];
    for (const record of manifest.characters) {
      const id = record.id;
      if (!/^CHR_\d{6}$/.test(id)) continue;
      const entry = entries.get(id);
      const folder = path.join(PUBLIC_DIR, 'assets', 'memento', 'characters', id);
      const [files, chapters, voiceDirs] = await Promise.all([
        readDir(folder), readDir(path.join(MEMORY_DIR, 'chapters', id)), readDir(path.join(MEMORY_DIR, 'voice', id)),
      ]);
      const hasModel = Boolean(entry && files.includes('model3.json') && files.some((file) => file.endsWith('.moc3')));
      if (hasModel) models += 1;
      else if (!missing.some((item) => item.id === id)) missing.push({
        id, number: Number(id.slice(-6)), name: record.name, reason: '本机缺少模型文件',
        inMemory: chapters.length > 0, episodes: chapters.length,
      });
      const episodes = chapters.filter((file) => /^\d{2}\.json$/.test(file)).map((file) => Number(file.slice(0, 2))).sort((a, b) => a - b);
      const scans = await Promise.all(voiceDirs.filter((dir) => /^\d{2}$/.test(dir)).map((dir) => readDir(path.join(MEMORY_DIR, 'voice', id, dir))));
      const voiceCount = scans.reduce((total, files) => total + files.filter((file) => file.endsWith('.ogg')).length, 0);
      characters.push({ ...record, hasModel, episodes, voiceCount });
    }
    const chapters = characters.reduce((total, entry) => total + entry.episodes.length, 0);
    const voices = characters.reduce((total, entry) => total + entry.voiceCount, 0);
    const memoryCharacters = characters.filter((entry) => entry.episodes.length).length;
    const generatedAt = new Date().toISOString();
    scanResult = {
      memory: { characters, totalCharacters: memoryCharacters, totalChapters: chapters, totalVoices: voices, generatedAt },
      audit: {
        generatedAt, missing, paths: { ...audit.paths, library: PUBLIC_DIR },
        luckykoi: { ...audit.luckykoi, characters: models, withModels: models },
        game: { ...audit.game, unpackedMoc3Characters: models, memoryCharacters, chapters, voices },
        memory: { ...audit.memory, characters: memoryCharacters, chapters, voices },
      },
    };
    return `核对完成 · ${models} 个模型 · ${chapters} 章回忆 · ${voices} 条原声`;
  }

  function parseRange(range, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) return null;
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return null;
    return { start, end };
  }

  async function serveStatic(request, url) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return new Response(null, { status: 400 }); }
    if (pathname === '/') pathname = '/index.html';
    if (pathname.includes('\\') || pathname.includes(':') || pathname.includes('\0')) return new Response(null, { status: 400 });
    const file = path.resolve(PUBLIC_DIR, `.${pathname}`);
    const relative = path.relative(PUBLIC_DIR, file);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return new Response(null, { status: 403 });
    }
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) return new Response(null, { status: 404 });
    const ext = path.extname(file).toLowerCase();
    const headers = {
      'content-type': MIME[ext] || 'application/octet-stream',
      'accept-ranges': 'bytes',
      'cache-control': ['.html', '.js', '.mjs', '.css', '.json'].includes(ext) ? 'no-cache' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
    };
    const header = request.headers.get('range');
    const range = header ? parseRange(header, stat.size) : null;
    if (header && !range) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${stat.size}` } });
    if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
    headers['content-length'] = String(range ? range.end - range.start + 1 : stat.size);
    const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file, range || undefined));
    return new Response(body, { status: range ? 206 : 200, headers });
  }

  return async (request) => {
    const url = new URL(request.url);
    try {
      return url.pathname.startsWith('/api/') ? await handleApi(request, url) : await serveStatic(request, url);
    } catch (error) {
      console.error('[local library]', error);
      return json(500, { error: 'internal error' });
    }
  };
}
