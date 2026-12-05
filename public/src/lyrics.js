import { $, downloadFile, esc, fetchJson, fmtTime, sanitizeName } from './util.js';

const TIME_TAG = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

export function parseLrc(raw) {
  if (!raw) return [];
  const lines = [];
  for (const source of String(raw).replace(/\r/g, '').split('\n')) {
    if (!source.trim()) continue;
    TIME_TAG.lastIndex = 0;
    const stamps = [];
    let match;
    while ((match = TIME_TAG.exec(source))) {
      const minutes = Number(match[1]) || 0;
      const seconds = Number(match[2]) || 0;
      const fractionRaw = match[3] || '0';
      const fraction = Number(fractionRaw.padEnd(3, '0').slice(0, 3)) / 1000;
      stamps.push(minutes * 60 + seconds + fraction);
    }
    if (!stamps.length) continue;
    let text = source.replace(TIME_TAG, '');
    STAMP_CLEAN.lastIndex = 0;
    text = text.replace(STAMP_CLEAN, '').trim();
    if (!text) continue;
    for (const time of stamps) lines.push({ time, text });
  }
  return lines.sort((a, b) => a.time - b.time);
}

const STAMP_CLEAN = /\[[^\]]*]/g;

export function toLrc(lines, { title = '', artist = '' } = {}) {
  const head = [];
  if (title) head.push(`[ti:${title}]`);
  if (artist) head.push(`[ar:${artist}]`);
  head.push('[al:MEMENTO MORI]', '[by:Anemone Echo]');
  const body = [...lines]
    .sort((a, b) => a.time - b.time)
    .map((line) => {
      const minute = Math.floor(Math.max(0, line.time) / 60);
      const seconds = Math.max(0, line.time) - minute * 60;
      const stamp = `${String(minute).padStart(2, '0')}:${seconds.toFixed(2).padStart(5, '0')}`;
      return `[${stamp}]${line.text}`;
    });
  return `${head.join('\n')}\n${body.join('\n')}\n`;
}

