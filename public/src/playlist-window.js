import { applyFontScale, readFontScale } from './font-scale.js';
import { Storage, esc, fetchJson, fmtTime } from './util.js';

const $ = (selector) => document.querySelector(selector);

applyFontScale(readFontScale());

let songs = [];
let songByNumber = new Map();
let characters = new Map();
let playlists = [];
let selectedPlaylistId = '';
let playback = { songId: '', onlineId: '', playing: false, language: Storage.read('language', 'ja') === 'en' ? 'en' : 'ja' };
let menuNumber = '';

/* ── 在线歌单（网易云 / QQ 音乐） ──────────────────────────────────────
 * 壁纸模式的歌单窗口以前只有本地角色曲与自建歌单，联网账号里的歌单在这边
 * 根本看不到。这里把两家的歌单也列出来，点进去列出曲目，播放则交给主窗口
 * （真正的播放器在那边，窗口只负责选曲）。
 */
const ONLINE_PLATFORMS = [
  { id: 'netease', label: '网易云', api: '/api/netease' },
  { id: 'qq', label: 'QQ 音乐', api: '/api/qq' },
];
const onlineState = {
  netease: { status: 'idle', me: null, playlists: [], albums: [], tracks: new Map(), error: '' },
  qq: { status: 'idle', me: null, playlists: [], albums: [], tracks: new Map(), error: '' },
};
/** 当前选中的来源：{ kind: 'local'|'netease'|'qq', type: 'playlist'|'album', id }。 */
let selection = { kind: 'local', type: 'playlist', id: '' };

/** 在线曲目的缓存键：同名 id 在歌单和专辑里可能撞车，用 type 区分。 */
const trackKey = (type, id) => `${type}:${id}`;

const normalizeAssetPath = (value) => {
  const text = String(value || '');
  if (!text) return '';
  if (/^(?:https?:|data:|\/)/i.test(text)) return text;
  return `/assets/memento/${text.replace(/^\.\//, '')}`;
};

const readPlaylists = () => {
  const raw = Storage.read('customPlaylists', []);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const id = String(item.id || '').trim();
      const name = String(item.name || '').trim().slice(0, 40);
      if (!id || !name) return null;
      const numbers = [...new Set((Array.isArray(item.songs) ? item.songs : [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0))];
      // 主窗口把歌单升级成了条目模型（char:x / local:y）；这里保持兼容：
      // 有 items 就用条目顺序，没有就用旧的 songs 编号。
      const items = Array.isArray(item.items) ? item.items.map(String).filter(Boolean) : [];
      return { id, name, songs: numbers, items };
    })
    .filter(Boolean);
};

const currentPlaylist = () => playlists.find((playlist) => playlist.id === selectedPlaylistId) || null;

const currentOnline = () => (selection.kind === 'local' ? null : onlineState[selection.kind] || null);

const currentOnlineList = () => {
  const state = currentOnline();
  if (!state) return [];
  return selection.type === 'album' ? (state.albums || []) : (state.playlists || []);
};

const currentOnlinePlaylist = () => currentOnlineList()
  .find((item) => String(item.id) === String(selection.id)) || null;

const currentOnlineIsAlbum = () => selection.kind !== 'local' && selection.type === 'album';

function currentSongs() {
  if (selection.kind !== 'local') {
    const state = currentOnline();
    return state ? (state.tracks.get(trackKey(selection.type, selection.id)) || []) : [];
  }
  const playlist = currentPlaylist();
  if (!playlist) return songs;
  return playlistSongsOf(playlist);
}

/**
 * 歌单里的角色曲，按歌单顺序。
 * 本地曲目（local:*）在这个窗口里没有 blob，只能交给主窗口播；这里先跳过，
 * 但计数用 rawEntryCount 单独报，免得"38 首"跟列表长度对不上。
 */
