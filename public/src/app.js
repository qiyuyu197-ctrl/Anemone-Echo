import {
  $, $$, clamp, esc, fetchJson, fmtTime, roman, sanitizeName, Storage, restoreDesktopPreferences,
} from './util.js';
import { sfx } from './sfx.js';
import { AudioBus } from './audio.js';
import { Live2DActor } from './live2d.js';
import {
  LyricBook, LyricsEditor, bindLyricBrowse, highlightLyric, parseLrc, renderLyrics, toLrc,
} from './lyrics.js';
import { MemoryTheater } from './memory.js';
import { StageFx } from './stagefx.js';
import { bootIntro } from './bootintro.js';
import { bindPetDialogue } from './pet-dialogue.js';
import { createNeteasePage, Netease } from './netease.js';
import { createQqPage, Qq } from './qq.js';
import { LocalMedia } from './local-media.js';
import { PlayQueue, normalizePlayMode } from './play-queue.js';
import { isPresentationActive, registerPresentationProvider } from './presentation.js';
import { mountSettingsPanel } from './settings-panel.js';
import { bindPersonaStudio } from './persona-studio.js';
import {
  applyFontScale, normalizeFontScale, readFontScale,
} from './font-scale.js';
import {
  UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_STEP, UI_SCALE_MODE_MANUAL,
  applyUiScale, describeUiScale, estimateAutoUiScale, normalizeUiScaleMode,
  normalizeUiScalePercent, readUiScalePref, readUiScaleReport, uiScaleSupported,
  watchUiScale, writeUiScalePref,
} from './ui-scale.js';
import {
  VOICE_LANGS, characterHasUsVoice, memoryVoiceUrl, mypageVoiceUrl, normalizeVoiceLang,
  voiceLangAvailable,
} from './voice-lang.js';

// The title card starts painting immediately, before the library loads.
await restoreDesktopPreferences();
// 界面字号要在第一帧就用上，否则开场会先按 100% 画一遍再跳一下。
applyFontScale(readFontScale());
// 界面缩放（整个页面）：主进程在窗口创建时已经按偏好设好缩放，这里只把状态对齐，
// 顺手把主进程那份写回 localStorage，两个文档今后就不会各说各话。
const uiScaleBootReport = await readUiScaleReport();
const uiScaleBootPref = uiScaleBootReport
  ? {
    mode: normalizeUiScaleMode(uiScaleBootReport.mode),
    percent: normalizeUiScalePercent(uiScaleBootReport.percent),
  }
  : readUiScalePref();
writeUiScalePref(uiScaleBootPref);
// A user-imported opening theme is only needed once the title card is up; do not
// block the first frame on the IndexedDB lookup.
const openingThemePromise = LocalMedia.themeUrl().catch(() => ({ url: '' }));
// 开场只在第一次完整播；之后一秒钟过场，壁纸模式连过场都省掉（没人守在屏幕前点）。
const introSeen = Storage.read('introSeen', false) === true;
const skipIntro = Storage.read('skipIntro', false) === true;
const wallpaperBoot = Boolean(window.anemone?.wallpaper);
// 开场与 boot 都想知道壁纸状态，只问一次主进程。
const wallpaperBootState = wallpaperBoot
  ? await window.anemone.wallpaper.state().catch(() => null)
  : null;
const wallpaperEnabledAtBoot = Boolean(wallpaperBootState?.enabled);
bootIntro.init({
  themeUrl: '',
  quick: introSeen,
  autoStart: wallpaperEnabledAtBoot && !skipIntro,
  skip: skipIntro,
});
openingThemePromise.then((theme) => {
  if (theme?.url) bootIntro.setThemeSource(theme.url);
}).catch(() => {});

const PAGE_META = {
  stage: { kicker: 'MEMENTO THEATRE', title: '回声舞台' },
  songs: { kicker: 'SONG CODEX', title: '角色歌曲书' },
  playlists: { kicker: 'NETEASE PLAYLISTS', title: '网易云歌单' },
  memory: { kicker: 'MEMORY ARCHIVE', title: '回忆剧场' },
  archive: { kicker: 'THE COMPLETE ROSTER', title: '角色档案' },
  sync: { kicker: 'GAME ↔ LIBRARY', title: '角色同步检查' },
};

const PLAYLIST_STORE = 'customPlaylists';
const PLAYLIST_ACTIVE_STORE = 'playlistId';

// The old switch meant "keep rotating while presented"; the new one means the
// opposite. Migrate once so an explicit old preference keeps its behavior.
function readPresentationStop() {
  const stored = Storage.read('presentationStop', null);
  if (stored !== null) return stored === true;
  const legacyRotate = Storage.read('presentationRotate', null);
  if (legacyRotate === null) return false;
  const stop = legacyRotate === false;
  Storage.write('presentationStop', stop);
  Storage.remove('presentationRotate');
  return stop;
}

const state = {
  boot: null,
  characters: [],
  characterById: new Map(),
  localCharacters: [],
  songs: [],
  songByChar: new Map(),
  songByNumber: new Map(),
  memory: null,
  memoryCharacters: [],
  audit: null,
  route: 'stage',
  characterId: '',
  songId: '',
  language: Storage.read('language', 'ja') === 'en' ? 'en' : 'ja',
  lines: [],
  activeLyric: -1,
  onlineLines: [],
  onlineBaseLines: [],
  onlineLyricsLoaded: false,
  songMode: normalizePlayMode(Storage.read('songMode', 'list')),
  scale: clamp(Storage.read('scale', 100), 62, 180),
  fontScale: readFontScale(),
  uiScaleMode: uiScaleBootPref.mode,
  uiScalePercent: uiScaleBootPref.percent,
  uiScaleReport: uiScaleBootReport,
  volume: clamp(Storage.read('volume', 78), 0, 100),
  memoryLang: Storage.read('memoryLang', 'cn') === 'jp' ? 'jp' : 'cn',
  voiceLang: normalizeVoiceLang(Storage.read('voiceLang', 'jp')),
  voiceInfo: null,
  sfx: Storage.read('sfx', true) !== false,
  autoMemory: Storage.read('autoMemory', true) !== false,
  low: Storage.read('lowMode', false) === true,
  readMap: Storage.read('memoryRead', {}),
  memoryPosition: Storage.read('memoryPosition', null),
  memoryCharacterId: '',
  playlists: readPlaylists(),
  playlistId: Storage.read('playlistId', '') || '',
  playlistAdding: '',
  playlistPickSong: 0,
  songStyles: Storage.read('songStyles', {}),
  stylePreference: Storage.read('stylePreference', []),
  styleEditSong: 0,
  characterMusicBound: Storage.read('characterMusicBound', true) !== false,
  pendingFollowCharacter: '',
  followSuppressedSong: '',
  presentationStop: readPresentationStop(),
  playbackFade: Storage.read('playbackFade', true) !== false,
  wallpaperVisible: false,
  songQueue: null,
  queuePlaylistId: '',
  upNext: [],
  songFilter: 'ja',
  archiveFilter: 'all',
  archiveQuery: '',
  assetAudit: null,
  personaCache: new Map(),
  poemCache: new Map(),
  poemLanguage: Storage.read('poemLanguage', 'ja') === 'en' ? 'en' : 'ja',
  actorToken: 0,
  settingsOpen: false,
  currentViewLoaded: new Set(),
  stageChatVoice: Storage.read('stageChatVoice', true) !== false,
  musicPlatform: Storage.read('musicPlatform', 'netease') === 'qq' ? 'qq' : 'netease',
};

let stageActor = null;
let stageCaptionTimer = 0;
const stageVoice = Symbol('stage voice');
let stageFx = null;
let stageFxReady = null;
let bootFinished = false;
let playerWindowTimer = 0;
let playlistWindowTimer = 0;
let audio = null;
let lyricBook = null;
let editor = null;
let memoryTheater = null;
let personaStudio = null;
let memoryActor = null;
let stageChat = null;
let settingsPanel = null;
let neteasePage = null;
let qqPage = null;
let onlinePlayback = null;
let localPlayback = null;
const charQueue = new PlayQueue([], { mode: state.songMode, keyOf: (song) => song?.number });
const onlineQueue = new PlayQueue([], { mode: state.songMode, keyOf: (track) => track?.id });
const localQueue = new PlayQueue([], { mode: state.songMode, keyOf: (track) => track?.id });
const queueSignatures = { char: '', online: '', local: '' };

/**
 * 「展示」只指用户主动把界面收成纯展示态：隐藏界面（H / is-bare）或回忆剧场。
 * 只是待在舞台上、或桌面上挂着壁纸，都不算展示 —— 那时候音乐必须照常往下走，
 * 否则「展示时停止轮换」一开，在线曲目（网易云 / QQ）就会永远单曲循环。
 */
function isShowcasing() {
  // is-bare 挂在 #app 上（H 键 / 眼睛按钮），回忆剧场把 is-theater 挂到 body。
  const app = document.getElementById('app');
  return Boolean(app?.classList.contains('is-bare')) || document.body.classList.contains('is-theater');
}

registerPresentationProvider('stage', {
  isPresenting: () => !document.body.classList.contains('is-wallpaper')
    && isShowcasing()
    && document.visibilityState === 'visible',
});
registerPresentationProvider('wallpaper', {
  isPresenting: async () => {
    if (!document.body.classList.contains('is-wallpaper')) return false;
    // 桌面是否被别的窗口盖住，只用来同步降帧；它不再决定"停轮换"。
    const probe = await window.anemone?.presentation?.covered?.();
    if (probe && typeof probe.visible === 'boolean') state.wallpaperVisible = probe.visible;
    return isShowcasing();
  },
});

function syncQueue(queue, slot, items, currentKey, mode) {
  const signature = items.map((item) => String(queue.keyOf(item))).join('\u0001');
  if (queueSignatures[slot] !== signature) {
    queue.setItems(items, { current: currentKey });
    queueSignatures[slot] = signature;
  } else if (currentKey !== undefined && currentKey !== null && currentKey !== '') {
    queue.selectByKey(currentKey);
  }
  queue.setMode(mode);
  return queue;
}
let localTracks = [];
let lyricLoopTimer = 0;
let scheduleRefresh = null;

function toast(message, ms = 3200) {
  const stack = $('#toastStack');
  if (!stack) return;
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = message;
  stack.append(node);
  setTimeout(() => {
    node.classList.add('is-out');
    setTimeout(() => node.remove(), 260);
  }, ms);
}

function bootLog(message, progress) {
  const log = $('#bootLog');
  const line = $('#bootLine');
  if (log) log.textContent = message;
  if (line && Number.isFinite(progress)) line.style.width = `${clamp(progress, 0, 100)}%`;
}

function songTitle(song, language = state.language) {
  return song?.title?.[language] || song?.title?.ja || song?.title?.en || 'Untitled Echo';
}

function songArtist(song, language = state.language) {
  return song?.artist?.[language] || song?.artist?.ja || song?.artist?.en || 'MementoMori';
}

function characterForSong(song) {
  return state.characterById.get(song?.characterId) || null;
}

function normalizeAssetPath(value) {
  const text = String(value || '');
  if (!text) return '';
  if (/^(?:https?:|data:|\/)/i.test(text)) return text;
  return `/assets/memento/${text.replace(/^\.\//, '')}`;
}

function artOf(character) {
  return normalizeAssetPath(character?.art) || (character?.hasModel ? `/assets/memento/art/${character.id}.png` : '');
}

function thumbOf(character) {
  return normalizeAssetPath(character?.thumb) || artOf(character) || '';
}

function songForCharacter(characterId) {
  return state.songByChar.get(characterId) || null;
}

function currentCharacter() {
  return state.characterById.get(state.characterId) || null;
}

function currentSong() {
  return state.songByNumber.get(String(state.songId)) || null;
}

function songAudioUrl(song, language = state.language) {
  return song?.audio?.[language] || song?.audio?.ja || song?.audio?.en || '';
}

function songLanguageAvailable(song, language) {
  return Boolean(song?.audio?.[language] || song?.lrc?.[language]);
}

function isRead(cid, episode) {
  return Boolean(state.readMap?.[cid]?.[episode]);
}

function markRead(cid, episode) {
  if (!state.readMap[cid]) state.readMap[cid] = {};
  state.readMap[cid][episode] = true;
  Storage.write('memoryRead', state.readMap);
}

function initAudio() {
  audio = new AudioBus({
    onTime: handleAudioTime,
    onEnded: handleSongEnded,
    onError: (error) => {
      console.warn('[audio]', error);
      toast(localPlayback
        ? '本地音频播放失败：文件可能已损坏，或这个格式当前解码器不支持。'
        : onlinePlayback
          ? '网易云音频加载失败：可能没有版权、登录失效，或这首歌暂时没有可用音源。'
          : '音轨加载失败，请检查 assets 目录是否完整。', 4200);
    },
    onState: handleAudioState,
  });
  audio.setVolume(state.volume / 100);
  audio.setFadeEnabled(state.playbackFade);
}

function handleAudioState({ playing }) {
  if (typeof playing === 'boolean') {
    $('.playerbar')?.classList.toggle('is-playing', playing);
    syncStageMouth();
    updatePlayButtons();
    neteasePage?.syncPlaying(onlinePlayback?.track?.id || '', playing);
  qqPage?.syncPlaying(onlinePlayback?.track?.id || '', playing);
    renderLocalMediaPlaying();
  }
}

function syncStageMouth() {
  const actor = stageActor;
  if (!actor) return;
  const poemOpen = !$('#poemSheet')?.hidden;
  if (audio.voicePlayback?.actor === actor) {
    // 她在说话（点她 / 对话语音）：保留人声驱动的口型，除非诗页正盖在前面。
    actor.setMouthMuted?.(poemOpen);
    return;
  }
  // 歌曲不再驱赶舞台口型：跟着音乐响度张嘴看着像在对口型唱歌，
  // 抒情诗/歌曲播放时用户希望她安静地听。人声口型仍然保留。
  audio.detachAnalyser(actor);
  const songPlaying = state.route === 'stage' && audio.songPlaying;
  actor.setMouthMuted?.(poemOpen || songPlaying);
}

function clearStageSpeech() {
  audio?.stopVoice(stageVoice);
  clearTimeout(stageCaptionTimer);
  $('#theatreCaption')?.classList.remove('is-on');
}

function handleAudioTime(current, duration) {
  renderPlaybackProgress(current, duration);
  updateActiveLyric(current);
}

function renderPlaybackProgress(current, duration) {
  const d = Number(duration) || 0;
  const t = Number(current) || 0;
  const percent = d > 0 ? clamp((t / d) * 100, 0, 100) : 0;
  const fill = $('#progressFill');
  const thumb = $('#progressThumb');
  if (fill) fill.style.width = `${clamp(percent, 0, 100)}%`;
  if (thumb) thumb.style.left = `${clamp(percent, 0, 100)}%`;
  $('#playerRing')?.style.setProperty('stroke-dashoffset', String(100 - percent));
  $('#progress')?.setAttribute('aria-valuenow', String(Math.round(percent)));
  $('#progress')?.setAttribute('aria-valuetext', `${fmtTime(t)} / ${fmtTime(d)}`);
  const nowNode = $('#timeNow');
  const totalNode = $('#timeTotal');
  if (nowNode) nowNode.textContent = fmtTime(t);
  if (totalNode) totalNode.textContent = fmtTime(d);
}

function replayCurrentSong() {
  audio.seek(0);
  audio.playSong().catch(() => {});
}

async function handleSongEnded() {
  // 这一首结束了：先解除“跟着歌曲闭嘴”的状态，下一首真正开播时会再按上。
  syncStageMouth();
  if (state.songMode === 'single') {
    replayCurrentSong();
    return;
  }
  if (state.presentationStop) {
    const held = await isPresentationActive();
    if (audio.songPlaying) return; // the user skipped while we were probing
    if (held) {
      replayCurrentSong();
      return;
    }
  }
  nextSong(1, { autoplay: true });
}

function updatePlayButtons() {
  const playing = audio?.songPlaying;
  const button = $('#btnPlay');
  if (button) {
    button.setAttribute('aria-label', playing ? '暂停' : '播放');
    button.title = playing ? '暂停（空格）' : '播放（空格）';
  }
  const mode = $('#songModeLabel');
  const labels = { single: '单曲', list: '列表', shuffle: '随机' };
  if (mode) mode.textContent = labels[state.songMode] || '列表';
  $('#btnSongMode')?.classList.toggle('is-on', state.songMode !== 'list');
}

function setAppVolume(value, { announce = false } = {}) {
  state.volume = clamp(value, 0, 100);
  const slider = $('#volume');
  if (slider) slider.value = String(state.volume);
  audio?.setVolume(state.volume / 100);
  Storage.write('volume', state.volume);
  $('.volume')?.classList.toggle('is-muted', !(Number(state.volume) > 0));
  if (announce) toast(`音量 ${Math.round(state.volume)}%`, 1200);
}

function toggleMute() {
  if (state.volume > 0) {
    state._lastVolume = state.volume;
    setAppVolume(0, { announce: true });
  } else {
    setAppVolume(state._lastVolume || 78, { announce: true });
  }
}

function updateActiveLyric(time) {
  if (!state.lines.length) {
    if (state.activeLyric !== -1) {
      state.activeLyric = -1;
      const list = $('#lyricsList');
      if (list) highlightLyric(list, -1);
    }
    return;
  }
  let index = -1;
  for (let i = 0; i < state.lines.length; i += 1) {
    if (state.lines[i].time <= time + 0.12) index = i;
    else break;
  }
  if (index === state.activeLyric) return;
  state.activeLyric = index;
  const list = $('#lyricsList');
  if (list) highlightLyric(list, index);
  // 字幕模式：把这一句送到画面中下方。
  if (lyricDisplayMode() === 'cinema') {
    const line = index >= 0 ? state.lines[index] : null;
    renderCinemaCaption(line?.text || '', cinemaTranslationFor(line, index));
  }
}

/* ---- 字幕模式 ------------------------------------------------------------
 * 和右侧滚动歌词是同一份数据，只是换一种呈现：画面中下方、一次一句。
 * 换句时先淡出再换字，避免长句突然跳成短句时的突兀。 */
const CINEMA_SWAP_MS = 160;

// 本地曲目自动拉到的中文译词（按 毫秒 → 文本 存），换歌时清空。
let pendingCinemaTranslation = null;

function lyricDisplayMode() {
  return Storage.read('lyricDisplay', 'side') === 'cinema' ? 'cinema' : 'side';
}

/**
 * 这一行歌词的译文。
 * 在线歌词（网易云/QQ）自带官方翻译（tlyric），直接用；
 * 本地曲目没有译词，但同一首有 ja / en 两套词，用另一语种对齐同一个时间点，
 * 至少能给一句可读的对照——没有就返回空，字幕只显示主行。
 */
/* ---- 本地曲目的中文译词 ---------------------------------------------
 * MEMENTO MORI 的曲子自带 ja / en 两套词，没有中文。
 * 字幕模式的译文优先走这条线：按歌名去网易云搜同曲，取官方中文翻译(tlyric)，
 * 按时间戳对到本地歌词行上并缓存，换歌或重复播放都不再请求。
 * 匹配不上就静默放弃，退回 ja/en 对照。
 */
const CINEMA_TRANS_CACHE = 'cinemaTrans';

function cinemaTransCacheKey(song) {
  // 缓存里同时存 ja / en 两套时间轴（同一个 tlyric 对两种语言各对齐一次），
  // 所以键上不用带语言，只要这首的编号。
  return song ? 'c' + song.number : '';
}

function readCinemaTransCache(song) {
  if (!song) return null;
  try {
    const all = Storage.read(CINEMA_TRANS_CACHE, {}) || {};
    const entry = all[cinemaTransCacheKey(song)];
    return entry && entry.map ? entry.map : null;
  } catch {
    return null;
  }
}

function writeCinemaTransCache(song, map) {
  if (!song || !map) return;
  try {
    const all = Storage.read(CINEMA_TRANS_CACHE, {}) || {};
    all[cinemaTransCacheKey(song)] = { map, at: Date.now() };
    Storage.write(CINEMA_TRANS_CACHE, all);
  } catch { /* 存不下就只在本轮用 */ }
}

/** 歌名匹配：本地 ja/en 标题与在线标题互相包含（忽略大小写和空白）。 */
function titleMatches(localTitles, remoteTitle) {
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '').trim();
  const remote = norm(remoteTitle);
  if (!remote) return false;
  return localTitles.some((title) => {
    const local = norm(title);
    if (!local) return false;
    return local === remote || local.includes(remote) || remote.includes(local);
  });
}

/** 把 tlyric 按到本地歌词行上：取"唱到这里时正在唱的那一句"的中文。 */
function buildCinemaTransMap(lines, tlyricLines) {
  if (!tlyricLines || !tlyricLines.length) return null;
  const map = {};
  for (const line of lines) {
    const at = Number(line.time) || 0;
    let picked = null;
    for (const t of tlyricLines) {
      if ((Number(t.time) || 0) <= at + 0.25) picked = t;
      else break;
    }
    if (!picked) continue;
    const text = String(picked.text || '').trim();
    if (text) map[Math.round(at * 1000)] = text;
  }
  return Object.keys(map).length ? map : null;
}

async function loadCinemaTranslation(song) {
  if (!song || !Netease || !Netease.search) return;
  const cached = readCinemaTransCache(song);
  if (cached) {
    pendingCinemaTranslation = cached;
    return;
  }
  const titles = [song.title && song.title.ja, song.title && song.title.en, song.name].filter(Boolean);
  const artist = (song.artist && (song.artist.ja || song.artist.en)) || '';
  const query = ((titles[0] || '') + ' ' + artist).trim();
  if (!query) return;
  try {
    const found = await Netease.search(query, { limit: 10 });
    const results = (found && found.result && found.result.songs) || (found && found.songs) || [];
    const hit = results.find((item) => titleMatches(titles, item.name || item.title));
    if (!hit || !hit.id) return;
    const lyric = await Netease.lyric(hit.id);
    const raw = (lyric && lyric.tlyric) || '';
    if (!raw) return;
    const rows = parseLrc(raw);
    if (!rows.length) return;
    // 一次请求，对 ja 与 en 两套歌词各对齐一次：用户切语言也能用到中文。
    const packs = {};
    for (const lang of ['ja', 'en']) {
      let lines = null;
      try {
        lines = lang === state.language ? state.lines : lyricBook.lines(song.number, lang);
      } catch {
        lines = null;
      }
      if (!lines || !lines.length) continue;
      const map = buildCinemaTransMap(lines, rows);
      if (map) packs[lang] = map;
    }
    if (!Object.keys(packs).length) return;
    pendingCinemaTranslation = packs;
    writeCinemaTransCache(song, packs);
    if (lyricDisplayMode() === 'cinema' && state.activeLyric >= 0) {
      const line = state.lines[state.activeLyric];
      renderCinemaCaption(line ? line.text : '', cinemaTranslationFor(line, state.activeLyric));
    }
  } catch { /* 没网 / 没匹配上都静默放弃 */ }
}

function cinemaTranslationFor(line, index = -1) {
  if (!line) return '';
  const own = String(line.translation || '').trim();
  if (own) return own;
  // 本地曲目自动拉到的中文译词优先——这才是"翻译"。
  if (pendingCinemaTranslation) {
    const key = Math.round((Number(line.time) || 0) * 1000);
    const packs = pendingCinemaTranslation;
    // 新缓存是 { ja: {...}, en: {...} }，旧缓存是单张表，两种都认。
    const table = packs[state.language] || (packs.ja || packs.en ? null : packs);
    const zh = table ? table[key] : null;
    if (zh) return zh;
  }
  const song = currentSong();
  if (!song) return '';
  const otherLang = state.language === 'en' ? 'ja' : 'en';
  let others = [];
  try {
    others = lyricBook.lines(song.number, otherLang) || [];
  } catch {
    return '';
  }
  if (!others.length) return '';
  const textOf = (candidate) => String(candidate?.text || '').trim();
  const at = Number(line.time) || 0;
  // 两套词的断行本来就不一样（这首 en 是 60 行、ja 只有 39 行），
  // 所以不按"时间最近"找，而是取"唱到这里时正在唱的那一句"——
  // 也就是时间 <= 当前行 的最后一行。语义上这才是这句的对照。
  let pointer = -1;
  for (let i = 0; i < others.length; i += 1) {
    const t = Number(others[i].time) || 0;
    if (t <= at + 0.2) pointer = i;
    else break;
  }
  if (pointer < 0) return '';
  const picked = textOf(others[pointer]);
  if (!picked || picked === String(line.text || '').trim()) return '';
  return picked;
}

function cinemaCaptionNode() {
  return $('#cinemaCaption');
}

/** 把当前歌词行写进字幕层（只在字幕模式下真正显示）。 */
function renderCinemaCaption(text, translation = '', { immediate = false } = {}) {
  const node = cinemaCaptionNode();
  if (!node) return;
  const cinema = lyricDisplayMode() === 'cinema';
  if (!cinema) {
    node.hidden = true;
    node.replaceChildren();
    delete node.dataset.signature;
    return;
  }
  const main = String(text || '').trim();
  const sub = String(translation || '').trim();
  const signature = main + '\u0000' + sub;
  node.hidden = false;
  if (node.dataset.signature === signature) return;

  const paint = () => {
    node.dataset.signature = signature;
    node.replaceChildren();
    const mainEl = document.createElement('span');
    mainEl.className = 'cinema-caption__main';
    mainEl.textContent = main;
    node.append(mainEl);
    if (sub) {
      const subEl = document.createElement('span');
      subEl.className = 'cinema-caption__sub';
      subEl.textContent = sub;
      node.append(subEl);
    }
  };

  const enter = () => {
    node.classList.remove('is-swapping');
    void node.offsetWidth;
    node.classList.add('is-entering');
    clearTimeout(node.__enterTimer);
    node.__enterTimer = setTimeout(() => node.classList.remove('is-entering'), 520);
  };

  if (immediate || !node.dataset.signature) {
    paint();
    enter();
    return;
  }

  // 旧句先淡出，再换字，新句从下方轻轻浮上来。
  clearTimeout(node.__swapTimer);
  node.classList.add('is-swapping');
  node.__swapTimer = setTimeout(() => {
    paint();
    enter();
  }, CINEMA_SWAP_MS);
}

/** 应用显示方式：切换 body 上的类，并同步设置面板。 */
function applyLyricDisplay() {
  const cinema = lyricDisplayMode() === 'cinema';
  document.body.classList.toggle('is-lyrics-cinema', cinema);
  const group = $('#settingLyricDisplay');
  if (group) {
    group.querySelectorAll('button').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.value === (cinema ? 'cinema' : 'side'));
    });
  }
  if (!cinema) {
    const node = cinemaCaptionNode();
    if (node) { node.hidden = true; node.textContent = ''; }
    return;
  }
  // 切到字幕模式时立刻补上当前这句，不用等下一次时间更新。
  const index = state.activeLyric;
  const line = index >= 0 ? state.lines[index] : null;
  renderCinemaCaption(line?.text || '', cinemaTranslationFor(line, index), { immediate: true });
}

function renderLyricsIntoPanel({ scrollTop = false } = {}) {
  const song = currentSong();
  const list = $('#lyricsList');
  if (!list) return;
  state.lines = song ? lyricBook.lines(song.number, state.language) : [];
  state.activeLyric = -1;
  // 换歌先把字幕清掉：新歌还没对上时间点，不能留着上一首的那句。
  const captionNode = document.querySelector('#cinemaCaption');
  if (captionNode) {
    captionNode.replaceChildren();
    delete captionNode.dataset.signature;
  }
  // 有缓存就同步套上，切歌瞬间译文也在（没缓存则等 loadCinemaTranslation）。
  pendingCinemaTranslation = song ? readCinemaTransCache(song) : null;
  renderLyrics(list, state.lines, -1, (time) => {
    audio.seek(time);
    if (audio.song.paused) audio.playSong().catch(() => {});
  });
  if (scrollTop) {
    const scroll = $('#lyricsScroll');
    if (scroll) {
      highlightLyric(list, -1, { force: true });
      scroll.scrollTop = 0;
    }
  }
  updateActiveLyric(audio?.songTime || 0);
  updateLyricsEditBadge();
}

function updateLyricsEditBadge() {
  const song = currentSong();
  const custom = song ? lyricBook.hasOverride(song.number, state.language) : false;
  const edit = $('#btnPlayerLyrics');
  if (edit) {
    edit.classList.toggle('is-custom', custom);
    edit.title = custom ? '歌词已本地修改' : '编辑歌词';
  }
}

function applySong(song, { autoplay = false, force = false } = {}) {
  if (!song) return;
  onlineLyricToken += 1;
  if (onlinePlayback || localPlayback) {
    onlinePlayback = null;
    localPlayback = null;
    state.onlineLines = [];
    state.onlineBaseLines = [];
    state.onlineLyricsLoaded = false;
    neteasePage?.syncPlaying('', false);
    renderLocalMediaPlaying();
    const lyricsButton = $('#btnPlayerLyrics');
    if (lyricsButton) {
      lyricsButton.disabled = false;
      lyricsButton.title = '编辑歌词';
      lyricsButton.classList.remove('is-custom');
    }
  }
  const url = songAudioUrl(song);
  const previousUrl = audio?.song?.src || '';
  const absolute = url ? new URL(url, location.href).href : '';
  state.songId = String(song.number);
  Storage.write('songId', state.songId);
  charQueue.selectByKey(song.number);
  if (force || previousUrl !== absolute) {
    audio.setSong(url, { autoplay });
    renderPlaybackProgress(0, 0);
  } else if (autoplay && !audio.songPlaying) {
    audio.playSong().catch(() => {});
  }
  syncStageMouth();
  const character = characterForSong(song);
  updatePlayerUi(song, character);
  renderLyricsIntoPanel({ scrollTop: true });
  updateActiveSongCard();
  updatePlayButtons();
  if (!audio.songPlaying) handleAudioTime(audio.songTime, audio.songDuration);
  void maybeFollowSongCharacter(song);
}

function updatePlayerUi(song, character) {
  const thumb = thumbOf(character);
  const cover = $('#playerThumb');
  if (cover) cover.src = thumb;
  if ($('#playerTitle')) $('#playerTitle').textContent = songTitle(song);
  if ($('#playerArtist')) $('#playerArtist').textContent = `${songArtist(song)}${character ? ` · ${character.name}` : ''}`;
  document.title = `${songTitle(song)} · Anemone Echo`;
  const lyricsButton = $('#btnPlayerLyrics');
  if (lyricsButton) { lyricsButton.disabled = false; lyricsButton.title = '编辑歌词'; }
  updateTimeDisplay();
}

function updateTimeDisplay() {
  if (audio) renderPlaybackProgress(audio.songTime, audio.songDuration);
}

function updateActiveSongCard() {
  $$('.song-card').forEach((card) => {
    const active = card.dataset.song === state.songId && !onlinePlayback && !localPlayback;
    card.classList.toggle('is-active', active);
    card.classList.toggle('is-playing', active && audio?.songPlaying);
  });
}

