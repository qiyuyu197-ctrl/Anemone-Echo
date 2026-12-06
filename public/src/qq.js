/**
 * QQ 音乐客户端 + 「歌单 → QQ 音乐」这一侧的平台页。
 *
 * 所有请求都走本应用的 `/api/qq/*`：QQ 音乐的会话由主进程里的本地 API 保管，
 * 渲染进程只拿到同源数据与代理好的音频流。
 */
import { $, esc, fmtTime } from './util.js';

async function raw(path, options = {}) {
  const response = await fetch(`/api/qq${path}`, { cache: 'no-store', ...options });
  const data = await response.json().catch(() => null);
  return { response, data };
}

async function api(path, options = {}) {
  const { response, data } = await raw(path, options);
  if (!response.ok || data?.ok === false) {
    const error = new Error(data?.error || `QQ 音乐接口返回 HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

export const Qq = {
  async status() { return api('/status'); },
  async qrKey(channel = 'qqmusic') { return api(`/qr/key?channel=${channel}`); },
  async qrCreate(key, channel = 'qqmusic') {
    return api(`/qr/create?key=${encodeURIComponent(key)}&channel=${channel}`);
  },
  async qrCheck(key, channel = 'qqmusic') {
    const { data } = await raw(`/qr/check?key=${encodeURIComponent(key)}&channel=${channel}`);
    return data || { ok: false, status: 'error', error: '扫码接口没有返回内容。' };
  },
  async qrCancel(key, channel = 'qqmusic') {
    return api(`/qr/cancel?key=${encodeURIComponent(key)}&channel=${channel}`, { method: 'POST' });
  },
  async logout() { return api('/logout', { method: 'POST' }); },
  async playlists() { return api('/playlists'); },
  async albums({ limit = 60, offset = 0 } = {}) { return api(`/albums?limit=${limit}&offset=${offset}`); },
  async album(id) { return api(`/album?id=${encodeURIComponent(id)}`); },
  async playlist(id) { return api(`/playlist?id=${encodeURIComponent(id)}`); },
  async search(q, { limit = 30, page = 1 } = {}) {
    return api(`/search?q=${encodeURIComponent(q)}&limit=${limit}&page=${page}`);
  },
  async song(id) { return api(`/song?id=${encodeURIComponent(id)}`); },
  audioUrl(id) { return `/api/qq/audio?id=${encodeURIComponent(id)}`; },
};

const CHANNELS = [
  { id: 'qqmusic', label: 'QQ 音乐 App' },
  { id: 'qq', label: '手机 QQ' },
  { id: 'wechat', label: '微信' },
];

const fmtDuration = (seconds) => fmtTime(Math.max(0, Math.round(Number(seconds) || 0)));

export function createQqPage({ openSheet, closeSheets, toast, onPlay }) {
  const els = {
    page: $('#qqPage'),
    tools: $('#qqAccountTools'),
    searchInput: $('#qqSearchInput'),
    searchGo: $('#qqSearchGo'),
    searchPanel: $('#qqSearchPanel'),
    searchMeta: $('#qqSearchMeta'),
    searchList: $('#qqSearchList'),
    searchClose: $('#qqSearchClose'),
    loginSheet: $('#qqLoginSheet'),
    qrBox: $('#qqQrBox'),
    qrStatus: $('#qqQrStatus'),
    qrRefresh: $('#qqQrRefresh'),
    plSheet: $('#qqPlaylistSheet'),
    plCover: $('#qqPlCover'),
    plTitle: $('#qqPlTitle'),
    plMeta: $('#qqPlMeta'),
    plPlayAll: $('#qqPlayAll'),
    trackList: $('#qqTrackList'),
  };
  const pageState = { status: null, playlists: [], albums: [], loading: false, loaded: false, error: '' };
  const searchState = { q: '', tracks: [], total: 0, page: 1, loading: false, error: '', token: 0 };
  const detail = { id: '', collection: null, tracks: [], loading: false, error: '', token: 0 };
  const qr = { key: '', channel: 'qqmusic', timer: 0, busy: false, token: 0 };
  let currentTrackId = '';
  let currentPlaying = false;
  let mounted = false;

  const isBound = () => Boolean(pageState.status?.bound);
  const service = () => pageState.status?.service || {};

  function render() { renderTools(); renderBody(); }

  function renderTools() {
    if (!els.tools) return;
    const state = service();
    if (state.state === 'unavailable' || state.state === 'error') {
      els.tools.innerHTML = `
        <span class="netease-account netease-account--empty"><span class="netease-account__dot"></span><span class="netease-account__copy"><b>QQ 音乐后端未就绪</b><em>${esc(state.error || '缺少本地 API')}</em></span></span>`;
      return;
    }
    if (isBound()) {
      const me = pageState.status?.me || {};
      const avatar = me.avatarUrl ? esc(me.avatarUrl) : '/assets/gameui/music_player.png';
      els.tools.innerHTML = `
        <span class="netease-account">
          <img class="netease-account__avatar" src="${avatar}" alt="">
          <span class="netease-account__copy"><b>${esc(me.nickname || '已连接 QQ 音乐')}</b><em>UID ${esc(me.uid || '—')}</em></span>
        </span>
        <button type="button" class="soft-btn" data-qq="refresh">刷新</button>
        <button type="button" class="soft-btn" data-qq="logout">断开</button>`;
      return;
    }
    els.tools.innerHTML = `
      <span class="netease-account netease-account--empty"><span class="netease-account__dot"></span><span class="netease-account__copy"><b>未连接 QQ 音乐</b><em>扫码登录（QQ / 微信）</em></span></span>
      <button type="button" class="action-btn action-btn--primary" data-qq="login">连接 QQ 音乐</button>`;
  }

  function renderBody() {
    if (!els.page) return;
    if (pageState.loading && !pageState.loaded) {
      els.page.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在读取 QQ 音乐歌单…</p></div>';
      return;
    }
    if (!isBound()) {
      const state = service();
      const broken = state.state === 'unavailable' || state.state === 'error';
      els.page.innerHTML = `
        <section class="netease-hero-card">
          <span class="netease-hero-card__art"><img src="/assets/gameui/music_player.png" alt=""></span>
          <div class="netease-hero-card__copy">
            <span class="eyebrow">SECOND STAGE · QQ MUSIC</span>
            <h3>把手 Q 上的歌单也接进来</h3>
            <p>${broken
              ? 'QQ 音乐后端没有启动，先看右上角的说明。'
              : '扫码之后，你 QQ 音乐里的歌单会出现在这里，点一首就接着底部播放器播。登录在本地完成，会话不会离开这台机器。'}</p>
            <div class="netease-hero-card__acts">
              <button type="button" class="action-btn action-btn--primary" data-qq="login"${broken ? ' disabled' : ''}>扫码登录</button>
              <button type="button" class="soft-btn" data-qq="search-focus">先搜索试试</button>
            </div>
          </div>
        </section>
        <div class="netease-empty-note">
          <span>QQ MUSIC · 歌单 / 我喜欢 / 搜索</span>
          <p>支持 QQ音乐 App、手机 QQ 与微信三种扫码通道；未登录也能搜索，只是播放会受会员限制。</p>
        </div>`;
      return;
    }
    if (pageState.error) {
      els.page.innerHTML = `
        <div class="netease-error">
          <p>${esc(pageState.error)}</p>
          <div class="netease-error__acts"><button type="button" class="soft-btn" data-qq="refresh">重试</button></div>
        </div>`;
      return;
    }
    if (!pageState.playlists.length) {
      els.page.innerHTML = `
        <div class="netease-empty">
          <img src="/assets/gameui/music_player.png" alt="">
          <h3>这个账号还没有可见歌单</h3>
          <p>QQ 音乐账号里暂时没有歌单，或者列表被限制了。点右上角「刷新」再试一次。</p>
        </div>`;
      return;
    }
    const items = pageState.playlists.map((item) => `
      <button type="button" class="netease-playlist" data-qq-playlist="${esc(item.id)}" data-playlist-name="${esc(item.name || '')}">
        <span class="netease-playlist__cover">${item.cover ? `<img src="${esc(item.cover)}" alt="" loading="lazy">` : '<span class="netease-playlist__fallback">♪</span>'}</span>
        <span class="netease-playlist__main">
          <strong>${esc(item.name || '未命名歌单')}</strong>
          <em>${esc(item.creator || 'QQ 音乐')} · ${Number(item.trackCount) || 0} 首</em>
        </span>
        ${Number(item.specialType) === 201 ? '<span class="netease-playlist__tag">我喜欢</span>' : ''}
      </button>`).join('');
    const albums = Array.isArray(pageState.albums) ? pageState.albums : [];
    const albumBlock = albums.length
      ? `<div class="netease-playlists-head"><span>${albums.length} 张收藏专辑</span><em>收藏的专辑</em></div>
         <div class="netease-album-grid">${albums.map((album) => `
           <button type="button" class="netease-album" data-qq-album="${esc(album.id)}" data-album-name="${esc(album.name || '')}">
             <span class="netease-album__cover">${album.cover ? `<img src="${esc(album.cover)}" alt="" loading="lazy">` : '<span class="netease-album__fallback">◎</span>'}</span>
             <span class="netease-album__main">
               <strong>${esc(album.name || '未命名专辑')}</strong>
               <em>${esc(album.artist || '未知歌手')}${album.trackCount ? ` · ${Number(album.trackCount)} 首` : ''}</em>
             </span>
           </button>`).join('')}</div>`
      : '';
    els.page.innerHTML = `<div class="netease-playlists-head"><span>${pageState.playlists.length} 张歌单</span><em>点击打开，整张播放</em></div><div class="netease-playlist-grid">${items}</div>${albumBlock}`;
  }

  async function load(force = false) {
    if (pageState.loading) return;
    if (pageState.loaded && !force) return;
    pageState.loading = true;
    pageState.error = '';
    render();
    try {
      const status = await Qq.status();
      pageState.status = status;
      if (status.bound) {
        const data = await Qq.playlists();
        pageState.playlists = Array.isArray(data.playlists) ? data.playlists : [];
        if (data.me) pageState.status.me = data.me;
        // 收藏的专辑单独一路：失败不影响歌单显示。
        pageState.albums = await Qq.albums()
          .then((res) => (Array.isArray(res.albums) ? res.albums : []))
          .catch(() => []);
      } else {
        pageState.playlists = [];
        pageState.albums = [];
      }
      pageState.loaded = true;
    } catch (error) {
      pageState.error = error.message || '读取 QQ 音乐歌单失败。';
    } finally {
      pageState.loading = false;
      render();
    }
  }

  function activate() {
    if (!mounted) mount();
    render();
    if (!pageState.loaded && !pageState.loading) void load();
  }

  /* ── 登录 ─────────────────────────────────────────────────────── */

  function renderChannels() {
    const host = $('#qqChannels');
    if (!host) return;
    host.innerHTML = CHANNELS.map((channel) => `
      <button type="button" class="soft-btn${channel.id === qr.channel ? ' is-active' : ''}" data-qq-channel="${channel.id}">${esc(channel.label)}</button>
    `).join('');
  }

  function openLogin() {
    openSheet('qqLoginSheet');
    renderChannels();
    if (!qr.key) void startQr();
  }

  async function startQr() {
    if (qr.busy) return;
    qr.busy = true;
    const token = ++qr.token;
    if (els.qrBox) els.qrBox.innerHTML = '<p class="netease-qr__placeholder">正在生成二维码…</p>';
    if (els.qrStatus) els.qrStatus.textContent = '正在向 QQ 音乐申请二维码…';
    try {
      const created = await Qq.qrKey(qr.channel);
      if (token !== qr.token) return;
      qr.key = created.key;
      const image = await Qq.qrCreate(qr.key, qr.channel);
      if (token !== qr.token) return;
      if (els.qrBox) {
        els.qrBox.innerHTML = `<img src="${esc(image.qrimg)}" alt="QQ 音乐登录二维码">`;
      }
      if (els.qrStatus) {
        els.qrStatus.textContent = `用${CHANNELS.find((item) => item.id === qr.channel)?.label || '手机 QQ'}扫码`;
      }
      startPolling();
    } catch (error) {
      if (token !== qr.token) return;
      if (els.qrBox) els.qrBox.innerHTML = '<p class="netease-qr__placeholder">二维码生成失败</p>';
      if (els.qrStatus) els.qrStatus.textContent = error.message || '二维码生成失败。';
    } finally {
      qr.busy = false;
    }
  }

  function stopPolling() {
    if (qr.timer) { clearInterval(qr.timer); qr.timer = 0; }
  }

  function startPolling() {
    stopPolling();
    qr.timer = setInterval(() => { void pollQr(); }, 1600);
  }

  async function pollQr() {
    if (!qr.key) { stopPolling(); return; }
    try {
      const result = await Qq.qrCheck(qr.key, qr.channel);
      // 只有真的拿到账号（bound）才算连上。以前只判断 status==='ok'，
      // 服务端在"扫码已完成但凭证还没写好"时也会回 ok，于是界面弹了
      // "已连接"而账号其实没进来。现在以 bound 为准。
      if (result?.bound) {
        stopPolling();
        if (els.qrStatus) els.qrStatus.textContent = '登录成功，正在读取歌单…';
        qr.key = '';
        pageState.loaded = false;
        closeSheets();
        toast('QQ 音乐已连接。', 2600);
        await load(true);
        return;
      }
      if (result?.status === 'ok') {
        // 服务端说扫码成功但账号还没就绪：继续轮询，别提前宣布成功。
        if (els.qrStatus) els.qrStatus.textContent = '登录已完成，正在确认账号…';
        return;
      }
      if (result?.status === 'scanned' && els.qrStatus) els.qrStatus.textContent = '已扫码，请在手机上确认。';
      if (result?.status === 'failed' && els.qrStatus) els.qrStatus.textContent = result.message || '登录没有完成，换个通道再试。';
      if (result?.expire) {
        stopPolling();
        qr.key = '';
        if (els.qrStatus) els.qrStatus.textContent = '二维码已过期，点「刷新二维码」重来。';
      }
    } catch (error) {
      stopPolling();
      if (els.qrStatus) els.qrStatus.textContent = error.message || '查询扫码状态失败。';
    }
  }

  async function logout() {
    try {
      await Qq.logout();
    } catch { /* 断开失败也把界面复位 */ }
    pageState.status = { ...(pageState.status || {}), bound: false, me: null };
    pageState.playlists = [];
    pageState.loaded = true;
    render();
    toast('已断开 QQ 音乐。', 2200);
  }

  /* ── 歌单 / 搜索 ──────────────────────────────────────────────── */

  async function openPlaylist(id) {
    const token = ++detail.token;
    detail.id = id;
    detail.loading = true;
    detail.error = '';
    detail.tracks = [];
    if (els.plTitle) els.plTitle.textContent = '正在读取…';
    if (els.plMeta) els.plMeta.textContent = '';
    if (els.plCover) els.plCover.removeAttribute('src');
    if (els.trackList) els.trackList.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在读取曲目…</p></div>';
    if (els.plPlayAll) els.plPlayAll.disabled = true;
    openSheet('qqPlaylistSheet');
    try {
      const data = await Qq.playlist(id);
      if (token !== detail.token) return;
      detail.collection = data.collection || null;
      detail.tracks = Array.isArray(data.tracks) ? data.tracks : [];
      if (els.plCover) els.plCover.src = detail.collection?.cover || '/assets/gameui/music_player.png';
      if (els.plTitle) els.plTitle.textContent = detail.collection?.title || 'QQ 音乐歌单';
      if (els.plMeta) {
        els.plMeta.textContent = `${detail.collection?.creator || 'QQ 音乐'} · ${detail.tracks.length} 首`;
      }
      if (els.plPlayAll) els.plPlayAll.disabled = !detail.tracks.length;
      renderTracks();
    } catch (error) {
      if (token !== detail.token) return;
      detail.error = error.message || '读取歌单失败。';
      if (els.trackList) els.trackList.innerHTML = `<div class="netease-error"><p>${esc(detail.error)}</p></div>`;
    } finally {
      detail.loading = false;
    }
  }

  async function openAlbum(id) {
    const token = ++detail.token;
    detail.id = id;
    detail.loading = true;
    detail.error = '';
    detail.tracks = [];
    if (els.plTitle) els.plTitle.textContent = '正在读取专辑…';
    if (els.plMeta) els.plMeta.textContent = '';
    if (els.plCover) els.plCover.removeAttribute('src');
    if (els.trackList) els.trackList.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在读取曲目…</p></div>';
    if (els.plPlayAll) els.plPlayAll.disabled = true;
    openSheet('qqPlaylistSheet');
    try {
      const data = await Qq.album(id);
      if (token !== detail.token) return;
      detail.collection = data.collection || null;
      detail.tracks = Array.isArray(data.tracks) ? data.tracks : [];
      if (els.plCover) els.plCover.src = detail.collection?.cover || '/assets/gameui/music_player.png';
      if (els.plTitle) els.plTitle.textContent = detail.collection?.title || 'QQ 音乐专辑';
      if (els.plMeta) {
        els.plMeta.textContent = `${detail.collection?.creator || 'QQ 音乐'} · ${detail.tracks.length} 首`;
      }
      if (els.plPlayAll) els.plPlayAll.disabled = !detail.tracks.length;
      renderTracks();
    } catch (error) {
      if (token !== detail.token) return;
      detail.error = error.message || '读取专辑失败。';
      if (els.trackList) els.trackList.innerHTML = `<div class="netease-error"><p>${esc(detail.error)}</p></div>`;
    } finally {
      detail.loading = false;
    }
  }

  function renderTracks() {
    if (!els.trackList) return;
    if (!detail.tracks.length) {
      els.trackList.innerHTML = '<div class="netease-empty"><h3>这张歌单没有曲目</h3></div>';
      return;
    }
    els.trackList.innerHTML = detail.tracks.map((track, index) => `
      <button type="button" class="netease-track${String(track.id) === currentTrackId ? ' is-current' : ''}${String(track.id) === currentTrackId && currentPlaying ? ' is-playing' : ''}" data-qq-track-index="${index}" data-track-id="${esc(String(track.id))}">
        <span class="netease-track__no">${String(index + 1).padStart(2, '0')}</span>
        <span class="netease-track__main"><strong>${esc(track.title)}</strong><em>${esc(track.artist)} · ${esc(track.album)}</em></span>
        ${track.vip ? '<span class="netease-track__vip">VIP</span>' : ''}
        <span class="netease-track__dur">${fmtDuration(track.duration)}</span>
      </button>`).join('');
  }

  async function playFromDetail(index) {
    const track = detail.tracks[index];
    if (!track) return;
    const started = await onPlay?.(
      track,
      detail.tracks,
      detail.collection?.title || 'QQ 音乐歌单',
    );
    if (started) {
      currentTrackId = String(track.id);
      currentPlaying = true;
      renderTracks();
    }
  }

  function syncPlaying(trackId, playing) {
    currentTrackId = String(trackId || '');
    currentPlaying = Boolean(playing);
    if (!els.trackList || els.plSheet?.hidden) return;
    for (const row of els.trackList.querySelectorAll('.netease-track')) {
      const active = row.dataset.trackId === currentTrackId;
      row.classList.toggle('is-current', active);
      row.classList.toggle('is-playing', active && currentPlaying);
    }
  }

  async function runSearch(append = false) {
    const q = (els.searchInput?.value || '').trim();
    if (!q) { toast('先写一个歌名、歌手或专辑。', 2400); return; }
    if (searchState.loading) return;
    const token = ++searchState.token;
    searchState.loading = true;
    if (!append) { searchState.page = 1; searchState.tracks = []; }
    if (els.searchPanel) els.searchPanel.hidden = false;
    if (els.searchMeta) els.searchMeta.textContent = '正在搜索 QQ 音乐…';
    try {
      const data = await Qq.search(q, { page: searchState.page, limit: 30 });
      if (token !== searchState.token) return;
      searchState.q = q;
      searchState.total = Number(data.total) || 0;
      searchState.tracks = append ? [...searchState.tracks, ...(data.tracks || [])] : (data.tracks || []);
      renderSearch();
    } catch (error) {
      if (token !== searchState.token) return;
      if (els.searchMeta) els.searchMeta.textContent = error.message || '搜索失败。';
    } finally {
      searchState.loading = false;
    }
  }

  function renderSearch() {
    if (!els.searchMeta || !els.searchList) return;
    els.searchMeta.textContent = `「${searchState.q}」· ${searchState.total} 个结果 · 已显示 ${searchState.tracks.length}`;
    if (!searchState.tracks.length) {
      els.searchList.innerHTML = '<div class="netease-empty"><h3>没有找到</h3><p>换个关键词，或者去掉歌手名再搜。</p></div>';
      return;
    }
    els.searchList.innerHTML = searchState.tracks.map((track, index) => `
      <button type="button" class="netease-track${String(track.id) === currentTrackId ? ' is-current' : ''}" data-qq-search-index="${index}" data-track-id="${esc(String(track.id))}">
        <span class="netease-track__no">${String(index + 1).padStart(2, '0')}</span>
        <span class="netease-track__main"><strong>${esc(track.title)}</strong><em>${esc(track.artist)} · ${esc(track.album)}</em></span>
        ${track.vip ? '<span class="netease-track__vip">VIP</span>' : ''}
        <span class="netease-track__dur">${fmtDuration(track.duration)}</span>
      </button>`).join('');
  }

  function mount() {
    mounted = true;
    bind();
  }

  function bind() {
    document.addEventListener('click', (event) => {
      const action = event.target.closest('[data-qq]')?.dataset.qq;
      if (action === 'login') { openLogin(); return; }
      if (action === 'logout') { void logout(); return; }
      if (action === 'refresh') { pageState.loaded = false; void load(true); return; }
      if (action === 'search-focus') { els.searchInput?.focus(); return; }

      const channel = event.target.closest('[data-qq-channel]')?.dataset.qqChannel;
      if (channel) {
        qr.channel = channel;
        qr.key = '';
        stopPolling();
        renderChannels();
        void startQr();
        return;
      }
      const playlistId = event.target.closest('[data-qq-playlist]')?.dataset.qqPlaylist;
      if (playlistId) { void openPlaylist(playlistId); return; }
      const albumId = event.target.closest('[data-qq-album]')?.dataset.qqAlbum;
      if (albumId) { openAlbum(albumId); return; }

      const trackRow = event.target.closest('[data-qq-track-index]');
      if (trackRow) { void playFromDetail(Number(trackRow.dataset.qqTrackIndex)); return; }
      const searchRow = event.target.closest('[data-qq-search-index]');
      if (searchRow) {
        const track = searchState.tracks[Number(searchRow.dataset.qqSearchIndex)];
        if (track) void onPlay?.(track, searchState.tracks, 'QQ 音乐搜索');
      }
    });

    els.searchGo?.addEventListener('click', () => void runSearch());
    els.searchInput?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); void runSearch(); }
    });
    els.searchClose?.addEventListener('click', () => { if (els.searchPanel) els.searchPanel.hidden = true; });
    els.plPlayAll?.addEventListener('click', () => void playFromDetail(0));
    els.qrRefresh?.addEventListener('click', () => { qr.token += 1; stopPolling(); qr.key = ''; void startQr(); });
  }

  return {
    activate,
    syncPlaying,
    openLogin,
    reload: () => { pageState.loaded = false; return load(true); },
    stopPolling,
  };
}