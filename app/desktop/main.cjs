'use strict';

// Self-heal: if this file is started while ELECTRON_RUN_AS_NODE is inherited
// (some terminal/dev setups export it), Electron would run as pure Node and
// `require('electron')` would be undefined - the shortcut would look dead.
// Relaunch the same binary with the variable removed so the GUI comes up.
if (process.env.ELECTRON_RUN_AS_NODE && process.env.ANEMONE_GUI_RELAUNCH !== '1') {
  const { spawn } = require('node:child_process');
  const env = { ...process.env, ANEMONE_GUI_RELAUNCH: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    spawn(process.execPath, [__filename, ...process.argv.slice(2)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env,
    }).unref();
  } catch { /* fall through: let Electron report the real error */ }
  process.exit(0);
}

/**
 * ANEMONE ECHO desktop shell
 * --------------------------
 * Keeps the web player as-is and adds:
 *   - a normal desktop window for the player
 *   - a transparent, always-on-top Live2D pet window
 *   - an internal protocol for the bundled assets and library API
 */
const { app, BrowserWindow, Menu, ipcMain, screen, shell, protocol, dialog, Tray, nativeImage, utilityProcess, powerMonitor } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { migratePreferences } = require('./migrate.cjs');
const { createWallpaperController } = require('./wallpaper.cjs');
const { createShortcutManager } = require('./shortcuts.cjs');
const { createDockWindow } = require('./dock.cjs');
const { createAudioEngine } = require('./audio-engine.cjs');
const { createOpraCatalog } = require('./opra-catalog.cjs');
// 更新器是可选的：哪怕这个模块缺失或被安全软件拦掉，应用也必须能正常启动。
const updaterModule = (() => {
  try {
    return require('./updater.cjs');
  } catch (error) {
    console.warn('[updater] 模块不可用，更新功能关闭：', error?.message || error);
    return null;
  }
})();

const ROOT = path.resolve(__dirname, '..', '..');
const VERSION = require(path.join(ROOT, 'package.json')).version;
const APP_URL = 'anemone://library';
protocol.registerSchemesAsPrivileged([{
  scheme: 'anemone',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);
const APP_TITLE = 'Anemone Echo';
const PET_SIZE = { width: 660, height: 800 };
const PET_CHAT_WIDTH = 350;
const IS_DEV = process.env.ANEMONE_DEV === '1';
// ANEMONE_PERF=1 时把启动各阶段的耗时打到 stderr，排查"启动慢"用。
const PERF = process.env.ANEMONE_PERF === '1';
const BOOT_AT = Date.now();
function perf(label) {
  if (!PERF) return;
  console.error(`[perf] +${String(Date.now() - BOOT_AT).padStart(5)}ms ${label}`);
}
app.setName(APP_TITLE);
app.setPath('userData', path.join(app.getPath('appData'), APP_TITLE));
// QA 用：ANEMONE_USER_DATA=<目录> 可以把配置 / 单实例锁挪到隔离目录，
// 这样已安装的版本还在跑的时候也能另起一个开发实例截图对比（正常启动不受影响）。
if (process.env.ANEMONE_USER_DATA) {
  try { app.setPath('userData', path.resolve(process.env.ANEMONE_USER_DATA)); } catch { /* 非法路径就按默认来 */ }
}
const DATA_DIR = path.join(app.getPath('userData'), 'data');
// The game-like layout is designed in CSS pixels; forcing a 1:1 factor keeps
// the maximized window, the fixed player bar and the transparent pet window
// aligned on Windows displays that use 125%/150% scaling.
app.commandLine.appendSwitch('force-device-scale-factor', '1');
// Hybrid-graphics laptops otherwise run Chromium (and the Live2D canvas) on
// the integrated GPU; ask for the discrete GPU explicitly and ignore blocklists.
app.commandLine.appendSwitch('force_high_performance_gpu');
app.commandLine.appendSwitch('ignore-gpu-blocklist');
if (process.platform === 'win32') app.setAppUserModelId('com.anemone.echo');
if (process.env.ANEMONE_CDP) {
  app.commandLine.appendSwitch('remote-debugging-port', String(process.env.ANEMONE_CDP));
}

let mainWindow = null;
let petWindow = null;
let petVisible = false;
let petDrag = null;
let petDragTimer = 0;
let petChatBounds = null;
let songReceiver = null;
let pendingPetSong = null;
let petStateTimer = 0;
let booted = false;
let wallpaper = null;
let updater = null;
let tray = null;
let dockWindow = null;
let settingsWindow = null;
let playerWindow = null;
let playlistWindow = null;
let shortcuts = null;
// 启动时自动挂壁纸：等渲染进程说"角色已经画好"再挂，别和首模型加载抢资源。
let wallpaperAttachPending = false;

/* ── 界面缩放 ────────────────────────────────────────────────────────────
 * 页面是按 CSS 像素画的，窗口又固定成 1:1（见上面的 force-device-scale-factor），
 * 所以换到更大 / 更高分辨率的显示器上，整套界面还是原来那么大，看着就是"变小了"。
 * 这里给每个窗口设置 Chromium 的页面缩放：布局、按钮、字号、画布一起放大，
 * 而且 devicePixelRatio 会跟着乘上去（Chromium 按新比例重新栅格化），放大了不会糊。
 * 固定尺寸的窗口（桌宠、壁纸右上角面板）还得把外框按同一倍率放大，否则内容会被裁掉。
 */
const UI_SCALE_MIN = 60;
const UI_SCALE_MAX = 250;
const UI_SCALE_DEFAULT = 100;
const UI_SCALE_STEP = 5;
/** 设计基准：一整块 1920×1080 的屏幕，正好 100%。 */
const UI_SCALE_REFERENCE = { width: 1920, height: 1080 };

let uiScalePref = { mode: 'auto', percent: UI_SCALE_DEFAULT };
let uiScaleApplied = UI_SCALE_DEFAULT;
let uiScaleReapplyTimer = 0;
/** 桌宠外框当前对应的倍率；null = 还没按倍率摆过。 */
let petScaleApplied = null;

function clampSetting(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function normalizeUiScalePref(raw) {
  return {
    mode: raw?.mode === 'manual' ? 'manual' : 'auto',
    percent: clampSetting(raw?.percent, UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_DEFAULT),
  };
}

function uiScaleFile() {
  return path.join(app.getPath('userData'), 'ui-scale.json');
}

/** 偏好落盘在 userData：窗口一创建就能拿到倍率，不会先按 100% 画一帧再跳。 */
function loadUiScalePref() {
  try { uiScalePref = normalizeUiScalePref(JSON.parse(fs.readFileSync(uiScaleFile(), 'utf8'))); }
  catch { uiScalePref = { mode: 'auto', percent: UI_SCALE_DEFAULT }; }
  return uiScalePref;
}

function saveUiScalePref() {
  try {
    fs.mkdirSync(path.dirname(uiScaleFile()), { recursive: true });
    fs.writeFileSync(uiScaleFile(), JSON.stringify(uiScalePref, null, 2));
  } catch { /* 只读配置目录 */ }
}

function activeDisplay() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { return screen.getDisplayMatching(mainWindow.getBounds()); } catch { /* 窗口正在销毁 */ }
  }
  return screen.getPrimaryDisplay();
}

/** 显示器在物理像素下的尺寸；强制 1:1 后 display.size 已经是物理像素，这里兜个底。 */
function displayPixelSize(display) {
  const factor = Number(display?.scaleFactor) > 0 ? Number(display.scaleFactor) : 1;
  return {
    width: Math.round((Number(display?.size?.width) || 0) * factor),
    height: Math.round((Number(display?.size?.height) || 0) * factor),
    scaleFactor: factor,
  };
}

/**
 * 自动倍率：屏幕相对 1920×1080 的倍率，5% 一档。
 * 下限 100%（1080p 笔记本保持原样），上限 250%；2560×1440 → 135%，3840×2160 → 200%。
 */
function autoUiScalePercent(display = activeDisplay()) {
  const { width, height } = displayPixelSize(display);
  if (!(width > 0) || !(height > 0)) return UI_SCALE_DEFAULT;
  const ratio = Math.min(width / UI_SCALE_REFERENCE.width, height / UI_SCALE_REFERENCE.height);
  const snapped = Math.round(ratio * 20) / 20;
  return clampSetting(snapped * 100, 100, UI_SCALE_MAX, UI_SCALE_DEFAULT);
}

function effectiveUiScalePercent(display = activeDisplay()) {
  if (uiScalePref.mode === 'manual') {
    return clampSetting(uiScalePref.percent, UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_DEFAULT);
  }
  return autoUiScalePercent(display);
}

function uiScaleFactor(percent = uiScaleApplied) {
  return clampSetting(percent, UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_DEFAULT) / 100;
}

/**
 * 桌宠是固定尺寸窗口（660×800），放大后要连外框一起放大，否则内容被裁。
 * 注意：Chromium 的页面缩放是**按源（origin）记**的，主界面和桌宠同源，
 * 所以所有窗口必须用同一个倍率——这里只处理"外框放不放得下"，不能再单独给
 * 桌宠设一个倍率，否则后写的那个会盖掉主界面。
 */
function petBaseSize(percent = uiScaleApplied) {
  const factor = uiScaleFactor(percent);
  return {
    width: Math.round(PET_SIZE.width * factor),
    height: Math.round(PET_SIZE.height * factor),
  };
}

/** 桌宠外框的实际尺寸：按倍率放大，但整体不超出工作区（超了会顶到屏幕外）。 */
function petWindowSize(display = activeDisplay()) {
  const base = petBaseSize();
  const area = dipWorkArea(display);
  return {
    width: Math.round(Math.min(base.width, Math.max(340, area.width - 40))),
    height: Math.round(Math.min(base.height, Math.max(440, area.height - 52))),
  };
}

function petChatWidth(percent = uiScaleApplied) {
  return Math.round(PET_CHAT_WIDTH * uiScaleFactor(percent));
}

function zoomableWindows() {
  const list = [mainWindow, petWindow];
  const dock = dockWindow?.getWindow?.();
  if (dock) list.push(dock);
  return list.filter((win) => win && !win.isDestroyed());
}

function applyZoomToWindow(win, percent = uiScaleApplied) {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.setZoomFactor(uiScaleFactor(percent)); } catch { /* 还没加载好 */ }
}

