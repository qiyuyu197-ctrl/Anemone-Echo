/**
 * NetEase Cloud Music client + "歌单" page.
 * All requests go through the local library API (/api/netease/...), which
 * keeps the login cookie on the server side and resolves audio URLs per play.
 */
import { $, esc, fmtTime } from './util.js';

async function raw(path, options = {}) {
  const response = await fetch(`/api/netease${path}`, { cache: 'no-store', ...options });
  const data = await response.json().catch(() => null);
  return { response, data };
}

async function api(path, options = {}) {
  const { response, data } = await raw(path, options);
  if (!response.ok || data?.ok === false) {
    const error = new Error(data?.error || `网易云接口返回 HTTP ${response.status}`);
    error.status = response.status;
    error.code = Number(data?.code) || 0;
    throw error;
  }
  return data;
}

export const Netease = {
  async status() {
    return api('/status');
  },
  async startQr() {
    return api('/qr');
  },
  async checkQr(key, state) {
    const { data } = await raw(`/qr/check?key=${encodeURIComponent(key)}&state=${encodeURIComponent(state)}`);
    return data || { ok: false, status: 'error', error: '扫码接口没有返回内容。' };
  },
  async bindCookie(cookie) {
    return api('/cookie', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookie }),
    });
  },
  async logout() {
    return api('/logout', { method: 'POST' });
  },
  async refresh() {
    return api('/refresh');
  },
  async playlists() {
    return api('/playlists');
  },
  async albums({ limit = 60, offset = 0 } = {}) {
    return api(`/albums?limit=${limit}&offset=${offset}`);
  },
  async album(id) {
    return api(`/album?id=${encodeURIComponent(id)}`);
  },
  async playlist(id) {
    return api(`/playlist?id=${encodeURIComponent(id)}&limit=500`);
  },
  async search(q, { limit = 30, offset = 0 } = {}) {
    return api(`/search?q=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}`);
  },
  async trackInfo(id) {
    return api(`/track-info?id=${encodeURIComponent(id)}`);
  },
  async lyric(id) {
    return api(`/lyric?id=${encodeURIComponent(id)}`);
  },
  audioUrl(id) {
    return `/api/netease/audio?id=${encodeURIComponent(id)}`;
  },
};

const fmtDuration = (seconds) => fmtTime(Math.max(0, Math.round(Number(seconds) || 0)));

