export const $ = (selector, scope = document) => scope.querySelector(selector);
export const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function fmtTime(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return '0:00';
  const mins = Math.floor(value / 60);
  const secs = Math.floor(value % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function fmtClock(date = new Date()) {
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.json()).error || '';
    } catch { /* noop */ }
    throw new Error(`${response.status} ${response.statusText}${detail ? ` · ${detail}` : ''}`);
  }
  return response.json();
}

export async function restoreDesktopPreferences() {
  if (!window.anemone?.library?.preferences) return;
  try {
    if (localStorage.getItem('anemone.preferencesVersion') === '1') return;
    const records = await window.anemone.library.preferences();
    if (!records) return;
    for (const [key, value] of Object.entries(records)) {
      if (key.startsWith('anemone.') && typeof value === 'string' && localStorage.getItem(key) === null) {
        localStorage.setItem(key, value);
      }
    }
    localStorage.setItem('anemone.preferencesVersion', '1');
  } catch { /* Storage may be unavailable in a temporary profile. */ }
}

export class Storage {
  static read(key, fallback) {
    try {
      const raw = localStorage.getItem(`anemone.${key}`);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  static write(key, value) {
    try {
      localStorage.setItem(`anemone.${key}`, JSON.stringify(value));
    } catch { /* storage may be blocked */ }
  }

  static remove(key) {
    try { localStorage.removeItem(`anemone.${key}`); } catch { /* noop */ }
  }
}

export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripBrackets(text) {
  return String(text || '').replace(/\[[^\]]*]/g, '');
}

export function sanitizeName(name) {
  return String(name || 'memory').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 90);
}

export function downloadFile(filename, content, type = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function debounce(fn, wait = 180) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export function roman(value) {
  const number = Math.max(1, Math.min(30, Number(value) || 1));
  const table = [
    [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ];
  let left = number;
  let out = '';
  for (const [amount, symbol] of table) {
    while (left >= amount) {
      out += symbol;
      left -= amount;
    }
  }
  return out;
}

export function jpNumeral(value) {
  const list = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  const n = Math.max(0, Math.min(10, Number(value) || 0));
  return list[n];
}
