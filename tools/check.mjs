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
