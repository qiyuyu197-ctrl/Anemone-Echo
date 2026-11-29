'use strict';

const { BrowserWindow, session } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

async function migratePreferences(userData) {
  const snapshot = path.join(userData, 'legacy-preferences.json');
  try { return JSON.parse(await fs.readFile(snapshot, 'utf8')); } catch { /* first launch */ }

  const desktopSession = session.defaultSession;
  const origins = Array.from({ length: 10 }, (_, index) => `http://127.0.0.1:${5290 + index}`);
  const allowed = new Set(origins);
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  const preferences = {};
  desktopSession.protocol.handle('http', (request) => {
    if (!allowed.has(new URL(request.url).origin)) return new Response(null, { status: 404 });
    return new Response('<!doctype html><meta charset=utf-8>', { headers: { 'content-type': 'text/html' } });
  });
  try {
    for (const origin of origins) {
      await window.loadURL(`${origin}/`);
      const records = await window.webContents.executeJavaScript(`Object.fromEntries(
        Object.keys(localStorage).filter((key) => key.startsWith('anemone.'))
          .map((key) => [key, localStorage.getItem(key)])
      )`);
      // The old launcher preferred 5290; only fill missing keys from other ports.
      for (const [key, value] of Object.entries(records)) if (!(key in preferences)) preferences[key] = value;
    }
    await fs.writeFile(snapshot, JSON.stringify(preferences), 'utf8');
    return preferences;
  } finally {
    desktopSession.protocol.unhandle('http');
    window.destroy();
  }
}

module.exports = { migratePreferences };
