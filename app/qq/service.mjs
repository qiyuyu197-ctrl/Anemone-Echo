/**
 * QQ 音乐：在本地拉起 @yakult-green-tea/qq-music-api，并把它的接口收成本应用的
 * 同源 `/api/qq/*`。
 *
 * 为什么是本机服务：QQ 音乐的登录（扫码 / Cookie）与播放地址都需要一套带设备身份的
 * 会话，交给这个本地 API 做比在渲染进程里重写签名可靠。渲染进程只跟本应用同源说话，
 * Cookie 与会话留在主进程这一侧。
 *
 * 结构参考了 Folia 的做法（electron/qqBackend.cjs）：包在 require 时自己 listen，
 * 所以只能启动一次，之后复用同一个 server；取不到包时降级成 unavailable，界面据此提示。
 */
import { createRequire } from 'node:module';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';

const requireCjs = createRequire(import.meta.url);
const QQ_API_MODULE = '@yakult-green-tea/qq-music-api';
const CONNECT_TIMEOUT = 30_000;
const AUDIO_TIMEOUT = 60_000;
const COVER_HOSTS = new Set(['y.gtimg.cn', 'y.qq.com', 'p1.music.126.net', 'thirdqq.qlogo.cn', 'q1.qlogo.cn', 'q2.qlogo.cn', 'q3.qlogo.cn', 'q4.qlogo.cn']);

