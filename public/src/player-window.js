import { applyFontScale, readFontScale } from './font-scale.js';

const $ = (selector) => document.querySelector(selector);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

applyFontScale(readFontScale());

const bar = $('#playerWindowBar');
const progress = $('#progress');
const progressFill = $('#progressFill');
const progressThumb = $('#progressThumb');
const volume = $('#volume');

function fmtTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

const MODE_LABELS = { single: '单曲', list: '列表', shuffle: '随机' };
let lastRatio = 0;

function render(state = {}) {
  const duration = Number(state.duration) || 0;
  const time = clamp(Number(state.time) || 0, 0, duration || Number.MAX_SAFE_INTEGER);
  const ratio = duration > 0 ? clamp(time / duration, 0, 1) : 0;
  lastRatio = ratio;
  $('#playerTitle').textContent = state.title || '—';
  $('#playerArtist').textContent = state.artist || '—';
  bar.classList.toggle('is-playing', Boolean(state.playing));
  const playButton = $('#btnPlay');
  playButton.setAttribute('aria-label', state.playing ? '暂停' : '播放');
  playButton.title = state.playing ? '暂停' : '播放';
  progressFill.style.width = `${ratio * 100}%`;
  progressThumb.style.left = `${ratio * 100}%`;
  progress.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  $('#timeNow').textContent = fmtTime(time);
  $('#timeTotal').textContent = fmtTime(duration);

  const volumeValue = clamp(Number(state.volume) || 0, 0, 100);
  volume.value = String(volumeValue);
  $('.volume')?.classList.toggle('is-muted', volumeValue <= 0);

  $('#songModeLabel').textContent = MODE_LABELS[state.mode] || MODE_LABELS.list;
  document.querySelectorAll('.lyric-card__lang button').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.lang === (state.language || 'ja'));
  });
}

const command = (name, value) => {
  window.anemone?.playerWindow?.command?.(name, value);
};

function seekFromEvent(event) {
  const rect = progress.getBoundingClientRect();
  if (!rect.width) return;
  command('seek', clamp((event.clientX - rect.left) / rect.width, 0, 1));
}

progress.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  seekFromEvent(event);
});
progress.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowLeft') command('seek', clamp(lastRatio - 0.02, 0, 1));
  else if (event.key === 'ArrowRight') command('seek', clamp(lastRatio + 0.02, 0, 1));
});

$('#btnPrev').addEventListener('click', () => command('prev'));
$('#btnPlay').addEventListener('click', () => command('toggle'));
$('#btnNext').addEventListener('click', () => command('next'));
$('#btnMute').addEventListener('click', () => command('mute'));
volume.addEventListener('input', () => command('volume', Number(volume.value)));
$('#btnSongMode').addEventListener('click', () => command('mode'));
$('#btnPlayerLyrics').addEventListener('click', () => command('lyrics'));
$('#btnClose').addEventListener('click', () => command('close'));
document.querySelectorAll('.lyric-card__lang button').forEach((button) => {
  button.addEventListener('click', () => command('language', button.dataset.lang));
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') command('close');
});

window.anemone?.playerWindow?.onState?.((state) => render(state || {}));
window.anemone?.playerWindow?.onVisibility?.((visible) => {
  if (!visible) return;
  // The main window pushes a snapshot as soon as it hears the dock opened.
  render({});
});

render({});
