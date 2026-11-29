import { $, fetchJson } from './util.js';
import { Live2DActor } from './live2d.js';

function appendCaptionText(node, value) {
  let highlighted = false;
  for (const part of value.split(/(<ct=\d+>|<\/ct>)/gi)) {
    if (/^<ct=\d+>$/i.test(part)) highlighted = true;
    else if (/^<\/ct>$/i.test(part)) highlighted = false;
    else if (part && highlighted) {
      const span = document.createElement('span');
      span.className = 'memory-line__emphasis';
      span.textContent = part;
      node.append(span);
    } else if (part) node.append(document.createTextNode(part));
  }
}

const motionCue = (value) => typeof value === 'number' ? { type: value } : value;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Application-specific presentation styles for the script's effect types.
const captionStarts = {
  1: { opacity: 0, transform: 'translateY(.4em)' },
  2: { opacity: 0, filter: 'blur(4px)' },
  5: { opacity: 0 },
};

/**
 * Theatre playback for both script-driven chapters and dialogue-only chapters.
 */
export class MemoryTheater {
  constructor({
    audio, onOpen = () => {}, onClose = () => {}, onProgress = () => {},
    getMemoryLang = () => 'cn', getScale = () => 100,
  }) {
    this.audio = audio;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onProgress = onProgress;
    this.getMemoryLang = getMemoryLang;
    this.getScale = getScale;
    this.root = $('#memoryTheater');
    this.actor = null;
    this.actorInit = null;
    this.actorToken = 0;
    this.chapter = null;
    this.character = null;
    this.episode = 1;
    this.index = 0;
    this.auto = true;
    this.language = 'cn';
    this.ended = false;
    this.opening = false;
    this.timer = 0;
    this.idleTimer = 0;
    this.closeTimer = 0;
    this.endingTimer = 0;
    this.openToken = 0;
    this.beatToken = 0;
    this.voiceCache = new Map();
    this.sceneTimers = new Set();
    this.scenePage = -1;
    this.captionSlots = new Map();
    this.sceneMotion = null;
    this.sceneMotionPage = -1;
    this.wideOpening = false;
    this.sceneStarted = 0;
    this.sceneShot = {};
    this.sceneEmotion = null;
    this.sceneFade = null;
    this.sceneFadeCue = null;
    this.bgmFrame = 0;
    this.pendingAdvance = null;
    this.bgm = new Audio('/assets/memento/memory/bgm-memory.ogg');
    this.bgm.loop = true;
    this.bgm.volume = 0.1;
    this.bgm.preload = 'none';
    this.nodes = {
      fade: $('#mtSceneFade'),
      host: $('#mtLive2dHost'),
      art: $('#mtArt'),
      bg: $('#memoryBg'),
      loading: $('#mtLoading'),
      caption: $('#mtCaption'),
      text: $('#mtText'),
      textJp: $('#mtTextJp'),
      chapter: $('#mtChapter'),
      character: $('#mtCharacter'),
      episode: $('#mtEpisode'),
      mark: $('#mtMark'),
      prev: $('#mtPrev'),
      next: $('#mtNext'),
      auto: $('#mtAuto'),
      lang: $('#mtLang'),
      close: $('#mtClose'),
      skip: $('#mtSkip'),
      seek: $('#mtSeek'),
      intro: $('#mtIntro'),
      introTitle: $('#mtIntroTitle'),
      introName: $('#mtIntroName'),
      end: $('#mtEnd'),
      endTitle: $('#mtEndTitle'),
      endText: $('#mtEndText'),
      endReplay: $('#mtEndReplay'),
      endNext: $('#mtEndNext'),
      endClose: $('#mtEndClose'),
    };
    this.bind();
  }

  bind() {
    const n = this.nodes;
    n.close?.addEventListener('click', () => this.close());
    n.prev?.addEventListener('click', () => this.prev());
    n.next?.addEventListener('click', () => this.next());
    n.seek?.addEventListener('input', () => this.paintProgress(Number(n.seek.value) - 1));
    n.seek?.addEventListener('change', () => this.seekBeat(Number(n.seek.value) - 1));
    n.skip?.addEventListener('click', () => this.skip());
    n.auto?.addEventListener('click', () => {
      this.setAuto(!this.auto);
    });
    n.lang?.addEventListener('click', () => {
      this.language = this.language === 'cn' ? 'jp' : 'cn';
      n.lang.textContent = this.language === 'cn' ? '简中' : '日本語';
      if (!this.nodes.caption?.classList.contains('is-in')) return;
      if (this.captionSlots.size) this.paintSceneCaptions();
      else this.paintCaption();
    });
    n.endReplay?.addEventListener('click', () => this.replay());
    n.endNext?.addEventListener('click', () => {
      const episodes = this.character?.episodes || [];
      if (episodes.includes(this.episode + 1)) this.open(this.character, this.episode + 1);
    });
    n.endClose?.addEventListener('click', () => this.close());
    this.root?.addEventListener('click', (event) => {
      if (event.target.closest('button, .memory-foot, .mt-end, .mt-intro')) return;
      if (this.opening) return;
      if (this.ended) return;
      this.next();
    });
    ['pointermove', 'pointerdown', 'wheel'].forEach((type) => {
      this.root?.addEventListener(type, () => this.wake(), { passive: true });
    });
  }

