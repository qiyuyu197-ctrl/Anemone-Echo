#!/usr/bin/env node
/**
 * Anemone Echo self-check.
 * Starts a throwaway local server if needed, validates the memory archive,
 * the audit snapshot, the linked asset paths, and lyric override round-trip.
 */
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const MEMORY = path.join(PUBLIC, 'assets', 'memento', 'memory');
const PORT = 5371;
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;
let checks = 0;

function ok(label, detail = '') {
  checks += 1;
  console.log(`  ✓ ${label}${detail ? ` · ${detail}` : ''}`);
}

function fail(label, detail = '') {
  checks += 1;
  failures += 1;
  console.error(`  ✗ ${label}${detail ? ` · ${detail}` : ''}`);
}

async function expect(label, fn) {
  try {
    const detail = await fn();
    ok(label, typeof detail === 'string' ? detail : '');
  } catch (error) {
    fail(label, error?.message || String(error));
  }
}

async function exists(file) {
  try {
    const stat = await fs.stat(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

async function waitServer(attempts = 90) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return true;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 160));
  }
  return false;
}

async function main() {
  console.log('\nANEMONE ECHO · SELF CHECK\n');
  console.log('  static files');
  await expect('index.html', async () => {
    if (!await exists(path.join(PUBLIC, 'index.html'))) throw new Error('missing');
    return await fs.stat(path.join(PUBLIC, 'index.html')).then((s) => `${s.size} B`);
  });
  await expect('pet.html', async () => {
    if (!await exists(path.join(PUBLIC, 'pet.html'))) throw new Error('missing');
    return 'desktop familiar';
  });
  await expect('Live2D runtime vendor', async () => {
    for (const name of ['pixi.min.js', 'live2dcubismcore.min.js', 'live2d-engine.min.js']) {
      if (!await exists(path.join(PUBLIC, 'assets/memento/vendor', name))) throw new Error(name);
    }
    return 'Pixi + Cubism Core + engine';
  });
  await expect('MementoMori button SE', async () => {
    for (const name of ['tap.wav', 'confirm.wav', 'back.wav', 'open.wav', 'hover.wav']) {
      if (!await exists(path.join(PUBLIC, 'assets/audio', name))) throw new Error(name);
    }
    return '5 original UI sounds';
  });
  await expect('complete character models', async () => {
    const chars = JSON.parse(await fs.readFile(path.join(PUBLIC, 'assets/memento/characters.json'), 'utf8')).characters;
    if (chars.length !== 138) throw new Error(`expected 138, got ${chars.length}`);
    const missing = [];
    for (const character of chars) {
      const root = path.join(PUBLIC, 'assets/memento/characters', character.id);
      for (const file of ['model3.json', 'texture_00.webp', 'thumb.webp']) {
        if (!await exists(path.join(root, file))) missing.push(`${character.id}/${file}`);
      }
    }
    if (missing.length) throw new Error(`${missing.length} files missing, e.g. ${missing.slice(0, 3).join(', ')}`);
    return `${chars.length} characters · all models + textures present`;
  });
  await expect('new characters 154–157', async () => {
    const chars = JSON.parse(await fs.readFile(path.join(PUBLIC, 'assets/memento/characters.json'), 'utf8')).characters;
    for (const id of ['CHR_000154', 'CHR_000155', 'CHR_000156', 'CHR_000157']) {
      const entry = chars.find((character) => character.id === id);
      if (!entry) throw new Error(`${id} missing from manifest`);
      if (!await exists(path.join(PUBLIC, 'assets/memento/characters', id, 'model3.json'))) throw new Error(`${id} model3 missing`);
      if (!await exists(path.join(PUBLIC, 'assets/memento/art', `${id}.png`))) throw new Error(`${id} art missing`);
      if (!await exists(path.join(PUBLIC, 'assets/memento/songs/ja', `${id}.ogg`))) throw new Error(`${id} song missing`);
      if (!await exists(path.join(PUBLIC, 'assets/memento/personas', `${id}.json`))) throw new Error(`${id} persona missing`);
      if ((entry.voices || []).length < 6) throw new Error(`${id} voices missing`);
    }
    return '154 阿尔托莉亚 · 155 亚历珊卓 · 156 埃尔芙琳黛 · 157 拉米斯';
  });
  await expect('MementoMori UI icon pack', async () => {
    for (const name of ['icon_home_on.png', 'icon_characters_on.png', 'icon_music.png', 'art_projector.png', 'music_play.png', 'paper_game.png', 'memento_logo_cn.png']) {
      if (!await exists(path.join(PUBLIC, 'assets/gameui', name))) throw new Error(name);
    }
    return 'original game icons + paper texture + Chinese wordmark';
  });
  await expect('cinematic title assets', async () => {
    for (const name of ['opening-clip.mp4', 'opening-poster.jpg', 'theme.m4a', 'title-poster.jpg', 'title-loop.mp4']) {
      if (!await exists(path.join(PUBLIC, 'assets/memento/title', name))) throw new Error(name);
    }
    return 'opening film + title loop + theme audio';
  });
  await expect('138 lament poems', async () => {
    for (const language of ['ja', 'en']) {
      const poems = JSON.parse(await fs.readFile(path.join(PUBLIC, 'assets/memento/lament', `${language}.json`), 'utf8')).characters;
      if (Object.keys(poems).length !== 138) throw new Error(`${language}: ${Object.keys(poems).length}`);
      for (const id of ['154', '155', '156', '157']) {
        if (!poems[id]?.stanzas?.length) throw new Error(`${language}: ${id} empty`);
      }
    }
    return '138 Japanese + 138 English stanzas';
  });
  await expect('138 character songs', async () => {
    const songs = JSON.parse(await fs.readFile(path.join(PUBLIC, 'assets/memento/songs.json'), 'utf8')).songs;
    if (Object.keys(songs).length !== 138) throw new Error(`expected 138, got ${Object.keys(songs).length}`);
    for (const id of ['CHR_000154', 'CHR_000155', 'CHR_000156', 'CHR_000157']) {
      if (!songs[String(Number(id.slice(-6)))]) throw new Error(`${id} song entry missing`);
    }
    return '138 songs · four new tracks included';
  });

  console.log('\n  memory archive');
  const manifestPath = path.join(MEMORY, 'manifest.json');
  let manifest = null;
  await expect('manifest', async () => {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (!manifest.totalChapters) throw new Error('no chapters');
    if (!manifest.totalVoices) throw new Error('no voices');
    return `${manifest.totalCharacters} characters · ${manifest.totalChapters} chapters · ${manifest.totalVoices} voices`;
  });
  const chapterFiles = [];
  await expect('chapter package', async () => {
    const dirs = await fs.readdir(path.join(MEMORY, 'chapters'));
    for (const cid of dirs.filter((name) => /^CHR_\d{6}$/.test(name))) {
      const files = await fs.readdir(path.join(MEMORY, 'chapters', cid));
      for (const file of files.filter((name) => /^\d{2}\.json$/.test(name))) {
        chapterFiles.push(path.join(MEMORY, 'chapters', cid, file));
      }
    }
    if (!chapterFiles.length) throw new Error('no chapter json');
    if (manifest && manifest.totalChapters !== chapterFiles.length) {
      throw new Error(`manifest ${manifest.totalChapters} != files ${chapterFiles.length}`);
    }
    return `${chapterFiles.length} chapter json`;
  });
  await expect('all chapters readable + voiced', async () => {
    let missingVoice = 0;
    let empty = 0;
    let beats = 0;
    for (const file of chapterFiles) {
      const chapter = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!chapter.beats?.length) { empty += 1; continue; }
      beats += chapter.beats.length;
      for (const beat of chapter.beats) {
        if (beat.voice) {
          const voicePath = path.join(MEMORY, beat.voice.replace(/^\.\//, ''));
          if (!await exists(voicePath)) missingVoice += 1;
        }
      }
    }
    if (missingVoice) throw new Error(`${missingVoice} referenced voices missing`);
    if (empty) throw new Error(`${empty} empty chapters`);
    return `${beats.toLocaleString('en-US')} beats · all referenced audio present`;
  });
  await expect('scene timelines', async () => {
    let pages = 0;
    let captions = 0;
    let layout = 0;
    const missingBgm = new Set();
    for (const file of chapterFiles) {
      const chapter = JSON.parse(await fs.readFile(file, 'utf8'));
      const timeline = chapter.timeline;
      if (!timeline || timeline.version < 3 || !timeline.pages?.length) throw new Error(`${file} has no v3 timeline`);
      pages += timeline.pages.length;
      for (const map of Object.values(timeline.layout || {})) layout += Object.keys(map || {}).length;
      for (const page of timeline.pages) {
        for (const cue of page.captions || []) if (!cue.off) captions += 1;
        for (const cue of [page.bgm]) {
          if (cue?.src && !await exists(path.join(PUBLIC, cue.src.replace(/^\//, '')))) missingBgm.add(cue.src);
        }
      }
    }
    if (missingBgm.size) throw new Error(`${missingBgm.size} BGM/SE files missing`);
    if (!pages || !captions) throw new Error('empty scene timeline');
    return `${chapterFiles.length} chapters · ${pages.toLocaleString('en-US')} pages · ${captions.toLocaleString('en-US')} lines · ${layout.toLocaleString('en-US')} layout slots`;
  });
  await expect('memory audio + particles', async () => {
    const map = JSON.parse(await fs.readFile(path.join(MEMORY, 'audio-map.json'), 'utf8'));
    for (const ref of [...Object.values(map.bgm || {}), ...Object.values(map.se || {})]) {
      if (ref.src && !await exists(path.join(PUBLIC, ref.src.replace(/^\//, '')))) throw new Error(ref.src);
    }
    if (!await exists(path.join(MEMORY, 'particles', 'memory_particle.png'))) throw new Error('memory_particle.png');
    return `${Object.keys(map.bgm || {}).length} BGM refs · particle texture`;
  });
  let voiceCount = 0;
  await expect('voice files', async () => {
    const chars = await fs.readdir(path.join(MEMORY, 'voice'));
    for (const cid of chars) {
      for (const section of await fs.readdir(path.join(MEMORY, 'voice', cid))) {
        const files = (await fs.readdir(path.join(MEMORY, 'voice', cid, section))).filter((name) => name.endsWith('.ogg'));
        voiceCount += files.length;
      }
    }
    if (manifest && voiceCount !== manifest.totalVoices) {
      throw new Error(`manifest ${manifest.totalVoices} != files ${voiceCount}`);
    }
    return `${voiceCount.toLocaleString('en-US')} OGG`;
  });
  await expect('story archive', async () => {
    const files = (await fs.readdir(path.join(MEMORY, 'stories'))).filter((name) => /^CHR_\d{6}\.json$/.test(name));
    if (files.length < 130) throw new Error(`only ${files.length}`);
    return `${files.length} story books`;
  });
  await expect('roster audit', async () => {
    const audit = JSON.parse(await fs.readFile(path.join(MEMORY, 'audit.json'), 'utf8'));
    if (!Array.isArray(audit.missing)) throw new Error('missing array');
    if (audit.missing.length !== 0) throw new Error(`${audit.missing.length} missing`);
    if (audit.luckykoi?.characters !== 138 || audit.game?.masterCharacters !== 138) {
      throw new Error(`local ${audit.luckykoi?.characters} / master ${audit.game?.masterCharacters}`);
    }
    return '138 local = 138 master · 0 missing';
  });

  console.log('\n  local server + API');
  let child = null;
  let startedHere = false;
  try {
    const probe = await fetch(`${BASE}/api/health`).catch(() => null);
    if (!probe?.ok) {
      child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
        cwd: ROOT,
        env: { ...process.env, ANEMONE_PORT: String(PORT) },
        stdio: 'ignore',
        windowsHide: true,
      });
      startedHere = true;
      if (!await waitServer()) throw new Error('server did not start');
    }
    await expect('GET /api/bootstrap', async () => {
      const data = await (await fetch(`${BASE}/api/bootstrap?refresh=1`)).json();
      if (!data.characters?.length) throw new Error('no characters');
      if (data.characters.length !== 138) throw new Error(`only ${data.characters.length} characters`);
      if (!data.memory?.totalChapters) throw new Error('no memory manifest');
      return `${data.characters.length} character models / ${data.memory.totalCharacters} memory records`;
    });
    await expect('GET /api/memory/chapter', async () => {
      const data = await (await fetch(`${BASE}/api/memory/chapter/CHR_000001/01`)).json();
      if (!data.beats?.length) throw new Error('no beats');
      return `${data.beats.length} beats`;
    });
    await expect('lyrics save + reset', async () => {
      const marker = `__CHECK_${Date.now()}`;
      const payload = { songId: '9999', language: 'ja', operation: 'save', lines: [{ time: 1, text: marker }] };
      const save = await (await fetch(`${BASE}/api/lyrics`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      })).json();
      if (!save.ok) throw new Error('save rejected');
      const state = await (await fetch(`${BASE}/api/bootstrap?refresh=1`)).json();
      if (state.lyrics?.songs?.['9999']?.ja?.lines?.[0]?.text !== marker) throw new Error('override not loaded');
      const reset = await (await fetch(`${BASE}/api/lyrics`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ songId: '9999', language: 'ja', operation: 'reset' }),
      })).json();
      if (!reset.ok) throw new Error('reset rejected');
      return 'round-trip OK';
    });
    await expect('lyrics override file', async () => {
      if (!await exists(path.join(ROOT, 'data', 'lyrics-overrides.json'))) throw new Error('missing');
      return 'data/lyrics-overrides.json';
    });
    await expect('lyrics prefixed keys · netease / local', async () => {
      const marker = `__CHECK_NE_${Date.now()}`;
      for (const songId of ['ne-1234567890', 'lm-mfa0test-track']) {
        const save = await (await fetch(`${BASE}/api/lyrics`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ songId, language: 'ja', operation: 'save', lines: [{ time: 2, text: marker }] }),
        })).json();
        if (!save.ok) throw new Error(`${songId} save rejected`);
        if (save.songs?.[songId]?.ja?.lines?.[0]?.text !== marker) throw new Error(`${songId} not stored`);
        const reset = await (await fetch(`${BASE}/api/lyrics`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ songId, language: 'ja', operation: 'reset' }),
        })).json();
        if (!reset.ok || reset.songs?.[songId]) throw new Error(`${songId} reset failed`);
      }
      return 'ne-* / lm-* round-trip OK';
    });
    // 音乐平台：网易云与 QQ 音乐都走同源 /api/*，未登录时给出明确的 401 / 空歌单。
    await expect('music platforms', async () => {
      const qqStatus = await (await fetch(`${BASE}/api/qq/status`)).json();
      if (!qqStatus.ok) throw new Error('QQ status rejected');
      const service = qqStatus.service || {};
      if (!['running', 'idle', 'unavailable', 'error'].includes(service.state)) {
        throw new Error(`unexpected qq service state ${service.state}`);
      }
      const qqSearch = await (await fetch(`${BASE}/api/qq/search?q=%E6%99%B4%E5%A4%A9&limit=2`)).json();
      const tracks = Array.isArray(qqSearch.tracks) ? qqSearch.tracks.length : 0;
      const neStatus = await (await fetch(`${BASE}/api/netease/status`)).json();
      if (!neStatus || typeof neStatus.ok !== 'boolean') throw new Error('netease status broken');
      return `qq ${service.state} · search ${tracks} · netease ${neStatus.bound ? 'bound' : 'anonymous'}`;
    });
    // 桌面壁纸：helper 源码要在，能不能编译留给运行时判断。
    await expect('wallpaper helper source', async () => {
      const source = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'wallpaper', 'wallpaper-helper.cs'), 'utf8');
      for (const keyword of ['SetParent', 'WorkerW', 'SHELLDLL_DefView', 'WH_MOUSE_LL']) {
        if (!source.includes(keyword)) throw new Error(`helper missing ${keyword}`);
      }
      const controller = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'wallpaper.cjs'), 'utf8');
      if (!controller.includes('createWallpaperController')) throw new Error('controller missing');
      return 'SetParent · WorkerW · 鼠标钩子 · 看门狗';
    });
    // 壁纸模式的面板是独立置顶窗口：桌面被盖住时仍然能点。
    await expect('dock 置顶窗口', async () => {
      const dockModule = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'dock.cjs'), 'utf8');
      for (const keyword of ['screen-saver', 'getCursorScreenPoint', 'cursorOnDesktop']) {
        if (!dockModule.includes(keyword)) throw new Error(`dock.cjs missing ${keyword}`);
      }
      const dockPage = await fs.readFile(path.join(ROOT, 'public', 'dock.html'), 'utf8');
      for (const keyword of ['wallpaperDock', 'data-dock="lyrics"', 'src/dock.js']) {
        if (!dockPage.includes(keyword)) throw new Error(`dock.html missing ${keyword}`);
      }
      const mainSource = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'main.cjs'), 'utf8');
      for (const keyword of ['createDockWindow', 'dock:action', 'syncDockVisibility']) {
        if (!mainSource.includes(keyword)) throw new Error(`main missing ${keyword}`);
      }
      return 'floating dock · passthrough · cursor watchdog';
    });
    // 壁纸模式的操作面板：右上可伸缩、锁定拖拽、隐藏歌词、点击不穿透。
    await expect('wallpaper dock + passthrough', async () => {
      const helper = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'wallpaper', 'wallpaper-helper.cs'), 'utf8');
      for (const keyword of ['IsDesktopUnderCursor', 'WindowFromPoint', 'IsDeniedUiClass', 'IsDesktopRoot']) {
        if (!helper.includes(keyword)) throw new Error(`helper missing ${keyword}`);
      }
      // 设置项现在住在 settings-panel.js（内嵌页与独立设置窗共用同一份）。
      const panel = await fs.readFile(path.join(ROOT, 'public', 'src', 'settings-panel.js'), 'utf8');
      for (const keyword of ['wallpaperMouse', 'wallpaperHideLyrics', 'wallpaperAutoStart']) {
        if (!panel.includes(keyword)) throw new Error(`settings panel missing ${keyword}`);
      }
      const appSource = await fs.readFile(path.join(ROOT, 'public', 'src', 'app.js'), 'utf8');
      for (const keyword of ['applyWallpaperLyrics', 'dock?.onAction', "classList.contains('is-wallpaper')"]) {
        if (!appSource.includes(keyword)) throw new Error(`app missing ${keyword}`);
      }
      return 'dock · lyrics toggle · pan lock · desktop-only forwarding';
    });
    // 启动体验：重复启动只放一秒片头、壁纸模式自动进入、托盘能唤回窗口。
    await expect('startup shortcuts', async () => {
      const intro = await fs.readFile(path.join(ROOT, 'public', 'src', 'bootintro.js'), 'utf8');
      for (const keyword of ['QUICK_CROSSFADE_AT', 'scheduleAutoStart', 'pendingAutoStart']) {
        if (!intro.includes(keyword)) throw new Error(`bootintro missing ${keyword}`);
      }
      const appSource = await fs.readFile(path.join(ROOT, 'public', 'src', 'app.js'), 'utf8');
      if (!appSource.includes("Storage.read('skipIntro'")) throw new Error('skip-intro setting missing');
      if (!appSource.includes('anemone:actor-ready')) throw new Error('perf marks missing');
      const mainSource = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'main.cjs'), 'utf8');
      for (const keyword of ['createTray', 'refreshTrayMenu']) {
        if (!mainSource.includes(keyword)) throw new Error(`main missing ${keyword}`);
      }
      return 'quick intro · auto start · skip setting · tray';
    });
    // 游戏同步：扫描要能读出母库与 catalog 的对照结果（没有游戏本体时只验证守卫）。
    await expect('game sync · scan', async () => {
      const guarded = await fetch(`${BASE}/api/game/config`);
      if (guarded.status !== 403) throw new Error(`unprotected: ${guarded.status}`);
      const config = await (await fetch(`${BASE}/api/game/config`, { headers: { 'x-anemone-pet': '1' } })).json();
      if (!config.ok) throw new Error('config rejected');
      if (!config.environment?.python) throw new Error('no environment report');
      const scan = await (await fetch(`${BASE}/api/game/scan`, {
        method: 'POST', headers: { 'x-anemone-pet': '1', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })).json();
      if (scan.ok) {
        if (!scan.counts || typeof scan.counts.local !== 'number') throw new Error('scan counts missing');
        return `local ${scan.counts.local} · master ${scan.counts.master} · missing ${scan.counts.missing}`;
      }
      return `no game install · ${String(scan.reason || '').slice(0, 60)}`;
    });
    // 界面字号：样式表里不该再有不受 --font-scale 控制的 px 字号。
    await expect('font scale tokens', async () => {
      const files = ['app.css', 'game-ui.css', 'echo.css', 'pet.css'];
      const offenders = [];
      let tokens = 0;
      for (const name of files) {
        const css = await fs.readFile(path.join(ROOT, 'public', 'styles', name), 'utf8');
        // 字号变量本身也要缩放：--echo-label / --echo-lead 是 echo.css 里的字号 token。
        for (const match of css.matchAll(/(--[\w-]*(?:label|lead)[\w-]*)\s*:\s*([^;}]+)/g)) {
          tokens += 1;
          if (!match[2].includes('--font-scale')) offenders.push(`${name}: ${match[1]}`);
        }
        for (const match of css.matchAll(/font-size\s*:\s*([^;}]+)/g)) {
          const value = match[1].trim();
          if (value.includes('--font-scale') || value.includes('inherit') || value.includes('em')) continue;
          // 引用字号 token 的写法等价于已经缩放过了（token 上面检查过）。
          if (/^var\(--[\w-]*(?:label|lead)[\w-]*\)$/.test(value)) continue;
          offenders.push(`${name}: ${value.slice(0, 40)}`);
        }
      }
      if (offenders.length) throw new Error(`${offenders.length} unscaled · ${offenders[0]}`);
      return `all font sizes scale with --font-scale (${tokens} tokens)`;
    });
    // 界面缩放：模块、设置项、主进程窗口缩放、IPC 桥都得齐。
    await expect('ui scale wiring', async () => {
      const module = await fs.readFile(path.join(PUBLIC, 'src', 'ui-scale.js'), 'utf8');
      for (const token of ['UI_SCALE_MIN', 'UI_SCALE_MAX', 'applyUiScale', 'readUiScaleReport']) {
        if (!module.includes(token)) throw new Error(`ui-scale.js missing ${token}`);
      }
      // 设置项住在共享的 settings-panel.js：内嵌设置页与独立设置窗是同一份 DOM。
      const panel = await fs.readFile(path.join(PUBLIC, 'src', 'settings-panel.js'), 'utf8');
      for (const key of ['uiScaleMode', 'uiScale']) {
        if (!panel.includes(`"${key}"`) && !panel.includes(`'${key}'`)) {
          throw new Error(`settings-panel.js missing ${key}`);
        }
      }
      const renderer = await fs.readFile(path.join(PUBLIC, 'src', 'app.js'), 'utf8');
      if (!renderer.includes("from './ui-scale.js'")) throw new Error('app.js does not import ui-scale.js');
      for (const token of ['setUiScaleMode', 'setUiScalePercent', 'watchUiScale']) {
        if (!renderer.includes(token)) throw new Error(`app.js missing ${token}`);
      }
      const main = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'main.cjs'), 'utf8');
      for (const token of ['ui:scale:set', 'setZoomFactor', 'autoUiScalePercent', 'petBaseSize']) {
        if (!main.includes(token)) throw new Error(`main.cjs missing ${token}`);
      }
      const preload = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'preload.cjs'), 'utf8');
      if (!preload.includes('ui:scale')) throw new Error('preload.cjs missing display bridge');
      return 'renderer + settings panel + main process';
    });
    // 主动搭话：间隔设置、共用存储键、桌宠窗口自动播放策略三处都得在。
    await expect('proactive interval wiring', async () => {
      const dialogue = await fs.readFile(path.join(PUBLIC, 'src', 'pet-dialogue.js'), 'utf8');
      for (const token of [
        'PROACTIVE_INTERVAL_MIN', 'PROACTIVE_INTERVAL_MAX', 'PROACTIVE_INTERVAL_DEFAULT',
        'readProactiveInterval', 'writeProactiveInterval',
        // 开关与间隔必须共用一个键：以前设置面板写 proactive、桌宠窗口写 petProactive，
        // 一边关掉另一边照旧开口。
        'readProactiveEnabled', 'writeProactiveEnabled', 'PROACTIVE_STORE_KEY',
        // 主动开口前要预热引擎，否则只剩文字没有声音。
        'warm-voice',
      ]) {
        if (!dialogue.includes(token)) throw new Error(`pet-dialogue.js missing ${token}`);
      }
      // 合成函数在主动搭话时拿不到 AbortSignal（没有 controller），必须用可选链。
      // 先剥掉注释（说明文字会引用这个写法本身），再按函数边界切出函数体。
      const stripComments = (source) => source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const clean = stripComments(dialogue);
      const blocks = clean.split(/\n  (?:async )?function /).slice(1);
      const targets = blocks.filter((block) => /^synthesize(?:Blob)?\(/.test(block));
      if (targets.length < 2) throw new Error(`expected 2 synthesize helpers, found ${targets.length}`);
      for (const block of targets) {
        if (/(^|[^?.])signal\.throwIfAborted\(\)/.test(block)) {
          throw new Error('synthesize() calls signal.throwIfAborted() without optional chaining');
        }
      }
      const panel = await fs.readFile(path.join(PUBLIC, 'src', 'settings-panel.js'), 'utf8');
      for (const token of ['proactiveInterval', 'readProactiveEnabled', 'writeProactiveInterval']) {
        if (!panel.includes(token)) throw new Error(`settings-panel.js missing ${token}`);
      }
      const petHtml = await fs.readFile(path.join(PUBLIC, 'pet.html'), 'utf8');
      if (!petHtml.includes('id="petProactiveInterval"')) throw new Error('pet.html missing interval slider');
      const petJs = await fs.readFile(path.join(PUBLIC, 'src', 'pet.js'), 'utf8');
      if (!petJs.includes('petProactiveInterval')) throw new Error('pet.js does not wire the interval slider');
      // 桌宠要能无手势出声：窗口必须带 autoplayPolicy。
      const main = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'main.cjs'), 'utf8');
      const policies = (main.match(/autoplayPolicy: 'no-user-gesture-required'/g) || []).length;
      if (policies < 5) throw new Error(`main.cjs has ${policies}/5 autoplayPolicy entries`);
      return 'interval + shared store + autoplay policy';
    });
    // 打字机：文字速度要跟语音时长走，两端共用一套节拍。
    await expect('typewriter sync wiring', async () => {
      const module = await fs.readFile(path.join(PUBLIC, 'src', 'typewriter.js'), 'utf8');
      for (const token of ['typeText', 'audioDuration', 'syncToDuration', 'countSpeechUnits']) {
        if (!module.includes(token)) throw new Error(`typewriter.js missing ${token}`);
      }
      const dialogue = await fs.readFile(path.join(PUBLIC, 'src', 'pet-dialogue.js'), 'utf8');
      if (!dialogue.includes("from './typewriter.js'")) throw new Error('pet-dialogue.js does not import typewriter.js');
      for (const token of ['syncToDuration', 'audioDuration']) {
        if (!dialogue.includes(token)) throw new Error(`pet-dialogue.js missing ${token}`);
      }
      // 打字推进时不能重置气泡/字幕的收起计时器。
      const petJs = await fs.readFile(path.join(PUBLIC, 'src', 'pet.js'), 'utf8');
      if (!petJs.includes('{ typing = false }')) throw new Error('pet.js showBubble ignores typing flag');
      const renderer = await fs.readFile(path.join(PUBLIC, 'src', 'app.js'), 'utf8');
      if (!renderer.includes('{ typing = false }')) throw new Error('app.js showStageCaption ignores typing flag');
      // 多段必须合并成一条连续的话：以前逐段串行，段间会空 1~1.5 秒。
      const dialogueSrc = await fs.readFile(path.join(PUBLIC, 'src', 'pet-dialogue.js'), 'utf8');
      if (!/lines\.join\('\\n'\)/.test(dialogueSrc)) {
        throw new Error('presentSegments does not merge segments into one continuous text');
      }
      if (!dialogueSrc.includes('extendTo')) {
        throw new Error('presentSegments cannot extend typing when a later segment lags');
      }
      // 打字机要能顺延（后段语音晚到）而不倒退。
      const typewriter = await fs.readFile(path.join(PUBLIC, 'src', 'typewriter.js'), 'utf8');
      if (!typewriter.includes('extendTo')) throw new Error('typewriter.js missing extendTo');
      return 'typewriter + merged segments + both caption surfaces';
    });
    // 字幕模式：DOM 层、渲染函数、样式、设置项都要在（我们这条线的功能）。
    await expect('cinema subtitle wiring', async () => {
      const html = await fs.readFile(path.join(PUBLIC, 'index.html'), 'utf8');
      if (!html.includes('id="cinemaCaption"')) throw new Error('index.html missing #cinemaCaption');
      const renderer = await fs.readFile(path.join(PUBLIC, 'src', 'app.js'), 'utf8');
      for (const token of ['renderCinemaCaption', 'cinemaTranslationFor', 'applyLyricDisplay', 'loadCinemaTranslation']) {
        if (!renderer.includes(token)) throw new Error(`app.js missing ${token}`);
      }
      const echo = await fs.readFile(path.join(PUBLIC, 'styles', 'echo.css'), 'utf8');
      for (const token of ['.cinema-caption__main', '.cinema-caption__sub', 'is-lyrics-cinema']) {
        if (!echo.includes(token)) throw new Error(`echo.css missing ${token}`);
      }
      const panel = await fs.readFile(path.join(PUBLIC, 'src', 'settings-panel.js'), 'utf8');
      if (!panel.includes('lyricDisplay')) throw new Error('settings-panel.js missing lyricDisplay');
      return 'caption layer + translation + settings row';
    });
    // 高保真音频：原生引擎的加载层、IPC 白名单、preload 通道、设置页都要在位。
    await expect('hifi audio wiring', async () => {
      const engine = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'audio-engine.cjs'), 'utf8');
      for (const token of ['anemone_audio_node.node', 'EnumerateDevices', 'SetOutputBackend', 'SetOutputConfig']) {
        if (!engine.includes(token)) throw new Error(`audio-engine.cjs missing ${token}`);
      }
      const host = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'audio-engine-host.cjs'), 'utf8');
      if (!host.includes('audio-engine.cjs')) throw new Error('audio-engine-host.cjs missing engine entry');
      const main = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'main.cjs'), 'utf8');
      for (const token of ["'audio:overview'", "'audio:call'", 'ensureAudioEngine']) {
        if (!main.includes(token)) throw new Error(`main.cjs missing ${token}`);
      }
      const preload = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'preload.cjs'), 'utf8');
      if (!preload.includes('audio:')) throw new Error('preload.cjs missing audio bridge');
      const panel = await fs.readFile(path.join(PUBLIC, 'src', 'settings-panel.js'), 'utf8');
      for (const token of ["id: 'audio'", 'refreshAudio', 'selectAudioBackend', 'selectAudioDsd']) {
        if (!panel.includes(token)) throw new Error(`settings-panel.js missing ${token}`);
      }
      // 均衡器 / 耳机补偿：图形推子、参量表格、OPRA 目录、完整 DSP 下发
      for (const token of ['applyDsp', 'buildDspConfig', 'GRAPHIC_FREQS', 'renderEqGraphic', 'renderEqParametric', 'searchOpra', 'applyOpra']) {
        if (!panel.includes(token)) throw new Error(`settings-panel.js missing ${token}`);
      }
      // EQ 处理器要求主开关 dspEnabled 同时为真，缺了等于没接
      if (!panel.includes('dspEnabled')) throw new Error('settings-panel.js must send dspEnabled with EQ');
      const opra = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'opra-catalog.cjs'), 'utf8');
      for (const token of ['opra.roonlabs.net', 'peak_dip', 'low_shelf', 'high_shelf', 'parseCatalog']) {
        if (!opra.includes(token)) throw new Error(`opra-catalog.cjs missing ${token}`);
      }
      if (!main.includes("'opra:search'")) throw new Error('main.cjs missing opra:search');
      if (!preload.includes('opra:')) throw new Error('preload.cjs missing opra bridge');
      // 外部数据导入：APO / 曲线 / JSON
      const importer = await fs.readFile(path.join(PUBLIC, 'src', 'eq-import.js'), 'utf8');
      for (const token of ['parseApoText', 'parseFreqCurve', 'fitCurveToBands', 'importEqText']) {
        if (!importer.includes(token)) throw new Error(`eq-import.js missing ${token}`);
      }
      if (!panel.includes('importEqText') || !panel.includes('importEq')) {
        throw new Error('settings-panel.js must wire the EQ importer');
      }
      return 'native engine loader + IPC whitelist + EQ/parametric/OPRA/import';
    });
    // 更新：在线检查（GitHub release）+ 离线补丁包（zip + manifest + 逐文件 sha256）
    await expect('update pipeline', async () => {
      const updater = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'updater.cjs'), 'utf8');
      for (const token of ['api.github.com', 'releases/latest', 'anemone-patch', 'sha256', 'safeRelative', 'relaunch']) {
        if (!updater.includes(token)) throw new Error(`updater.cjs missing ${token}`);
      }
      const main = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'main.cjs'), 'utf8');
      for (const token of ["'updates:check'", "'updates:pick'", "'updates:apply'", "'updates:relaunch'", 'createUpdater']) {
        if (!main.includes(token)) throw new Error(`main.cjs missing ${token}`);
      }
      const preload = await fs.readFile(path.join(ROOT, 'app', 'desktop', 'preload.cjs'), 'utf8');
      for (const token of ['updates:', 'check:', 'pick:', 'inspect:', 'download:', 'apply:']) {
        if (!preload.includes(token)) throw new Error(`preload.cjs missing ${token}`);
      }
      const panel = await fs.readFile(path.join(PUBLIC, 'src', 'settings-panel.js'), 'utf8');
      for (const token of ['data-settings-pane="update"', 'data-update-check', 'data-update-pick', 'data-update-apply', 'anemone?.updates']) {
        if (!panel.includes(token)) throw new Error(`settings-panel.js missing ${token}`);
      }
      const builder = await fs.readFile(path.join(ROOT, 'tools', 'build-patch.mjs'), 'utf8');
      for (const token of ['writeZip', 'anemone-patch', 'public/assets']) {
        if (!builder.includes(token)) throw new Error(`build-patch.mjs missing ${token}`);
      }
      // zip 读写往返：应用侧读的和打包工具写的是同一份实现。
      const { createRequire } = await import('node:module');
      const require = createRequire(import.meta.url);
      const { writeZip, readZip } = require(path.join(ROOT, 'app', 'desktop', 'zip.cjs'));
      const sample = writeZip([
        { name: 'manifest.json', data: JSON.stringify({ format: 'anemone-patch', version: '1.2.3' }) },
        { name: 'public/src/app.js', data: 'x'.repeat(4096) },
      ]);
      const back = readZip(sample);
      if (back.get('manifest.json')?.toString('utf8') !== JSON.stringify({ format: 'anemone-patch', version: '1.2.3' })) {
        throw new Error('zip manifest round-trip failed');
      }
      if (back.get('public/src/app.js')?.length !== 4096) throw new Error('zip payload round-trip failed');
      return 'release check + zip patch + per-file sha256 + settings UI';
    });
  } catch (error) {
    fail('server checks', error.message);
  } finally {
    if (startedHere && child) child.kill();
  }

  console.log(`\n  ${checks - failures}/${checks} checks passed${failures ? ` · ${failures} failed` : ''}\n`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
