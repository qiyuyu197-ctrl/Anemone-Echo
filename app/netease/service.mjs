/**
 * NetEase Cloud Music bridge for Anemone Echo.
 * ---------------------------------------------------------------
 * The protocol/encryption lives in ./eapi.mjs, the QR / account / personal-data
 * layer is adapted from LUCKY KOI's server-lib/netease-login.mjs (same local
 * user, no Auth0 gate), and this file exposes the small HTTP surface the
 * "歌单" page needs:
 *
 *   GET  /api/netease/status
 *   GET  /api/netease/qr
 *   GET  /api/netease/qr/check?key=&state=
 *   POST /api/netease/cookie       { cookie }
 *   POST /api/netease/logout
 *   GET  /api/netease/refresh
 *   GET  /api/netease/playlists
 *   GET  /api/netease/playlist?id=&limit=
 *   GET  /api/netease/track-info?id=
 *   GET  /api/netease/audio?id=          (Range passthrough)
 *   GET  /api/netease/cover?url=
 *
 * Playback is still resolved per request; nothing is downloaded or indexed.
 * The login cookie is encrypted at rest by netease-login.mjs.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  bindByCookie,
  canUseNeteaseLogin,
  checkQrLogin,
  clearBinding,
  fetchProfile,
  fetchPlaylistWithLogin,
  identityFor,
  fetchAlbumWithLogin,
  listMyAlbums,
  listMyPlaylists,
  neteaseLoginConfig,
  publicBinding,
  readBinding,
  resolveTrackAudio,
  searchSongs,
  shapeSong,
  startQrLogin,
  writeBinding,
} from './login.mjs';

const LOGIN_SUB = 'anemone-local';
const DEFAULT_LEVEL = 'exhigh';
const NETEASE_ORIGIN = 'https://music.163.com';
const UPSTREAM_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Referer: `${NETEASE_ORIGIN}/`,
  Accept: '*/*',
};
const COVER_HOSTS = [/(^|\.)music\.126\.net$/i, /(^|\.)126\.net$/i, /(^|\.)163\.com$/i];
const AUDIO_HOSTS = [/(^|\.)music\.126\.net$/i, /(^|\.)126\.net$/i, /(^|\.)163\.com$/i, /(^|\.)163cn\.tv$/i];
const SAFE_STORE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function fail(error, fallback = 502) {
  const code = Number(error?.code) || 0;
  const status = code === 301 ? 401 : (Number(error?.status) >= 400 ? Number(error.status) : fallback);
  const message = code === 301
    ? `网易云登录已失效，请重新连接：${String(error?.message || error)}`
    : String(error?.message || error || '网易云请求失败');
  return json(status, { ok: false, code: code || undefined, error: message.slice(0, 400) });
}