  wake() {
    clearTimeout(this.idleTimer);
    this.root?.classList.remove('is-idle');
    if (!this.root || this.root.hidden) return;
    this.idleTimer = setTimeout(() => {
      if (!this.ended && !this.opening && !this.root.hidden) this.root.classList.add('is-idle');
    }, 4200);
  }

  handleKey(event) {
    if (!this.root || this.root.hidden) return false;
    this.wake();
    if (event.target === this.nodes.seek && event.code !== 'Escape') return true;
    if (event.code === 'Space' && event.target.closest?.('button')) return false;
    if (event.code === 'Space' || event.code === 'ArrowRight' || event.code === 'PageDown') {
      event.preventDefault();
      if (this.root.classList.contains('is-finishing')) this.showEnd();
      else if (!this.ended && !this.opening) this.next();
      return true;
    }
    if (event.code === 'ArrowLeft' || event.code === 'PageUp') {
      event.preventDefault();
      if (!this.ended) this.prev();
      return true;
    }
    if (event.code === 'KeyS') {
      event.preventDefault();
      this.skip();
      return true;
    }
    if (event.code === 'Escape') {
      event.preventDefault();
      this.close();
      return true;
    }
    return false;
  }

  setLoading(on, label = '正在展开发黄的记忆…') {
    const node = this.nodes.loading;
    if (!node) return;
    node.classList.toggle('is-done', !on);
    const p = node.querySelector('p');
    if (p) p.textContent = label;
  }

  setAuto(on) {
    this.auto = Boolean(on);
    this.nodes.auto?.classList.toggle('is-on', this.auto);
    if (this.nodes.auto) {
      this.nodes.auto.title = this.auto ? '自动播放：开' : '自动播放：关';
      this.nodes.auto.ariaPressed = String(this.auto);
    }
    if (this.auto && !this.ended) this.scheduleNext();
  }

  paintCharacter(character) {
    const art = character.art || '';
    if (this.nodes.bg) this.nodes.bg.style.backgroundImage = art ? `url("${art}")` : '';
    this.root.classList.remove('has-live-actor');
    if (this.nodes.art) {
      if (art) this.nodes.art.src = art;
      else this.nodes.art.removeAttribute('src');
      this.nodes.art.hidden = !art;
    }
  }

