/**
 * 置顶 dock 窗口的页面逻辑。
 *
 * 显隐完全由主进程决定（它轮询光标位置 + 判断光标下是不是桌面），这里只负责：
 *   - 收到 dock:visible 就显示/隐藏面板；
 *   - 按钮点击转给主窗口执行；
 *   - 鼠标离开面板时告诉主进程（让它开始收起倒计时）。
 */
const dock = document.getElementById('wallpaperDock');
const panel = document.getElementById('wallpaperDockPanel');
const HIDE_HINT_MS = 400;

let visible = false;
let leaveTimer = 0;

// 调试用：CDP 里读当前面板状态。
window.__dockState = () => ({ visible, interactive: visible });

function setVisible(next) {
  if (visible === next) return;
  visible = next;
  dock.dataset.visible = next ? 'true' : 'false';
}

panel.addEventListener('click', (event) => {
  const item = event.target.closest('[data-dock]');
  if (!item) return;
  const action = item.dataset.dock;
  window.anemone?.dock?.action?.(action);
  if (action !== 'lyrics' && action !== 'pause') {
    setVisible(false);
    window.anemone?.dock?.setInteractive?.(false);
  }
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
    window.anemone?.dock?.setInteractive?.(false);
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
  const pause = panel.querySelector('[data-dock="pause"]');
  if (pause) {
    // 播放中显示"暂停"，暂停时显示"播放"。
    const playing = state?.playing === true;
    pause.querySelector('span').textContent = playing ? '暂停' : '播放';
    pause.setAttribute('aria-pressed', String(!playing));
  }
});