function renderCharacterRail() {
  const host = $('#characterRail');
  if (!host) return;
  const query = ($('#castSearch')?.value || '').trim().toLocaleLowerCase();
  const matches = state.localCharacters.filter((character) => !query || [character.name, character.number, character.id]
    .some((value) => String(value || '').toLocaleLowerCase().includes(query)));
  host.innerHTML = matches.map((character) => `
    <button type="button" class="rail-thumb${character.id === state.characterId ? ' is-active' : ''}" data-character="${esc(character.id)}" title="${esc(character.name)}" aria-current="${character.id === state.characterId}">
      <img src="${esc(thumbOf(character))}" alt="${esc(character.name)}" loading="lazy" draggable="false">
      <span>${esc(character.name)}</span>
    </button>
  `).join('') || '<p class="cast-empty">没有找到符合条件的角色。</p>';
  const first = host.querySelector('.rail-thumb.is-active');
  if (!query && !$('#castDrawer').hidden) requestAnimationFrame(() => first?.scrollIntoView({ block: 'nearest', inline: 'center' }));
}

function renderLedger(character) {
  $('#ledgerName').textContent = character?.name || '—';
  $('#ledgerReading').textContent = character ? `No. ${String(character.number).padStart(3, '0')} · MEMORY SUBJECT` : '—';
  const art = $('#ledgerArt');
  if (art) {
    art.src = artOf(character) || thumbOf(character);
    art.alt = character?.name || '';
  }
  $('#ledgerQuote').textContent = '“在这个被诅咒的世界里，至少还有一段记忆是温热的。”';
  updateLedgerChapters(character);
  updateLedgerFacts(character);
}

function updateLedgerFacts(character, persona = null) {
  const host = $('#ledgerFacts');
  if (!host) return;
  const profile = persona?.profile || {};
  const facts = [
    ['编号', character ? `No. ${String(character.number).padStart(3, '0')}` : '—'],
    ['回忆', character ? `${(character.episodes || []).length} 话` : '—'],
    ['生日', profile.birthday || '—'],
    ['声优', profile.voiceActor || '—'],
  ];
  host.innerHTML = facts.map(([term, value]) => `<div><dt>${esc(term)}</dt><dd title="${esc(value)}">${esc(value)}</dd></div>`).join('');
  if (persona?.voiceLines?.length) {
    $('#ledgerQuote').textContent = `“${persona.voiceLines[0]}”`;
  }
}

function updateLedgerChapters(character) {
  const host = $('#ledgerChapters');
  const count = $('#ledgerChapterCount');
  if (!host) return;
  const episodes = character?.episodes || [];
  if (count) count.textContent = String(episodes.length || 0);
  if (!episodes.length) {
    host.innerHTML = '<p class="chapter-mini">暂无已导入的回忆章节</p>';
    return;
  }
  host.innerHTML = episodes.slice(0, 7).map((episode) => `
    <button type="button" class="chapter-mini${isRead(character.id, episode) ? ' is-read' : ''}" data-memory-character="${esc(character.id)}" data-memory-episode="${episode}">
      <span>${roman(episode)}</span><span>第${episode}话 · ${esc(character.name)}</span><em>${isRead(character.id, episode) ? '✓' : ''}</em>
    </button>
  `).join('');
}

function renderTheatreMeta(character) {
  if (!character) return;
  const frame = $('#theatreFrame');
  const artNode = $('#theatreArt');
  if (artNode) artNode.alt = '';
  if (frame) frame.dataset.tone = String((character.number % 5) + 1);
  const nameNode = $('#theatreName');
  if (nameNode) nameNode.textContent = character.name || '';
  const captionAvatar = $('#captionAvatar');
  if (captionAvatar) {
    captionAvatar.src = thumbOf(character);
    captionAvatar.alt = character.name || '';
  }
  const railCounter = $('#railIndex');
  if (railCounter) {
    const index = state.localCharacters.findIndex((item) => item.id === character.id);
    railCounter.textContent = `${index >= 0 ? index + 1 : '—'} / ${state.localCharacters.length}`;
  }
  $('#captionName').textContent = character.name || '';
}

function setStageLoading(on, message = '正在展开她的记忆…') {
  const loading = $('#theatreLoading');
  if (!loading) return;
  loading.classList.toggle('is-done', !on);
  const p = loading.querySelector('p');
  if (p) p.textContent = message;
}

async function loadPersona(character) {
  if (!character) return null;
  if (state.personaCache.has(character.id)) {
    const cached = state.personaCache.get(character.id);
    updateLedgerFacts(character, cached);
    return cached;
  }
  try {
    const persona = await fetchJson(`/assets/memento/personas/${character.id}.json`);
    state.personaCache.set(character.id, persona);
    if (state.characterId === character.id) updateLedgerFacts(character, persona);
    return persona;
  } catch {
    state.personaCache.set(character.id, null);
    return null;
  }
}

async function chooseCharacter(characterId, { autoplay = false, syncSong = true, source = 'user', loadActor = true } = {}) {
  const character = state.characterById.get(characterId);
  if (!character) return;
  // A manual pick suspends song-follow for the current track only; the next track resumes it.
  if (source === 'user' && state.characterMusicBound) {
    state.followSuppressedSong = String(state.songId);
  }
  const previous = currentCharacter();
  const wasPlaying = audio?.songPlaying || autoplay;
  state.characterId = character.id;
  Storage.write('characterId', character.id);
  stageChat?.characterChanged();
  closeCastDrawer();
  seedPetals(character);
  void stageFx?.setCharacter(character);
  setTimeout(() => {
    if (state.characterId === character.id) stageFx?.burst(null, 0.7);
  }, 950);
  if (previous?.id !== character.id) {
    clearStageSpeech();
  }
  renderLedger(character);
  renderTheatreMeta(character);
  updateStageArtwork(character);
  void loadPersona(character);
  if (syncSong && state.characterMusicBound) {
    const song = songForCharacter(character.id);
    if (song) applySong(song, { autoplay: wasPlaying });
  }
  if (loadActor) await loadStageActor(character);
  if (stageActor?.ready && stageActor.character?.id === character.id && state.characterId === character.id) syncPetCharacter(character);
  if (state.memoryCharacterId === character.id) updateMemoryHero(character);
}

function stagePresented() {
  return !document.body.classList.contains('is-wallpaper')
    && state.route === 'stage'
    && document.visibilityState === 'visible';
}

async function presentationShown({ refresh = false } = {}) {
  if (stagePresented()) return true;
  if (!document.body.classList.contains('is-wallpaper')) return false;
  if (refresh) {
    const probe = await window.anemone?.presentation?.covered?.();
    if (!probe || typeof probe.visible !== 'boolean') return false;
    state.wallpaperVisible = probe.visible;
    return probe.visible;
  }
  if (!state.wallpaperVisible) {
    const probe = await window.anemone?.presentation?.covered?.();
    if (probe && typeof probe.visible === 'boolean') state.wallpaperVisible = probe.visible;
  }
  return state.wallpaperVisible;
}

/**
 * Follow the singer of the playing track. Only the stage and wallpaper switch
 * immediately; other routes record the singer and flush when a surface appears.
 * A manual pick writes followSuppressedSong so this track does not steal it back.
 */
async function maybeFollowSongCharacter(song) {
  if (!state.characterMusicBound || !song?.characterId) return;
  if (!state.characterById.has(song.characterId)) return;
  if (state.followSuppressedSong) {
    if (state.followSuppressedSong === String(song.number)) return;
    state.followSuppressedSong = '';
  }
  if (state.characterId === song.characterId) {
    state.pendingFollowCharacter = '';
    return;
  }
  const songKey = String(song.number);
  const shown = await presentationShown({ refresh: document.body.classList.contains('is-wallpaper') });
  if (String(state.songId) !== songKey) return;
  if (!shown) {
    state.pendingFollowCharacter = song.characterId;
    return;
  }
  state.pendingFollowCharacter = '';
  void chooseCharacter(song.characterId, { autoplay: false, syncSong: false, source: 'follow' });
}

async function flushPendingFollow({ refresh = false } = {}) {
  const characterId = state.pendingFollowCharacter;
  if (!characterId) return;
  const shown = await presentationShown({ refresh });
  if (!shown) return;
  if (state.pendingFollowCharacter !== characterId) return;
  state.pendingFollowCharacter = '';
  if (state.characterId !== characterId) {
    void chooseCharacter(characterId, { syncSong: false, source: 'follow' });
  }
}

const artLayers = { current: 0, last: '' };

function stageArtLayers() {
  return ['#theatreArt', '#theatreArtNext'].map((id) => $(id)).filter(Boolean);
}

/**
 * Two stacked art layers cross-fade when the character changes: the outgoing
 * watercolour fades out while the incoming one fades in, so the page never
 * blanks between characters.
 */
function updateStageArtwork(character) {
  const art = artOf(character) || thumbOf(character);
  const layers = stageArtLayers();
  if (!layers.length) return;
  if (layers.length === 1) {
    layers[0].src = art;
    layers[0].classList.add('is-on');
    artLayers.last = art;
    return;
  }
  if (artLayers.last === art) return;
  const nextIndex = 1 - artLayers.current;
  const next = layers[nextIndex];
  const prev = layers[artLayers.current];
  next.src = art;
  next.classList.add('is-on');
  if (prev && prev !== next) prev.classList.remove('is-on');
  artLayers.current = nextIndex;
  artLayers.last = art;
}

/**
 * The atmosphere layers need to know where the character actually stands, so
 * the halo, colour bloom and bubbles follow her instead of the raw viewport.
 */
const stageAnchorCache = { x: -1, y: -1, h: -1 };

/* ---- 舞台拖动：放大之后还能把画面挪到想让她待的位置 ---- */
const STAGE_PAN = { x: 0.25, y: 0.3 };
/**
 * 读某个角色的站位。
 * 每个人物各记一份（她在画面里的位置本来就跟构图有关），没单独调过的
 * 角色回退到共享的 stagePan，再不行就是居中。
 */
function stagePanKey(characterId) {
  const id = characterId || state.characterId || '';
  return id ? `stagePan:${id}` : 'stagePan';
}

function stagePanValue(characterId) {
  const own = Storage.read(stagePanKey(characterId), null);
  const stored = (own && typeof own === 'object') ? own : Storage.read('stagePan', null);
  if (!stored || typeof stored !== 'object') return { x: 0, y: 0 };
  return {
    x: clamp(Number(stored.x) || 0, -STAGE_PAN.x, STAGE_PAN.x),
    y: clamp(Number(stored.y) || 0, -STAGE_PAN.y, STAGE_PAN.y),
  };
}

/** 把当前站位写给"这个角色"，同时更新共享值作为新角色的默认。 */
function saveStagePan(pan, characterId) {
  const id = characterId || state.characterId || '';
  if (id) Storage.write(stagePanKey(id), pan);
  Storage.write('stagePan', pan);
}

function applyStagePan() {
  if (!stageActor?.setFocus) return;
  const pan = stagePanValue();
  stageActor.setFocus({ ...(stageActor.focus || {}), x: pan.x, y: pan.y });
}

let stagePanMoved = false;
function bindStageTap() {
  // 用捕获阶段：即使某个子层在图里拦了冒泡，也能拿到这次点击。
  document.addEventListener('click', (event) => {
    if (!stageTapCandidate(event)) return;
    if (!tapHitsActor(event)) return;
    handleStageTap(event);
  }, true);
}

/* ---- 壁纸模式：临时调整她的位置 ----------------------------------------
 * 桌面上人物默认锁死（不然拖一下就跑偏了），但总得能摆。
 * 打开「位置」后解锁拖动，停手 4 秒自动把位置存下来并重新锁定。 */
const STAGE_ADJUST_IDLE_MS = 4000;
let stageAdjustMode = false;
let stageAdjustTimer = 0;

function stageAdjustUi(on) {
  document.body.classList.toggle('is-stage-adjust', Boolean(on));
  const btn = $('#wallpaperDock [data-dock="position"]');
  if (btn) btn.setAttribute('aria-pressed', String(Boolean(on)));
  window.anemone?.dock?.pushState?.({ adjusting: Boolean(on) });
}

function finishStageAdjust(save = true) {
  if (!stageAdjustMode) return;
  stageAdjustMode = false;
  clearTimeout(stageAdjustTimer);
  stageAdjustTimer = 0;
  if (save) {
    const pan = stagePanValueFromActor();
    saveStagePan(pan);
    toast('位置已固定。', 2200);
  } else {
    applyStagePan();
  }
  stageAdjustUi(false);
}

function startStageAdjust() {
  if (!document.body.classList.contains('is-wallpaper')) {
    toast('位置调整只在桌面壁纸模式下可用。', 2600);
    return;
  }
  if (!stageActor?.setFocus) {
    toast('角色还没准备好。', 2200);
    return;
  }
  stageAdjustMode = true;
  stageAdjustUi(true);
  toast('拖动她摆到想要的位置，停手 4 秒自动固定。', 3200);
  bumpStageAdjustTimer();
}

/** 每次有动作就重置"停手"计时；停手够久就自动固定。 */
function bumpStageAdjustTimer() {
  if (!stageAdjustMode) return;
  clearTimeout(stageAdjustTimer);
  stageAdjustTimer = setTimeout(() => finishStageAdjust(true), STAGE_ADJUST_IDLE_MS);
}

function bindStagePan() {
  const frame = $('#theatreFrame');
  if (!frame) return;
  let press = null;
  let moved = false;
  const blocked = (target) => target.closest?.(
    'button, input, textarea, select, a, .stage__tools, .stage__monologue, .stage__caption, .pet-chat, .stage-wheel, .stage-actions, [role="menu"]',
  );
  frame.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || blocked(event.target)) return;
    // 壁纸模式：人物默认锁死（桌面就是背景，被拖跑很别扭），
    // 只有从右上角面板点了「位置」才临时解锁。
    if (document.body.classList.contains('is-wallpaper') && !stageAdjustMode) return;
    if (!stageActor?.setFocus) return;
    press = { id: event.pointerId, x: event.clientX, y: event.clientY, pan: stagePanValue() };
    moved = false;
  });
  frame.addEventListener('pointermove', (event) => {
    if (!press || event.pointerId !== press.id) return;
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (!moved && Math.hypot(dx, dy) < 6) return;
    if (!moved) {
      moved = true;
      stagePanMoved = true;
      frame.classList.add('is-panning');
      try { frame.setPointerCapture?.(event.pointerId); } catch { /* not capturable */ }
    }
    event.preventDefault();
    const x = clamp(press.pan.x + dx / Math.max(1, frame.clientWidth), -STAGE_PAN.x, STAGE_PAN.x);
    const y = clamp(press.pan.y + dy / Math.max(1, frame.clientHeight), -STAGE_PAN.y, STAGE_PAN.y);
    stageActor.setFocus({ ...(stageActor.focus || {}), x, y });
    if (stageAdjustMode) bumpStageAdjustTimer();
  });
  const finish = () => {
    if (press && moved) {
      Storage.write('stagePan', stagePanValueFromActor());
      // 调整模式下松手不立刻固定，给她 4 秒继续微调。
      if (stageAdjustMode) bumpStageAdjustTimer();
    }
    press = null;
    moved = false;
    frame.classList.remove('is-panning');
    if (stagePanMoved) setTimeout(() => { stagePanMoved = false; }, 0);
  };
  frame.addEventListener('pointerup', finish);
  frame.addEventListener('pointercancel', finish);
  frame.addEventListener('lostpointercapture', finish);
  // 拖完那一下不要顺带触发点击台词。
  frame.addEventListener('click', (event) => {
    if (!stagePanMoved) return;
    stagePanMoved = false;
    event.stopPropagation();
    event.preventDefault();
  }, true);
  frame.addEventListener('dblclick', (event) => {
    if (blocked(event.target)) return;
    // 壁纸模式锁定站位，双击不回中也不弹提示。
    if (document.body.classList.contains('is-wallpaper')) return;
    saveStagePan({ x: 0, y: 0 });
    stageActor?.setFocus({ ...(stageActor.focus || {}), x: 0, y: 0 });
    toast('画面已回到中央。', 1600);
  });
}

function stagePanValueFromActor() {
  const focus = stageActor?.focus || {};
  return {
    x: clamp(Number(focus.x) || 0, -STAGE_PAN.x, STAGE_PAN.x),
    y: clamp(Number(focus.y) || 0, -STAGE_PAN.y, STAGE_PAN.y),
  };
}

function handleStageFit(fit) {
  if (!fit?.screenBounds) return;
  const host = $('#live2dHost')?.getBoundingClientRect();
  // A hidden route reports a zero-size host — skip it so the last stage anchor
  // survives until the stage is visible again.
  if (!host || host.width < 8 || host.height < 8) return;
  const rect = {
    x: host.left + fit.screenBounds.x,
    y: host.top + fit.screenBounds.y,
    width: fit.screenBounds.width,
    height: fit.screenBounds.height,
  };
  stageFx?.setAnchor(rect);
  const width = Math.max(1, window.innerWidth);
  const height = Math.max(1, window.innerHeight);
  const cx = clamp((rect.x + rect.width * 0.5) / width, 0, 1);
  const cy = clamp((rect.y + rect.height * 0.5) / height, 0, 1);
  const ch = clamp(rect.height / height, 0, 1.6);
  if (Math.abs(cx - stageAnchorCache.x) < 0.004
    && Math.abs(cy - stageAnchorCache.y) < 0.004
    && Math.abs(ch - stageAnchorCache.h) < 0.004) return;
  stageAnchorCache.x = cx;
  stageAnchorCache.y = cy;
  stageAnchorCache.h = ch;
  const root = document.documentElement.style;
  root.setProperty('--stage-x', `${(cx * 100).toFixed(2)}%`);
  root.setProperty('--stage-y', `${(cy * 100).toFixed(2)}%`);
  root.setProperty('--stage-h', `${(ch * 100).toFixed(2)}vh`);
}

async function loadStageActor(character) {
  if (!character) return;
  const token = ++state.actorToken;
  if (!character.hasModel) {
    if (stageActor) {
      try { stageActor.destroy(); } catch { /* noop */ }
      stageActor = null;
    }
    $('#live2dHost').innerHTML = '';
    setStageLoading(false);
    return;
  }
  setStageLoading(true, '正在展开她的记忆…');
  try {
    if (!stageActor) {
      const actor = new Live2DActor($('#live2dHost'), {
        maxFPS: 60,
        resolution: 1.3,
        // 保留模型里那张 MyPage 背景（画在她的身后），只藏技能相框之类的杂物。
        // 注意：不要为了省性能把它关掉——背景是她的一部分，藏了画面就不对了。
        hideBackdrop: false,
        onStatus: ({ kind, detail }) => {
          if (kind === 'error') console.warn('[stage] actor:', detail);
        },
      });
      actor.setHandlers({
      onTap: handleStageTap,
      onFit: handleStageFit,
    });
      stageActor = actor;
      // 放歌时口型要跟着动，绝不能因为"没人碰鼠标"就把画面冻住。
      actor.setPlayingProbe?.(() => Boolean(audio?.songPlaying));
      // 启动时 applyWallpaperState 可能跑在 actor 创建之前（那时 setBackdropVisible
      // 还没对象可调），这里补一次，确保场景背景始终是显示状态。
      actor.setBackdropVisible?.(true);
      // actor 刚创建时 applyWallpaperFps 还没有目标可用（它在启动时先跑过一次），
      // 这里补一次，把主页/壁纸各自的静止帧率真正落到新 actor 上。
      applyWallpaperFps();
    }
    const actor = stageActor;
    actor.setActive(true);
    const loaded = await actor.load(character);
    if (!loaded || token !== state.actorToken) return;
    stageActor.setActive(state.route === 'stage');
    stageActor.setDisplayScale(state.scale / 100);
    applyStagePan();
    setStageLoading(false);
    syncStageMouth();
  } catch (error) {
    console.error('[stage] Live2D unavailable', error);
    if (token !== state.actorToken) return;
    stageActor?.destroy();
    stageActor = null;
    setStageLoading(false);
    toast('Live2D 模型加载失败，已切换为静态立绘显示。', 4200);
  }
}

function ensureStageFx() {
  if (!stageFx) return Promise.resolve();
  if (!stageFxReady) {
    stageFxReady = stageFx.init()
      .then(() => stageFx?.setCharacter(currentCharacter()))
      .catch(() => {});
  }
  return stageFxReady;
}

function stageBurst(strength = 1) {
  if (!stageFx) return;
  const fit = stageActor?.lastFit?.screenBounds;
  const host = $('#live2dHost')?.getBoundingClientRect();
  const point = fit && host
    ? { x: host.left + fit.x + fit.width * 0.5, y: host.top + fit.y + fit.height * 0.48 }
    : null;
  stageFx.burst(point, strength);
}

/* ---- 点角色的防误触闸门 ------------------------------------------------
 * 舞台空白处点一下就说话，很容易和"关浮层""右键菜单""拖完手抖""连点两下"混在一起。
 * 这里把这几种情况挡掉，只有真正想点她的时候才出声。 */
let lastOverlayCloseAt = 0;
let lastContextMenuAt = 0;
let lastTapVoiceAt = 0;
// 关闭浮层之后紧跟着的那一次 click（不管按住多久）都应该被吃掉。
let overlayDismissPending = false;

function markOverlayClosed() {
  lastOverlayCloseAt = performance.now();
  overlayDismissPending = true;
}

function anyOverlayOpen() {
  if (!$('#stageActions')?.hidden) return true;
  if (!$('#castDrawer')?.hidden) return true;
  if (!$('#ledger')?.hidden) return true;
  if (!$('#petChat')?.hidden) return true;
  if (!$('#memoryTheater')?.hidden) return true;
  return $$('.sheet').some((sheet) => !sheet.hidden);
}

/* 点击她：真实点击的 click.target 经常是 body（canvas 在按下与抬起之间会被重建），
 * 所以不能只靠 host 上的 click，统一在 document 上用坐标判定。 */
let lastTapKey = '';

function handleStageTap(event) {
  const key = `${Math.round(event?.clientX || 0)},${Math.round(event?.clientY || 0)},${Math.floor(performance.now() / 320)}`;
  if (key === lastTapKey) return;
  lastTapKey = key;
  const reason = tapGuard(event);
  if (reason) return;
  stageChat?.markActivity?.();
  playTapVoice(stageActor);
}

/** document 级点击：命中的元素不能是界面控件。 */
function stageTapCandidate(event) {
  const target = event?.target;
  if (target?.closest?.('button, input, textarea, select, a, [role=button], [role=menu], .sheet, .stage-actions, .stage-wheel, .cast-drawer, .ledger-drawer, .playerbar, .topbar, .game-footer, .stage-lyrics, .stage__caption, .stage__tools, .stage-chat, #petChat')) return false;
  if (state.route !== 'stage') return false;
  if (!stageActor?.ready) return false;
  return true;
}

/** 点击是否落在角色本身上（而不是整块舞台）。 */
function tapHitsActor(event) {
  if (!event || typeof event.clientX !== 'number') return true;
  const fit = stageActor?.lastFit;
  if (!fit?.screenBounds) return true;
  const host = $('#live2dHost')?.getBoundingClientRect();
  if (!host) return true;
  const box = fit.screenBounds;
  const x = event.clientX - host.left;
  const y = event.clientY - host.top;
  // 模型包围盒会把翅膀、花、特效一起算进去（经常接近整屏），
  // 所以这里只认"人"站的那一块：水平居中约 52%，垂直从头顶到裙摆。
  const centerX = box.x + box.width * 0.5;
  const centerY = box.y + box.height * 0.52;
  // 只认"人"站的那一块：水平居中约 52%，垂直从头顶到裙摆。
  // 不再为了右键放宽——轮盘已经不在壁纸里用了，放宽只会让点桌面图标时
  // 更容易误触到她的台词。
  const halfW = box.width * 0.26;
  const halfH = box.height * 0.36;
  return Math.abs(x - centerX) <= halfW && Math.abs(y - centerY) <= halfH;
}

function tapGuard(event) {
  const now = performance.now();
  // 有浮层开着：那一下是交互，不是打招呼。
  if (anyOverlayOpen()) return 'overlay-open';
  // 刚刚是谁把浮层关掉的：这一次点击直接吞掉，不再看按住时长。
  if (overlayDismissPending) {
    overlayDismissPending = false;
    // 只吞紧跟着的那一次点击；隔了几秒才点的（比如刚切过模式）不算取消动作。
    if (now - lastOverlayCloseAt < 1500) return 'overlay-closed';
  }
  if (now - lastOverlayCloseAt < 700) return 'overlay-closed';
  // 右键刚用过（轮盘 / 上下文菜单），紧接着的左键多半是取消。
  if (now - lastContextMenuAt < 420) return 'context-menu';
  // 连点两下不要连着喊两声。
  if (now - lastTapVoiceAt < 260) return 'cooldown';
  // 点在歌词、台词、工具条这些界面元素上不算点她。
  const target = event?.target;
  if (target?.closest?.('.stage-lyrics, .stage__caption, .stage__tools, .playerbar, .topbar, .game-footer, .stage-chat, .cast-drawer, .stage-wheel, .ledger-drawer')) {
    return 'ui-target';
  }
  // 壁纸模式下整块舞台都在接收点击，必须只在角色身上才认。
  if (!tapHitsActor(event)) return 'miss-actor';
  lastTapVoiceAt = now;
  return '';
}

function playTapVoice(actor = stageActor) {
  const character = actor?.character;
  if (!actor?.ready || !actor.model?.visible || actor !== stageActor || character?.id !== state.characterId) return;
  // 聊天面板开着的时候，点她不要冒出原声台词——那会盖掉 AI 的回复。
  if (stageChat?.isOpen?.()) return;
  const voices = character.voices || [];
  const captions = character.captions || [];
  if (!voices.length) {
    actor.react('tap');
    stageBurst(0.55);
    showStageCaption(character, '她安静地看着你。');
    stageCaptionTimer = setTimeout(clearStageSpeech, 3200);
    return;
  }
  // 只从当前语种真的有素材的条目里抽：英配缺号时那条静音，不会挑中它。
  const usable = voices
    .map((_, index) => index)
    .filter((index) => state.voiceLang !== 'us' || characterHasUsVoice(character, index));
  const pool = usable.length ? usable : voices.map((_, index) => index);
  const index = pool[Math.floor(Math.random() * pool.length)];
  const caption = captions[index] || captions[0] || '……';
  const started = audio.playVoice(normalizeAssetPath(mypageVoiceUrl(voices, index, state.voiceLang)), {
    owner: stageVoice, actor, duck: true,
    onFinish: (reason) => {
      actor.endTalk();
      syncStageMouth();
      if (reason !== 'cancelled') stageCaptionTimer = setTimeout(clearStageSpeech, 1000);
    },
  });
  if (started) {
    // 她开口了：歌曲播放期间被按住的嘴要交回人声口型。
    syncStageMouth();
    clearTimeout(stageCaptionTimer);
    actor.startTalk();
    stageBurst(1);
    showStageCaption(character, caption);
  }
}

function showStageCaption(character, text) {
  const box = $('#theatreCaption');
  if (!box) return;
  $('#captionName').textContent = character?.name || '';
  $('#captionText').textContent = text;
  const avatar = $('#captionAvatar');
  if (avatar && character) {
    avatar.src = thumbOf(character);
    avatar.alt = character.name || '';
  }
  box.classList.add('is-on');
}

/* ---- stage dialogue ------------------------------------------------------ */

function stageChatVoiceEnabled() {
  return state.stageChatVoice;
}

function setStageChatVoice(on) {
  state.stageChatVoice = Boolean(on);
  Storage.write('stageChatVoice', state.stageChatVoice);
}

function playStageChatVoice(url, characterId, { rate = 1, temporary = false, onFinish = null } = {}) {
  const release = () => { if (temporary) URL.revokeObjectURL(url); };
  if (!url || characterId !== state.characterId) { release(); return false; }
  const actor = stageActor?.character?.id === characterId ? stageActor : null;
  const started = audio.playVoice(temporary ? url : normalizeAssetPath(url), {
    owner: stageVoice, actor, duck: true, rate,
    onFinish: (reason) => {
      release();
      stageActor?.endTalk();
      syncStageMouth();
      if (reason !== 'cancelled') stageCaptionTimer = setTimeout(clearStageSpeech, 1400);
      try { onFinish?.(reason); } catch { /* noop */ }
    },
  });
  if (started) {
    // 声音开始后解除歌曲静音，让人声分析器重新驱动口型。
    syncStageMouth();
    clearTimeout(stageCaptionTimer);
    void stageActor?.startTalk();
    stageBurst(0.7);
  }
  return started;
}

function stopStageChatVoice() {
  audio?.stopVoice(stageVoice);
  stageActor?.endTalk();
  syncStageMouth();
}

function showStageChatBubble(text) {
  const character = currentCharacter();
  if (!character) return;
  clearTimeout(stageCaptionTimer);
  showStageCaption(character, text);
  stageCaptionTimer = setTimeout(clearStageSpeech, 7000);
}

function bindStageChat() {
  const chat = $('#petChat');
  if (!chat) return;
  stageChat = bindPetDialogue({
    audio,
    getCharacter: currentCharacter,
    playVoice: playStageChatVoice,
    stopVoice: stopStageChatVoice,
    showBubble: showStageChatBubble,
    voiceEnabled: stageChatVoiceEnabled,
    setVoiceEnabled: setStageChatVoice,
    onOpenChange(open) {
      document.body.classList.toggle('has-stage-chat', open);
      $('#btnStageChat')?.setAttribute('aria-expanded', String(open));
      if (open) {
        setPlayerOpen(false);
        closeCastDrawer();
      }
    },
    playSong(payload) {
      const song = state.songByNumber.get(String(payload?.number));
      if (!song) return;
      if (['ja', 'en'].includes(payload.language) && songLanguageAvailable(song, payload.language)) state.language = payload.language;
      if (state.route !== 'stage') routeTo('stage');
      playSongEntry(song);
    },
    // 桌宠的 agent 动作：她说完话之后界面真的要动起来。
    runAction(name, payload = {}) {
      if (name === 'open_memory' && payload.characterId) {
        const character = state.characterById.get(payload.characterId);
        if (!character?.episodes?.length) return false;
        routeTo('memory');
        selectMemoryCharacter(character.id);
        openMemoryFor(character.id, character.episodes[0] || 1);
        return true;
      }
      if (name === 'switch_character' && payload.characterId) {
        if (state.route !== 'stage') routeTo('stage');
        chooseCharacter(payload.characterId, { syncSong: false, source: 'external' });
        return true;
      }
      return false;
    },
  });
  $('#btnStageChat')?.addEventListener('click', () => {
    audio?.ensureContext();
    stageChat?.toggleChat();
    stageChat?.markActivity?.();
  });
  $('#petChatSettings')?.addEventListener('click', () => {
    openSheet('dialogueSheet');
    stageChat?.openSettings();
  });
  window.addEventListener('keydown', (event) => {
    if (event.code !== 'Escape' || !stageChat?.isOpen()) return;
    if ($$('.sheet').some((sheet) => !sheet.hidden)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    stageChat.closeChat();
  }, true);
}

function setLanguage(language, { autoplay = false } = {}) {
  if (onlinePlayback || localPlayback) {
    toast('在线或本地导入的曲目暂不支持切换歌词语言。', 2400);
    return;
  }
  const next = language === 'en' ? 'en' : 'ja';
  if (next === state.language) {
    const song = currentSong();
    if (song) applySong(song, { autoplay });
    return;
  }
  const wasPlaying = audio?.songPlaying || autoplay;
  state.language = next;
  Storage.write('language', next);
  $$('.lyric-card__lang button').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.lang === next));
  $$('#songLangFilter button').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.value === next));
  const song = currentSong();
  if (song) applySong(song, { autoplay: wasPlaying, force: true });
  renderSongsPage();
}