export function parseTime(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const match = /^(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?$/.exec(text);
  if (!match) return null;
  const minutes = Number(match[1]) || 0;
  const seconds = Number(match[2]) || 0;
  const fraction = Number((match[3] || '0').padEnd(3, '0').slice(0, 3)) / 1000;
  return minutes * 60 + seconds + fraction;
}

export function timeInput(value) {
  const total = Math.max(0, Number(value) || 0);
  const minute = Math.floor(total / 60);
  const seconds = total - minute * 60;
  return `${String(minute).padStart(2, '0')}:${seconds.toFixed(2).padStart(5, '0')}`;
}

export class LyricBook {
  constructor(bootstrap) {
    this.songs = bootstrap.songs?.songs || {};
    this.overrides = bootstrap.lyrics?.songs || {};
    this.cache = new Map();
  }

  song(songId) {
    return this.songs[String(songId)] || null;
  }

  hasOverride(songId, language) {
    return Array.isArray(this.overrides?.[String(songId)]?.[language]?.lines);
  }

  lines(songId, language = 'ja') {
    const key = `${songId}:${language}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const override = this.overrides?.[String(songId)]?.[language];
    let lines;
    if (Array.isArray(override?.lines)) {
      lines = override.lines
        .map((line) => ({
          time: Number(line.time) || 0,
          text: String(line.text || ''),
          translation: String(line.translation || ''),
        }))
        .filter((line) => line.text.trim())
        .sort((a, b) => a.time - b.time)
        .map((line, index) => ({ ...line, custom: true, uid: `c-${index}` }));
    } else {
      const song = this.song(songId);
      lines = parseLrc(song?.lrc?.[language] || '').map((line, index) => ({
        ...line,
        custom: false,
        uid: `o-${index}`,
      }));
    }
    this.cache.set(key, lines);
    return lines;
  }

  invalidate(songId, language) {
    this.cache.delete(`${songId}:${language}`);
  }

  async save(songId, language, lines) {
    const payload = {
      songId: String(songId),
      language,
      operation: 'save',
      lines: lines.map((line) => ({ time: line.time, text: line.text })),
    };
    const result = await fetchJson('/api/lyrics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    this.overrides = result.songs || {};
    this.invalidate(songId, language);
    return this.lines(songId, language);
  }

  async reset(songId, language) {
    const result = await fetchJson('/api/lyrics', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ songId: String(songId), language, operation: 'reset' }),
    });
    this.overrides = result.songs || {};
    this.invalidate(songId, language);
    return this.lines(songId, language);
  }
}

export function renderLyrics(container, lines, activeIndex = -1, onSeek = null) {
  if (!lines.length) {
    container.innerHTML = '<div class="lyric-empty">这首歌暂时没有歌词。<br>可以点「编辑歌词」手动补上一行。</div>';
    return;
  }
  const fragment = document.createDocumentFragment();
  lines.forEach((line, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `lyric-line${index === activeIndex ? ' is-active' : ''}${line.custom ? ' is-custom' : ''}`;
    button.dataset.index = String(index);
    button.dataset.time = String(line.time);
    button.textContent = line.text;
    if (line.translation && line.translation !== line.text) {
      const translation = document.createElement('span');
      translation.className = 'lyric-line__trans';
      translation.textContent = line.translation;
      button.append(translation);
    }
    button.title = line.custom ? '本地修改 · 点击跳转' : '点击跳转';
    button.addEventListener('click', () => onSeek?.(line.time, index));
    fragment.append(button);
  });
  container.replaceChildren(fragment);
}

const lyricBrowseTimers = new WeakMap();

export function bindLyricBrowse(scroll, getActiveIndex) {
  const pauseFollow = () => {
    clearTimeout(lyricBrowseTimers.get(scroll));
    lyricBrowseTimers.set(scroll, setTimeout(() => {
      lyricBrowseTimers.delete(scroll);
      highlightLyric(scroll.querySelector('.lyrics-list'), getActiveIndex());
    }, 4200));
  };
  scroll.addEventListener('wheel', pauseFollow, { passive: true });
  scroll.addEventListener('touchmove', pauseFollow, { passive: true });
  scroll.addEventListener('keydown', (event) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) pauseFollow();
  });
  scroll.addEventListener('click', (event) => {
    if (event.target.closest('.lyric-line')) highlightLyric(scroll.querySelector('.lyrics-list'), getActiveIndex(), { force: true });
  });
}

export function highlightLyric(container, activeIndex, { smooth = true, force = false } = {}) {
  const nodes = [...container.querySelectorAll('.lyric-line')];
  nodes.forEach((node, index) => {
    node.classList.toggle('is-active', index === activeIndex);
    node.classList.toggle('is-past', index < activeIndex);
    node.classList.toggle('is-near', activeIndex >= 0 && Math.abs(index - activeIndex) === 1);
    if (index === activeIndex) node.setAttribute('aria-current', 'true');
    else node.removeAttribute('aria-current');
  });
  const scroll = container.closest('.lyrics-scroll');
  if (!scroll) return;
  if (force) {
    clearTimeout(lyricBrowseTimers.get(scroll));
    lyricBrowseTimers.delete(scroll);
  }
  const target = nodes[activeIndex];
  if (!target || !scroll.clientHeight || lyricBrowseTimers.has(scroll)) return;
  const box = scroll.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  const top = scroll.scrollTop + rect.top + rect.height / 2 - box.top - box.height * 0.42;
  scroll.scrollTo({
    top,
    behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant',
  });
}

export class LyricsEditor {
  constructor({ root, onSave, onReset, getSong }) {
    this.root = root;
    this.onSave = onSave;
    this.onReset = onReset;
    this.getSong = getSong;
    this.lines = [];
    this.songId = null;
    this.language = 'ja';
    this.meta = { title: '', artist: '' };
    this.sourceLabel = '官方歌词';
    this.$list = $('#lyricsEditorList');
    this.$state = $('#lyricsEditState');
    this.$song = $('#lyricsSheetSong');
    this.$reset = $('#btnLyricsReset');
    this.$input = $('#lyricsFileInput');
    this.bind();
  }

  bind() {
    $('#btnLyricsAdd')?.addEventListener('click', () => {
      const last = this.lines[this.lines.length - 1];
      const time = last ? Math.min(last.time + 4, 24 * 3600) : 0;
      this.lines.push({ time, text: '' });
      this.paint();
      const rows = this.$list.querySelectorAll('.lyric-edit-row');
      rows[rows.length - 1]?.querySelector('input[type="text"]')?.focus();
    });
    $('#btnLyricsSave')?.addEventListener('click', () => this.commit());
    $('#btnLyricsReset')?.addEventListener('click', () => this.reset());
    $('#btnLyricsExport')?.addEventListener('click', () => this.export());
    $('#btnLyricsImport')?.addEventListener('click', () => this.$input?.click());
    this.$input?.addEventListener('change', () => this.importFile());
    this.$list?.addEventListener('click', (event) => {
      const remove = event.target.closest('.lyric-edit-row__del');
      if (!remove) return;
      const row = remove.closest('.lyric-edit-row');
      const index = Number(row.dataset.index);
      this.lines.splice(index, 1);
      this.paint();
    });
    this.$list?.addEventListener('change', (event) => {
      const input = event.target.closest('input');
      if (!input) return;
      const row = input.closest('.lyric-edit-row');
      const index = Number(row.dataset.index);
      if (!this.lines[index]) return;
      if (input.classList.contains('lyric-time')) {
        const parsed = parseTime(input.value);
        this.lines[index].time = parsed == null ? this.lines[index].time : parsed;
        if (parsed != null) input.value = timeInput(parsed);
      } else {
        this.lines[index].text = input.value;
      }
    });
  }

  open(songId, language, lines, { custom = false, title = '', artist = '', subtitle = '', sourceLabel = '官方歌词' } = {}) {
    this.songId = String(songId);
    this.language = language === 'en' ? 'en' : 'ja';
    this.lines = lines.map((line) => ({ time: line.time, text: line.text, custom: line.custom }));
    const song = this.getSong(this.songId);
    const resolvedTitle = title || song?.title?.[this.language] || song?.title?.ja || '—';
    this.meta = {
      title: resolvedTitle,
      artist: artist || song?.artist?.[this.language] || song?.artist?.ja || '',
    };
    this.sourceLabel = sourceLabel;
    this.$song.textContent = subtitle || `${resolvedTitle} · ${this.language === 'ja' ? '日本語' : 'English'}`;
    this.$state.textContent = custom ? '本地已修改' : sourceLabel;
    this.$state.classList.toggle('badge--warn', custom);
    if (this.$reset) this.$reset.textContent = sourceLabel === '本地曲目' ? '清除修改' : '恢复官方';
    this.paint();
  }

  paint() {
    if (!this.$list) return;
    if (!this.lines.length) {
      this.$list.innerHTML = '<div class="lyric-empty">还没有歌词。点上方「＋ 新行」开始写。</div>';
      return;
    }
    this.$list.innerHTML = this.lines.map((line, index) => `
      <div class="lyric-edit-row" data-index="${index}">
        <span class="lyric-edit-row__no">${String(index + 1).padStart(2, '0')}</span>
        <input class="lyric-time" type="text" inputmode="numeric" value="${esc(timeInput(line.time))}" aria-label="第 ${index + 1} 行时间">
        <input type="text" value="${esc(line.text)}" placeholder="歌词文本 / 留空后保存会被删除" aria-label="第 ${index + 1} 行歌词">
        <button class="lyric-edit-row__del" type="button" aria-label="删除这一行">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M9 7V4.8h6V7M7.2 7l.8 12.2h8L16.8 7M10 10.5v5.5M14 10.5v5.5"/></svg>
        </button>
      </div>
    `).join('');
  }

  collect() {
    this.$list?.querySelectorAll('.lyric-edit-row').forEach((row) => {
      const index = Number(row.dataset.index);
      if (!this.lines[index]) return;
      const time = row.querySelector('.lyric-time')?.value;
      // The time cell is also `type="text"`; use the non-time input for the lyric.
      const text = row.querySelector('input:not(.lyric-time)')?.value || '';
      const parsed = parseTime(time);
      if (parsed != null) this.lines[index].time = parsed;
      this.lines[index].text = text.trim();
    });
    return this.lines
      .filter((line) => line.text)
      .map((line) => ({ time: Math.max(0, line.time), text: line.text }))
      .sort((a, b) => a.time - b.time);
  }

  async commit() {
    const lines = this.collect();
    if (!this.songId) return;
    try {
      await this.onSave?.(this.songId, this.language, lines);
      this.lines = lines;
      this.paint();
      this.$state.textContent = '本地已修改';
      this.$state.classList.add('badge--warn');
    } catch (error) {
      console.error(error);
      this.onError?.(error);
    }
  }

  async reset() {
    if (!this.songId) return;
    try {
      const lines = await this.onReset?.(this.songId, this.language);
      this.lines = Array.isArray(lines) ? lines.map((line) => ({ time: line.time, text: line.text })) : [];
      this.$state.textContent = this.sourceLabel || '官方歌词';
      this.$state.classList.remove('badge--warn');
      this.paint();
    } catch (error) {
      console.error(error);
      this.onError?.(error);
    }
  }

  export() {
    const lines = this.collect();
    const title = this.meta.title || '';
    const artist = this.meta.artist || '';
    const base = sanitizeName(`${title || 'lyrics'}-${this.language}`);
    downloadFile(`${base}.lrc`, toLrc(lines, { title, artist }), 'text/plain;charset=utf-8');
  }

  async importFile() {
    const file = this.$input?.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseLrc(text);
      if (!parsed.length) throw new Error('没有识别到 [mm:ss.xx] 歌词行');
      this.lines = parsed;
      this.paint();
      this.$state.textContent = '已导入 · 尚未保存';
      this.$state.classList.add('badge--warn');
    } catch (error) {
      this.onError?.(error);
    } finally {
      if (this.$input) this.$input.value = '';
    }
  }
}
