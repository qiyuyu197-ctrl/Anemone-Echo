/**
 * Stage atmosphere layer for the MyPage-style home screen.
 *
 * The game builds its home background from the character's watercolour art,
 * a soft colour field in her palette, and a per-character effect texture (the
 * little bubbles that drift around her). This module draws those things on
 * cheap 2D canvases so the WebGL Live2D canvas stays untouched:
 *   - world bokeh        : large soft colour fields + floating light circles
 *   - stage back splashes: character effect texture behind the model, anchored
 *                          to where she actually stands on screen
 *   - stage front motes  : small drifting sparks/petals, plus tap bursts
 *
 * Effect textures are 2x2 atlases of one bubble each; drawing the whole atlas
 * is what made the old backdrop look like a grid of pale discs, so every
 * sprite here is cropped down to a single bubble first. Everything is tinted
 * into offscreen sprites once per character; per frame we only drawImage.
 */

const rand = (a, b) => a + Math.random() * (b - a);
const pick = (list) => list[(Math.random() * list.length) | 0];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function hexToRgb(hex) {
  const h = String(hex || '').replace('#', '');
  if (h.length === 3) return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
  if (h.length >= 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  return [201, 160, 106];
}

function rgba(hex, alpha) {
  const n = hexToRgb(hex);
  return `rgba(${n[0]}, ${n[1]}, ${n[2]}, ${alpha})`;
}

function rgbTriplet(hex) {
  return hexToRgb(hex).join(' ');
}

function luminance(hex) {
  const n = hexToRgb(hex);
  return (0.2126 * n[0] + 0.7152 * n[1] + 0.0722 * n[2]) / 255;
}

function mix(hex, target, amount) {
  const a = hexToRgb(hex);
  const b = hexToRgb(target);
  const k = clamp(amount, 0, 1);
  const n = a.map((value, index) => Math.round(value + (b[index] - value) * k));
  return `#${n.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function loadImage(src) {
  return new Promise((resolve) => {
    if (!src) { resolve(null); return; }
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function offscreen(size) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  return c;
}

/**
 * Effect atlases pack four bubbles into a 2x2 sheet. Sample the middle of each
 * quadrant: if the quadrants carry paint and the centre is empty, treat the
 * image as an atlas and crop to one cell per sprite.
 */
function isAtlas(image) {
  const w = image?.naturalWidth || image?.width || 0;
  const h = image?.naturalHeight || image?.height || 0;
  if (w < 96 || h < 96) return false;
  try {
    const c = offscreen(w);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(image, 0, 0);
    const alphaAt = (x, y) => g.getImageData(Math.round(x), Math.round(y), 1, 1).data[3];
    const centre = alphaAt(w / 2, h / 2);
    const edges = [
      alphaAt(w * 0.25, h * 0.25),
      alphaAt(w * 0.75, h * 0.25),
      alphaAt(w * 0.25, h * 0.75),
      alphaAt(w * 0.75, h * 0.75),
    ];
    return edges.every((value) => value > 24) && centre < 24;
  } catch {
    return w >= 128;
  }
}

const CELLS = [
  { x: 0, y: 0 },
  { x: 0.5, y: 0 },
  { x: 0, y: 0.5 },
  { x: 0.5, y: 0.5 },
];

function tintImage(image, color, size = 160, cell = null) {
  const c = offscreen(size);
  const g = c.getContext('2d');
  if (image) {
    if (cell) {
      const sw = image.naturalWidth * 0.5;
      const sh = image.naturalHeight * 0.5;
      g.drawImage(image, cell.x * image.naturalWidth, cell.y * image.naturalHeight, sw, sh, 0, 0, size, size);
    } else {
      g.drawImage(image, 0, 0, size, size);
    }
    g.globalCompositeOperation = 'source-in';
    g.fillStyle = color;
    g.fillRect(0, 0, size, size);
  } else {
    const r = size / 2;
    const grd = g.createRadialGradient(r, r, 0, r, r, r);
    grd.addColorStop(0, rgba(color, 0.95));
    grd.addColorStop(0.45, rgba(color, 0.42));
    grd.addColorStop(1, rgba(color, 0));
    g.fillStyle = grd;
    g.fillRect(0, 0, size, size);
  }
  return c;
}

function bokehSprite(color, size = 160) {
  const c = offscreen(size);
  const g = c.getContext('2d');
  const r = size / 2;
  const grd = g.createRadialGradient(r, r, 0, r, r, r);
  grd.addColorStop(0, rgba(color, 0.4));
  grd.addColorStop(0.5, rgba(color, 0.24));
  grd.addColorStop(0.8, rgba(color, 0.08));
  grd.addColorStop(1, rgba(color, 0));
  g.fillStyle = grd;
  g.fillRect(0, 0, size, size);
  return c;
}

const FALLBACK_PALETTE = ['#c9a06a', '#8d5a5a', '#4e5d72'];

export class StageFx {
  constructor() {
    this.root = null;
    this.bokeh = null;
    this.back = null;
    this.front = null;
    this.ctxB = null;
    this.ctxBack = null;
    this.ctxFront = null;
    this.dpr = 1;
    this.w = 0;
    this.h = 0;
    this.active = true;
    this.low = false;
    this.visible = true;
    this.palette = FALLBACK_PALETTE.slice();
    this.pale = FALLBACK_PALETTE.map((color) => mix(color, '#fff8ec', 0.48));
    this.effectUrl = '';
    this.image = null;
    this.imageAtlas = false;
    this.sprites = [];
    this.paleSprites = [];
    this.bokehSprites = [];
    this.splashSprites = [];
    this.glowSprite = null;
    this.sigSprites = [];
    this.bokehItems = [];
    this.splashItems = [];
    this.moteItems = [];
    this.bursts = [];
    this.anchor = null;
    this.tok = 0;
    this.index = null;
    this.last = 0;
    this.bokehAcc = 0;
    this.frontAcc = 0;
  }

  async init() {
    this.root = document.querySelector('.world');
    this.bokeh = document.getElementById('worldBokeh');
    this.back = document.getElementById('stageFxBack');
    this.front = document.getElementById('stageFxFront');
    if (!this.bokeh || !this.back || !this.front) return;
    this.ctxB = this.bokeh.getContext('2d');
    this.ctxBack = this.back.getContext('2d');
    this.ctxFront = this.front.getContext('2d');
    this.buildSprites();
    this.resize();
    window.addEventListener('resize', () => this.resize(), { passive: true });
    document.addEventListener('visibilitychange', () => { this.visible = !document.hidden; });
    try {
      const res = await fetch('/assets/memento/effects/index.json', { cache: 'no-store' });
      if (res.ok) this.index = await res.json();
    } catch { /* palette fallback */ }
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  resize() {
    this.wallpaperBackDrawn = false;
    const dpr = clamp(window.devicePixelRatio || 1, 1, 1.5);
    this.dpr = dpr;
    this.w = window.innerWidth;
    this.h = window.innerHeight;
    for (const canvas of [this.bokeh, this.back, this.front]) {
      if (!canvas) continue;
      canvas.width = Math.round(this.w * dpr);
      canvas.height = Math.round(this.h * dpr);
    }
    [this.ctxB, this.ctxBack, this.ctxFront].forEach((ctx) => {
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    });
    this.seedBokeh();
    this.seedSplashes();
    this.seedMotes();
  }

  async setCharacter(character) {
    if (!character) return;
    const token = ++this.tok;
    const info = this.index?.[character.id];
    const raw = info?.colors?.length ? info.colors : FALLBACK_PALETTE;
    this.palette = raw.filter((c) => /^#[0-9a-f]{3,8}$/i.test(c) && luminance(c) < 0.94);
    if (this.palette.length < 3) this.palette = [...this.palette, ...FALLBACK_PALETTE.slice(0, 3 - this.palette.length)];
    this.pale = this.palette.map((c) => mix(c, '#fff8ec', 0.48));
    const url = info?.effect || '';
    if (url !== this.effectUrl) {
      this.effectUrl = url;
      this.image = await loadImage(url);
      if (token !== this.tok) return;
      this.imageAtlas = this.image ? isAtlas(this.image) : false;
    }
    this.publishPalette();
    this.buildSprites();
    this.seedBokeh();
    this.seedSplashes();
    this.seedMotes();
  }

  publishPalette() {
    const root = document.documentElement.style;
    const [a = FALLBACK_PALETTE[0], b = FALLBACK_PALETTE[1], c = FALLBACK_PALETTE[2]] = this.palette;
    root.setProperty('--stage-accent', rgbTriplet(mix(a, '#fff6e4', 0.32)));
    root.setProperty('--stage-accent-soft', rgbTriplet(mix(b, '#fffaf0', 0.58)));
    root.setProperty('--stage-accent-deep', rgbTriplet(mix(c, '#3a2320', 0.35)));
  }

  buildSprites() {
    const colors = this.palette.slice(0, 5);
    const pale = this.pale.slice(0, 5);
    const cells = this.imageAtlas ? CELLS : [null];
    this.sprites = [];
    this.paleSprites = [];
    colors.forEach((color, index) => {
      const cell = cells[index % cells.length];
      this.sprites.push(tintImage(this.image, color, 96, cell));
      this.paleSprites.push(tintImage(this.image, pale[index % pale.length], 128, cells[(index + 1) % cells.length]));
    });
    this.bokehSprites = pale.map((color) => bokehSprite(color, 160));
    this.splashSprites = colors.map((color, index) => tintImage(
      this.image,
      mix(color, '#fffaf0', 0.3),
      192,
      cells[index % cells.length],
    ));
    this.glowSprite = bokehSprite(mix(colors[1] || colors[0], '#fffaf0', 0.4), 256);
    this.sigSprites = [
      tintImage(this.image, pale[1] || pale[0], 192, cells[2 % cells.length]),
      tintImage(this.image, pale[3] || pale[2] || pale[0], 192, cells[3 % cells.length]),
    ];
  }

  /** Screen rect (window px) of the character's visible bounds. */
  setAnchor(rect) {
    if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.width)) return;
    // Hidden views report a zero-size host; keep the last good anchor instead of
    // collapsing the halo and the bubbles into a corner.
    if (rect.width < 8 || rect.height < 8) return;
    const W = this.w || window.innerWidth;
    const H = this.h || window.innerHeight;
    const x = clamp((rect.x + rect.width * 0.5) / W, 0, 1);
    const y = clamp((rect.y + rect.height * 0.5) / H, 0, 1);
    const moved = !this.anchor || Math.abs(x - this.anchor.x) > 0.012 || Math.abs(y - this.anchor.y) > 0.012;
    this.anchor = {
      x,
      y,
      w: clamp(rect.width / W, 0.04, 1.6),
      h: clamp(rect.height / H, 0.04, 2.2),
      top: clamp(rect.y / H, -0.4, 1),
      bottom: clamp((rect.y + rect.height) / H, 0, 2.2),
    };
    if (moved) this.seedSplashes();
  }

  anchorPx() {
    const W = this.w || window.innerWidth;
    const H = this.h || window.innerHeight;
    const a = this.anchor || { x: 0.42, y: 0.52, w: 0.34, h: 0.82 };
    return { x: a.x * W, y: a.y * H, w: a.w * W, h: a.h * H, W, H };
  }

  seedBokeh() {
    if (!this.bokehSprites.length) return;
    const count = this.low ? 12 : 30;
    this.bokehItems = Array.from({ length: count }, () => ({
      x: rand(-0.02, 1.02),
      y: rand(-0.02, 1.02),
      r: rand(0.02, 0.1),
      a: rand(0.08, 0.22),
      sprite: pick(this.bokehSprites),
      sx: rand(0.04, 0.14),
      sy: rand(0.06, 0.18),
      ax: rand(0.008, 0.035),
      ay: rand(0.008, 0.035),
      ph: rand(0, Math.PI * 2),
    }));
    // A few very large, very soft colour fields for the watercolour backdrop.
    this.bokehItems.push(...Array.from({ length: this.low ? 2 : 4 }, () => ({
      x: rand(0.02, 0.98),
      y: rand(0.04, 0.96),
      r: rand(0.2, 0.42),
      a: rand(0.05, 0.1),
      sprite: pick(this.bokehSprites),
      sx: rand(0.015, 0.05),
      sy: rand(0.02, 0.06),
      ax: rand(0.006, 0.02),
      ay: rand(0.006, 0.02),
      ph: rand(0, Math.PI * 2),
    })));
    // Colour blooms hugging the character so the page feels lit from behind her.
    if (!this.low) {
      this.bokehItems.push(...Array.from({ length: 3 }, (_, index) => ({
        x: clamp(this.anchor?.x ?? 0.42, 0, 1) + rand(-0.12, 0.12),
        y: clamp((this.anchor?.y ?? 0.5) - 0.12 + index * 0.14, 0, 1),
        r: rand(0.1, 0.2),
        a: rand(0.08, 0.14),
        sprite: pick(this.bokehSprites),
        sx: rand(0.02, 0.06),
        sy: rand(0.02, 0.06),
        ax: rand(0.006, 0.02),
        ay: rand(0.006, 0.02),
        ph: rand(0, Math.PI * 2),
      })));
    }
  }

  seedSplashes() {
    if (!this.splashSprites.length) return;
    const { x: cx, y: cy, w: cw, h: ch, W, H } = this.anchorPx();
    const count = this.low ? 5 : 14;
    this.splashItems = Array.from({ length: count }, () => ({
      x: clamp((cx + rand(-0.5, 0.5) * cw) / W, -0.1, 1.1),
      y: clamp((cy + rand(-0.42, 0.46) * ch) / H, -0.1, 1.1),
      r: rand(0.09, 0.2),
      a: rand(0.1, 0.2),
      sprite: pick(this.splashSprites),
      rot: rand(0, Math.PI * 2),
      spin: rand(-0.05, 0.05),
      ph: rand(0, Math.PI * 2),
      ax: rand(0.006, 0.02),
      ay: rand(0.006, 0.02),
    }));
  }

  seedMotes() {
    if (!this.sprites.length) return;
    const count = this.low ? 16 : 42;
    this.moteItems = Array.from({ length: count }, () => this.makeMote(true));
  }

  makeMote(spread) {
    const a = this.anchor || { x: 0.42, w: 0.4, h: 0.8 };
    return {
      x: clamp(a.x + rand(-0.32, 0.32), 0.04, 0.96),
      y: spread ? rand(0.02, 1.02) : rand(0.9, 1.08),
      r: rand(0.008, 0.028),
      a: rand(0.3, 0.72),
      sprite: pick(this.sprites),
      vy: rand(0.012, 0.042),
      drift: rand(0.004, 0.018),
      ph: rand(0, Math.PI * 2),
      tw: rand(0.6, 1.8),
    };
  }

  burst(point = null, strength = 1) {
    const { x: ax, y: ay, W, H } = this.anchorPx();
    const cx = (point?.x || ax) / W;
    const cy = (point?.y || ay) / H;
    const n = Math.round((this.low ? 10 : 20) * strength);
    for (let i = 0; i < n; i += 1) {
      const ang = rand(0, Math.PI * 2);
      const speed = rand(0.05, 0.2) * strength;
      this.bursts.push({
        x: cx,
        y: cy,
        vx: Math.cos(ang) * speed,
        vy: Math.sin(ang) * speed - rand(0.015, 0.06),
        r: rand(0.006, 0.024),
        life: 0,
        max: rand(0.9, 1.9),
        sprite: pick(this.sprites),
        a: rand(0.4, 0.85),
        spin: rand(-1.4, 1.4),
      });
    }
    // One soft character-tinted bloom behind the model.
    if (!this.low) {
      this.bursts.push({
        x: cx,
        y: cy,
        vx: 0,
        vy: 0,
        r: rand(0.12, 0.2),
        life: 0,
        max: rand(1.3, 2.2),
        sprite: pick(this.splashSprites),
        a: 0.18,
        spin: rand(-0.2, 0.2),
        splash: true,
      });
    }
  }

  setActive(active) {
    this.active = Boolean(active);
  }

  setLow(low) {
    if (this.low === Boolean(low)) return;
    this.low = Boolean(low);
    this.seedBokeh();
    this.seedSplashes();
    this.seedMotes();
  }

  loop(now) {
    // 壁纸模式下这层水彩只画一次当静态底；画完就没必要继续 60fps 空转，
    // 改成 500ms 一看，省掉整条 rAF 常驻开销（实测占 7% 上下）。
    const wallpaperMode = typeof document !== 'undefined'
      && document.body.classList.contains('is-wallpaper');
    if (wallpaperMode && this.wallpaperBackDrawn) {
      clearTimeout(this.wallpaperTimer);
      this.wallpaperTimer = setTimeout(() => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(this.loop);
      }, 500);
      return;
    }
    requestAnimationFrame(this.loop);
    if (!this.active || !this.visible || !this.w) return;
    const dt = Math.min(48, now - this.last || 16);
    if (dt < 20) return;
    this.last = now;
    const t = now / 1000;
    this.bokehAcc += dt;
    this.frontAcc += dt;
    // 壁纸模式下这两层已经被 CSS 藏掉了，再画只是白烧 CPU/GPU。
    const wallpaperIdle = document.body.classList.contains('is-wallpaper');
    if (this.bokehAcc >= 42) {
      if (!wallpaperIdle) {
        this.drawBokeh(t);
        this.drawBack(t);
        this.wallpaperBackDrawn = false;
      } else if (!this.wallpaperBackDrawn) {
        // 壁纸模式：这层水彩只画一次当静态底，之后不再逐帧重绘全屏 canvas。
        this.drawBack(t);
        this.wallpaperBackDrawn = true;
      }
      this.bokehAcc = 0;
    }
    if (!wallpaperIdle && this.frontAcc >= 22) {
      this.drawFront(t, this.frontAcc / 1000);
      this.frontAcc = 0;
    }
  }

  drawBokeh(t) {
    const { ctxB, w: W, h: H } = this;
    if (!ctxB) return;
    ctxB.clearRect(0, 0, W, H);
    ctxB.globalCompositeOperation = 'source-over';
    const base = Math.min(W, H);
    for (const b of this.bokehItems) {
      if (!b.sprite) continue;
      const x = (b.x + Math.sin(t * b.sx + b.ph) * b.ax) * W;
      const y = (b.y + Math.cos(t * b.sy + b.ph) * b.ay) * H;
      const r = b.r * base;
      ctxB.globalAlpha = b.a;
      ctxB.drawImage(b.sprite, x - r, y - r, r * 2, r * 2);
    }
    ctxB.globalAlpha = 1;
  }

  drawBack(t) {
    const { ctxBack, w: W, h: H } = this;
    if (!ctxBack) return;
    ctxBack.clearRect(0, 0, W, H);
    ctxBack.globalCompositeOperation = 'lighter';
    const base = Math.min(W, H);
    const { x: ax, y: ay, h: ah, w: aw } = this.anchorPx();
    if (this.glowSprite) {
      const gr = Math.max(base * 0.46, ah * 0.72);
      ctxBack.globalAlpha = 0.2;
      ctxBack.drawImage(this.glowSprite, ax - gr, ay - gr * 1.06, gr * 2, gr * 2);
    }
    // The character's signature effect, large and slow, sitting behind the model.
    if (this.sigSprites?.length) {
      const r1 = Math.max(base * 0.26, aw * 0.5);
      ctxBack.save();
      ctxBack.translate(ax, ay - ah * 0.06);
      ctxBack.rotate(t * 0.012);
      ctxBack.globalAlpha = 0.2;
      ctxBack.drawImage(this.sigSprites[0], -r1, -r1, r1 * 2, r1 * 2);
      ctxBack.restore();
      const r2 = r1 * 0.68;
      ctxBack.save();
      ctxBack.translate(ax + aw * 0.07, ay + ah * 0.06);
      ctxBack.rotate(-t * 0.009);
      ctxBack.globalAlpha = 0.14;
      ctxBack.drawImage(this.sigSprites[1] || this.sigSprites[0], -r2, -r2, r2 * 2, r2 * 2);
      ctxBack.restore();
    }
    for (const s of this.splashItems) {
      if (!s.sprite) continue;
      const x = (s.x + Math.cos(t * 0.12 + s.ph) * s.ax) * W;
      const y = (s.y + Math.sin(t * 0.1 + s.ph) * s.ay) * H;
      const r = s.r * base * (1 + Math.sin(t * 0.2 + s.ph) * 0.06);
      ctxBack.save();
      ctxBack.translate(x, y);
      ctxBack.rotate(s.rot + t * s.spin);
      ctxBack.globalAlpha = s.a;
      ctxBack.drawImage(s.sprite, -r, -r, r * 2, r * 2);
      ctxBack.restore();
    }
    ctxBack.globalAlpha = 1;
    ctxBack.globalCompositeOperation = 'source-over';
  }

  drawFront(t, dt) {
    const { ctxFront, w: W, h: H } = this;
    if (!ctxFront) return;
    ctxFront.clearRect(0, 0, W, H);
    ctxFront.globalCompositeOperation = 'source-over';
    const base = Math.min(W, H);
    for (const m of this.moteItems) {
      if (!m.sprite) continue;
      m.y -= m.vy * dt;
      if (m.y < -0.08) Object.assign(m, this.makeMote(false));
      const x = (m.x + Math.sin(t * 0.4 + m.ph) * m.drift) * W;
      const y = m.y * H;
      const r = m.r * base;
      ctxFront.globalAlpha = m.a * (0.55 + 0.45 * Math.sin(t * m.tw + m.ph));
      ctxFront.drawImage(m.sprite, x - r, y - r, r * 2, r * 2);
    }
    ctxFront.globalCompositeOperation = 'lighter';
    for (let i = this.bursts.length - 1; i >= 0; i -= 1) {
      const p = this.bursts[i];
      p.life += dt;
      if (p.life >= p.max) { this.bursts.splice(i, 1); continue; }
      if (!p.sprite) { this.bursts.splice(i, 1); continue; }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 0.05 * dt;
      const k = 1 - p.life / p.max;
      const r = p.r * base * (p.splash ? 1 : (0.7 + 0.7 * (1 - k)));
      ctxFront.globalAlpha = p.a * k;
      if (p.splash) {
        ctxFront.save();
        ctxFront.translate(p.x * W, p.y * H);
        ctxFront.rotate(p.spin * p.life);
        ctxFront.drawImage(p.sprite, -r, -r, r * 2, r * 2);
        ctxFront.restore();
      } else {
        ctxFront.drawImage(p.sprite, p.x * W - r, p.y * H - r, r * 2, r * 2);
      }
    }
    ctxFront.globalAlpha = 1;
    ctxFront.globalCompositeOperation = 'source-over';
  }
}