async function bodyJson(request, limit = 64 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request.body || []) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('请求内容过大'), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** File-backed store expected by netease-login.mjs. */
function createFileStore(dataDir) {
  const root = path.join(dataDir);
  const fileFor = (collection, id) => path.join(root, String(collection), `${id}.json`);
  const check = (collection, id) => {
    if (!SAFE_STORE_ID.test(String(collection)) || !SAFE_STORE_ID.test(String(id))) {
      throw Object.assign(new Error('非法的 NetEase 存储键'), { status: 400 });
    }
  };
  return {
    async readItem(collection, id) {
      check(collection, id);
      try {
        return JSON.parse(await fs.readFile(fileFor(collection, id), 'utf8'));
      } catch {
        return null;
      }
    },
    async writeItem(collection, id, value) {
      check(collection, id);
      const file = fileFor(collection, id);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.tmp`;
      await fs.writeFile(temp, JSON.stringify(value, null, 2), 'utf8');
      await fs.rename(temp, file);
      return `${collection}/${id}.json`;
    },
    async removeItem(collection, id) {
      check(collection, id);
      try { await fs.unlink(fileFor(collection, id)); } catch { /* already gone */ }
    },
  };
}

function shapeTrack(song) {
  const shaped = shapeSong(song);
  return {
    provider: 'netease',
    id: String(shaped.id || ''),
    title: String(shaped.name || '未命名'),
    artist: String(shaped.artist || ''),
    album: String(shaped.album || ''),
    cover: String(shaped.cover || ''),
    duration: Math.max(0, Math.round((Number(shaped.duration) || 0) / 1000)),
    fee: Number(shaped.fee) || 0,
  };
}

async function fetchSongDetails(ids) {
  const found = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await fetch(
          `${NETEASE_ORIGIN}/api/song/detail?ids=${encodeURIComponent(JSON.stringify(chunk))}`,
          { headers: UPSTREAM_HEADERS, signal: AbortSignal.timeout(12_000) },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        found.push(...(Array.isArray(data.songs) ? data.songs : []));
        break;
      } catch {
        if (attempt === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    }
  }
  return found;
}

function coverProxy(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  return `/api/netease/cover?url=${encodeURIComponent(text)}`;
}

function withProxiedAvatar(me) {
  if (!me) return null;
  return { ...me, avatarUrl: coverProxy(me.avatarUrl) };
}

function coverAllowed(raw) {
  try {
    const url = new URL(String(raw));
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (!COVER_HOSTS.some((re) => re.test(url.hostname))) return null;
    url.protocol = 'https:';
    return url;
  } catch {
    return null;
  }
}

function audioUrlAllowed(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text === 'null' || text === 'undefined') return '';
  try {
    const url = new URL(text, NETEASE_ORIGIN);
    if (!AUDIO_HOSTS.some((re) => re.test(url.hostname))) return '';
    url.protocol = 'https:';
    return url.href;
  } catch {
    return '';
  }
}

const anonymousAudioCache = new Map();

/**
 * Public / free fallback for tracks where the eapi player endpoint returns
 * -460 (IP throttle) or otherwise gives no URL. It never handles VIP tracks;
 * those still require the logged-in resolver.
 */
async function resolveAnonymousAudio(id) {
  const key = String(id);
  const hit = anonymousAudioCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.info;
  const outer = `${NETEASE_ORIGIN}/song/media/outer/url?id=${encodeURIComponent(key)}.mp3`;
  let info = null;
  try {
    const response = await fetch(outer, {
      headers: UPSTREAM_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
    });
    const location = response.headers.get('location') || '';
    try { await response.body?.cancel(); } catch { /* noop */ }
    if (response.status >= 300 && response.status < 400 && !/\/404(\?|$)/.test(location)) {
      const url = audioUrlAllowed(location);
      if (url) info = { url, level: 'outer', type: 'mp3', bitrate: 0, trial: false, via: 'outer' };
    } else if (response.status === 200) {
      info = { url: outer, level: 'outer', type: 'mp3', bitrate: 0, trial: false, via: 'outer-direct' };
    }
  } catch { /* try enhance below */ }
  if (!info) {
    try {
      const response = await fetch(
        `${NETEASE_ORIGIN}/api/song/enhance/player/url?ids=%5B${encodeURIComponent(key)}%5D&br=128000`,
        { headers: UPSTREAM_HEADERS, signal: AbortSignal.timeout(12_000) },
      );
      const data = await response.json().catch(() => null);
      const item = data?.data?.[0];
      const url = audioUrlAllowed(item?.url);
      if (url) {
        info = {
          url,
          level: 'standard',
          type: item?.type || 'mp3',
          bitrate: Number(item?.br) || 128000,
          trial: Boolean(item?.freeTrialInfo),
          via: 'enhance@128000',
        };
      }
    } catch { /* no public source */ }
  }
  anonymousAudioCache.set(key, { at: Date.now(), info });
  if (anonymousAudioCache.size > 200) {
    const oldest = [...anonymousAudioCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) anonymousAudioCache.delete(oldest[0]);
  }
  return info;
}

async function resolvePlayableAudio(identity, id) {
  let info = null;
  let error = null;
  try {
    info = await resolveTrackAudio(identity, id, { level: DEFAULT_LEVEL });
  } catch (caught) {
    error = caught;
  }
  if (!info?.url) {
    const fallback = await resolveAnonymousAudio(id).catch(() => null);
    if (fallback) info = fallback;
  }
  if (!info?.url) throw error || new Error('这首歌暂时没有可用音源。');
  return info;
}

const lyricCache = new Map();

async function fetchLyricBundle(id) {
  const key = String(id);
  const hit = lyricCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.data;
  const response = await fetch(
    `${NETEASE_ORIGIN}/api/song/lyric?os=pc&cp=false&id=${encodeURIComponent(key)}&lv=-1&kv=-1&tv=-1&rv=-1`,
    { headers: UPSTREAM_HEADERS, signal: AbortSignal.timeout(15_000) },
  );
  if (!response.ok) throw new Error(`网易云歌词接口返回 HTTP ${response.status}`);
  const body = await response.json().catch(() => null);
  if (!body) throw new Error('网易云歌词接口没有返回内容');
  const data = {
    lrc: String(body.lrc?.lyric || ''),
    tlyric: String(body.tlyric?.lyric || ''),
    romalrc: String(body.romalrc?.lyric || ''),
  };
  lyricCache.set(key, { at: Date.now(), data });
  if (lyricCache.size > 300) {
    const oldest = [...lyricCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) lyricCache.delete(oldest[0]);
  }
  return data;
}

export function createNeteaseService({ dataDir }) {
  const store = createFileStore(path.join(dataDir, 'netease-data'));

  const config = () => {
    const cfg = neteaseLoginConfig();
    const gate = canUseNeteaseLogin({ role: 'owner' }, cfg);
    return { cfg, gate };
  };

  async function binding() {
    return readBinding(store, LOGIN_SUB).catch(() => null);
  }

  async function requireBinding() {
    const doc = await binding();
    if (!doc) {
      throw Object.assign(new Error('还没有连接网易云账号，请先扫码或使用 Cookie 登录。'), { status: 401 });
    }
    return doc;
  }

  async function identityForBinding(doc) {
    return identityFor(store, doc.cookie);
  }

  async function handleStatus() {
    const { cfg, gate } = config();
    const doc = await binding();
    return json(200, {
      ok: true,
      enabled: cfg.enabled,
      bound: Boolean(doc),
      me: withProxiedAvatar(publicBinding(doc)),
      canBind: gate.ok,
      reason: gate.ok ? '' : gate.error,
      riskNotice: cfg.riskNotice,
      qrTtl: Math.floor(cfg.qrTtlMs / 1000),
    });
  }

  async function handleQr() {
    const { cfg, gate } = config();
    if (!cfg.enabled || !gate.ok) return fail(Object.assign(new Error(gate.error || '网易云登录未启用'), { status: 501 }));
    const started = await startQrLogin({ sub: LOGIN_SUB, store });
    return json(200, {
      ok: true,
      key: started.key,
      state: started.state,
      svg: started.qrSvg,
      expiresIn: started.expiresIn,
      qrUrl: started.qrUrl || '',
    });
  }

  async function handleQrCheck(url) {
    const key = String(url.searchParams.get('key') || '').trim();
    const state = String(url.searchParams.get('state') || '').trim();
    if (!key || !state) return json(400, { ok: false, error: '缺少扫码 key / state' });
    try {
      const result = await checkQrLogin({ sub: LOGIN_SUB, key, state, store });
      if (result.status === 'confirmed') {
        return json(200, { ok: true, bound: true, status: result.status, me: withProxiedAvatar(result.binding), message: result.message || '' });
      }
      if (result.status === 'waiting' || result.status === 'scanned') {
        return json(200, { ok: true, bound: false, status: result.status, message: result.message || '' });
      }
      return json(200, {
        ok: false,
        bound: false,
        status: result.status,
        code: result.code,
        error: result.message || '扫码没有完成，请重新生成二维码。',
      });
    } catch (error) {
      return fail(error, 400);
    }
  }

  async function handleCookie(request) {
    let input;
    try { input = await bodyJson(request); } catch { return json(400, { ok: false, error: '请求内容格式不正确。' }); }
    const raw = String(input?.cookie || '').trim();
    if (!raw) return json(400, { ok: false, error: '请粘贴 MUSIC_U=… 整行 Cookie。' });
    if (raw.length > 8000) return json(400, { ok: false, error: 'Cookie 过长。' });
    const result = await bindByCookie(store, LOGIN_SUB, raw);
    return json(200, { ok: true, bound: true, via: 'cookie', me: withProxiedAvatar(result.binding) });
  }

  async function handleLogout() {
    await clearBinding(store, LOGIN_SUB);
    return json(200, { ok: true, bound: false, me: null });
  }

  async function handleRefresh() {    const doc = await requireBinding();
    const identity = await identityForBinding(doc);
    const profile = await fetchProfile(identity);
    if (!profile) {
      return json(401, {
        ok: false, invalid: true, bound: true, me: withProxiedAvatar(publicBinding(doc)),
        error: '网易云登录已失效，请重新扫码或使用 Cookie 登录。',
      });
    }
    const saved = await writeBinding(store, LOGIN_SUB, { cookie: doc.cookie, profile });
    return json(200, { ok: true, valid: true, bound: true, me: withProxiedAvatar(publicBinding(saved)) });
  }

  async function handlePlaylists() {
    const doc = await requireBinding();
    const identity = await identityForBinding(doc);
    const lists = await listMyPlaylists(identity, doc.uid, { limit: 120 });
    return json(200, {
      ok: true,
      me: withProxiedAvatar(publicBinding(doc)),
      playlists: lists.map((item) => ({ ...item, cover: coverProxy(item.cover) })),
    });
  }

  /** 收藏的专辑（和歌单一样走登录态，封面同样过代理）。 */
  async function handleAlbums(url) {
    const doc = await requireBinding();
    const identity = await identityForBinding(doc);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 60));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const albums = await listMyAlbums(identity, doc.uid, { limit, offset });
    return json(200, {
      ok: true,
      albums: albums.map((item) => ({ ...item, cover: coverProxy(item.cover) })),
      total: albums.length,
    });
  }

  /** 专辑详情：曲目列表。login.mjs 里的 fetchAlbumWithLogin 只给 trackIds，
   *  这里再补一轮曲目元数据，返回形状与歌单详情一致，前端可以共用同一套渲染。 */
  async function handleAlbum(url) {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!/^\d+$/.test(id)) return json(400, { ok: false, error: '缺少合法的专辑 id。' });
    const doc = await requireBinding();
    const identity = await identityForBinding(doc);
    const album = await fetchAlbumWithLogin(identity, id);
    const ids = Array.isArray(album.trackIds) ? album.trackIds : [];
    const details = ids.length ? await fetchSongDetails(ids) : [];
    const byId = new Map(details.map((song) => [String(song.id), song]));
    const tracks = ids
      .map((trackId) => byId.get(String(trackId)))
      .filter(Boolean)
      .map(shapeTrack);
    return json(200, {
      ok: true,
      collection: {
        id: String(album.id || id),
        kind: 'album',
        title: album.name || '网易云专辑',
        cover: coverProxy(album.cover || ''),
        creator: album.artist || '网易云音乐',
        description: album.description || '',
        trackCount: Number(album.trackCount) || tracks.length,
      },
      tracks: tracks.map((track) => ({ ...track, cover: coverProxy(track.cover) })),
    });
  }

  async function handlePlaylist(url) {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!/^\d+$/.test(id)) return json(400, { ok: false, error: '缺少合法的歌单 id。' });
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 500));
    const doc = await requireBinding();
    const identity = await identityForBinding(doc);
    const playlist = await fetchPlaylistWithLogin(identity, id, { limit });
    const byId = new Map((playlist.inlineTracks || []).map((song) => [String(song.id), shapeTrack(song)]));
    const missing = playlist.trackIds.filter((trackId) => !byId.has(trackId));
    if (missing.length) {
      const details = await fetchSongDetails(missing);
      for (const song of details) {
        const track = shapeTrack(song);
        if (track.id) byId.set(track.id, track);
      }
    }
    const tracks = playlist.trackIds.map((trackId) => byId.get(trackId)).filter(Boolean);
    return json(200, {
      ok: true,
      collection: {
        kind: 'playlist',
        id: playlist.id,
        title: playlist.name,
        cover: coverProxy(playlist.cover),
        creator: playlist.creator,
        description: playlist.description,
        trackCount: playlist.trackCount,
        tracks: tracks.map((track) => ({ ...track, cover: coverProxy(track.cover) })),
      },
    });
  }

  /**
   * 搜索歌曲。没登录也能搜（用匿名身份），登录后结果会更贴近自己的账号。
   */
  async function handleSearch(url) {
    const q = String(url.searchParams.get('q') || '').trim();
    if (!q) return json(400, { ok: false, error: '请输入要搜索的歌名、歌手或专辑。' });
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 30));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const doc = await binding();
    const identity = await identityFor(store, doc?.cookie || {});
    const result = await searchSongs(identity, q, { limit, offset });
    return json(200, {
      ok: true,
      q,
      offset,
      limit,
      total: result.total,
      bound: Boolean(doc),
      songs: result.songs.map((song) => ({ ...song, cover: coverProxy(song.cover) })),
    });
  }

  async function handleLyric(url) {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!/^\d+$/.test(id)) return json(400, { ok: false, error: '缺少合法的歌曲 id。' });
    const data = await fetchLyricBundle(id);
    return json(200, { ok: true, id, lrc: data.lrc, tlyric: data.tlyric, romalrc: data.romalrc });
  }

  async function handleTrackInfo(url) {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!/^\d+$/.test(id)) return json(400, { ok: false, error: '缺少合法的歌曲 id。' });
    const doc = await requireBinding();
    const identity = await identityForBinding(doc);
    const info = await resolvePlayableAudio(identity, id);
    return json(200, {
      ok: true,
      id,
      level: info.level || '',
      bitrate: Number(info.bitrate) || 0,
      type: info.type || 'mp3',
      trial: Boolean(info.trial),
      via: info.via || '',
    });
  }

  async function handleAudio(request, url) {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!/^\d+$/.test(id)) return json(400, { ok: false, error: '缺少合法的歌曲 id。' });
    const doc = await requireBinding();
    const identity = await identityForBinding(doc);
    const info = await resolvePlayableAudio(identity, id);
    if (!info?.url) return json(404, { ok: false, error: '这首歌暂时没有可用音源。' });

    const range = request.headers.get('range');
    const controller = new AbortController();
    request.signal?.addEventListener?.('abort', () => controller.abort(), { once: true });
    let upstream;
    try {
      upstream = await fetch(info.url, {
        headers: { ...UPSTREAM_HEADERS, ...(range ? { Range: range } : {}) },
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) return new Response(null, { status: 499 });
      return json(502, { ok: false, error: `拉取网易云音频失败：${String(error?.message || error)}` });
    }
    if (!upstream.ok && upstream.status !== 206) {
      try { await upstream.body?.cancel(); } catch { /* noop */ }
      return json(404, { ok: false, error: `网易云音频源返回 HTTP ${upstream.status}。` });
    }
    const headers = {
      'content-type': /flac/i.test(String(info.type || '')) ? 'audio/flac' : (upstream.headers.get('content-type') || 'audio/mpeg'),
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=3600',
      'x-netease-level': info.level || '',
      'x-netease-bitrate': String(info.bitrate || ''),
      'x-netease-trial': info.trial ? '1' : '0',
    };
    const length = upstream.headers.get('content-length');
    if (length) headers['content-length'] = length;
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) headers['content-range'] = contentRange;
    if (request.method === 'HEAD') {
      try { await upstream.body?.cancel(); } catch { /* noop */ }
      return new Response(null, { status: upstream.status === 206 ? 206 : 200, headers });
    }
    return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
  }

  async function handleCover(url) {
    const target = coverAllowed(url.searchParams.get('url'));
    if (!target) return json(400, { ok: false, error: '封面地址不在允许的域名内。' });
    target.searchParams.set('param', '640y640');
    const upstream = await fetch(target, { headers: UPSTREAM_HEADERS, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!upstream?.ok) return json(404, { ok: false, error: '封面获取失败。' });
    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (buffer.length > 8 * 1024 * 1024) return json(413, { ok: false, error: '封面过大。' });
    return new Response(buffer, {
      headers: {
        'content-type': upstream.headers.get('content-type') || 'image/jpeg',
        'content-length': String(buffer.length),
        'cache-control': 'public, max-age=86400',
      },
    });
  }

  async function handle(request, url) {
    const action = url.pathname.slice('/api/netease'.length).replace(/\/+$/, '') || '/';
    try {
      if (action === '/status' && request.method === 'GET') return await handleStatus();
      if (action === '/qr' && request.method === 'GET') return await handleQr();
      if (action === '/qr/check' && request.method === 'GET') return await handleQrCheck(url);
      if (action === '/cookie' && request.method === 'POST') return await handleCookie(request);
      if (action === '/logout' && request.method === 'POST') return await handleLogout();
      if (action === '/refresh' && request.method === 'GET') return await handleRefresh();
      if (action === '/playlists' && request.method === 'GET') return await handlePlaylists();
    if (action === '/albums' && request.method === 'GET') return await handleAlbums(url);
    if (action === '/album' && request.method === 'GET') return await handleAlbum(url);
      if (action === '/playlist' && request.method === 'GET') return await handlePlaylist(url);
      if (action === '/search' && request.method === 'GET') return await handleSearch(url);
      if (action === '/lyric' && request.method === 'GET') return await handleLyric(url);
      if (action === '/track-info' && request.method === 'GET') return await handleTrackInfo(url);
      if (action === '/audio' && ['GET', 'HEAD'].includes(request.method)) return await handleAudio(request, url);
      if (action === '/cover' && request.method === 'GET') return await handleCover(url);
      return json(404, { ok: false, error: '找不到网易云接口。' });
    } catch (error) {
      return fail(error);
    }
  }

  return { handle };
}