function resizePetForScale() {
  if (!petWindow || petWindow.isDestroyed()) return;
  // 只在倍率真的变了时改外框：不然主窗口每动一下都会把用户拖好的桌宠拽回去。
  if (petScaleApplied === uiScaleApplied) return;
  petScaleApplied = uiScaleApplied;
  const chatWasOpen = Boolean(petChatBounds);
  petChatBounds = null;
  const size = petWindowSize();
  const current = petWindow.getBounds();
  petWindow.setBounds(clampPetBounds({
    x: current.x, y: current.y, width: size.width, height: size.height,
  }), false);
  if (chatWasOpen) setPetChatOpen(true);
}

function uiScaleReport() {
  const display = activeDisplay();
  const pixels = displayPixelSize(display);
  return {
    desktop: true,
    mode: uiScalePref.mode,
    percent: clampSetting(uiScalePref.percent, UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_DEFAULT),
    applied: uiScaleApplied,
    auto: autoUiScalePercent(display),
    min: UI_SCALE_MIN,
    max: UI_SCALE_MAX,
    step: UI_SCALE_STEP,
    display: {
      width: pixels.width,
      height: pixels.height,
      scaleFactor: pixels.scaleFactor,
      label: display?.label || '',
    },
  };
}

function notifyUiScale() {
  const report = uiScaleReport();
  for (const win of zoomableWindows()) {
    if (win.webContents.isDestroyed()) continue;
    try { win.webContents.send('ui:scale', report); } catch { /* 还没加载好 */ }
  }
  return report;
}

/** 把当前倍率铺到所有窗口上；persist 时顺手落盘，notify 时回执给页面。 */
function applyUiScale({ persist = false, notify = true } = {}) {
  uiScaleApplied = effectiveUiScalePercent();
  for (const win of zoomableWindows()) applyZoomToWindow(win);
  resizePetForScale();
  dockWindow?.applyScale?.(uiScaleApplied);
  if (persist) saveUiScalePref();
  return notify ? notifyUiScale() : uiScaleReport();
}

/** 自动模式：换屏幕 / 改系统缩放后重新算一次，别让界面一直停在旧倍率上。 */
function scheduleUiScaleReapply() {
  if (uiScalePref.mode !== 'auto') return;
  clearTimeout(uiScaleReapplyTimer);
  uiScaleReapplyTimer = setTimeout(() => { applyUiScale(); }, 400);
  uiScaleReapplyTimer.unref?.();
}

function watchDisplays() {
  for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) {
    screen.on(event, scheduleUiScaleReapply);
    screen.on(event, scheduleDisplayRecovery);
  }
}

/* ── 切屏 / 唤醒 / GPU 掉线后的白屏恢复 ───────────────────────────────────
 * 壁纸模式下窗口挂在 WorkerW 里，改分辨率、换缩放、插拔外接屏或休眠唤醒时，
 * 旧的那层合成表面会失效，页面就整片发白；退出壁纸也白，因为同一个渲染进程
 * 已经不再往新表面出帧。这里做三件事：
 *   1. 每次显示拓扑变化后强制重绘一次（invalidate + bounds 轻推）；
 *   2. 壁纸挂着时重挂一次（不改变用户意图、不写 wallpaper_mode）；
 *   3. 渲染进程真的挂了 / 无响应时直接重载该窗口。 */
let displayRecoveryTimer = null;
/** 每个渲染进程各自的恢复记录：用来去重，也用来兜住"反复崩溃"的窗口。 */
const recoverHistory = new Map();

function nudgeWindow(win) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  try { win.webContents.invalidate(); } catch { /* 还没加载好 */ }
}

function reloadWindowContents(win, reason) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
  const wc = win.webContents;
  const now = Date.now();
  const history = (recoverHistory.get(wc) || []).filter((at) => now - at < 60_000);
  if (history.length >= 5) {
    // 一分钟内已经重载 5 次还在崩：别把整台机器拖进无限重载。
    recoverHistory.set(wc, history);
    console.warn('[recovery] too many reloads, giving up', reason);
    return false;
  }
  if (history.length && now - history[history.length - 1] < 1500) return false;
  history.push(now);
  recoverHistory.set(wc, history);
  console.warn('[recovery] reload renderer', reason);
  try { wc.reloadIgnoringCache(); } catch { /* 正在销毁 */ }
  return true;
}

/** bounds 轻推一格再推回来：让 Chromium 重建 swap chain（换屏后白屏的常见解）。 */
function kickSurface(win) {
  if (!win || win.isDestroyed()) return;
  nudgeWindow(win);
  if (win.isFullScreen() || win.isMaximized()) return;
  try {
    const box = win.getBounds();
    win.setBounds({ ...box, width: box.width + 1 });
    setTimeout(() => {
      if (!win.isDestroyed()) win.setBounds(box);
    }, 40);
  } catch { /* 窗口正在销毁 */ }
}

function scheduleDisplayRecovery() {
  if (displayRecoveryTimer) clearTimeout(displayRecoveryTimer);
  displayRecoveryTimer = setTimeout(async () => {
    displayRecoveryTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // 壁纸窗口贴的是"选定屏幕"的工作区：拓扑变了要按新尺寸重贴一次，
    // 顺便把新的目标矩形推给 helper（分辨率 / 缩放 / 插拔屏都会走到这里）。
    if (wallpaper?.isAttached?.()) {
      applyWallpaperWindowMode(true);
      wallpaper?.setTargetRect?.();
      kickSurface(mainWindow);
      try { await wallpaper.reattach?.(); } catch { /* 重挂失败会走 degrade */ }
    } else {
      kickSurface(mainWindow);
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (win === mainWindow) continue;
      nudgeWindow(win);
    }
  }, 700);
  displayRecoveryTimer.unref?.();
}

/** 所有窗口统一装看门狗：渲染进程挂掉或长时间无响应 → 重载。 */
function watchRenderers() {
  app.on('web-contents-created', (_event, contents) => {
    contents.on('render-process-gone', (_e, details) => {
      const reason = details?.reason || 'unknown';
      if (reason === 'clean-exit') return;
      console.warn('[recovery] render process gone', reason);
      const win = BrowserWindow.fromWebContents(contents);
      // 进程已经没了，reloadIgnoringCache 会拉起一个新的。
      setTimeout(() => reloadWindowContents(win, `render-gone:${reason}`), 500);
    });
    contents.on('unresponsive', () => {
      const win = BrowserWindow.fromWebContents(contents);
      reloadWindowContents(win, 'unresponsive');
    });
    contents.on('did-finish-load', () => nudgeWindow(BrowserWindow.fromWebContents(contents)));
  });
  app.on('child-process-gone', (_event, details) => {
    if (details?.type !== 'GPU') return;
    console.warn('[recovery] gpu process gone, reloading windows');
    for (const win of BrowserWindow.getAllWindows()) {
      reloadWindowContents(win, 'gpu-gone');
    }
  });
  // 休眠唤醒：换成独显 / 驱动重建后也常见白屏。
  powerMonitor.on('resume', () => {
    for (const win of BrowserWindow.getAllWindows()) nudgeWindow(win);
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      kickSurface(mainWindow);
      if (wallpaper?.isAttached?.()) void wallpaper.reattach?.().catch?.(() => {});
    }, 1200);
  });
}

/* ── 壁纸模式的偏好（wallpaper_mode / wallpaper_forward_mouse） ───────── */

function wallpaperStoreFile() {
  return path.join(app.getPath('userData'), 'wallpaper-state.json');
}

const wallpaperStore = {
  data: {},
  load() {
    try {
      // 带 BOM 的 JSON 会让 JSON.parse 直接抛，于是 wallpaper_mode 回落成 false ——
      // 表现就是「上次明明开着壁纸模式，这次启动却出了个普通窗口」。
      const raw = fs.readFileSync(wallpaperStoreFile(), 'utf8').replace(/^\uFEFF/, '');
      this.data = JSON.parse(raw) || {};
    } catch { this.data = {}; }
    return this;
  },
  get(key, fallback) {
    return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : fallback;
  },
  set(key, value) {
    this.data[key] = value;
    try {
      fs.mkdirSync(path.dirname(wallpaperStoreFile()), { recursive: true });
      fs.writeFileSync(wallpaperStoreFile(), JSON.stringify(this.data, null, 2));
    } catch { /* 只读配置目录 */ }
  },
};