function nextSong(direction = 1, { autoplay = true } = {}) {
  // "Play next" outranks the normal queue (including shuffle) for one track.
  if (direction > 0 && state.upNext.length) {
    const number = state.upNext.shift();
    const song = state.songByNumber.get(String(number));
    if (song) {
      const base = queueSongList() || state.songs;
      const numbers = base.map((item) => Number(item.number));
      if (!numbers.includes(Number(song.number))) {
        const current = numbers.findIndex((value) => String(value) === String(state.songId));
        numbers.splice(Math.max(0, current + 1), 0, Number(song.number));
      }
      playSongEntry(song, {
        autoplay,
        queue: numbers,
        playlistId: state.queuePlaylistId || '',
      });
      return;
    }
  }
  if (localPlayback) {
    const queue = localPlayback.queue || [];
    if (!queue.length) return;
    syncQueue(localQueue, 'local', queue, localPlayback.track?.id, state.songMode);
    const next = localQueue.next(direction);
    if (next) void playLocalTrack(next, queue);
    return;
  }
  if (onlinePlayback) {
    const queue = onlinePlayback.queue || [];
    if (!queue.length) return;
    syncQueue(onlineQueue, 'online', queue, onlinePlayback.track?.id, state.songMode);
    const next = onlineQueue.next(direction);
    if (next) void playOnlineTrack(next, queue, onlinePlayback.sourceName);
    return;
  }
  if (!state.songs.length) return;
  // 从歌单播起来时，下一首/上一首在歌单里循环；否则走整个曲库。
  const list = queueSongList() || state.songs;
  syncQueue(charQueue, 'char', list, state.songId, state.songMode);
  const next = charQueue.next(direction);
  if (next) playSongEntry(next, { autoplay });
}

function playSongEntry(song, { autoplay = true, queue, playlistId = '' } = {}) {
  if (!song) return;
  // queue 显式传入 null 才是"切回整个曲库"；缺省时保留当前队列（next/prev 用）。
  if (queue !== undefined) setSongQueue(queue, playlistId);
  const previousPlaying = audio?.songPlaying;
  applySong(song, { autoplay: autoplay || previousPlaying, force: true });
  state.route = 'songs' === state.route ? 'songs' : state.route;
  // 本地曲目：后台把中文译词准备好（有缓存则立即生效）。
  if (song) void loadCinemaTranslation(song);
  updateActiveSongCard();
  if (state.route === 'songs') renderPlaylistHead(currentPlaylist());
}

/* ---- NetEase online playback -------------------------------------------- */

let onlineToken = 0;
let onlineLyricToken = 0;
const ONLINE_LYRIC_LANG = 'ja';

const neteaseLyricKey = (trackId) => `ne-${trackId}`;
const qqLyricKey = (trackId) => `qq-${trackId}`;
/** 在线曲目来自哪个平台：QQ 音乐的曲目带 source='qq'，其余按网易云处理。 */
const onlinePlatformOf = (track) => (track?.source === 'qq' ? 'qq' : 'netease');
const onlineLyricKey = (track) => (onlinePlatformOf(track) === 'qq'
  ? qqLyricKey(track?.id)
  : neteaseLyricKey(track?.id));
/** 在线曲目的歌词覆盖键既可能是 ne- 也可能是 qq-。 */
const isOnlineLyricKey = (key) => String(key || '').startsWith('ne-') || String(key || '').startsWith('qq-');
const localLyricKey = (trackId) => {
  const id = String(trackId || '');
  return id.startsWith('lm-') ? id : `lm-${id}`;
};

function storedOverrideLines(key, language = ONLINE_LYRIC_LANG) {
  const rows = lyricBook?.overrides?.[String(key)]?.[language]?.lines;
  return Array.isArray(rows) ? rows : null;
}

function linesWithOverride(key, baseLines, language = ONLINE_LYRIC_LANG) {
  const override = storedOverrideLines(key, language);
  if (!override) return baseLines;
  const translations = new Map((baseLines || []).map((line) => [Math.round(line.time * 1000), line.translation || '']));
  return override
    .map((line) => ({ time: Number(line.time) || 0, text: String(line.text || '') }))
    .filter((line) => line.text.trim())
    .sort((a, b) => a.time - b.time)
    .map((line, index) => ({
      ...line,
      custom: true,
      uid: `c-${index}`,
      translation: translations.get(Math.round(line.time * 1000)) || '',
    }));
}

function updateOnlineLyricButton() {
  const button = $('#btnPlayerLyrics');
  if (!button || !onlinePlayback) return;
  const custom = lyricBook.hasOverride(onlineLyricKey(onlinePlayback.track), ONLINE_LYRIC_LANG);
  button.disabled = false;
  button.classList.toggle('is-custom', custom);
  button.title = custom ? '网易云歌词已本地修改 · 点击继续编辑' : '编辑网易云歌词';
}

function updateOnlinePlayerUi(track, sourceName) {
  const cover = $('#playerThumb');
  if (cover) cover.src = track.cover || '/assets/gameui/music_player.png';
  const platformLabel = onlinePlatformOf(track) === 'qq' ? 'QQ 音乐' : '网易云';
  if ($('#playerTitle')) $('#playerTitle').textContent = track.title || `${platformLabel}歌曲`;
  if ($('#playerArtist')) $('#playerArtist').textContent = [track.artist, sourceName || platformLabel].filter(Boolean).join(' · ');
  updateOnlineLyricButton();
  document.title = `${track.title || `${platformLabel}歌曲`} · Anemone Echo`;
  updateTimeDisplay();
}

function mergeOnlineLyric(lrc, tlyric) {
  // 网易云写「作词：」，QQ 音乐写「词：」，两种都要挡掉。
  // 「歌: 某某」这种是曲目元信息（常见于翻唱/字幕组歌词），不是歌词本身。
  const credit = /^(歌|歌手|演唱|翻唱|原唱|作词|作曲|编曲|制作人|作詞|編曲|混音|母带|录音|和声|吉他|贝斯|鼓|弦乐|监制|出品|发行人|Lyrics|Singer|Vocals|Composer|Arranger|Producer|Mixing|Mastering|词|曲|编)\s*[:：]/i;
  const lines = parseLrc(lrc).filter((line) => !credit.test(line.text));
  const translations = new Map();
  for (const line of parseLrc(tlyric)) translations.set(Math.round(line.time * 1000), line.text);
  return lines.map((line, index) => ({
    ...line,
    uid: `ne-${index}`,
    translation: translations.get(Math.round(line.time * 1000)) || '',
  }));
}

/** Fetch the official online lyric (NetEase or QQ Music), then overlay this device's edits. */
async function fetchOnlineLyrics(track) {
  const key = onlineLyricKey(track);
  let base = [];
  let failed = false;
  try {
    if (onlinePlatformOf(track) === 'qq') {
      const data = await Qq.song(track.id);
      base = mergeOnlineLyric(data?.lyric?.lrc || '', data?.lyric?.translated || '');
    } else {
      const data = await Netease.lyric(track.id);
      base = mergeOnlineLyric(data?.lrc || '', data?.tlyric || '');
    }
  } catch (error) {
    failed = true;
    if (!storedOverrideLines(key)) throw error;
  }
  return { base, lines: linesWithOverride(key, base), failed };
}

/** Paint NetEase lyric lines on the stage lyric column. */
function paintOnlineLyrics(lines) {
  state.onlineLines = lines;
  state.lines = lines;
  state.activeLyric = -1;
  const list = $('#lyricsList');
  if (!list) return;
  if (!lines.length) {
    list.innerHTML = '<div class="lyric-empty">这首歌暂时没有可显示的歌词，点播放器右侧的笔形按钮可以自己写。</div>';
    return;
  }
  renderLyrics(list, lines, -1, (time) => {
    audio.seek(time);
    if (audio.song.paused && onlinePlayback) audio.playSong().catch(() => {});
  });
  updateActiveLyric(audio.songTime);
}

async function loadOnlineLyrics(track) {
  const token = ++onlineLyricToken;
  const list = $('#lyricsList');
  state.lines = [];
  state.onlineBaseLines = [];
  state.onlineLines = [];
  state.onlineLyricsLoaded = false;
  state.activeLyric = -1;
  const platformLabel = onlinePlatformOf(track) === 'qq' ? 'QQ 音乐' : '网易云';
  if (list) list.innerHTML = `<div class="lyric-empty">正在读取${platformLabel}歌词…</div>`;
  if (!track?.id) return;
  try {
    const { base, lines, failed } = await fetchOnlineLyrics(track);
    if (token !== onlineLyricToken || String(onlinePlayback?.track?.id) !== String(track.id)) return;
    state.onlineBaseLines = base;
    state.onlineLyricsLoaded = true;
    updateOnlineLyricButton();
    if (failed && !lines.length) {
      if (list) list.innerHTML = '<div class="lyric-empty">网易云歌词读取失败，稍后再切换一次试试；也可以点播放器右侧的笔形按钮自己写。</div>';
      return;
    }
    paintOnlineLyrics(lines);
  } catch (error) {
    if (token !== onlineLyricToken) return;
    state.onlineLyricsLoaded = true;
    state.lines = [];
    if (list) list.innerHTML = '<div class="lyric-empty">网易云歌词读取失败，稍后再切换一次试试。</div>';
  }
}

async function playOnlineTrack(track, queue = [], sourceName = '网易云歌单') {
  if (!track?.id) return false;
  const token = ++onlineToken;
  const list = Array.isArray(queue) && queue.length ? queue : [track];
  const index = Math.max(0, list.findIndex((item) => String(item.id) === String(track.id)));
  const platform = onlinePlatformOf(track);
  const label = platform === 'qq' ? 'QQ 音乐' : '网易云';
  audio.ensureContext();
  toast(`正在解析${label}音源…`, 1400);
  let info = null;
  try {
    if (platform === 'qq') {
      // 先把详情拿到手：既验证音源可用，也让歌词随后直接复用。
      info = await Qq.song(track.id);
    } else {
      info = await Netease.trackInfo(track.id);
    }
  } catch (error) {
    if (token !== onlineToken) return false;
    toast(`${label}音源不可用：${error.message}`, 4800);
    return false;
  }
  if (token !== onlineToken) return false;
  if (platform === 'qq' && !info?.track && !info?.lyric?.lrc) {
    // 详情接口没给曲子本身，但音频代理仍可能给出音源；这里只在两者都空时报错。
    const probe = await fetch(Qq.audioUrl(track.id), { method: 'HEAD' }).catch(() => null);
    if (probe && !probe.ok) {
      toast(`QQ 音乐音源不可用：${(await probe.json().catch(() => ({}))).error || `HTTP ${probe.status}`}`, 4800);
      return false;
    }
  }
  if (token !== onlineToken) return false;
  localPlayback = null;
  syncQueue(onlineQueue, 'online', list, track.id, state.songMode);
  onlinePlayback = { track, queue: list, index, sourceName, platform };
  audio.setSong(platform === 'qq' ? Qq.audioUrl(track.id) : Netease.audioUrl(track.id), { autoplay: true });
  renderPlaybackProgress(0, 0);
  updateOnlinePlayerUi(track, sourceName);
  state.lines = [];
  state.activeLyric = -1;
  state.onlineLyricsLoaded = false;
  $('#lyricsList')?.replaceChildren();
  const lyricsScroll = $('#lyricsScroll');
  if (lyricsScroll) lyricsScroll.scrollTop = 0;
  updateActiveSongCard();
  updatePlayButtons();
  neteasePage?.syncPlaying(track.id, true);
  qqPage?.syncPlaying(track.id, true);
  renderLocalMediaPlaying();
  void loadOnlineLyrics(track);
  if (info?.trial) toast('当前账号只有这首歌的试听片段。', 4200);
  return true;
}

/* ---- imported local audio ------------------------------------------------ */

function updateLocalPlayerUi(track) {
  const cover = $('#playerThumb');
  if (cover) cover.src = '/assets/gameui/music_player.png';
  if ($('#playerTitle')) $('#playerTitle').textContent = track.title || '本地曲目';
  const kind = String(track.type || '').replace(/^audio\//, '').toUpperCase() || 'AUDIO';
  if ($('#playerArtist')) $('#playerArtist').textContent = `本地导入 · ${kind}`;
  const button = $('#btnPlayerLyrics');
  if (button) {
    const custom = lyricBook.hasOverride(localLyricKey(track.id), ONLINE_LYRIC_LANG);
    button.disabled = false;
    button.classList.toggle('is-custom', custom);
    button.title = custom ? '本地歌词已修改 · 点击继续编辑' : '编辑本地曲目歌词（可导入 .lrc）';
  }
  document.title = `${track.title || '本地曲目'} · Anemone Echo`;
  updateTimeDisplay();
}

function renderLocalLyrics({ scrollTop = false } = {}) {
  const list = $('#lyricsList');
  if (!list) return;
  const track = localPlayback?.track;
  state.lines = track ? lyricBook.lines(localLyricKey(track.id), ONLINE_LYRIC_LANG) : [];
  state.activeLyric = -1;
  if (!state.lines.length) {
    list.innerHTML = '<div class="lyric-empty">本地曲目还没有歌词。<br>点播放器右侧的笔形按钮，可导入 .lrc 或手动填写。</div>';
    if (scrollTop) {
      const scroll = $('#lyricsScroll');
      if (scroll) scroll.scrollTop = 0;
    }
    return;
  }
  renderLyrics(list, state.lines, -1, (time) => {
    audio.seek(time);
    if (audio.song.paused && localPlayback) audio.playSong().catch(() => {});
  });
  if (scrollTop) {
    const scroll = $('#lyricsScroll');
    if (scroll) scroll.scrollTop = 0;
  }
  updateActiveLyric(audio?.songTime || 0);
}

async function playLocalTrack(track, queue = []) {
  if (!track?.id) return false;
  let url = '';
  try {
    url = await LocalMedia.getUrl(track.id);
  } catch (error) {
    toast(`本地音频读取失败：${error.message}`, 4200);
    return false;
  }
  if (!url) {
    toast('找不到这个本地音频，可能已被清理。', 3600);
    return false;
  }
  const list = Array.isArray(queue) && queue.length ? queue : [track];
  const index = Math.max(0, list.findIndex((item) => String(item.id) === String(track.id)));
  onlineLyricToken += 1;
  onlinePlayback = null;
  syncQueue(localQueue, 'local', list, track.id, state.songMode);
  localPlayback = { track, queue: list, index };
  neteasePage?.syncPlaying('', false);
  qqPage?.syncPlaying('', false);
  audio.setSong(url, { autoplay: true });
  renderPlaybackProgress(0, 0);
  updateLocalPlayerUi(track);
  updateActiveSongCard();
  updatePlayButtons();
  renderLocalLyrics({ scrollTop: true });
  renderLocalMediaPlaying();
  return true;
}

function stopLocalPlayback() {
  localPlayback = null;
  audio.pauseSong();
  audio.setSong('', { autoplay: false });
  state.lines = [];
  state.activeLyric = -1;
  $('#lyricsList')?.replaceChildren();
  renderPlaybackProgress(0, 0);
  const song = currentSong();
  if (song) applySong(song, { autoplay: false, force: true });
  renderLocalMediaPlaying();
}

function bindNeteasePage() {
  neteasePage = createNeteasePage({
    openSheet,
    closeSheets,
    toast,
    onPlay: playOnlineTrack,
  });
  neteasePage.mount();
  qqPage = createQqPage({
    openSheet,
    closeSheets,
    toast,
    onPlay: playOnlineTrack,
  });
  bindPlatformSwitch();
}

/* ---- 音乐平台切换（网易云 / QQ 音乐）------------------------------------- */

const PLATFORM_META = {
  netease: {
    kicker: 'NETEASE PLAYLISTS',
    title: '网易云歌单',
    sub: '连接你的网易云账号，在这里打开自己的歌单；点一首歌就会接进底部播放器。',
  },
  qq: {
    kicker: 'QQ MUSIC PLAYLISTS',
    title: 'QQ 音乐歌单',
    sub: '扫码连接 QQ 音乐，把那边账号里的歌单也接进同一个播放器。',
  },
};

function currentPlatform() {
  return Storage.read('musicPlatform', 'netease') === 'qq' ? 'qq' : 'netease';
}

function applyPlatform(platform, { persist = true } = {}) {
  const value = platform === 'qq' ? 'qq' : 'netease';
  state.musicPlatform = value;
  if (persist) Storage.write('musicPlatform', value);
  const meta = PLATFORM_META[value];
  if ($('#playlistKicker')) $('#playlistKicker').textContent = meta.kicker;
  if ($('#playlistTitle')) $('#playlistTitle').textContent = meta.title;
  if ($('#playlistSub')) $('#playlistSub').textContent = meta.sub;
  $$('#platformSwitch .platform-switch__item').forEach((button) => {
    const active = button.dataset.platform === value;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $$('[data-platform-panel]').forEach((panel) => { panel.hidden = panel.dataset.platformPanel !== value; });
  if ($('#neteaseAccountTools')) $('#neteaseAccountTools').hidden = value !== 'netease';
  if ($('#qqAccountTools')) $('#qqAccountTools').hidden = value !== 'qq';
  if (value === 'qq') qqPage?.activate();
  else neteasePage?.activate();
}

function bindPlatformSwitch() {
  $('#platformSwitch')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-platform]');
    if (!button) return;
    applyPlatform(button.dataset.platform);
  });
}

/* ---- custom playlists (bundled character songs) -------------------------- */

/** localStorage 里只存 { id, name, songs:[number], createdAt, updatedAt }。 */
function readPlaylists() {
  const raw = Storage.read(PLAYLIST_STORE, []);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const id = String(item.id || '').trim();
      const name = String(item.name || '').trim().slice(0, 40);
      if (!id || !name) return null;
      const songs = [...new Set((Array.isArray(item.songs) ? item.songs : [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0))];
      return {
        id,
        name,
        songs,
        createdAt: Number(item.createdAt) || Date.now(),
        updatedAt: Number(item.updatedAt) || Date.now(),
      };
    })
    .filter(Boolean);
}

function savePlaylists() {
  Storage.write(PLAYLIST_STORE, state.playlists);
}

function playlistById(id) {
  return state.playlists.find((playlist) => playlist.id === id) || null;
}

function playlistSongs(playlist) {
  if (!playlist) return [];
  return playlist.songs
    .map((number) => state.songByNumber.get(String(number)))
    .filter(Boolean);
}

function playlistHasSong(playlist, number) {
  return Boolean(playlist?.songs.includes(Number(number)));
}

function playlistCover(playlist) {
  const song = playlistSongs(playlist)[0];
  return song ? thumbOf(characterForSong(song)) : '';
}

function playlistDuration(playlist) {
  return playlistSongs(playlist).reduce((total, song) => total + (Number(song.duration) || 0), 0);
}

function playlistQueueNumbers(playlist) {
  return playlist ? playlist.songs.filter((number) => state.songByNumber.has(String(number))) : [];
}

