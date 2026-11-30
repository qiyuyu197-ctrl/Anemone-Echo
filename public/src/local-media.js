/**
 * Local audio library
 * -------------------
 * Files imported by the user are kept in IndexedDB (never uploaded and never
 * copied into the read-only game asset tree). Blobs stay on this device, while
 * lightweight metadata drives the UI. Object URLs are cached per session.
 */

const DB_NAME = 'anemone-echo-media';
const DB_VERSION = 1;
const TRACK_STORE = 'tracks';
const SETTING_STORE = 'settings';
const THEME_KEY = 'themeTrackId';
const audioUrls = new Map();
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TRACK_STORE)) {
        const store = db.createObjectStore(TRACK_STORE, { keyPath: 'id' });
        store.createIndex('addedAt', 'addedAt');
      }
      if (!db.objectStoreNames.contains(SETTING_STORE)) {
        db.createObjectStore(SETTING_STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本地媒体库'));
    request.onblocked = () => reject(new Error('本地媒体库被另一个窗口占用'));
  });
  return dbPromise;
}

function run(storeName, mode, action) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    let result;
    try {
      result = action(store);
    } catch (error) {
      reject(error);
      return;
    }
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error || new Error('本地媒体库读写失败'));
    transaction.onabort = () => reject(transaction.error || new Error('本地媒体库操作已取消'));
  }));
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('本地媒体库读取失败'));
  });
}

function idFor(file) {
  const random = Math.random().toString(36).slice(2, 8);
  return `lm-${Date.now().toString(36)}-${random}`;
}

function cleanTitle(name) {
  return String(name || '')
    .replace(/\.[A-Za-z0-9]{1,6}$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || '未命名曲目';
}

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  if (size >= 1024) return `${Math.round(size / 1024)} KB`;
  return `${size} B`;
}

function probeDuration(url) {
  return new Promise((resolve) => {
    const probe = new Audio();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { probe.removeAttribute('src'); probe.load(); } catch { /* ignore */ }
      resolve(Number.isFinite(value) ? value : 0);
    };
    probe.preload = 'metadata';
    probe.addEventListener('loadedmetadata', () => finish(probe.duration), { once: true });
    probe.addEventListener('error', () => finish(0), { once: true });
    setTimeout(() => finish(0), 5000);
    probe.src = url;
  });
}

function metadataOf(record, url = '') {
  const { blob, ...meta } = record;
  return {
    ...meta,
    sizeLabel: formatSize(meta.size),
    duration: Number(meta.duration) || 0,
    url,
  };
}

export const LocalMedia = {
  async list() {
    const db = await openDb();
    const store = db.transaction(TRACK_STORE, 'readonly').objectStore(TRACK_STORE);
    const records = await requestResult(store.getAll());
    return records
      .map((record) => metadataOf(record, audioUrls.get(record.id) || ''))
      .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
  },

  async add(file) {
    if (!file || !file.size) throw new Error('这个文件是空的。');
    if (!/^audio\//.test(file.type) && !/\.(mp3|m4a|aac|flac|wav|ogg|oga|opus|weba|webm)$/i.test(file.name || '')) {
      throw new Error('请选择音频文件（mp3 / m4a / flac / wav / ogg …）。');
    }
    const id = idFor(file);
    const blob = file.slice(0, file.size, file.type || '');
    let url = URL.createObjectURL(blob);
    audioUrls.set(id, url);
    const duration = await probeDuration(url);
    const record = {
      id,
      name: String(file.name || 'audio'),
      title: cleanTitle(file.name),
      type: file.type || 'audio/mpeg',
      size: file.size,
      duration,
      addedAt: Date.now(),
      blob,
    };
    await run(TRACK_STORE, 'readwrite', (store) => store.put(record));
    return metadataOf(record, url);
  },

  async getUrl(id) {
    const key = String(id || '');
    if (!key) return '';
    const cached = audioUrls.get(key);
    if (cached) return cached;
    const db = await openDb();
    const record = await requestResult(db.transaction(TRACK_STORE, 'readonly').objectStore(TRACK_STORE).get(key));
    if (!record?.blob) return '';
    const url = URL.createObjectURL(record.blob);
    audioUrls.set(key, url);
    return url;
  },

  async get(id) {
    const url = await this.getUrl(id);
    if (!url) return null;
    const db = await openDb();
    const row = await requestResult(db.transaction(TRACK_STORE, 'readonly').objectStore(TRACK_STORE).get(String(id)));
    return row ? metadataOf(row, url) : null;
  },

  async remove(id) {
    const key = String(id || '');
    await run(TRACK_STORE, 'readwrite', (store) => store.delete(key));
    const url = audioUrls.get(key);
    if (url) URL.revokeObjectURL(url);
    audioUrls.delete(key);
    if (await this.themeId() === key) await this.setTheme('');
  },

  async themeId() {
    try {
      const db = await openDb();
      const row = await requestResult(db.transaction(SETTING_STORE, 'readonly').objectStore(SETTING_STORE).get(THEME_KEY));
      return String(row?.value || '');
    } catch {
      return '';
    }
  },

  async setTheme(id) {
    const value = String(id || '');
    if (!value) {
      await run(SETTING_STORE, 'readwrite', (store) => store.delete(THEME_KEY));
      return '';
    }
    await run(SETTING_STORE, 'readwrite', (store) => store.put({ key: THEME_KEY, value }));
    return value;
  },

  /** Resolve the stored opening theme into a playable object URL. */
  async themeUrl() {
    const id = await this.themeId();
    if (!id) return { id: '', url: '', track: null };
    try {
      const track = await this.get(id);
      return track ? { id, url: track.url, track } : { id: '', url: '', track: null };
    } catch {
      return { id: '', url: '', track: null };
    }
  },

  formatSize,
};
