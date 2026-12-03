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
const { app, BrowserWindow, Menu, ipcMain, screen, shell, protocol, dialog, Tray, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { migratePreferences } = require('./migrate.cjs');
const { createWallpaperController } = require('./wallpaper.cjs');
const { createDockWindow } = require('./dock.cjs');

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
let tray = null;
let dockWindow = null;
// 启动时自动挂壁纸：等渲染进程说"角色已经画好"再挂，别和首模型加载抢资源。
let wallpaperAttachPending = false;

/* ── 壁纸模式的偏好（wallpaper_mode / wallpaper_forward_mouse） ───────── */

function wallpaperStoreFile() {
  return path.join(app.getPath('userData'), 'wallpaper-state.json');
}

const wallpaperStore = {
  data: {},
  load() {
    try { this.data = JSON.parse(fs.readFileSync(wallpaperStoreFile(), 'utf8')) || {}; }
    catch { this.data = {}; }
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
  }, 2000);
  coverTimer.unref?.();
}

function applyWallpaperWindowMode(on) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (on) {
    mainWindow.setSkipTaskbar(true);
    mainWindow.setAlwaysOnTop(false);
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    const area = dipWorkArea(screen.getDisplayMatching(mainWindow.getBounds()));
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
  const width = Math.min(PET_SIZE.width, Math.max(340, area.width - 40));
  const height = Math.min(PET_SIZE.height, Math.max(440, area.height - 52));
  return clampPetBounds({
    x: Math.round(area.x + area.width - width - 20),
    y: Math.round(area.y + area.height - height - 20),
    width,
    height,
  });
}