function playlistSongsOf(playlist) {
  const tokens = playlist.items?.length
    ? playlist.items
    : playlist.songs.map((number) => `char:${number}`);
  return tokens
    .filter((token) => String(token).startsWith('char:'))
    .map((token) => songByNumber.get(String(token).slice(5)))
    .filter(Boolean);
}

/** 歌单条目总数（含本地曲目），侧栏与头部都用它。 */
const playlistEntryCount = (playlist) => (playlist?.items?.length || playlist?.songs?.length || 0);

const titleOf = (song) => song?.title?.[playback.language] || song?.title?.ja || song?.title?.en || 'Untitled Echo';
const artistOf = (song) => song?.artist?.[playback.language] || song?.artist?.ja || song?.artist?.en || 'MementoMori';
const characterOf = (song) => characters.get(song?.characterId) || null;

function thumbOf(song) {
  const character = characterOf(song);
  return normalizeAssetPath(character?.thumb) || normalizeAssetPath(character?.art);
}

/**
 * 把一首歌统一成渲染用的形状。
 * 本机角色曲和在线曲目字段完全不同，这里收成 { key, title, artist, sub, cover, duration }。
 */
function trackModel(item) {
  if (selection.kind !== 'local') {
    return {
      key: String(item.id || ''),
      title: String(item.title || '未知曲目'),
      artist: String(item.artist || ''),
      sub: String(item.album || ''),
      cover: String(item.cover || ''),
      duration: Number(item.duration) || 0,
    };
  }
  const character = characterOf(item);
  return {
    key: String(item.number),
    title: titleOf(item),
    artist: artistOf(item),
    sub: String(character?.name || item.characterId || ''),
    cover: thumbOf(item),
    duration: Number(item.duration) || 0,
  };
}

/**
 * 侧栏一行。
 * cover 有图就显示缩略图（网易云 / QQ 回来的封面），否则退回符号占位。
 */
function railRowHtml({ kind, type, id, name, count, cover, note, sub }) {
  const active = selection.kind === kind
    && selection.type === type
    && String(selection.id) === String(id);
  const thumb = cover
    ? `<img src="${esc(cover)}" alt="" loading="lazy" draggable="false">`
    : `<span class="rail-row__glyph" aria-hidden="true">${note}</span>`;
  const meta = sub || `${count} 首`;
  return `
    <button type="button" class="rail-row${active ? ' is-active' : ''}" data-kind="${esc(kind)}" data-type="${esc(type)}" data-playlist="${esc(id)}" role="listitem">
      <span class="rail-row__cover">${thumb}</span>
      <span class="rail-row__copy"><strong>${esc(name)}</strong><small>${esc(meta)}</small></span>
    </button>
  `;
}

function renderRail() {
  const host = $('#playlistRail');
  if (!host) return;
  const groupHead = (text) => `<p class="rail-group" role="presentation">${esc(text)}</p>`;

  const parts = [groupHead('本机曲库')];
  parts.push(railRowHtml({
    kind: 'local',
    type: 'playlist',
    id: '',
    name: '全部角色曲',
    count: songs.length,
    cover: '',
    note: '♪',
  }));
  for (const playlist of playlists) {
    parts.push(railRowHtml({
      kind: 'local',
      type: 'playlist',
      id: playlist.id,
      name: playlist.name,
      count: playlistEntryCount(playlist),
      cover: '',
      note: '♪',
    }));
  }

  // 侧栏条目总数（右上角那个数字）：本机 + 在线歌单 + 在线专辑。
  let totalItems = 1 + playlists.length;

  for (const platform of ONLINE_PLATFORMS) {
    const state = onlineState[platform.id];
    const connected = state.status === 'ready' && Boolean(state.me);
    if (!connected && state.status !== 'error') continue; // 没登录就不占位置
    if (state.status === 'error') {
      parts.push(groupHead(`${platform.label}（未连接）`));
      parts.push(`<p class="rail-empty">${esc(state.error || '读取失败')}</p>`);
      continue;
    }

    const lists = state.playlists || [];
    const albums = state.albums || [];
    parts.push(groupHead(platform.label));
    if (!lists.length && !albums.length) {
      parts.push('<p class="rail-empty">这个账号还没有歌单</p>');
      continue;
    }
    for (const item of lists) {
      parts.push(railRowHtml({
        kind: platform.id,
        type: 'playlist',
        id: item.id,
        name: item.name || '未命名歌单',
        count: item.count || 0,
        cover: item.cover || '',
        note: '♪',
      }));
    }
    if (albums.length) {
      parts.push(groupHead(`${platform.label} · 专辑`));
      for (const album of albums) {
        parts.push(railRowHtml({
          kind: platform.id,
          type: 'album',
          id: album.id,
          name: album.name || '未命名专辑',
          count: album.trackCount || 0,
          cover: album.cover || '',
          note: '◎',
          sub: [album.artist, `${album.trackCount || 0} 首`].filter(Boolean).join(' · '),
        }));
      }
    }
    totalItems += lists.length + albums.length;
  }

  const countNode = $('#playlistCount');
  if (countNode) countNode.textContent = String(totalItems);
  host.innerHTML = parts.join('');
}