function createPlaylist(name, songs = []) {
  const clean = String(name || '').trim().slice(0, 40);
  if (!clean) return null;
  const playlist = {
    id: `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: clean,
    songs: [...new Set(songs.map(Number).filter((value) => Number.isInteger(value) && value > 0))],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  state.playlists = [playlist, ...state.playlists];
  savePlaylists();
  return playlist;
}

function patchPlaylist(id, patch = {}) {
  const playlist = playlistById(id);
  if (!playlist) return null;
  if (patch.name != null) {
    const name = String(patch.name).trim().slice(0, 40);
    if (!name) return null;
    playlist.name = name;
  }
  if (Array.isArray(patch.songs)) {
    playlist.songs = [...new Set(patch.songs.map(Number).filter((value) => Number.isInteger(value) && value > 0))];
  }
  playlist.updatedAt = Date.now();
  savePlaylists();
  if (state.queuePlaylistId === id) state.songQueue = [...playlist.songs];
  return playlist;
}

function deletePlaylist(id) {
  const playlist = playlistById(id);
  if (!playlist) return;
  state.playlists = state.playlists.filter((item) => item.id !== id);
  if (state.playlistId === id) {
    state.playlistId = '';
    Storage.write(PLAYLIST_ACTIVE_STORE, '');
  }
  if (state.playlistAdding === id) state.playlistAdding = '';
  if (state.queuePlaylistId === id) {
    state.songQueue = null;
    state.queuePlaylistId = '';
  }
  savePlaylists();
}

function addSongToPlaylist(id, number) {
  const playlist = playlistById(id);
  const value = Number(number);
  if (!playlist || !Number.isInteger(value) || value <= 0) return false;
  if (playlist.songs.includes(value)) return false;
  playlist.songs.push(value);
  playlist.updatedAt = Date.now();
  savePlaylists();
  if (state.queuePlaylistId === id) state.songQueue = [...playlist.songs];
  return true;
}

function removeSongFromPlaylist(id, number) {
  const playlist = playlistById(id);
  const value = Number(number);
  if (!playlist) return false;
  const next = playlist.songs.filter((item) => item !== value);
  if (next.length === playlist.songs.length) return false;
  return Boolean(patchPlaylist(id, { songs: next }));
}

function setSongQueue(numbers, playlistId = '') {
  const list = Array.isArray(numbers)
    ? numbers.map(Number).filter((value) => Number.isInteger(value) && state.songByNumber.has(String(value)))
    : [];
  state.songQueue = list.length ? list : null;
  state.queuePlaylistId = list.length ? String(playlistId || '') : '';
}

function queueSongList() {
  if (!Array.isArray(state.songQueue) || !state.songQueue.length) return null;
  return state.songQueue.map((number) => state.songByNumber.get(String(number))).filter(Boolean);
}

function currentPlaylist() {
  const playlist = playlistById(state.playlistId);
  return playlist || null;
}

function selectPlaylist(id) {
  state.playlistId = playlistById(id) ? String(id) : '';
  state.playlistAdding = '';
  selectedSongNumber = '';
  Storage.write(PLAYLIST_ACTIVE_STORE, state.playlistId);
  renderSongsPage();
}

function songMatchesQuery(song, query) {
  if (!query) return true;
  const char = characterForSong(song);
  return [
    song.title?.ja, song.title?.en,
    song.artist?.ja, song.artist?.en,
    song.characterId, char?.name,
  ].filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
}

function renderSongsPage() {
  if (!state.playlistId || !playlistById(state.playlistId)) {
    state.playlistId = '';
    Storage.write(PLAYLIST_ACTIVE_STORE, '');
  }
  if (state.playlistAdding && !playlistById(state.playlistAdding)) state.playlistAdding = '';
  const createForm = $('#playlistCreateForm');
  const newButton = $('#btnPlaylistNew');
  if (createForm) createForm.hidden = true;
  if (newButton) newButton.hidden = false;
  renderPlaylistRail();
  renderPlaylistHead(currentPlaylist());
  renderSongResults();
  requestAnimationFrame(fitMemoryListHeight);
}

function renderPlaylistRail() {
  const list = $('#playlistList');
  const count = $('#playlistCount');
  if (count) count.textContent = String(state.playlists.length);
  const allButton = $('#btnPlaylistAll');
  if (allButton) {
    allButton.classList.toggle('is-active', !state.playlistId);
    allButton.setAttribute('aria-current', String(!state.playlistId));
  }
  const allCount = $('#playlistAllCount');
  if (allCount) allCount.textContent = `${state.songs.length} 首`;
  if (!list) return;
  list.innerHTML = state.playlists.length
    ? state.playlists.map((playlist) => {
      const cover = playlistCover(playlist);
      const active = playlist.id === state.playlistId;
      return `
        <button type="button" class="playlist-row${active ? ' is-active' : ''}" data-playlist-id="${esc(playlist.id)}" aria-current="${active}">
          <span class="playlist-row__cover">${cover ? `<img src="${esc(cover)}" alt="" loading="lazy" draggable="false">` : '<span class="playlist-row__note">♪</span>'}</span>
          <span class="playlist-row__copy"><strong>${esc(playlist.name)}</strong><em>${playlist.songs.length} 首</em></span>
          <span class="playlist-row__play" aria-hidden="true">›</span>
        </button>
      `;
    }).join('')
    : '<p class="playlist-empty">还没有歌单。把喜欢的角色曲收进来，就是一张自己的抒情诗合辑。</p>';
}

function renderPlaylistHead(playlist) {
  const head = $('#playlistHead');
  const banner = $('#playlistBanner');
  if (!head) return;
  head.hidden = !playlist;
  if (!playlist) {
    if (banner) banner.hidden = true;
    return;
  }
  const songs = playlistSongs(playlist);
  const singers = new Set(songs.map((song) => song.characterId)).size;
  const cover = playlistCover(playlist);
  const coverHost = $('#playlistHeadCover');
  if (coverHost) {
    coverHost.innerHTML = cover
      ? `<img src="${esc(cover)}" alt="" draggable="false">`
      : '<span class="playlist-head__note">♪</span>';
  }
  const nameNode = $('#playlistHeadName');
  if (nameNode) nameNode.textContent = playlist.name;
  const meta = $('#playlistHeadMeta');
  if (meta) {
    const queueHint = state.queuePlaylistId === playlist.id ? ' · 正在作为播放队列' : '';
    meta.textContent = `${playlist.songs.length} 首 · ${singers} 位演唱者 · ${fmtTime(playlistDuration(playlist))}${queueHint}`;
  }
  const playButton = $('#btnPlaylistPlay');
  if (playButton) playButton.disabled = !songs.length;
  const renameForm = $('#playlistRenameForm');
  if (renameForm) renameForm.hidden = true;
  const deleteButton = $('#btnPlaylistDelete');
  if (deleteButton) {
    clearTimeout(playlistDeleteTimer);
    deleteButton.classList.remove('is-armed');
    deleteButton.textContent = '删除歌单';
  }
  const addingTo = playlistById(state.playlistAdding);
  if (banner) {
    banner.hidden = !addingTo;
    const text = $('#playlistBannerText');
    if (text && addingTo) text.textContent = `正在添加到「${addingTo.name}」 · 点歌曲右侧的 ＋ 加入`;
  }
}

function renderSongResults() {
  const host = $('#songGrid');
  if (!host) return;
  const playlist = currentPlaylist();
  const addingTo = playlistById(state.playlistAdding);
  const playlistView = Boolean(playlist && !addingTo);
  const target = playlist || addingTo;
  const inPlaylist = (song) => Boolean(target && playlistHasSong(target, song.number));
  const query = ($('#songSearch')?.value || '').trim().toLowerCase();
  const language = state.language;
  const source = playlistView ? playlistSongs(playlist) : state.songs;
  const filtered = source.filter((song) => songMatchesQuery(song, query));
  const eyebrow = $('#view-songs .section-head .eyebrow');
  if (eyebrow) eyebrow.textContent = `CHARACTER SONGS · ${state.songs.length} TRACKS`;
  host.classList.toggle('is-playlist', playlistView);
  host.classList.toggle('is-adding', Boolean(addingTo));
  const summary = $('#songSummary');
  if (summary) {
    if (playlistView) {
      const singers = new Set(playlistSongs(playlist).map((song) => song.characterId)).size;
      summary.innerHTML = `
        <span><b>${playlist.songs.length}</b> 首 · ${singers} 位演唱者</span>
        <span>总时长 <b>${fmtTime(playlistDuration(playlist))}</b></span>
        <span>拖动排序 · 双击播放 · 右键管理</span>
        ${query ? `<span>筛选出 <b>${filtered.length}</b> 首</span>` : ''}
      `;
    } else if (addingTo) {
      summary.innerHTML = `
        <span>正在为 <b>${esc(addingTo.name)}</b> 选歌 · 点右侧 ＋ 加入</span>
        <span>已有 <b>${addingTo.songs.length}</b> 首</span>
      `;
    } else {
      summary.innerHTML = `
        <span><b>${state.songs.length}</b> 首角色曲</span>
        <span><b>${new Set(state.songs.map((song) => song.characterId)).size}</b> 位演唱者</span>
        <span><b>${state.songs.filter((song) => song.audio?.[language]).length}</b> 首有 ${language === 'ja' ? '日本語' : 'English'} 音轨</span>
      `;
    }
  }
  if (!filtered.length) {
    host.innerHTML = playlistView
      ? `<div class="missing-empty">${query ? '这张歌单里没有匹配的歌。' : '歌单还没有歌曲。点「添加歌曲」把喜欢的曲目收进来。'}</div>`
      : '<div class="missing-empty">没有找到符合条件的曲目。</div>';
    return;
  }
  host.innerHTML = filtered.map((song, index) => {
    const char = characterForSong(song);
    const number = String(song.number);
    const active = number === state.songId && !onlinePlayback && !localPlayback;
    const added = inPlaylist(song);
    const selected = playlistView && String(song.number) === String(selectedSongNumber);
    const tools = playlistView
      ? ''
      : `<span class="song-card__tools">
           <button type="button" class="song-tool song-tool--add${added ? ' is-added' : ''}" data-song-add="${number}" title="${added ? `已在「${esc(target.name)}」` : '加入歌单'}" aria-label="加入歌单">${added ? '✓' : '＋'}</button>
         </span>`;
    return `
      <article class="song-card${active ? ' is-active' : ''}${playlistView ? ' is-queue' : ''}${selected ? ' is-selected' : ''}" data-song="${number}" tabindex="0" role="button" aria-label="播放 ${esc(songTitle(song, language))}">
        <span class="song-card__index">${playlistView ? String(index + 1).padStart(2, '0') : String(song.number).padStart(3, '0')}</span>
        <span class="song-card__cover"><img src="${esc(thumbOf(char))}" alt="" loading="lazy" draggable="false"></span>
        <div class="song-card__info">
          <strong title="${esc(songTitle(song, language))}">${esc(songTitle(song, language))}</strong>
          <span>${esc(songArtist(song, language))} · ${esc(char?.name || song.characterId)}</span>
        </div>
        ${tools}
        ${playlistView ? '' : '<span class="song-card__beat" aria-hidden="true"><i></i><i></i><i></i></span>'}
      </article>
    `;
  }).join('');
  updateActiveSongCard();
}

function renderPlaylistPicker() {
  const number = Number(state.playlistPickSong);
  const song = state.songByNumber.get(String(number));
  const title = $('#playlistPickSong');
  if (title) {
    title.textContent = song
      ? `${songTitle(song)} · ${songArtist(song)} · ${characterForSong(song)?.name || song.characterId}`
      : '—';
  }
  const host = $('#playlistPickList');
  if (!host) return;
  host.innerHTML = state.playlists.length
    ? state.playlists.map((playlist) => {
      const has = playlistHasSong(playlist, number);
      const cover = playlistCover(playlist);
      return `
        <button type="button" class="playlist-pick${has ? ' is-added' : ''}" data-pick-playlist="${esc(playlist.id)}" ${has ? 'aria-disabled="true"' : ''}>
          <span class="playlist-pick__cover">${cover ? `<img src="${esc(cover)}" alt="" loading="lazy" draggable="false">` : '<span class="playlist-pick__note">♪</span>'}</span>
          <span class="playlist-pick__copy"><strong>${esc(playlist.name)}</strong><em>${playlist.songs.length} 首</em></span>
          <span class="playlist-pick__action">${has ? '已在' : '加入'}</span>
        </button>
      `;
    }).join('')
    : '<p class="playlist-empty">还没有歌单。在下面给这张合辑起个名字。</p>';
  const nameInput = $('#playlistPickName');
  if (nameInput) nameInput.value = '';
}

function openPlaylistPicker(number) {
  state.playlistPickSong = Number(number) || 0;
  renderPlaylistPicker();
  openSheet('playlistPickSheet');
  requestAnimationFrame(() => $('#playlistPickList button')?.focus?.({ preventScroll: true }));
}

function handleSongAdd(number) {
  const adding = playlistById(state.playlistAdding);
  if (!adding) {
    openPlaylistPicker(number);
    return;
  }
  if (!addSongToPlaylist(adding.id, number)) {
    toast(`「${adding.name}」里已经有这一首了`, 1800);
    return;
  }
  toast(`已加入「${adding.name}」`, 1400);
  // 只更新这一行和计数，不整页重绘：连续点选时按钮不会在脚下被换掉。
  const button = document.querySelector(`[data-song-add="${number}"]`);
  if (button) {
    button.classList.add('is-added');
    button.textContent = '✓';
    button.title = `已在「${adding.name}」`;
  }
  renderPlaylistRail();
  renderPlaylistHead(adding);
  const summary = $('#songSummary');
  if (summary) {
    const spans = summary.querySelectorAll('span');
    if (spans[1]) spans[1].innerHTML = `已有 <b>${adding.songs.length}</b> 首`;
  }
}

/* ---- 风格标签与随机偏好 ------------------------------------------------ */

const STYLE_TAGS = Object.freeze([
  { id: 'melancholy', label: '忧郁' },
  { id: 'gentle', label: '温柔' },
  { id: 'uplifting', label: '昂扬' },
  { id: 'dreamy', label: '梦幻' },
  { id: 'sorrow', label: '悲怆' },
  { id: 'resolve', label: '坚定' },
  { id: 'mystery', label: '神秘' },
  { id: 'longing', label: '眷恋' },
  { id: 'quiet', label: '安静' },
  { id: 'midtempo', label: '中速' },
  { id: 'intense', label: '激烈' },
  { id: 'piano', label: '钢琴' },
  { id: 'strings', label: '弦乐' },
  { id: 'electronic', label: '电子' },
  { id: 'rock', label: '摇滚' },
  { id: 'folk', label: '民谣' },
  { id: 'orchestral', label: '管弦' },
  { id: 'chorus', label: '合唱' },
]);
const STYLE_TAG_IDS = new Set(STYLE_TAGS.map((tag) => tag.id));
const STYLE_TAG_LABELS = new Map(STYLE_TAGS.map((tag) => [tag.id, tag.label]));

function normalizedTagList(value) {
  return Array.isArray(value) ? value.filter((id) => STYLE_TAG_IDS.has(id)) : [];
}

function songStyleTags(number) {
  const styles = state.songStyles;
  if (!styles || typeof styles !== 'object') return [];
  return normalizedTagList(styles[String(number)]);
}

function writeSongStyle(number, tags) {
  const styles = { ...(state.songStyles || {}) };
  const clean = normalizedTagList(tags);
  if (clean.length) styles[String(number)] = clean;
  else delete styles[String(number)];
  state.songStyles = styles;
  Storage.write('songStyles', styles);
}

function preferenceTags() {
  return normalizedTagList(state.stylePreference);
}

function writeStylePreference(tags) {
  const clean = normalizedTagList(tags);
  state.stylePreference = clean;
  Storage.write('stylePreference', clean);
}

/** 随机权重：偏好标签匹配 + 与当前曲目的 Jaccard 相似度；无标签保持 1。 */
function styleWeightOf(song) {
  if (!song) return 1;
  const tags = new Set(songStyleTags(song.number));
  if (!tags.size) return 1;
  const preferred = new Set(preferenceTags());
  let score = 0;
  if (preferred.size) {
    let hits = 0;
    for (const tag of tags) if (preferred.has(tag)) hits += 1;
    score += 0.7 * (hits / Math.max(1, Math.min(preferred.size, tags.size)));
  }
  const current = new Set(songStyleTags(state.songId));
  if (current.size) {
    let overlap = 0;
    for (const tag of tags) if (current.has(tag)) overlap += 1;
    const union = new Set([...tags, ...current]).size;
    score += 0.5 * (overlap / union);
  }
  return 1 + score * 4;
}

function applyStyleWeights() {
  charQueue.setWeights(styleWeightOf);
}

function markedStyleCount() {
  if (!state.songStyles || typeof state.songStyles !== 'object') return 0;
  return Object.keys(state.songStyles)
    .filter((number) => state.songByNumber.has(String(number)) && songStyleTags(number).length)
    .length;
}

function renderStyleSheet() {
  const preferred = new Set(preferenceTags());
  const prefHost = $('#stylePrefChips');
  if (prefHost) {
    prefHost.innerHTML = STYLE_TAGS.map((tag) => {
      const active = preferred.has(tag.id);
      return `<button type="button" class="style-chip${active ? ' is-active' : ''}" data-style-pref="${tag.id}" aria-pressed="${active}">${tag.label}</button>`;
    }).join('');
  }
  const hint = $('#stylePrefHint');
  if (hint) {
    hint.textContent = preferred.size
      ? `随机偏好：${[...preferred].map((id) => STYLE_TAG_LABELS.get(id)).join('、')}。未打标签的歌曲保持均匀权重。`
      : '未选择时，随机播放保持均匀；选中的标签会让对应歌曲更容易被抽到。';
  }

  const select = $('#styleSongSelect');
  if (select) {
    if (!select.options.length) {
      select.innerHTML = state.songs.map((song) => {
        const name = characterForSong(song)?.name || song.characterId || '';
        return `<option value="${song.number}">${String(song.number).padStart(3, '0')} · ${esc(songTitle(song))}${name ? ` · ${esc(name)}` : ''}</option>`;
      }).join('');
    }
    const number = Number(state.styleEditSong) || Number(state.songId) || state.songs[0]?.number || 0;
    state.styleEditSong = number;
    select.value = String(number);
  }

  const editNumber = Number(state.styleEditSong) || 0;
  const active = new Set(songStyleTags(editNumber));
  const tagHost = $('#styleTagChips');
  if (tagHost) {
    tagHost.innerHTML = STYLE_TAGS.map((tag) => {
      const on = active.has(tag.id);
      return `<button type="button" class="style-chip${on ? ' is-active' : ''}" data-style-tag="${tag.id}" aria-pressed="${on}">${tag.label}</button>`;
    }).join('');
  }
  const stat = $('#styleStat');
  if (stat) stat.textContent = `${markedStyleCount()} / ${state.songs.length || 138} 首已标记`;
}

function openStyleSheet(number) {
  const target = Number(number) || Number(state.styleEditSong) || Number(state.songId) || state.songs[0]?.number || 0;
  state.styleEditSong = target;
  renderStyleSheet();
  openSheet('styleSheet');
}

function bindStyleControls() {
  $('#btnStylePrefs')?.addEventListener('click', () => openStyleSheet(state.songId));
  $('#stylePrefChips')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-style-pref]');
    if (!button) return;
    const id = button.dataset.stylePref;
    const next = new Set(preferenceTags());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    writeStylePreference(STYLE_TAGS.filter((tag) => next.has(tag.id)).map((tag) => tag.id));
    applyStyleWeights();
    renderStyleSheet();
  });
  $('#styleTagChips')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-style-tag]');
    if (!button) return;
    const id = button.dataset.styleTag;
    const next = new Set(songStyleTags(state.styleEditSong));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    writeSongStyle(state.styleEditSong, STYLE_TAGS.filter((tag) => next.has(tag.id)).map((tag) => tag.id));
    applyStyleWeights();
    renderStyleSheet();
  });
  $('#styleSongSelect')?.addEventListener('change', (event) => {
    state.styleEditSong = Number(event.target.value) || 0;
    renderStyleSheet();
  });
  $('#btnStyleClearSong')?.addEventListener('click', () => {
    writeSongStyle(state.styleEditSong, []);
    applyStyleWeights();
    renderStyleSheet();
  });
  $('#btnStyleClearPrefs')?.addEventListener('click', () => {
    writeStylePreference([]);
    applyStyleWeights();
    renderStyleSheet();
  });
  applyStyleWeights();
}

/* ---- 歌单拖拽 / 双击 / 右键菜单 ---------------------------------------- */

function updateSongSelection() {
  const host = $('#songGrid');
  if (!host) return;
  host.querySelectorAll('.song-card[data-song]').forEach((card) => {
    card.classList.toggle('is-selected', String(card.dataset.song) === String(selectedSongNumber));
  });
}

function movePlaylistSongTo(id, number, finalIndex) {
  const playlist = playlistById(id);
  const value = Number(number);
  if (!playlist) return false;
  const from = playlist.songs.indexOf(value);
  if (from < 0) return false;
  const songs = [...playlist.songs];
  const [item] = songs.splice(from, 1);
  const target = Math.max(0, Math.min(Number(finalIndex) || 0, songs.length));
  songs.splice(target, 0, item);
  if (songs.every((entry, index) => entry === playlist.songs[index])) return false;
  return Boolean(patchPlaylist(id, { songs }));
}

function playlistDragSource(event) {
  const playlist = currentPlaylist();
  if (!playlist || playlistById(state.playlistAdding)) return null;
  // 有搜索过滤时，屏幕上的顺序不代表歌单顺序，先不允许拖拽。
  if (($('#songSearch')?.value || '').trim()) return null;
  const card = event.target.closest?.('.song-card[data-song]');
  if (!card || event.target.closest('.song-tool')) return null;
  return { playlist, card, number: Number(card.dataset.song) };
}

function clearSongDragVisuals(drag = songDrag) {
  drag?.ghost?.remove();
  drag?.card?.classList.remove('is-dragging');
  document.body.classList.remove('is-song-dragging');
  document.querySelectorAll('#songGrid .is-drop-before, #songGrid .is-drop-after')
    .forEach((card) => card.classList.remove('is-drop-before', 'is-drop-after'));
}

function startSongDrag(event) {
  const pending = songDragPending;
  if (!pending) return;
  songDragPending = null;
  const rect = pending.card.getBoundingClientRect();
  const ghost = pending.card.cloneNode(true);
  ghost.classList.add('song-drag-ghost');
  ghost.style.width = `${rect.width}px`;
  ghost.style.left = `${rect.left}px`;
  ghost.style.top = `${rect.top}px`;
  ghost.setAttribute('aria-hidden', 'true');
  document.body.append(ghost);
  pending.card.classList.add('is-dragging');
  document.body.classList.add('is-song-dragging');
  songDrag = {
    ...pending,
    ghost,
    offsetX: event.clientX - rect.left,
    offsetY: event.clientY - rect.top,
    insertIndex: null,
  };
  event.preventDefault?.();
}

function updateSongDrag(event) {
  if (!songDrag) return;
  event.preventDefault?.();
  const { ghost, offsetX, offsetY } = songDrag;
  ghost.style.left = `${event.clientX - offsetX}px`;
  ghost.style.top = `${event.clientY - offsetY}px`;
  const margin = 70;
  if (event.clientY < margin) window.scrollBy(0, -14);
  else if (event.clientY > window.innerHeight - margin) window.scrollBy(0, 14);
  const cards = [...document.querySelectorAll('#songGrid .song-card[data-song]')];
  const entries = cards.map((card) => ({ card, rect: card.getBoundingClientRect() }));
  const rows = [];
  for (const entry of entries) {
    const row = rows.find((candidate) => Math.abs(candidate.top - entry.rect.top) <= 6);
    if (row) row.items.push(entry);
    else rows.push({ top: entry.rect.top, items: [entry] });
  }
  rows.sort((a, b) => a.top - b.top);
  for (const row of rows) {
    row.items.sort((a, b) => a.rect.left - b.rect.left);
    row.height = Math.max(...row.items.map((item) => item.rect.height));
  }

  let rowIndex = rows.findIndex((row) => event.clientY < row.top + row.height / 2);
  if (rowIndex < 0) rowIndex = Math.max(0, rows.length - 1);
  const targetRow = rows[rowIndex];
  let column = targetRow ? targetRow.items
    .filter((item) => event.clientX >= item.rect.left + item.rect.width / 2).length : 0;
  if (targetRow) column = Math.min(column, targetRow.items.length);
  let insertIndex = 0;
  for (let index = 0; index < rowIndex; index += 1) insertIndex += rows[index].items.length;
  insertIndex += column;
  insertIndex = Math.max(0, Math.min(insertIndex, cards.length));

  songDrag.insertIndex = insertIndex;
  entries.forEach((entry) => entry.card.classList.remove('is-drop-before', 'is-drop-after'));
  if (insertIndex < cards.length) {
    if (cards[insertIndex] !== songDrag.card) cards[insertIndex].classList.add('is-drop-before');
  } else if (cards.length && cards[cards.length - 1] !== songDrag.card) {
    cards[cards.length - 1].classList.add('is-drop-after');
  }
}

function finishSongDrag() {
  if (songDragPending && !songDrag) {
    songDragPending = null;
    return;
  }
  if (!songDrag) return;
  const drag = songDrag;
  songDrag = null;
  clearSongDragVisuals(drag);
  suppressSongClickUntil = Date.now() + 400;
  const playlist = playlistById(drag.playlistId);
  if (!playlist || drag.insertIndex === null) return;
  if (movePlaylistSongTo(playlist.id, drag.number, drag.insertIndex)) {
    selectedSongNumber = String(drag.number);
    renderSongResults();
    renderPlaylistHead(currentPlaylist());
  }
}

function cancelSongDrag() {
  songDragPending = null;
  if (!songDrag) return;
  const drag = songDrag;
  songDrag = null;
  clearSongDragVisuals(drag);
  suppressSongClickUntil = Date.now() + 300;
}

function ensureSongMenu() {
  let menu = $('#songContextMenu');
  if (menu) return menu;
  menu = document.createElement('div');
  menu.id = 'songContextMenu';
  menu.className = 'context-menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  document.body.append(menu);
  menu.addEventListener('click', (event) => {
    const button = event.target.closest('[data-song-menu]');
    if (!button) return;
    const action = button.dataset.songMenu;
    const number = songMenuNumber;
    closeSongMenu();
    runSongMenuAction(action, number);
  });
  return menu;
}

function openSongMenu(event, number) {
  if (!state.songByNumber.get(String(number))) return;
  const menu = ensureSongMenu();
  songMenuNumber = number;
  const playlist = currentPlaylist();
  const inPlaylist = Boolean(playlist && !playlistById(state.playlistAdding));
  const items = [
    ['play', '播放'],
    ['next', '下一首播放'],
    ['style', '编辑风格标签'],
    ['add', '加入其他歌单'],
  ];
  if (inPlaylist) items.push(['top', '移到顶部'], ['bottom', '移到底部'], ['remove', '移出歌单']);
  menu.innerHTML = items.map(([action, label]) => (
    `<button type="button" class="context-menu__item${action === 'remove' ? ' context-menu__item--danger' : ''}" data-song-menu="${action}" role="menuitem">${label}</button>`
  )).join('');
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const x = Math.min(Math.max(8, event.clientX), window.innerWidth - rect.width - 8);
  const y = Math.min(Math.max(8, event.clientY), window.innerHeight - rect.height - 8);
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
}

function closeSongMenu() {
  const menu = $('#songContextMenu');
  if (menu) menu.hidden = true;
}

function queuePlayNext(number) {
  const song = state.songByNumber.get(String(number));
  if (!song) return false;
  const value = Number(song.number);
  if (!state.upNext.includes(value)) state.upNext.push(value);
  toast(`下一首播放：${songTitle(song)}`, 1800);
  return true;
}

function runSongMenuAction(action, number) {
  const song = state.songByNumber.get(String(number));
  if (!song) return;
  const playlist = currentPlaylist();
  const inPlaylist = Boolean(playlist && !playlistById(state.playlistAdding));
  if (action === 'play') {
    if (inPlaylist) {
      const songs = playlistSongs(playlist);
      const index = songs.findIndex((item) => String(item.number) === String(number));
      playPlaylist(playlist, Math.max(0, index));
    } else {
      playSongEntry(song, { autoplay: true, queue: null });
    }
    return;
  }
  if (action === 'next') {
    queuePlayNext(number);
    return;
  }
  if (action === 'style') {
    openStyleSheet(number);
    return;
  }
  if (action === 'add') {
    openPlaylistPicker(number);
    return;
  }
  if (!inPlaylist) return;
  if (action === 'remove') {
    if (removeSongFromPlaylist(playlist.id, number)) {
      toast('已移出歌单', 1500);
      renderSongResults();
      renderPlaylistHead(currentPlaylist());
    }
    return;
  }
  if (action === 'top' || action === 'bottom') {
    const finalIndex = action === 'top' ? 0 : playlist.songs.length - 1;
    if (movePlaylistSongTo(playlist.id, number, finalIndex)) {
      selectedSongNumber = String(number);
      renderSongResults();
      renderPlaylistHead(currentPlaylist());
    }
  }
}

function bindSongInteractions() {
  const host = $('#songGrid');
  if (!host) return;
  host.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const source = playlistDragSource(event);
    if (!source) return;
    songDragPending = {
      pointerId: event.pointerId,
      playlistId: source.playlist.id,
      number: source.number,
      card: source.card,
      startX: event.clientX,
      startY: event.clientY,
    };
    try { host.setPointerCapture(event.pointerId); } catch { /* 指针已释放 */ }
  });
  host.addEventListener('pointermove', (event) => {
    if (songDragPending && !songDrag) {
      const dx = event.clientX - songDragPending.startX;
      const dy = event.clientY - songDragPending.startY;
      if (Math.hypot(dx, dy) < 6) return;
      startSongDrag(event);
    }
    if (songDrag) updateSongDrag(event);
  });
  host.addEventListener('pointerup', finishSongDrag);
  host.addEventListener('pointercancel', cancelSongDrag);
  host.addEventListener('contextmenu', (event) => {
    const card = event.target.closest('.song-card[data-song]');
    if (!card) return;
    event.preventDefault();
    openSongMenu(event, Number(card.dataset.song));
  });
  document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest?.('#songContextMenu')) closeSongMenu();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSongMenu();
  });
  window.addEventListener('scroll', closeSongMenu, true);
  window.addEventListener('resize', closeSongMenu);
  updateSongSelection();
}

function playPlaylist(playlist, start = 0, { announce = false } = {}) {
  if (!playlist) return;
  const songs = playlistSongs(playlist);
  if (!songs.length) {
    toast('歌单还没有歌曲。', 1800);
    return;
  }
  const index = Math.max(0, Math.min(Number(start) || 0, songs.length - 1));
  playSongEntry(songs[index], {
    autoplay: true,
    queue: playlistQueueNumbers(playlist),
    playlistId: playlist.id,
  });
  if (announce) toast(`播放歌单「${playlist.name}」· ${songs.length} 首`, 2000);
}

let playlistDeleteTimer = 0;
let selectedSongNumber = '';
let songDrag = null;
let songDragPending = null;
let suppressSongClickUntil = 0;
let songMenuNumber = 0;

function handlePlaylistPick(id) {
  const playlist = playlistById(id);
  const number = Number(state.playlistPickSong);
  if (!playlist) return;
  if (playlistHasSong(playlist, number)) {
    toast(`「${playlist.name}」里已经有这一首了`, 2200);
    return;
  }
  addSongToPlaylist(playlist.id, number);
  toast(`已加入「${playlist.name}」`, 2000);
  closeSheets();
  renderSongsPage();
}

function currentSongNumber() {
  return state.songId;
}

function renderMemoryCharacters(filter = '') {
  const host = $('#memoryCharacters');
  if (!host) return;
  const query = filter.trim().toLowerCase();
  const list = state.memoryCharacters.filter((character) => {
    if (!query) return true;
    return `${character.name} ${character.id}`.toLowerCase().includes(query);
  });
  const count = $('#memoryCharCount');
  if (count) count.textContent = `${list.length} / ${state.memoryCharacters.length}`;
  // 搜不到人时不能只留一块空白：歌曲页有「没有找到符合条件的曲目。」，
  // 这里之前什么都不显示，看着像列表加载失败。
  if (!list.length) {
    host.innerHTML = `<div class="missing-empty">没有找到符合条件的角色。${
      query ? `试试只搜名字，或清空搜索框。` : ''
    }</div>`;
    return;
  }
  host.innerHTML = list.map((character) => {
    const thumb = thumbOf(character);
    return `
      <button type="button" class="mem-char${character.id === state.memoryCharacterId ? ' is-active' : ''}${character.hasModel ? '' : ' is-missing'}" data-memory-character="${character.id}">
        ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" draggable="false">` : '<span class="mem-char__thumb-fallback"></span>'}
        <span>
          <span class="mem-char__name">${esc(character.name)}</span>
          <span class="mem-char__sub">No. ${String(character.number).padStart(3, '0')} ${character.hasModel ? '· MEMENTO' : '· 未解包'}</span>
        </span>
        <span class="mem-char__count">${String((character.episodes || []).length).padStart(2, '0')}</span>
      </button>
    `;
  }).join('');
}

function selectMemoryCharacter(characterId) {
  const character = state.characterById.get(characterId) || state.memoryCharacters.find((item) => item.id === characterId);
  if (!character) return;
  state.memoryCharacterId = character.id;
  Storage.write('memoryCharacterId', character.id);
  renderMemoryCharacters($('#memorySearch')?.value || '');
  updateMemoryHero(character);
}

function memoryBookmark(character) {
  const stored = state.memoryPosition;
  return stored?.cid === character.id && character.episodes?.includes(stored.episode) ? stored : null;
}

function updateMemoryHero(character) {
  if (!character) return;
  const art = artOf(character);
  const hero = $('#memoryHeroArt');
  if (hero) {
    hero.src = art || thumbOf(character);
    hero.alt = character.name;
    hero.style.display = art || thumbOf(character) ? '' : 'none';
  }
  $('#memoryHeroName').textContent = character.name;
  $('#memoryHeroMeta').textContent = `No. ${String(character.number).padStart(3, '0')} · ${(character.episodes || []).length} 段回忆 · ${character.voiceCount || 0} 条原声 · ${character.hasModel ? 'Live2D 就绪' : '素材缺失'}`;
  const resumeButton = $('#btnMemoryContinue');
  const stored = memoryBookmark(character);
  const episodes = character.episodes || [];
  if (resumeButton) {
    resumeButton.disabled = !episodes.length;
    resumeButton.textContent = stored ? `${stored.done ? '重看' : '继续'} · 第${stored.episode}话` : '打开第一话';
  }
  const firstButton = $('#btnMemoryFirst');
  if (firstButton) {
    firstButton.disabled = !episodes.length;
    firstButton.hidden = !stored;
  }
  const headNote = $('#chapterHeadNote');
  if (headNote) headNote.textContent = episodes.length ? `已阅读 ${episodes.filter((episode) => isRead(character.id, episode)).length} / ${episodes.length}` : '暂无章节';
  renderChapterGrid(character);
}

function renderChapterGrid(character) {
  const grid = $('#chapterGrid');
  if (!grid) return;
  const episodes = character?.episodes || [];
  if (!episodes.length) {
    grid.innerHTML = '<div class="missing-empty">这位角色的回忆还没有导入。请在「同步」页检查素材路径。</div>';
    return;
  }
  grid.innerHTML = episodes.map((episode) => {
    const read = isRead(character.id, episode);
    return `
      <button type="button" class="chapter-card${read ? ' is-read' : ''}" data-memory-character="${esc(character.id)}" data-memory-episode="${episode}">
        <span class="chapter-card__num">${roman(episode)}</span>
        <span class="chapter-card__body">
          <strong>第${episode}话</strong>
          <p>${read ? '已读 · 点击再次走进这段记忆。' : '原声日语 · 官方简中 · Live2D 表情演出'}</p>
          <span class="chapter-card__meta"><span>VOICE</span><span class="dot">·</span><span>MOTION</span><span class="dot">·</span><span>${read ? 'READ' : 'NEW'}</span></span>
        </span>
      </button>
    `;
  }).join('');
}

function renderMemoryPage() {
  if (!state.memoryCharacters.length) {
    $('#memoryCharacters').innerHTML = '<div class="missing-empty">回忆数据尚未生成。请先运行 <code>py tools/import_memory.py</code>。</div>';
    return;
  }
  const storedMemory = state.characterById.get(state.memoryCharacterId);
  const initial = storedMemory?.episodes?.length
    ? state.memoryCharacterId
    : state.memoryCharacters[0].id;
  state.memoryCharacterId = initial;
  renderMemoryCharacters($('#memorySearch')?.value || '');
  const character = state.characterById.get(initial) || state.memoryCharacters[0];
  updateMemoryHero(character);
  const total = state.memoryCharacters.reduce((sum, item) => sum + (item.episodes?.length || 0), 0);
  const read = Object.values(state.readMap || {}).reduce((sum, episodes) => sum + Object.keys(episodes || {}).length, 0);
  const progress = $('#memoryProgress');
  if (progress) progress.textContent = `${read} / ${total} 话已读`;
  requestAnimationFrame(fitMemoryListHeight);
}

/**
 * 回忆目录左栏要停在底栏以上，而它上方还有页头、搜索行和 22px 间距；
 * 只按 100vh - 顶栏 - 底栏 算会多出一截，最后几位角色就藏到底栏下面，
 * 必须整页往下滚才能看到。这里按左栏真正开始的位置算一次高度。
 */
function fitMemoryListHeight() {
  fitStickyRail('#view-memory', '.memory-characters');
  fitStickyRail('#view-songs', '.playlist-rail');
}

function fitStickyRail(viewSelector, asideSelector) {
  const view = document.querySelector(viewSelector);
  if (!view || view.hidden) return;
  const aside = view.querySelector(asideSelector);
  if (!aside) return;
  // 窄屏把左栏换成下方的横向块，高度交给样式表。
  if (!window.matchMedia('(min-width: 881px)').matches) {
    aside.style.removeProperty('max-height');
    return;
  }
  const main = document.querySelector('#main');
  const footer = document.querySelector('.game-footer');
  const footerHeight = footer?.getBoundingClientRect().height || 96;
  // 左栏顶部在滚动容器里的位置不随页面滚动变化；逐层累加 offsetTop 最稳。
  let top = aside.getBoundingClientRect().top;
  if (main) {
    let y = 0;
    let node = aside;
    while (node && node !== main) { y += node.offsetTop; node = node.offsetParent; }
    if (node === main) top = y;
  }
  const available = Math.floor(window.innerHeight - top - footerHeight - 16);
  aside.style.maxHeight = `${Math.max(240, available)}px`;
}

function openMemoryFor(characterId, episode = 1, beat = null) {
  const character = state.characterById.get(characterId);
  if (!character) return;
  if (!(character.episodes || []).includes(Number(episode))) {
    toast('这一章尚未导入。');
    return;
  }
  closeSheets();
  void memoryTheater.open(character, Number(episode), beat);
}

function openSavedMemory() {
  const character = currentCharacter();
  if (!character) return;
  const episodes = character.episodes || [];
  if (!episodes.length) {
    toast('她还没有已导入的回忆。');
    return;
  }
  resumeMemory(character);
}

function resumeMemory(character) {
  const stored = memoryBookmark(character);
  openMemoryFor(character.id, stored?.episode ?? character.episodes?.[0] ?? 1, stored?.done ? null : stored?.beat);
}

function mergeCharacters() {
  const map = new Map();
  for (const character of state.localCharacters) {
    map.set(character.id, {
      ...character,
      hasModel: true,
      art: normalizeAssetPath(character.art) || `/assets/memento/art/${character.id}.png`,
      thumb: normalizeAssetPath(character.thumb),
      voices: (character.voices || []).map(normalizeAssetPath),
      voicesUs: (character.voicesUs || []).map((src) => (src ? normalizeAssetPath(src) : '')),
      episodes: character.episodes || [],
      memoryVoiceCount: character.voiceCount || 0,
    });
  }
  for (const memoryCharacter of state.memoryCharacters) {
    const local = state.characterById.get(memoryCharacter.id);
    const merged = {
      ...(local || {}),
      ...memoryCharacter,
      hasModel: Boolean(local?.hasModel),
      art: local ? (local.art || `/assets/memento/art/${local.id}.png`) : (memoryCharacter.art || ''),
      thumb: local?.thumb || memoryCharacter.thumb || '',
      episodes: memoryCharacter.episodes || local?.episodes || [],
      voiceCount: memoryCharacter.voiceCount || local?.voiceCount || 0,
    };
    map.set(memoryCharacter.id, merged);
  }
  for (const missing of state.audit?.missing || []) {
    if (!map.has(missing.id)) {
      map.set(missing.id, {
        ...missing, hasModel: false, episodes: [], voiceCount: 0, art: '', thumb: '',
      });
    } else {
      map.get(missing.id).missing = true;
      map.get(missing.id).hasModel = false;
    }
  }
  state.characters = [...map.values()].sort((a, b) => (a.number || 0) - (b.number || 0));
  state.characterById = new Map(state.characters.map((character) => [character.id, character]));
  state.memoryCharacters = state.characters.filter((character) => (character.episodes || []).length);
}

function renderArchivePage() {
  const host = $('#archiveGrid');
  if (!host) return;
  const filter = state.archiveFilter;
  const query = state.archiveQuery.trim().toLowerCase();
  const list = state.characters.filter((character) => {
    if (filter === 'ready' && !character.hasModel) return false;
    if (filter === 'missing' && character.hasModel) return false;
    if (!query) return true;
    return `${character.name} ${character.id} ${character.number}`.toLowerCase().includes(query);
  });
  const summary = $('#archiveSummary');
  if (summary) {
    const ready = state.characters.filter((character) => character.hasModel).length;
    const withMemory = state.characters.filter((character) => (character.episodes || []).length).length;
    summary.innerHTML = `
      <span><b>${state.characters.length}</b> 位记录</span>
      <span><b>${ready}</b> 位有 Live2D</span>
      <span><b>${withMemory}</b> 位有回忆</span>
      <span><b>${state.characters.length - ready}</b> 位待解包</span>
    `;
  }
  host.innerHTML = list.map((character) => {
    const art = artOf(character);
    return `
      <article class="archive-card${character.hasModel ? '' : ' is-missing'}" data-character-detail="${esc(character.id)}" tabindex="0" role="button" aria-label="${esc(character.name)} 的角色档案">
        <div class="archive-card__art">
          ${art ? `<img src="${esc(art)}" alt="${esc(character.name)}" loading="lazy" draggable="false">` : `<div class="archive-glyph">${esc((character.name || '?').slice(0, 1))}</div>`}
          <span class="archive-card__num">NO. ${String(character.number).padStart(3, '0')}</span>
          ${character.hasModel ? '' : '<span class="archive-card__missing">MATERIAL MISSING</span>'}
        </div>
        <div class="archive-card__body">
          <strong>${esc(character.name)}</strong>
          <span>${esc(character.id)} · ${(character.episodes || []).length} MEMORY</span>
          <span class="archive-card__meta">${character.hasModel ? 'LIVE2D' : 'MASTER ONLY'} · ${(character.episodes || []).length ? `${(character.episodes || []).length} CHAPTERS` : '—'}</span>
        </div>
      </article>
    `;
  }).join('');
}

async function openArchiveDetail(characterId) {
  const character = state.characterById.get(characterId);
  if (!character) return;
  openSheet('archiveSheet');
  const host = $('#archiveDetail');
  if (!host) return;
  host.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在翻阅档案…</p></div>';
  const [persona, story] = await Promise.all([
    state.personaCache.has(character.id)
      ? Promise.resolve(state.personaCache.get(character.id))
      : fetchJson(`/assets/memento/personas/${character.id}.json`).catch(() => null),
    fetchJson(`/api/memory/story/${character.id}`).catch(() => null),
  ]);
  if (persona) state.personaCache.set(character.id, persona);
  const art = artOf(character);
  const profile = persona?.profile || {};
  const chapters = story?.chapters || persona?.story || [];
  const voiceLines = character.captions || persona?.voiceLines || [];
  const hasModel = character.hasModel;
  host.innerHTML = `
    <div class="archive-detail">
      <div class="archive-detail__art">
        ${art ? `<img src="${esc(art)}" alt="${esc(character.name)}" draggable="false">` : `<div class="archive-glyph archive-glyph--large">${esc((character.name || '?').slice(0, 1))}</div>`}
        <div class="archive-detail__art-caption">
          <span>No. ${String(character.number).padStart(3, '0')} · ${esc(character.id)}</span>
          <strong>${esc(character.name)}</strong>
        </div>
      </div>
      <div class="archive-detail__body">
        <header class="archive-detail__head">
          <div>
            <span class="eyebrow">MEMENTO ARCHIVE</span>
            <h2>${esc(character.name)}</h2>
            <span class="archive-id">${esc(character.id)} · ${hasModel ? 'LIVE2D READY' : 'MATERIAL MISSING'}</span>
          </div>
          <button type="button" class="icon-btn" data-close-sheet aria-label="关闭"><img src="/assets/gameui/icon_close.png" alt=""></button>
        </header>
        <dl class="archive-facts">
          <div><dt>生日</dt><dd>${esc(profile.birthday || '—')}</dd></div>
          <div><dt>身高</dt><dd>${esc(profile.height ? `${profile.height} cm` : '—')}</dd></div>
          <div><dt>声优</dt><dd>${esc(profile.voiceActor || '—')}</dd></div>
          <div><dt>职业</dt><dd>${esc(profile.job || '—')}</dd></div>
          <div><dt>回忆</dt><dd>${(character.episodes || []).length} 话</dd></div>
          <div><dt>语音</dt><dd>${character.voiceCount || 0} 条</dd></div>
        </dl>
        <p class="archive-detail__desc">${esc(profile.description || (hasModel ? '这一位的角色档案尚未从游戏母库补齐。' : '游戏母库已经登记了她的名字，但本机的 Live2D 与立绘素材还没有解包。补齐之后，她会在这里完整出现。'))}</p>
        <div class="archive-detail__actions">
          ${hasModel ? '<button type="button" class="action-btn action-btn--primary" data-action="stage">登台</button>' : ''}
          ${(character.episodes || []).length ? '<button type="button" class="action-btn" data-action="memory">打开回忆</button>' : ''}
          ${hasModel ? '<button type="button" class="action-btn" data-action="voice">听她说</button>' : ''}
          <button type="button" class="action-btn" data-action="persona">角色设定 / 角色卡</button>
        </div>
        <section class="archive-detail__section">
          <h3>角色故事 <span>${chapters.length} 章 · 官方简中</span></h3>
          <div class="story-list">
            ${chapters.length ? chapters.map((chapter) => `
              <details class="story-item">
                <summary><span>${esc(chapter.title || `第${chapter.episode}章`)}</span><em>${String((chapter.text || '').length).padStart(3, '0')} 字</em></summary>
                <p>${esc(chapter.text || '')}</p>
              </details>
            `).join('') : '<p class="missing-empty">故事文本尚未导入。</p>'}
          </div>
        </section>
        <section class="archive-detail__section">
          <h3>首页声音 <span>${Math.min(voiceLines.length, (character.voices || []).length)} 条</span></h3>
          <div class="voice-line-list">
            ${voiceLines.length && hasModel ? voiceLines.slice(0, character.voices?.length || 0).map((line, index) => `
              <button type="button" class="voice-line" data-archive-voice="${index}" title="${esc(line)}">${esc(line.slice(0, 30))}${line.length > 30 ? '…' : ''}</button>
            `).join('') : '<p class="missing-empty">暂无已导入的首页声音。</p>'}
          </div>
        </section>
      </div>
    </div>
  `;
  host.dataset.characterId = character.id;
}

function renderSongCardsOnMemoryOpen(character) {
  if (!character) return;
  const song = songForCharacter(character.id);
  if (song) applySong(song, { autoplay: false });
}

function renderSyncPage() {
  const audit = state.assetAudit || state.audit;
  if (!audit) {
    $('#auditVerdict').textContent = '等待导入结果';
    $('#auditSummaryText').textContent = '运行 py tools/import_memory.py 后会自动写入同步检查结果。';
    return;
  }
  const local = audit.luckykoi?.characters || 138;
  const game = audit.game?.masterCharacters || 138;
  const missing = audit.missing || [];
  const percent = game ? (local / game) * 100 : 0;
  const legacy = audit.legacyLuckykoiCharacters;
  const ring = $('#auditRing');
  if (ring) ring.style.setProperty('--p', `${percent.toFixed(1)}%`);
  $('#auditPercent').textContent = `${percent.toFixed(1)}%`;
  $('#auditVerdict').textContent = missing.length ? `发现 ${missing.length} 位尚未归档` : '角色名册已完整';
  $('#auditSummaryText').textContent = `本地 ${local} 位 · 母库 ${game} 位 · MOC3 ${audit.game?.unpackedMoc3Characters || local} 个${legacy ? ` · 旧库 ${legacy} → ${local}` : ''}`;
  $('#auditStamp').textContent = `最近核对 · ${(audit.generatedAt || '').replace('T', ' ').slice(0, 16)}`;
  const cards = [
    ['LOCAL LIBRARY', local, `${audit.luckykoi?.withModels || local} 位 Live2D 就绪`, false],
    ['GAME MASTER', game, `${audit.game?.memoryCharacters || 0} 位有回忆记录`, false],
    ['已归档回忆', audit.memory?.chapters || 0, `${(audit.memory?.voices || 0).toLocaleString('zh-CN')} 条语音`, false],
    ['缺口', missing.length, '待游戏素材解包', missing.length > 0],
    ['解包 MOC3', audit.game?.unpackedMoc3Characters || 0, audit.paths?.unpacked || '本机游戏解包', false],
    ['导入语音', (audit.memory?.voices || 0).toLocaleString('zh-CN'), '日文原声 · 本地 OGG', false],
  ];
  const cardHost = $('#auditCards');
  if (cardHost) {
    cardHost.innerHTML = cards.slice(0, 3).map(([label, value, note, alert]) => `
      <div class="audit-card${alert ? ' is-alert' : ''}"><span>${esc(label)}</span><strong>${esc(value)}</strong><em>${esc(note)}</em></div>
    `).join('');
  }
  const missingHost = $('#missingList');
  const count = $('#missingCount');
  if (count) count.textContent = String(missing.length);
  if (missingHost) {
    missingHost.innerHTML = missing.length ? missing.map((entry) => `
      <div class="missing-item">
        <span class="missing-item__no">${String(entry.number).padStart(3, '0')}</span>
        <div class="missing-item__main">
          <strong>${esc(entry.name)}</strong>
          <p>${esc(entry.reason)}${entry.inMemory ? ` · 游戏内有 ${entry.episodes} 段回忆` : ''}</p>
        </div>
        <span class="missing-item__status">待补齐</span>
      </div>
    `).join('') : '<div class="missing-empty">没有发现缺口。名册与游戏母库一致。</div>';
  }
  const paths = $('#auditPaths');
  if (paths) {
    paths.textContent = [
      audit.paths?.game ? `游戏   ${audit.paths.game}` : '游戏   素材已内置于应用',
      audit.paths?.unpacked ? `解包   ${audit.paths.unpacked}` : '解包   素材已内置于应用',
      audit.paths?.library ? `本地   ${audit.paths.library}` : '本地   应用资料库',
    ].join('\n');
  }
  const memoryBadge = $('#memoryBadge');
  if (memoryBadge) {
    const errors = audit.memory?.importErrors || {};
    memoryBadge.textContent = (errors.chapters || 0) + (errors.voices || 0) > 0
      ? `${errors.chapters + errors.voices} 个导入警告`
      : '完整导入';
    memoryBadge.className = `badge ${((errors.chapters || 0) + (errors.voices || 0)) > 0 ? 'badge--warn' : 'badge--ok'}`;
  }
  const meterHost = $('#meterGrid');
  if (meterHost) {
    const memoryManifest = state.memory;
    const memoryCharacters = memoryManifest?.totalCharacters || audit.memory?.characters || 0;
    const chapters = memoryManifest?.totalChapters || audit.memory?.chapters || 0;
    const voices = memoryManifest?.totalVoices || audit.memory?.voices || 0;
    const meters = [
      { label: '角色收录', value: local, total: game, note: `${game - local} 位缺口` },
      { label: '回忆角色', value: memoryCharacters, total: game, note: `${memoryCharacters} / ${game} 位` },
      { label: '回忆章节', value: chapters, total: chapters, note: `${chapters} 章已建档` },
      { label: '原声语音', value: voices, total: voices, note: `${voices.toLocaleString('zh-CN')} 条` },
    ];
    meterHost.innerHTML = meters.map((meter) => {
      const ratio = meter.total ? Math.min(100, (meter.value / meter.total) * 100) : 0;
      return `
        <div class="meter">
          <div class="meter__head"><span>${esc(meter.label)}</span><b>${ratio.toFixed(0)}%</b></div>
          <div class="meter__bar"><i style="width:${ratio}%"></i></div>
          <p>${esc(meter.note)}</p>
        </div>
      `;
    }).join('');
  }
}

/* ---- 游戏本体 → 资料库 -------------------------------------------------- */

const gameSyncHeaders = () => ({ 'X-Anemone-Pet': '1', 'Content-Type': 'application/json' });
let gameSyncJobTimer = 0;
// 最近一次补齐的结果，用来在刷新后的状态行里补一句「刚刚补了几位」。
let gameSyncLastImport = null;

async function gameSyncApi(action, { method = 'GET', body } = {}) {
  return fetchJson(`/api/game/${action}`, {
    method,
    headers: gameSyncHeaders(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function renderGameSyncEnv(environment) {
  const host = $('#gameSyncEnv');
  if (!host || !environment) return;
  const chips = [
    ['Python', environment.python?.imports, environment.python?.label || ''],
    ['AssetStudio', Boolean(environment.assetStudio?.path), environment.assetStudio?.label || ''],
    ['ffmpeg', Boolean(environment.ffmpeg?.path), environment.ffmpeg?.label || ''],
  ];
  host.innerHTML = chips
    .filter(([, , label]) => label)
    .map(([, ok, label]) => `<span class="${ok ? 'is-ok' : 'is-bad'}">${esc(label)}</span>`)
    .join('');
  const tools = $('#btnGameTools');
  if (tools) tools.hidden = Boolean(environment.assetStudio?.path);
}

function renderGameSyncReport(report) {
  const badge = $('#gameSyncBadge');
  const status = $('#gameSyncStatus');
  const list = $('#gameNewList');
  const importButton = $('#btnGameImport');
  if (!report?.ok) {
    if (badge) { badge.textContent = '无法扫描'; badge.className = 'badge badge--warn'; }
    if (status) status.textContent = report?.reason || '扫描失败。';
    if (list) { list.hidden = true; list.innerHTML = ''; }
    if (importButton) importButton.disabled = true;
    return;
  }
  const counts = report.counts || {};
  const missing = report.missing || [];
  const importable = missing.filter((entry) => entry.importable);
  if (badge) {
    badge.textContent = importable.length ? `${importable.length} 位可补齐` : '名册已是最新';
    badge.className = `badge ${importable.length ? 'badge--warn' : 'badge--ok'}`;
  }
  if (status) {
    const parts = [
      `本机 ${counts.local} 位`,
      `游戏母库 ${counts.master} 位`,
      `可下载素材 ${counts.packs} 位`,
      `剧情时间轴 ${counts.timelines} 位`,
    ];
    const when = (report.resolved?.catalogUpdatedAt || '').replace('T', ' ').slice(0, 16);
    status.textContent = `${parts.join(' · ')}${when ? `；catalog ${when} 更新` : ''}。`;
  }
  if (list) {
    list.hidden = missing.length === 0;
    list.innerHTML = missing.length ? missing.map((entry) => `
      <div class="missing-item">
        <span class="missing-item__no">${String(entry.number).padStart(3, '0')}</span>
        <div class="missing-item__main">
          <strong>${esc(entry.name || `未知名册角色 ${entry.id}`)}</strong>
          <p>${esc(entry.reason)}${entry.hasSong ? ' · 有角色曲' : ''}${entry.hasVoice ? ' · 有首页语音' : ''}</p>
        </div>
        <span class="missing-item__status">${entry.importable ? '可以补齐' : entry.state === 'pending' ? '等游戏放素材' : '剧情角色'}</span>
      </div>
    `).join('') : '<div class="missing-empty">游戏母库与播放器名册一致。</div>';
  }
  if (importButton) {
    importButton.disabled = importable.length === 0;
    importButton.textContent = importable.length ? `补齐 ${importable.length} 位角色` : '没有可补齐的角色';
  }
}

function renderGameSyncJob(job) {
  const log = $('#gameImportLog');
  const status = $('#gameSyncStatus');
  if (!job) {
    if (log) { log.hidden = true; log.textContent = ''; }
    return;
  }
  if (log) {
    log.hidden = false;
    log.textContent = (job.lines || []).map((line) => line.text).join('\n');
    log.scrollTop = log.scrollHeight;
  }
  if (status) {
    const label = job.state === 'running' ? '正在补齐…' : job.state === 'done' ? '补齐完成' : '补齐中断';
    const detail = job.error ? ` · ${job.error}` : '';
    status.textContent = `${label}${detail}`;
  }
}

async function pollGameSyncJob() {
  try {
    const result = await gameSyncApi('job');
    renderGameSyncJob(result.job);
    if (result.job?.state === 'running') return;
    clearInterval(gameSyncJobTimer);
    gameSyncJobTimer = 0;
    if (result.job?.state === 'done' && result.job.imported?.length) {
      gameSyncLastImport = result.job.imported;
      toast(`已补齐 ${result.job.imported.length} 位角色`, 4000);
      await refreshLibraryAfterImport();
    } else if (result.job?.state === 'failed') {
      toast(`补齐没有完成：${result.job.error || '未知原因'}`, 6000);
    }
  } catch (error) {
    clearInterval(gameSyncJobTimer);
    gameSyncJobTimer = 0;
    toast(`读取补齐进度失败：${error.message}`, 4200);
  }
}

function startGameSyncPolling() {
  if (gameSyncJobTimer) return;
  gameSyncJobTimer = setInterval(pollGameSyncJob, 900);
}

async function refreshLibraryAfterImport() {
  try {
    const bootstrap = await fetchJson(`/api/bootstrap?refresh=1&t=${Date.now()}`);
    applyBootstrap(bootstrap, { preserveView: true });
    renderSyncPage();
    renderArchivePage();
    renderCharacterRail();
  } catch (error) {
    toast(`刷新资料库失败：${error.message}`, 4000);
  }
  try {
    const report = await gameSyncApi('scan', { method: 'POST', body: {} });
    renderGameSyncReport(report);
    // 扫描会把状态行改写成汇总句；补一句「刚刚补了几位」，免得结果被盖掉。
    const imported = gameSyncLastImport;
    if (imported?.length) {
      const status = $('#gameSyncStatus');
      if (status) {
        status.textContent = `刚刚补齐 ${imported.length} 位：${imported.map((entry) => entry.name || entry.id).join('、')}。${status.textContent}`;
      }
    }
  } catch { /* 扫描失败不影响补齐结果 */ }
  try {
    const info = await gameSyncApi('config');
    renderGameSyncEnv(info.environment);
  } catch { /* noop */ }
}

async function loadGameSyncConfig({ silent = false } = {}) {
  try {
    const info = await gameSyncApi('config');
    const input = $('#gameDirInput');
    if (input && !input.value) {
      input.value = info.config?.gameDir || info.resolved?.gameFolder || '';
    }
    renderGameSyncEnv(info.environment);
    if (info.job) {
      renderGameSyncJob(info.job);
      if (info.job.state === 'running') startGameSyncPolling();
    }
    if (!info.resolved?.ok && input && !input.value) {
      const status = $('#gameSyncStatus');
      if (status) status.textContent = info.resolved?.reason || '还没有找到游戏本体，请填上路径。';
    }
    return info;
  } catch (error) {
    if (!silent) toast(`读取游戏同步设置失败：${error.message}`, 4200);
    return null;
  }
}

async function scanGameCharacters({ dir } = {}) {
  const input = $('#gameDirInput');
  const path = (dir ?? input?.value ?? '').trim();
  const button = $('#btnGameScan');
  if (button) { button.disabled = true; button.dataset.busy = '1'; }
  const status = $('#gameSyncStatus');
  if (status) status.textContent = '正在读取游戏母库与 Addressables 目录…';
  try {
    const report = await gameSyncApi('scan', { method: 'POST', body: { gameDir: path } });
    renderGameSyncReport(report);
    if (report.ok) {
      const importable = report.counts?.importable || 0;
      toast(importable ? `发现 ${importable} 位可以补齐的角色` : '游戏母库与播放器名册一致', 3600);
    } else {
      toast(report.reason || '扫描失败', 5000);
    }
    return report;
  } catch (error) {
    if (status) status.textContent = `扫描失败：${error.message}`;
    toast(`扫描失败：${error.message}`, 5000);
    return null;
  } finally {
    if (button) { button.disabled = false; button.dataset.busy = '0'; }
  }
}

async function startGameImport() {
  const button = $('#btnGameImport');
  if (button) button.disabled = true;
  try {
    const result = await gameSyncApi('import', { method: 'POST', body: { auto: true } });
    if (!result.ok) {
      toast(result.reason || '没有可补齐的角色', 5000);
      if (button) button.disabled = false;
      return;
    }
    renderGameSyncJob(result.job);
    startGameSyncPolling();
    toast('开始补齐，日志会写在这个面板里。', 3200);
  } catch (error) {
    toast(`补齐没有启动：${error.message}`, 5000);
    if (button) button.disabled = false;
  }
}

async function pickGameFolder() {
  const pick = window.anemone?.library?.pickFolder;
  if (!pick) {
    toast('浏览器预览不能选目录；直接把游戏路径粘进来即可。', 4000);
    $('#gameDirInput')?.focus();
    return;
  }
  const folder = await pick();
  if (!folder) return;
  const input = $('#gameDirInput');
  if (input) input.value = folder;
  await scanGameCharacters({ dir: folder });
}

function bindGameSyncPanel() {
  $('#btnGameScan')?.addEventListener('click', () => scanGameCharacters());
  $('#btnGameImport')?.addEventListener('click', () => startGameImport());
  $('#btnGameBrowse')?.addEventListener('click', () => pickGameFolder());
  $('#btnGameAuto')?.addEventListener('click', async () => {
    const info = await loadGameSyncConfig({ silent: true });
    const folder = info?.candidates?.[0] || info?.resolved?.gameFolder || '';
    if (!folder) {
      toast('没有自动找到游戏本体，请手动填上路径。', 4000);
      return;
    }
    const input = $('#gameDirInput');
    if (input) input.value = folder;
    await scanGameCharacters({ dir: folder });
  });
  $('#btnGameTools')?.addEventListener('click', async () => {
    const button = $('#btnGameTools');
    if (button) button.disabled = true;
    try {
      await gameSyncApi('tools', { method: 'POST', body: {} });
      const info = await loadGameSyncConfig({ silent: true });
      renderGameSyncEnv(info?.environment);
      toast('AssetStudio 已就绪。', 3200);
    } catch (error) {
      toast(`获取 AssetStudio 失败：${error.message}`, 5000);
    } finally {
      if (button) button.disabled = false;
    }
  });
  $('#gameDirInput')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); scanGameCharacters(); }
  });
}

function updateSyncPill() {
  const missing = state.audit?.missing?.length || 0;
  const pill = $('#syncPill');
  if (!pill) return;
  pill.classList.toggle('is-warn', missing > 0);
  const text = $('#syncPillText');
  if (text) text.textContent = missing ? `缺失 ${missing} 位角色` : '名册完整';
}

function openSheet(name) {
  const sheet = document.getElementById(name);
  if (!sheet) return;
  closeSheets({ except: name });
  $('#sheetBackdrop').hidden = false;
  sheet.hidden = false;
  document.body.classList.add('has-sheet');
  requestAnimationFrame(() => sheet.querySelector('button, input, [tabindex]')?.focus?.({ preventScroll: true }));
}

function closeSheets({ except = '' } = {}) {
  let anyOpen = false;
  let closedAny = false;
  const dialogueSheet = $('#dialogueSheet');
  const dialogueWasOpen = Boolean(dialogueSheet && !dialogueSheet.hidden);
  const poemWasOpen = !$('#poemSheet')?.hidden;
  $$('.sheet').forEach((sheet) => {
    if (sheet.id === except) { sheet.hidden = false; anyOpen = true; return; }
    if (!sheet.hidden) { sheet.hidden = true; closedAny = true; }
  });
  // 只有这一次真的收起了面板，才把它算成"刚关闭"。
  if (closedAny) markOverlayClosed();
  if (dialogueWasOpen) stageChat?.closeSettings();
  if (poemWasOpen) { stageActor?.exitMonologue?.(); syncStageMouth(); }
  if (!except && !anyOpen) {
    $('#sheetBackdrop').hidden = true;
    document.body.classList.remove('has-sheet');
  }
  if (except) {
    $('#sheetBackdrop').hidden = false;
    document.body.classList.add('has-sheet');
  }
}

function openSettings() {
  // 设置面板是共享组件（settings-panel.js），它自己读 localStorage 刷新所有控件。
  settingsPanel?.refresh();
  openSheet('settingsSheet');
}

function applyVoiceLangUi() {
  const available = voiceLangAvailable(state.voiceInfo, 'us');
  Storage.write('voiceAvailableUs', available);
  settingsPanel?.refresh();
}

/** 切换配音：清预加载、重载当前角色的首页语音，回忆下一句即生效。 */
function setVoiceLanguage(lang) {
  const next = normalizeVoiceLang(lang);
  if (next === 'us' && !voiceLangAvailable(state.voiceInfo, 'us')) {
    toast('还没有导入英语配音素材。', 2600);
    return;
  }
  if (next === state.voiceLang) return;
  state.voiceLang = next;
  Storage.write('voiceLang', next);
  applyVoiceLangUi();
  audio?.stopVoice();
  memoryTheater?.setVoiceLanguage?.();
  const label = VOICE_LANGS.find((item) => item.id === next)?.label || '日语原声';
  toast(next === 'us' ? `已切到${label}；回忆与桌宠会一起换。` : `已切回${label}。`, 2400);
  // 首页语音文件是即时加载的，切完立刻放一句，能听见切换确实生效。
  const current = currentCharacter();
  if (current && stageActor?.character?.id === current.id && state.route === 'stage') {
    const index = (current.voices || []).length
      ? Math.floor(Math.random() * (current.voices || []).length)
      : -1;
    if (index >= 0 && (next !== 'us' || characterHasUsVoice(current, index))) {
      playTapVoice(stageActor);
    }
  }
}

function openLyricsEditor() {
  if (onlinePlayback) {
    if (!state.onlineLyricsLoaded) {
      toast('在线歌词还在读取，请稍候再点一次。', 2600);
      return;
    }
    const track = onlinePlayback.track;
    const key = onlineLyricKey(track);
    const platform = onlinePlatformOf(track) === 'qq' ? 'QQ 音乐' : '网易云';
    editor.open(key, ONLINE_LYRIC_LANG, state.onlineLines, {
      custom: lyricBook.hasOverride(key, ONLINE_LYRIC_LANG),
      title: track.title || `${platform}歌曲`,
      artist: track.artist || '',
      subtitle: `${track.title || `${platform}歌曲`}${track.artist ? ` · ${track.artist}` : ''} · ${platform}歌词`,
      sourceLabel: `${platform}歌词`,
    });
    openSheet('lyricsSheet');
    return;
  }
  if (localPlayback) {
    const track = localPlayback.track;
    const key = localLyricKey(track.id);
    editor.open(key, ONLINE_LYRIC_LANG, lyricBook.lines(key, ONLINE_LYRIC_LANG), {
      custom: lyricBook.hasOverride(key, ONLINE_LYRIC_LANG),
      title: track.title,
      subtitle: `${track.title} · 本地导入曲目`,
      sourceLabel: '本地曲目',
    });
    openSheet('lyricsSheet');
    return;
  }
  const song = currentSong();
  if (!song) { toast('还没有选中歌曲。'); return; }
  const lines = lyricBook.lines(song.number, state.language);
  editor.open(song.number, state.language, lines, { custom: lyricBook.hasOverride(song.number, state.language) });
  openSheet('lyricsSheet');
}

/* ---- local media sheet --------------------------------------------------- */

let localThemeId = '';

function renderLocalMediaPlaying() {
  for (const row of $$('#localTrackList .local-track')) {
    const active = Boolean(localPlayback && row.dataset.localId === localPlayback.track.id);
    row.classList.toggle('is-current', active);
    row.classList.toggle('is-playing', active && Boolean(audio?.songPlaying));
  }
}

function renderLocalMedia() {
  const host = $('#localTrackList');
  if (!host) return;
  if (!localTracks.length) {
    host.innerHTML = '<div class="local-media__empty"><span>◌</span><p>还没有导入曲目。<br>点「导入音频」选择本机的 mp3 / m4a / flac / wav / ogg。</p></div>';
  } else {
    host.innerHTML = localTracks.map((track) => {
      const theme = track.id === localThemeId;
      const current = localPlayback?.track?.id === track.id;
      const kind = String(track.type || '').replace(/^audio\//, '').toUpperCase() || 'AUDIO';
      return `
        <div class="local-track${current ? ' is-current' : ''}${theme ? ' is-theme' : ''}" data-local-id="${esc(track.id)}">
          <button type="button" class="local-track__play" data-local-action="play" aria-label="播放 ${esc(track.title)}"><img src="/assets/gameui/music_play.png" alt=""></button>
          <span class="local-track__main">
            <strong>${esc(track.title)}</strong>
            <em>${esc(fmtTime(track.duration))} · ${esc(track.sizeLabel)} · ${esc(kind)}${theme ? ' · 开场主题曲' : ''}</em>
          </span>
          <span class="local-track__beat" aria-hidden="true"><i></i><i></i><i></i></span>
          <span class="local-track__acts">
            <button type="button" class="soft-btn${theme ? ' is-on' : ''}" data-local-action="theme">${theme ? '开场主题曲' : '设为开场曲'}</button>
            <button type="button" class="local-track__del" data-local-action="remove" aria-label="删除 ${esc(track.title)}">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M9 7V4.8h6V7M7.2 7l.8 12.2h8L16.8 7M10 10.5v5.5M14 10.5v5.5"/></svg>
            </button>
          </span>
        </div>`;
    }).join('');
  }
  const themeTrack = localTracks.find((track) => track.id === localThemeId);
  const label = $('#localThemeState');
  if (label) label.textContent = themeTrack ? `开场主题曲：${themeTrack.title}` : '开场主题曲：官方 Anemone';
  const reset = $('#btnLocalThemeReset');
  if (reset) reset.hidden = !themeTrack;
  renderLocalMediaPlaying();
}

async function refreshLocalMedia() {
  localTracks = await LocalMedia.list().catch(() => []);
  localThemeId = await LocalMedia.themeId().catch(() => '');
  renderLocalMedia();
}

async function openLocalMedia() {
  openSheet('localMediaSheet');
  const host = $('#localTrackList');
  if (host && !localTracks.length) host.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在读取本地曲目…</p></div>';
  await refreshLocalMedia();
}

async function importLocalAudio(files) {
  const picked = [...(files || [])];
  if (!picked.length) return;
  const importButton = $('#btnLocalImport');
  if (importButton) importButton.disabled = true;
  let added = 0;
  for (const file of picked) {
    try {
      const track = await LocalMedia.add(file);
      added += 1;
      toast(`已导入《${track.title}》`, 2000);
    } catch (error) {
      toast(`《${file.name || '音频'}》导入失败：${error.message || error}`, 5200);
    }
  }
  if (importButton) importButton.disabled = false;
  if (added) await refreshLocalMedia();
}

async function setOpeningTheme(track) {
  try {
    const url = await LocalMedia.getUrl(track.id);
    if (!url) throw new Error('音频文件已不可用');
    await LocalMedia.setTheme(track.id);
    localThemeId = track.id;
    bootIntro.setThemeSource(url);
    renderLocalMedia();
    toast(`《${track.title}》已设为开场主题曲，下次启动时生效。`, 3800);
  } catch (error) {
    toast(`设置开场主题曲失败：${error.message || error}`, 4200);
  }
}

async function removeLocalTrack(track) {
  if (!window.confirm(`从本地曲目里删除《${track.title}》？音频文件会被移除。`)) return;
  const playing = localPlayback?.track?.id === track.id;
  try {
    await LocalMedia.remove(track.id);
    if (playing) stopLocalPlayback();
    if (localThemeId === track.id) {
      localThemeId = '';
      bootIntro.setThemeSource('');
    }
    await refreshLocalMedia();
    toast(`已删除《${track.title}》`, 2200);
  } catch (error) {
    toast(`删除失败：${error.message || error}`, 4200);
  }
}

function bindLocalMedia() {
  $('#btnLocalMedia')?.addEventListener('click', () => { void openLocalMedia(); });
  $('#btnLocalImport')?.addEventListener('click', () => $('#localAudioInput')?.click());
  $('#localAudioInput')?.addEventListener('change', () => {
    const input = $('#localAudioInput');
    const files = input?.files ? [...input.files] : [];
    if (input) input.value = '';
    void importLocalAudio(files);
  });
  $('#localTrackList')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-local-action]');
    const row = event.target.closest('[data-local-id]');
    if (!button || !row) return;
    const track = localTracks.find((item) => item.id === row.dataset.localId);
    if (!track) return;
    const action = button.dataset.localAction;
    if (action === 'play') void playLocalTrack(track, localTracks);
    else if (action === 'theme') void setOpeningTheme(track);
    else if (action === 'remove') void removeLocalTrack(track);
  });
  $('#btnLocalThemeReset')?.addEventListener('click', async () => {
    try {
      await LocalMedia.setTheme('');
      localThemeId = '';
      bootIntro.setThemeSource('');
      renderLocalMedia();
      toast('开场主题曲已恢复为官方 Anemone。', 2600);
    } catch (error) {
      toast(`恢复主题曲失败：${error.message || error}`, 4200);
    }
  });
}


async function loadPoemCharacters(language) {
  const lang = language === 'en' ? 'en' : 'ja';
  if (!state.poemCache.has(lang)) {
    const data = await fetchJson(`/assets/memento/lament/${lang}.json`);
    state.poemCache.set(lang, data.characters || {});
  }
  return state.poemCache.get(lang);
}

function renderPoemCharacter(character, entry, language) {
  const stanzas = entry?.stanzas || [];
  $('#poemTitle').textContent = entry?.title || `${character?.name || ''} · 抒情诗`;
  $('#poemArtist').textContent = `${entry?.artist || 'MementoMori'} · ${character?.name || ''}`;
  $$('#poemSheet [data-poem-lang]').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.poemLang === language);
  });
  $('#poemBody').innerHTML = `
    <div class="poem-char-mark">
      <span>No. ${String(character?.number || 0).padStart(3, '0')} · CHARACTER LAMENT</span>
      <em>${language === 'en' ? 'ENGLISH' : entry?.translation ? '官方简中译词' : '原文'}</em>
    </div>
    ${stanzas.length ? stanzas.map((stanza) => `
      <article class="poem-stanza">
        ${stanza.map((line) => `<p>${esc(line)}</p>`).join('')}
      </article>
    `).join('') : '<div class="lyric-empty">这一位还没有可阅读的抒情诗。</div>'}
  `;
}

async function openPoem(language = state.poemLanguage) {
  const character = currentCharacter();
  if (!character) return;
  openSheet('poemSheet');
  $('#poemBody').innerHTML = '<div class="archive-detail-loading"><span></span><p>展开诗页…</p></div>';
  try {
    const characters = await loadPoemCharacters(language);
    const entry = characters[String(character.number)];
    state.poemLanguage = language === 'en' ? 'en' : 'ja';
    Storage.write('poemLanguage', state.poemLanguage);
    if (!entry) {
      $('#poemTitle').textContent = `${character.name} · 抒情诗`;
      $('#poemArtist').textContent = 'MEMENTO MORI';
      $('#poemBody').innerHTML = '<div class="lyric-empty">这一位还没有抒情诗档案。</div>';
      return;
    }
    renderPoemCharacter(character, entry, state.poemLanguage);
    if (state.characterById.get(character.id)?.hasModel) {
      stageActor?.enterMonologue();
      // 抒情诗只展示诗页，不要让她跟着"念"——嘴保持闭合。
      stageActor?.setMouthMuted?.(true);
    }
  } catch (error) {
    console.error(error);
    $('#poemBody').innerHTML = '<div class="lyric-empty">诗页加载失败。</div>';
  }
}

function setScale(percent) {
  state.scale = clamp(percent, 62, 180);
  Storage.write('scale', state.scale);
  stageActor?.setDisplayScale(state.scale / 100);
  memoryTheater?.actor?.setDisplayScale(state.scale / 100);
}

function setFontScale(percent) {
  state.fontScale = normalizeFontScale(percent);
  applyFontScale(state.fontScale);
  return state.fontScale;
}

/* ── 界面缩放：整个界面（布局 + 字号 + 画布）按显示器缩放 ───────────────── */

/** 界面上显示的当前倍率：桌面版以主进程回执为准，浏览器预览按窗口估一个。 */
function currentUiScalePercent() {
  const report = state.uiScaleReport;
  if (Number(report?.applied) > 0) return report.applied;
  if (state.uiScaleMode === UI_SCALE_MODE_MANUAL) return state.uiScalePercent;
  return estimateAutoUiScale({ width: window.screen?.width, height: window.screen?.height });
}

function syncUiScaleUi() {
  const manual = state.uiScaleMode === UI_SCALE_MODE_MANUAL;
  $$('#settingUiScaleMode button').forEach((button) => {
    const active = button.dataset.value === state.uiScaleMode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
    button.disabled = !uiScaleSupported;
  });
  const applied = currentUiScalePercent();
  const slider = $('#settingUiScale');
  if (slider) {
    slider.min = String(Number(state.uiScaleReport?.min) > 0 ? state.uiScaleReport.min : UI_SCALE_MIN);
    slider.max = String(Number(state.uiScaleReport?.max) > 0 ? state.uiScaleReport.max : UI_SCALE_MAX);
    slider.step = String(Number(state.uiScaleReport?.step) > 0 ? state.uiScaleReport.step : UI_SCALE_STEP);
    slider.value = String(applied);
    // 自动模式下不让人拖：拖了就自动切手动，这里只表示"现在是多少"。
    slider.disabled = !uiScaleSupported;
  }
  const output = $('#settingUiScaleValue');
  if (output) output.textContent = `${applied}%`;
  const hint = $('#settingUiScaleHint');
  if (hint) {
    hint.textContent = uiScaleSupported
      ? describeUiScale(state.uiScaleReport)
      : '浏览器预览没有这层能力，请用浏览器自己的 Ctrl + 滚轮缩放；桌面版会按显示器自动换算。';
  }
  const modeRow = $('#settingUiScaleMode');
  if (modeRow) modeRow.classList.toggle('is-manual', manual);
}

/** 主进程回执 / 广播：把倍率记下来并刷新设置行。 */
function applyUiScaleReport(report) {
  if (!report) return;
  state.uiScaleReport = report;
  state.uiScaleMode = normalizeUiScaleMode(report.mode);
  state.uiScalePercent = normalizeUiScalePercent(report.percent);
  syncUiScaleUi();
}

let uiScaleInputTimer = 0;

async function setUiScaleMode(mode) {
  state.uiScaleMode = normalizeUiScaleMode(mode);
  syncUiScaleUi();
  const report = await applyUiScale({ mode: state.uiScaleMode, percent: state.uiScalePercent });
  applyUiScaleReport(report);
  if (!uiScaleSupported) {
    toast('浏览器预览请用 Ctrl + 滚轮缩放；桌面版按显示器自动换算。', 3200);
    return state.uiScaleMode;
  }
  const applied = currentUiScalePercent();
  toast(state.uiScaleMode === 'auto' ? `界面缩放跟随显示器 · ${applied}%` : `界面缩放 ${applied}%`, 1800);
  return state.uiScaleMode;
}

/** 拖动滑块：先只更新数字，停手 120ms 再真正重排页面（每帧发 IPC 会抖）。 */
function queueUiScalePercent(percent) {
  state.uiScalePercent = normalizeUiScalePercent(percent);
  state.uiScaleMode = UI_SCALE_MODE_MANUAL;
  const output = $('#settingUiScaleValue');
  if (output) output.textContent = `${state.uiScalePercent}%`;
  $$('#settingUiScaleMode button').forEach((button) => button.classList.toggle('is-active', button.dataset.value === UI_SCALE_MODE_MANUAL));
  clearTimeout(uiScaleInputTimer);
  uiScaleInputTimer = setTimeout(() => { void setUiScalePercent(state.uiScalePercent); }, 120);
}

async function setUiScalePercent(percent) {
  state.uiScalePercent = normalizeUiScalePercent(percent);
  const report = await applyUiScale({ mode: UI_SCALE_MODE_MANUAL, percent: state.uiScalePercent });
  applyUiScaleReport(report);
  return state.uiScalePercent;
}

async function commitUiScalePercent() {
  clearTimeout(uiScaleInputTimer);
  await setUiScalePercent(state.uiScalePercent);
  toast(`界面缩放 ${currentUiScalePercent()}%`, 1600);
}

function toggleBare(force) {
  const app = $('#app');
  const on = typeof force === 'boolean' ? force : !app.classList.contains('is-bare');
  if (on) {
    setPlayerOpen(false);
    closeStageWheel();
    stageChat?.closeChat();
  }
  app.classList.toggle('is-bare', on);
  toast(on ? '已隐藏界面 · 按 H 或双击画面退出' : '界面已恢复', 1800);
}

function applyLowMode() {
  document.body.classList.toggle('is-low', state.low);
  stageFx?.setLow(state.low);
}

function closeCastDrawer() {
  const drawer = $('#castDrawer');
  if (!drawer || drawer.hidden) return;
  markOverlayClosed();
  drawer.hidden = true;
}

function toggleCastDrawer(force) {
  const drawer = $('#castDrawer');
  if (!drawer) return;
  const open = typeof force === 'boolean' ? force : drawer.hidden;
  drawer.hidden = !open;
  if (open) {
    renderCharacterRail();
    requestAnimationFrame(() => $('#castSearch')?.focus({ preventScroll: true }));
  }
}

function routeTo(name, { push = true } = {}) {
  if (!PAGE_META[name]) return;
  closeStageWheel();
  setPlayerOpen(false);
  closeSheets();
  closeCastDrawer();
  if (name !== 'stage') stageChat?.closeChat();
  const ledger = $('#ledger');
  if (ledger) ledger.hidden = true;
  state.route = name;
  Storage.write('route', name);
  const app = $('#app');
  if (app) app.dataset.currentRoute = name;
  if (push) {
    try { history.replaceState(null, '', `#${name}`); } catch { /* noop */ }
  }
  $$('.view').forEach((view) => { view.hidden = view.dataset.view !== name; });
  $$('.rail__item').forEach((item) => {
    const active = item.dataset.route === name;
    item.classList.toggle('is-active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  const meta = PAGE_META[name];
  $('#pageKicker').textContent = meta.kicker;
  $('#pageTitle').textContent = meta.title;
  $('#main').scrollTop = 0;
  if (name === 'songs') renderSongsPage();
if (name === 'playlists') applyPlatform(state.musicPlatform, { persist: false });
  if (name === 'memory') renderMemoryPage();
  if (name === 'archive') renderArchivePage();
  if (name === 'sync') {
    renderSyncPage();
    loadGameSyncConfig({ silent: true });
  }
  if (name === 'stage') {
    void ensureStageFx();
    if (bootFinished && !stageActor?.ready) void loadStageActor(currentCharacter());
    stageActor?.setActive(true);
    syncStageMouth();
    flushPendingFollow();
    // Re-measure after the view is actually laid out: the first frame after
    // un-hiding still reports the previous (zero) host size.
    requestAnimationFrame(() => {
      stageActor?.scheduleFit();
      requestAnimationFrame(() => stageActor?.scheduleFit());
    });
  } else {
    clearStageSpeech();
    if (stageActor?.ready) stageActor.setActive(false);
    syncStageMouth();
  }
  stageFx?.setActive(name === 'stage');
}

function openPetWindow() {
  const params = new URLSearchParams({
    character: state.characterId || '',
    scale: String(state.scale),
  });
  const petUrl = `/pet.html?${params.toString()}`;
  if (window.anemone?.pet?.open) {
    window.anemone.pet.open();
    toast('桌宠窗口已唤出 · 可拖动、点角色说话、右键设置。', 2800);
    return;
  }
  const popup = window.open(petUrl, 'anemone-echo-pet', 'popup=yes,width=430,height=570,menubar=no,toolbar=no,location=no,status=no,resizable=yes');
  if (!popup) {
    toast('浏览器拦住了桌宠窗口。请允许弹窗，或使用 Electron 桌面版。', 4200);
    return;
  }
  toast('浏览器预览已打开桌宠；透明与置顶需要在桌面版中体验。', 3600);
}

function syncPetCharacter(character) {
  try {
    localStorage.setItem('anemone.petCharacter', JSON.stringify({
      id: character.id,
      name: character.name,
      thumb: thumbOf(character),
      scale: state.scale,
      updatedAt: Date.now(),
    }));
  } catch { /* noop */ }
}

function openMotionPreview() {
  if (!stageActor?.ready) return toast('角色正在加载。');
  const available = new Set(stageActor.availableMotions());
  // The preview is body motion only: face/expression clips stay internal
  // (idle blends, memory beats) and never surface as buttons.
  for (const group of [...available]) {
    if (/^(?:Face|IdleExpression)/i.test(group)) available.delete(group);
  }
  const sections = [
    ['待机', [
      ['Idle', '基础待机'], ['IdleAction', '专属待机'], ['HomeIdle', '主页待机'],
      ['Loop2', '姿态 2'], ['Loop3', '姿态 3'], ['Loop4', '姿态 4'], ['EFIdle', '待机特效'],
    ]],
    ['说话与回忆', [
      ['TalkIn', '开口'], ['TalkLoop', '说话'], ['TalkOut', '说话收尾'], ['MonologueLoop', '独白'],
      ['MemoryIn', '回忆开场'], ['MemoryLoop', '回忆待机'], ['MemoryLoopSP', '回忆特殊姿态'],
      ['MemoryOut', '回忆离场'], ['MemoryOutEnd', '回忆终章'], ['Skill', '技能演出'],
    ]],
  ];
  const renderSection = (title, groups) => groups.length ? `
    <section class="motion-list__section" aria-label="${title}">
      <h3>${title}</h3>
      <div class="motion-list__grid">${groups.map(([group, label]) => `
        <button type="button" class="soft-btn" data-motion="${esc(group)}">
          <img src="/assets/gameui/music_play.png" alt="">${esc(label)}
        </button>`).join('')}</div>
    </section>` : '';
  const content = sections.map(([title, groups]) => renderSection(title, groups.filter(([group]) => available.delete(group))));
  content.push(renderSection('其它动作', [...available].map((group) => [group, group])));
  $('#motionList').innerHTML = content.join('');
  openSheet('motionSheet');
}

function playerOpen() {
  return $('#playerCover')?.ariaExpanded === 'true';
}

function setPlayerOpen(open, { moveFocus = false } = {}) {
  const cover = $('#playerCover');
  const panel = $('#playerPanel');
  if (!cover || !panel || playerOpen() === open) return;
  const label = open ? '收起播放器' : '展开播放器';
  cover.ariaExpanded = String(open);
  cover.ariaLabel = label;
  cover.title = label;
  if (!open && (moveFocus || panel.contains(document.activeElement))) cover.focus({ preventScroll: true });
  panel.inert = !open;
  panel.classList.toggle('is-open', open);
  if (open && moveFocus) $('#btnPlay')?.focus({ preventScroll: true });
}

async function toggleFullscreen() {
  if (window.anemone?.window?.toggleFullscreen) {
    window.anemone.window.toggleFullscreen();
    return;
  }
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch { toast('当前窗口无法进入全屏。', 1800); }
}

/* ---- 桌面壁纸模式 -------------------------------------------------------- */

let wallpaperState = { available: false, enabled: false, attached: false, forwardMouse: true, error: '' };

let wallpaperLook = false;

function applyWallpaperUi(next = {}) {
  const wanted = next.desired !== undefined ? Boolean(next.desired)
    : next.enabled !== undefined ? Boolean(next.enabled) : Boolean(wallpaperState.desired);
  const phase = next.phase || (next.attached ? 'on' : wanted ? 'attaching' : 'off');
  wallpaperState = { ...wallpaperState, ...next, desired: wanted, enabled: wanted, phase };
  // 只要用户想要壁纸、或者窗口还挂在壁纸层，就按壁纸外观渲染：
  // 启动时主进程要等页面画好才挂 WorkerW，用 attached 判断会让完整界面先闪一下。
  const attached = Boolean(wallpaperState.attached || (wanted && wallpaperState.available));
  wallpaperLook = attached;
  document.body.classList.toggle('is-wallpaper', attached);
  // 壁纸满幅：保留模型自带的 MyPage 场景（水彩窗景），只收掉 .world__art
  // 那层插画——它里面画着同一个人物的特写，会和 Live2D 叠成两个。
  // 想还原原来的"画框挂在墙上"构图，把「壁纸满幅」关掉即可。
  const fullBleed = attached && wallpaperFullBleed();
  document.body.classList.toggle('is-wallpaper-fullbleed', fullBleed);
  stageActor?.setBackdropVisible?.(true);
  // 满幅时把整张场景画布顶到视口大小；不然「舞台缩放」小一点，
  // 1920 的桌面上两侧就会各留一条底色（看着就是壁纸没铺满）。
  stageActor?.setCoverViewport?.(fullBleed);
  // 渲染倍率与降帧/冻结统一由 applyWallpaperFps() 按当前档位设置（见文件下方）。
  // 壁纸模式不提供轮盘：进来时先把它收掉，避免残留。
  if (attached) closeStageWheel();
  // 进出壁纸模式都结束"调整位置"，免得留下一个锁不住的状态。
  if (typeof finishStageAdjust === 'function') finishStageAdjust(Boolean(!attached));
  // 退出壁纸层时要清掉"被遮挡降帧"留下的封面帧率，
  // 否则回到普通窗口后会一直锁在 8fps（表里表现为 maxFPS 停在 10）。
  if (!attached && stageActor) {
    stageActor.coverFps = 0;
    stageActor.markBusy?.();
  }
  if (phase === 'on') void flushPendingFollow({ refresh: true });
  applyWallpaperFps();
  applyWallpaperLyrics();
  // 壁纸模式的层数与普通模式不同，进来/出去都按当前模式重建一次装饰。
  if (typeof seedPetals === 'function' && currentCharacter()) seedPetals();
  if (attached) {
    // 壁纸层里只有舞台：把无关页面收起来，免得鼠标转发停下来时留着一个回不去的界面。
    closeSheets();
    closeCastDrawer();
    stageChat?.closeChat?.();
    closeStageWheel();
    // 拖拽会让人物在桌面上乱跑，壁纸模式下锁死站位。
    stageActor?.setFocus?.(stagePanValue());
    if (state.route !== 'stage') routeTo('stage');
  }
}

/* ---- 壁纸模式：隐藏歌词 / 锁定拖拽 -------------------------------------- */

/**
 * 壁纸渲染档位。用户在设置里选的是 60 / 50 / 30（老键名 wallpaperFps），
 * 但真正决定开销的有三件事，这里一起配好：
 *
 *   idleFps      静止时的帧率（交互/动作用 maxFPS 满帧跑）
 *   renderScale  内部渲染倍率（画布像素 = 舞台尺寸 × 倍率）
 *   freezeAfter  静止多少毫秒后**彻底停帧**：桌面不再重绘，开销归零
 *
 * 为什么冻结比降帧更关键：壁纸是挂在 WorkerW 上的全屏透明窗口，
 * 只要它每帧还在画，DWM 就得把 1920×1080 的整层和桌面图标重新合成一次。
 * 降到 12fps 只是把合成从 50 次/秒减到 12 次/秒，而冻结是 0 次。
 */
const WALLPAPER_TIERS = {
  60: { label: '流畅', idleFps: 60, renderScale: 0.85, freezeAfterMs: 0 },
  50: { label: '均衡', idleFps: 30, renderScale: 0.75, freezeAfterMs: 30_000 },
  30: { label: '省电', idleFps: 15, renderScale: 0.62, freezeAfterMs: 8_000 },
};

function wallpaperFps() {
  const value = Number(Storage.read('wallpaperFps', 50));
  return [60, 50, 30].includes(value) ? value : 50;
}

const wallpaperTier = () => WALLPAPER_TIERS[wallpaperFps()] || WALLPAPER_TIERS[50];

/** 壁纸底色是否满幅铺满（默认是）。关掉则保留模型自带的画框构图。 */
function wallpaperFullBleed() {
  return Storage.read('wallpaperFullBleed', true) !== false;
}

function applyWallpaperFps() {
  if (!stageActor) return;
  // 交互时仍然是满帧（maxFPS），这里配的是"静止下来之后"那一档。
  const onWallpaper = document.body.classList.contains('is-wallpaper');
  const tier = wallpaperTier();
  stageActor.idleFps = onWallpaper ? tier.idleFps : 60;
  stageActor.freezeAfterMs = onWallpaper ? tier.freezeAfterMs : 0;
  stageActor.setRenderScale?.(onWallpaper ? tier.renderScale : 1);
  if (!stageActor.freezeAfterMs && stageActor.frozenNow) stageActor.thaw?.();
  stageActor.markBusy?.();
  stageActor.applyIdleFps?.(performance.now());
}

function wallpaperHideLyrics() {
  return Storage.read('wallpaperHideLyrics', true) !== false;
}

function applyWallpaperLyrics() {
  const hide = wallpaperLook && wallpaperHideLyrics();
  document.body.classList.toggle('is-wallpaper-lyrics-off', hide);
  const lyrics = $('#stageLyrics');
  if (lyrics) lyrics.hidden = hide;
  // 右上角置顶面板需要知道当前的歌词开关状态。
  window.anemone?.dock?.pushState?.({ lyricsVisible: !wallpaperHideLyrics() });
}

function toggleWallpaperLyrics() {
  const hide = !wallpaperHideLyrics();
  Storage.write('wallpaperHideLyrics', hide);
  applyWallpaperLyrics();
  toast(hide ? '壁纸里隐藏歌词。' : '壁纸里显示歌词。', 2200);
}

async function initWallpaper() {
  const bridge = window.anemone?.wallpaper;
  if (!bridge) return;
  // 模块顶部已经问过一次，直接用，省一次 IPC。
  if (wallpaperBootState) applyWallpaperUi(wallpaperBootState);
  try {
    const report = await bridge.state();
    applyWallpaperUi(report || {});
  } catch { /* 拿不到状态就当没开 */ }
  bridge.onState((report) => applyWallpaperUi(report || {}));
}

async function setWallpaperMode(enabled) {
  const bridge = window.anemone?.wallpaper;
  if (!bridge) { toast('壁纸模式只在桌面版可用。', 3200); return; }
  const toggle = $('#settingWallpaper');
  if (toggle) toggle.disabled = true;
  try {
    const result = await bridge.set(enabled);
    if (result?.available === false || result?.ok === false) {
      const report = await bridge.state().catch(() => null);
      if (report) applyWallpaperUi(report);
      throw new Error(result?.error || '没能切换壁纸模式');
    }
    applyWallpaperUi(result || {});
    const phase = result?.phase || wallpaperState.phase;
    if (enabled) {
      toast(phase === 'on' ? '已切换成桌面壁纸；右上角悬停可以退出来。' : '正在进入壁纸模式…', 3200);
    } else {
      toast(phase === 'off' ? '已回到普通窗口。' : '正在退出壁纸模式…', 3200);
    }
  } catch (error) {
    const report = await bridge.state().catch(() => null);
    if (report) applyWallpaperUi(report);
    else if (toggle) toggle.checked = !enabled;
    toast(`壁纸模式切换失败：${error.message}`, 5000);
  } finally {
    const phase = wallpaperState.phase;
    if (toggle) toggle.disabled = phase === 'attaching' || phase === 'detaching';
  }
}

async function setWallpaperMouse(enabled) {
  const bridge = window.anemone?.wallpaper;
  if (!bridge) return;
  try {
    await bridge.setForwardMouse(enabled);
    applyWallpaperUi({ forwardMouse: Boolean(enabled) });
    toast(enabled ? '壁纸模式会转发鼠标。' : '壁纸模式变成纯展示。', 2600);
  } catch (error) {
    toast(`切换失败：${error.message}`, 4200);
  }
}

async function setAutoStartWallpaper(enabled) {
  const bridge = window.anemone?.wallpaper;
  if (!bridge?.autoStart) { toast('开机自启动只在桌面版可用。', 3000); return; }
  const toggle = $('#settingAutoStartWallpaper');
  if (toggle) toggle.disabled = true;
  try {
    const result = await bridge.autoStart(enabled);
    if (result?.packaged === false) {
      // 开发模式下不写注册表，只记住偏好。
      toast(enabled ? '已记录：打包版开机会直接进壁纸模式。' : '已关闭开机自启动。', 3200);
    } else {
      toast(enabled ? '开机后会直接进入桌面壁纸。' : '已关闭开机自启动。', 3000);
    }
  } catch (error) {
    if (toggle) toggle.checked = !enabled;
    toast(`设置失败：${error.message}`, 4200);
  } finally {
    if (toggle) toggle.disabled = false;
  }
}

/* ---- 壁纸模式的歌单竖条（和换人同款样式） ---- */

function playlistDrawerCover(playlist) {
  try { return playlistCover(playlist); } catch { return ''; }
}

let onlinePlaylistCache = { at: 0, netease: null, qq: null };

/** 在线歌单：拉一次缓存 60 秒，登录了哪个平台就只显示哪个。 */
async function loadOnlinePlaylists(force = false) {
  const now = Date.now();
  if (!force && onlinePlaylistCache.at && now - onlinePlaylistCache.at < 60_000) return onlinePlaylistCache;
  const [neteaseStatus, qqStatus] = await Promise.all([
    Netease.status().catch(() => null),
    Qq.status().catch(() => null),
  ]);
  const result = { at: now, netease: null, qq: null };
  if (neteaseStatus?.bound) {
    const data = await Netease.playlists().catch(() => null);
    if (Array.isArray(data?.playlists)) result.netease = data.playlists;
  }
  if (qqStatus?.bound) {
    const data = await Qq.playlists().catch(() => null);
    if (Array.isArray(data?.playlists)) result.qq = data.playlists;
  }
  onlinePlaylistCache = result;
  return result;
}

function playlistGroupHtml(title, items) {
  if (!items.length) return '';
  return `<span class="playlist-group__title">${esc(title)}</span>` + items.join('');
}

function renderPlaylistDrawer() {
  const rail = $('#playlistRail');
  if (!rail) return;
  const playlists = state.playlists || [];

  // 抒情诗：全部 + 自建歌单（本地）
  const local = [];
  local.push(`<button type="button" class="rail-thumb${!state.playlistId ? ' is-active' : ''}" data-playlist-id="">
    <span class="rail-thumb__note">♪</span>
    <span>全部歌曲</span>
  </button>`);
  for (const playlist of playlists) {
    const cover = playlistDrawerCover(playlist);
    const active = playlist.id === state.playlistId;
    local.push(`
      <button type="button" class="rail-thumb${active ? ' is-active' : ''}" data-playlist-id="${esc(playlist.id)}">
        ${cover ? `<img src="${esc(cover)}" alt="" loading="lazy" draggable="false">` : '<span class="rail-thumb__note">♪</span>'}
        <span>${esc(playlist.name)}</span>
      </button>
    `);
  }

  rail.innerHTML = playlistGroupHtml('抒情诗', local);
  const index = $('#playlistDrawerIndex');
  if (index) index.textContent = `${playlists.length} 张`;

  // 在线歌单：异步补上，登录了哪个平台就出现哪一段。
  void loadOnlinePlaylists().then((online) => {
    if (!rail.isConnected) return;
    const extra = [];
    if (online.netease?.length) {
      extra.push(playlistGroupHtml('网易云', online.netease.map((item) => `
        <button type="button" class="rail-thumb" data-remote="netease" data-remote-id="${esc(item.id)}">
          ${item.cover ? `<img src="${esc(item.cover)}" alt="" loading="lazy" draggable="false">` : '<span class="rail-thumb__note">♪</span>'}
          <span>${esc(item.name)}</span>
        </button>`)));
    }
    if (online.qq?.length) {
      extra.push(playlistGroupHtml('QQ 音乐', online.qq.map((item) => `
        <button type="button" class="rail-thumb" data-remote="qq" data-remote-id="${esc(item.id)}">
          ${item.cover ? `<img src="${esc(item.cover)}" alt="" loading="lazy" draggable="false">` : '<span class="rail-thumb__note">♪</span>'}
          <span>${esc(item.name)}</span>
        </button>`)));
    }
    if (extra.length) rail.insertAdjacentHTML('beforeend', extra.join(''));
  });
}

/* 在线歌单：先列出曲目，点哪首播哪首。 */
let remoteTrackView = null;

function renderRemoteTracks(platform, id, tracks, title) {
  const rail = $('#playlistRail');
  if (!rail) return;
  remoteTrackView = { platform, id, tracks, title };
  const index = $('#playlistDrawerIndex');
  if (index) index.textContent = tracks.length + ' 首';
  const head = $('#playlistDrawer h2');
  if (head) head.textContent = String(title || '歌单').slice(0, 12);
  $('#btnPlaylistBack')?.removeAttribute('hidden');
  rail.innerHTML = tracks.map((track, i) => {
    const name = String(track.name || track.title || '未命名');
    return '<button type="button" class="rail-thumb rail-thumb--track" data-track="' + i + '">'
      + '<span class="rail-thumb__note">' + (i + 1) + '</span>'
      + '<span>' + esc(name) + '</span>'
      + '</button>';
  }).join('');
}

async function openRemotePlaylist(platform, id) {
  const source = platform === 'qq' ? Qq : Netease;
  const label = platform === 'qq' ? 'QQ 音乐' : '网易云';
  const rail = $('#playlistRail');
  if (rail) rail.innerHTML = '<p class="playlist-empty">正在读取…</p>';
  try {
    const data = await source.playlist(id);
    const collection = data?.collection || data || {};
    const tracks = (data?.tracks || collection.tracks || []).filter((track) => track?.id);
    if (!tracks.length) {
      toast('这张歌单里没有可播放的曲子。', 3200);
      renderPlaylistDrawer();
      return;
    }
    renderRemoteTracks(platform, id, tracks, collection.title || data?.title || label + '歌单');
  } catch (error) {
    toast(label + '歌单读取失败：' + error.message, 4600);
    renderPlaylistDrawer();
  }
}

/* 本地歌单：同样进二级，列出每首歌。 */
let localTrackView = null;

function renderLocalTracks(playlistId, name, songs) {
  const rail = $('#playlistRail');
  if (!rail) return;
  localTrackView = { playlistId, songs };
  const index = $('#playlistDrawerIndex');
  if (index) index.textContent = songs.length + ' 首';
  const head = $('#playlistDrawer h2');
  if (head) head.textContent = String(name || '歌单').slice(0, 12);
  $('#btnPlaylistBack')?.removeAttribute('hidden');
  if (!songs.length) {
    rail.innerHTML = '<p class="playlist-empty">这张歌单还没有歌。</p>';
    return;
  }
  rail.innerHTML = songs.map((song, i) => {
    // 本地曲目的 title 是 { ja, en } 这样的对象，直接 String() 会变成 [object Object]。
    const label = String(song.title?.ja || song.title?.en || song.number || '未命名');
    return '<button type="button" class="rail-thumb rail-thumb--track" data-local-track="' + i + '">'
      + '<span class="rail-thumb__note">' + (i + 1) + '</span>'
      + '<span>' + esc(label) + '</span>'
      + '</button>';
  }).join('');
}

function backToPlaylistGroups() {
  remoteTrackView = null;
  localTrackView = null;
  const head = $('#playlistDrawer h2');
  if (head) head.textContent = '歌单';
  $('#btnPlaylistBack')?.setAttribute('hidden', '');
  renderPlaylistDrawer();
}
function openPlaylistDrawer() {
  const drawer = $('#playlistDrawer');
  if (!drawer) return;
  closeCastDrawer();
  renderPlaylistDrawer();
  drawer.hidden = false;
  markOverlayClosed();
}

function closePlaylistDrawer() {
  const drawer = $('#playlistDrawer');
  if (!drawer || drawer.hidden) return;
  drawer.hidden = true;
  remoteTrackView = null;
  localTrackView = null;
  const head = $('#playlistDrawer h2');
  if (head) head.textContent = '歌单';
  $('#btnPlaylistBack')?.setAttribute('hidden', '');
  markOverlayClosed();
}

function togglePlaylistDrawer(force) {
  const drawer = $('#playlistDrawer');
  if (!drawer) return;
  const open = typeof force === 'boolean' ? force : drawer.hidden;
  if (open) openPlaylistDrawer();
  else closePlaylistDrawer();
}

function bindWallpaperControls() {
  $('#playlistRail')?.addEventListener('click', (event) => {
    // 曲目：播这一首，整张歌单做队列。
    const trackNode = event.target.closest('[data-track]');
    if (trackNode && remoteTrackView) {
      const index = Number(trackNode.dataset.track) || 0;
      const track = remoteTrackView.tracks[index];
      if (!track) return;
      void playOnlineTrack(track, remoteTrackView.tracks, remoteTrackView.title)
        .then(() => closePlaylistDrawer());
      return;
    }
    const remote = event.target.closest('[data-remote]');
    if (remote) {
      void openRemotePlaylist(remote.dataset.remote, remote.dataset.remoteId);
      return;
    }
    // 本地曲目：播这一首，队列是整张歌单。
    const localNode = event.target.closest('[data-local-track]');
    if (localNode && localTrackView) {
      const index = Number(localNode.dataset.localTrack) || 0;
      const song = localTrackView.songs[index];
      if (!song) return;
      playSongEntry(song, { queue: localTrackView.songs, playlistId: localTrackView.playlistId });
      closePlaylistDrawer();
      return;
    }
    const item = event.target.closest('[data-playlist-id]');
    if (!item) return;
    // 抒情诗的歌单也进二级：先看歌，再决定播哪首。
    const id = item.dataset.playlistId || '';
    const playlist = id ? (state.playlists || []).find((p) => p.id === id) : null;
    const songs = playlist ? playlistSongs(playlist) : (state.songs || []);
    renderLocalTracks(id, playlist ? playlist.name : '全部歌曲', songs);
  });
  $('#btnPlaylistBack')?.addEventListener('click', () => backToPlaylistGroups());
  $('#btnPlaylistDrawerClose')?.addEventListener('click', () => closePlaylistDrawer());
  $('#playlistDrawer')?.addEventListener('click', (event) => {
    // 点空白处收起（列表内部已处理）
    if (event.target === event.currentTarget) closePlaylistDrawer();
  });
  // Settings live in one shared panel. The second window writes localStorage;
  // apply those values to the running app here.
  window.addEventListener('storage', (event) => {
    const key = event.key?.startsWith('anemone.') ? event.key.slice('anemone.'.length) : '';
    if (!key) return;
    if (key === 'wallpaperFps') applyWallpaperFps();
    else if (key === 'wallpaperFullBleed') applyWallpaperState({});
    else if (key === 'wallpaperHideLyrics') applyWallpaperLyrics();
    else if (key === 'lyricDisplay') applyLyricDisplay();
    else if (key === 'presentationStop') {
      state.presentationStop = Storage.read('presentationStop', false) === true;
    } else if (key === 'playbackFade') {
      state.playbackFade = Storage.read('playbackFade', true) !== false;
      audio?.setFadeEnabled(state.playbackFade);
    } else if (key === 'characterMusicBound') {
      state.characterMusicBound = Storage.read('characterMusicBound', true) !== false;
      if (state.characterMusicBound) {
        const song = currentSong();
        if (song) void maybeFollowSongCharacter(song);
      } else {
        state.pendingFollowCharacter = '';
        state.followSuppressedSong = '';
      }
    } else if (key === 'sfx') {
      state.sfx = Storage.read('sfx', true) !== false;
      sfx.setEnabled(state.sfx);
    } else if (key === 'scale') {
      setScale(Number(Storage.read('scale', state.scale)) || state.scale);
    } else if (key === 'fontScale') {
      state.fontScale = normalizeFontScale(Storage.read('fontScale', state.fontScale));
      applyFontScale(state.fontScale);
    } else if (key === 'autoMemory') {
      state.autoMemory = Storage.read('autoMemory', true) !== false;
      memoryTheater?.setAuto(state.autoMemory);
    } else if (key === 'lowMode') {
      state.low = Storage.read('lowMode', false) === true;
      applyLowMode();
    } else if (key === 'memoryLang') {
      state.memoryLang = Storage.read('memoryLang', 'cn') === 'jp' ? 'jp' : 'cn';
    } else if (key === 'voiceLang') {
      void setVoiceLanguage(Storage.read('voiceLang', state.voiceLang));
    } else if (key === 'proactive') {
      stageChat?.setProactive?.({ enabled: Storage.read('proactive', true) !== false });
    } else if (key === 'uiScaleMode' || key === 'uiScale') {
      // 独立设置窗里改了界面缩放：主进程会把倍率广播过来，这里只需同步本地状态。
      state.uiScaleMode = normalizeUiScaleMode(Storage.read('uiScaleMode', state.uiScaleMode));
      state.uiScalePercent = normalizeUiScalePercent(Storage.read('uiScale', state.uiScalePercent));
      syncUiScaleUi();
    }
  });
  // The dock window reads these snapshots and plays songs through the main
  // window, so both surfaces share one source of playlist/character state.
  window.anemone?.dock?.onQuery?.((message = {}) => {
    if (message.type === 'characters') {
      return state.localCharacters.map((character) => ({
        id: character.id,
        name: character.name,
        number: character.number,
        thumb: thumbOf(character),
      }));
    }
    if (message.type === 'playlists') {
      return (state.playlists || []).map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
        count: playlist.songs?.length || 0,
      }));
    }
    if (message.type === 'playlist-songs') {
      const id = String(message.payload?.id || '');
      const playlist = id ? playlistById(id) : null;
      if (id && !playlist) return { name: '', songs: [] };
      const songs = playlist ? playlistSongs(playlist) : state.songs;
      return {
        name: playlist ? playlist.name : '全部角色曲',
        songs: songs.map((song) => {
          const character = characterForSong(song);
          return {
            number: song.number,
            title: songTitle(song),
            characterName: character?.name || song.characterId || '',
            thumb: thumbOf(character),
          };
        }),
      };
    }
    return null;
  });
  // 右上角面板是独立置顶窗口（app/desktop/dock.cjs）：它把按钮动作发过来，这里执行。
  window.anemone?.dock?.onAction?.((action) => {
    if (action.startsWith('choose:')) {
      chooseCharacter(action.slice('choose:'.length), { autoplay: audio?.songPlaying });
      return;
    }
    if (action.startsWith('play:')) {
      const [, number, playlistId = ''] = action.split(':');
      const song = state.songByNumber.get(String(number));
      if (!song) return;
      const playlist = playlistId ? playlistById(playlistId) : null;
      if (playlist) {
        const index = playlistSongs(playlist)
          .findIndex((item) => String(item.number) === String(number));
        playPlaylist(playlist, Math.max(0, index));
      } else {
        playSongEntry(song, { autoplay: true, queue: null });
      }
      return;
    }
    const proxy = {
      memory: '#btnOpenMemory',
      poem: '#btnPoem',
      voice: '#btnTapVoice',
      chat: '#btnStageChat',
      cast: '#btnCast',
      motion: '#btnMotionPreview',
    }[action];
    if (proxy) $(proxy)?.click();
    else if (action === 'pause') {
      togglePlayback();
      window.anemone?.dock?.pushState?.({ lyricsVisible: !wallpaperHideLyrics(), playing: !audio?.song?.paused });
    } else if (action === 'position') {
      if (stageAdjustMode) finishStageAdjust(true);
      else startStageAdjust();
    } else if (action === 'playlist') togglePlaylistDrawer();
    else if (action === 'lyrics') toggleWallpaperLyrics();
    else if (action === 'settings') openSettings();
    else if (action === 'home') {
      // 回到 Anemone 主界面：只请求退出壁纸；主进程在 detach 完成后负责显示主窗口。
      void setWallpaperMode(false);
    } else if (action === 'exit') void setWallpaperMode(false);
  });

  // 壁纸被别的窗口盖住时把渲染压到最低（看不见就不用全速画）。
  window.anemone?.stage?.onVisible?.((visible) => {
    state.wallpaperVisible = Boolean(visible);
    if (visible) void flushPendingFollow();
    if (stageActor) {
      stageActor.coverFps = visible ? 0 : 8;
      stageActor.applyIdleFps?.(performance.now());
    }
    // 连带把舞台特效的 rAF 循环停掉：壁纸模式下它已静态化，看不见时不必每帧空转。
    stageFx?.setActive?.(Boolean(visible));
  });

  // 托盘菜单的「打开设置」。
  window.anemone?.menu?.onOpenSettings?.(() => { if (!state.settingsOpen) openSettings(); });
  // The standalone settings window asks the main window to perform actions
  // that only make sense in the full UI.
  window.anemone?.settings?.onAction?.((action) => {
    if (action === 'open-songs') routeTo('songs');
    else if (action === 'open-style') openStyleSheet();
    else if (action === 'dialogue-settings') {
      openSheet('dialogueSheet');
      stageChat?.openSettings();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void flushPendingFollow({ refresh: true });
  });
}

function bindWindowControls() {
  const desktop = window.anemone?.window;
  const fullscreenButton = $('#btnFullscreen');
  const maximize = $('#btnWindowMax');
  const sync = ({ maximized = false, fullscreen = false } = {}) => {
    document.body.classList.toggle('is-window-fullscreen', fullscreen);
    document.body.classList.toggle('is-window-maximized', maximized);
    fullscreenButton.ariaPressed = String(fullscreen);
    fullscreenButton.ariaLabel = fullscreen ? '退出全屏' : '进入全屏';
    fullscreenButton.title = `${fullscreenButton.ariaLabel}（F11）`;
    maximize.title = maximize.ariaLabel = maximized ? '还原窗口' : '最大化';
  };
  fullscreenButton?.addEventListener('click', toggleFullscreen);
  if (desktop?.toggleMaximize) {
    document.body.classList.add('is-desktop-window');
    for (const name of ['Min', 'Max', 'Close']) $(`#btnWindow${name}`).hidden = false;
    $('#btnWindowMin').addEventListener('click', desktop.minimize);
    maximize.addEventListener('click', desktop.toggleMaximize);
    $('#btnWindowClose').addEventListener('click', desktop.close);
    desktop.onState(sync);
    desktop.state().then((value) => { if (value) sync(value); }).catch(() => {});
  } else {
    document.addEventListener('fullscreenchange', () => sync({ fullscreen: Boolean(document.fullscreenElement) }));
    if (!document.fullscreenEnabled) fullscreenButton.hidden = true;
  }
}

function closeStageWheel({ restoreFocus = false } = {}) {
  const menu = $('#stageActions');
  const trigger = $('#btnStageActions');
  if (!menu || menu.hidden) return;
  markOverlayClosed();
  menu.hidden = true;
  trigger.ariaExpanded = 'false';
  if (restoreFocus) trigger.focus({ preventScroll: true });
}

function bindStageWheel() {
  const stage = $('#theatreFrame');
  const menu = $('#stageActions');
  const trigger = $('#btnStageActions');
  const hub = $('.stage-wheel__hub', menu);
  const items = [...menu.querySelectorAll('[role=menuitem]')];
  const step = (Math.PI * 2) / items.length;
  let origin = null;
  let selected = -1;
  const select = (index, focus = false) => {
    selected = index;
    items.forEach((button, i) => button.classList.toggle('is-selected', i === index));
    hub.firstElementChild.textContent = items[index]?.querySelector('span').textContent || '✦';
    if (focus) items[index]?.focus({ preventScroll: true });
  };
  const open = (x, y, keyboard = false) => {
    closeCastDrawer();
    setPlayerOpen(false);
    menu.hidden = false;
    trigger.ariaExpanded = 'true';
    const half = menu.offsetWidth / 2 + 8;
    const dragTop = document.body.matches('.is-desktop-window:not(.is-window-fullscreen)') && !$('#app').classList.contains('is-bare')
      ? $('.topbar').getBoundingClientRect().bottom
      : 0;
    menu.style.left = `${clamp(x, half, innerWidth - half)}px`;
    menu.style.top = `${clamp(y, Math.min(half + dragTop, innerHeight - half), innerHeight - half)}px`;
    select(keyboard ? 0 : -1, keyboard);
  };
  const available = (target) => $('#memoryTheater').hidden && !$$('.sheet').some((sheet) => !sheet.hidden)
    && !target.closest('button, a, input, textarea, [role=button], #castDrawer, #stageLyrics, #ledger');
  const selectFromPointer = (event) => {
    const direct = document.elementFromPoint(event.clientX, event.clientY)?.closest('#stageActions [role=menuitem]');
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    if (Math.hypot(dx, dy) < 24) { select(-1); return; }
    const sector = Math.round((Math.atan2(dy, dx) + Math.PI / 2) / step);
    select(direct ? items.indexOf(direct) : (sector + items.length) % items.length);
  };
  trigger.addEventListener('click', (event) => {
    if (!menu.hidden) { closeStageWheel({ restoreFocus: true }); return; }
    const box = stage.getBoundingClientRect();
    open(box.left + box.width * 0.5, box.top + box.height * 0.5, event.detail === 0);
  });
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 2 || !available(event.target)) return;
    // 壁纸模式下不提供轮盘：桌面是系统的地方，右键必须原样留给 explorer
    // （桌面菜单、刷新、新建、显示设置…都得能用）。这里直接放行，
    // 连 preventDefault 都不做，避免影响系统原生行为。
    if (document.body.classList.contains('is-wallpaper')) return;
    event.preventDefault();
    origin = { x: event.clientX, y: event.clientY };
    open(origin.x, origin.y);
  });
  menu.addEventListener('contextmenu', (event) => event.preventDefault());
  stage.addEventListener('contextmenu', (event) => {
    lastContextMenuAt = performance.now();
    // 壁纸模式：右键完全归系统，不阻止默认菜单。
    if (document.body.classList.contains('is-wallpaper')) return;
    if (menu.hidden) {
      if (available(event.target)) event.preventDefault();
      return;
    }
    event.preventDefault();
  });
  window.addEventListener('contextmenu', () => { lastContextMenuAt = performance.now(); }, true);
  window.addEventListener('pointermove', (event) => {
    if (!menu.hidden && origin && (event.buttons & 2)) selectFromPointer(event);
  });
  window.addEventListener('pointerup', (event) => {
    if (event.button !== 2 || !origin) return;
    if (!menu.hidden) {
      selectFromPointer(event);
      items[selected]?.click();
    }
    origin = null;
  });
  window.addEventListener('pointercancel', () => { origin = null; });
  window.addEventListener('blur', () => { origin = null; closeStageWheel(); });
  window.addEventListener('resize', () => { closeStageWheel(); fitMemoryListHeight(); });
  document.addEventListener('pointerdown', (event) => {
    if (event.button !== 2 && !event.target.closest('#stageActions, #btnStageActions')) closeStageWheel();
  });
  menu.addEventListener('click', (event) => {
    const button = event.target.closest('[role=menuitem]');
    if (button) closeStageWheel({ restoreFocus: menu.contains(document.activeElement) });
  });
  menu.addEventListener('pointerover', (event) => {
    const index = items.indexOf(event.target.closest('[role=menuitem]'));
    if (!origin) select(index);
  });
  window.addEventListener('keydown', (event) => {
    if (menu.hidden) return;
    if (event.code === 'Escape' || event.code === 'Tab') {
      if (event.code === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      closeStageWheel({ restoreFocus: true });
      return;
    }
    const direction = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.code];
    if (!direction) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    select(selected < 0 ? 0 : (selected + direction + items.length) % items.length, true);
  }, true);
}


