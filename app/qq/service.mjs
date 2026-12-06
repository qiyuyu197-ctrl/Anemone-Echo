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
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const requireCjs = createRequire(import.meta.url);
const QQ_API_MODULE = '@yakult-green-tea/qq-music-api';
const CONNECT_TIMEOUT = 30_000;
const AUDIO_TIMEOUT = 60_000;
const COVER_HOSTS = new Set(['y.gtimg.cn', 'y.qq.com', 'p1.music.126.net', 'thirdqq.qlogo.cn', 'q1.qlogo.cn', 'q2.qlogo.cn', 'q3.qlogo.cn', 'q4.qlogo.cn']);

/* ── 会话 token ─────────────────────────────────────────────────────
 * 本地 QQ API 用 `qqmusic_session` 这个 token 认登录：扫码成功后它由 Koa 以
 * Set-Cookie 下发（或 body.cookie 里带着同一个值），之后每个需要登录的请求都要
 * 带上（头 `x-qq-session` 或 cookie）。
 *
 * 关键：Node 的 fetch **不保存 cookie**。之前每次 call() 都是裸 fetch，登录成功后
 * 这个 token 直接丢掉，于是 /login/status 永远回“未登录”——界面就是“弹了一下
 * 已连接，但账号没进来”。这里自己维护 token 并落盘，重启后也能接上。
 */
const SESSION_COOKIE_NAME = 'qqmusic_session';
const SESSION_HEADER = 'x-qq-session';

/** 从 `a=1; qqmusic_session=xxx; b=2` 这样的串里取 token。 */
function tokenFromCookieString(cookie) {
  for (const entry of String(cookie || '').split(';')) {
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    if (entry.slice(0, separator).trim() === SESSION_COOKIE_NAME) {
      return entry.slice(separator + 1).trim();
    }
  }
  return '';
}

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

/**
 * 封面统一走 https：QQ 回包里的 picUrl 是 http://，而渲染进程跑在 anemone://
 * （安全上下文），加载 http 图片会被当成混合内容拦掉——表现就是"没有封面"。
 * y.gtimg.cn 本身支持 https，直接换协议即可。
 */