function renderHead(list) {
  const eyebrow = $('#playlistEyebrow');
  const titleNode = $('#playlistTitle');
  const metaNode = $('#playlistMeta');

  if (selection.kind !== 'local') {
    const platform = ONLINE_PLATFORMS.find((item) => item.id === selection.kind);
    const playlist = currentOnlinePlaylist();
    const state = currentOnline();
    const isAlbum = selection.type === 'album';
    if (eyebrow) {
      eyebrow.textContent = `${platform?.label || '在线'}${isAlbum ? ' · 专辑' : ''}`.toUpperCase();
    }
    if (titleNode) titleNode.textContent = playlist?.name || platform?.label || '在线歌单';
    const total = list.reduce((sum, item) => sum + (Number(item.duration) || 0), 0);
    if (metaNode) {
      const who = isAlbum ? (playlist?.artist || '') : (state?.me?.nickname || '');
      metaNode.textContent = list.length
        ? [ `${list.length} 首`, who, platform?.label || '', fmtTime(total) ].filter(Boolean).join(' · ')
        : (state?.status === 'loading' ? '正在读取…' : '暂无歌曲');
    }
    const playAll = $('#btnPlayAll');
    if (playAll) playAll.disabled = !list.length;
    return;
  }

  const playlist = currentPlaylist();
  const singers = new Set(list.map((song) => song.characterId)).size;
  const total = list.reduce((sum, song) => sum + (Number(song.duration) || 0), 0);
  if (eyebrow) eyebrow.textContent = playlist ? 'CUSTOM PLAYLIST' : 'ALL TRACKS';
  if (titleNode) titleNode.textContent = playlist ? playlist.name : '全部角色曲';
  if (metaNode) {
    metaNode.textContent = list.length
      ? `${list.length} 首 · ${singers} 位演唱者 · ${fmtTime(total)}`
      : '暂无歌曲';
  }
  const playAll = $('#btnPlayAll');
  if (playAll) playAll.disabled = !list.length;
}

function renderSongs() {
  const host = $('#playlistSongs');
  if (!host) return;
  const list = currentSongs();
  renderHead(list);
  if (!list.length) {
    const empty = selection.kind !== 'local'
      ? (currentOnline()?.status === 'loading' ? '正在读取歌单…' : '这张歌单还没有歌曲。')
      : (currentPlaylist() ? '这张歌单还没有歌曲。' : '曲库还在载入。');
    host.innerHTML = `<p class="playlist-window__empty">${empty}</p>`;
    return;
  }
  host.innerHTML = list.map((item, index) => {
    const model = trackModel(item);
    const active = selection.kind === 'local'
      ? String(item.number) === String(playback.songId)
      : item.id === playback.onlineId;
    const cover = model.cover
      ? `<img src="${esc(model.cover)}" alt="" loading="lazy" draggable="false">`
      : '<span aria-hidden="true">♪</span>';
    return `
      <button type="button" class="track-row${active ? ' is-active' : ''}" data-song="${esc(model.key)}" data-index="${index}" role="listitem" aria-label="播放 ${esc(model.title)}">
        <span class="track-row__index">${String(index + 1).padStart(2, '0')}</span>
        <span class="track-row__cover">${cover}</span>
        <span class="track-row__copy">
          <strong>${esc(model.title)}</strong>
          <small>${esc([model.artist, model.sub].filter(Boolean).join(' · '))}</small>
        </span>
        <span class="track-row__time">${fmtTime(model.duration)}</span>
      </button>
    `;
  }).join('');
}