/** 壁纸模式下窗口要像一张壁纸：铺满工作区、不上任务栏、不置顶。 */
/**
 * 把主窗口重新亮出来（退出壁纸、点桌宠的"返回"、点桌面快捷方式都走这里）。
 * 之所以要分几次：helper 的 detach 是异步的，窗口从 Progman 子窗口变回顶层窗口
 * 需要一点时间，太早调用 show() 会被系统忽略。
 */
let revealTimers = [];
function scheduleRevealMainWindow() {
  const reveal = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  };
  for (const timer of revealTimers) clearTimeout(timer);
  revealTimers = [
    setTimeout(reveal, 260),
    setTimeout(reveal, 900),
    setTimeout(reveal, 1600),
  ];
  reveal();
}

/* ── 壁纸可见性：被别的窗口盖住时把渲染压到最低 ─────────────────────
 * 用户在用别的程序时，桌面根本看不见，没必要继续 30fps 全屏重绘。 */
let coverTimer = null;
let coverVisible = true;

function stopCoverWatch() {
  if (!coverTimer) return;
  clearInterval(coverTimer);
  coverTimer = null;
}

function startCoverWatch() {
  if (coverTimer) return;
  coverTimer = setInterval(async () => {
    if (!wallpaper?.isAttached()) return;
    const result = await wallpaper.probeCover().catch(() => null);
    if (!result) return;
    const visible = result.visible !== false;
    if (visible === coverVisible) return;
    coverVisible = visible;
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.send('stage:visible', visible); } catch { /* not loaded */ }
    }
    // 桌面被别的窗口盖住 / 重新露出来时，壁纸模式的附属窗口跟着一起进出，
    // 免得它们一直浮在最上层"穿过"别人的窗口。
    syncAuxWindows();
  }, 2000);
  coverTimer.unref?.();
}

/* ── 壁纸屏幕：多显示器只占一块 ────────────────────────────────────────
 * 桌面层（WorkerW）的客户区横跨所有显示器，helper 以前按它铺满，
 * 结果界面被摊成"两块屏宽"，人物正好卡在接缝上。现在由主进程指定一块屏幕：
 *   · 优先用用户显式选过的那块（托盘菜单 / 上次记住的）；
 *   · 没有就跟着主窗口走（拖动窗口到哪块屏，壁纸就放哪块）；
 *   · 都没有就用主显示器。 */
function wallpaperDisplayId() {
  return String(wallpaperStore.get('wallpaper_display_id', '') || '');
}

function pickWallpaperDisplay() {
  const displays = screen.getAllDisplays();
  const savedId = wallpaperDisplayId();
  if (savedId) {
    const saved = displays.find((display) => String(display.id) === savedId);
    if (saved) return saved;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { return screen.getDisplayMatching(mainWindow.getBounds()); } catch { /* 正在销毁 */ }
  }
  return screen.getPrimaryDisplay();
}

/** 壁纸目标矩形：workArea 的物理像素坐标（force-device-scale-factor=1 下就是屏幕像素）。 */
function wallpaperTargetRect() {
  // 调试口子：把壁纸锁到一个固定矩形，用来在没有多屏的机器上验证摆放逻辑。
  const override = String(process.env.ANEMONE_WALLPAPER_RECT || '').trim();
  if (override) {
    const parts = override.split(',').map((value) => Number(value.trim()));
    if (parts.length === 4 && parts.every((value) => Number.isFinite(value)) && parts[2] > 0 && parts[3] > 0) {
      return { x: parts[0], y: parts[1], width: parts[2], height: parts[3], displayId: 'override' };
    }
  }
  const display = pickWallpaperDisplay();
  const area = display.workArea || display.bounds;
  return {
    x: Math.round(area.x),
    y: Math.round(area.y),
    width: Math.round(area.width),
    height: Math.round(area.height),
    displayId: String(display.id),
  };
}

/** 壁纸目标屏幕的工作区：附属窗口（面板 / 播放条 / 歌单 / 设置）都跟着它走，
 *  否则壁纸在第二块屏、面板却弹在第一块屏上，看着就是"跨屏"。 */
function auxArea() {
  try {
    const display = pickWallpaperDisplay();
    return display.workArea || display.bounds;
  } catch {
    return screen.getPrimaryDisplay().workArea;
  }
}

/** 把窗口挪到目标屏幕并把矩形同步给 helper（已挂着时就是就地重摆）。 */
function syncWallpaperScreen() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!wallpaper?.isAttached?.()) return;
  applyWallpaperWindowMode(true);
  wallpaper?.setTargetRect?.();
}

function setWallpaperDisplay(displayId) {
  const id = String(displayId || '');
  if (!id) return;
  wallpaperStore.set('wallpaper_display_id', id);
  syncWallpaperScreen();
  refreshTrayMenu();
}

/** 窗口被拖到另一块屏又没进壁纸模式时，把这块屏记成壁纸屏幕。 */
let wallpaperDisplayTimer = null;
function rememberDisplayUnderWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (wallpaper?.isAttached?.() || wallpaper?.desired?.()) return;
  clearTimeout(wallpaperDisplayTimer);
  wallpaperDisplayTimer = setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      const display = screen.getDisplayMatching(mainWindow.getBounds());
      const id = String(display?.id ?? '');
      if (id && id !== wallpaperDisplayId()) wallpaperStore.set('wallpaper_display_id', id);
    } catch { /* 窗口正在销毁 */ }
  }, 600);
  wallpaperDisplayTimer.unref?.();
}

function applyWallpaperWindowMode(on) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (on) {
    mainWindow.setSkipTaskbar(true);
    mainWindow.setAlwaysOnTop(false);
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    // 用"壁纸屏幕"而不是窗口当前所在屏幕：两者在换屏时可能不一致。
    const display = pickWallpaperDisplay();
    const area = dipWorkArea(display);
    mainWindow.setBounds({
      x: Math.round(area.x), y: Math.round(area.y),
      width: Math.round(area.width), height: Math.round(area.height),
    });
  } else {
    mainWindow.setSkipTaskbar(false);
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setBounds({ x: 0, y: 0, width: 1200, height: 800 });
    mainWindow.maximize();
    mainWindow.show();
    mainWindow.focus();
  }
}

function petStateFile() {
  return path.join(app.getPath('userData'), 'pet-state.json');
}

function readPetState() {
  try {
    return JSON.parse(fs.readFileSync(petStateFile(), 'utf8'));
  } catch {
    return null;
  }
}

function writePetState() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const bounds = compactPetBounds();
  const { x, y } = bounds;
  try {
    fs.writeFileSync(petStateFile(), JSON.stringify({ x, y }, null, 2));
  } catch { /* read-only profile */ }
}

function schedulePetStateWrite() {
  clearTimeout(petStateTimer);
  petStateTimer = setTimeout(writePetState, 260);
}

function dipWorkArea(display = screen.getPrimaryDisplay()) {
  const scale = Number(display.scaleFactor) || 1;
  const area = display.workArea || display.bounds;
  return {
    x: area.x / scale,
    y: area.y / scale,
    width: area.width / scale,
    height: area.height / scale,
    scale,
  };
}

function clampPetBounds(bounds) {
  const display = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y });
  const area = dipWorkArea(display);
  return {
    x: Math.round(Math.max(area.x, Math.min(area.x + area.width - bounds.width, bounds.x))),
    y: Math.round(Math.max(area.y, Math.min(area.y + area.height - bounds.height, bounds.y))),
    width: bounds.width,
    height: bounds.height,
  };
}

function defaultPetBounds() {
  const area = dipWorkArea();
  const { width, height } = petWindowSize();
  return clampPetBounds({
    x: Math.round(area.x + area.width - width - 20),
    y: Math.round(area.y + area.height - height - 20),
    width,
    height,
  });
}

function focusOrCreateMainWindow() {
  // 壁纸模式下主窗口被挂进了桌面壁纸层，show() 拉不出来：先请求退出壁纸，
  // 等状态机确认 detach 完成后再显示。不能在这里自己做 show()。
  const phase = wallpaper?.phase?.() || 'off';
  if (phase === 'attaching' || phase === 'on' || phase === 'detaching') {
    scheduleRevealMainWindow();
    wallpaper.setEnabled(false).finally(() => scheduleRevealMainWindow());
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  // The main window can be closed while the transparent pet window keeps the
  // app alive; a second shortcut click must bring the player back instead of
  // silently quitting because the single-instance lock already exists.
  if (booted) createMainWindow();
}

function sendPetState() {
  const open = Boolean(petWindow && !petWindow.isDestroyed() && petVisible);
  for (const win of [mainWindow, petWindow]) {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('pet:state', open); } catch { /* not loaded */ }
    }
  }
}

function mainWindowState() {
  return {
    maximized: mainWindow.isMaximized(),
    fullscreen: mainWindow.isFullScreen(),
    visible: mainWindow.isVisible(),
    minimized: mainWindow.isMinimized(),
    focused: mainWindow.isFocused(),
    bounds: mainWindow.getBounds(),
  };
}