  async open(character, episode = 1, startBeat = null) {
    if (!character) return;
    const token = ++this.openToken;
    this.actor?.cancelPendingLoad();
    this.beatToken += 1;
    this.stopVoice();
    this.resetScene();
    this.character = character;
    this.episode = Math.max(1, Number(episode) || 1);
    this.index = 0;
    this.chapter = null;
    this.root.classList.remove('is-scripted');
    this.ended = false;
    this.opening = true;
    this.language = this.getMemoryLang();
    if (this.nodes.lang) this.nodes.lang.textContent = this.language === 'cn' ? '简中' : '日本語';
    this.root.hidden = false;
    this.root.focus({ preventScroll: true });
    clearTimeout(this.closeTimer);
    this.root.classList.remove('is-out', 'is-idle', 'is-in');
    this.nodes.intro?.classList.remove('is-on');
    if (this.nodes.intro) this.nodes.intro.hidden = true;
    void this.root.offsetWidth;
    this.root.classList.add('is-in');
    document.body.classList.add('is-theater');
    this.hideEnd();
    this.setLoading(true, '正在展开发黄的记忆…');
    this.audio.stopVoice();
    this.audio.pauseSong();
    this.restartBgm();
    this.paintCharacter(character);
    this.nodes.caption?.classList.remove('is-in');
    if (this.nodes.text) this.nodes.text.innerHTML = '';
    if (this.nodes.character) this.nodes.character.textContent = character.name || '';
    if (this.nodes.chapter) this.nodes.chapter.textContent = 'MEMORY';
    if (this.nodes.episode) this.nodes.episode.textContent = `第${this.episode}话`;
    this.updateProgress();
    this.onOpen(character);
    this.wake();

    const chapterRequest = fetchJson(`/api/memory/chapter/${character.id}/${String(this.episode).padStart(2, '0')}`)
      .catch((error) => {
        console.error(error);
        return null;
      });
    // Load concurrently, but select the model's entry motion after the script arrives.
    this.ensureActor(character, token, chapterRequest).catch((error) => {
      console.warn('[memory] Live2D failed', error);
      if (token === this.openToken) {
        this.actorToken = 0;
        this.root.classList.remove('has-live-actor');
        this.actor?.setActive(false);
      }
    });

    const chapter = await chapterRequest;
    if (token !== this.openToken) return;
    if (!chapter) {
      this.setLoading(false);
      this.opening = false;
      this.nodes.caption?.classList.add('is-in');
      if (this.nodes.text) this.nodes.text.innerHTML = '<span class="memory-line is-in">这一段记忆还无法取得。请先在名册页完成素材导入。</span>';
      return;
    }
    this.chapter = chapter;
    const beats = chapter.beats || [];
    if (!beats.length) {
      this.setLoading(false);
      this.opening = false;
      this.nodes.caption?.classList.add('is-in');
      this.nodes.text.innerHTML = '<span class="memory-line is-in">这一章没有可显示的对白。</span>';
      return;
    }
    if (this.nodes.episode) {
      this.nodes.episode.textContent = `${chapter.title || `第${this.episode}话`} · ${beats.length} 段`;
    }
    this.root.classList.toggle('is-scripted', Boolean(this.timeline));
    const startIndex = Number.isInteger(startBeat) ? Math.max(0, Math.min(startBeat, beats.length - 1)) : 0;
    if (!startIndex) this.prepareOpening();
    this.preloadVoices(startIndex);
    // The chapter title card is the transition: drop the loader first so the
    // scene is already breathing underneath it.
    this.setLoading(false);
    await wait(140);
    if (token !== this.openToken) return;
    if (!startIndex) await this.showIntro(chapter, token);
    if (token !== this.openToken) return;
    this.opening = false;
    if (startIndex) this.seekBeat(startIndex);
    else this.startPlayback();
    this.wake();
  }

  async showIntro(chapter, token) {
    const node = this.nodes.intro;
    if (!node) return;
    if (this.nodes.introTitle) this.nodes.introTitle.textContent = chapter.title || `第${this.episode}话`;
    if (this.nodes.introName) this.nodes.introName.textContent = this.character?.name || '';
    node.hidden = false;
    void node.offsetWidth;
    node.classList.add('is-on');
    await wait(1450);
    if (token !== this.openToken) return;
    node.classList.remove('is-on');
    await wait(760);
    if (token === this.openToken) node.hidden = true;
  }

  async ensureActor(character, token, chapterRequest) {
    if (!character.hasModel) return;
    if (!this.actor) {
      this.actor = new Live2DActor(this.nodes.host, {
        maxFPS: 45,
        resolution: 1.2,
        onStatus: ({ kind, detail }) => {
          if (kind === 'error') console.warn('[memory] actor', detail);
        },
      });
    }
    this.actorInit ||= this.actor.init().catch((error) => {
      this.actorInit = null;
      throw error;
    });
    await this.actorInit;
    if (token !== this.openToken) return;
    this.actor.setActive(true);
    if (this.actor.character?.id !== character.id || !this.actor.ready) {
      const loaded = await this.actor.load(character, { fadeIn: false });
      if (!loaded || token !== this.openToken) return;
    }
    await chapterRequest;
    if (token !== this.openToken || this.ended) return;
    this.actor.setLayoutMode('memory');
    this.actor.setDisplayScale((Number(this.getScale?.()) || 100) / 100);
    await this.actor.enterMemory({ scripted: Boolean(this.timeline) });
    if (token !== this.openToken) return;
    if (this.ended || this.root.classList.contains('is-out')) return;
    this.actorToken = token;
    if (this.timeline) this.syncSceneActor();
    else if (!this.opening) {
      this.actor.setMemoryView(this.visibleBeat()?.view || '', null, 0);
      this.actor.setExpressionFlags(this.visibleBeat()?.emotion || 0, 0);
    }
    // The ticker may not have rendered since the model or camera changed.
    this.actor.renderNow();
    this.root.classList.add('has-live-actor');
    this.audio.bindVoiceActor(this, this.visibleActor());
  }

  visibleActor() {
    return this.actorToken === this.openToken && this.actor?.ready && this.actor.memoryMode
      && this.actor.character?.id === this.character?.id ? this.actor : null;
  }

  visibleBeat() {
    return this.chapter?.beats?.[this.index] || null;
  }