function togglePlayback() {
  if (onlinePlayback || localPlayback) {
    audio.toggleSong().catch(() => {});
    return;
  }
  if (!audio.song.src) {
    const song = currentSong() || queueSongList()?.[0] || state.songs[0];
    if (song) applySong(song, { autoplay: true });
    return;
  }
  audio.toggleSong().catch(() => {});
}

function bindPlaylists() {
  $('#btnPlaylistAll')?.addEventListener('click', () => selectPlaylist(''));
  $('#btnPlaylistNew')?.addEventListener('click', () => {
    const form = $('#playlistCreateForm');
    const button = $('#btnPlaylistNew');
    if (!form || !button) return;
    form.hidden = false;
    button.hidden = true;
    $('#playlistCreateName')?.focus({ preventScroll: true });
  });
  $('#btnPlaylistCreateCancel')?.addEventListener('click', () => {
    const form = $('#playlistCreateForm');
    const button = $('#btnPlaylistNew');
    if (form) form.hidden = true;
    if (button) button.hidden = false;
    const input = $('#playlistCreateName');
    if (input) input.value = '';
  });
  $('#playlistCreateForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#playlistCreateName');
    const playlist = createPlaylist(input?.value || '');
    if (!playlist) {
      toast('先给歌单起个名字。', 1800);
      input?.focus({ preventScroll: true });
      return;
    }
    state.playlistId = playlist.id;
    state.playlistAdding = '';
    Storage.write(PLAYLIST_ACTIVE_STORE, playlist.id);
    if (input) input.value = '';
    const form = $('#playlistCreateForm');
    const button = $('#btnPlaylistNew');
    if (form) form.hidden = true;
    if (button) button.hidden = false;
    renderSongsPage();
    toast(`歌单「${playlist.name}」已创建 · 点「添加歌曲」开始选曲`, 3000);
  });
  $('#btnPlaylistPlay')?.addEventListener('click', () => {
    const playlist = currentPlaylist();
    if (playlist) playPlaylist(playlist, 0, { announce: true });
  });
  $('#btnPlaylistAddSongs')?.addEventListener('click', () => {
    const playlist = currentPlaylist();
    if (!playlist) return;
    state.playlistAdding = state.playlistAdding === playlist.id ? '' : playlist.id;
    renderSongsPage();
    const grid = $('#songGrid');
    grid?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (state.playlistAdding) toast(`正在为「${playlist.name}」选歌 · 点歌曲右侧的 ＋`, 2600);
  });
  $('#btnPlaylistDone')?.addEventListener('click', () => {
    state.playlistAdding = '';
    renderSongsPage();
  });
  $('#btnPlaylistRename')?.addEventListener('click', () => {
    const playlist = currentPlaylist();
    if (!playlist) return;
    const form = $('#playlistRenameForm');
    const input = $('#playlistRenameName');
    if (!form || !input) return;
    input.value = playlist.name;
    form.hidden = false;
    input.focus({ preventScroll: true });
    input.select?.();
  });
  $('#btnPlaylistRenameCancel')?.addEventListener('click', () => {
    const form = $('#playlistRenameForm');
    if (form) form.hidden = true;
  });
  $('#playlistRenameForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const playlist = currentPlaylist();
    const input = $('#playlistRenameName');
    if (!playlist || !input) return;
    if (!patchPlaylist(playlist.id, { name: input.value })) {
      toast('名称不能为空。', 1800);
      input.focus({ preventScroll: true });
      return;
    }
    renderSongsPage();
    toast('歌单已改名', 1600);
  });
  $('#btnPlaylistDelete')?.addEventListener('click', () => {
    const playlist = currentPlaylist();
    const button = $('#btnPlaylistDelete');
    if (!playlist || !button) return;
    if (!button.classList.contains('is-armed')) {
      button.classList.add('is-armed');
      button.textContent = '再点一次删除';
      clearTimeout(playlistDeleteTimer);
      playlistDeleteTimer = setTimeout(() => {
        button.classList.remove('is-armed');
        button.textContent = '删除歌单';
      }, 3200);
      return;
    }
    clearTimeout(playlistDeleteTimer);
    deletePlaylist(playlist.id);
    renderSongsPage();
    toast(`已删除歌单「${playlist.name}」`, 2200);
  });
  $('#playlistPickForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const number = Number(state.playlistPickSong);
    const input = $('#playlistPickName');
    const playlist = createPlaylist(input?.value || '', [number]);
    if (!playlist) {
      toast('先给新歌单起个名字。', 1800);
      input?.focus({ preventScroll: true });
      return;
    }
    if (input) input.value = '';
    closeSheets();
    state.playlistId = playlist.id;
    state.playlistAdding = '';
    Storage.write(PLAYLIST_ACTIVE_STORE, playlist.id);
    renderSongsPage();
    toast(`已新建「${playlist.name}」并加入这一首`, 2400);
  });
}