function render() {
  renderRail();
  renderSongs();
}

function selectPlaylist(kind, id, type = 'playlist') {
  if (kind === 'local') {
    selectedPlaylistId = id && playlists.some((playlist) => playlist.id === id) ? id : '';
    selection = { kind: 'local', type: 'playlist', id: selectedPlaylistId };
  } else {
    selection = { kind, type: type === 'album' ? 'album' : 'playlist', id: String(id || '') };
    selectedPlaylistId = '';
  }
  closeMenu();
  render();
  if (kind !== 'local') void loadOnlineTracks(kind, selection.id, selection.type);
}

function command(message) {
  window.anemone?.playlistWindow?.command?.(message);
}

function play(key) {
  if (selection.kind === 'local') {
    if (!songByNumber.has(String(key))) return;
    playback.songId = String(key);
    command({ type: 'play', number: Number(key), playlistId: selectedPlaylistId });
    renderSongs();
    return;
  }
  const list = currentSongs();
  const track = list.find((item) => String(item.id) === String(key));
  if (!track) return;
  const platform = selection.kind;
  const playlist = currentOnlinePlaylist();
  const queue = list.map((item) => ({
    id: String(item.id),
    title: item.title,
    artist: item.artist,
    cover: item.cover,
    source: platform,
  }));
  playback.onlineId = String(track.id);
  command({
    type: 'play-online',
    platform,
    track: {
      id: String(track.id),
      title: track.title,
      artist: track.artist,
      cover: track.cover,
      source: platform,
    },
    queue,
    sourceName: playlist?.name || (platform === 'qq' ? 'QQ 音乐' : '网易云'),
  });
  renderSongs();
}

function ensureMenu() {
  const menu = $('#playlistMenu');
  if (!menu) return null;
  if (!menu.dataset.bound) {
    menu.dataset.bound = '1';
    menu.addEventListener('click', (event) => {
      const button = event.target.closest('[data-menu]');
      if (!button) return;
      const action = button.dataset.menu;
      const key = menuNumber;
      closeMenu();
      if (action === 'play') play(key);
      else if (action === 'next') {
        if (selection.kind === 'local') command({ type: 'next', number: Number(key) });
        else {
          const track = currentSongs().find((item) => String(item.id) === String(key));
          if (track) {
            command({
              type: 'play-next-online',
              platform: selection.kind,
              track: {
                id: String(track.id),
                title: track.title,
                artist: track.artist,
                cover: track.cover,
                source: selection.kind,
              },
            });
          }
        }
      }
    });
  }
  return menu;
}

function openMenu(event, key) {
  const menu = ensureMenu();
  if (!menu) return;
  menuNumber = String(key);
  menu.innerHTML = `
    <button type="button" data-menu="play" role="menuitem">播放</button>
    <button type="button" data-menu="next" role="menuitem">下一首播放</button>
  `;
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const x = Math.min(Math.max(8, event.clientX), window.innerWidth - rect.width - 8);
  const y = Math.min(Math.max(8, event.clientY), window.innerHeight - rect.height - 8);
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
}

function closeMenu() {
  const menu = $('#playlistMenu');
  if (menu) menu.hidden = true;
}