export function createNeteasePage({ openSheet, closeSheets, toast, onPlay }) {
  const els = {
    page: $('#neteasePage'),
    tools: $('#neteaseAccountTools'),
    loginSheet: $('#neteaseLoginSheet'),
    qrBox: $('#neteaseQrBox'),
    qrStatus: $('#neteaseQrStatus'),
    qrRefresh: $('#neteaseQrRefresh'),
    risk: $('#neteaseRiskNotice'),
    cookieInput: $('#neteaseCookieInput'),
    cookieStatus: $('#neteaseCookieStatus'),
    cookieSubmit: $('#neteaseCookieSubmit'),
    playlistSheet: $('#neteasePlaylistSheet'),
    plCover: $('#neteasePlCover'),
    plTitle: $('#neteasePlTitle'),
    plMeta: $('#neteasePlMeta'),
    plPlayAll: $('#neteasePlayAll'),
    trackList: $('#neteaseTrackList'),
    searchInput: $('#neteaseSearchInput'),
    searchGo: $('#neteaseSearchGo'),
    searchPanel: $('#neteaseSearchPanel'),
    searchMeta: $('#neteaseSearchMeta'),
    searchList: $('#neteaseSearchList'),
    searchMore: $('#neteaseSearchMore'),
    searchMoreBtn: $('#neteaseSearchMoreBtn'),
    searchClose: $('#neteaseSearchClose'),
  };
  const search = {
    q: '',
    songs: [],
    total: 0,
    offset: 0,
    loading: false,
    error: '',
    token: 0,
  };
  const page = {
    status: null,
    playlists: [],
    albums: [],
    loading: false,
    loaded: false,
    error: '',
  };
  const detail = {
    id: '',
    collection: null,
    loading: false,
    error: '',
    token: 0,
  };
  const qr = { key: '', state: '', timer: 0, busy: false, expiresAt: 0, token: 0 };
  let currentTrackId = '';
  let currentPlaying = false;
  let mounted = false;

  const isBound = () => Boolean(page.status?.bound);

  function render() {
    if (els.risk) els.risk.textContent = page.status?.riskNotice || '';
    renderTools();
    renderBody();
  }

  function renderTools() {
    if (!els.tools) return;
    if (isBound()) {
      const me = page.status?.me || {};
      els.tools.innerHTML = `
        <span class="netease-account">
          <img class="netease-account__avatar" src="${esc(me.avatarUrl || '/assets/gameui/music_player.png')}" alt="">
          <span class="netease-account__copy"><b>${esc(me.nickname || '已连接')}</b><em>UID ${esc(me.uid || '—')}</em></span>
        </span>
        <button type="button" class="soft-btn" data-ne="refresh">刷新</button>
        <button type="button" class="soft-btn" data-ne="logout">断开</button>
      `;
      return;
    }
    els.tools.innerHTML = `
      <span class="netease-account netease-account--empty"><span class="netease-account__dot"></span><span class="netease-account__copy"><b>未连接网易云</b><em>扫码或 Cookie 登录</em></span></span>
      <button type="button" class="action-btn action-btn--primary" data-ne="login">连接网易云</button>
    `;
  }

  function renderBody() {
    if (!els.page) return;
    if (page.loading && !page.loaded) {
      els.page.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在读取网易云歌单…</p></div>';
      return;
    }
    if (page.error && !isBound()) {
      els.page.innerHTML = `
        <div class="netease-error">
          <p>${esc(page.error)}</p>
          <div class="netease-error__acts">
            <button type="button" class="action-btn action-btn--primary" data-ne="login">连接网易云</button>
            <button type="button" class="soft-btn" data-ne="refresh">重试</button>
          </div>
        </div>`;
      return;
    }
    if (page.error && isBound() && !page.playlists.length) {
      els.page.innerHTML = `
        <div class="netease-error">
          <p>${esc(page.error)}</p>
          <div class="netease-error__acts"><button type="button" class="soft-btn" data-ne="refresh">重试</button></div>
        </div>`;
      return;
    }
    if (!isBound()) {
      els.page.innerHTML = `
        <section class="netease-hero-card">
          <span class="netease-hero-card__art"><img src="/assets/gameui/music_player.png" alt=""></span>
          <div class="netease-hero-card__copy">
            <span class="eyebrow">CONNECT YOUR CLOUD</span>
            <h3>把网易云歌单带进回声舞台</h3>
            <p>连接后，你账号里的歌单会出现在这里；点开歌单、点一首歌，就会接着底部的播放器播放。音频通过本机代理，不会把 Cookie 交给浏览器。</p>
            <div class="netease-hero-card__acts">
              <button type="button" class="action-btn action-btn--primary" data-ne="login">扫码登录</button>
              <button type="button" class="soft-btn" data-ne="login-cookie">用 Cookie 登录</button>
            </div>
          </div>
        </section>
        <div class="netease-empty-note" id="neteaseEmptyNote">
          <span>NETEASE CLOUD · 歌单 / 我喜欢 / 收藏歌单</span>
          <p>登录凭据只保存在本机，并使用 AES-256-GCM 加密。第三方登录有可能触发网易云风控，介意的话请用小号。</p>
        </div>`;
      return;
    }
    if (!page.playlists.length) {
      els.page.innerHTML = `
        <div class="netease-empty">
          <img src="/assets/gameui/music_player.png" alt="">
          <h3>这个账号还没有可见歌单</h3>
          <p>网易云账号里暂时没有歌单，或者歌单列表被风控限制了。可以点右上角「刷新」再试一次。</p>
        </div>`;
      return;
    }
    const items = page.playlists.map((item) => {
      const count = Number(item.trackCount) || 0;
      const tag = Number(item.specialType) === 5 ? '<span class="netease-playlist__tag">我喜欢</span>' : '';
      const cover = item.cover
        ? `<img src="${esc(item.cover)}" alt="" loading="lazy">`
        : '<span class="netease-playlist__fallback">♪</span>';
      return `<button type="button" class="netease-playlist" data-playlist="${esc(String(item.id))}" data-playlist-name="${esc(item.name || '')}" data-playlist-cover="${esc(item.cover || '')}">
        <span class="netease-playlist__cover">${cover}</span>
        <span class="netease-playlist__main">
          <strong title="${esc(item.name || '未命名歌单')}">${esc(item.name || '未命名歌单')}</strong>
          <em>${esc(item.creator || '网易云音乐')} · ${count} 首</em>
        </span>
        ${tag}
      </button>`;
    }).join('');
    const albums = Array.isArray(page.albums) ? page.albums : [];
    const albumBlock = albums.length
      ? `<div class="netease-playlists-head"><span>${albums.length} 张收藏专辑</span><em>收藏的专辑</em></div>
         <div class="netease-album-grid">${albums.map((album) => {
           const cover = album.cover
             ? `<img src="${esc(album.cover)}" alt="" loading="lazy">`
             : '<span class="netease-album__fallback">◎</span>';
           const meta = [album.artist || '未知歌手', Number(album.trackCount) ? `${Number(album.trackCount)} 首` : ''].filter(Boolean).join(' · ');
           return `<button type="button" class="netease-album" data-album="${esc(String(album.id))}" data-album-name="${esc(album.name || '')}" data-album-cover="${esc(album.cover || '')}">
             <span class="netease-album__cover">${cover}</span>
             <span class="netease-album__main">
               <strong>${esc(album.name || '未命名专辑')}</strong>
               <em>${esc(meta)}</em>
             </span>
           </button>`;
         }).join('')}</div>`
      : '';
    els.page.innerHTML = `<div class="netease-playlists-head"><span>${page.playlists.length} 张歌单</span><em>点击打开，整张播放</em></div><div class="netease-playlist-grid">${items}</div>${albumBlock}`;
  }

  async function load(force = false) {
    if (page.loading) return;
    if (page.loaded && !force) return;
    page.loading = true;
    page.error = '';
    render();
    try {
      const status = await Netease.status();
      page.status = status;
      if (status.bound) {
        try {
          const refreshed = await Netease.refresh();
          if (refreshed?.me) page.status.me = refreshed.me;
        } catch (error) {
          if (error.status === 401) {
            page.status = { ...status, bound: false, me: null };
            page.error = error.message || '网易云登录已失效，请重新连接。';
          } else {
            page.error = error.message || '校验网易云登录失败。';
          }
        }
        if (isBound()) {
          const data = await Netease.playlists();
          page.playlists = Array.isArray(data.playlists) ? data.playlists : [];
          if (data.me) page.status.me = data.me;
          // 收藏的专辑单独一路：失败不影响歌单显示。
          page.albums = await Netease.albums()
            .then((res) => (Array.isArray(res.albums) ? res.albums : []))
            .catch(() => []);
        }
      } else {
        page.playlists = [];
        page.albums = [];
      }
      page.loaded = true;
    } catch (error) {
      page.error = error.message || '读取网易云歌单失败。';
      page.status = page.status || { bound: false };
    } finally {
      page.loading = false;
      if (els.risk) els.risk.textContent = page.status?.riskNotice || '';
      render();
    }
  }

  function activate() {
    if (!mounted) mount();
    render();
    if (!page.loaded && !page.loading) void load();
  }

  function openLogin(tab = 'qr') {
    openSheet('neteaseLoginSheet');
    showLoginTab(tab);
    if (tab === 'qr' && !qr.key) void startQr();
    else if (tab === 'cookie') els.cookieInput?.focus();
  }

  function showLoginTab(tab) {
    for (const button of document.querySelectorAll('[data-netease-tab]')) {
      button.classList.toggle('is-active', button.dataset.neteaseTab === tab);
    }
    for (const pane of document.querySelectorAll('[data-netease-page]')) {
      pane.hidden = pane.dataset.neteasePage !== tab;
    }
    if (tab === 'cookie') {
      els.cookieStatus.textContent = '';
      els.cookieInput?.focus();
    }
  }

  function stopQr() {
    qr.token += 1;
    if (qr.timer) clearInterval(qr.timer);
    qr.timer = 0;
    qr.busy = false;
  }

  async function startQr() {
    stopQr();
    const token = ++qr.token;
    qr.key = '';
    qr.state = '';
    if (els.qrBox) els.qrBox.innerHTML = '<p class="netease-qr__placeholder">正在生成二维码…</p>';
    if (els.qrStatus) els.qrStatus.textContent = '正在向网易云申请二维码…';
    if (els.qrRefresh) els.qrRefresh.disabled = true;
    try {
      const data = await Netease.startQr();
      if (token !== qr.token || els.loginSheet?.hidden) return;
      qr.key = data.key;
      qr.state = data.state;
      qr.expiresAt = Date.now() + (Number(data.expiresIn) || 180) * 1000;
      if (els.qrBox) els.qrBox.innerHTML = data.svg || '<p class="netease-qr__placeholder">二维码生成失败。</p>';
      if (els.qrStatus) els.qrStatus.textContent = '请用网易云音乐 App 扫码登录 · 二维码 3 分钟内有效';
      qr.timer = setInterval(() => { void checkQr(); }, 1900);
    } catch (error) {
      if (token !== qr.token) return;
      if (els.qrStatus) els.qrStatus.textContent = error.message || '二维码生成失败，请稍后刷新。';
    } finally {
      if (token === qr.token) {
        if (els.qrRefresh) els.qrRefresh.disabled = false;
      }
    }
  }

  async function checkQr() {
    if (!qr.key || qr.busy) return;
    if (Date.now() > qr.expiresAt) {
      stopQr();
      if (els.qrStatus) els.qrStatus.textContent = '二维码已过期，请刷新后重新扫码。';
      return;
    }
    const token = qr.token;
    qr.busy = true;
    try {
      const data = await Netease.checkQr(qr.key, qr.state);
      if (token !== qr.token) return;
      if (data.bound) {
        stopQr();
        if (els.qrStatus) els.qrStatus.textContent = '已连接，正在读取歌单…';
        toast?.('已连接网易云账号', 2800);
        closeSheets?.();
        page.loaded = false;
        void load(true);
        return;
      }
      if (data.status === 'scanned') {
        if (els.qrStatus) els.qrStatus.textContent = '已扫码，请在手机上确认登录…';
      } else if (data.status === 'waiting') {
        if (els.qrStatus) els.qrStatus.textContent = '等待扫码 · 用网易云音乐 App 扫一扫';
      } else if (data.status === 'expired') {
        stopQr();
        if (els.qrStatus) els.qrStatus.textContent = '二维码已过期，请刷新后重新扫码。';
      } else if (data.status === 'risk') {
        stopQr();
        if (els.qrStatus) els.qrStatus.textContent = data.error || '网易云触发了风控，请稍后重试或改用 Cookie 登录。';
      } else if (data.status === 'error' || data.status === 'network') {
        if (els.qrStatus) els.qrStatus.textContent = data.error || '扫码状态读取失败，稍后会自动重试。';
      }
    } catch (error) {
      if (els.qrStatus) els.qrStatus.textContent = error.message || '扫码状态读取失败。';
    } finally {
      qr.busy = false;
    }
  }

  async function bindCookie() {
    const value = String(els.cookieInput?.value || '').trim();
    if (!value) {
      els.cookieStatus.textContent = '请先粘贴 MUSIC_U=… Cookie。';
      return;
    }
    els.cookieSubmit.disabled = true;
    els.cookieStatus.textContent = '正在验证 Cookie…';
    try {
      await Netease.bindCookie(value);
      toast?.('已连接网易云账号', 2800);
      closeSheets?.();
      page.loaded = false;
      void load(true);
    } catch (error) {
      els.cookieStatus.textContent = error.message || 'Cookie 登录失败。';
    } finally {
      els.cookieSubmit.disabled = false;
    }
  }

  async function logout() {
    if (!window.confirm('断开网易云的连接？本机保存的登录凭据会被清除。')) return;
    try {
      await Netease.logout();
      page.status = { ...(page.status || {}), bound: false, me: null };
      page.playlists = [];
      page.loaded = true;
      page.error = '';
      toast?.('已断开网易云连接', 2400);
      render();
    } catch (error) {
      toast?.(`断开失败：${error.message}`, 4000);
    }
  }

  function showDetailCover(url) {
    const wrap = els.plCover?.closest('.netease-pl-cover');
    if (!els.plCover) return;
    if (url) els.plCover.src = url;
    else els.plCover.removeAttribute('src');
    els.plCover.hidden = !url;
    if (wrap) wrap.hidden = !url;
  }

  function openPlaylist(id, name = '', cover = '') {
    detail.id = String(id);
    detail.collection = null;
    detail.loading = true;
    detail.error = '';
    openSheet('neteasePlaylistSheet');
    els.plTitle.textContent = name || '正在读取歌单…';
    els.plMeta.textContent = '网易云歌单';
    showDetailCover(cover);
    els.plPlayAll.disabled = true;
    els.trackList.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在展开歌单…</p></div>';
    const token = ++detail.token;
    void Netease.playlist(detail.id).then((data) => {
      if (token !== detail.token) return;
      detail.collection = data.collection || null;
      detail.loading = false;
      renderDetail();
    }).catch((error) => {
      if (token !== detail.token) return;
      detail.loading = false;
      detail.error = error.message || '读取歌单失败。';
      els.trackList.innerHTML = `<div class="netease-error"><p>${esc(detail.error)}</p><div class="netease-error__acts"><button type="button" class="soft-btn" data-ne="retry-detail">重试</button></div></div>`;
    });
  }

  /**
   * 收藏的专辑详情。复用歌单那套详情面板：把曲目挂到 collection.tracks 上，
   * renderDetail / playDetail 就能原样工作。
   */
  function openAlbum(id, name = '', cover = '') {
    detail.id = String(id);
    detail.collection = null;
    detail.loading = true;
    detail.error = '';
    openSheet('neteasePlaylistSheet');
    els.plTitle.textContent = name || '正在读取专辑…';
    els.plMeta.textContent = '网易云专辑';
    showDetailCover(cover);
    els.plPlayAll.disabled = true;
    els.trackList.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在展开专辑…</p></div>';
    const token = ++detail.token;
    void Netease.album(id).then((data) => {
      if (token !== detail.token) return;
      const collection = data.collection || {};
      detail.collection = {
        ...collection,
        kind: 'album',
        tracks: Array.isArray(data.tracks) ? data.tracks : [],
      };
      detail.loading = false;
      renderDetail();
    }).catch((error) => {
      if (token !== detail.token) return;
      detail.loading = false;
      detail.error = error.message || '读取专辑失败。';
      els.trackList.innerHTML = `<div class="netease-error"><p>${esc(detail.error)}</p></div>`;
    });
  }

  function renderDetail() {
    const collection = detail.collection;
    if (!collection) return;    els.plTitle.textContent = collection.title || '未命名歌单';
    els.plMeta.textContent = `${collection.creator || '网易云音乐'} · ${collection.tracks?.length || 0} 首`;
    showDetailCover(collection.cover);
    els.plPlayAll.disabled = !collection.tracks?.length;
    if (!collection.tracks?.length) {
      els.trackList.innerHTML = '<div class="netease-empty netease-empty--sheet"><h3>这张歌单没有可显示的曲目</h3><p>可能是私密歌单、版权限制或接口风控。</p></div>';
      return;
    }
    els.trackList.innerHTML = `<div class="netease-track-list">
      ${collection.tracks.map((track, index) => `<button type="button" class="netease-track${String(track.id) === currentTrackId ? ' is-current' : ''}${String(track.id) === currentTrackId && currentPlaying ? ' is-playing' : ''}" data-track-index="${index}" data-track-id="${esc(String(track.id))}">
        <span class="netease-track__no">${String(index + 1).padStart(2, '0')}</span>
        <span class="netease-track__main"><strong>${esc(track.title || '未命名')}</strong><em>${esc(track.artist || '')}${track.album ? ` · ${esc(track.album)}` : ''}</em></span>
        <span class="netease-track__dur">${fmtDuration(track.duration)}</span>
        <span class="netease-track__state" aria-hidden="true"><i></i><i></i><i></i></span>
      </button>`).join('')}
    </div>`;
  }

  async function playDetail(index) {
    const tracks = detail.collection?.tracks || [];
    const track = tracks[Number(index)];
    if (!track) return;
    try {
      const started = await onPlay?.(track, tracks, detail.collection?.title || '网易云歌单');
      if (started) syncPlaying(track.id, true);
    } catch (error) {
      toast?.(`播放失败：${error?.message || error}`, 4200);
    }
  }

  async function playAll() {
    const tracks = detail.collection?.tracks || [];
    if (!tracks.length) return;
    try {
      const started = await onPlay?.(tracks[0], tracks, detail.collection?.title || '网易云歌单');
      if (started) syncPlaying(tracks[0].id, true);
    } catch (error) {
      toast?.(`播放失败：${error?.message || error}`, 4200);
    }
  }

  function syncPlaying(trackId, playing = true) {
    currentTrackId = trackId ? String(trackId) : '';
    currentPlaying = Boolean(trackId) && playing !== false;
    for (const row of document.querySelectorAll('#neteaseTrackList .netease-track')) {
      const current = currentTrackId && row.dataset.trackId === currentTrackId;
      row.classList.toggle('is-current', Boolean(current));
      row.classList.toggle('is-playing', Boolean(current) && currentPlaying);
    }
  }

  /* ---- 搜索 ------------------------------------------------------------- */

  function renderSearch() {
    if (!els.searchPanel) return;
    const hasQuery = Boolean(search.q);
    els.searchPanel.hidden = !hasQuery && !search.loading && !search.error;
    if (!hasQuery) return;
    if (search.loading && !search.songs.length) {
      els.searchMeta.textContent = `正在搜索「${search.q}」…`;
      els.searchList.innerHTML = '<div class="archive-detail-loading"><span></span><p>正在向网易云搜索…</p></div>';
      els.searchMore.hidden = true;
      return;
    }
    if (search.error && !search.songs.length) {
      els.searchMeta.textContent = `搜索「${search.q}」失败`;
      els.searchList.innerHTML = `<div class="netease-error"><p>${esc(search.error)}</p><div class="netease-error__acts"><button type="button" class="soft-btn" data-search="retry">重试</button></div></div>`;
      els.searchMore.hidden = true;
      return;
    }
    if (!search.songs.length) {
      els.searchMeta.textContent = `没有找到「${search.q}」`;
      els.searchList.innerHTML = '<div class="netease-empty netease-empty--inline"><h3>没搜到相关曲目</h3><p>换个关键词，或者试试歌手名 / 专辑名。</p></div>';
      els.searchMore.hidden = true;
      return;
    }
    els.searchMeta.textContent = `「${search.q}」· 找到 ${search.total} 首，已显示 ${search.songs.length} 首`;
    els.searchList.innerHTML = search.songs.map((track, index) => {
      const vip = Number(track.fee) === 1 ? '<span class="netease-track__vip">VIP</span>' : '';
      return `<button type="button" class="netease-track${String(track.id) === currentTrackId ? ' is-current' : ''}${String(track.id) === currentTrackId && currentPlaying ? ' is-playing' : ''}" data-search-index="${index}" data-track-id="${esc(String(track.id))}">
      <span class="netease-track__no">${String(index + 1).padStart(2, '0')}</span>
      <span class="netease-track__main"><strong>${esc(track.title || track.name || '未命名')}${vip}</strong><em>${esc(track.artist || '')}${track.album ? ` · ${esc(track.album)}` : ''}</em></span>
      <span class="netease-track__dur">${fmtDuration(track.duration)}</span>
      <span class="netease-track__state" aria-hidden="true"><i></i><i></i><i></i></span>
    </button>`;
    }).join('');
    els.searchMore.hidden = search.songs.length >= search.total;
  }

  async function runSearch(q, { append = false } = {}) {
    const keyword = String(q || '').trim();
    if (!keyword) return;
    const token = ++search.token;
    search.q = keyword;
    search.error = '';
    search.loading = true;
    if (!append) {
      search.songs = [];
      search.total = 0;
      search.offset = 0;
    }
    renderSearch();
    try {
      const data = await Netease.search(keyword, { limit: 30, offset: search.offset });
      if (token !== search.token) return;
      const songs = (data.songs || []).map((song) => ({
        ...song,
        title: song.name || song.title || '',
      }));
      search.songs = append ? [...search.songs, ...songs] : songs;
      search.total = Number(data.total) || search.songs.length;
      search.offset = search.songs.length;
      search.loading = false;
      renderSearch();
    } catch (error) {
      if (token !== search.token) return;
      search.loading = false;
      search.error = error.message || '搜索失败。';
      renderSearch();
    }
  }

  function closeSearch() {
    search.token += 1;
    search.q = '';
    search.songs = [];
    search.total = 0;
    search.offset = 0;
    search.loading = false;
    search.error = '';
    if (els.searchPanel) els.searchPanel.hidden = true;
    if (els.searchInput) els.searchInput.value = '';
  }

  async function playSearchTrack(index) {
    const track = search.songs[Number(index)];
    if (!track) return;
    try {
      const started = await onPlay?.(track, search.songs, '网易云搜索');
      if (started) syncPlaying(track.id, true);
      renderSearch();
    } catch (error) {
      toast?.(`播放失败：${error?.message || error}`, 4200);
    }
  }

  function mount() {
    if (mounted) return;
    mounted = true;
    els.searchGo?.addEventListener('click', () => { void runSearch(els.searchInput?.value); });
    els.searchInput?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      void runSearch(els.searchInput.value);
    });
    els.searchClose?.addEventListener('click', closeSearch);
    els.searchMoreBtn?.addEventListener('click', () => { void runSearch(search.q, { append: true }); });
    els.searchList?.addEventListener('click', (event) => {
      if (event.target.closest('[data-search="retry"]')) { void runSearch(search.q); return; }
      const row = event.target.closest('[data-search-index]');
      if (row) void playSearchTrack(row.dataset.searchIndex);
    });
    els.tools?.addEventListener('click', (event) => {
      const action = event.target.closest('[data-ne]')?.dataset.ne;
      if (!action) return;
      if (action === 'login') openLogin('qr');
      else if (action === 'login-cookie') openLogin('cookie');
      else if (action === 'refresh') { page.loaded = false; void load(true); }
      else if (action === 'logout') void logout();
    });
    els.page?.addEventListener('click', (event) => {
      const action = event.target.closest('[data-ne]')?.dataset.ne;
      if (action === 'login') { openLogin('qr'); return; }
      if (action === 'login-cookie') { openLogin('cookie'); return; }
      if (action === 'refresh') { page.loaded = false; void load(true); return; }
      if (action === 'retry-detail') { if (detail.id) openPlaylist(detail.id, detail.collection?.title, detail.collection?.cover); return; }
      const playlist = event.target.closest('[data-playlist]');
      if (playlist) {
        openPlaylist(playlist.dataset.playlist, playlist.dataset.playlistName, playlist.dataset.playlistCover);
        return;
      }
      const album = event.target.closest('[data-album]');
      if (album) {
        openAlbum(album.dataset.album, album.dataset.albumName, album.dataset.albumCover);
      }
    });
    els.trackList?.addEventListener('click', (event) => {
      const row = event.target.closest('[data-track-index]');
      if (row) playDetail(row.dataset.trackIndex);
    });
    els.plPlayAll?.addEventListener('click', playAll);
    for (const button of document.querySelectorAll('[data-netease-tab]')) {
      button.addEventListener('click', () => showLoginTab(button.dataset.neteaseTab));
    }
    els.qrRefresh?.addEventListener('click', () => { void startQr(); });
    els.cookieSubmit?.addEventListener('click', () => { void bindCookie(); });
    els.cookieInput?.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        void bindCookie();
      }
    });
    if (els.loginSheet) {
      new MutationObserver(() => { if (els.loginSheet.hidden) stopQr(); })
        .observe(els.loginSheet, { attributes: true, attributeFilter: ['hidden'] });
    }
    render();
  }

  return {
    mount,
    activate,
    syncPlaying,
    refresh: () => { page.loaded = false; return load(true); },
  };
}