function createMainWindow() {
  const area = dipWorkArea();
  // Open already covering the whole work area. Creating at a smaller size and
  // maximizing after `ready-to-show` made the opening frame visibly grow after
  // launch; the boot/loading page must be full-screen from the first paint.
  const width = Math.max(720, Math.round(area.width));
  const height = Math.max(560, Math.round(area.height));
  mainWindow = new BrowserWindow({
    x: Math.round(area.x),
    y: Math.round(area.y),
    width,
    height,
    minWidth: Math.min(720, width),
    minHeight: Math.min(640, height),
    show: false,
    frame: false,
    backgroundColor: '#f6f0e6',
    title: APP_TITLE,
    icon: path.join(__dirname, 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      // 界面缩放从第一帧就生效：写在这里比 loadURL 之后再 setZoomFactor 稳，
      // 否则页面会先按 100% 画完再跳一下（开场动画看着最明显）。
      zoomFactor: uiScaleFactor(),
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  const window = mainWindow;
  const publishWindowState = () => {
    if (mainWindow === window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('window:state', mainWindowState());
    }
  };
  for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    window.on(event, publishWindowState);
  }
  window.webContents.on('did-start-loading', () => { songReceiver = null; });
  window.webContents.on('did-finish-load', publishWindowState);
  mainWindow.on('page-title-updated', (event) => event.preventDefault());
  guardNavigation(mainWindow);
  applyZoomToWindow(mainWindow);
  mainWindow.webContents.on('did-finish-load', () => applyZoomToWindow(mainWindow));
  // 窗口被拖到另一块屏幕上时（自动模式）重算一次倍率。
  mainWindow.on('moved', scheduleUiScaleReapply);
  // 拖到另一块屏幕 = 用户想在那块屏上看壁纸：记住它。
  mainWindow.on('moved', rememberDisplayUnderWindow);
  mainWindow.on('maximize', scheduleUiScaleReapply);
  perf('窗口已创建，请求加载页面');
  mainWindow.loadURL(`${APP_URL}/`).catch(console.error);
  mainWindow.webContents.once('dom-ready', () => perf('dom-ready'));
  mainWindow.webContents.once('did-finish-load', () => perf('did-finish-load'));
  mainWindow.once('ready-to-show', () => {
    perf('ready-to-show → 显示窗口');
    mainWindow.maximize();
    mainWindow.show();
    if (IS_DEV) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });
  // Safety net: a renderer that never emits ready-to-show must not leave a
  // hidden app behind (this is what made the shortcut look dead sometimes).
  const showFallback = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.maximize();
      mainWindow.show();
    }
  }, 8000);
  let loadRetries = 0;
  mainWindow.webContents.on('did-fail-load', (_event, code, description, failedUrl) => {
    console.error('[window] load failed', code, description, failedUrl);
    if (loadRetries >= 2 || !mainWindow || mainWindow.isDestroyed()) return;
    loadRetries += 1;
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(`${APP_URL}/`).catch(console.error);
    }, 1200);
  });
  mainWindow.on('closed', () => {
    clearTimeout(showFallback);
    destroyPlayerWindow();
    destroyPlaylistWindow();
    mainWindow = null;
    songReceiver = null;
  });
}

