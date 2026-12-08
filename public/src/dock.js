/**
 * The always-on-top desktop dock.
 *
 * Visibility is driven by the main process (cursor polling). This page owns
 * the dock's own subviews so casting does not depend on drawers rendered
 * underneath desktop icons in the wallpaper layer.
 */

const dockRoot = document.getElementById('wallpaperDock');
const panel = document.getElementById('wallpaperDockPanel');
const HIDE_HINT_MS = 400;

/* 收藏与主窗口共用同一份 localStorage（同源 anemone://library）：
 * 主界面点星、壁纸面板点星都写这里，storage 事件让两边立刻同步。 */
const FAVORITES_KEY = 'anemone.favoriteCharacters';
const FAVORITES_ONLY_KEY = 'anemone.castFavoritesOnly';

let visible = false;
let leaveTimer = 0;
let view = 'home';
let characters = null;
let favorites = readFavorites();
let favoritesOnly = readFavoritesOnly();

function readFavorites() {
  try {
    const raw = JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw.filter((id) => typeof id === 'string' && id) : []);
  } catch {
    return new Set();
  }
}

function writeFavorites(set) {
  favorites = set;
  try { localStorage.setItem(FAVORITES_KEY, JSON.stringify([...set])); } catch { /* 存储被禁用 */ }
}

function readFavoritesOnly() {
  try {
    return JSON.parse(localStorage.getItem(FAVORITES_ONLY_KEY) || 'false') === true;
  } catch {
    return false;
  }
}

function writeFavoritesOnly(on) {
  favoritesOnly = Boolean(on);
  try { localStorage.setItem(FAVORITES_ONLY_KEY, JSON.stringify(favoritesOnly)); } catch { /* 存储被禁用 */ }
}

function syncFavBar() {
  const toggle = document.getElementById('dockCastFavOnly');
  if (toggle) {
    toggle.classList.toggle('is-active', favoritesOnly);
    toggle.setAttribute('aria-pressed', String(favoritesOnly));
    toggle.title = favoritesOnly ? '显示全部角色' : '只看收藏的角色';
  }
  const count = document.getElementById('dockCastFavCount');
  if (count) {
    count.textContent = favorites.size ? String(favorites.size) : '';
    count.hidden = favorites.size === 0;
  }
}

const escapeHtml = (value) => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

function hidePanel() {
  setVisible(false);
  window.anemone?.dock?.hide?.();
}

function setVisible(next) {
  if (visible === next) return;
  visible = next;
  dockRoot.dataset.visible = next ? 'true' : 'false';
  if (!next) {
    setView('home');
    const search = document.getElementById('dockCastSearch');
    if (search) search.value = '';
  }
}

function setView(next) {
  view = next === 'cast' ? next : 'home';
  panel.querySelectorAll('[data-dock-view]').forEach((node) => {
    node.hidden = node.dataset.dockView !== view;
  });
  window.anemone?.dock?.setView?.(view);
  if (view === 'cast') {
    // 主界面随时可能改收藏：每次打开都重新读一次。
    favorites = readFavorites();
    favoritesOnly = readFavoritesOnly();
    void loadCharacters();
  }
}

async function loadCharacters() {
  if (characters) {
    renderCharacters();
    return;
  }
  const list = await window.anemone?.dock?.request?.('characters');
  characters = Array.isArray(list) ? list : [];
  renderCharacters();
}

