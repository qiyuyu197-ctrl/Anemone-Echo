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

let visible = false;
let leaveTimer = 0;
let view = 'home';
let characters = null;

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
  if (view === 'cast') void loadCharacters();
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
  const items = (characters || []).filter((character) => !query
    || [character.name, character.number, character.id]
      .some((value) => String(value || '').toLocaleLowerCase().includes(query)));
  if (!items.length) {
    host.innerHTML = '<p class="dock-empty">没有找到符合条件的角色。</p>';
    return;
  }
  host.innerHTML = items.map((character) => `
    <button type="button" class="dock-row" role="listitem" data-dock-choose="${escapeHtml(character.id)}">
      <img class="dock-row__thumb" src="${escapeHtml(character.thumb)}" alt="" loading="lazy" draggable="false">
      <span class="dock-row__copy"><strong>${escapeHtml(character.name)}</strong><small>No. ${String(character.number).padStart(3, '0')}</small></span>
    </button>
  `).join('');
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

window.anemone?.dock?.onState?.((state) => {
  const lyrics = panel.querySelector('[data-dock="lyrics"]');
  if (lyrics) {
    const on = state?.lyricsVisible !== false;
    lyrics.classList.toggle('is-off', !on);
    lyrics.setAttribute('aria-pressed', String(on));
  }
});
