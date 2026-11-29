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
const { app, BrowserWindow, Menu, ipcMain, screen, shell, protocol, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { migratePreferences } = require('./migrate.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const VERSION = require(path.join(ROOT, 'package.json')).version;
const APP_URL = 'anemone://library';
protocol.registerSchemesAsPrivileged([{
  scheme: 'anemone',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);
const APP_TITLE = 'Anemone Echo';
const PET_SIZE = { width: 430, height: 575 };
const PET_CHAT_WIDTH = 350;
const IS_DEV = process.env.ANEMONE_DEV === '1';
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
let petChatBounds = null;
let songReceiver = null;
let pendingPetSong = null;
let petStateTimer = 0;
let booted = false;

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
  // Windows reports the screen in physical pixels at some DPI scales; convert
  // back to DIP so the window never extends past the actual work area.
  const width = Math.min(1440, Math.max(900, area.width - 28));
  const height = Math.min(920, Math.max(560, area.height - 28));
  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(720, width),
    minHeight: Math.min(640, height),
    show: false,
    frame: false,
    backgroundColor: '#efe8dc',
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
  mainWindow.loadURL(`${APP_URL}/`).catch(console.error);
  mainWindow.once('ready-to-show', () => {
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
    minWidth: 320,
    minHeight: 420,
    maxWidth: 1100,
    maxHeight: 960,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    movable: true,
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

function registerIpc() {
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
  ipcMain.on('pet:drag-start', (event, point) => {
    if (!petWindow || petWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const [x, y] = petWindow.getPosition();
    petDrag = {
      cursorX: cursor.x,
      cursorY: cursor.y,
      windowX: x,
      windowY: y,
      pointerX: Number(point?.screenX) || cursor.x,
      pointerY: Number(point?.screenY) || cursor.y,
    };
  });
  ipcMain.on('pet:drag-move', (_event, point) => {
    if (!petDrag || !petWindow || petWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const x = petDrag.windowX + (cursor.x - petDrag.cursorX);
    const y = petDrag.windowY + (cursor.y - petDrag.cursorY);
    petWindow.setPosition(Math.round(x), Math.round(y), false);
  });
  ipcMain.on('pet:drag-end', () => {
    petDrag = null;
    schedulePetStateWrite();
  });
  ipcMain.on('pet:reset-placement', () => {
    if (!petWindow || petWindow.isDestroyed()) return;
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
    const handle = createLibrary({ publicDir, dataDir: DATA_DIR, version: VERSION });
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
    booted = true;
    createMainWindow();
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
