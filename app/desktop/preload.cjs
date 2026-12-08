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
  // 界面缩放：整个界面（布局 + 字号 + 画布）按显示器一起放大，主进程执行。
  display: {
    scale: () => invoke('ui:scale'),
    setScale: (pref) => invoke('ui:scale:set', {
      mode: pref?.mode === 'manual' ? 'manual' : 'auto',
      percent: Number(pref?.percent),
    }),
    onScale: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('ui:scale', (_event, report) => {
        try { fn(report); } catch { /* 调用方还没准备好 */ }
      });
    },
  },
  // 高保真音频引擎：WASAPI 共享/独占、ASIO、DSD/DoP、DSP 与音频分析。
  // 原生模块只在主进程里，这里按白名单转发，渲染层拿到的已经是解析好的对象。
  audio: {
    overview: () => invoke('audio:overview'),
    analysis: () => invoke('audio:analysis'),
    call: (method, ...args) => invoke('audio:call', { method: String(method), args }),
  },
  // OPRA 耳机补偿目录：主进程下载并缓存，渲染层只发搜索/取详情。
  opra: {
    search: (query, limit) => invoke('opra:search', { query: String(query || ''), limit: Number(limit) || 40 }),
    get: (id) => invoke('opra:get', String(id || '')),
    refresh: () => invoke('opra:refresh'),
    status: () => invoke('opra:status'),
  },
  // 桌面壁纸模式：把窗口挂进 WorkerW，只保留舞台，鼠标由 helper 转发进来。
  wallpaper: {
    state: () => invoke('wallpaper:get'),
    probeCursor: () => invoke('wallpaper:probe-cursor'),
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
  presentation: {
    foreground: () => invoke('presentation:foreground'),
    covered: () => invoke('presentation:covered'),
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
  app: {
    version: () => invoke('app:version'),
  },
  updates: {
    check: () => invoke('updates:check'),
    pick: () => invoke('updates:pick'),
    inspect: (file) => invoke('updates:inspect', String(file || '')),
    download: (pkg) => invoke('updates:download', pkg && typeof pkg === 'object' ? pkg : {}),
    apply: (file, options) => invoke('updates:apply', { file: String(file || ''), allowSame: options?.allowSame === true }),
    relaunch: () => invoke('updates:relaunch'),
    onProgress: (fn) => {
      if (typeof fn !== 'function') return () => {};
      const listener = (_event, progress) => {
        try { fn(progress || {}); } catch { /* window gone */ }
      };
      ipcRenderer.on('updates:progress', listener);
      return () => ipcRenderer.removeListener('updates:progress', listener);
    },
  },
  settings: {
    open: () => ipcRenderer.send('settings:open'),
    close: () => ipcRenderer.send('settings:close'),
    action: (name) => ipcRenderer.send('settings:action', String(name)),
    onAction: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('settings:action', (_event, action) => {
        try { fn(String(action)); } catch { /* window gone */ }
      });
    },
  },
  shortcuts: {
    status: () => invoke('shortcuts:get'),
    retry: () => invoke('shortcuts:retry'),
  },
  player: {
    onCommand: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('player:command', (_event, command) => {
        try { fn(String(command)); } catch { /* window gone */ }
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
    hide: () => ipcRenderer.send('dock:hide'),
    action: (name) => ipcRenderer.send('dock:action', String(name)),
    pushState: (state) => ipcRenderer.send('dock:state', state),
    setView: (view) => ipcRenderer.send('dock:view', String(view)),
    request: (type, payload = null) => invoke('dock:request', { type: String(type), payload }),
    onQuery: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('dock:query', async (_event, message = {}) => {
        let data = null;
        try { data = await fn(message); } catch { data = null; }
        ipcRenderer.send('dock:query-result', { id: message.id, data });
      });
    },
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
  // 壁纸模式底部的独立播放条窗口。
  playerWindow: {
    pushState: (state) => ipcRenderer.send('player-window:state', state),
    command: (name, value) => ipcRenderer.send('player-window:command', { name: String(name), value }),
    close: () => ipcRenderer.send('player-window:close'),
    onState: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('player-window:state', (_event, state) => {
        try { fn(state); } catch { /* window gone */ }
      });
    },
    onVisibility: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('player-window:visibility', (_event, visible) => {
        try { fn(Boolean(visible)); } catch { /* window gone */ }
      });
    },
    onCommand: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('player-window:command', (_event, message = {}) => {
        try { fn(message); } catch { /* window gone */ }
      });
    },
  },
  // 壁纸模式的独立歌单窗口。
  playlistWindow: {
    pushState: (state) => ipcRenderer.send('playlist-window:state', state),
    command: (message) => ipcRenderer.send('playlist-window:command', message),
    close: () => ipcRenderer.send('playlist-window:close'),
    onState: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('playlist-window:state', (_event, state) => {
        try { fn(state); } catch { /* window gone */ }
      });
    },
    onVisibility: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('playlist-window:visibility', (_event, visible) => {
        try { fn(Boolean(visible)); } catch { /* window gone */ }
      });
    },
    onCommand: (fn) => {
      if (typeof fn !== 'function') return;
      ipcRenderer.on('playlist-window:command', (_event, message = {}) => {
        try { fn(message); } catch { /* window gone */ }
      });
    },
  },
});

