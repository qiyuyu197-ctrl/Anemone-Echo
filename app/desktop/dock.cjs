'use strict';

/**
 * 壁纸模式的右上角面板：独立置顶小窗，只在"光标在桌面上、且靠到右上角"时才出现。
 *
 * 为什么这么绕：壁纸窗口挂在 Progman 的图标层下面，桌面图标或任何应用窗口盖住右上角时，
 * 那块区域的点击属于上层窗口，画在壁纸里的面板根本点不到。所以面板必须是置顶窗。
 *
 * 又因为 setIgnoreMouseEvents 在"透明 + 置顶 + 无焦点"这套组合下切换不稳，
 * 这里换个更直接的办法：窗口始终可点击，但**平时完全隐藏**（hide），
 * 由主进程轮询光标位置决定什么时候 show 出来——不依赖窗口自己收鼠标事件。
 *
 * 界面缩放：面板是固定尺寸窗口，外框、热区、页面缩放都要跟着主进程的倍率走，
 * 否则大屏上要么内容被裁、要么右上角一大片都是热区。
 */

const { BrowserWindow } = require('electron');
const path = require('node:path');

/** 每个子视图各自的窗口尺寸（逻辑像素，未乘界面缩放）。 */
const VIEW_SIZES = Object.freeze({
  home: { width: 300, height: 386 },
  cast: { width: 380, height: 660 },
  playlist: { width: 440, height: 660 },
});
/** 右上角热区（屏幕坐标，从窗口右上角往内量）。 */
const HOT_SIZE = 56;
const HIDE_DELAY_MS = 1200;
const POLL_MS = 100;
/** 面板没显示时不必 100ms 一次：光标扫过右上角再快也够用。 */
const POLL_IDLE_MS = 280;
/** 显式关闭后的冷却：光标一直赖在热区里时，最多这么久之后允许再次弹出。 */
const DISMISS_COOLDOWN_MS = 1800;