function bindEvents() {
  document.addEventListener('click', (event) => {
    if (!$('#castDrawer')?.hidden && !event.target.closest('#castDrawer, #btnCast')) closeCastDrawer();
    if (!event.target.closest('#playerPanel, #playerbar')) setPlayerOpen(false);
    const route = event.target.closest('[data-route]');
    if (route && !route.closest('.sheet')) {
      routeTo(route.dataset.route);
      return;
    }
    if (event.target.closest('[data-close-sheet]')) {
      closeSheets();
      return;
    }
    const detailTrigger = event.target.closest('[data-character-detail]');
    if (detailTrigger) {
      openArchiveDetail(detailTrigger.dataset.characterDetail);
      return;
    }
    const memoryTrigger = event.target.closest('[data-memory-character][data-memory-episode]');
    if (memoryTrigger) {
      openMemoryFor(memoryTrigger.dataset.memoryCharacter, Number(memoryTrigger.dataset.memoryEpisode));
      return;
    }
    const memChar = event.target.closest('[data-memory-character]:not([data-memory-episode])');
    if (memChar) {
      selectMemoryCharacter(memChar.dataset.memoryCharacter);
      return;
    }
    const railChar = event.target.closest('.rail-thumb[data-character]');
    if (railChar) {
      const wasPlaying = audio.songPlaying;
      chooseCharacter(railChar.dataset.character, { autoplay: wasPlaying });
      return;
    }
    const pickPlaylist = event.target.closest('[data-pick-playlist]');
    if (pickPlaylist) {
      handlePlaylistPick(pickPlaylist.dataset.pickPlaylist);
      return;
    }
    const playlistRow = event.target.closest('[data-playlist-id]');
    if (playlistRow) {
      selectPlaylist(playlistRow.dataset.playlistId);
      return;
    }
    const songAdd = event.target.closest('[data-song-add]');
    if (songAdd) {
      handleSongAdd(Number(songAdd.dataset.songAdd));
      return;
    }
    const songCard = event.target.closest('.song-card[data-song]');
    if (songCard) {
      if (event.target.closest('.song-tool')) return;
      if (Date.now() < suppressSongClickUntil) return;
      const song = state.songByNumber.get(String(songCard.dataset.song));
      if (!song) return;
      const playlist = currentPlaylist();
      const addingTo = playlistById(state.playlistAdding);
      if (playlist && !addingTo) {
        // 歌单视图：单击只选中，双击/右键菜单才播放。
        selectedSongNumber = String(song.number);
        updateSongSelection();
      } else {
        playSongEntry(song, { autoplay: true, queue: null });
      }
      return;
    }
  });

  // 歌单视图：双击播放整张歌单，并在当前曲目处入队。
  document.addEventListener('dblclick', (event) => {
    if (Date.now() < suppressSongClickUntil) return;
    const card = event.target.closest?.('.song-card[data-song]');
    if (!card) return;
    const playlist = currentPlaylist();
    if (!playlist || playlistById(state.playlistAdding)) return;
    const songs = playlistSongs(playlist);
    const index = songs.findIndex((item) => String(item.number) === String(card.dataset.song));
    if (index < 0) return;
    selectedSongNumber = String(card.dataset.song);
    updateSongSelection();
    playPlaylist(playlist, index);
  });

  // 歌曲行是 role="button" 的 <article>，键盘要能回车/空格播放。
  document.addEventListener('keydown', (event) => {
    if (event.code !== 'Enter' && event.code !== 'Space') return;
    const card = event.target.closest?.('.song-card[data-song]');
    if (!card || event.target.closest('.song-tool')) return;
    event.preventDefault();
    const song = state.songByNumber.get(String(card.dataset.song));
    if (!song) return;
    const playlist = currentPlaylist();
    const addingTo = playlistById(state.playlistAdding);
    if (playlist && !addingTo) {
      const songs = playlistSongs(playlist);
      const index = songs.findIndex((item) => String(item.number) === String(song.number));
      playPlaylist(playlist, Math.max(0, index));
    } else {
      playSongEntry(song, { autoplay: true, queue: null });
    }
  });

  // Navigation is handled by the delegated [data-route] listener above.

  $('#btnPlay')?.addEventListener('click', togglePlayback);
  $('#btnPrev')?.addEventListener('click', () => nextSong(-1, { autoplay: true }));
  $('#btnNext')?.addEventListener('click', () => nextSong(1, { autoplay: true }));
  $('#playerCover')?.addEventListener('click', (event) => {
    setPlayerOpen(!playerOpen(), { moveFocus: event.detail === 0 });
  });
  $('#btnSongMode')?.addEventListener('click', () => {
    state.songMode = state.songMode === 'single' ? 'list'
      : state.songMode === 'list' ? 'shuffle' : 'single';
    Storage.write('songMode', state.songMode);
    for (const queue of [charQueue, onlineQueue, localQueue]) queue.setMode(state.songMode);
    updatePlayButtons();
    const text = state.songMode === 'single' ? '单曲循环已开启'
      : state.songMode === 'shuffle' ? '随机播放已开启' : '恢复列表播放';
    toast(text, 1700);
  });

  const progress = $('#progress');
  const seekFromEvent = (event) => {
    const rect = progress.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    audio.seek(ratio * audio.songDuration);
  };
  progress?.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    progress.setPointerCapture?.(event.pointerId);
    seekFromEvent(event);
    const move = (moveEvent) => seekFromEvent(moveEvent);
    const up = () => {
      progress.removeEventListener('pointermove', move);
      progress.removeEventListener('pointerup', up);
      progress.removeEventListener('pointercancel', up);
    };
    progress.addEventListener('pointermove', move);
    progress.addEventListener('pointerup', up);
    progress.addEventListener('pointercancel', up);
  });
  progress?.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.code)) return;
    event.preventDefault();
    const target = { ArrowLeft: audio.songTime - 5, ArrowRight: audio.songTime + 5, Home: 0, End: audio.songDuration };
    audio.seek(target[event.code]);
  });

  const volume = $('#volume');
  const syncMuteIcon = () => {
    $('.volume')?.classList.toggle('is-muted', !(Number(state.volume) > 0));
  };
  volume?.addEventListener('input', () => {
    setAppVolume(Number(volume.value));
  });
  $('#btnMute')?.addEventListener('click', toggleMute);
  syncMuteIcon();

  // 全局快捷键由主进程注册，事件统一走这里。
  window.anemone?.player?.onCommand?.((command) => {
    if (command === 'toggle') togglePlayback();
    else if (command === 'volume-up') setAppVolume(state.volume + 5, { announce: true });
    else if (command === 'volume-down') setAppVolume(state.volume - 5, { announce: true });
    else if (command === 'mute') toggleMute();
    else if (command === 'next') nextSong(1, { autoplay: true });
    else if (command === 'prev') nextSong(-1, { autoplay: true });
  });

  // Wallpaper player bar: the main renderer owns playback, the small window
  // only mirrors a snapshot and sends commands back.
  const playerWindowSnapshot = () => ({
    title: $('#playerTitle')?.textContent || '',
    artist: $('#playerArtist')?.textContent || '',
    thumb: $('#playerThumb')?.getAttribute('src') || '',
    playing: Boolean(audio?.songPlaying),
    time: audio?.songTime || 0,
    duration: audio?.songDuration || 0,
    volume: state.volume,
    mode: state.songMode,
    language: state.language,
  });
  const pushPlayerWindowState = () => {
    window.anemone?.playerWindow?.pushState?.(playerWindowSnapshot());
  };
  const setPlayerWindowVisible = (visible) => {
    if (visible) {
      pushPlayerWindowState();
      if (!playerWindowTimer) playerWindowTimer = setInterval(pushPlayerWindowState, 250);
    } else {
      clearInterval(playerWindowTimer);
      playerWindowTimer = 0;
    }
  };
  window.anemone?.playerWindow?.onVisibility?.(setPlayerWindowVisible);
  window.anemone?.playerWindow?.onCommand?.((message = {}) => {
    const name = String(message.name || '');
    if (name === 'toggle') togglePlayback();
    else if (name === 'next') nextSong(1, { autoplay: true });
    else if (name === 'prev') nextSong(-1, { autoplay: true });
    else if (name === 'mute') toggleMute();
    else if (name === 'volume') setAppVolume(Number(message.value), { announce: false });
    else if (name === 'seek') {
      const duration = audio?.songDuration || 0;
      if (duration > 0) audio.seek(clamp(Number(message.value), 0, 1) * duration);
    } else if (name === 'mode') $('#btnSongMode')?.click();
    else if (name === 'language') setLanguage(message.value === 'en' ? 'en' : 'ja');
    else if (name === 'lyrics') {
      window.anemone?.window?.showMain?.();
      openLyricsEditor();
    }
    pushPlayerWindowState();
  });

  // Wallpaper playlist window: it reads playlists from the shared localStorage
  // and asks the main renderer to start playback.
  const playlistWindowSnapshot = () => ({
    songId: state.songId || '',
    // 在线播放时 songId 是空的，歌单窗口靠这个字段高亮正在播的那首。
    onlineTrackId: onlinePlayback?.track?.id || '',
    playing: Boolean(audio?.songPlaying),
    language: state.language,
  });
  const pushPlaylistWindowState = () => {
    window.anemone?.playlistWindow?.pushState?.(playlistWindowSnapshot());
  };
  const setPlaylistWindowVisible = (visible) => {
    if (visible) {
      pushPlaylistWindowState();
      if (!playlistWindowTimer) playlistWindowTimer = setInterval(pushPlaylistWindowState, 1000);
    } else {
      clearInterval(playlistWindowTimer);
      playlistWindowTimer = 0;
    }
  };
  window.anemone?.playlistWindow?.onVisibility?.(setPlaylistWindowVisible);
  window.anemone?.playlistWindow?.onCommand?.((message = {}) => {
    const type = String(message.type || '');
    // 在线歌单（网易云 / QQ）：壁纸歌单窗口里选中的曲目交给主窗口播放。
    if (type === 'play-online') {
      const track = message.track;
      if (!track?.id) return;
      const queue = Array.isArray(message.queue) && message.queue.length ? message.queue : [track];
      void playOnlineTrack(track, queue, message.sourceName || '在线歌单');
      return;
    }
    if (type === 'play-next-online') {
      const track = message.track;
      if (!track?.id) return;
      // 没有队列时以"这首自己"为队列；主窗口的 queuePlayNext 只认本地曲目，
      // 所以这里直接开播并把 toast 说清楚。
      void playOnlineTrack(track, [track], '下一首播放');
      return;
    }
    if (type === 'play' || type === 'play-all') {
      const song = state.songByNumber.get(String(message.number));
      if (!song) return;
      const playlist = message.playlistId ? playlistById(String(message.playlistId)) : null;
      if (playlist) {
        const index = playlistSongs(playlist).findIndex((item) => String(item.number) === String(song.number));
        playPlaylist(playlist, Math.max(0, index));
      } else if (type === 'play-all') {
        playSongEntry(song, { autoplay: true, queue: state.songs.map((item) => Number(item.number)) });
      } else {
        playSongEntry(song, { autoplay: true, queue: null });
      }
      pushPlaylistWindowState();
    } else if (type === 'next') {
      queuePlayNext(Number(message.number));
    }
  });

  $('#btnPlayerLyrics')?.addEventListener('click', openLyricsEditor);
  bindLocalMedia();
  bindPlaylists();
  bindStyleControls();
  bindSongInteractions();
  $('#btnPoem')?.addEventListener('click', () => openPoem());
  $('#btnOpenSongs')?.addEventListener('click', () => routeTo('songs'));
  $('#btnCast')?.addEventListener('click', () => toggleCastDrawer());
  $('#btnCastClose')?.addEventListener('click', () => { closeCastDrawer(); $('#btnStageActions')?.focus(); });
  $('#castSearch')?.addEventListener('input', renderCharacterRail);
  $('#btnMotionPreview')?.addEventListener('click', openMotionPreview);
  $('#motionList')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-motion]');
    if (!button) return;
    closeSheets();
    audio.stopVoice();
    if (!await stageActor?.previewMotion(button.dataset.motion)) toast('当前动作暂时无法播放。');
  });
  $('#btnLedgerClose')?.addEventListener('click', () => { const ledger = $('#ledger'); if (ledger) ledger.hidden = true; });
  $('#stageIdentity')?.addEventListener('click', () => {
    const character = currentCharacter();
    if (character) openArchiveDetail(character.id);
  });
  $('#stageIdentity')?.addEventListener('keydown', (event) => {
    if (event.code === 'Enter' || event.code === 'Space') {
      event.preventDefault();
      const character = currentCharacter();
      if (character) openArchiveDetail(character.id);
    }
  });
  $('#poemSheet')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-poem-lang]');
    if (!button) return;
    const character = currentCharacter();
    if (!character) return;
    const language = button.dataset.poemLang === 'en' ? 'en' : 'ja';
    state.poemLanguage = language;
    Storage.write('poemLanguage', language);
    try {
      const characters = await loadPoemCharacters(language);
      renderPoemCharacter(character, characters[String(character.number)], language);
    } catch (error) {
      toast(`抒情诗加载失败：${error.message}`, 3600);
    }
  });
  $$('.lyric-card__lang button').forEach((button) => {
    button.addEventListener('click', () => setLanguage(button.dataset.lang));
  });
  $('#songLangFilter')?.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-value]');
    if (!button) return;
    $$('#songLangFilter button').forEach((item) => item.classList.toggle('is-active', item === button));
    state.language = button.dataset.value;
    Storage.write('language', state.language);
    $$('.lyric-card__lang button').forEach((item) => item.classList.toggle('is-active', item.dataset.lang === state.language));
    renderSongsPage();
    const song = currentSong();
    if (song) applySong(song, { autoplay: audio.songPlaying, force: true });
  });
  $('#songSearch')?.addEventListener('input', renderSongResults);
  $('#btnOpenMemory')?.addEventListener('click', openSavedMemory);
  $('#btnMemoryContinue')?.addEventListener('click', () => {
    const character = state.characterById.get(state.memoryCharacterId);
    if (!character) return;
    resumeMemory(character);
  });
  $('#btnMemoryFirst')?.addEventListener('click', () => {
    const character = state.characterById.get(state.memoryCharacterId);
    if (character?.episodes?.length) openMemoryFor(character.id, character.episodes[0]);
  });
  $('#memorySearch')?.addEventListener('input', (event) => renderMemoryCharacters(event.target.value));

  $('#btnTapVoice')?.addEventListener('click', () => playTapVoice());
  const stageLyrics = $('#stageLyrics');
  const toggleLyrics = $('#btnToggleLyrics');
  if (stageLyrics && toggleLyrics) {
    bindLyricBrowse($('#lyricsScroll'), () => state.activeLyric);
    const compactStage = matchMedia('(max-width: 900px)');
    let userSelectedLyrics = false;
    const setLyricsVisible = (visible) => {
      stageLyrics.hidden = !visible;
      toggleLyrics.setAttribute('aria-pressed', String(visible));
      if (visible) requestAnimationFrame(() => highlightLyric($('#lyricsList'), state.activeLyric, { smooth: false, force: true }));
    };
    setLyricsVisible(!compactStage.matches);
    compactStage.addEventListener('change', (event) => {
      if (!userSelectedLyrics) setLyricsVisible(!event.matches);
    });
    toggleLyrics.addEventListener('click', () => {
      userSelectedLyrics = true;
      setLyricsVisible(stageLyrics.hidden);
    });
  }
  $('#btnStageExpand')?.addEventListener('click', () => toggleBare());
  $('#theatreFrame')?.addEventListener('dblclick', (event) => {
    if (!event.target.closest('button, a, [role=button], #stageActions, #stageLyrics, #castDrawer')) toggleBare();
  });
  bindStageWheel();
  bindStagePan();
  bindStageTap();
  bindStageChat();
  bindNeteasePage();
  bindGameSyncPanel();
  bindWindowControls();
  bindWallpaperControls();
  const petButton = $('#btnPet');
  petButton?.addEventListener('click', openPetWindow);
  if (window.anemone?.pet && petButton) {
    const setPetOpen = (open) => {
      petButton.classList.toggle('is-active', open);
      petButton.setAttribute('aria-label', open ? '显示桌宠窗口（已打开）' : '打开桌宠');
    };
    setPetOpen(window.anemone.pet.isOpen());
    window.anemone.pet.onState(setPetOpen);
  }
  $('#btnTopPet')?.addEventListener('click', openPetWindow);
  $('#btnDialogueSettings')?.addEventListener('click', () => {
    openSheet('dialogueSheet');
    stageChat?.openSettings();
  });
  // 主进程改了倍率（换屏幕、系统缩放变了）时刷新设置页上的数字。
  watchUiScale((report) => applyUiScaleReport(report));
  $('#btnSettings')?.addEventListener('click', openSettings);
  $('#sheetBackdrop')?.addEventListener('click', () => closeSheets());

  const settingsHost = $('#settingsPanelHost');
  if (settingsHost) {
    settingsPanel = mountSettingsPanel(settingsHost, {
      surface: 'embedded',
      toast: (text, ms) => toast(text, ms),
      voiceAvailableUs: () => voiceLangAvailable(state.voiceInfo, 'us'),
      version: () => window.anemone?.app?.version?.() || '',
      apply(key, value) {
        if (key === 'sfx') { state.sfx = value; sfx.setEnabled(value); }
        else if (key === 'scale') setScale(value);
        else if (key === 'fontScale') { state.fontScale = normalizeFontScale(value); applyFontScale(state.fontScale); }
        else if (key === 'autoMemory') { state.autoMemory = value; memoryTheater?.setAuto(value); }
        else if (key === 'lowMode') { state.low = value; applyLowMode(); }
        else if (key === 'memoryLang') state.memoryLang = value;
        else if (key === 'voiceLang') void setVoiceLanguage(value);
        else if (key === 'proactive') stageChat?.setProactive?.({ enabled: value });
        else if (key === 'characterMusicBound') {
          state.characterMusicBound = value;
          if (value) {
            const song = currentSong();
            if (song) void maybeFollowSongCharacter(song);
          } else {
            state.pendingFollowCharacter = '';
            state.followSuppressedSong = '';
          }
        } else if (key === 'presentationStop') state.presentationStop = value;
        else if (key === 'playbackFade') {
          state.playbackFade = value;
          audio?.setFadeEnabled(value);
        }
        else if (key === 'uiScaleMode') void setUiScaleMode(value);
        else if (key === 'uiScale') void setUiScalePercent(value);
        else if (key === 'lyricDisplay') applyLyricDisplay();
        else if (key === 'wallpaperFps') applyWallpaperFps();
        else if (key === 'wallpaperFullBleed') applyWallpaperState({});
        else if (key === 'wallpaperHideLyrics') applyWallpaperLyrics();
        else if (key === 'skipIntro') {
          toast(value ? '下次启动直接进入舞台。' : '下次启动会播开场。', 2200);
        }
      },
      action(name) {
        if (name === 'open-songs') routeTo('songs');
        else if (name === 'open-style') openStyleSheet();
        else if (name === 'dialogue-settings') {
          openSheet('dialogueSheet');
          stageChat?.openSettings();
        }
      },
    });
  }

  $('#archiveSearch')?.addEventListener('input', (event) => {
    state.archiveQuery = event.target.value;
    renderArchivePage();
  });
  $('#archiveFilter')?.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-value]');
    if (!button) return;
    state.archiveFilter = button.dataset.value;
    $$('#archiveFilter button').forEach((item) => item.classList.toggle('is-active', item === button));
    renderArchivePage();
  });
  $('#archiveSheet')?.addEventListener('click', (event) => {
    const close = event.target.closest('[data-close-sheet]');
    if (close) { closeSheets(); return; }
    const action = event.target.closest('[data-action]')?.dataset.action;
    const id = $('#archiveDetail')?.dataset.characterId;
    const character = id ? state.characterById.get(id) : null;
    if (action === 'stage' && character) {
      closeSheets();
      routeTo('stage');
      chooseCharacter(character.id, { autoplay: false });
      return;
    }
    if (action === 'memory' && character) {
      closeSheets();
      routeTo('memory');
      selectMemoryCharacter(character.id);
      openMemoryFor(character.id, character.episodes?.[0] || 1);
      return;
    }
    if (action === 'voice' && character) {
      closeSheets();
      routeTo('stage');
      chooseCharacter(character.id, { syncSong: false }).then(() => {
        if (stageActor?.character?.id === character.id && state.route === 'stage') playTapVoice(stageActor);
      });
      return;
    }
    if (action === 'persona' && character) {
      openSheet('personaSheet');
      personaStudio?.open(character.id);
      return;
    }
    const voiceButton = event.target.closest('[data-archive-voice]');
    if (voiceButton && character?.voices?.[Number(voiceButton.dataset.archiveVoice)]) {
      const index = Number(voiceButton.dataset.archiveVoice);
      audio.playVoice(
        normalizeAssetPath(mypageVoiceUrl(character.voices, index, state.voiceLang)),
        { duck: true },
      );
      toast(character.captions?.[index] || character.name, 3200);
      return;
    }
  });

  $('#btnRescan')?.addEventListener('click', async () => {
    const button = $('#btnRescan');
    if (button) { button.disabled = true; button.dataset.busy = '1'; }
    try {
      const scan = await fetchJson('/api/audit/scan', { method: 'POST' });
      const bootstrap = await fetchJson(`/api/bootstrap?refresh=1&t=${Date.now()}`);
      applyBootstrap(bootstrap, { preserveView: true });
      renderSyncPage();
      toast(scan.summary ? `核对完成 · ${scan.summary}` : '已重新扫描本地素材。', 3200);
    } catch (error) {
      toast(`重新核对失败：${error.message}`, 5000);
    } finally {
      if (button) { button.disabled = false; button.dataset.busy = '0'; }
    }
  });

  $('#memoryTheater')?.addEventListener('click', (event) => {
    if (event.target === $('#memoryTheater')) {} 
  });

  window.addEventListener('keydown', handleGlobalKey, false);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stageActor?.setActive(false);
      memoryTheater?.actor?.setActive(false);
    } else {
      stageActor?.setActive(state.route === 'stage');
      memoryTheater?.actor?.setActive(!$('#memoryTheater')?.hidden);
    }
  });
  $('#live2dHost')?.addEventListener('pointerdown', () => {
    audio?.ensureContext();
  }, { passive: true });

  window.addEventListener('storage', (event) => {
    if (event.key === 'anemone.petCommand') {
      try {
        const command = JSON.parse(event.newValue || '{}');
        if (command.type === 'character' && state.characterById.has(command.id)) {
          chooseCharacter(command.id, { autoplay: false, source: 'external' });
        }
      } catch { /* noop */ }
    }
  });

  // Lyrics editor hookups.
  editor.onError = (error) => toast(`歌词保存失败：${error.message}`, 4200);
  $('#lyricsSheet')?.addEventListener('close-request', () => closeSheets());
}

