/**
 * Memory theatre effects ported from the game's ScenarioScene assets.
 *
 * - MemoryBgm: the game lists memory BGM by BgmType (11/12/13/20/21/22) and
 *   cross-fades between cues.  This bus keeps two media elements and follows
 *   the cue's VolumeStartRatio / VolumeEndRatio / FadeTime values.
 * - MemoryParticles: Scenario/Prefab/MEMprefab_kariya contains three particle
 *   systems driven by Scenario/Particles/memory_particle.png.  They are slow
 *   drifting motes plus large soft bokeh, with a 15-60 s lifetime.
 */

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function rafLoop(step) {
  let raf = 0;
  const tick = (now) => {
    raf = requestAnimationFrame(tick);
    step(now);
  };
  return {
    start() {
      if (!raf) raf = requestAnimationFrame(tick);
    },
    stop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}

export class MemoryBgm {
  constructor({ getVolume = () => 0.78, mix = 0.62 } = {}) {
    this.getVolume = getVolume;
    this.mix = mix;
    this.current = null;
    this.layers = new Set();
    this.timer = 0;
    this.token = 0;
    this.muted = false;
  }

  get targetVolume() {
    return this.muted ? 0 : clamp(this.getVolume(), 0, 1) * this.mix;
  }

  fade(audio, to, seconds) {
    const from = audio.volume;
    const target = clamp(to, 0, 1);
    const duration = Math.max(0, Number(seconds) || 0);
    if (!duration) {
      audio.volume = target;
      return;
    }
    const started = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - started) / (duration * 1000));
      audio.volume = clamp(from + (target - from) * t, 0, 1);
      if (t < 1) requestAnimationFrame(step);
      else if (target === 0) this.retire(audio);
    };
    requestAnimationFrame(step);
  }

  retire(audio) {
    if (!this.layers.has(audio)) return;
    this.layers.delete(audio);
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch { /* element is closing */ }
  }

  stop(seconds = 1.2) {
    clearTimeout(this.timer);
    this.timer = 0;
    this.token += 1;
    if (this.current) {
      this.fade(this.current.audio, 0, seconds);
      this.current = null;
    }
    for (const audio of this.layers) this.fade(audio, 0, seconds);
  }

  async play(src, { from = -1, to = -1, delay = 0, time = 0.6, start = 0, loop = true, stop = false } = {}) {
    clearTimeout(this.timer);
    this.timer = 0;
    const token = ++this.token;
    const run = async () => {
      if (token !== this.token) return;
      if (stop || !src) {
        if (this.current) {
          this.fade(this.current.audio, 0, time || 1);
          this.current = null;
        }
        return;
      }
      const startRatio = from >= 0 ? from : 1;
      const endRatio = to >= 0 ? to : startRatio;
      if (this.current?.src === src) {
        this.fade(this.current.audio, endRatio * this.targetVolume, time);
        return;
      }
      const old = this.current;
      const audio = new Audio();
      audio.preload = 'auto';
      audio.loop = loop;
      audio.src = src;
      try { audio.currentTime = Math.max(0, Number(start) || 0); } catch { /* not ready */ }
      audio.volume = clamp(startRatio * this.targetVolume, 0, 1);
      this.layers.add(audio);
      try {
        await audio.play();
      } catch {
        this.layers.delete(audio);
        return;
      }
      if (token !== this.token) {
        this.retire(audio);
        return;
      }
      this.current = { audio, src };
      this.fade(audio, clamp(endRatio * this.targetVolume, 0, 1), time);
      if (old) this.fade(old.audio, 0, Math.max(0.2, time));
    };
    if (delay > 0) this.timer = setTimeout(run, delay * 1000);
    else void run();
  }

  setVolume() {
    if (this.current) this.current.audio.volume = clamp(this.targetVolume, 0, 1);
  }

  pause() {
    for (const audio of this.layers) audio.pause();
  }

  resume() {
    if (this.current) this.current.audio.play().catch(() => {});
  }
}

export class MemoryParticles {
  constructor(host) {
    this.host = host;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'mt-particle-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    host?.append(this.canvas);
    this.ctx = this.canvas?.getContext('2d', { alpha: true }) || null;
    this.image = new Image();
    this.image.src = '/assets/memento/memory/particles/memory_particle.png';
    this.ready = false;
    this.image.addEventListener('load', () => { this.ready = true; });
    this.running = false;
    this.alpha = 0;
    this.targetAlpha = 0;
    this.spawned = false;
    this.originY = 0.52;
    this.prefabOn = true;
    this.particles = [];
    this.last = 0;
    this.loop = rafLoop((now) => this.tick(now));
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.resize = this.resize.bind(this);
    addEventListener('resize', this.resize, { passive: true });
    this.resize();
  }