function bindEvents() {
  $('#btnPlaylistClose')?.addEventListener('click', () => window.anemone?.playlistWindow?.close?.());
  $('#playlistRail')?.addEventListener('click', (event) => {
    const row = event.target.closest('[data-playlist]');
    if (row) selectPlaylist(row.dataset.kind || 'local', row.dataset.playlist || '', row.dataset.type || 'playlist');
  });
  const host = $('#playlistSongs');
  host?.addEventListener('click', (event) => {
    const row = event.target.closest('[data-song]');
    if (row) play(row.dataset.song);
  });
  host?.addEventListener('contextmenu', (event) => {
    const row = event.target.closest('[data-song]');
    if (!row) return;
    event.preventDefault();
    openMenu(event, row.dataset.song);
  });
  $('#btnPlayAll')?.addEventListener('click', () => {
    const list = currentSongs();
    const first = list[0];
    if (!first) return;
    if (selection.kind === 'local') {
      playback.songId = String(first.number);
      command({ type: 'play-all', number: Number(first.number), playlistId: selectedPlaylistId });
      renderSongs();
      return;
    }
    // 在线歌单：整张做成播放队列交给主窗口。
    const platform = selection.kind;
    const playlist = currentOnlinePlaylist();
    const queue = list.map((item) => ({
      id: String(item.id),
      title: item.title,
      artist: item.artist,
      cover: item.cover,
      source: platform,
    }));
    playback.onlineId = String(first.id);
    command({
      type: 'play-online',
      platform,
      track: queue[0],
      queue,
      sourceName: playlist?.name || (platform === 'qq' ? 'QQ 音乐' : '网易云'),
    });
    renderSongs();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!event.target.closest?.('#playlistMenu')) closeMenu();
  }, true);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!$('#playlistMenu')?.hidden) closeMenu();
      else window.anemone?.playlistWindow?.close?.();
    }
  });
  window.addEventListener('scroll', closeMenu, true);
  window.addEventListener('resize', closeMenu);
  window.addEventListener('storage', (event) => {
    if (event.key === 'anemone.customPlaylists') {
      playlists = readPlaylists();
      if (selectedPlaylistId && !currentPlaylist()) selectedPlaylistId = '';
      render();
    } else if (event.key === 'anemone.language') {
      playback.language = Storage.read('language', 'ja') === 'en' ? 'en' : 'ja';
      renderSongs();
    }
  });
}

function applyState(state = {}) {
  const nextLanguage = state.language === 'en' ? 'en' : 'ja';
  const languageChanged = nextLanguage !== playback.language;
  const nextSong = state.songId == null ? '' : String(state.songId);
  const songChanged = nextSong !== String(playback.songId);
  const nextOnline = state.onlineTrackId == null ? '' : String(state.onlineTrackId);
  const onlineChanged = nextOnline !== String(playback.onlineId);
  playback = {
    songId: nextSong,
    onlineId: nextOnline,
    playing: Boolean(state.playing),
    language: nextLanguage,
  };
  if (languageChanged || songChanged || onlineChanged) renderSongs();
}

/* ── 在线歌单加载 ─────────────────────────────────────────────────── */