function renderCharacters() {
  const host = document.getElementById('dockCastList');
  if (!host) return;
  const query = (document.getElementById('dockCastSearch')?.value || '').trim().toLocaleLowerCase();
  const base = favoritesOnly
    ? (characters || []).filter((character) => favorites.has(character.id))
    : (characters || []);
  const items = base.filter((character) => !query
    || [character.name, character.number, character.id]
      .some((value) => String(value || '').toLocaleLowerCase().includes(query)));
  syncFavBar();
  if (!items.length) {
    host.innerHTML = favoritesOnly
      ? `<p class="dock-empty">${query ? '收藏里没有符合条件的角色。' : '还没有收藏的角色。点角色右边的 ☆ 收藏。'}</p>`
      : '<p class="dock-empty">没有找到符合条件的角色。</p>';
    return;
  }
  host.innerHTML = items.map((character) => {
    const favored = favorites.has(character.id);
    const label = `${favored ? '取消收藏' : '收藏'}${character.name || ''}`;
    return `
    <div class="dock-item">
      <button type="button" class="dock-row" role="listitem" data-dock-choose="${escapeHtml(character.id)}">
        <img class="dock-row__thumb" src="${escapeHtml(character.thumb)}" alt="" loading="lazy" draggable="false">
        <span class="dock-row__copy"><strong>${escapeHtml(character.name)}</strong><small>No. ${String(character.number).padStart(3, '0')}</small></span>
      </button>
      <button type="button" class="dock-fav${favored ? ' is-on' : ''}" data-dock-fav="${escapeHtml(character.id)}"
        aria-pressed="${favored}" aria-label="${escapeHtml(label)}" title="${escapeHtml(favored ? '取消收藏' : '收藏')}">${favored ? '★' : '☆'}</button>
    </div>
  `;
  }).join('');
}

function back() {
  setView('home');
}

panel.addEventListener('click', (event) => {
  const open = event.target.closest('[data-dock-open]');
  if (open) { setView(open.dataset.dockOpen); return; }

  if (event.target.closest('[data-dock-back]')) { back(); return; }
  if (event.target.closest('[data-dock-close]')) { hidePanel(); return; }

  const choose = event.target.closest('[data-dock-choose]');
  if (choose) {
    window.anemone?.dock?.action?.(`choose:${choose.dataset.dockChoose}`);
    return;
  }

  const star = event.target.closest('[data-dock-fav]');
  if (star) {
    const id = star.dataset.dockFav;
    const next = new Set(favorites);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    writeFavorites(next);
    // 只看收藏时取消收藏，那一行要立刻消失；列表空了就显示空态。
    renderCharacters();
    return;
  }

  const favOnly = event.target.closest('#dockCastFavOnly');
  if (favOnly) {
    writeFavoritesOnly(!favoritesOnly);
    renderCharacters();
    return;
  }

  const item = event.target.closest('[data-dock]');
  if (!item) return;
  const action = item.dataset.dock;
  window.anemone?.dock?.action?.(action);
  if (action !== 'lyrics' && action !== 'settings') {
    hidePanel();
  }
});

document.getElementById('dockCastSearch')?.addEventListener('input', renderCharacters);

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (view === 'home') hidePanel();
  else back();
});

// 鼠标离开面板 → 通知主进程开始收起倒计时（主进程还会核对光标位置）。
document.addEventListener('mousemove', (event) => {
  if (!visible) return;
  const box = panel.getBoundingClientRect();
  const inside = event.clientX >= box.left && event.clientX <= box.right
    && event.clientY >= box.top && event.clientY <= box.bottom;
  if (inside) {
    clearTimeout(leaveTimer);
    leaveTimer = 0;
    return;
  }
  if (leaveTimer) return;
  leaveTimer = setTimeout(() => {
    leaveTimer = 0;
    // Subviews resize the window under the cursor, which can synthesize a
    // leave event. The main process polls the real cursor and still hides
    // once the pointer actually leaves the window.
    if (view === 'home') window.anemone?.dock?.setInteractive?.(false);
  }, HIDE_HINT_MS);
}, { passive: true });

window.anemone?.dock?.onVisible?.((next) => setVisible(Boolean(next)));

// 主界面改了收藏 / 只看收藏：这个窗口立刻跟上，不用重新打开。
window.addEventListener('storage', (event) => {
  if (event.key === FAVORITES_KEY) {
    favorites = readFavorites();
    if (view === 'cast') renderCharacters();
  } else if (event.key === FAVORITES_ONLY_KEY) {
    favoritesOnly = readFavoritesOnly();
    if (view === 'cast') renderCharacters();
  }
});

window.anemone?.dock?.onState?.((state) => {
  const lyrics = panel.querySelector('[data-dock="lyrics"]');
  if (lyrics) {
    const on = state?.lyricsVisible !== false;
    lyrics.classList.toggle('is-off', !on);
    lyrics.setAttribute('aria-pressed', String(on));
  }
});
