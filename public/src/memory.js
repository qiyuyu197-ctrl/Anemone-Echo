import { $, fetchJson } from './util.js';
import { Live2DActor } from './live2d.js';
import { MemoryBgm, MemoryParticles } from './memory-fx.js';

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

// ScenarioScriptEffect.EffectType, from the game's IL2CPP metadata.
const EFFECT = { NORMAL: 0, FADE_IN: 1, FADE_OUT: 2, CHANGE_COLOR: 3, BLUR: 4, FADE_IN_OUT: 5 };
// ScenarioScriptFade.FadeType.
const FADE = { CROSS: 1, WHITE_IN: 2, WHITE_OUT: 3, BLACK_IN: 4, BLACK_OUT: 5 };

const clamp01 = (value) => Math.min(1, Math.max(0, Number(value) || 0));
const rgba = (color, alpha = 1) => {
  if (!Array.isArray(color) || color.length < 3) return '';
  const [r, g, b, a = 1] = color;
  return `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${clamp01(a * alpha)})`;
};
const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

/**
 * Theatre playback for both script-driven chapters and dialogue-only chapters.
 */
export class MemoryTheater {
  constructor({
    audio, onOpen = () => {}, onClose = () => {}, onProgress = () => {},
    getMemoryLang = () => 'cn', getVoiceLang = () => 'jp', getScale = () => 100, getVolume = () => 0.78,
  }) {
    this.audio = audio;
    this.getVolume = getVolume;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onProgress = onProgress;
    this.getMemoryLang = getMemoryLang;
    this.getVoiceLang = getVoiceLang;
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
    this.bgm = new MemoryBgm({ getVolume: () => this.getVolume() });
    this.audioMap = { bgm: {}, se: {} };
    this.particles = null;
    this.sceneTextCache = new Map();
    this.sceneCaptionTimers = new Set();
    this.captionRelaxFrame = 0;
    this.captionRelaxTimer = 0;
    this.captionRelaxPending = 0;
    this.lastBgm = null;
    this.charFx = { whiteOut: 0, color: null, mask: 0 };
    this.nodes = {
      fade: $('#mtSceneFade'),
      host: $('#mtLive2dHost'),
      stage: $('#mtStage'),
      particles: $('#mtParticles'),
      nextHint: $('#mtNextHint'),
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
    this.particles = this.nodes.particles ? new MemoryParticles(this.nodes.particles) : null;
    fetchJson('/assets/memento/memory/audio-map.json')
      .then((map) => { if (map?.bgm) this.audioMap = map; })
      .catch(() => { /* fall back to inline cue sources */ });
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
      if (this.captionSlots.size) this.repaintSceneCaptions();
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
    if (this.nodes.bg) {
      // 同一个 URL 反复赋值会让浏览器重新解码这张大图（糊层闪一下），只在变化时写。
      const next = art ? `url("${art}")` : '';
      if (this.nodes.bg.style.backgroundImage !== next) this.nodes.bg.style.backgroundImage = next;
    }
    this.root.classList.remove('has-live-actor');
    if (this.nodes.art) {
      if (art) {
        if (this.nodes.art.getAttribute('src') !== art) this.nodes.art.src = art;
      } else {
        this.nodes.art.removeAttribute('src');
      }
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
    this.root.classList.remove('is-scripted', 'is-scene-text', 'is-actor-hidden');
    this.resetCharFx();
    this.resetTextFx();
    this.bgm.stop(0.25);
    this.particles?.stop(true);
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
    const scripted = Boolean(this.timeline);
    this.root.classList.toggle('is-scripted', scripted);
    this.root.classList.toggle('is-scene-text', (this.sceneTimeline?.version || 0) >= 2);
    if (scripted) {
      this.startBgm();
      this.particles?.start({ ambient: true });
    } else {
      this.particles?.stop(true);
    }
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
      // 模型加载完 / 换构图后 fit() 会回调一次；字幕这时才第一次知道她
      // 实际站在哪，必须重排，否则开场那几句会一直用旧位置判重。
      this.actor.setHandlers({ onFit: () => this.scheduleCaptionRelax() });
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
    await this.actor.enterMemory({ scripted: false });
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
    this.scheduleCaptionRelax();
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
    this.nodes.text?.replaceChildren(...lines.filter((line) => line.trim()).map((line, index) => {
      const node = document.createElement('span');
      node.className = 'memory-line';
      node.style.setProperty('--line', index);
      appendCaptionText(node, line.trim());
      return node;
    }));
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
    if (!beat) return '';
    const [primary, alternate] = this.language === 'cn' ? [beat.textCn, beat.text] : [beat.text, beat.textCn];
    // 只在整段缺少该语种时才整段回退；不能逐行回退——那样 CN 行数比 JP 少时，
    // 多出来的那一行会把日语塞进中文气泡里（中日混编）。
    const source = Array.isArray(primary) && primary.length ? primary : (Array.isArray(alternate) ? alternate : []);
    const value = source[Number(line)];
    return value == null ? '' : String(value);
  }

  captionLayout(cue) {
    const timeline = this.sceneTimeline;
    const preferred = this.language === 'cn' ? 'cn' : 'jp';
    const maps = [
      timeline?.layout?.[preferred],
      timeline?.layout?.cn,
      timeline?.layout?.jp,
    ];
    let entry = null;
    for (const map of maps) {
      if (map?.[cue.key]) { entry = map[cue.key]; break; }
    }
    const message = cue.slot === 'message';
    let x = message ? -360 : -560;
    let y = message ? 7 : 105 - (Number(cue.line) || 0) * 56;
    let size = 0;
    let align = message ? 0 : 3;
    if (entry) {
      [x, y] = entry.position;
      size = Number(entry.size) || 0;
      align = Number(entry.align ?? 3);
    } else {
      const slots = timeline?.slots || {};
      const fallbackName = `Left ${Number(cue.line) + 1}`;
      const slot = slots[fallbackName] || slots[`Right ${Number(cue.line) + 1}`];
      if (slot?.position) [x, y] = slot.position;
    }
    const fontSize = size || (this.language === 'cn' ? 38 : 40);
    const width = message ? 900 : 640;
    let textAlign = [1, 4, 7].includes(align) ? 'center' : [2, 5, 8].includes(align) ? 'right' : 'left';
    // 没有剧本坐标时（不少章节的 layout 是空的）要自己挑边：
    // 按角色实际站的位置把字放到另一边，否则字和立绘会叠在一起。
    const authored = Boolean(entry) || Boolean(timeline?.slots?.[`Left ${Number(cue.line) + 1}`]?.position)
      || Boolean(timeline?.slots?.[`Right ${Number(cue.line) + 1}`]?.position);
    let rightSide = this.root?.dataset?.side === 'right';
    try {
      const fit = this.visibleActor?.()?.lastFit;
      const bounds = fit?.screenBounds;
      const width = window.innerWidth || 1;
      if (bounds && bounds.width > 0) {
        const center = (bounds.x + bounds.width / 2) / width;
        rightSide = center < 0.5;
      }
    } catch { /* 没有 actor 就用 data-side */ }
    if (!message && rightSide) textAlign = 'right';
    return {
      x, y, fontSize, width, textAlign, message, authored, rightSide,
      left: (640 + x) / 1280 * 100,
      // Layout positions are the centre of the authored text block, not its
      // top edge.  Centering matters for slots whose text contains \n: two
      // adjacent 2-line blocks then sit 112 px apart instead of overlapping.
      top: (360 - y) / 720 * 100,
    };
  }

  captionTimer(fn, delay) {
    const timer = setTimeout(() => {
      this.sceneCaptionTimers.delete(timer);
      fn();
    }, Math.max(0, delay));
    this.sceneCaptionTimers.add(timer);
    return timer;
  }

  clearCaptionTimers() {
    for (const timer of this.sceneCaptionTimers) clearTimeout(timer);
    this.sceneCaptionTimers.clear();
  }

  resetTextFx() {
    this.clearCaptionTimers();
    this.captionSlots.clear();
    this.nodes.text?.replaceChildren();
    this.nodes.caption?.classList.remove('is-in');
  }

  decorateCaption(node, cue, immediate = false) {
    let index = 0;
    const walk = (parent) => {
      for (const child of [...parent.childNodes]) {
        if (child.nodeType === Node.TEXT_NODE) {
          const fragment = document.createDocumentFragment();
          for (const ch of child.textContent || '') {
            if (ch === '\n') {
              fragment.append(document.createElement('br'));
              continue;
            }
            const span = document.createElement('span');
            span.className = 'mt-char';
            span.textContent = ch;
            span.style.setProperty('--i', index++);
            fragment.append(span);
          }
          child.replaceWith(fragment);
        } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName !== 'BR') {
          walk(child);
        }
      }
    };
    walk(node);
    const effect = cue.effect || {};
    const type = Number(effect.type) || 0;
    const time = Math.max(0, Number(effect.time) || 0);
    const reduced = this.reducedMotion;
    if (immediate || reduced || !time) {
      node.classList.add('is-shown');
      return;
    }
    if (type === EFFECT.FADE_IN_OUT || type === EFFECT.FADE_IN) {
      // A slow per-character waterfall reads as "half-broken text" whenever
      // the reader takes a screenshot mid-line.  Keep the glyph stagger as a
      // texture, but finish the whole sentence inside ~0.45 s.
      const total = Math.min(0.3, Math.max(0.14, time * 0.3));
      const duration = Math.min(0.2, Math.max(0.1, total * 0.65));
      const step = Math.max(0, (total - duration) / Math.max(1, index - 1));
      node.style.setProperty('--mt-char-dur', `${duration}s`);
      node.style.setProperty('--mt-char-step', `${step}s`);
      node.classList.add('is-revealing');
      if (type === EFFECT.FADE_IN_OUT) {
        const hold = Math.max(0, Number(effect.wait) || 0);
        if (hold > 0) {
          this.captionTimer(() => {
            if (this.captionSlots.get(cue.slot)?.node === node) node.classList.add('is-leaving');
          }, (time + hold) * 1000);
        }
      }
      return;
    }
    if (type === EFFECT.FADE_OUT) {
      node.classList.add('is-shown');
      this.captionTimer(() => {
        if (this.captionSlots.get(cue.slot)?.node === node) node.classList.add('is-leaving');
      }, time * 1000);
      return;
    }
    if (type === EFFECT.CHANGE_COLOR) {
      node.classList.add('is-shown');
      const after = effect.after;
      if (Array.isArray(after)) {
        node.animate([
          { color: getComputedStyle(node).color },
          { color: rgba(after) },
        ], { duration: time * 1000, easing: 'ease-out', fill: 'forwards' });
      }
      return;
    }
    if (type === EFFECT.BLUR) {
      node.classList.add('is-shown');
      node.animate([
        { filter: 'blur(7px)', opacity: 0.2 },
        { filter: 'blur(0px)', opacity: 1 },
      ], { duration: time * 1000, easing: 'ease-out' });
      return;
    }
    node.classList.add('is-shown');
  }

  captionLine(text, cue, index, { immediate = false } = {}) {
    const layout = this.captionLayout(cue);
    const node = document.createElement('div');
    node.className = 'memory-line';
    node.dataset.slot = String(cue.slot);
    node.dataset.key = cue.key || '';
    node.style.setProperty('--mt-left', `${layout.left.toFixed(3)}%`);
    node.style.setProperty('--mt-top', `${layout.top.toFixed(3)}%`);
    node.style.setProperty('--mt-size', String(layout.fontSize));
    node.style.setProperty('--mt-width', `${(layout.width / 1280 * 100).toFixed(3)}%`);
    node.style.textAlign = layout.textAlign;
    // 记下剧本原位，避让时每次都从原位重排——镜头移动后不能沿用上一次移动
    // 过的 left/right，否则字会锁在错的一边。
    node.dataset.mtHome = layout.message ? 'message' : layout.textAlign === 'right' ? 'right' : 'left';
    node.dataset.mtLeft = node.style.getPropertyValue('--mt-left');
    node.dataset.mtWidth = node.style.getPropertyValue('--mt-width');
    node.dataset.mtAlign = layout.textAlign;
    // 剧本没给坐标且角色在左边：改贴右边缘排，文字向左长，避免压在立绘上。
    if (!layout.authored && layout.rightSide) {
      node.style.left = 'auto';
      node.style.right = '5.5%';
      node.style.setProperty('--mt-width', '44%');
      node.dataset.mtHome = 'right';
      node.dataset.mtRight = '5.5%';
      node.dataset.mtWidth = '44%';
    }
    node.dataset.mtAdjusted = '';
    if (layout.message) node.classList.add('is-message');
    if (cue.background?.active && Array.isArray(cue.background.color)) {
      node.classList.add('has-bg');
      node.style.setProperty('--mt-bg', rgba(cue.background.color, 0.94));
      node.style.setProperty('--mt-bg-op', immediate ? '0.72' : '0');
      if (!immediate) requestAnimationFrame(() => node.style.setProperty('--mt-bg-op', '0.72'));
    }
    if (cue.bold) node.classList.add('is-bold');
    const effective = this.sceneCaptionText(this.currentCaptionBeat, cue.line) || text;
    appendCaptionText(node, effective);
    this.decorateCaption(node, cue, immediate);
    node.style.setProperty('--line', index);
    return node;
  }

  repaintSceneCaptions() {
    const entries = [...this.captionSlots.values()];
    this.clearCaptionTimers();
    this.nodes.text?.replaceChildren();
    this.captionSlots.clear();
    for (const entry of entries) {
      this.currentCaptionBeat = entry.beat;
      this.applySceneCaption(entry.cue, entry.beat, { immediate: true });
    }
    this.nodes.caption?.classList.toggle('is-in', this.captionSlots.size > 0);
    this.relaxSceneCaptionOverlap();
  }

  /**
   * 剧本里的字幕是按「每行一个槽位」绝对定位的，游戏按 720 高设计；窗口比
   * 例一变，相邻两行就可能压在一起（中文换行更宽更高），或者正好落在她身上。
   * 这里按实际渲染盒做两件事：
   *  - 横向：先回到剧本原位；只有字真的压到「她本人」那一列时才收窄（优先），
   *    收窄到连一行都放不下才换到另一侧。避让用的是以脸为中心的列，而不是
   *    整只模型的包围盒——花、翅膀、武器会把包围盒撑满整屏，照它避让会把整块
   *    字推到另一边、直接盖在她身上。
   *  - 纵向：后面的行整体下移，保证行与行之间至少留 6px。
   */
  relaxSceneCaptionOverlap() {
    if (!this.root.classList.contains('is-scene-text')) return;
    // 整个字幕块里的行都算（包含日文/译文两个容器），别只看 #mtText。
    const nodes = [...(this.nodes.caption?.querySelectorAll('.memory-line') || [])];
    if (!nodes.length) return;
    const containerWidth = Math.max(1, this.nodes.caption?.clientWidth || window.innerWidth || 1);
    const margin = Math.max(16, containerWidth * 0.02);
    this.restoreSceneCaptionOrigins(nodes);

    const fit = this.visibleActor?.()?.lastFit;
    let box = fit?.personScreenBounds || fit?.screenBounds;
    if (box && box.width > 0) {
      // 没有脸部包围盒时退回整只模型：花/翅膀可能把盒子撑满整屏，按它避让
      // 会把字挤得没法读，所以最多按屏幕中间 46% 认作"她"。
      if (box.width > containerWidth * 0.46) {
        const center = box.x + box.width * 0.5;
        box = {
          x: center - containerWidth * 0.23,
          y: box.y,
          width: containerWidth * 0.46,
          height: box.height,
        };
      }
      const boxLeft = box.x;
      const boxRight = box.x + box.width;
      const minSide = containerWidth * 0.24;
      const maxSide = containerWidth * 0.6;
      for (const node of nodes) {
        if (node.classList.contains('is-message')) continue;
        const home = node.dataset.mtHome === 'right' ? 'right' : 'left';
        const rect = node.getBoundingClientRect();
        const vertical = rect.bottom > box.y + 8 && rect.top < box.y + box.height - 8;
        if (!vertical) continue;
        const inside = rect.right > boxLeft - margin && rect.left < boxRight + margin;
        if (!inside) continue;
        const leftRoom = boxLeft - margin - rect.left;
        const rightRoom = rect.right - boxRight - margin;
        const flipLeftRoom = boxLeft - 2 * margin;
        const flipRightRoom = containerWidth - boxRight - 2 * margin;
        let side = home;
        let cap = home === 'left' ? leftRoom : rightRoom;
        if (cap < minSide) {
          const other = home === 'left' ? flipRightRoom : flipLeftRoom;
          if (other > cap) {
            side = home === 'left' ? 'right' : 'left';
            cap = other;
          }
        }
        cap = Math.max(140, Math.min(Math.floor(cap), maxSide));
        if (side === home) {
          // 留在剧本这一侧：只收窄，别动她的锚点和对齐。
          node.style.maxWidth = `${cap}px`;
        } else if (side === 'left') {
          node.style.left = `${Math.round(margin)}px`;
          node.style.right = 'auto';
          node.style.textAlign = 'left';
          node.style.maxWidth = `${cap}px`;
        } else {
          node.style.left = 'auto';
          node.style.right = `${Math.round(margin)}px`;
          node.style.textAlign = 'right';
          node.style.maxWidth = `${cap}px`;
        }
        node.dataset.mtAdjusted = side;
      }
    }

    for (const node of nodes) node.style.setProperty('--mt-shift', '0px');
    const items = nodes
      .filter((node) => !node.classList.contains('is-message'))
      .map((node) => ({ node, rect: node.getBoundingClientRect() }))
      .sort((a, b) => a.rect.top - b.rect.top);
    let bottom = -Infinity;
    let shifted = 0;
    for (const item of items) {
      const overlap = bottom + 6 - item.rect.top;
      if (overlap > 0) {
        item.node.style.setProperty('--mt-shift', `${Math.round(overlap)}px`);
        bottom = item.rect.bottom + overlap;
        shifted += 1;
      } else {
        bottom = item.rect.bottom;
      }
    }
    if (shifted) this.root.dataset.captionRelaxed = String(shifted);
    else delete this.root.dataset.captionRelaxed;
  }

  /** 把每一行恢复到剧本给的原位（left/top/width/对齐），再做避让。 */
  restoreSceneCaptionOrigins(nodes) {
    for (const node of nodes) {
      if (node.classList.contains('is-message')) continue;
      const home = node.dataset.mtHome === 'right' ? 'right' : 'left';
      node.style.removeProperty('max-width');
      node.style.setProperty('--mt-shift', '0px');
      if (node.dataset.mtWidth) node.style.setProperty('--mt-width', node.dataset.mtWidth);
      if (home === 'right') {
        node.style.left = 'auto';
        node.style.right = node.dataset.mtRight || '5.5%';
        node.style.textAlign = 'right';
      } else if (node.dataset.mtLeft) {
        node.style.left = node.dataset.mtLeft;
        node.style.right = 'auto';
        node.style.textAlign = node.dataset.mtAlign || 'left';
      } else {
        node.style.removeProperty('left');
        node.style.right = 'auto';
        node.style.textAlign = node.dataset.mtAlign || 'left';
      }
      node.dataset.mtAdjusted = '';
    }
  }

  /** 一帧内合并多次重排请求（模型 fit、字幕入场、镜头补间都会来). */
  scheduleCaptionRelax() {
    if (this.captionRelaxPending) return;
    this.captionRelaxPending = requestAnimationFrame(() => {
      this.captionRelaxPending = 0;
      this.relaxSceneCaptionOverlap();
    });
  }

  clearSceneCaptions() {
    this.clearCaptionTimers();
    clearTimeout(this.captionRelaxTimer);
    if (this.captionRelaxPending) {
      cancelAnimationFrame(this.captionRelaxPending);
      this.captionRelaxPending = 0;
    }
    this.captionSlots.clear();
    this.nodes.text?.replaceChildren();
    this.nodes.caption?.classList.remove('is-in');
  }

  applySceneCaption(cue, beat, { immediate = false } = {}) {
    const key = String(cue.slot);
    const old = this.captionSlots.get(key);
    if (old) {
      old.node.remove();
      this.captionSlots.delete(key);
    }
    if (!cue.off && beat) {
      this.currentCaptionBeat = beat;
      const text = this.sceneCaptionText(beat, cue.line);
      if (text.trim()) {
        const node = this.captionLine(text, cue, cue.line, { immediate });
        this.captionSlots.set(key, { node, cue, beat, line: cue.line, key: cue.key });
        this.nodes.text?.append(node);
      }
    }
    this.nodes.caption?.classList.toggle('is-in', this.captionSlots.size > 0);
    this.nodes.nextHint?.classList.toggle('is-on', this.captionSlots.size > 0);
    // 不管是不是 immediate 都要避让：入场上浮动画会让第一行暂时偏低，
    // 所以下一帧量一次、180ms 后再量一次（等动画落位），两次都只重排不变文案。
    this.captionRelaxFrame ||= requestAnimationFrame(() => {
      this.captionRelaxFrame = 0;
      this.relaxSceneCaptionOverlap();
      clearTimeout(this.captionRelaxTimer);
      this.captionRelaxTimer = setTimeout(() => {
        if (this.captionSlots.size) this.relaxSceneCaptionOverlap();
      }, 180);
    });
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
    // 镜头是 720ms 补间，字幕落位时角色还没走到位；等它停稳再量一次横向避让。
    this.captionTimer(() => this.relaxSceneCaptionOverlap(), 900);
  }

  get sceneTimeline() {
    const timeline = this.chapter?.timeline;
    return timeline?.version >= 1 && timeline.pages?.length ? timeline : null;
  }

  get timeline() {
    return this.sceneTimeline?.pages || null;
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
    const node = this.nodes.fade;
    node?.classList.remove('covers-captions');
    if (node) node.style.opacity = '';
  }

  playSceneFade(cue, previous) {
    const node = this.nodes.fade;
    if (!node) return;
    const type = Number(cue?.type) || 0;
    const time = Math.max(0, Number(cue?.time) || 0);
    if (!type) {
      this.clearSceneFade();
      if (previous?.opacity > 0) {
        this.sceneFade = node.animate([{ opacity: previous.opacity }, { opacity: 0 }], {
          duration: 450, easing: 'ease-out',
        });
      }
      return;
    }
    const inMessage = Boolean(cue?.inMessage);
    const isBlack = type === FADE.BLACK_IN || type === FADE.BLACK_OUT;
    const isIn = type === FADE.WHITE_IN || type === FADE.BLACK_IN;
    const isOut = type === FADE.WHITE_OUT || type === FADE.BLACK_OUT;
    node.style.background = isBlack ? '#0d0a09' : type === FADE.CROSS ? '#efe9df' : '#fffdf8';
    node.classList.toggle('covers-captions', inMessage);
    if (this.reducedMotion) {
      node.style.opacity = isOut ? '1' : '0';
      this.sceneFadeCue = isOut ? { inMessage } : null;
      return;
    }
    const from = previous ? previous.opacity : (isIn ? 1 : 0);
    if (type === FADE.CROSS) {
      this.sceneFade = node.animate([
        { opacity: from },
        { opacity: 0.78, offset: 0.45 },
        { opacity: 0 },
      ], { duration: Math.max(320, time * 1000), easing: 'ease-in-out' });
      this.sceneFadeCue = null;
      return;
    }
    const to = isOut ? 1 : 0;
    this.sceneFade = node.animate([{ opacity: from }, { opacity: to }], {
      duration: Math.max(180, time * 1000), easing: 'ease-in-out', fill: to ? 'forwards' : 'none',
    });
    this.sceneFadeCue = to ? { inMessage } : null;
  }

  setActorVisible(visible) {
    this.root.classList.toggle('is-actor-hidden', !visible);
  }

  setMood(type) {
    const mood = {
      2000: 'happy',
      3000: 'sad',
      4000: 'bloom',
      5000: 'bright',
    }[Number(type)] || '';
    for (const name of ['happy', 'sad', 'bloom', 'bright']) {
      this.root.classList.toggle(`mood-${name}`, name === mood);
    }
  }

  resetCharFx() {
    this.charFx = { whiteOut: 0, color: null, mask: 0 };
    this.paintActorFx();
  }

  applyActorFx(entry) {
    if (entry?.whiteOut?.active) this.charFx.whiteOut = clamp01(entry.whiteOut.ratio);
    else if (entry?.whiteOut) this.charFx.whiteOut = clamp01(entry.whiteOut.ratio);
    if (entry?.colorActive && Array.isArray(entry.color)) this.charFx.color = entry.color;
    if (entry?.alphaMask?.type) this.charFx.mask = Number(entry.alphaMask.type) || 0;
    if (entry?.effect?.type) {
      // Character colour flash / fade uses the same scenario effect enum.
      if (entry.effect.type === EFFECT.CHANGE_COLOR && Array.isArray(entry.effect.after)) {
        this.charFx.color = entry.effect.after;
      }
    }
    this.paintActorFx();
  }

  paintActorFx() {
    const host = this.nodes.host;
    if (!host) return;
    const white = this.charFx.whiteOut;
    const parts = [`brightness(${(1 + white * 2.4).toFixed(3)})`, `saturate(${Math.max(0, 1 - white * 0.9).toFixed(3)})`];
    const color = this.charFx.color;
    if (Array.isArray(color) && color.length >= 3) {
      const [r, g, b] = color;
      const max = Math.max(r, g, b, 0.001);
      const hue = (Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180 / Math.PI + 360) % 360;
      const saturation = ((max - Math.min(r, g, b)) / max) * 100;
      if (saturation > 4) parts.push(`sepia(${Math.min(0.55, saturation / 160).toFixed(3)})`, `hue-rotate(${(hue - 40).toFixed(1)}deg)`);
    }
    host.style.filter = parts.join(' ');
    const mask = Number(this.charFx.mask) || 0;
    let maskImage = '';
    if (mask === 1) maskImage = 'linear-gradient(to right, #000 58%, rgba(0,0,0,.35) 82%, transparent 100%)';
    else if (mask === 2) maskImage = 'linear-gradient(to left, #000 58%, rgba(0,0,0,.35) 82%, transparent 100%)';
    else if (mask >= 3) maskImage = 'linear-gradient(to right, transparent 0%, #000 16%, #000 84%, transparent 100%)';
    if (maskImage) {
      host.style.maskImage = maskImage;
      host.style.webkitMaskImage = maskImage;
    } else {
      host.style.maskImage = '';
      host.style.webkitMaskImage = '';
    }
  }

  lightDialogueCut() {
    this.clearSceneFade();
    if (this.reducedMotion) return;
    const node = this.nodes.fade;
    if (!node) return;
    node.style.background = '#fffdf8';
    this.sceneFade = node.animate([{ opacity: 0.2 }, { opacity: 0 }], {
      duration: 520, easing: 'ease-out',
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
    this.resetCharFx();
    this.setActorVisible(true);
    this.setMood(0);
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

  applySceneCues(page, { reconstruct = false, beat = null, seeking = false } = {}) {
    const at = (seconds, apply) => reconstruct ? apply() : this.atSceneTime(seconds, apply);
    const applyShot = (change, time = 0, channels = null) => {
      this.sceneShot = { ...this.sceneShot, ...change };
      if (reconstruct) return;
      this.applyCaptionSide(this.sceneShot.name || '', this.sceneShot.position);
      this.visibleActor()?.setMemoryView(this.sceneShot.name, this.sceneShot, this.reducedMotion ? 0 : time, channels);
    };
    const fadeTime = Number(page.fade?.time) > 0 ? Number(page.fade.time) * 1000 : 0;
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
        if (channels.length || name) applyShot(shot, Math.max(720, fadeTime), channels);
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
      if (entry.visible === false) events.push([0, () => this.setActorVisible(false)]);
      else if (entry.visible === true) events.push([0, () => this.setActorVisible(true)]);
      if (entry.colorActive || entry.whiteOut?.active || entry.alphaMask?.type || entry.effect || entry.live2dEffect) {
        events.push([0, () => this.applyActorFx(entry)]);
      }
      if (entry.parts || entry.partsOff?.length) {
        events.push([0, () => this.visibleActor()?.setMemoryParts?.(entry.partsOff || [])]);
      }
      for (const emotion of entry.emotions || []) {
        events.push([emotion.start, () => {
          this.sceneEmotion = emotion;
          if (!reconstruct) this.visibleActor()?.setExpressionFlags(emotion.flags, this.reducedMotion ? 0 : emotion.blend);
        }]);
        cueTime = Math.max(cueTime, emotion.start);
      }
    }

    for (const prefab of page.prefabs || []) {
      events.push([0, () => this.particles?.setPrefab(prefab)]);
    }

    const pageMotion = page.animation
      ? { type: Number(page.animation.type) || 0, start: Number(page.animation.start) || 0, blend: Number(page.animation.blend) || 0, wait: Boolean(page.animation.wait) }
      : null;
    const actorMotion = (page.actors || [])
      .map((actor) => Number(actor.animation) || 0)
      .find(Boolean);
    const motion = (pageMotion && pageMotion.type !== 1000)
      ? pageMotion
      : (actorMotion ? { type: actorMotion, start: 0, blend: 0, wait: false } : pageMotion);
    if (motion && !reconstruct) {
      events.push([motion.start || 0, () => {
        this.sceneMotion = motion;
        this.sceneMotionPage = this.scenePage;
        this.setMood(motion.type);
        void this.visibleActor()?.playMemoryCue(motion);
      }]);
      if (motion.wait || motion.type === 10000) {
        const recordedTime = motion.type === 10000 && this.character?.motionProfile?.memory?.animationEvents
          ?.find((event) => event.type === motion.type)?.time;
        cueTime = Math.max(cueTime, (motion.start || 0) + Math.max(motion.blend || 0, recordedTime || 0));
      }
    }

    if (!reconstruct && !seeking) {
      for (const cue of page.captions || []) {
        const start = Math.max(0, Number(cue.effect?.start) || 0);
        if (cue.off) {
          events.push([start, () => this.applySceneCaption(cue, beat, { immediate: false })]);
        } else {
          events.push([start, () => this.applySceneCaption(cue, beat)]);
          cueTime = Math.max(cueTime, start + (Number(cue.effect?.time) || 0) + (Number(cue.effect?.wait) || 0));
        }
      }
    }

    events.sort(([a], [b]) => a - b).forEach(([start, apply]) => at(start, apply));
    if (!reconstruct && !seeking) {
      if (page.bgm) at(page.bgm.start || 0, () => this.applyBgmCue(page.bgm));
      if (page.se) at(page.se.start || 0, () => this.playSe(page.se));
    }
    return Math.max(cueTime, Number(page.fade?.time) || 0);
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
    const beatIndex = this.chapter.beats.findIndex((entry) => entry.sourcePage === pageIndex);
    const dialogue = beatIndex >= 0;
    const beat = dialogue ? this.chapter.beats[beatIndex] : null;
    this.clearSceneCaptions();
    const cueTime = this.applySceneCues(page, { beat, seeking });
    if (!seeking) {
      this.playSceneFade(page.fade, previousFade);
      if (!page.fade && page.captions?.length) this.lightDialogueCut();
    }
    let seconds = Math.max(page.wait || 0, cueTime);
    if (dialogue) {
      this.index = beatIndex;
      this.renderBeat({ voice: false, immediate: true, captionManaged: true });
    }
    if (seeking) {
      for (const cue of page.captions || []) this.applySceneCaption(cue, beat, { immediate: true });
    }
    if (dialogue && !(seconds > 0)) seconds = this.fallbackDelay(beat) / 1000;
    if (!seeking && !(seconds > 0)) seconds = 1.1;
    this.waitForAdvance(beat, seconds * 1000, () => this.playScenePage(pageIndex + 1), {
      manual: page.waitTap, force: !dialogue,
    });
  }

  seekSceneBeat(index) {
    const target = this.chapter.beats[index].sourcePage;
    if (!Number.isInteger(target) || !this.timeline[target]) return;
    this.stopVoice();
    this.resetScene();
    const entryRef = this.bgmRef(this.sceneTimeline?.bgm || 'MemoryBgm');
    let bgmCue = entryRef?.src ? { src: entryRef.src } : null;
    for (const page of this.timeline.slice(0, target)) {
      this.applySceneCues(page, { reconstruct: true });
      if (page.bgm?.src) bgmCue = page.bgm;
    }
    if (bgmCue?.src) this.bgm.play(bgmCue.src, { from: 1, to: 1, time: 0.4, loop: true });
    else this.restartBgm();
    this.applyCaptionSide(this.sceneShot.name || '', this.sceneShot.position);
    const actor = this.visibleActor();
    if (actor) void actor.settleMemory();
    this.syncSceneActor({ resumeMotion: false });
    this.playScenePage(target, { seeking: true });
  }

  bgmRef(name) {
    if (!name) return null;
    const ref = this.audioMap.bgm?.[name];
    if (ref?.src) return ref;
    // Character songs are derived from the name, so they work even when the
    // audio map has not finished loading.
    const song = /^(CHR_\d{6})_SONG_(JP|US)$/.exec(name);
    if (song) {
      return {
        src: `/assets/memento/songs/${song[2] === 'US' ? 'en' : 'ja'}/${song[1]}.ogg`,
        type: 'song',
      };
    }
    const numeric = /^BGM_(\d{3})$/.exec(name);
    if (numeric) {
      return { src: `/assets/memento/memory/bgm/BGM_${numeric[1]}.ogg`, type: 'bgm' };
    }
    // Keep the game's BgmType mapping available before audio-map.json loads.
    const builtin = {
      MemoryBgm: 11, Dark: 12, Bright: 13,
      MemoryFun: 20, MemorySad: 21, MemoryFunSparse: 22,
    }[name];
    if (builtin) return { src: `/assets/memento/memory/bgm/BGM_${String(builtin).padStart(3, '0')}.ogg`, type: 'bgm' };
    return null;
  }

  startBgm() {
    const name = this.sceneTimeline?.bgm || this.chapter?.bgm || 'MemoryBgm';
    const ref = this.bgmRef(name) || this.bgmRef('MemoryBgm');
    if (!ref?.src) return;
    this.lastBgm = name;
    this.bgm.play(ref.src, { from: 0, to: 1, time: 1.6, loop: true });
  }

  restartBgm() {
    this.bgm.stop(0.2);
    this.startBgm();
  }

  applyBgmCue(cue) {
    if (!cue) return;
    const src = cue.src || this.bgmRef(cue.name)?.src;
    if (!src) {
      if (cue.stop) this.bgm.stop(cue.time || 1);
      return;
    }
    this.lastBgm = cue.name || this.lastBgm;
    this.bgm.play(src, {
      from: cue.from,
      to: cue.to,
      delay: cue.delay || 0,
      time: cue.time || 0.6,
      start: cue.start || 0,
      stop: Boolean(cue.stop),
      loop: true,
    });
  }

  playSe(cue) {
    if (!cue?.src) return;
    try {
      const audio = new Audio(cue.src);
      audio.volume = clamp01((Number(cue.volume) >= 0 ? Number(cue.volume) : 1) * (this.getVolume() || 0.8));
      audio.play().catch(() => {});
      audio.addEventListener('ended', () => {
        audio.removeAttribute('src');
        audio.load();
      }, { once: true });
    } catch { /* audio element blocked */ }
  }

  voiceUrl(beat) {
    if (!beat?.voice) return '';
    // 回忆语音：日配在 voice/，英配在 voice_us/，文件名与目录结构一致。
    const relative = String(beat.voice).replace(/^\.\//, '');
    const wantsUs = String(this.getVoiceLang?.() || 'jp') === 'us';
    const target = wantsUs ? relative.replace(/^voice\//, 'voice_us/') : relative;
    return `/assets/memento/memory/${target}`;
  }

  /** 切换配音时清掉预加载缓存，下一句立刻按新语种取文件。 */
  setVoiceLanguage() {
    for (const [, audio] of this.voiceCache) {
      try { audio.removeAttribute('src'); audio.load(); } catch { /* noop */ }
    }
    this.voiceCache.clear();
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
    this.clearSceneCaptions();
    clearTimeout(this.idleTimer);
    this.root.classList.remove('is-idle');
    if (!skipped) this.onProgress({ done: true });
    this.particles?.stop();
    const endCue = this.timeline?.slice((this.chapter.beats.at(-1)?.sourcePage ?? 0) + 1).find((page) => page.bgm)?.bgm;
    if (endCue) this.applyBgmCue(endCue);
    else this.bgm.stop(2.4);
    this.playSceneFade({ type: FADE.WHITE_OUT, time: 1.5, inMessage: false });
    const token = this.openToken;
    const actor = this.visibleActor();
    if (!actor || this.reducedMotion) {
      this.showEnd();
      return;
    }
    this.root.classList.add('is-finishing');
    const duration = await actor.finishMemory();
    if (token !== this.openToken || !this.root.classList.contains('is-finishing')) return;
    if (duration > 0) this.endingTimer = setTimeout(() => this.showEnd(), Math.min(duration, 2400));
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
      const entering = this.visibleActor()?.enterMemory({ scripted: false });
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
    this.clearSceneCaptions();
    this.bgm.stop(0.5);
    this.particles?.stop(true);
    this.resetCharFx();
    clearTimeout(this.endingTimer);
    clearTimeout(this.idleTimer);
    this.root.classList.add('is-out');
    this.nodes.intro?.classList.remove('is-on');
    if (this.nodes.intro) this.nodes.intro.hidden = true;
    this.root.classList.remove('is-in', 'is-idle', 'is-finishing', 'is-scene-text', 'is-actor-hidden');
    this.setActorVisible(true);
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
