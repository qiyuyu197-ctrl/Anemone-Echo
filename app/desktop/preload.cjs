'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, payload) {
  return ipcRenderer.invoke(channel, payload).catch(() => null);
}

contextBridge.exposeInMainWorld('anemone', {
  desktop: true,
  library: {
    openData: () => invoke('library:open-data'),
    preferences: () => invoke('library:preferences'),
    // 「游戏本体」面板用：选一个目录（MementoMori 安装位置或它的数据目录）。
    pickFolder: () => invoke('library:pick-folder'),
  },
  pet: {
    open: () => ipcRenderer.send('pet:open'),
    hide: () => ipcRenderer.send('pet:hide'),
    toggle: () => ipcRenderer.send('pet:toggle'),
    isOpen: () => ipcRenderer.sendSync('pet:is-open') === true,
    ready: () => ipcRenderer.send('pet:ready'),
    setChatOpen: (open) => ipcRenderer.send('pet:chat-open', Boolean(open)),
    playSong: (song) => ipcRenderer.send('pet:play-song', { number: Number(song?.number), language: song?.language }),
    onSong: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('pet:song', (_event, song) => fn(song));
      ipcRenderer.send('pet:song-ready');
    },
    setAlwaysOnTop: (on) => invoke('pet:set-always-on-top', Boolean(on)),
    beginDrag: (point = {}) => ipcRenderer.send('pet:drag-start', {
      screenX: Number(point.screenX),
      screenY: Number(point.screenY),
    }),
    moveDrag: (point = {}) => ipcRenderer.send('pet:drag-move', {
      screenX: Number(point.screenX),
      screenY: Number(point.screenY),
    }),
    endDrag: () => ipcRenderer.send('pet:drag-end'),
    resetPlacement: () => ipcRenderer.send('pet:reset-placement'),
    onState: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('pet:state', (_event, open) => {
        try { fn(Boolean(open)); } catch { /* window gone */ }
      });
    },
  },
  window: {
    showMain: () => ipcRenderer.send('window:show-main'),
    minimize: () => ipcRenderer.send('window:minimize'),
    close: () => ipcRenderer.send('window:close'),
    state: () => invoke('window:state'),
    toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
    toggleFullscreen: () => ipcRenderer.send('window:toggle-fullscreen'),
    onState: (fn) => {
      if (typeof fn === 'function') ipcRenderer.on('window:state', (_event, state) => fn(state));
    },
  },
  // 桌面壁纸模式：把窗口挂进 WorkerW，只保留舞台，鼠标由 helper 转发进来。
  wallpaper: {
    state: () => invoke('wallpaper:get'),
    set: (enabled) => invoke('wallpaper:set', Boolean(enabled)),
    setForwardMouse: (enabled) => invoke('wallpaper:forward-mouse', Boolean(enabled)),
    autoStart: (enabled) => invoke('wallpaper:auto-start', enabled === undefined ? undefined : Boolean(enabled)),
    // 页面画好第一个角色后告诉主进程：现在可以挂壁纸了。
    ready: () => ipcRenderer.send('wallpaper:page-ready'),
    onState: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('wallpaper:state', (_event, state) => {
        try { fn(state); } catch { /* window gone */ }
      });
    },
  },
  // 壁纸是否真的可见（被别的窗口盖住时页面会降帧）。
  stage: {
    onVisible: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('stage:visible', (_event, value) => {
        try { fn(Boolean(value)); } catch { /* window gone */ }
      });
    },
  },
  // 托盘菜单发过来的「打开设置」。
  menu: {
    onOpenSettings: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('anemone:open-settings', () => {
        try { fn(); } catch { /* window gone */ }
      });
    },
  },
  // 壁纸模式的右上角面板（独立置顶窗口）。
  dock: {
    setInteractive: (value) => ipcRenderer.send('dock:set-interactive', Boolean(value)),
    action: (name) => ipcRenderer.send('dock:action', String(name)),
    pushState: (state) => ipcRenderer.send('dock:state', state),
    onInteractive: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('dock:interactive', (_event, value) => {
        try { fn(Boolean(value)); } catch { /* window gone */ }
      });
    },
    onVisible: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('dock:visible', (_event, value) => {
        try { fn(Boolean(value)); } catch { /* window gone */ }
      });
    },
    onState: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('dock:state', (_event, state) => {
        try { fn(state); } catch { /* window gone */ }
      });
    },
    onAction: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('anemone:dock-action', (_event, action) => {
        try { fn(String(action)); } catch { /* window gone */ }
      });
    },
  },
});