function createDockWindow({
  app, screen, url, onAction, isDesktopCursor, getUiScale = () => 100,
  // 面板贴在「壁纸那块屏」的右上角；没给就退回主显示器。
  getArea = null,
  log = console,
}) {
  let win = null;
  let shown = false;
  let hideTimer = null;
  let pollTimer = null;
  let probing = false;
  let view = 'home';
  // An explicit close must not be undone by the hot-zone poll while the cursor
  // is still sitting in the corner. Re-arm only after the cursor leaves it.
  let dismissed = false;
  /** 显式关闭后的冷却计时：到点强制解除 dismissed，避免光标卡在热区里导致面板再也出不来。 */
  let dismissedResetTimer = null;

  /** 界面缩放（主进程给的百分比）。固定尺寸的窗口要连外框一起放大。 */
  function scaleFactor() {
    const percent = Number(typeof getUiScale === 'function' ? getUiScale() : getUiScale);
    if (!Number.isFinite(percent) || percent <= 0) return 1;
    return Math.min(2.5, Math.max(0.6, percent / 100));
  }

  function sizeFor(name) {
    const base = VIEW_SIZES[name] || VIEW_SIZES.home;
    const factor = scaleFactor();
    return {
      width: Math.round(base.width * factor),
      height: Math.round(base.height * factor),
    };
  }

  function bounds(name = view) {
    const area = (typeof getArea === 'function' ? getArea() : null) || screen.getPrimaryDisplay().workArea;
    const size = sizeFor(name);
    const height = Math.min(size.height, Math.max(320, area.height - 24));
    return {
      x: Math.round(area.x + area.width - size.width),
      y: Math.round(area.y),
      width: size.width,
      height,
    };
  }

  /** 热区跟着界面缩放一起变大，否则大屏上要拿鼠标去戳很窄的一条。 */
  function hotSize() {
    return Math.round(HOT_SIZE * scaleFactor());
  }

  function applyZoom(target = win) {
    if (!target || target.isDestroyed()) return;
    try { target.webContents.setZoomFactor(scaleFactor()); } catch { /* 页面还没加载 */ }
  }

  /** 主进程改了界面缩放：重算外框，顺手把页面缩放刷一遍。 */
  function applyScale() {
    if (!win || win.isDestroyed()) return;
    applyZoom(win);
    win.setBounds(bounds(view));
  }

  function setView(next) {
    const name = VIEW_SIZES[next] ? next : 'home';
    if (name === view) return view;
    view = name;
    cancelHide();
    if (win && !win.isDestroyed()) win.setBounds(bounds(view));
    return view;
  }

  async function cursorOnDesktop() {
    if (typeof isDesktopCursor !== 'function') return true;
    try {
      const result = await isDesktopCursor();
      if (!result) return true; // helper 没答复就别把面板锁死
      return result.desktop === true;
    } catch {
      return true;
    }
  }

  function create() {
    if (win && !win.isDestroyed()) return win;
    win = new BrowserWindow({
      ...bounds(),
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: true,
      backgroundColor: '#00000000',
      title: 'Anemone Dock',
      webPreferences: {
        // 和主界面用同一个页面缩放（同源共享，写在这里保证第一帧就对）。
        zoomFactor: scaleFactor(),
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // 面板平时是隐藏的，允许 Chromium 在后台节流，省掉一份常驻开销。
        backgroundThrottling: true,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    applyZoom(win);
    win.loadURL(url).catch((error) => log.warn('[dock] load failed', error));
    win.webContents.on('did-finish-load', () => {
      applyZoom(win);
      if (shown) notifyVisible(true);
    });
    win.on('closed', () => {
      win = null;
      shown = false;
      stopPoll();
    });
    return win;
  }

  function notifyVisible(next) {
    try { win?.webContents.send('dock:visible', next); } catch { /* 还没加载好 */ }
  }

  function showPanel() {
    const created = create();
    if (!created || created.isDestroyed()) return;
    cancelHide();
    if (!created.isVisible()) created.showInactive();
    if (!shown) {
      shown = true;
      notifyVisible(true);
    }
  }

  function hidePanel() {
    if (!shown && (!win || !win.isVisible())) return;
    shown = false;
    view = 'home';
    notifyVisible(false);
    if (win && !win.isDestroyed()) {
      win.setBounds(bounds('home'));
      win.hide();
    }
  }

  function scheduleHide() {
    if (hideTimer) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      hidePanel();
    }, HIDE_DELAY_MS);
  }

  function cancelHide() {
    if (!hideTimer) return;
    clearTimeout(hideTimer);
    hideTimer = null;
  }

  /** 光标轮询：进入右上角热区且在桌面上就 show，离开窗口就延时 hide。 */
  function startPoll() {
    if (pollTimer) return;
    const tick = async () => {
      pollTimer = setTimeout(tick, shown ? POLL_MS : POLL_IDLE_MS);
      pollTimer.unref?.();
      if (!win || win.isDestroyed()) return;
      if (probing) return;
      let point;
      try { point = screen.getCursorScreenPoint(); } catch { return; }
      const box = win.getBounds();
      const hot = hotSize();
      const inHot = point.x >= box.x + box.width - hot && point.x <= box.x + box.width
        && point.y >= box.y && point.y <= box.y + hot;
      const inWindow = point.x >= box.x && point.x <= box.x + box.width
        && point.y >= box.y && point.y <= box.y + box.height;

      if (!inHot && !inWindow) dismissed = false;
      // While the panel is open, the cursor being anywhere inside it must win
      // over the hot-zone probe: the panel itself covers the corner and would
      // otherwise report "not the desktop" and hide itself.
      if (shown && inWindow) {
        cancelHide();
        return;
      }
      if (inHot) {
        // `dismissed` 只用来挡住"刚被显式关掉、光标还赖在热区里"这一种情况。
        // 面板收起后鼠标常常就停在原处（也在热区里），如果这里直接 return，
        // 面板就再也弹不出来——表现为"菜单点开了却选不了、再点也没反应"。
        // 所以这里仍然继续探测：只有在光标确实没离开过、且刚被关掉的那一下才跳过。
        if (dismissed) {
          probing = true;
          const stillThere = await cursorOnDesktop();
          probing = false;
          if (!win || win.isDestroyed()) return;
          // 光标已经离开热区时 dismissed 会被清掉，下一轮自然显示；
          // 还停在里面就先尊重这次关闭，但不再无限期卡死（见下方 setTimeout）。
          if (!stillThere) { dismissed = false; return; }
          if (!dismissResetTimer) {
            dismissedResetTimer = setTimeout(() => {
              dismissedResetTimer = null;
              dismissed = false;
            }, DISMISS_COOLDOWN_MS);
            dismissedResetTimer.unref?.();
          }
          return;
        }
        probing = true;
        const onDesktop = await cursorOnDesktop();
        probing = false;
        if (!win || win.isDestroyed()) return;
        if (onDesktop) {
          cancelHide();
          showPanel();
        } else {
          scheduleHide();
        }
        return;
      }
      if (shown) scheduleHide();
    };
    pollTimer = setTimeout(tick, POLL_MS);
    pollTimer.unref?.();
  }

  function stopPoll() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function show() {
    dismissed = false;
    create();
    startPoll();
  }

  function destroy() {
    cancelHide();
    stopPoll();
    if (dismissedResetTimer) {
      clearTimeout(dismissedResetTimer);
      dismissedResetTimer = null;
    }
    if (win && !win.isDestroyed()) win.destroy();
    win = null;
    shown = false;
    dismissed = false;
  }

  function reportHover(inside) {
    // 页面仍会报告鼠标状态：进入就立刻确认一次，离开就交给延时。
    if (inside) {
      cancelHide();
      showPanel();
    } else if (shown) {
      scheduleHide();
    }
  }

  function dispatch(action) {
    if (typeof onAction === 'function') onAction(action);
  }

  return {
    create,
    show,
    hide: () => { dismissed = true; hidePanel(); },
    destroy,
    reportHover,
    dispatch,
    applyScale,
    isVisible: () => shown,
    getWindow: () => win,
    setView,
    getView: () => view,
    hotSize,
    size: sizeFor(view),
  };
}

module.exports = { createDockWindow, VIEW_SIZES, HOT_SIZE, HIDE_DELAY_MS };