/** 读一次某平台的账号状态、歌单列表与收藏专辑。没登录就安静跳过，不报错。 */
async function loadOnlinePlaylists(platform) {
  const state = onlineState[platform.id];
  state.status = 'loading';
  state.error = '';
  try {
    const status = await fetchJson(`${platform.api}/status`).catch(() => null);
    const bound = Boolean(status?.bound || status?.loggedIn || status?.me);
    if (!bound) {
      state.status = 'idle';
      state.me = null;
      state.playlists = [];
      state.albums = [];
      return;
    }
    state.me = status?.me || { nickname: platform.label };
    const data = await fetchJson(`${platform.api}/playlists`);
    const rows = Array.isArray(data?.playlists) ? data.playlists : [];
    state.playlists = rows.map((item) => ({
      id: String(item.id ?? item.dissid ?? item.dirid ?? ''),
      name: String(item.name ?? item.title ?? '未命名歌单'),
      count: Number(item.count ?? item.trackCount ?? item.songCount ?? 0) || 0,
      cover: String(item.cover ?? item.coverUrl ?? item.picUrl ?? ''),
    })).filter((item) => item.id);
    // 收藏的专辑单独一路：失败不影响歌单显示。
    const albumData = await fetchJson(`${platform.api}/albums`).catch(() => null);
    const albumRows = Array.isArray(albumData?.albums) ? albumData.albums : [];
    state.albums = albumRows.map((item) => ({
      id: String(item.id ?? item.mid ?? item.albummid ?? ''),
      name: String(item.name ?? item.albumname ?? '未命名专辑'),
      artist: String(item.artist ?? item.singername ?? ''),
      trackCount: Number(item.trackCount ?? item.trackcount ?? item.songnum ?? 0) || 0,
      cover: String(item.cover ?? item.pic ?? item.picUrl ?? ''),
    })).filter((item) => item.id);
    state.status = 'ready';
  } catch (error) {
    state.status = 'error';
    state.error = String(error?.message || error || '读取失败');
  }
}

/** 选中在线歌单 / 专辑时把曲目拉下来（每个只拉一次）。 */
async function loadOnlineTracks(platformId, playlistId, type = 'playlist') {
  const state = onlineState[platformId];
  if (!state || !playlistId) return;
  const key = trackKey(type, playlistId);
  if (state.tracks.has(key)) {
    renderSongs();
    return;
  }
  state.status = state.status === 'ready' ? 'loading' : state.status;
  renderSongs();
  const route = type === 'album' ? 'album' : 'playlist';
  try {
    const data = await fetchJson(`/api/${platformId}/${route}?id=${encodeURIComponent(playlistId)}`);
    const rows = Array.isArray(data?.tracks)
      ? data.tracks
      : Array.isArray(data?.collection?.tracks)
        ? data.collection.tracks
        : [];
    // 两个平台的曲目字段不同，统一成 { id,title,artist,album,cover,duration }。
    const tracks = rows.map((item) => ({
      id: String(item.id ?? item.mid ?? ''),
      title: String(item.title ?? item.name ?? '未知曲目'),
      artist: String(item.artist ?? ''),
      album: String(item.album ?? ''),
      cover: String(item.cover ?? ''),
      duration: Number(item.duration) || 0,
      source: platformId,
    })).filter((item) => item.id);
    state.tracks.set(key, tracks);
    if (state.status === 'loading') state.status = 'ready';
  } catch (error) {
    state.status = 'ready';
    state.error = String(error?.message || error);
  }
  renderSongs();
}

async function loadOnline() {
  await Promise.all(ONLINE_PLATFORMS.map((platform) => loadOnlinePlaylists(platform)));
  renderRail();
}

async function load() {
  playlists = readPlaylists();
  render();
  try {
    const bootstrap = await fetchJson('/api/bootstrap');
    characters = new Map((bootstrap.characters || []).map((character) => [character.id, character]));
    const manifest = bootstrap.songs?.songs || {};
    songs = Object.values(manifest)
      .filter((song) => song && song.number != null)
      .sort((a, b) => Number(a.number) - Number(b.number));
    songByNumber = new Map(songs.map((song) => [String(song.number), song]));
  } catch {
    songs = [];
    songByNumber = new Map();
  }
  if (selectedPlaylistId && !currentPlaylist()) selectedPlaylistId = '';
  render();
  // 在线歌单独立加载：慢/没登录都不能挡住本地曲库先出来。
  void loadOnline();
}

bindEvents();
void load();

window.anemone?.playlistWindow?.onState?.((state) => applyState(state || {}));
window.anemone?.playlistWindow?.onVisibility?.((visible) => {
  if (!visible) return;
  playlists = readPlaylists();
  if (selectedPlaylistId && !currentPlaylist()) selectedPlaylistId = '';
  render();
});