const httpsCover = (url) => {
  const text = String(url || '').trim();
  if (!text) return '';
  if (text.startsWith('//')) return `https:${text}`;
  return text.replace(/^http:\/\//i, 'https://');
};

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

/**
 * QQ 音乐歌单：真实回包是 camelCase，例如
 *   { dirId: 2, dirName: "hbr", songNum: 14, picUrl: "...", tid: 9818720541, uin: "..." }
 * 早先按 dissid / dissname / songnum 这些小写字段读，结果名字全变成「未命名歌单」、
 * 曲目数 0、也没封面。这里把两种写法都兼容上，优先真实字段。
 */
function normalizePlaylist(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const dirId = raw.dirId ?? raw.dirid ?? raw.dissid ?? null;
  const tid = raw.tid ?? raw.dissid ?? null;
  const id = String(dirId ?? tid ?? raw.id ?? '').trim();
  if (!id) return null;
  const trackCount = Number(
    raw.songNum ?? raw.songnum ?? raw.song_count ?? raw.total_song_num ?? raw.count ?? 0,
  ) || 0;
  const coverRaw = String(raw.picUrl ?? raw.bigpicUrl ?? raw.bigPicUrl ?? raw.logo ?? raw.cover ?? raw.cover_url ?? '');
  return {
    id,
    // 有些歌单（如「我喜欢」）dirName 为空，用 uin 之外的兜底名。
    name: String(raw.dirName ?? raw.dissname ?? raw.name ?? raw.title ?? '').trim() || '未命名歌单',
    cover: httpsCover(coverRaw),
    trackCount,
    count: trackCount,
    creator: String(raw.creator?.nick ?? raw.creator?.name ?? raw.nick ?? raw.nickname ?? 'QQ 音乐'),
    specialType: Number(dirId) === 201 ? 201 : 0,
    source: 'qq',
  };
}

/**
 * 收藏的专辑。真实回包：
 *   { code:200, albums:[{ albumid, albummid, albumname, singername, singer:[...],
 *                         pic, songnum, pubtime }], total, more }
 */
function normalizeAlbum(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mid = String(raw.albummid ?? raw.mid ?? raw.albumMid ?? '').trim();
  const id = mid || String(raw.albumid ?? raw.id ?? '').trim();
  if (!id) return null;
  const singers = Array.isArray(raw.singer)
    ? raw.singer.map((item) => String(item?.name || '')).filter(Boolean).join(' / ')
    : '';
  const pic = String(raw.pic ?? raw.picUrl ?? raw.cover ?? '');
  return {
    id,
    mid,
    name: String(raw.albumname ?? raw.name ?? raw.title ?? '未命名专辑'),
    cover: httpsCover(pic || (mid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${mid}.jpg` : '')),
    artist: singers || String(raw.singername ?? ''),
    trackCount: Number(raw.songnum ?? raw.songNum ?? raw.song_count ?? 0) || 0,
    publishTime: Number(raw.pubtime ?? raw.pubTime ?? 0) || 0,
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
  // 加密后的登录会话（包自己的 sealed 格式）。不要复用 qq-auth-state.json：
  // 那是更早版本/同族应用留下的明文文件，格式不对会让包在 load 时抛错，
  // 然后静默降级成内存存储——表现就是"一退出应用登录就没了"。
  const STATE_FILE = path.join(dataDir, 'qq-auth-session.sealed.json');
  const SESSION_FILE = path.join(dataDir, 'qq-session-token.json');
  const SECRET_FILE = path.join(dataDir, 'qq-session-secret.txt');
  let runtime = null; // { state, port, server, error }
  let booting = null;
  let lastStatus = null;
  /** 当前登录会话 token（`qqmusic_session` 的值）。空串 = 还没登录。 */
  let sessionToken = '';
  let sessionLoaded = false;

  function loadSessionToken() {
    if (sessionLoaded) return sessionToken;
    sessionLoaded = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      if (typeof parsed?.token === 'string') sessionToken = parsed.token;
    } catch { /* 首次运行 / 没有登录过 */ }
    return sessionToken;
  }

  function rememberSessionToken(token) {
    const value = String(token || '').trim();
    if (!value || value === sessionToken) return;
    sessionToken = value;
    try {
      fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
      fs.writeFileSync(SESSION_FILE, JSON.stringify({ token: value, at: Date.now() }, null, 2));
    } catch { /* 只读配置目录：本次进程内仍然可用 */ }
  }

  function forgetSessionToken() {
    if (!sessionToken) return;
    sessionToken = '';
    try { fs.unlinkSync(SESSION_FILE); } catch { /* 已经没了 */ }
  }

  /**
   * 登录状态落盘用的加密密钥。
   *
   * 必须**跨重启稳定**，否则上一个进程写下的会话文件解不开，等于每次启动都重新登录。
   * 第一次生成后写进 data 目录，之后一直复用。
   */
  function readSessionSecret() {
    try {
      const existing = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (existing.length >= 32) return existing;
    } catch { /* 第一次运行 */ }
    const secret = randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
      fs.writeFileSync(SECRET_FILE, secret, { encoding: 'utf8', mode: 0o600 });
    } catch { /* 只读目录：至少本次进程能用 */ }
    return secret;
  }

  async function start() {
    if (runtime?.state === 'running') return runtime;
    if (booting) return booting;
    booting = (async () => {
      try {
        const port = await findFreePort();
        const env = process.env;
        const previous = {
          PORT: env.PORT,
          AUTO_OPEN_EXPLORER: env.AUTO_OPEN_EXPLORER,
          QQ_DISABLE_UPDATE_CHECK: env.QQ_DISABLE_UPDATE_CHECK,
          QQ_AUTH_SESSION_PATH: env.QQ_AUTH_SESSION_PATH,
          QQ_SESSION_SECRET: env.QQ_SESSION_SECRET,
        };
        env.PORT = String(port);
        env.AUTO_OPEN_EXPLORER = 'false';
        env.QQ_DISABLE_UPDATE_CHECK = 'true';
        // 登录状态持久化：包默认用「进程内内存」，一退出应用就全丢。
        // 想让它落盘必须**同时**给这两个变量：
        //   QQ_AUTH_SESSION_PATH —— 加密后的会话文件
        //   QQ_SESSION_SECRET    —— 加密密钥，必须跨重启稳定
        // （以前写的是 QQ_AUTH_STATE_PATH，包根本不读这个名字，所以一直是内存模式。）
        env.QQ_AUTH_SESSION_PATH = STATE_FILE;
        env.QQ_SESSION_SECRET = readSessionSecret();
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
    const headers = { accept: 'application/json' };
    if (body) headers['content-type'] = 'application/json';
    // 带上登录会话：没有这一步，扫码成功后每个请求仍然是“未登录”。
    // 头优先于 cookie（服务端的取值顺序也是 header > query > cookie）。
    const token = loadSessionToken();
    if (token) {
      headers[SESSION_HEADER] = token;
      headers.cookie = `${SESSION_COOKIE_NAME}=${token}`;
    }
    try {
      const response = await fetch(url, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeout),
      });
      // 登录相关接口会下发 Set-Cookie：抓住它，后续请求才带得上。
      try {
        const cookies = typeof response.headers.getSetCookie === 'function'
          ? response.headers.getSetCookie()
          : [response.headers.get('set-cookie')].filter(Boolean);
        for (const cookie of cookies) {
          const found = tokenFromCookieString(cookie);
          if (found) rememberSessionToken(found);
        }
      } catch { /* 拿不到头就算了，body.cookie 还有一次机会 */ }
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
    // 本地 API 的 /login/status 回的是 { code, data: { profile } }，
    // 账号字段全在 data.profile 里（musicid / str_musicid / nickname / nick /
    // avatarUrl，另外还有 info / identify / celebrityInfo）。没有 profile 就是没登录。
    const body = payload?.data ?? payload ?? {};
    const profile = body.profile ?? body.userInfo ?? body.user ?? null;
    const data = profile ?? body;
    const info = data.info ?? body.info ?? {};
    const uid = String(
      data.str_musicid
      ?? data.musicid
      ?? data.uin
      ?? data.UIN
      ?? data.hostuin
      ?? info.str_musicid
      ?? info.musicid
      ?? info.uin
      ?? '',
    ).trim();
    const nickname = String(
      data.nickname ?? data.nick ?? data.name
      ?? info.nickname ?? info.nick ?? info.name ?? '',
    ).trim();
    const avatar = String(
      data.avatarUrl ?? data.headurl ?? data.avatar ?? data.logo
      ?? info.avatarUrl ?? info.headurl ?? info.avatar ?? '',
    );
    // profile 存在本身就是"已登录"；uid / 昵称只是用来显示。三者都没有才算未登录。
    const bound = Boolean(profile || uid || nickname);
    // 注意：这里**不要**因为一次 unbound 就把 token 删掉。
    // 扫码刚完成时包可能还在写凭证，紧接着的这一问会短暂返回未登录；
    // 删掉刚存下的 token 就等于把登录状态弄丢。token 过期时会被下一次
    // 扫码覆盖，留着没有副作用。
    return json(200, {
      ok: true,
      service: serviceReport(await start()),
      bound,
      me: bound ? { uid, nickname: nickname || (uid ? `QQ ${uid}` : '已连接'), avatarUrl: avatar } : null,
      channels: payload?.data?.channels || payload?.channels || null,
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
    // 801 待扫码、802 已扫待确认、803 成功。803 的回包里带着 cookie 串，
    // 里面有 qqmusic_session —— 必须先存下来，否则下一个请求又是"未登录"。
    const d = payload?.data ?? payload ?? {};
    const cookieValue = String(payload?.cookie || d.cookie || '');
    const token = tokenFromCookieString(cookieValue);
    if (token) rememberSessionToken(token);
    const hasAccount = Boolean(
      cookieValue || d.uin || d.musicid || d.str_musicid || d.nickname || d.nick || d.refresh_token || d.musickey,
    );
    let bound = code === 803 || (code === 200 && hasAccount) || (code === 0 && hasAccount);
    // 803 之后不要直接相信本地判断：真的问一次 /login/status，
    // 拿到的 profile 才是"账号确实连上了"。之前就是这里乐观地回了 ok，
    // 界面弹出"已连接"但状态页仍是未连接。
    if (bound) {
      // 包写凭证是异步的，803 之后立刻问可能还是未登录：等一小会儿再确认一次。
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 400));
        const body = await handleLoginStatus().then((r) => r.clone().json()).catch(() => null);
        if (body?.bound) {
          return json(200, { ok: true, code, status: 'ok', bound: true, message, me: body.me, expire: false });
        }
      }
      // 服务端始终没认：如实报告未绑定，让界面别急着说"已连接"。
      return json(200, {
        ok: true, code, status: 'scanned', bound: false,
        message: message || '登录已完成，正在确认账号…', expire: false,
      });
    }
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
    // 主动退出：把本地会话 token 一起删掉，否则下次请求还带着旧凭证。
    forgetSessionToken();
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
    // 这个接口的回包里没有昵称（只有歌单本身），所以只在真的拿到昵称时才带 me，
    // 否则会用「QQ 音乐」把 /status 已经取到的账号昵称覆盖掉。
    const nickname = String(
      data.nickname ?? data.nick ?? data.info?.nickname ?? data.info?.nick ?? '',
    ).trim();
    const avatarUrl = httpsCover(data.headurl ?? data.avatarUrl ?? data.avatar ?? '');
    const uidValue = String(data.uin ?? data.hostuin ?? data.str_musicid ?? data.musicid ?? uid ?? '').trim();
    const me = (nickname || avatarUrl)
      ? { uid: uidValue, nickname: nickname || `QQ ${uidValue}`, avatarUrl }
      : null;
    return json(200, { ok: true, playlists, me, total: playlists.length });
  }

  /** 收藏的专辑：QQ 的 /user/albums 直接给 { albums:[...], total, more }。 */
  async function handleAlbums(url) {
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
    const result = await call(`/user/albums?offset=${offset}&limit=${limit}`);
    const payload = payloadOf(result);
    if (!result.ok) return json(502, { ok: false, error: result.error });
    if (result.status === 401) return json(401, { ok: false, error: '需要先登录 QQ 音乐。' });
    const data = payload?.data ?? payload ?? {};
    const raw = firstArray(data.albums, data.albumlist, data.list, data.sublist);
    const albums = raw.map(normalizeAlbum).filter(Boolean);
    return json(200, {
      ok: true,
      albums,
      total: Number(data.total) || albums.length,
      more: data.more === true,
    });
  }

  /**
   * 专辑详情（曲目）。QQ 的 /getAlbumInfo 是**查询参数** albummid，不是路径参数
   * （写成 /getAlbumInfo/<mid> 会回 "no albummid"）。回包：
   *   { response: { code: 0, data: { list: [ {songmid, songname, singer, interval, ...} ] } } }
   */
  async function handleAlbum(url) {
    const id = String(url.searchParams.get('id') || '').trim();
    if (!id) return json(400, { ok: false, error: '缺少专辑 id。' });
    const result = await call(`/getAlbumInfo?albummid=${encodeURIComponent(id)}`);
    const payload = payloadOf(result);
    if (!result.ok) return json(502, { ok: false, error: result.error });
    const response = payload?.response ?? payload?.data ?? payload ?? {};
    const data = response.data ?? response;
    const raw = firstArray(data.list, data.songlist, data.songs, response.songlist);
    const tracks = raw.map(normalizeTrack).filter(Boolean);
    return json(200, {
      ok: true,
      collection: {
        id,
        kind: 'album',
        title: String(data.albumName ?? data.albumname ?? data.name ?? 'QQ 音乐专辑'),
        cover: httpsCover(String(data.pic ?? data.albumPic ?? '')
          || (id ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${id}.jpg` : '')),
        creator: String(data.singername ?? data.singerName ?? 'QQ 音乐'),
        trackCount: Number(data.cur_song_num ?? data.songnum) || tracks.length,
      },
      tracks,
    });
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
      if (action === '/albums' && request.method === 'GET') return await handleAlbums(url);
      if (action === '/album' && request.method === 'GET') return await handleAlbum(url);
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