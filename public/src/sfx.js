import { Storage } from './util.js';

const SOURCES = {
  tap: '/assets/audio/tap.wav',
  confirm: '/assets/audio/confirm.wav',
  back: '/assets/audio/back.wav',
  open: '/assets/audio/open.wav',
  hover: '/assets/audio/hover.wav',
};

const VOLUME = {
  tap: 0.18,
  confirm: 0.21,
  back: 0.16,
  open: 0.2,
  hover: 0.07,
};

class Sfx {
  constructor() {
    this.enabled = Storage.read('sfx', true) !== false;
    this.pool = new Map();
    this.audio = new Map();
    this.armed = false;
    for (const [name, src] of Object.entries(SOURCES)) {
      const audio = new Audio(src);
      audio.preload = 'auto';
      audio.volume = VOLUME[name] || 0.15;
      this.audio.set(name, audio);
      this.pool.set(name, []);
    }
    const arm = () => { this.armed = true; };
    window.addEventListener('pointerdown', arm, { once: true, passive: true });
    window.addEventListener('keydown', arm, { once: true });
  }

  setEnabled(value) {
    this.enabled = Boolean(value);
    Storage.write('sfx', this.enabled);
  }

  play(name = 'tap') {
    if (!this.enabled) return;
    const base = this.audio.get(name);
    if (!base) return;
    try {
      const clone = base.cloneNode();
      clone.volume = base.volume;
      clone.play().catch(() => {});
    } catch { /* noop */ }
  }

  bind() {
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (target.closest('input[type="range"], input[type="file"], textarea')) return;
      const button = target.closest('button, [data-sfx]');
      if (!button) return;
      const forced = button.getAttribute?.('data-sfx');
      if (forced === 'none') return;
      if (forced) {
        this.play(forced);
        return;
      }
      if (button.matches('.rail__item, .track-card, [data-route], .song-card, .mem-char, .chapter-card, .archive-card, .guide__dots')) {
        this.play('confirm');
      } else if (button.matches('.sheet__close, .mt-icon, .guide__skip, [data-close-sheet], .rail-thumb')) {
        this.play('back');
      } else if (button.matches('.transport--play, #btnPlay')) {
        this.play('confirm');
      } else {
        this.play('tap');
      }
    }, true);
    document.addEventListener('mouseover', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const button = target?.closest?.('.action-btn, .rail__item');
      if (!button || button.contains(event.relatedTarget)) return;
      this.play('hover');
    }, { passive: true });
  }
}

export const sfx = new Sfx();
