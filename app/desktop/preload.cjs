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
});