  paintProgress(index) {
    const total = this.chapter?.beats?.length || 0;
    const position = total ? index + 1 : 0;
    this.nodes.mark.textContent = total
      ? `${String(position).padStart(2, '0')} / ${String(total).padStart(2, '0')}`
      : '— / —';
    this.nodes.seek.style.setProperty('--memory-position', `${total > 1 ? index / (total - 1) * 100 : 0}%`);
    this.nodes.seek.setAttribute('aria-valuetext', total ? `第 ${position} 段，共 ${total} 段` : '暂无对白进度');
  }

  updateProgress() {
    const total = this.chapter?.beats?.length || 0;
    const available = total > 0 && !this.opening && !this.ended;
    const { seek, prev, next, skip } = this.nodes;
    seek.max = Math.max(1, total);
    seek.value = total ? this.index + 1 : 1;
    seek.disabled = !available || total === 1;
    prev.disabled = !available || this.index === 0;
    next.disabled = skip.disabled = !available;
    const nextLabel = available && this.index === total - 1 ? '读完本话' : '下一段';
    next.title = nextLabel;
    next.ariaLabel = nextLabel;
    this.paintProgress(this.index);
  }

  async renderBeat({ voice = true, immediate = false, captionManaged = false } = {}) {
    const beat = this.visibleBeat();
    if (!beat || !this.chapter) return;
    const token = ++this.beatToken;
    const caption = this.nodes.caption;
    if (!immediate) {
      caption?.classList.remove('is-in');
      await wait(170);
      if (token !== this.beatToken) return;
    }
    if (!captionManaged) this.paintCaption(beat);
    const view = beat.view || '';
    if (!this.timeline) {
      const changed = this.sceneShot.name !== view || this.sceneEmotion?.flags !== (beat.emotion || 0);
      this.sceneShot = { name: view };
      this.sceneEmotion = { flags: beat.emotion || 0 };
      this.applyCaptionSide(view);
      if (changed && !immediate) this.lightDialogueCut();
    }
    const total = this.chapter.beats.length;
    this.updateProgress();
    if (immediate) {
      if (!captionManaged) caption?.classList.add('is-in');
    } else {
      void caption?.offsetWidth;
      requestAnimationFrame(() => {
        if (token === this.beatToken) caption?.classList.add('is-in');
      });
    }
    if (!this.timeline) {
      this.visibleActor()?.setExpressionFlags(beat.emotion || 0, this.reducedMotion ? 0 : undefined);
      this.visibleActor()?.setMemoryView(view, null, this.reducedMotion ? 0 : undefined);
    }
    this.onProgress({ beat: this.index, beatCount: total });
    if (voice) this.playBeatVoice(beat);
    else this.preloadVoices(this.index + 1);
  }

  paintCaption(beat = this.visibleBeat()) {
    if (!beat) return;
    const preferred = this.language === 'cn' ? beat.textCn : beat.text;
    const alternate = this.language === 'cn' ? beat.text : beat.textCn;
    const lines = (preferred?.length ? preferred : alternate || []).flatMap((line) => line.split('\n'));
    this.nodes.text?.replaceChildren(...lines.filter((line) => line.trim()).map((line, index) => (
      this.captionLine(line.trim(), index)
    )));
    if (this.nodes.textJp) {
      this.nodes.textJp.textContent = '';
      this.nodes.textJp.hidden = true;
    }
  }

  captionLine(text, index) {
    const node = document.createElement('span');
    node.className = 'memory-line';
    node.style.setProperty('--line', index);
    appendCaptionText(node, text);
    return node;
  }

  sceneCaptionText(beat, line) {
    const [primary, alternate] = this.language === 'cn' ? [beat.textCn, beat.text] : [beat.text, beat.textCn];
    return String(primary?.[line] || alternate?.[line] || '');
  }

  paintSceneCaptions() {
    for (const { node, beat, line } of this.captionSlots.values()) {
      node.replaceChildren();
      appendCaptionText(node, this.sceneCaptionText(beat, line));
    }
  }

  clearSceneCaptions() {
    this.captionSlots.clear();
    this.nodes.text?.replaceChildren();
    this.nodes.caption?.classList.remove('is-in');
  }

  applySceneCaption(cue, beat, { immediate = false } = {}) {
    const old = this.captionSlots.get(cue.slot);
    if (old) {
      old.node.remove();
      this.captionSlots.delete(cue.slot);
    }
    if (!cue.off && beat) {
      const node = this.captionLine(this.sceneCaptionText(beat, cue.line), cue.line);
      this.captionSlots.set(cue.slot, { node, beat, line: cue.line });
      this.nodes.text?.append(node);
      const start = captionStarts[cue.effect];
      if (!immediate && start && cue.time > 0 && !this.reducedMotion) {
        node.animate([start, { opacity: 1, transform: 'none', filter: 'none' }], {
          duration: cue.time * 1000, easing: 'ease-out',
        });
      }
    }
    this.nodes.caption?.classList.toggle('is-in', this.captionSlots.size > 0);
  }

