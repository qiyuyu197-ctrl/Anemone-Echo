/**
 * Opening sequence · Anemone Echo
 *
 * Stage 1 — a six-second cut of the game's own opening movie (muted) covers
 * the load. Stage 2 — the MementoMori title screen: the flower-field loop,
 * the official watercolour wordmark and "点击开始". The title screen waits
 * for the tap, then leaves through a ripple, a light sweep, gold motes and a
 * paper bloom into the theatre.
 *
 * Loading text/progress stay owned by app.js (#bootLog / #bootLine); this
 * module builds the dust, petals and motes and drives the hand-over.
 */

/** Gap between the tap and the paper bloom starting to open. */
const LEAVE_DELAY_MS = 220;
/** From the tap to the boot being removed. Give the iris reveal room to land. */
const OUTRO_MS = 2150;
/** Hard stop if the opening clip never ends. */
const INTRO_MAX_MS = 8000;
/** If autoplay is refused, do not hold the viewer on a still frame. */
const INTRO_START_CHECK_MS = 1500;
/** Start dissolving into the title before the clip's last beat (seconds). */
const INTRO_CROSSFADE_AT = 5.15;
/** Second and later launches: a one-second taste, then the title. */
const QUICK_CROSSFADE_AT = 1.1;
const QUICK_MAX_MS = 2600;
/** 壁纸模式下标题画面停留多久自动进入（无人值守）。 */
const AUTO_START_MS = 1800;
/** Official opening theme, restored when a custom one is cleared. */
const DEFAULT_THEME_SRC = '/assets/memento/title/theme.m4a';

const REDUCED_MOTION = (() => {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
})();

/** Tiny deterministic PRNG so dust and petals settle the same way each run. */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function make(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function buildDust(host, rnd) {
  if (!host) return;
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < 36; i += 1) {
    const speck = make('i');
    const size = 0.8 + rnd() * 1.8;
    speck.style.cssText = [
      `left:${(4 + rnd() * 92).toFixed(2)}%`,
      `top:${(4 + rnd() * 56).toFixed(2)}%`,
      `width:${size.toFixed(2)}px`,
      `height:${size.toFixed(2)}px`,
      `--tw:${(3 + rnd() * 4.5).toFixed(1)}s`,
      `--td:${(-rnd() * 6).toFixed(1)}s`,
    ].join(';');
    fragment.append(speck);
  }
  host.append(fragment);
}

function buildPetals(host, rnd) {
  if (!host) return;
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < 16; i += 1) {
    const petal = make('i', 'boot__petal');
    const size = 7 + rnd() * 13;
    petal.style.cssText = [
      `--x:${(-2 + rnd() * 104).toFixed(2)}%`,
      `--w:${size.toFixed(1)}px`,
      `--h:${(size * (0.6 + rnd() * 0.5)).toFixed(1)}px`,
      `--o:${(0.32 + rnd() * 0.36).toFixed(2)}`,
      `--blur:${(rnd() * 1.6).toFixed(2)}px`,
      `--dur:${(20 + rnd() * 20).toFixed(1)}s`,
      `--delay:${(-rnd() * 30).toFixed(1)}s`,
      `--sway:${(-8 + rnd() * 16).toFixed(1)}vw`,
      `--dx:${(-12 + rnd() * 24).toFixed(1)}vw`,
      `--rot:${(rnd() * 360).toFixed(0)}deg`,
    ].join(';');
    fragment.append(petal);
  }
  host.append(fragment);
}

/** Gold dust tearing off the page when the theatre opens. */
function buildMotes(host) {
  if (!host) return;
  host.replaceChildren();
  const rnd = mulberry32(0x51f2c3a7);
  const inks = ['#f6e6c6', '#e8c98f', '#fff8ea', '#d9a6a6', '#c9a86b'];
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < 34; i += 1) {
    const mote = make('i', 'boot__mote');
    const size = 4 + rnd() * 6;
    mote.style.cssText = [
      `--x:${(16 + rnd() * 68).toFixed(2)}%`,
      `--y:${(56 + rnd() * 36).toFixed(2)}%`,
      `--s:${size.toFixed(1)}px`,
      `--dx:${(-16 + rnd() * 32).toFixed(1)}vw`,
      `--dy:${(-40 - rnd() * 36).toFixed(1)}vh`,
      `--dur:${(1.3 + rnd() * 0.9).toFixed(2)}s`,
      `--delay:${(rnd() * 0.25).toFixed(2)}s`,
      `--c:${inks[Math.floor(rnd() * inks.length)]}`,
    ].join(';');
    fragment.append(mote);
  }
  host.append(fragment);
}