  resize() {
    if (!this.canvas) return;
    const ratio = Math.min(2, devicePixelRatio || 1);
    const width = this.host?.clientWidth || innerWidth;
    const height = this.host?.clientHeight || innerHeight;
    this.canvas.width = Math.max(1, Math.round(width * ratio));
    this.canvas.height = Math.max(1, Math.round(height * ratio));
    this.width = width;
    this.height = height;
    this.ratio = ratio;
    if (this.ready) this.ensurePopulation();
  }

  ensurePopulation() {
    const motes = this.reduced ? 8 : 26;
    const bokeh = this.reduced ? 3 : 9;
    while (this.particles.length < motes + bokeh) {
      const big = this.particles.length >= motes;
      this.particles.push(this.spawnParticle(big, true));
    }
  }

  spawnParticle(big, initial = false) {
    const life = big ? 24 + Math.random() * 18 : 18 + Math.random() * 26;
    return {
      big,
      x: Math.random(),
      y: initial ? Math.random() : 1.06 + Math.random() * 0.08,
      life,
      age: initial ? Math.random() * life * 0.85 : 0,
      speed: big ? 0.003 + Math.random() * 0.004 : 0.006 + Math.random() * 0.008,
      sway: 0.006 + Math.random() * 0.012,
      phase: Math.random() * Math.PI * 2,
      size: big ? 0.045 + Math.random() * 0.05 : 0.008 + Math.random() * 0.016,
      alpha: big ? 0.11 + Math.random() * 0.1 : 0.24 + Math.random() * 0.52,
    };
  }

  start({ ambient = false } = {}) {
    const target = ambient ? 0.62 : 1;
    if (this.running && this.targetAlpha === target) return;
    if (!this.spawned) {
      this.spawned = true;
      this.ensurePopulation();
    }
    if (!this.running) this.alpha = 0;
    this.running = true;
    this.ambient = ambient;
    this.targetAlpha = target;
    this.prefabOn = !ambient;
    this.loop.start();
  }

  setAmbient(on = true) {
    if (on) this.start({ ambient: true });
    else this.stop();
  }

  stop(immediate = false) {
    this.targetAlpha = 0;
    if (immediate) {
      this.alpha = 0;
      this.running = false;
      this.loop.stop();
      this.clear();
    }
  }

  clear() {
    if (this.ctx) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  setPrefab(cue) {
    if (!cue || cue.name !== 'MEMprefab_kariya') return;
    const animation = String(cue.animation || '');
    if (cue.off || /MEMprefabAnim_off/i.test(animation)) {
      // The authored prefab switched off; keep the subtle memory dust base.
      this.setAmbient(true);
      return;
    }
    if (/chest_up/i.test(animation)) this.originY = 0.62;
    else if (/chest_down/i.test(animation)) this.originY = 0.7;
    else if (/face_up/i.test(animation)) this.originY = 0.4;
    else if (/face_down/i.test(animation)) this.originY = 0.5;
    else this.originY = 0.52;
    this.start();
  }

  tick(now) {
    if (!this.running) return;
    const dt = Math.min(0.1, (now - (this.last || now)) / 1000);
    this.last = now;
    this.alpha += (this.targetAlpha - this.alpha) * Math.min(1, dt * 3.2);
    if (this.targetAlpha === 0 && this.alpha < 0.01) {
      this.running = false;
      this.loop.stop();
      this.clear();
      return;
    }
    const ctx = this.ctx;
    if (!ctx) return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);
    if (!this.ready || this.alpha <= 0.005) return;

    // The source texture is very pale; a touch of contrast keeps the dust
    // visible against the white memory paper.
    ctx.filter = 'brightness(.88) saturate(1.35)';
    for (const particle of this.particles) {
      particle.age += dt;
      if (particle.age > particle.life) {
        Object.assign(particle, this.spawnParticle(particle.big, false));
        continue;
      }
      particle.y -= particle.speed * dt;
      if (particle.y < -0.08) {
        Object.assign(particle, this.spawnParticle(particle.big, false));
        continue;
      }
      const lifeT = particle.age / particle.life;
      const fade = Math.min(1, lifeT / 0.12) * Math.min(1, (1 - lifeT) / 0.22);
      const px = (particle.x + Math.sin(particle.phase + particle.age * 0.22) * particle.sway) * w;
      const py = (particle.y + (this.originY - 0.52) * 0.18) * h;
      const size = particle.size * Math.max(w, h) * (particle.big ? 1 : 0.85 + lifeT * 0.35);
      ctx.globalAlpha = clamp(particle.alpha * fade * this.alpha, 0, 1);
      if (particle.big) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.drawImage(this.image, px - size / 2, py - size / 2, size, size);
        ctx.globalCompositeOperation = 'source-over';
      } else {
        ctx.drawImage(this.image, px - size / 2, py - size / 2, size, size);
      }
    }
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
  }

  destroy() {
    this.stop(true);
    removeEventListener('resize', this.resize);
    this.canvas?.remove();
  }
}