function handleGlobalKey(event) {
  if (event.code === 'F11') {
    event.preventDefault();
    if (!event.repeat) void toggleFullscreen();
    return;
  }
  if (event.target.id === 'mtSeek' && memoryTheater?.handleKey(event)) return;
  if (event.target.matches?.('input, textarea, select, [contenteditable="true"]')) return;
  if (memoryTheater?.handleKey(event)) return;
  if (event.code === 'Escape') {
    if ($$('.sheet').some((sheet) => !sheet.hidden)) { closeSheets(); return; }
    if (!$('#castDrawer')?.hidden) { closeCastDrawer(); return; }
    if (playerOpen()) { setPlayerOpen(false, { moveFocus: true }); return; }
    if (!$('#ledger')?.hidden) { $('#ledger').hidden = true; return; }
    if ($('#app').classList.contains('is-bare')) { toggleBare(false); return; }
  }
  if (event.code === 'KeyH' || event.code === 'KeyF') {
    event.preventDefault();
    toggleBare();
    return;
  }
  if (event.code === 'Space' && !event.target.closest?.('button, a, [role="button"]') && $('#memoryTheater')?.hidden) {
    if (!$$('.sheet').some((sheet) => !sheet.hidden)) {
      event.preventDefault();
      togglePlayback();
    }
  }
}