export const bootIntro = {
  ready: false,
  loaded: false,
  titleShown: false,
  finished: false,
  startedAt: 0,
  introTimer: 0,
  hiddenTimer: 0,
  themeFadeToken: 0,

  init({ themeUrl = '', quick = false, autoStart = false, skip = false } = {}) {
    if (this.ready) return;
    const boot = document.getElementById('boot');
    if (!boot) return;
    this.ready = true;
    this.boot = boot;
    this.startedAt = performance.now();
    // 看过一次之后只在片头留一小段；壁纸模式与「跳过开场」连这一小段也不要。
    this.quick = Boolean(quick);
    this.autoStart = Boolean(autoStart) || Boolean(skip);
    this.immediate = Boolean(skip);
    this.crossfadeAt = this.quick ? QUICK_CROSSFADE_AT : INTRO_CROSSFADE_AT;

    const rnd = mulberry32(0x2f6e1b93);
    buildDust(document.getElementById('bootDust'), rnd);
    if (!REDUCED_MOTION) buildPetals(document.getElementById('bootPetals'), rnd);

    this.intro = document.getElementById('bootIntro');
    this.introFilm = document.getElementById('bootIntroFilm');
    this.titleFilm = document.getElementById('bootFilm');
    this.theme = document.getElementById('bootTheme');
    this.prompt = document.getElementById('bootPrompt');
    if (themeUrl) this.setThemeSource(themeUrl);
    if (this.titleFilm) {
      this.titleFilm.addEventListener('playing', () => this.boot?.classList.add('is-playing'), { once: true });
    }

    this.onPointer = (event) => this.handleTap(event);
    this.onClick = (event) => this.handleTap(event);
    this.onKey = (event) => {
      if (event.key !== 'Escape' && event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      this.handleTap(event);
    };
    boot.addEventListener('pointerdown', this.onPointer, { passive: true });
    boot.addEventListener('click', this.onClick);
    window.addEventListener('keydown', this.onKey, true);

    this.startTheme();

    if (REDUCED_MOTION || this.autoStart) {
      this.showTitle({ instant: true });
      if (this.autoStart) this.scheduleAutoStart();
      return;
    }

    const intro = this.introFilm;
    if (!intro) {
      this.showTitle();
      return;
    }
    intro.addEventListener('playing', () => this.intro?.classList.add('is-playing'), { once: true });
    intro.addEventListener('ended', () => this.showTitle());
    intro.addEventListener('error', () => this.showTitle());
    intro.addEventListener('timeupdate', () => {
      if (intro.currentTime >= this.crossfadeAt) this.showTitle();
    });
    const attempt = intro.play();
    if (attempt?.catch) attempt.catch(() => { /* poster stays */ });
    this.introTimer = setTimeout(() => this.showTitle(), this.quick ? QUICK_MAX_MS : INTRO_MAX_MS);
    setTimeout(() => {
      if (!this.titleShown && this.introFilm && this.introFilm.paused) this.showTitle();
    }, INTRO_START_CHECK_MS);
  },

  /** 壁纸模式：无人值守，标题画面停留一小会儿就自己进入。 */
  scheduleAutoStart() {
    if (!this.autoStart || this.autoTimer) return;
    const delay = this.immediate ? 0 : AUTO_START_MS;
    if (delay === 0) {
      this.pendingAutoStart = true;
      return;
    }
    this.autoTimer = setTimeout(() => {
      this.autoTimer = 0;
      if (this.finished) return;
      if (this.loaded) this.finish(null);
      else this.pendingAutoStart = true;
    }, delay);
  },

  /** Swap the opening clip for the title screen. */
  showTitle({ instant = false } = {}) {
    if (this.titleShown || this.finished) return;
    this.titleShown = true;
    clearTimeout(this.introTimer);
    this.boot?.classList.add('is-title');
    this.intro?.classList.add('is-gone');
    if (instant) {
      if (this.intro) this.intro.hidden = true;
      try { this.introFilm?.pause(); } catch { /* not started */ }
    } else {
      setTimeout(() => {
        try { this.introFilm?.pause(); } catch { /* not started */ }
        if (this.intro) this.intro.hidden = true;
      }, 1150);
    }
    if (!REDUCED_MOTION && this.titleFilm) {
      const attempt = this.titleFilm.play();
      if (attempt?.catch) attempt.catch(() => { /* poster stays */ });
    }
    if (this.loaded) this.markReady();
  },

  markReady() {
    if (!this.boot || this.boot.classList.contains('is-ready')) return;
    this.boot?.classList.add('is-ready');
    this.boot?.setAttribute('aria-busy', 'false');
    this.boot?.removeAttribute('aria-hidden');
    if (this.prompt) this.prompt.disabled = false;
    requestAnimationFrame(() => this.prompt?.focus({ preventScroll: true }));
  },

  /** Called by app.js once the library and the first model are ready. */
  done() {
    if (this.loaded || this.finished) return;
    this.loaded = true;
    if (this.titleShown) this.markReady();
    // 自动进入的时间点落在素材还没就绪时，就在这一刻补上。
    if (this.pendingAutoStart && !this.finished) {
      this.pendingAutoStart = false;
      setTimeout(() => { if (!this.finished) this.finish(null); }, 240);
    }
  },

  handleTap(event) {
    if (this.finished) return;
    if (!this.titleShown) {
      // The opening clip is skippable; the title screen still waits for its tap.
      this.boot?.classList.add('is-settled');
      if (this.theme?.paused) this.startTheme();
      this.showTitle();
      return;
    }
    if (this.loaded) this.finish(event);
  },

  /** app.js hands over the real build number once the bootstrap lands. */
  setVersion(version) {
    const node = document.getElementById('bootVersion');
    if (node && version) node.textContent = `Ver.${version}`;
  },

  /** Swap the theme before the title card starts, or for the next launch. */
  setThemeSource(url = '') {
    const audio = this.theme || document.getElementById('bootTheme');
    if (!audio) return;
    const next = String(url || DEFAULT_THEME_SRC);
    const current = audio.getAttribute('src') || '';
    if (current === next) return;
    this.themeFadeToken += 1;
    try { audio.pause(); } catch { /* ignore */ }
    audio.src = next;
    try { audio.load(); } catch { /* ignore */ }
    if (this.titleShown && !this.finished && !this.themeBlocked) {
      this.fadeTheme(0.42, 1300);
      const attempt = audio.play();
      if (attempt?.catch) attempt.catch(() => { this.themeBlocked = true; });
    }
  },

  /** The game's opening theme, faded in under the clip and title screen. */
  startTheme() {
    const audio = this.theme;
    if (!audio || this.finished) return;
    try { audio.volume = 0; } catch { /* ignore */ }
    const attempt = audio.play();
    if (attempt?.catch) attempt.catch(() => { this.themeBlocked = true; });
    this.fadeTheme(0.42, 1800);
  },

  fadeTheme(target, ms, onDone) {
    const audio = this.theme;
    if (!audio) return;
    this.themeFadeToken += 1;
    const token = this.themeFadeToken;
    const from = audio.volume;
    const started = performance.now();
    const step = () => {
      if (token !== this.themeFadeToken) return;
      const k = Math.min(1, (performance.now() - started) / Math.max(1, ms));
      try {
        audio.volume = Math.max(0, Math.min(1, from + (target - from) * k));
      } catch { /* ignore */ }
      if (k < 1) requestAnimationFrame(step);
      else if (typeof onDone === 'function') onDone();
    };
    requestAnimationFrame(step);
  },

  finish(event) {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.introTimer);
    if (this.onPointer) this.boot?.removeEventListener('pointerdown', this.onPointer);
    if (this.onClick) this.boot?.removeEventListener('click', this.onClick);
    if (this.onKey) window.removeEventListener('keydown', this.onKey, true);

    const boot = this.boot;
    if (!boot) return;
    if (this.prompt) {
      this.prompt.disabled = true;
      if (document.activeElement === this.prompt) this.prompt.blur();
    }
    boot.setAttribute('aria-hidden', 'true');
    boot.setAttribute('aria-busy', 'false');
    const width = Math.max(1, window.innerWidth);
    const height = Math.max(1, window.innerHeight);
    // Keyboard activation / synthetic clicks report (0, 0); that is not a tap
    // point, so fall back to the centre-bottom of the title art.
    const hasPoint = Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)
      && (event.clientX !== 0 || event.clientY !== 0);
    const x = hasPoint ? event.clientX : width * 0.5;
    const y = hasPoint ? event.clientY : height * 0.82;
    const px = `${(Math.min(Math.max(x, 0), width) / width * 100).toFixed(2)}%`;
    const py = `${(Math.min(Math.max(y, 0), height) / height * 100).toFixed(2)}%`;
    boot.style.setProperty('--wx', px);
    boot.style.setProperty('--wy', py);
    const app = document.getElementById('app');
    if (app) {
      app.style.setProperty('--ax', px);
      app.style.setProperty('--ay', py);
    }

    const ripple = document.getElementById('bootRipple');
    if (ripple) {
      ripple.style.left = px;
      ripple.style.top = py;
      ripple.hidden = false;
    }
    buildMotes(document.getElementById('bootMotes'));
    boot.classList.add('is-leaving');
    this.fadeTheme(0, 1600, () => {
      try { this.theme?.pause(); } catch { /* ignore */ }
    });

    setTimeout(() => {
      boot.classList.add('is-done');
    }, LEAVE_DELAY_MS);

    setTimeout(() => {
      if (!app) return;
      app.classList.add('is-arriving');
      setTimeout(() => app.classList.remove('is-arriving'), REDUCED_MOTION ? 500 : 2050);
    }, REDUCED_MOTION ? 0 : 300);

    this.hiddenTimer = setTimeout(() => {
      try { this.introFilm?.pause(); } catch { /* ignore */ }
      try { this.titleFilm?.pause(); } catch { /* ignore */ }
      boot.hidden = true;
      this.boot?.classList.remove('is-leaving');
      document.getElementById('bootMotes')?.replaceChildren();
      // The theatre was inert while the title screen owned the tab order.
      if (app) app.inert = false;
      const brand = document.querySelector('.topbar .brand');
      const handoff = brand && brand.getClientRects().length ? brand : document.getElementById('main');
      handoff?.focus({ preventScroll: true });
    }, REDUCED_MOTION ? 520 : OUTRO_MS);
  },
};