function focusOrCreateMainWindow() {
  // 壁纸模式下主窗口被挂进了桌面壁纸层，show() 拉不出来：先把壁纸模式退掉再当普通窗口用。
  if (wallpaper?.isAttached()) {
    wallpaper.setEnabled(false);
    applyWallpaperWindowMode(false);
    notifyWallpaperState();
    // detach 是异步的（helper 要把窗口 SetParent 回桌面，几十到几百毫秒），
    // 这一刻 show() 还挂在 Progman 下面，等于白亮；补几次确保用户真的看到窗口。
    scheduleRevealMainWindow();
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
  return { maximized: mainWindow.isMaximized(), fullscreen: mainWindow.isFullScreen() };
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
  const area = dipWorkArea();
  const petSize = {
    width: Math.min(PET_SIZE.width, Math.max(340, area.width - 40)),
    height: Math.min(PET_SIZE.height, Math.max(440, area.height - 52)),
  };
  const remembered = readPetState();
  const bounds = remembered
    ? clampPetBounds({ ...remembered, ...petSize })
    : defaultPetBounds();
  petWindow = new BrowserWindow({
    ...bounds,
    minWidth: 380,
    minHeight: 520,
    maxWidth: 1100,
    maxHeight: 1000,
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
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  petWindow.setAlwaysOnTop(true, 'floating');
  petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  guardNavigation(petWindow);
  petWindow.loadURL(`${APP_URL}/pet.html?desktop=1`).catch(console.error);
  petWindow.once('ready-to-show', () => {
    if (petVisible) petWindow.showInactive();
  });
  petWindow.on('closed', () => {
    stopPetDrag();
    petWindow = null;
    petChatBounds = null;
    petVisible = false;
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
    const width = Math.max(compact.width, Math.min(1100, compact.width + PET_CHAT_WIDTH, Math.floor(area.width - 12)));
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
  let pass = 0;
  const correct = () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    const bounds = petWindow.getBounds();
    const target = petChatBounds ? petChatBounds.expanded : null;
    const width = target?.width || PET_SIZE.width;
    const height = target?.height || PET_SIZE.height;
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
  const attached = Boolean(wallpaper?.isAttached());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: attached ? '回到主窗口' : '显示主窗口', click: () => focusOrCreateMainWindow() },
    { type: 'separator' },
    {
      label: '桌面壁纸模式',
      type: 'checkbox',
      checked: wallpaperStore.get('wallpaper_mode', false) === true,
      click: (item) => {
        if (!wallpaper) return;
        const result = wallpaper.setEnabled(Boolean(item.checked));
        applyWallpaperWindowMode(Boolean(item.checked));
        notifyWallpaperState();
        if (!result.ok && result.error) dialog.showMessageBox({ message: '壁纸模式没能打开', detail: result.error });
        refreshTrayMenu();
      },
    },
    {
      label: '壁纸模式保留交互',
      type: 'checkbox',
      checked: wallpaperStore.get('wallpaper_forward_mouse', true) !== false,
      click: (item) => {
        wallpaper?.setForwardMouse(Boolean(item.checked));
        notifyWallpaperState();
        refreshTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: '打开设置',
      click: () => {
        focusOrCreateMainWindow();
        notify('anemone:open-settings');
      },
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
  for (const win of [mainWindow, petWindow]) {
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
    onAction: (action) => notify('anemone:dock-action', action),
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

function syncDockVisibility() {
  if (wallpaper?.isAttached()) ensureDockWindow();
  else destroyDockWindow();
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

function registerIpc() {
  ipcMain.handle('wallpaper:get', () => wallpaperReport());
  ipcMain.handle('wallpaper:set', async (_event, value) => {
    if (!wallpaper) return { ok: false, error: '壁纸模式只在桌面版可用' };
    const result = wallpaper.setEnabled(Boolean(value));
    applyWallpaperWindowMode(Boolean(value));
    notifyWallpaperState();
    return result;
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
  ipcMain.on('dock:set-interactive', (event, value) => {
    if (!dockWindow || event.sender !== dockWindow.getWindow()?.webContents) return;
    dockWindow.reportHover(Boolean(value));
  });
  ipcMain.on('dock:action', (event, action) => {
    if (!dockWindow || event.sender !== dockWindow.getWindow()?.webContents) return;
    dockWindow.dispatch(String(action));
  });
  ipcMain.on('dock:state', (event, state) => {
    if (!dockWindow || event.sender !== mainWindow?.webContents) return;
    try { dockWindow.getWindow()?.webContents.send('dock:state', state); } catch { /* 窗口未就绪 */ }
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
    registerIpc();
    wallpaperStore.load();
    wallpaper = createWallpaperController({
      app,
      screen,
      getWindow: () => mainWindow,
      getStore: () => wallpaperStore.load(),
      helperDir: path.join(DATA_DIR, 'tools', 'wallpaper'),
      log: console,
    });
    // 壁纸挂上时才有右上角面板；退出壁纸就把它销毁，别留一个置顶窗。
    let wasAttached = false;
    app.on('wallpaper:state', (state) => {
      syncDockVisibility();
      const nowAttached = Boolean(state && state.attached);
      if (wasAttached && !nowAttached) {
        scheduleRevealMainWindow();
        stopCoverWatch();
        coverVisible = true;
      }
      if (!wasAttached && nowAttached) startCoverWatch();
      wasAttached = nowAttached;
    });
    // 开机自启动：启动时先按偏好校准一次登录项，避免用户在系统设置里改乱了。
    const autoStartWanted = wallpaperStore.get('auto_start_wallpaper', false) === true;
    if (app.isPackaged) applyAutoStart(autoStartWanted);
    // 由登录项带 --wallpaper 启动时，这一次直接进壁纸层。
    const forcedWallpaper = process.argv.includes(AUTO_START_ARG);
    booted = true;
    createMainWindow();
    createTray();
    // 上次退出时是壁纸模式：等页面把第一个角色画好再挂进壁纸层。
    if (forcedWallpaper || wallpaperStore.get('wallpaper_mode', false) === true) {
      wallpaperStore.set('wallpaper_mode', true);
      wallpaperAttachPending = true;
      const attachNow = () => {
        if (!wallpaperAttachPending) return;
        wallpaperAttachPending = false;
        if (!wallpaper || !mainWindow || mainWindow.isDestroyed()) return;
        const result = wallpaper.setEnabled(true);
        if (result.ok) applyWallpaperWindowMode(true);
        notifyWallpaperState();
        refreshTrayMenu();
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
  app.whenReady().then(boot);
  app.on('window-all-closed', () => { if (booted) app.quit(); });
}