function guardNavigation(window) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${APP_URL}/`)) event.preventDefault();
  });
}

function showPetWindow() {
  if (!petWindow || petWindow.isDestroyed()) return;
  petVisible = true;
  petWindow.showInactive();
  if (petWindow.isAlwaysOnTop()) petWindow.moveTop();
  sendPetState();
}

function hidePetWindow() {
  if (!petWindow || petWindow.isDestroyed()) return;
  stopPetDrag();
  petVisible = false;
  petWindow.hide();
  sendPetState();
  schedulePetStateWrite();
}

function createPetWindow() {
  if (petWindow && !petWindow.isDestroyed()) return petWindow;
  const petSize = petWindowSize();
  const remembered = readPetState();
  const bounds = remembered
    ? clampPetBounds({ ...remembered, ...petSize })
    : defaultPetBounds();
  petWindow = new BrowserWindow({
    ...bounds,
    minWidth: petSize.width,
    minHeight: petSize.height,
    maxWidth: Math.max(petSize.width, Math.round(1100 * uiScaleFactor())),
    maxHeight: Math.max(petSize.height, Math.round(1000 * uiScaleFactor())),
    frame: false,
    transparent: true,
    hasShadow: false,
    // 固定尺寸 + 无不可见 resize 边框：高 DPI 下 setPosition 之后
    // Windows 不会再因为 WS_THICKFRAME 多算 1~2px，拖动就不会抖。
    thickFrame: false,
    resizable: false,
    movable: false,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    title: 'Anemone Echo Pet',
    webPreferences: {
      zoomFactor: uiScaleFactor(),
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
      // 桌宠会主动搭话：那次播放没有任何用户手势（用户可能正在别的窗口里），
      // 不给这个策略的话 Chromium 会直接拒绝 voice.play()，表现就是"只有文字没有声音"。
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  petWindow.setAlwaysOnTop(true, 'floating');
  petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  guardNavigation(petWindow);
  petScaleApplied = uiScaleApplied;
  applyZoomToWindow(petWindow);
  petWindow.webContents.on('did-finish-load', () => applyZoomToWindow(petWindow));
  petWindow.loadURL(`${APP_URL}/pet.html?desktop=1`).catch(console.error);
  petWindow.once('ready-to-show', () => {
    if (petVisible) petWindow.showInactive();
  });
  petWindow.on('closed', () => {
    stopPetDrag();
    petWindow = null;
    petChatBounds = null;
    petVisible = false;
    petScaleApplied = null;
    sendPetState();
  });
  petWindow.on('moved', schedulePetStateWrite);
  petWindow.webContents.on('did-start-loading', () => setPetChatOpen(false));
  return petWindow;
}

function compactPetBounds() {
  const current = petWindow.getBounds();
  if (!petChatBounds) return current;
  const { compact, expanded } = petChatBounds;
  return clampPetBounds({ ...compact, x: compact.x + current.x - expanded.x, y: compact.y + current.y - expanded.y });
}

function setPetChatOpen(open) {
  if (!petWindow || petWindow.isDestroyed() || Boolean(petChatBounds) === open) return;
  if (open) {
    const compact = petWindow.getBounds();
    const area = dipWorkArea(screen.getDisplayMatching(compact));
    // 对话面板也是页面的一部分，跟着界面缩放一起变宽，外框要按同样倍率让位。
    const room = Math.max(compact.width, Math.round(1100 * uiScaleFactor()));
    const width = Math.max(compact.width, Math.min(room, compact.width + petChatWidth(), Math.floor(area.width - 12)));
    const expanded = clampPetBounds({ ...compact, width });
    petWindow.setBounds(expanded);
    petChatBounds = { compact, expanded: petWindow.getBounds() };
  } else {
    const compact = compactPetBounds();
    petChatBounds = null;
    petWindow.setBounds(compact);
  }
  schedulePetStateWrite();
}

function deliverPetSong() {
  if (!pendingPetSong || !songReceiver || songReceiver !== mainWindow?.webContents || songReceiver.isDestroyed()) return;
  songReceiver.send('pet:song', pendingPetSong);
  pendingPetSong = null;
}

/**
 * Long-press dragging is driven from the main process: once the renderer
 * reports a drag start, the OS cursor is polled and the window follows it.
 * Relying only on renderer pointermove events is fragile when the window is
 * moving under the pointer (transparent, always-on-top windows can stop
 * receiving them mid-drag), so the poll keeps the motion continuous.
 */
function applyPetDrag() {
  if (!petDrag || !petWindow || petWindow.isDestroyed()) { stopPetDrag(); return; }
  const cursor = screen.getCursorScreenPoint();
  // 光标没动就别碰窗口：窗口自己移动后 Chromium 会补发同位置的 pointermove，
  // 反复 setPosition 会让透明窗口逐帧重新合成，看起来就是抖。
  if (cursor.x === petDrag.cursorX && cursor.y === petDrag.cursorY) return;
  const rawX = petDrag.windowX + (cursor.x - petDrag.cursorX);
  const rawY = petDrag.windowY + (cursor.y - petDrag.cursorY);
  const bounds = petWindow.getBounds();
  const area = screen.getDisplayNearestPoint({ x: Math.round(cursor.x), y: Math.round(cursor.y) }).workArea;
  // 拖动时至少留 90×64 在屏幕内，免得把桌宠丢到看不见的地方。
  const grabWidth = Math.min(90, Math.round(bounds.width * 0.4));
  const grabHeight = Math.min(64, Math.round(bounds.height * 0.4));
  const x = Math.max(area.x - bounds.width + grabWidth, Math.min(area.x + area.width - grabWidth, rawX));
  const y = Math.max(area.y - bounds.height + grabHeight, Math.min(area.y + area.height - grabHeight, rawY));
  const nextX = Math.round(x);
  const nextY = Math.round(y);
  if (nextX === petDrag.lastX && nextY === petDrag.lastY) return;
  petDrag.lastX = nextX;
  petDrag.lastY = nextY;
  // 固定尺寸移动：只改位置，避免拖拽过程中窗口被意外改尺寸而重新排版。
  petWindow.setBounds({ x: nextX, y: nextY, width: bounds.width, height: bounds.height }, false);
}

function startPetDrag(_point) {
  if (!petWindow || petWindow.isDestroyed()) return;
  stopPetDrag();
  const cursor = screen.getCursorScreenPoint();
  const [x, y] = petWindow.getPosition();
  petDrag = {
    cursorX: cursor.x,
    cursorY: cursor.y,
    windowX: x,
    windowY: y,
    lastX: x,
    lastY: y,
  };
  petDragTimer = setInterval(applyPetDrag, 16);
}

function stopPetDrag() {
  if (petDragTimer) {
    clearInterval(petDragTimer);
    petDragTimer = 0;
  }
  if (!petDrag) return;
  petDrag = null;
  // 松手后再连着校正几帧尺寸：Windows 有时会在平移之后补一次原生 resize。
  settlePetSize();
  schedulePetStateWrite();
}

/** 连续三帧把外框锁回目标尺寸，把高 DPI 下迟到的 1~2px 换算吃掉。 */
function settlePetSize() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const base = petWindowSize();
  let pass = 0;
  const correct = () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    const bounds = petWindow.getBounds();
    const target = petChatBounds ? petChatBounds.expanded : null;
    const width = target?.width || base.width;
    const height = target?.height || base.height;
    if (bounds.width !== width || bounds.height !== height) {
      petWindow.setBounds({ x: bounds.x, y: bounds.y, width, height }, false);
    }
    pass += 1;
    if (pass < 3) setTimeout(correct, 70);
  };
  correct();
}

/* ── 托盘：壁纸模式下窗口在桌面图标层里，托盘是把它叫回来/退出的地方 ────── */

function createTray() {
  if (tray) return tray;
  let image = nativeImage.createFromPath(path.join(__dirname, 'icon.ico'));
  if (!image.isEmpty()) image = image.resize({ width: 16, height: 16 });
  try {
    tray = new Tray(image);
  } catch (error) {
    console.warn('[tray] 创建失败', error);
    return null;
  }
  tray.setToolTip(APP_TITLE);
  refreshTrayMenu();
  tray.on('click', () => focusOrCreateMainWindow());
  perf('托盘已创建');
  return tray;
}

function refreshTrayMenu() {
  if (!tray) return;
  const report = wallpaperReport();
  const phase = report.phase || 'off';
  const desired = report.desired ?? report.enabled;
  const transitioning = phase === 'attaching' || phase === 'detaching';
  const firstLabel = phase === 'attaching' ? '正在进入壁纸…'
    : phase === 'detaching' ? '正在退出壁纸…'
      : report.attached ? '回到主窗口' : '显示主窗口';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: firstLabel, enabled: !transitioning, click: () => focusOrCreateMainWindow() },
    { type: 'separator' },
    {
      label: '桌面壁纸模式',
      type: 'checkbox',
      checked: Boolean(desired),
      enabled: !transitioning,
      click: async (item) => {
        if (!wallpaper) return;
        const result = await wallpaper.setEnabled(Boolean(item.checked));
        refreshTrayMenu();
        if (result.error) {
          dialog.showMessageBox({
            message: item.checked ? '壁纸模式没能打开' : '壁纸模式没能关闭',
            detail: result.error,
          });
        }
      },
    },
    {
      label: '壁纸模式保留交互',
      type: 'checkbox',
      checked: report.forwardMouse !== false,
      enabled: Boolean(desired) && phase === 'on',
      click: (item) => {
        wallpaper?.setForwardMouse(Boolean(item.checked));
        refreshTrayMenu();
      },
    },
    {
      // 多显示器：明确指定壁纸放在哪块屏幕上，比"跟着窗口跑"更可控。
      label: '壁纸屏幕',
      enabled: screen.getAllDisplays().length > 1,
      submenu: screen.getAllDisplays().map((display, index) => ({
        label: `显示器 ${index + 1}${display.label ? `（${display.label}）` : ''} · ${display.size.width}×${display.size.height}`,
        type: 'radio',
        checked: String(display.id) === wallpaperTargetRect().displayId,
        click: () => setWallpaperDisplay(String(display.id)),
      })),
    },
    { type: 'separator' },
    {
      label: '重新加载界面（白屏时用）',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        // 手动点的这次不受自动恢复的去重限制。
        if (!mainWindow.webContents.isDestroyed()) recoverHistory.delete(mainWindow.webContents);
        try { mainWindow.webContents.reloadIgnoringCache(); } catch { /* 正在销毁 */ }
      },
    },
    {
      label: '设置',
      click: () => openSettingsSurface(),
    },
    { type: 'separator' },
    { label: '退出 Anemone Echo', click: () => { wallpaper?.dispose(); app.quit(); } },
  ]));
}

function notify(channel, payload) {
  for (const win of [mainWindow, petWindow]) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      try { win.webContents.send(channel, payload); } catch { /* 正在销毁 */ }
    }
  }
}

function wallpaperReport() {
  if (!wallpaper) {
    return { available: false, enabled: false, attached: false, forwardMouse: false, mode: '', error: '壁纸模式只在桌面版可用' };
  }
  return { available: true, ...wallpaper.report() };
}

function notifyWallpaperState() {
  const report = wallpaperReport();
  for (const win of [mainWindow, petWindow, settingsWindow]) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      try { win.webContents.send('wallpaper:state', report); } catch { /* 正在销毁 */ }
    }
  }
  return report;
}

/* ── 壁纸模式的右上角面板（独立置顶窗口） ─────────────────────────────── */

function ensureDockWindow() {
  if (dockWindow) return dockWindow;
  dockWindow = createDockWindow({
    app,
    screen,
    url: `${APP_URL}/dock.html`,
    // 面板是固定尺寸的置顶小窗：跟着界面缩放把外框一起放大。
    getUiScale: () => uiScaleApplied,
    // 贴在壁纸那块屏的右上角（多显示器时不要跑到另一块屏上）。
    getArea: () => auxArea(),
    onAction: (action) => {
      // 壁纸里的「设置」「播放」「歌单」由主进程开自己的窗口；其余动作交给主窗口。
      if (action === 'settings') {
        openSettingsSurface();
        return;
      }
      if (action === 'player') {
        togglePlayerWindow();
        return;
      }
      if (action === 'playlist') {
        togglePlaylistWindow();
        return;
      }
      notify('anemone:dock-action', action);
    },
    // 光标在别的应用窗口上时面板不浮出，只在桌面上响应。
    isDesktopCursor: () => (wallpaper?.probeCursor ? wallpaper.probeCursor() : Promise.resolve(null)),
    log: console,
  });
  dockWindow.show();
  perf('dock 窗口已创建');
  return dockWindow;
}

function destroyDockWindow() {
  if (!dockWindow) return;
  dockWindow.destroy();
  dockWindow = null;
}

function syncDockVisibility(state = wallpaperReport()) {
  const phase = state.phase || 'off';
  const visible = phase === 'on' || phase === 'attaching';
  if (visible) ensureDockWindow();
  else {
    destroyDockWindow();
    destroyPlayerWindow();
    destroyPlaylistWindow();
  }
}

/* ── 独立壁纸设置窗 ────────────────────────────────────────────────────
 * 壁纸模式下主窗口在图标层下面，设置面板打不开；右上角面板又依赖鼠标转发。
 * 这个窗口是普通顶层窗口：任务栏可见、可拖动、无边框，不依赖交互开关。 */
const SETTINGS_SIZE = { width: 520, height: 720 };

/** One entry point: wallpaper mode uses the standalone window, otherwise the
 *  embedded sheet in the main window. */
function openSettingsSurface() {
  const phase = wallpaper?.phase?.() || 'off';
  if (phase === 'on' || phase === 'attaching' || phase === 'detaching') {
    ensureSettingsWindow();
    return;
  }
  focusOrCreateMainWindow();
  notify('anemone:open-settings');
}

function ensureSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore();
    settingsWindow.show();
    settingsWindow.focus();
    return settingsWindow;
  }
  const display = pickWallpaperDisplay();
  const area = display.workArea || display.bounds;
  const width = Math.min(SETTINGS_SIZE.width, area.width - 40);
  const height = Math.min(SETTINGS_SIZE.height, area.height - 40);
  const x = Math.round(area.x + (area.width - width) / 2);
  const y = Math.round(area.y + (area.height - height) / 2);
  settingsWindow = new BrowserWindow({
    x,
    y,
    width,
    height,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#171512',
    title: 'Anemone Echo 设置',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  settingsWindow.setAlwaysOnTop(true, 'screen-saver');
  guardNavigation(settingsWindow);
  settingsWindow.loadURL(`${APP_URL}/settings.html`).catch(console.error);
  settingsWindow.once('ready-to-show', () => {
    if (!settingsWindow || settingsWindow.isDestroyed()) return;
    settingsWindow.show();
    settingsWindow.focus();
  });
  settingsWindow.on('closed', () => { settingsWindow = null; });
  return settingsWindow;
}

function destroySettingsWindow() {
  if (!settingsWindow) return;
  settingsWindow.destroy();
  settingsWindow = null;
}

/* ── 壁纸模式播放条窗口 ────────────────────────────────────────────────
 * A frameless always-on-top copy of the main window playerbar. It is fixed
 * above the taskbar (not movable) and mirrors the main renderer's state. */
const PLAYER_WINDOW_SIZE = { width: 1040, height: 116 };

function playerWindowBounds() {
  const area = auxArea();
  const width = Math.min(PLAYER_WINDOW_SIZE.width, Math.max(720, area.width - 40));
  const height = PLAYER_WINDOW_SIZE.height;
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + area.height - height - 24),
    width,
    height,
  };
}

function notifyPlayerWindowVisibility(visible) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('player-window:visibility', Boolean(visible)); } catch { /* not loaded */ }
}

/**
 * 壁纸模式的附属窗口（播放条 / 歌单）。
 *
 * 它们曾经是 `alwaysOnTop(true, 'screen-saver')`：那是最高层级，会一直压在别的应用
 * 窗口上面——切到浏览器/IDE 时它们还浮着，就是用户看到的"穿屏"。
 *
 * 现在改成**普通窗口**：
 *   - 普通顶层窗口本来就位于桌面壁纸/图标之上，所以贴在桌面上照样看得到、点得到；
 *   - 一旦激活别的应用，它们会正常被盖住，不会穿过去。
 *
 * 另外别再拿 probeCover 来判可见性：那个探针在屏幕中心取 9 个点，我们自己的歌单窗
 * 正好盖住这些点，于是"一显示就被判成被遮挡然后自己藏起来"，播放按钮看起来就是坏的。
 * 这里只按"壁纸是否挂着"决定要不要显示。
 */
let playerWanted = false;
let playlistWanted = false;

function auxWindowsShouldShow() {
  return Boolean(wallpaper?.isAttached?.());
}

function syncPlayerWindowVisibility() {
  if (!playerWindow || playerWindow.isDestroyed()) return;
  const shouldShow = playerWanted && auxWindowsShouldShow();
  if (shouldShow) {
    if (!playerWindow.isVisible()) {
      playerWindow.setBounds(playerWindowBounds());
      playerWindow.showInactive();
    }
    notifyPlayerWindowVisibility(true);
    return;
  }
  if (playerWindow.isVisible()) playerWindow.hide();
  notifyPlayerWindowVisibility(false);
}

function syncPlaylistWindowVisibility() {
  if (!playlistWindow || playlistWindow.isDestroyed()) return;
  const shouldShow = playlistWanted && auxWindowsShouldShow();
  if (shouldShow) {
    if (!playlistWindow.isVisible()) {
      playlistWindow.setBounds(playlistWindowBounds());
      playlistWindow.showInactive();
    }
    notifyPlaylistWindowVisibility(true);
    return;
  }
  if (playlistWindow.isVisible()) playlistWindow.hide();
  notifyPlaylistWindowVisibility(false);
}

function syncAuxWindows() {
  syncPlayerWindowVisibility();
  syncPlaylistWindowVisibility();
}

function ensurePlayerWindow() {
  if (playerWindow && !playerWindow.isDestroyed()) return playerWindow;
  playerWindow = new BrowserWindow({
    ...playerWindowBounds(),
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
    // 普通窗口：在桌面之上、在别的应用之下，切走就被盖住（不穿屏）。
    alwaysOnTop: false,
    backgroundColor: '#00000000',
    title: 'Anemone Player',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  playerWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  guardNavigation(playerWindow);
  playerWindow.loadURL(`${APP_URL}/player-window.html`).catch(console.error);
  playerWindow.webContents.on('did-finish-load', () => {
    if (playerWindow?.isVisible()) notifyPlayerWindowVisibility(true);
  });
  playerWindow.on('closed', () => {
    playerWindow = null;
    notifyPlayerWindowVisibility(false);
  });
  return playerWindow;
}

function showPlayerWindow() {
  const win = ensurePlayerWindow();
  if (!win || win.isDestroyed()) return;
  playerWanted = true;
  win.setBounds(playerWindowBounds());
  syncPlayerWindowVisibility();
  // 别等下一轮 2s 轮询：立刻问一次"桌面现在是不是露着"。
  refreshDesktopVisibility();
}

function hidePlayerWindow() {
  playerWanted = false;
  syncPlayerWindowVisibility();
}

function togglePlayerWindow() {
  if (playerWanted) hidePlayerWindow();
  else showPlayerWindow();
}

function destroyPlayerWindow() {
  if (!playerWindow) return;
  const win = playerWindow;
  playerWindow = null;
  playerWanted = false;
  notifyPlayerWindowVisibility(false);
  try { win.destroy(); } catch { /* already gone */ }
}

/* ── 壁纸模式歌单窗口 ──────────────────────────────────────────────────
 * A movable 4:3 paper sheet centred on the display. It shares the app origin
 * with the main window, so playlists come from the same localStorage and song
 * playback is relayed through the main renderer. */
const PLAYLIST_WINDOW_RATIO = 4 / 3;

function playlistWindowBounds() {
  const area = auxArea();
  let height = Math.min(760, area.height - 80);
  let width = Math.round(height * PLAYLIST_WINDOW_RATIO);
  if (width > area.width - 80) {
    width = area.width - 80;
    height = Math.round(width / PLAYLIST_WINDOW_RATIO);
  }
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
  };
}

function notifyPlaylistWindowVisibility(visible) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('playlist-window:visibility', Boolean(visible)); } catch { /* not loaded */ }
}

function ensurePlaylistWindow() {
  if (playlistWindow && !playlistWindow.isDestroyed()) return playlistWindow;
  playlistWindow = new BrowserWindow({
    ...playlistWindowBounds(),
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    // 同上：普通窗口，贴着桌面但不压住别的应用。
    alwaysOnTop: false,
    show: false,
    backgroundColor: '#f7efe2',
    title: 'Anemone Echo 歌单',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  guardNavigation(playlistWindow);
  playlistWindow.loadURL(`${APP_URL}/playlist-window.html`).catch(console.error);
  playlistWindow.on('closed', () => {
    playlistWindow = null;
    notifyPlaylistWindowVisibility(false);
  });
  return playlistWindow;
}

function showPlaylistWindow() {
  const win = ensurePlaylistWindow();
  if (!win || win.isDestroyed()) return;
  playlistWanted = true;
  if (win.isMinimized()) win.restore();
  syncPlaylistWindowVisibility();
  win.focus();
  // 和播放条一样：立刻确认一次桌面是否露着，别等下一轮轮询。
  refreshDesktopVisibility();
}

function hidePlaylistWindow() {
  playlistWanted = false;
  syncPlaylistWindowVisibility();
}

function togglePlaylistWindow() {
  if (playlistWanted) hidePlaylistWindow();
  else showPlaylistWindow();
}

function destroyPlaylistWindow() {
  if (!playlistWindow) return;
  const win = playlistWindow;
  playlistWindow = null;
  playlistWanted = false;
  notifyPlaylistWindowVisibility(false);
  try { win.destroy(); } catch { /* already gone */ }
}

/** 立刻问一次"桌面现在露着吗"，并把结果应用到壁纸模式的附属窗口上。 */
function refreshDesktopVisibility() {
  if (!wallpaper?.isAttached?.()) return;
  void wallpaper.probeCover?.().then((result) => {
    if (!result) return;
    coverVisible = result.visible !== false;
    syncAuxWindows();
  }).catch(() => {});
}

/* ── 开机自启动（直接进壁纸模式） ───────────────────────────────────
 * 只在打包版真正注册登录项；开发模式下 electron.exe 会被当成启动目标，
 * 所以那里只记录偏好、不动系统设置。 */
const AUTO_START_ARG = '--wallpaper';

function applyAutoStart(enabled) {
  const wanted = Boolean(enabled);
  let registered = false;
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({
        openAtLogin: wanted,
        path: process.execPath,
        args: wanted ? [AUTO_START_ARG] : [],
      });
      registered = true;
    } catch (error) {
      console.warn('[auto-start] 设置登录项失败', error);
    }
  }
  return { ok: true, enabled: wanted, registered, packaged: app.isPackaged };
}

let dockQuerySeq = 0;
const dockQueries = new Map();

/* 高保真音频引擎：首次访问时才加载（26MB DLL，别拖慢启动）。 */
let audioEngine = null;

function ensureAudioEngine() {
  if (!audioEngine) {
    audioEngine = createAudioEngine({
      engineDir: path.join(process.resourcesPath || ROOT, 'audio-engine'),
      // 引擎的 N-API 模块在主进程里 require 会一直挂住（上游原版同样如此），
      // 所以默认丢进 utilityProcess 里跑：子进程卡死也不影响界面，调用侧按超时降级。
      hostPath: path.join(__dirname, 'audio-engine-host.cjs'),
      utilityProcess,
      mode: process.env.ANEMONE_AUDIO_ENGINE_INLINE === '1' ? 'inline' : 'process',
      log: console,
    });
  }
  return audioEngine;
}

/* OPRA 耳机补偿目录：按需下载并缓存到数据目录。 */
let opraCatalog = null;

function ensureOpra() {
  if (!opraCatalog) {
    opraCatalog = createOpraCatalog({ dataDir: path.join(app.getPath('userData'), 'data'), log: console });
  }
  return opraCatalog;
}

function registerIpc() {
  // 界面缩放：读回执 / 改倍率。渲染进程只管偏好，真正铺到窗口上的是这里。
  ipcMain.handle('ui:scale', () => uiScaleReport());
  ipcMain.handle('ui:scale:set', (_event, payload) => {
    uiScalePref = normalizeUiScalePref(payload);
    uiScaleApplied = effectiveUiScalePercent();
    return applyUiScale({ persist: true });
  });
  ipcMain.handle('wallpaper:get', () => wallpaperReport());
  ipcMain.handle('wallpaper:probe-cursor', () => (wallpaper?.probeCursor ? wallpaper.probeCursor() : null));
  ipcMain.handle('presentation:foreground', () => (wallpaper?.probeForeground ? wallpaper.probeForeground() : null));
  ipcMain.handle('presentation:covered', () => (wallpaper?.probeCover ? wallpaper.probeCover() : null));
  ipcMain.handle('app:version', () => VERSION);

  /* ── 更新：在线检查 + 离线补丁包 ────────────────────────────────────── */
  const noUpdater = { ok: false, error: '这个版本没有带上更新模块（updater.cjs），请用完整安装包覆盖安装。' };
  ipcMain.handle('updates:check', () => (updater ? updater.check() : noUpdater));
  ipcMain.handle('updates:pick', () => (updater ? updater.pick() : noUpdater));
  ipcMain.handle('updates:inspect', (_event, file) => (updater ? updater.inspect(String(file || '')) : noUpdater));
  ipcMain.handle('updates:download', async (event, pkg = {}) => {
    if (!updater) return noUpdater;
    const sender = event.sender;
    return updater.download(pkg, {
      onProgress: (progress) => {
        if (sender.isDestroyed()) return;
        try { sender.send('updates:progress', progress); } catch { /* 窗口已关 */ }
      },
    });
  });
  ipcMain.handle('updates:apply', (_event, payload = {}) => {
    if (!updater) return noUpdater;
    const file = String(payload?.file || '');
    return updater.apply(file, { allowSame: payload?.allowSame === true });
  });
  ipcMain.handle('updates:relaunch', () => (updater ? updater.relaunch() : noUpdater));

  /* ── 高保真音频引擎（WASAPI 独占 / ASIO / DSD / DSP） ────────────────
   * 引擎是原生 N-API 模块，只能在主进程加载；渲染层通过这里按白名单转发。 */
  ipcMain.handle('audio:overview', () => {
    const engine = ensureAudioEngine();
    return engine.overview();
  });
  ipcMain.handle('audio:call', (_event, payload = {}) => {
    const engine = ensureAudioEngine();
    const method = String(payload?.method || '');
    const args = Array.isArray(payload?.args) ? payload.args : [];
    return engine.run(method, args);
  });
  ipcMain.handle('audio:analysis', () => ensureAudioEngine().analysis());

  /* ── OPRA 耳机补偿目录 ─────────────────────────────────────────── */
  ipcMain.handle('opra:search', async (_event, payload = {}) => {
    try {
      return await ensureOpra().search(String(payload?.query || ''), { limit: Number(payload?.limit) || 40 });
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  });
  ipcMain.handle('opra:get', async (_event, id) => {
    try {
      return await ensureOpra().get(String(id || ''));
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  });
  ipcMain.handle('opra:refresh', async () => {
    try {
      return await ensureOpra().refresh();
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  });
  ipcMain.handle('opra:status', () => ensureOpra().status());
  ipcMain.on('settings:action', (event, action) => {
    if (!settingsWindow || event.sender !== settingsWindow.webContents) return;
    const name = String(action);
    if (!['open-songs', 'open-style', 'dialogue-settings'].includes(name)) return;
    focusOrCreateMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.send('settings:action', name); } catch { /* not loaded */ }
    }
  });
  ipcMain.handle('shortcuts:get', () => (shortcuts ? shortcuts.report() : { bindings: {}, status: {}, ready: false }));
  ipcMain.handle('shortcuts:retry', () => (shortcuts ? shortcuts.registerAll() : { bindings: {}, status: {}, ready: false }));
  ipcMain.handle('wallpaper:set', async (_event, value) => {
    if (!wallpaper) return { ok: false, error: '壁纸模式只在桌面版可用' };
    const report = await wallpaper.setEnabled(Boolean(value));
    const ok = Boolean(value) ? report.phase === 'on' : report.phase === 'off';
    return { ok, ...report };
  });
  ipcMain.handle('wallpaper:auto-start', async (_event, value) => {
    if (value === undefined) {
      return { ok: true, enabled: wallpaperStore.get('auto_start_wallpaper', false) === true, packaged: app.isPackaged };
    }
    const report = applyAutoStart(Boolean(value));
    wallpaperStore.set('auto_start_wallpaper', Boolean(value));
    return report;
  });
  ipcMain.handle('wallpaper:forward-mouse', async (_event, value) => {
    if (!wallpaper) return { ok: false, error: '壁纸模式只在桌面版可用' };
    const report = wallpaper.setForwardMouse(Boolean(value));
    notifyWallpaperState();
    return report;
  });
  // 置顶面板：进热区要交互、离开要恢复穿透；按钮动作转给主窗口执行。
  ipcMain.on('settings:open', () => openSettingsSurface());
  ipcMain.on('settings:close', (event) => {
    if (settingsWindow && event.sender === settingsWindow.webContents) settingsWindow.close();
  });
  // 置顶面板：进热区要交互、离开要恢复穿透；按钮动作转给主窗口执行。
  ipcMain.on('dock:set-interactive', (event, value) => {
    if (!dockWindow || event.sender !== dockWindow.getWindow()?.webContents) return;
    dockWindow.reportHover(Boolean(value));
  });
  ipcMain.on('dock:hide', (event) => {
    if (!dockWindow || event.sender !== dockWindow.getWindow()?.webContents) return;
    dockWindow.hide();
  });
  ipcMain.on('dock:action', (event, action) => {
    if (!dockWindow || event.sender !== dockWindow.getWindow()?.webContents) return;
    dockWindow.dispatch(String(action));
  });
  ipcMain.on('dock:state', (event, state) => {
    if (!dockWindow || event.sender !== mainWindow?.webContents) return;
    try { dockWindow.getWindow()?.webContents.send('dock:state', state); } catch { /* 窗口未就绪 */ }
  });
  ipcMain.on('dock:view', (event, view) => {
    if (!dockWindow || event.sender !== dockWindow.getWindow()?.webContents) return;
    dockWindow.setView(String(view));
  });
  ipcMain.handle('dock:request', (event, request = {}) => {
    if (!dockWindow || event.sender !== dockWindow.getWindow()?.webContents) return null;
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const id = ++dockQuerySeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        dockQueries.delete(id);
        resolve(null);
      }, 2500);
      dockQueries.set(id, { resolve, timer });
      try {
        mainWindow.webContents.send('dock:query', {
          id,
          type: String(request.type || ''),
          payload: request.payload || null,
        });
      } catch {
        clearTimeout(timer);
        dockQueries.delete(id);
        resolve(null);
      }
    });
  });
  ipcMain.on('dock:query-result', (event, message = {}) => {
    if (event.sender !== mainWindow?.webContents) return;
    const pending = dockQueries.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    dockQueries.delete(message.id);
    pending.resolve(message.data ?? null);
  });
  ipcMain.on('player-window:state', (event, state) => {
    if (!playerWindow || event.sender !== mainWindow?.webContents) return;
    try { playerWindow.webContents.send('player-window:state', state); } catch { /* closing */ }
  });
  ipcMain.on('player-window:command', (event, message = {}) => {
    if (!playerWindow || event.sender !== playerWindow.webContents) return;
    const name = String(message.name || '');
    if (name === 'close') {
      hidePlayerWindow();
      return;
    }
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.webContents.send('player-window:command', { name, value: message.value });
    } catch { /* not loaded */ }
  });
  ipcMain.on('player-window:close', (event) => {
    if (playerWindow && event.sender === playerWindow.webContents) hidePlayerWindow();
  });
  ipcMain.on('playlist-window:state', (event, state) => {
    if (!playlistWindow || event.sender !== mainWindow?.webContents) return;
    try { playlistWindow.webContents.send('playlist-window:state', state); } catch { /* closing */ }
  });
  ipcMain.on('playlist-window:command', (event, message = {}) => {
    if (!playlistWindow || event.sender !== playlistWindow.webContents) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { mainWindow.webContents.send('playlist-window:command', message); } catch { /* not loaded */ }
  });
  ipcMain.on('playlist-window:close', (event) => {
    if (playlistWindow && event.sender === playlistWindow.webContents) hidePlaylistWindow();
  });
  ipcMain.on('pet:chat-open', (event, open) => {
    if (event.sender === petWindow?.webContents) setPetChatOpen(Boolean(open));
  });
  ipcMain.on('pet:play-song', (event, song) => {
    if (event.sender !== petWindow?.webContents || !petVisible || !Number.isSafeInteger(song?.number)
      || song.number < 1 || !['ja', 'en'].includes(song.language)) return;
    pendingPetSong = { number: song.number, language: song.language };
    focusOrCreateMainWindow();
    deliverPetSong();
  });
  ipcMain.on('pet:song-ready', (event) => {
    if (event.sender !== mainWindow?.webContents) return;
    songReceiver = event.sender;
    deliverPetSong();
  });
  ipcMain.on('pet:open', () => {
    if (!petWindow) createPetWindow();
    showPetWindow();
  });
  ipcMain.on('pet:hide', () => hidePetWindow());
  ipcMain.on('pet:toggle', () => {
    if (petVisible) hidePetWindow();
    else {
      if (!petWindow) createPetWindow();
      showPetWindow();
    }
  });
  ipcMain.on('pet:ready', () => {
    if (petVisible) showPetWindow();
  });
  ipcMain.on('pet:is-open', (event) => {
    event.returnValue = Boolean(petVisible && petWindow && !petWindow.isDestroyed());
  });
  ipcMain.handle('pet:set-always-on-top', (_event, on) => {
    if (!petWindow || petWindow.isDestroyed()) return false;
    petWindow.setAlwaysOnTop(Boolean(on), 'floating');
    return petWindow.isAlwaysOnTop();
  });
  ipcMain.on('pet:drag-start', (_event, point) => {
    startPetDrag(point);
  });
  ipcMain.on('pet:drag-move', () => {
    if (!petDrag) return;
    // The interval keeps the window following the pointer even if the
    // renderer's pointermove stream stalls while the window travels.
    applyPetDrag();
  });
  ipcMain.on('pet:drag-end', () => {
    stopPetDrag();
  });
  ipcMain.on('pet:reset-placement', () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    stopPetDrag();
    const bounds = defaultPetBounds();
    const open = Boolean(petChatBounds);
    petChatBounds = null;
    petWindow.setBounds(bounds);
    if (open) setPetChatOpen(true);
    schedulePetStateWrite();
  });
  ipcMain.on('window:show-main', focusOrCreateMainWindow);
  ipcMain.handle('library:open-data', async () => !(await shell.openPath(DATA_DIR)));
  ipcMain.handle('library:preferences', () => legacyPreferences);
  ipcMain.handle('library:pick-folder', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender) || mainWindow || undefined;
    const result = await dialog.showOpenDialog(owner, {
      title: '选择 MementoMori 的位置',
      buttonLabel: '使用这个位置',
      properties: ['openDirectory'],
    });
    return result.canceled ? '' : (result.filePaths[0] || '');
  });
  ipcMain.handle('window:state', (event) => {
    return event.sender === mainWindow?.webContents ? mainWindowState() : null;
  });
  ipcMain.on('window:toggle-maximize', (event) => {
    if (event.sender !== mainWindow?.webContents || mainWindow.isFullScreen()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('window:toggle-fullscreen', (event) => {
    if (event.sender === mainWindow?.webContents) mainWindow.setFullScreen(!mainWindow.isFullScreen());
  });
  ipcMain.on('window:minimize', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });
  ipcMain.on('window:close', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
}

let legacyPreferences = {};

async function boot() {
  perf('app.whenReady → boot() 开始');
  Menu.setApplicationMenu(null);
  try {
    const { createLibrary } = await import('../library.mjs');
    const publicDir = path.join(ROOT, 'public');
    await fs.promises.access(path.join(publicDir, 'index.html'));
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    const oldLyrics = path.join(ROOT, 'data', 'lyrics-overrides.json');
    try {
      await fs.promises.copyFile(oldLyrics, path.join(DATA_DIR, 'lyrics-overrides.json'), fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error;
    }
    perf('开始 createLibrary');
    const handle = createLibrary({ publicDir, dataDir: DATA_DIR, version: VERSION });
    perf('createLibrary 完成');
    protocol.handle('anemone', (request) => {
      if (new URL(request.url).host !== 'library') return new Response(null, { status: 404 });
      return handle(request);
    });
    // Migration reads the previous Chromium profile without starting a server.
    legacyPreferences = await migratePreferences(app.getPath('userData')).catch((error) => {
      console.warn('[preferences]', error);
      return {};
    });
    updater = updaterModule
      ? updaterModule.createUpdater({ app, dialog, getWindow: () => mainWindow, log: console, version: VERSION })
      : null;
    registerIpc();
    shortcuts = createShortcutManager({
      send: (action) => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send('player:command', action);
        }
      },
      log: console,
    });
    shortcuts.registerAll();
    wallpaperStore.load();
    wallpaper = createWallpaperController({
      app,
      screen,
      getWindow: () => mainWindow,
      getStore: () => wallpaperStore.load(),
      helperDir: path.join(DATA_DIR, 'tools', 'wallpaper'),
      // 壁纸窗口也吃界面缩放：鼠标转发要把物理像素换算回页面坐标。
      getUiScale: () => uiScaleApplied,
      // 多显示器：只占一块屏，绝不横跨整个虚拟桌面。
      getTargetRect: () => wallpaperTargetRect(),
      log: console,
    });
    app.on('will-quit', () => {
      try { audioEngine?.dispose?.(); } catch { /* 已经在退出 */ }
      try { wallpaper?.dispose(); } catch { /* 已经在退出 */ }
      try { shortcuts?.dispose(); } catch { /* 已经在退出 */ }
    });
    // 壁纸状态只由状态机广播驱动：进入/退出窗口模式、面板显隐、托盘菜单都从这里同步。
    let lastPhase = 'off';
    app.on('wallpaper:state', (state) => {
      const report = state || wallpaperReport();
      const phase = report.phase || 'off';
      const wanted = report.desired ?? report.enabled;
      syncDockVisibility(report);
      if (wanted && (phase === 'attaching' || phase === 'on')) {
        if (lastPhase === 'off' || lastPhase === 'degraded') {
          applyWallpaperWindowMode(true);
        }
        if (phase === 'on' && lastPhase !== 'on') startCoverWatch();
      } else if (phase === 'off' || phase === 'degraded') {
        if (lastPhase !== 'off' && lastPhase !== 'degraded') {
          applyWallpaperWindowMode(false);
          scheduleRevealMainWindow();
          stopCoverWatch();
          coverVisible = true;
          // 退出壁纸后这两个窗口没有存在的意义，一并收起来。
          syncAuxWindows();
        }
      }
      lastPhase = phase;
      notifyWallpaperState();
      refreshTrayMenu();
    });
    // 开机自启动：启动时先按偏好校准一次登录项，避免用户在系统设置里改乱了。
    const autoStartWanted = wallpaperStore.get('auto_start_wallpaper', false) === true;
    if (app.isPackaged) applyAutoStart(autoStartWanted);
    // 由登录项带 --wallpaper 启动时，这一次直接进壁纸层。
    const forcedWallpaper = process.argv.includes(AUTO_START_ARG);
    // 界面缩放要在第一个窗口之前定下来：主窗口照倍率建，页面第一帧就是对的。
    loadUiScalePref();
    uiScaleApplied = effectiveUiScalePercent(screen.getPrimaryDisplay());
    watchDisplays();
    watchRenderers();
    booted = true;
    createMainWindow();
    createTray();
    // 上次退出时是壁纸模式：等页面把第一个角色画好再挂进壁纸层。
    if (forcedWallpaper || wallpaperStore.get('wallpaper_mode', false) === true) {
      wallpaperStore.set('wallpaper_mode', true);
      wallpaperAttachPending = true;
      const attachNow = async () => {
        if (!wallpaperAttachPending) return;
        wallpaperAttachPending = false;
        if (!wallpaper || !mainWindow || mainWindow.isDestroyed()) return;
        await wallpaper.setEnabled(true);
      };
      mainWindow?.webContents.once('did-finish-load', () => {
        // 页面报告角色就绪会提前触发；这里只是兜底（页面起不来也不能一直不挂）。
        setTimeout(attachNow, 9000);
      });
      ipcMain.once('wallpaper:page-ready', attachNow);
    }
    if (process.env.ANEMONE_PET_OPEN === 'true') {
      createPetWindow();
      showPetWindow();
    }
  } catch (error) {
    console.error(error);
    dialog.showErrorBox('Anemone Echo 无法启动', `无法加载本地资料库。\n\n${error.message}`);
    app.quit();
  }
}

// ---- temporary boot trace (remove before shipping) ----
try {
  const traceFile = () => path.join(app.getPath('userData'), 'boot-trace.log');
  const trace = (line) => { try { fs.appendFileSync(traceFile(), `${new Date().toISOString()} ${line}\n`); } catch { /* ignore */ } };
  trace('--- new run ---');
  process.on('uncaughtException', (error) => { trace('uncaught: ' + (error && (error.stack || error.message || error))); });
  process.on('unhandledRejection', (reason) => { trace('unhandled: ' + String(reason && (reason.stack || reason.message) || reason)); });
  process.on('exit', (code) => trace('exit ' + code));
  app.on('before-quit', () => trace('before-quit'));
  app.on('window-all-closed', () => trace('window-all-closed'));
  app.on('render-process-gone', (_e, _wc, details) => trace('render-gone ' + JSON.stringify(details)));
  app.on('child-process-gone', (_e, details) => trace('child-gone ' + JSON.stringify(details)));
  app.whenReady().then(() => trace('ready'));
} catch { /* ignore */ }
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    focusOrCreateMainWindow();
  });
  app.on('activate', () => {
    focusOrCreateMainWindow();
  });
  app.whenReady().then(() => { try { require('node:fs').appendFileSync(require('node:path').join(app.getPath('userData'), 'boot-trace.log'), 'boot() start\n'); } catch {} return boot(); }).catch((error) => { try { require('node:fs').appendFileSync(require('node:path').join(app.getPath('userData'), 'boot-trace.log'), 'boot failed: ' + (error && (error.stack || error.message || error)) + '\n'); } catch {} });
  app.on('window-all-closed', () => { if (booted) app.quit(); });
}