/* ── 小工具 ───────────────────────────────────────────────────────── */

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function bodyJson(request, limit = 32 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request.body || []) {
    size += chunk.length;
    if (size > limit) throw new Error('payload too large');
    chunks.push(Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/* ── 数据结构归一 ─────────────────────────────────────────────────── */

const sing = (value) => (Array.isArray(value)
  ? value.map((item) => item?.name || item?.title || '').filter(Boolean).join(' / ')
  : String(value || ''));

const coverOf = (albumMid) => (albumMid
  ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`
  : '');

/** 腾讯的单曲结构（搜索 / 歌单详情 / 详情里的 track_info 都能吃）。 */
export function normalizeTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mid = String(raw.mid ?? raw.songmid ?? raw.songMid ?? raw.file?.media_mid ?? '').trim();
  const songid = Number(raw.id ?? raw.songid ?? raw.songId ?? 0) || 0;
  if (!mid && !songid) return null;
  const albumMid = String(raw.album?.mid ?? raw.albummid ?? raw.albumMid ?? raw.album?.albumMid ?? '');
  const pay = raw.pay || {};
  return {
    id: mid || String(songid),
    mid,
    songid,
    title: String(raw.name ?? raw.title ?? raw.songname ?? raw.songName ?? '').trim() || '未知曲目',
    artist: sing(raw.singer ?? raw.singers ?? raw.author),
    album: String(raw.album?.name ?? raw.albumname ?? raw.albumName ?? ''),
    albumMid,
    duration: Number(raw.interval ?? raw.duration ?? 0) || 0,
    cover: coverOf(albumMid),
    // pay_play=1 表示需要付费才能播；price_track>0 是单独购买。
    vip: Boolean(Number(pay.pay_play) > 0 || Number(pay.price_track) > 0 || Number(pay.pay_month) > 0),
    source: 'qq',
  };
}

function normalizePlaylist(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.dissid ?? raw.dirid ?? raw.tid ?? raw.id ?? '').trim();
  if (!id) return null;
  const trackCount = Number(raw.songnum ?? raw.song_count ?? raw.total_song_num ?? 0) || 0;
  const cover = String(raw.logo ?? raw.cover ?? raw.cover_url ?? '');
  return {
    id,
    name: String(raw.dissname ?? raw.name ?? raw.title ?? '未命名歌单'),
    cover: cover.startsWith('http') ? cover : coverOf(cover),
    trackCount,
    creator: String(raw.creator?.nick ?? raw.creator?.name ?? raw.nick ?? raw.nickname ?? 'QQ 音乐'),
    specialType: Number(raw.dirid) === 201 ? 201 : 0,
    source: 'qq',
  };
}

const firstArray = (...candidates) => {
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length) return candidate;
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
};

/* ── 服务 ─────────────────────────────────────────────────────────── */

export function createQqService({ dataDir, version = '' }) {
  const STATE_FILE = path.join(dataDir, 'qq-auth-state.json');
  let runtime = null; // { state, port, server, error }
  let booting = null;
  let lastStatus = null;

  async function start() {
    if (runtime?.state === 'running') return runtime;
    if (booting) return booting;
    booting = (async () => {
      try {
        const port = await findFreePort();
        const env = process.env;
        const previous = { PORT: env.PORT, AUTO_OPEN_EXPLORER: env.AUTO_OPEN_EXPLORER, QQ_DISABLE_UPDATE_CHECK: env.QQ_DISABLE_UPDATE_CHECK, QQ_AUTH_STATE_PATH: env.QQ_AUTH_STATE_PATH };
        env.PORT = String(port);
        env.AUTO_OPEN_EXPLORER = 'false';
        env.QQ_DISABLE_UPDATE_CHECK = 'true';
        env.QQ_AUTH_STATE_PATH = STATE_FILE;
        let module;
        try {
          module = requireCjs(QQ_API_MODULE);
        } finally {
          for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete env[key];
            else env[key] = value;
          }
        }
        const server = module?.server || module?.default?.server;
        if (!server) throw new Error('QQ 音乐 API 没有导出 server');
        if (!server.listening) await once(server, 'listening');
        // 已经绑上之后的 socket 错误不该把主进程带走。
        server.on('error', (error) => console.error('[qq] server error', error));
        runtime = { state: 'running', port, server, error: '', version: readPackageVersion() };
      } catch (error) {
        const missing = error?.code === 'MODULE_NOT_FOUND';
        runtime = {
          state: missing ? 'unavailable' : 'error',
          port: 0,
          server: null,
          error: missing
            ? '没有安装 QQ 音乐本地 API（@yakult-green-tea/qq-music-api）。'
            : String(error?.message || error),
        };
      } finally {
        booting = null;
      }
      return runtime;
    })();
    return booting;
  }

  function readPackageVersion() {
    try { return requireCjs(`${QQ_API_MODULE}/package.json`).version || ''; } catch { return ''; }
  }

  /** 调本地 QQ API，返回解析后的 JSON（失败也返回 null，由调用方决定提示）。 */
  async function call(route, { method = 'GET', body, timeout = CONNECT_TIMEOUT } = {}) {
    const current = await start();
    if (current.state !== 'running') return { ok: false, error: current.error || 'QQ 音乐服务没有启动。' };
    const url = `http://127.0.0.1:${current.port}${route}`;
    try {
      const response = await fetch(url, {
        method,
        headers: body ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeout),
      });
      const text = await response.text();
      let payload = null;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = { raw: text.slice(0, 400) }; }
      return { ok: true, status: response.status, payload };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }

  const payloadOf = (result) => (result?.ok ? result.payload : null);

  function serviceReport(current) {
    return {
      state: current?.state || 'idle',
      running: current?.state === 'running',
      port: current?.port || 0,
      version: current?.version || '',
      error: current?.error || '',
    };
  }

  /* ── 登录 ───────────────────────────────────────────────────────── */

  async function handleLoginStatus() {
    const result = await call('/login/status');
    const payload = payloadOf(result);
    lastStatus = payload;
    if (!result.ok) return json(200, { ok: true, service: serviceReport(await start()), bound: false, error: result.error });
    const data = payload?.data ?? payload ?? {};
    const uid = String(data.uin ?? data.UIN ?? data.user?.uin ?? data.user?.UIN ?? data?.encryptUin ?? '').trim();
    const nickname = String(data.nickname ?? data.nick ?? data.user?.nickname ?? data.user?.nick ?? '').trim();
    const avatar = String(data.headurl ?? data.avatarUrl ?? data.user?.headurl ?? data.user?.avatarUrl ?? '');
    return json(200, {
      ok: true,
      service: serviceReport(await start()),
      bound: Boolean(uid || nickname),
      me: uid || nickname ? { uid, nickname: nickname || (uid ? `QQ ${uid}` : '已连接'), avatarUrl: avatar } : null,
      channels: payload?.data?.channels || null,
    });
  }

  async function handleQrKey(url) {
    const channel = normalizeChannel(url.searchParams.get('channel'));
    const result = await call(`/login/qr/key?channel=${channel}`);
    const payload = payloadOf(result);
    if (!result.ok) return json(502, { ok: false, error: result.error });
    const key = payload?.data?.unikey || payload?.data?.key || payload?.unikey || '';
    if (!key) return json(502, { ok: false, error: payload?.message || 'QQ 音乐没有返回扫码 key。' });
    return json(200, { ok: true, key, channel });
  }

  async function handleQrCreate(url) {
    const channel = normalizeChannel(url.searchParams.get('channel'));
    const key = String(url.searchParams.get('key') || '').trim();
    if (!key) return json(400, { ok: false, error: '缺少扫码 key。' });
    const result = await call(`/login/qr/create?key=${encodeURIComponent(key)}&channel=${channel}`);
    const payload = payloadOf(result);
    if (!result.ok) return json(502, { ok: false, error: result.error });
    const image = payload?.data?.qrimg || payload?.data?.image || payload?.qrimg || '';
    if (!image) return json(502, { ok: false, error: payload?.message || 'QQ 音乐没有返回二维码。' });
    return json(200, { ok: true, qrimg: image, channel });
  }

  async function handleQrCheck(url) {
    const channel = normalizeChannel(url.searchParams.get('channel'));
    const key = String(url.searchParams.get('key') || '').trim();
    if (!key) return json(400, { ok: false, error: '缺少扫码 key。' });
    const result = await call(`/login/qr/check?key=${encodeURIComponent(key)}&channel=${channel}`);
    const payload = payloadOf(result);
    if (!result.ok) return json(502, { ok: false, error: result.error });
    const code = Number(payload?.code) || 0;
    const message = String(payload?.message || '');
    // 801 待扫码、802 已扫待确认、803 成功；200 也按成功处理（有的通道会直接回 200）。
    const bound = code === 803 || code === 0 || (code === 200 && Boolean(payload?.data?.cookie || payload?.data?.uin));
    return json(200, {
      ok: true,
      code,
      status: code === 801 ? 'waiting' : code === 802 ? 'scanned' : bound ? 'ok' : code ? 'failed' : 'waiting',
      bound,
      message,
      expire: code === 800 ? true : false,
    });
  }

  async function handleQrCancel(url) {
    const channel = normalizeChannel(url.searchParams.get('channel'));
    const key = String(url.searchParams.get('key') || '').trim();
    if (!key) return json(400, { ok: false, error: '缺少扫码 key。' });
    await call(`/login/qr/cancel?key=${encodeURIComponent(key)}&channel=${channel}`);
    return json(200, { ok: true });
  }

  async function handleLogout() {
    await call('/logout', { method: 'POST', body: {} });
    lastStatus = null;
    return json(200, { ok: true, bound: false, me: null });
  }

  /* ── 歌单 / 搜索 / 歌曲 ───────────────────────────────────────────── */

  async function handlePlaylists(url) {
    const uid = String(url.searchParams.get('uid') || '').trim();
    const route = uid ? `/user/playlist?uid=${encodeURIComponent(uid)}` : '/user/playlist';
    const result = await call(route);
    const payload = payloadOf(result);
    if (!result.ok) return json(502, { ok: false, error: result.error });
    if (result.status === 401) return json(401, { ok: false, error: '需要先登录 QQ 音乐。' });
    const data = payload?.data ?? payload ?? {};
    const raw = firstArray(data.disslist, data.playlists, data.list, data?.playlist, data?.v_playlist);
    const playlists = raw.map(normalizePlaylist).filter(Boolean);
    const me = {
      uid: String(data.uin ?? data?.hostuin ?? uid ?? ''),
      nickname: String(data.nickname ?? data.nick ?? 'QQ 音乐'),
      avatarUrl: String(data.headurl ?? ''),
    };
    return json(200, { ok: true, playlists, me, total: playlists.length });
  }

  async function handlePlaylist(url) {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!/^\d{1,20}$/.test(id)) return json(400, { ok: false, error: '缺少合法的歌单 id。' });
    const result = await call(`/getSongListDetail/${id}`);
    const payload = payloadOf(result);
    if (!result.ok) return json(502, { ok: false, error: result.error });
    const response = payload?.response ?? payload?.data ?? payload ?? {};
    const cd = firstArray(response.cdlist)[0] || response;
    const songs = firstArray(cd.songlist, cd.songs, cd.song_list, response.songlist);
    const tracks = songs.map(normalizeTrack).filter(Boolean);
    return json(200, {
      ok: true,
      collection: {
        id,
        title: String(cd.dissname ?? cd.diss_name ?? cd.name ?? 'QQ 音乐歌单'),
        cover: String(cd.logo ?? coverOf(cd.albumPic) ?? ''),
        creator: String(cd.nick ?? cd.nickname ?? 'QQ 音乐'),
        trackCount: tracks.length,
      },
      tracks,
    });
  }

  async function handleSearch(url) {
    const keyword = String(url.searchParams.get('q') || '').trim();
    if (!keyword) return json(400, { ok: false, error: '请输入歌名、歌手或专辑。' });
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 30));
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const result = await call(`/search?keyword=${encodeURIComponent(keyword)}&limit=${limit}&page=${page}`);
    const payload = payloadOf(result);
    if (!result.ok) return json(502, { ok: false, error: result.error });
    const items = firstArray(payload?.items, payload?.data?.items, payload?.data?.song?.list, payload?.song?.list);
    const tracks = items.map(normalizeTrack).filter(Boolean);
    return json(200, {
      ok: true, tracks,
      total: Number(payload?.total ?? payload?.data?.total ?? tracks.length) || tracks.length,
      page, limit,
    });
  }

  async function handleSong(url) {
    const mid = String(url.searchParams.get('id') || '').trim();
    if (!/^[A-Za-z0-9]{6,40}$/.test(mid)) return json(400, { ok: false, error: '缺少合法的歌曲 mid。' });
    const detail = await call(`/getSongInfo/${mid}`);
    const payload = payloadOf(detail);
    const trackInfo = payload?.response?.songinfo?.data?.track_info
      || payload?.data?.track_info
      || payload?.request?.data?.track_info
      || null;
    const track = normalizeTrack(trackInfo) || null;

    const lyricResult = await call(`/getLyric?songmid=${encodeURIComponent(mid)}&isFormat=1`);
    const lyricPayload = payloadOf(lyricResult);
    let lrc = '';
    let translated = '';
    const lyricText = lyricPayload?.data?.lyric ?? lyricPayload?.response?.lyric ?? lyricPayload?.lyric ?? '';
    if (typeof lyricText === 'string') lrc = lyricText;
    if (lyricText && typeof lyricText === 'object') {
      lrc = String(lyricText.lyric ?? lyricText.lrc ?? '');
      translated = String(lyricText.trans ?? lyricText.tlyric ?? '');
    }
    return json(200, { ok: true, track, lyric: { lrc, translated } });
  }

  /* ── 音频 ───────────────────────────────────────────────────────── */

  async function resolvePlayUrl(mid, quality) {
    const result = await call(`/getMusicPlay/${encodeURIComponent(mid)}?quality=${encodeURIComponent(quality)}`);
    const payload = payloadOf(result);
    if (!result.ok) return { error: result.error };
    const map = payload?.data?.playUrl ?? payload?.playUrl ?? {};
    const entry = map[mid] || Object.values(map)[0] || {};
    if (entry?.url) return { url: String(entry.url), raw: entry };
    const reason = entry?.error || entry?.restriction?.hint?.message || '';
    const vip = entry?.restriction?.key === 'url_unavailable';
    return {
      error: reason
        ? (vip ? `${reason}（登录 QQ 音乐并确认账号能播这首后再试）` : reason)
        : '这首歌暂时没有可用音源。',
    };
  }

  async function handleAudio(request, url) {
    const mid = String(url.searchParams.get('id') || '').trim();
    if (!/^[A-Za-z0-9]{6,40}$/.test(mid)) return json(400, { ok: false, error: '缺少合法的歌曲 mid。' });
    const quality = ['128', '320', 'flac'].includes(String(url.searchParams.get('quality')))
      ? String(url.searchParams.get('quality'))
      : '320';
    const resolved = await resolvePlayUrl(mid, quality);
    if (!resolved.url) return json(404, { ok: false, error: resolved.error || '这首歌暂时没有可用音源。' });

    const range = request.headers.get('range');
    const controller = new AbortController();
    request.signal?.addEventListener?.('abort', () => controller.abort(), { once: true });
    let upstream;
    try {
      upstream = await fetch(resolved.url, {
        headers: {
          'user-agent': 'Mozilla/5.0',
          referer: 'https://y.qq.com/',
          ...(range ? { range } : {}),
        },
        redirect: 'follow',
        signal: AbortSignal.any?.([controller.signal, AbortSignal.timeout(AUDIO_TIMEOUT)]) || controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) return new Response(null, { status: 499 });
      return json(502, { ok: false, error: `拉取 QQ 音乐音频失败：${String(error?.message || error)}` });
    }
    if (!upstream.ok && upstream.status !== 206) {
      try { await upstream.body?.cancel(); } catch { /* noop */ }
      return json(502, { ok: false, error: `QQ 音乐音源返回 HTTP ${upstream.status}。` });
    }
    const headers = {
      'content-type': upstream.headers.get('content-type') || 'audio/mpeg',
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=1800',
      'x-anemone-source': 'qq',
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
    const raw = String(url.searchParams.get('url') || '');
    let target;
    try { target = new URL(raw); } catch { return json(400, { ok: false, error: '封面地址不合法。' }); }
    if (!/^https?:$/.test(target.protocol) || !COVER_HOSTS.has(target.hostname)) {
      return json(400, { ok: false, error: '封面地址不在允许的域名内。' });
    }
    const upstream = await fetch(target, {
      headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://y.qq.com/' },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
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

  function normalizeChannel(value) {
    const channel = String(value || '').toLowerCase();
    return ['qq', 'wechat', 'qqmusic'].includes(channel) ? channel : 'qqmusic';
  }

  /* ── 路由 ───────────────────────────────────────────────────────── */

  async function handle(request, url) {
    const action = url.pathname.slice('/api/qq'.length).replace(/\/+$/, '') || '/';
    try {
      if (action === '/status' && request.method === 'GET') {
        const current = await start();
        const report = serviceReport(current);
        if (!report.running) return json(200, { ok: true, service: report, bound: false, me: null });
        return handleLoginStatus();
      }
      if (action === '/qr/key' && request.method === 'GET') return await handleQrKey(url);
      if (action === '/qr/create' && request.method === 'GET') return await handleQrCreate(url);
      if (action === '/qr/check' && request.method === 'GET') return await handleQrCheck(url);
      if (action === '/qr/cancel' && request.method === 'POST') return await handleQrCancel(url);
      if (action === '/logout' && request.method === 'POST') return await handleLogout();
      if (action === '/playlists' && request.method === 'GET') return await handlePlaylists(url);
      if (action === '/playlist' && request.method === 'GET') return await handlePlaylist(url);
      if (action === '/search' && request.method === 'GET') return await handleSearch(url);
      if (action === '/song' && request.method === 'GET') return await handleSong(url);
      if (action === '/audio' && (request.method === 'GET' || request.method === 'HEAD')) return await handleAudio(request, url);
      if (action === '/cover' && request.method === 'GET') return await handleCover(url);
      if (action === '/cookie' && request.method === 'POST') {
        // QQ 音乐会话由本地 API 管理，这里只把「粘贴的 cookie」交给它自己的配置接口（若存在）。
        let input;
        try { input = await bodyJson(request); } catch { return json(400, { ok: false, error: '请求内容格式不正确。' }); }
        const cookie = String(input.cookie || '').trim();
        if (!cookie) return json(400, { ok: false, error: '请粘贴 QQ 音乐的 Cookie。' });
        if (cookie.length > 8000) return json(400, { ok: false, error: 'Cookie 过长。' });
        const result = await call('/login/cookie', { method: 'POST', body: { cookie } });
        if (!result.ok) return json(502, { ok: false, error: result.error });
        if (result.status === 404) {
          return json(400, { ok: false, error: '这个版本的 QQ 音乐后端不支持 Cookie 登录，请用扫码登录。' });
        }
        return json(200, { ok: true, bound: true });
      }
      return json(404, { ok: false, error: '找不到 QQ 音乐接口。' });
    } catch (error) {
      return json(500, { ok: false, error: String(error?.message || error).slice(0, 300) });
    }
  }

  return {
    handle,
    start,
    report: async () => serviceReport(await start()),
    version,
  };
}