const PETAL_COLORS = [
  'rgba(209,151,157,.62)',
  'rgba(231,201,197,.7)',
  'rgba(174,49,56,.38)',
  'rgba(234,217,198,.62)',
  'rgba(180,193,196,.46)',
  'rgba(207,176,109,.34)',
  'rgba(247,238,224,.74)',
];
function makePetals(host, count, { foreground = false } = {}) {
  if (!host) return;
  host.innerHTML = '';
  for (let i = 0; i < count; i += 1) {
    const petal = document.createElement('span');
    const size = foreground ? 7 + Math.random() * 17 : 4 + Math.random() * 12;
    petal.className = 'petal';
    petal.style.setProperty('--x', `${-8 + Math.random() * 116}%`);
    petal.style.setProperty('--w', `${size.toFixed(1)}px`);
    petal.style.setProperty('--h', `${(size * (.62 + Math.random() * .55)).toFixed(1)}px`);
    petal.style.setProperty('--o', `${(foreground ? .18 + Math.random() * .32 : .16 + Math.random() * .3).toFixed(2)}`);
    // 模糊滤镜会让每个花瓣每帧重新光栅化，桌面壁纸层承受不起；壁纸模式下不加模糊。
    const blurPx = document.body.classList.contains('is-wallpaper')
      ? 0
      : (foreground ? Math.random() * 2.4 : Math.random() * 1.2);
    petal.style.setProperty('--blur', `${blurPx.toFixed(1)}px`);
    petal.style.setProperty('--dur', `${(22 + Math.random() * 28).toFixed(1)}s`);
    petal.style.setProperty('--delay', `${(-Math.random() * 44).toFixed(1)}s`);
    petal.style.setProperty('--rot', `${(Math.random() * 360).toFixed(0)}deg`);
    petal.style.setProperty('--dx', `${(-12 + Math.random() * 24).toFixed(1)}vw`);
    petal.style.setProperty('--sway', `${(-6 + Math.random() * 12).toFixed(1)}vw`);
    petal.style.setProperty('--petal-color', PETAL_COLORS[Math.floor(Math.random() * PETAL_COLORS.length)]);
    host.append(petal);
  }
}
function seedPetals(character = currentCharacter()) {
  const n = Number(character?.number || 2);
  // 桌面壁纸层每帧都要和图标层一起合成：花瓣（带模糊的持续动画）是这里最贵的一层，
  // 壁纸模式下只留一小部分，观感还在，合成成本降下来。
  const wallpaper = document.body.classList.contains('is-wallpaper');
  makePetals($('#worldPetals'), wallpaper ? 9 : 24);
  makePetals($('#stagePetals'), wallpaper ? 4 : 14, { foreground: true });
  const mtHost = $('#mtPetals');
  if (mtHost) makePetals(mtHost, 28, { foreground: true });
  document.documentElement.style.setProperty('--tone', `${(n % 5) + 1}`);
}

function attachThumbnailImages() {
  const thumb = thumbOf(currentCharacter());
  if ($('#playerThumb')) $('#playerThumb').src = thumb;
}

function setupStaticUi() {
  $$('.lyric-card__lang button').forEach((button) => button.classList.toggle('is-active', button.dataset.lang === state.language));
  $$('#songLangFilter button').forEach((button) => button.classList.toggle('is-active', button.dataset.value === state.language));
  $('#volume').value = String(state.volume);
  audio.setVolume(state.volume / 100);
  setScale(state.scale);
  applyLowMode();
  updatePlayButtons();
}

function applyBootstrap(bootstrap, { preserveView = false } = {}) {
  state.boot = bootstrap;
  state.audit = bootstrap.audit || null;
  state.assetAudit = bootstrap.audit || null;
  state.memory = bootstrap.memory || null;
  state.voiceInfo = bootstrap.voices || null;
  applyVoiceLangUi();
  state.localCharacters = (bootstrap.characters || []).map((character) => ({
    ...character,
    hasModel: true,
    thumb: normalizeAssetPath(character.thumb),
    voices: (character.voices || []).map(normalizeAssetPath),
    // 英配缺号时留空，播放端退回日配。
    voicesUs: (character.voicesUs || []).map((src) => (src ? normalizeAssetPath(src) : '')),
    art: normalizeAssetPath(character.art) || `/assets/memento/art/${character.id}.png`,
  }));
  state.characterById = new Map(state.localCharacters.map((character) => [character.id, character]));
  state.memoryCharacters = (bootstrap.memory?.characters || []).map((character) => ({
    ...character,
    name: character.name || character.id,
    thumb: normalizeAssetPath(character.thumb),
    art: character.hasModel ? (normalizeAssetPath(character.art) || `/assets/memento/art/${character.id}.png`) : '',
  }));
  mergeCharacters();
  const songManifest = bootstrap.songs?.songs || {};
  state.songs = Object.values(songManifest)
    .filter((song) => song && song.number != null)
    .sort((a, b) => Number(a.number) - Number(b.number));
  state.songByChar = new Map();
  state.songByNumber = new Map();
  for (const song of state.songs) {
    state.songByNumber.set(String(song.number), song);
    if (song.characterId && !state.songByChar.has(song.characterId)) state.songByChar.set(song.characterId, song);
  }
  if (lyricBook) {
    lyricBook.songs = songManifest;
    lyricBook.overrides = bootstrap.lyrics?.songs || lyricBook.overrides;
    lyricBook.cache.clear();
  }
  // 曲库变化时把歌单里已经不存在的编号清掉，再确认当前选中的歌单还在。
  if (state.playlists.length) {
    let changed = false;
    for (const playlist of state.playlists) {
      const before = playlist.songs.length;
      playlist.songs = playlist.songs.filter((number) => state.songByNumber.has(String(number)));
      if (playlist.songs.length !== before) changed = true;
    }
    if (changed) savePlaylists();
  }
  if (state.playlistId && !playlistById(state.playlistId)) {
    state.playlistId = '';
    Storage.write(PLAYLIST_ACTIVE_STORE, '');
  }
  if (state.playlistAdding && !playlistById(state.playlistAdding)) state.playlistAdding = '';
  state.assetAudit = bootstrap.audit;
  updateSyncPill();
  renderSyncPage();
  if (preserveView) {
    const char = state.characterById.get(state.characterId);
    if (char) {
      const song = state.songByChar.get(char.id);
      if (song) applySong(song, { autoplay: audio?.songPlaying });
      renderLedger(char);
      renderTheatreMeta(char);
      renderSongsPage();
      renderMemoryPage();
      renderArchivePage();
    }
  }
}

async function boot() {
  const mark = (name) => { try { performance.mark(name); } catch { /* 老内核没有 mark */ } };
  mark('anemone:boot-start');
  bootLog('正在展开 Addressables 记忆目录…', 12);
  let bootstrap;
  try {
    bootstrap = await fetchJson('/api/bootstrap');
  } catch (error) {
    bootLog(`无法读取本地资料库 · ${error.message}`, 100);
    return;
  }
  mark('anemone:bootstrap');
  bootLog('正在铺开纸页与金箔…', 34);
  state.boot = bootstrap;
  bootIntro.setVersion(bootstrap.app.version);
  state.audit = bootstrap.audit || null;
  state.assetAudit = bootstrap.audit || null;
  lyricBook = new LyricBook(bootstrap);
  initAudio();
  applyBootstrap(bootstrap);
  mark('anemone:applied');
  // Wallpaper state is needed before the first route; the stage effect layer
  // is initialized lazily when the stage is actually shown.
  stageFx = new StageFx();
  await initWallpaper();
  mark('anemone:stagefx');
  bootLog('正在整理 950 段回忆与声音…', 61);
  sfx.bind();
  setupStaticUi();
  $('#app').hidden = false;

  const storedCharacter = Storage.read('characterId', '');
  const defaultId = bootstrap.characters?.defaultCharacter || 'CHR_000002';
  const initial = state.characterById.has(storedCharacter) && state.characterById.get(storedCharacter)?.hasModel
    ? storedCharacter
    : state.characterById.has(defaultId)
      ? defaultId
      : state.localCharacters[0]?.id;
  const initialSong = songForCharacter(initial);
  state.characterId = initial;
  state.songId = initialSong ? String(initialSong.number) : '';
  state.memoryCharacterId = Storage.read('memoryCharacterId', initial);
  if (!state.characterById.has(state.memoryCharacterId)) state.memoryCharacterId = state.memoryCharacters[0]?.id || initial;

  editor = new LyricsEditor({
    root: $('#lyricsSheet'),
    getSong: (songId) => state.songByNumber.get(String(songId)),
    onSave: async (songId, language, lines) => {
      const key = String(songId);
      const resulting = await lyricBook.save(key, language, lines);
      if (isOnlineLyricKey(key)) {
        if (onlinePlayback && onlineLyricKey(onlinePlayback.track) === key) {
          updateOnlineLyricButton();
          paintOnlineLyrics(linesWithOverride(key, state.onlineBaseLines));
        }
        toast('在线歌词已保存到本地。', 2400);
      } else if (key.startsWith('lm-')) {
        if (localPlayback && localLyricKey(localPlayback.track.id) === key) {
          renderLocalLyrics();
          updateLocalPlayerUi(localPlayback.track);
        }
        toast('本地曲目歌词已保存。', 2400);
      } else {
        if (key === state.songId && language === state.language) renderLyricsIntoPanel({ scrollTop: false });
        toast('歌词已保存到本地。', 2200);
      }
      return resulting;
    },
    onReset: async (songId, language) => {
      const key = String(songId);
      const resulting = await lyricBook.reset(key, language);
      if (isOnlineLyricKey(key)) {
        const base = state.onlineBaseLines.map((line) => ({ time: line.time, text: line.text }));
        if (onlinePlayback && onlineLyricKey(onlinePlayback.track) === key) {
          updateOnlineLyricButton();
          paintOnlineLyrics(state.onlineBaseLines);
        }
        toast('已恢复官方在线歌词。', 2400);
        return base;
      }
      if (key.startsWith('lm-')) {
        if (localPlayback && localLyricKey(localPlayback.track.id) === key) {
          renderLocalLyrics();
          updateLocalPlayerUi(localPlayback.track);
        }
        toast('已清除本地曲目的歌词修改。', 2400);
        return [];
      }
      if (key === state.songId && language === state.language) renderLyricsIntoPanel({ scrollTop: false });
      toast('歌词已恢复为官方版本。', 2200);
      return resulting;
    },
    onError: (error) => toast(`歌词操作失败：${error?.message || error}`, 4200),
  });
  personaStudio = bindPersonaStudio({
    getCharacter: () => currentCharacter(),
    toast: (text, ms) => toast(text, ms),
    onSaved: (characterId) => {
      // 设定改完后，桌宠与档案页都应该读到新版本。
      state.personaCache.delete(characterId);
      stageChat?.characterChanged?.();
      if (state.characterId === characterId) {
        const character = state.characterById.get(characterId);
        if (character && stageActor?.character?.id === characterId) {
          stageActor.character = { ...character };
        }
      }
    },
  });

  memoryTheater = new MemoryTheater({
    audio,
    getMemoryLang: () => state.memoryLang,
    getVoiceLang: () => state.voiceLang,
    getScale: () => state.scale,
    getVolume: () => state.volume / 100,
    onOpen: () => {
      clearStageSpeech();
      closeStageWheel();
      setPlayerOpen(false);
      closeSheets();
      stageChat?.closeChat();
      if (stageActor) stageActor.setActive(false);
      stageFx?.setActive(false);
      memoryTheater?.setAuto(state.autoMemory);
    },
    onClose: () => {
      stageActor?.setActive(state.route === 'stage');
      stageFx?.setActive(state.route === 'stage');
      renderMemoryPage();
      updateLedgerChapters(currentCharacter());
    },
    onProgress: (progress) => {
      if (!memoryTheater?.chapter) return;
      const { character, episode, index } = memoryTheater;
      state.memoryPosition = {
        cid: character.id,
        episode,
        beat: progress.beat ?? index,
        done: Boolean(progress.done),
        at: new Date().toISOString(),
      };
      Storage.write('memoryPosition', state.memoryPosition);
      if (progress.done) markRead(character.id, episode);
    },
  });
  memoryActor = memoryTheater.actor;
  bindEvents();
  // Each page renders on first navigation; boot only paints the active route.
  renderLedger(currentCharacter());
  // 角色档案与其它首屏渲染可以并行：档案只影响对话栏的称呼，不影响舞台。
  const personaPromise = loadPersona(currentCharacter());
  renderLyricsIntoPanel({ scrollTop: true });
  const initialWithSong = initialSong || state.songs[0];
  if (initialWithSong) applySong(initialWithSong, { autoplay: false, force: true });
  updatePlayerUi(initialWithSong, initialWithSong ? characterForSong(initialWithSong) : currentCharacter());
  updateSyncPill();
  updateTimeDisplay();
  const initialRoute = (location.hash || '').replace('#', '') || Storage.read('route', 'stage');
  routeTo(initialRoute, { push: false });
  bootLog('正在落款…', 86);

  // Live2D is only needed when the stage is actually on screen. On the songs
  // page it is loaded on the first visit instead of delaying the boot screen.
  const needsStage = state.route === 'stage' || document.body.classList.contains('is-wallpaper');
  if (needsStage) await ensureStageFx();
  await chooseCharacter(initial, {
    autoplay: false, syncSong: false, source: 'init', loadActor: needsStage,
  });
  mark('anemone:actor-ready');
  // 角色画好之后才让主进程把窗口挂进壁纸层：不和首帧加载抢资源。
  window.anemone?.wallpaper?.ready?.();
  void personaPromise;
  const playPetSong = ({ number, language } = {}) => {
    const song = state.songByNumber.get(String(number));
    if (!song || !['ja', 'en'].includes(language)) return;
    if (songLanguageAvailable(song, language)) state.language = language;
    routeTo('stage');
    playSongEntry(song);
  };
  window.anemone?.pet?.onSong?.(playPetSong);
  window.addEventListener('storage', (event) => {
    if (event.key !== 'anemone.petSong' || !event.newValue) return;
    try { playPetSong(JSON.parse(event.newValue)); } catch { /* invalid storage event */ }
  });
  bootLog('一切就绪', 100);
  // 完整看过一次之后，下次只放一秒钟片头。
  if (!introSeen) Storage.write('introSeen', true);
  bootFinished = true;
  bootIntro.done();
  // 语音开着的用户：开场结束后在后台把 v5 引擎拉起来，并顺手合成一句丢掉。
  // 模型加载 + CUDA graph 捕获是一次性的十几秒成本，摊在这里，第一条回复就不用等。
  if (stageChatVoiceEnabled()) {
    setTimeout(() => {
      const headers = { 'X-Anemone-Pet': '1', 'Content-Type': 'application/json' };
      fetch('/api/pet/warm-voice', { method: 'POST', headers, body: '{}' })
        .then(() => fetch('/api/pet/speak', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            characterId: currentCharacter()?.id, text: 'こんにちは。', mood: 'neutral',
          }),
        }))
        .then((response) => response.body?.cancel?.())
        .catch(() => {});
    }, 6000);
  }
}

// Small, read-only diagnostics surface for local QA / CDP checks.
window.__anemone = {
  state,
  routeTo,
  chooseCharacter,
  setFontScale,
  setUiScaleMode,
  setUiScalePercent,
  openMemoryFor,
  playSongEntry,
  queuePlayNext,
  openArchiveDetail,
  playLocalTrack,
  playOnlineTrack,
  openLocalMedia,
  get actor() { return stageActor; },
  get stageFx() { return stageFx; },
  get audio() { return audio; },
  get memoryTheater() { return memoryTheater; },
  get stageChat() { return stageChat; },
  get netease() { return neteasePage; },
  get onlineTrack() { return onlinePlayback?.track || null; },
  get localTrack() { return localPlayback?.track || null; },
  get localTracks() { return localTracks.slice(); },
  get localMedia() { return LocalMedia; },
  get lyricBook() { return lyricBook; },
  get editor() { return editor; },
};

boot().catch((error) => {
  console.error(error);
  bootLog('启动失败', 100);
  const log = $('#bootLog');
  if (log) log.textContent = `启动失败：${error.message}`;
});