  get reducedMotion() {
    return matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  applyCaptionSide(view, position) {
    const x = position?.[0];
    let actorSide = view;
    if (Number.isFinite(x)) actorSide = Math.abs(x) < 2 ? '' : x > 0 ? 'right' : 'left';
    this.root.dataset.side = /right/i.test(actorSide) ? 'left' : /left/i.test(actorSide) ? 'right' : 'center';
    this.root.dataset.shot = /face/i.test(view) ? 'face' : 'chest';
  }

  get timeline() {
    const timeline = this.chapter?.timeline;
    return timeline?.version === 1 && timeline.pages?.length ? timeline.pages : null;
  }

  prepareOpening() {
    // This chapter uses a centered stage before the first authored close-up.
    this.wideOpening = Boolean(this.timeline && this.character?.id === 'CHR_000007' && this.episode === 1);
    if (this.wideOpening) this.visibleActor()?.resetMemoryCamera({ wide: true });
  }

  startPlayback() {
    this.updateProgress();
    if (this.timeline) this.playScenePage(0);
    else this.renderBeat({ immediate: true });
  }

  clearSceneTimers() {
    for (const timer of this.sceneTimers) clearTimeout(timer);
    this.sceneTimers.clear();
    this.clearSceneFade();
  }

  clearSceneFade() {
    this.sceneFade?.cancel();
    this.sceneFade = null;
    this.sceneFadeCue = null;
    this.nodes.fade?.classList.remove('covers-captions');
  }

  playSceneFade(cue, previous) {
    const node = this.nodes.fade;
    if (!node || this.reducedMotion) return;
    if (!cue?.time && !previous) return;
    const from = previous ? previous.opacity : cue.type === 2 ? 0.92 : 0;
    const to = cue?.type === 1 ? 0.92 : 0;
    const inMessage = Boolean(cue?.inMessage ?? previous?.inMessage);
    node.classList.toggle('covers-captions', inMessage);
    this.sceneFade = node.animate([{ opacity: from }, { opacity: to }], {
      duration: (cue?.time || 0.45) * 1000, easing: 'ease-in-out', fill: to ? 'forwards' : 'none',
    });
    if (to) this.sceneFadeCue = { inMessage };
  }

  lightDialogueCut() {
    this.clearSceneFade();
    if (this.reducedMotion) return;
    this.sceneFade = this.nodes.fade?.animate([{ opacity: 0.26 }, { opacity: 0 }], {
      duration: 580, easing: 'ease-out',
    });
  }

  resetScene() {
    this.clearSceneTimers();
    this.scenePage = -1;
    this.sceneShot = {};
    this.sceneEmotion = null;
    this.sceneMotion = null;
    this.sceneMotionPage = -1;
    this.wideOpening = false;
    this.clearSceneCaptions();
    this.applyCaptionSide('');
  }

  syncSceneActor({ resumeMotion = true } = {}) {
    const actor = this.visibleActor();
    if (!actor) return;
    actor.resetMemoryCamera({ wide: this.wideOpening });
    if (Object.keys(this.sceneShot).length) actor.setMemoryView(this.sceneShot.name, this.sceneShot, 0);
    actor.setExpressionFlags(this.sceneEmotion?.flags || 0, 0);
    if (resumeMotion && this.sceneMotion && this.sceneMotionPage === this.scenePage) {
      void actor.playMemoryCue(this.sceneMotion);
    }
  }

  atSceneTime(seconds, apply) {
    if (!(seconds > 0)) { apply(); return; }
    const timer = setTimeout(() => {
      this.sceneTimers.delete(timer);
      apply();
    }, Math.max(0, this.sceneStarted + seconds * 1000 - performance.now()));
    this.sceneTimers.add(timer);
  }

  applySceneCues(page, { reconstruct = false } = {}) {
    const at = (seconds, apply) => reconstruct ? apply() : this.atSceneTime(seconds, apply);
    const applyShot = (change, time = 0, channels = null) => {
      this.sceneShot = { ...this.sceneShot, ...change };
      if (reconstruct) return;
      this.applyCaptionSide(this.sceneShot.name || '', this.sceneShot.position);
      this.visibleActor()?.setMemoryView(this.sceneShot.name, this.sceneShot, this.reducedMotion ? 0 : time, channels);
    };
    const events = [];
    let cueTime = 0;
    for (const entry of page.actors || []) {
      if (entry.shot) {
        const { move, scaleTo, name, ...shot } = entry.shot;
        if (name) shot.name = name;
        const channels = [
          ...(shot.position ? ['x', 'y'] : []),
          ...(shot.zoom !== undefined ? ['zoom'] : []),
          ...(shot.rotation !== undefined ? ['rotation'] : []),
        ];
        if (channels.length || name) applyShot(shot, page.fade?.type === 2 ? page.fade.time * 1000 : 0, channels);
        if (move) {
          events.push([move.start, () => {
            const [x, y] = this.sceneShot.position || [0, 0];
            applyShot({ position: [x + move.offset[0], y + move.offset[1]] }, move.time * 1000, ['x', 'y']);
          }]);
          cueTime = Math.max(cueTime, move.start + move.time);
        }
        if (scaleTo) {
          events.push([scaleTo.start, () => applyShot({ zoom: scaleTo.zoom }, scaleTo.time * 1000, ['zoom'])]);
          cueTime = Math.max(cueTime, scaleTo.start + scaleTo.time);
        }
      }
      for (const emotion of entry.emotions || []) {
        events.push([emotion.start, () => {
          this.sceneEmotion = emotion;
          if (!reconstruct) this.visibleActor()?.setExpressionFlags(emotion.flags, this.reducedMotion ? 0 : emotion.blend);
        }]);
        cueTime = Math.max(cueTime, emotion.start);
      }
    }
    const pageMotion = motionCue(page.animation);
    const actorMotion = (page.actors || []).map((actor) => motionCue(actor.animation)).find(Boolean);
    const motion = pageMotion?.type === 3000 ? pageMotion : actorMotion || pageMotion;
    if (motion && !reconstruct) {
      events.push([motion.start || 0, () => {
        this.sceneMotion = motion;
        this.sceneMotionPage = this.scenePage;
        void this.visibleActor()?.playMemoryCue(motion);
      }]);
      if (motion.wait || motion.type === 10000) {
        const recordedTime = motion.type === 10000 && this.character?.motionProfile?.memory?.animationEvents
          ?.find((event) => event.type === motion.type)?.time;
        cueTime = Math.max(cueTime, (motion.start || 0) + Math.max(motion.blend || 0, recordedTime || 0));
      }
    }
    events.sort(([a], [b]) => a - b).forEach(([start, apply]) => at(start, apply));
    if (!reconstruct && page.bgm) at(page.bgm.start, () => this.applyBgmCue(page.bgm));
    return Math.max(cueTime, page.fade?.time || 0);
  }

  playScenePage(pageIndex, { seeking = false } = {}) {
    const page = this.timeline?.[pageIndex];
    if (!page) { void this.finish(); return; }
    this.stopVoice();
    const previousFade = this.sceneFadeCue && {
      opacity: Number(getComputedStyle(this.nodes.fade).opacity),
      inMessage: this.sceneFadeCue.inMessage,
    };
    this.clearSceneTimers();
    this.scenePage = pageIndex;
    this.wideOpening = false;
    this.sceneStarted = performance.now();
    const cueTime = this.applySceneCues(page);
    if (!seeking) this.playSceneFade(page.fade, previousFade);
    const beatIndex = this.chapter.beats.findIndex((beat) => beat.sourcePage === pageIndex);
    const dialogue = beatIndex >= 0;
    const beat = dialogue ? this.chapter.beats[beatIndex] : null;
    let seconds = Math.max(page.wait || 0, cueTime);
    const captions = page.captions || [];
    // Slot-off cues can also be on pages without a dialogue beat.
    if (!captions.some((cue) => cue.off)) this.clearSceneCaptions();
    if (dialogue) {
      this.index = beatIndex;
      this.renderBeat({ voice: false, immediate: true, captionManaged: captions.length > 0 });
    }
    for (const cue of captions) {
      if (seeking) this.applySceneCaption(cue, beat, { immediate: true });
      else this.atSceneTime(cue.start, () => this.applySceneCaption(cue, beat));
      seconds = Math.max(seconds, (cue.start || 0) + (cue.effect ? cue.time || 0 : 0));
    }
    if (dialogue && !(seconds > 0)) seconds = this.fallbackDelay(beat) / 1000;
    this.waitForAdvance(beat, seconds * 1000, () => this.playScenePage(pageIndex + 1), {
      manual: page.waitTap, force: !dialogue,
    });
  }

  seekSceneBeat(index) {
    const target = this.chapter.beats[index].sourcePage;
    if (!Number.isInteger(target) || !this.timeline[target]) return;
    this.stopVoice();
    this.resetScene();
    if (this.bgm.paused || this.bgmFrame) this.restartBgm();
    for (const page of this.timeline.slice(0, target)) this.applySceneCues(page, { reconstruct: true });
    this.applyCaptionSide(this.sceneShot.name || '', this.sceneShot.position);
    const actor = this.visibleActor();
    if (actor) void actor.settleMemory();
    this.syncSceneActor({ resumeMotion: false });
    this.playScenePage(target, { seeking: true });
  }

  restartBgm() {
    cancelAnimationFrame(this.bgmFrame);
    this.bgmFrame = 0;
    this.bgm.currentTime = 0;
    this.bgm.volume = 0.1;
    this.bgm.play().catch(() => {});
  }

  applyBgmCue(cue) {
    cancelAnimationFrame(this.bgmFrame);
    const start = performance.now() + Math.max(0, cue.delay || 0) * 1000;
    const duration = Math.max(0, cue.time || 0) * 1000;
    const from = cue.from >= 0 ? cue.from * 0.1 : this.bgm.volume;
    const to = cue.to >= 0 ? cue.to * 0.1 : from;
    const fade = (now) => {
      const elapsed = now - start;
      if (elapsed < 0) { this.bgmFrame = requestAnimationFrame(fade); return; }
      const progress = duration ? Math.min(1, elapsed / duration) : 1;
      this.bgm.volume = Math.max(0, Math.min(1, from + (to - from) * progress));
      this.bgmFrame = progress === 1 ? 0 : requestAnimationFrame(fade);
      if (progress === 1 && (cue.stop || to === 0)) this.bgm.pause();
    };
    this.bgmFrame = requestAnimationFrame(fade);
  }

  voiceUrl(beat) {
    if (!beat?.voice) return '';
    return `/assets/memento/memory/${String(beat.voice).replace(/^\.\//, '')}`;
  }

  preloadVoices(fromIndex) {
    const beats = this.chapter?.beats || [];
    for (let i = fromIndex; i < Math.min(fromIndex + 3, beats.length); i += 1) {
      const url = this.voiceUrl(beats[i]);
      if (!url || this.voiceCache.has(url)) continue;
      const audio = new Audio();
      audio.preload = 'auto';
      audio.src = url;
      this.voiceCache.set(url, audio);
    }
    while (this.voiceCache.size > 9) {
      const [url, audio] = this.voiceCache.entries().next().value;
      try { audio.removeAttribute('src'); audio.load(); } catch { /* noop */ }
      this.voiceCache.delete(url);
    }
  }

  playBeatVoice(beat) {
    this.waitForAdvance(beat, this.fallbackDelay(beat), () => this.next(), { voiceLead: true });
    this.preloadVoices(this.index + 1);
  }

  waitForAdvance(beat, duration, advance, { manual = false, force = false, voiceLead = false } = {}) {
    const url = this.voiceUrl(beat);
    const token = ++this.beatToken;
    let timed = false;
    let spoken = !url;
    const ready = () => {
      if (token !== this.beatToken || !timed || !spoken || manual) return;
      this.pendingAdvance = advance;
      this.scheduleNext(force);
    };
    const setTimer = (delay) => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = 0;
        timed = true;
        ready();
      }, Math.max(0, delay));
    };
    setTimer(duration);
    if (url) this.audio.playVoice(url, {
      owner: this, actor: this.visibleActor(), onFinish: (reason) => {
        if (token !== this.beatToken) return;
        spoken = true;
        if (voiceLead && reason === 'ended' && !Number(beat.wait)) {
          timed = false;
          setTimer(520);
        } else ready();
      },
    });
  }

  fallbackDelay(beat) {
    const declared = (Number(beat.wait) || 0) * 1000;
    if (declared > 0) return declared;
    const chars = (beat.text?.[0] || '').length || 18;
    return Math.max(2600, Math.min(9200, chars * 88 + 1600));
  }

  scheduleNext(force = false) {
    if (this.ended || this.root.hidden || (!this.auto && !force)) return;
    const advance = this.pendingAdvance;
    this.pendingAdvance = null;
    advance?.();
  }

  stopVoice() {
    clearTimeout(this.timer);
    this.timer = 0;
    this.pendingAdvance = null;
    this.beatToken += 1;
    this.audio.stopVoice(this);
  }

  next() {
    if (!this.chapter?.beats || this.ended || this.opening) return;
    if (this.timeline) {
      this.playScenePage(this.scenePage + 1);
      return;
    }
    if (this.index >= this.chapter.beats.length - 1) {
      this.finish();
      return;
    }
    this.stopVoice();
    this.index += 1;
    this.renderBeat({ voice: true });
  }

  prev() {
    if (this.index > 0) this.seekBeat(this.index - 1);
  }

  seekBeat(index) {
    const total = this.chapter?.beats?.length || 0;
    if (!total || this.ended || this.opening || !Number.isInteger(index)) return;
    const target = Math.max(0, Math.min(index, total - 1));
    if (this.timeline) {
      this.seekSceneBeat(target);
      return;
    }
    this.stopVoice();
    this.index = target;
    this.renderBeat({ immediate: true });
  }

  skip() {
    if (this.root.classList.contains('is-finishing')) {
      this.showEnd();
      return;
    }
    if (this.ended || this.opening || !this.chapter?.beats?.length) return;
    const endCue = this.timeline?.slice(this.chapter.beats.at(-1).sourcePage + 1).find((page) => page.bgm)?.bgm;
    if (endCue) this.applyBgmCue(endCue);
    void this.finish({ skipped: true });
  }

  hideEnd() {
    clearTimeout(this.endingTimer);
    this.root.classList.remove('is-finishing');
    if (!this.nodes.end) return;
    this.nodes.end.classList.remove('is-on');
    this.nodes.end.hidden = true;
  }

  async finish({ skipped = false } = {}) {
    if (this.ended) return;
    this.ended = true;
    this.skipped = skipped;
    this.updateProgress();
    this.stopVoice();
    this.clearSceneTimers();
    clearTimeout(this.idleTimer);
    this.root.classList.remove('is-idle');
    if (!skipped) this.onProgress({ done: true });
    const token = this.openToken;
    const actor = this.visibleActor();
    if (!actor || this.reducedMotion) {
      this.showEnd();
      return;
    }
    this.root.classList.add('is-finishing');
    const duration = await actor.finishMemory();
    if (token !== this.openToken || !this.root.classList.contains('is-finishing')) return;
    if (duration > 0) this.endingTimer = setTimeout(() => this.showEnd(), duration);
    else this.showEnd();
  }

  showEnd() {
    clearTimeout(this.endingTimer);
    this.root.classList.remove('is-finishing');
    const total = this.chapter?.beats?.length || 0;
    const episodes = this.character?.episodes || [];
    const hasNext = episodes.includes(this.episode + 1);
    if (this.nodes.endTitle) this.nodes.endTitle.textContent = this.chapter?.title || `第${this.episode}话`;
    if (this.nodes.endText) {
      this.nodes.endText.textContent = this.skipped
        ? '已跳过本话，当前阅读位置已保留。'
        : `${this.character?.name || ''} · ${total} 段回声已经读完。`;
    }
    if (this.nodes.endNext) {
      this.nodes.endNext.hidden = !hasNext;
      this.nodes.endNext.disabled = !hasNext;
    }
    if (this.nodes.end) {
      this.nodes.end.hidden = false;
      void this.nodes.end.offsetWidth;
      this.nodes.end.classList.add('is-on');
      (hasNext ? this.nodes.endNext : this.nodes.endReplay)?.focus();
    }
  }

  async replay() {
    if (!this.chapter?.beats?.length) return;
    const token = this.openToken;
    this.hideEnd();
    this.stopVoice();
    this.ended = false;
    this.index = 0;
    this.root.classList.remove('is-idle');
    this.root.focus({ preventScroll: true });
    this.resetScene();
    this.restartBgm();
    if (this.timeline) {
      this.opening = true;
      const entering = this.visibleActor()?.enterMemory({ scripted: true });
      this.prepareOpening();
      await entering;
      if (token !== this.openToken) return;
      await this.showIntro(this.chapter, token);
      if (token !== this.openToken) return;
      this.opening = false;
    } else {
      void this.visibleActor()?.enterMemory();
    }
    this.startPlayback();
    this.wake();
  }

  async close() {
    if (this.root.hidden) return;
    const token = ++this.openToken;
    this.actor?.cancelPendingLoad();
    this.beatToken += 1;
    this.stopVoice();
    this.clearSceneTimers();
    cancelAnimationFrame(this.bgmFrame);
    this.bgmFrame = 0;
    this.bgm.pause();
    clearTimeout(this.endingTimer);
    clearTimeout(this.idleTimer);
    this.root.classList.add('is-out');
    this.nodes.intro?.classList.remove('is-on');
    if (this.nodes.intro) this.nodes.intro.hidden = true;
    this.root.classList.remove('is-in', 'is-idle', 'is-finishing');
    this.opening = true;
    this.updateProgress();
    document.body.classList.remove('is-theater');
    void this.actor?.exitMemory();
    this.onClose();
    this.closeTimer = setTimeout(() => {
      if (token === this.openToken && this.root.classList.contains('is-out')) {
        this.actor?.setActive(false);
        this.root.hidden = true;
        this.root.classList.remove('is-out');
      }
    }, 430);
  }
}
