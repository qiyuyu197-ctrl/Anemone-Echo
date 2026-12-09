/**
 * Anemone Echo Live2D actor
 * Adapted from LUCKY KOI's pet actor: complete-character fit, authored motions,
 * gaze / blink / lip-sync overlay, expression presets and memory close-ups.
 */
import { clamp } from './util.js';

const RUNTIME_SCRIPTS = [
  '/assets/memento/vendor/pixi.min.js',
  '/assets/memento/vendor/live2dcubismcore.min.js',
  '/assets/memento/vendor/live2d-engine.min.js',
];

const MODEL_SCALE_MIN = 0.55;
const MODEL_SCALE_MAX = 2.4;

// Cubism motion cross-fade lengths, in seconds. The game's motion files are
// authored with FadeInTime / FadeOutTime = 0, which makes every transition snap
// from one pose to the next. The game itself blends its MyPage loops over a
// couple of seconds, so we override the cached motion instances with these.
// Cubism motion cross-fade lengths, in seconds. The game authors these on the
// model (model3.json FileReferences.Motions[group][0].FadeInTime) but the motion
// files themselves carry FadeInTime 0, which makes every transition snap. These
// are the fallbacks used when the model does not carry an authored value.
const FADE = Object.freeze({
  home: [0.55, 0.55],
  action: [0.7, 0.7],
  face: [0.12, 0.5],
  talk: [0.3, 0.5],
  memory: [0.5, 0.5],
  monologue: [0.3, 0.3],
  effect: [0.2, 0.2],
  homeLayer: [0.25, 0.25],
});

// Drawables that are atmosphere/effects rather than her body. They are excluded
// from the framing bounds, otherwise a wide effect shape (ring, sprites) would
// shrink the character in the fit.
const EFFECT_DRAWABLE = /^(?:ef(?:[_\d]|$)|effect(?:[_\d]|$)|skill(?:[_\d]|$)|ring(?:[_\d]|$)|light(?:[_\d]|$)|bg(?:[_\d]|$)|background(?:[_\d]|$)|backdrop(?:[_\d]|$)|flower(?:[_\d]|$)|kumo|moya|stage(?:[_\d]|$)|ground(?:[_\d]|$))/i;

/**
 * 主页立绘的视觉重心修正（占画宽的比例，负值 = 往左）。
 *
 * 为什么需要它：构图用的包围盒是"几何"范围，而人的眼睛看的是"她本人"的重心。
 * 很多角色带长头发、翅膀、拖尾裙摆，包围盒被这些往一侧拉得很宽，几何中心就
 * 落在人物躯干之外——实测某个角色截图中人物像素重心在 68%，而画布中心是 50%，
 * 看起来就是"偏右"。这里按视觉重心把整体往左带回来。
 *
 * 取 0.055 是实测值：排除背景后重心仍偏右约 5~6% 画宽，收掉之后站姿基本居中；
 * 不同角色发型差别很大，用户仍可在设置里用「Live2D 大小 / 拖动」再微调。
 */
const STAGE_VISUAL_NUDGE = 0.055;

// Head/face drawables used as the "person column" for memory caption layout.
// Models name the eyes/face very differently ("face", "kao", "eyewhite_L",
// "eye_white_L", "eyeball_L"...), so accept all of those; hair and head
// silhouettes are deliberately excluded because they are much wider than she
// actually is and would make the captions wrap for no reason.
const FACE_DRAWABLE = /^(?:face|kao|eyewhite_[lr]|eye_white_[lr]|eyeballb?_[lr])$/i;

const HOME_LOOP_ORDER = ['HomeIdle', 'Loop2', 'Loop3', 'Loop4'];

let runtimePromise = null;

function loadScript(src, timeoutMs = 16000) {
  return new Promise((resolve, reject) => {
    const absolute = new URL(src, location.href).href;
    const existing = [...document.scripts].find((script) => script.src === absolute);
    if (existing?.dataset.loaded === '1') return resolve();
    const script = existing || document.createElement('script');
    let timer = 0;
    const clean = () => {
      clearTimeout(timer);
      script.removeEventListener('load', onLoad);
      script.removeEventListener('error', onError);
    };
    const onLoad = () => {
      clean();
      script.dataset.loaded = '1';
      resolve();
    };
    const onError = () => {
      clean();
      reject(new Error(`Live2D runtime failed: ${src}`));
    };
    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });
    timer = setTimeout(onError, timeoutMs);
    if (!existing) {
      script.src = src;
      script.async = true;
      document.head.append(script);
    }
  });
}

export async function ensureLive2DRuntime() {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    for (const src of RUNTIME_SCRIPTS) await loadScript(src);
    if (!window.Live2DCubismCore) throw new Error('Live2D Cubism Core 未加载');
    if (!window.PIXI?.live2d?.Live2DModel) throw new Error('PIXI Live2D runtime 未加载');
    if (!window.__anemoneLive2DRegistered) {
      window.PIXI.extensions.add(window.PIXI.live2d.Live2DPlugin);
      window.__anemoneLive2DRegistered = true;
    }
    window.PIXI.live2d.configureCubismSDK?.({ memorySizeMB: 64 });
  })().catch((error) => {
    runtimePromise = null;
    throw error;
  });
  return runtimePromise;
}

function motionDuration(model, group, fallback = 1) {
  const data = model?.internalModel?.motionManager?.motionGroups?.[group]?.[0]?._motionData;
  const duration = Number(data?.duration);
  return Number.isFinite(duration) && duration > 0 ? duration : fallback;
}

export const FACE_MOTIONS = Object.freeze([
  'FaceSmile',
  'FaceGlad',
  'FaceSurprise',
  'FaceSad',
  'FaceAngry',
  'FaceBlushing',
  'FaceEyeClose',
  'FaceEyeGrin',
  'FaceTears',
  'FaceTearDrop',
  'FaceLookLeft',
  'FaceLookRight',
  'FaceLookUp',
  'FaceLookDown',
  'FaceUnique1',
  'FaceUnique2',
]);

const FLAG_TO_MOOD = [
  [1, 'smile'],
  [2, 'glad'],
  [4, 'sad'],
  [8, 'angry'],
  [16, 'surprise'],
  [32, 'blush'],
  [64, 'tears'],
  [128, 'close'],
  [256, 'grin'],
  [512, 'unique'],
];

export function expressionLabel(group) {
  return {
    FaceSmile: '微笑',
    FaceGlad: '喜悦',
    FaceSurprise: '惊讶',
    FaceSad: '悲伤',
    FaceAngry: '愠怒',
    FaceBlushing: '脸红',
    FaceEyeClose: '闭眼',
    FaceEyeGrin: '眯眼',
    FaceTears: '泪光',
    FaceTearDrop: '落泪',
    FaceLookLeft: '左顾',
    FaceLookRight: '右盼',
    FaceLookUp: '仰视',
    FaceLookDown: '低眸',
    FaceUnique1: '特别 I',
    FaceUnique2: '特别 II',
  }[group] || group.replace(/^Face/, '');
}

export class Live2DActor {
  constructor(host, { onStatus = () => {}, maxFPS = 60, resolution = 1.5, hideBackdrop = true } = {}) {
    this.host = host;
    this.onStatus = onStatus;
    this.maxFPS = maxFPS;
    this.resolution = resolution;
    // 模型里烤着的 MyPage 背景：舞台默认藏掉；桌宠可以让用户选择显示。
    this.hideBackdrop = hideBackdrop !== false;
    this.showBackdrop = !this.hideBackdrop;
    this.app = null;
    this.model = null;
    this.character = null;
    this.loadToken = 0;
    this.active = true;
    this.ready = false;
    this.displayScale = 1;
    this.displayScaleTarget = 1;
    this.scaleAnim = null;
    // 壁纸模式：把整张场景画布顶到视口大小（见 setCoverViewport）。
    this.coverViewport = false;
    this.focus = { zoom: 1, x: 0, y: 0 };
    this.focusFrame = 0;
    this.layoutMode = 'myPage';
    // 'game' = MementoMori's own MyPage camera (see fit()); 'fit' = the pet's
    // bounds-hugging close-up.
    this.frameMode = 'game';
    this.frameAnchorX = 0.5;
    // null = responsive default (narrow windows may bleed a little more so
    // wide silhouettes still read at a decent size).
    this.frameBleed = null;
    this.lastFit = null;
    this.resizeObserver = null;
    this.resizeFrame = 0;
    this.homeGroup = '';
    this.homeLoops = [];
    this.currentMotionGroup = '';
    this.currentMotionIndex = -1;
    this.phase = 'idle';
    this.memoryMode = false;
    this.monologueMode = false;
    this.expressionMood = '';
    this.expressionFlags = 0;
    this.expressionMix = null;
    this.memoryFraming = null;
    this.motionTimer = 0;
    this.motionEpoch = 0;
    this.motionRequest = 0;
    this.layerEpoch = 0;
    this.paramCore = null;
    this.paramIndices = new Map();
    this.lookBindings = [];
    this.pointer = { x: 0, y: 0, active: false };
    this.gaze = { x: 0, y: 0 };
    this.lastOverlayAt = performance.now();
    this.nextBlinkAt = performance.now() + 2400 + Math.random() * 2800;
    this.lastBlinkAt = 0;
    this.analyser = null;
    this.audioActive = false;
    this.audioContextRate = 48000;
    this.freq = null;
    this.wave = null;
    this.mouth = 0;
    this.mouthTarget = 0;
    this.mouthShape = 0;
    // 独白 / 抒情诗只摆姿态，不"念"台词：置位后所有口型参数都被压回 0。
    this.mouthMuted = false;
    this.mouthParams = [];
    // 角色脸部的模型坐标包围盒（fit() 里换算成屏幕上的"人"一列），
    // 字幕避让用它，而不是整只模型（花、武器、特效会把包围盒撑得很宽）。
    this.faceLocalBox = null;
    this.focusTracks = new Map();
    this.nextIdleActionAt = performance.now() + 9_000 + Math.random() * 9_000;
    // 静止降帧用：最近一次"有动静"的时刻（交互、动作、换装、表情…）。
    this.lastBusyAt = performance.now();
    this.idleFps = 50;
    this.coverFps = 0;
    /** 当前已生效的目标帧率 / 上次切换时刻（见 applyIdleFps 的迟滞说明）。 */
    this.fpsTarget = 0;
    this.fpsChangedAt = 0;
    /** 纯特效部件（EF_Front / EF_Weapon / EF_Back …）的稳定器状态，见 collectEffectParts。 */
    this.effectParts = [];
    this.effectCore = null;
    /**
     * 静止冻结：桌面壁纸层每帧都要和图标层重新合成，1920×1080 的透明画面
     * 一秒合成几十次，是整台机器上最不值的那份开销。所以长时间没人碰她时
     * 干脆把 ticker 停掉，屏幕停在最后一帧——桌面不需要再重绘任何东西。
     * 0 = 不冻结（普通窗口模式默认如此）。
     */
    this.freezeAfterMs = 0;
    this.frozenNow = false;
    this.freezeWatchdog = 0;
    /**
     * 外部状态探针：把"现在是不是在放歌"这类 live2d 自己看不到的信息接进来。
     * 放歌时口型要跟着动，绝不能因为"没人碰鼠标"就冻结。
     */
    this.playingProbe = null;
    /** 实测刷新率（Hz）：所有帧率都按它的整数分频来配，出帧才均匀。 */
    this.refreshHz = 0;
    this.appearAt = 0;
    this.presentedModel = null;
    this.frozenSince = 0;
    this.onFit = null;
    this.backdropCore = null;
    this.backdropIndices = [];
    this.backdropOriginals = null;
    this.backdropPartOriginals = null;
    this.backdropDrawableIds = new Set([
      'ef_back_main2',
      'ef_back_picture_frame_g_a',
      'ef_b_black',
    ]);
    this.onTap = null;
    /**
     * 动作交叉淡入淡出的"收尾"定时器（键 = 动作实例，见 scheduleFadeSettle）。
     *
     * MementoMori 的 MyPage 动作把背景装饰（落叶 / 树影 / 地面）的可见度绑在一对
     * 互相反向的锯齿波参数上：参数从 +30 扫到 −30，而部件只在参数靠近 0 时可见。
     * 引擎在**循环回到起点**时会用同一个淡入值再插值一次，那一小段正好穿过可见
     * 区间 —— 桌面上看到的就是背景整块闪一下（实测每 8 秒一次，主页和壁纸都有，
     * 与放歌、切动作都无关）。所以过渡结束之后把 fade 归零：循环接缝直接跳变，
     * 中途那些"可见"的中间值一帧都不会被画出来。
     */
    this.fadeSettleTimers = new WeakMap();
    /** 上一次真正下发的渲染尺寸（避免 fit() 每次都调 renderer.resize 把画布清空）。 */
    this.appliedSizeKey = '';
    this.contextLost = false;
    this._onContextLost = null;
    this._onContextRestored = null;
    this._onVisibility = null;
    this._tapStart = null;
    this._hostPointerDown = (event) => {
      // 只有左键才是"点她"的候选；右键会在 pointerdown 后不产生 click，
      // 若在这里记了起点，会把下一次左键点击误判成拖动。
      if (event.button !== 0) {
        this._tapStart = null;
        return;
      }
      this._tapStart = { x: event.clientX, y: event.clientY, at: performance.now() };
    };
    this._hostClick = (event) => {
      this.markBusy();
      if (event.target.closest?.('button, input, a')) return;
      // 按下之后挪过位置就是拖动 / 划动，不该当成"点她"。
      const start = this._tapStart;
      this._tapStart = null;
      if (start) {
        const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
        if (moved > 10) return;
        // 长按（>650ms）也当成拖动前的准备动作。
        if (performance.now() - start.at > 650) return;
      }
      this.onTap?.(event);
    };
    this._pointerMove = (event) => {
      // 鼠标静止时系统仍会零星发 pointermove：只有位移超过 3px 才算真的在动，
      // 否则静止降帧会被这些事件一直打断。
      const last = this._lastPointerAt;
      if (!last || Math.abs(event.clientX - last.x) > 3 || Math.abs(event.clientY - last.y) > 3) {
        this._lastPointerAt = { x: event.clientX, y: event.clientY };
        this.markBusy();
      }
      const rect = this.host.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      this.setPointer(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -(((event.clientY - rect.top) / rect.height) * 2 - 1),
        true,
      );
    };
    this._pointerLeave = () => this.setPointer(0, 0, false);
  }

  emit(kind, detail = '') {
    try { this.onStatus({ kind, detail }); } catch { /* UI gone */ }
  }

  async init() {
    if (this.app) return this.app;
    this.initPending ||= this.initRenderer().finally(() => { this.initPending = null; });
    return this.initPending;
  }

  async initRenderer() {
    await ensureLive2DRuntime();
    const PIXI = window.PIXI;
    const app = new PIXI.Application();
    await app.init({
      width: Math.max(1, this.host.clientWidth || 520),
      height: Math.max(1, this.host.clientHeight || 720),
      backgroundAlpha: 0,
      antialias: false,
      autoDensity: true,
      resolution: Math.min(this.resolution, window.devicePixelRatio || 1),
      preference: 'webgl',
      powerPreference: 'high-performance',
    });
    if (this.destroyed) {
      app.destroy(true, { children: true });
      return null;
    }
    if (!this.active) app.ticker.stop();
    /**
     * 帧率控制交给 Pixi 的 ticker，但**帧率必须取刷新率的整数分频**。
     *
     * 为什么不用自建 rAF 循环：绕过合成器的节拍后，透明全屏窗口在桌面层上
     * 拿不到正常的 present 节奏，反而会阻塞在交换链上（实测绘制掉到 20fps、
     * CPU 反升到 7%）。ticker 走的是 Chromium 自己的 vsync 节奏，稳得多。
     *
     * 为什么必须分频：Ticker 的 maxFPS 用 `currentTime - (delta % minElapsedMS)`
     * 做取模补偿，144Hz 屏上设 60 会算成 20.7/13.8ms 交替（平均 47fps、抖动 8ms），
     * 肉眼看就是一顿一顿。取 144.9 的整数分之一（72.45 / 48.3 / 29.0 …）才均匀。
     */
    app.ticker.maxFPS = this.paceFps(this.maxFPS);
    // 记下来：applyIdleFps 靠它判断"档位是否真的变了"，避免重复写 maxFPS。
    this.fpsTarget = app.ticker.maxFPS;
    this.fpsChangedAt = performance.now();
    this.renderEveryN = 1;
    app.canvas.className = 'anemone-live2d-canvas';
    app.canvas.setAttribute('aria-hidden', 'true');
    this.host.append(app.canvas);
    this.app = app;
    this.appliedSizeKey = '';
    this.attachContextGuards(app);
    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(this.host);
    this.host.addEventListener('pointerdown', this._hostPointerDown, { passive: true });
    this.host.addEventListener('pointermove', this._pointerMove, { passive: true });
    this.host.addEventListener('pointerleave', this._pointerLeave, { passive: true });
    this.host.addEventListener('click', this._hostClick);
    app.ticker.add(() => this.frameTick(performance.now()));
    // 先量刷新率，后面的帧率分频才有依据（异步，量完会自己纠正）。
    this.measureRefreshRate();
    this.fit();
    return app;
  }

  /**
   * 调整内部渲染分辨率（canvas 的 CSS 尺寸不变）。
   * 桌面壁纸层要和图标层一起合成，1920×1080 全分辨率重绘很贵；
   * 0.85 倍在柔和插画上看不出差别，但像素少了近三成。
   */
  setRenderScale(scale) {
    const app = this.app;
    if (!app?.renderer) return;
    const next = Math.max(0.6, Math.min(1, Number(scale) || 1));
    if (Math.abs((app.renderer.resolution || 1) - next) < 0.01) return;
    try {
      app.renderer.resolution = next;
      // 倍率变了，之前记下的尺寸键就失效了，下一次 fit() 必须真的重新下发尺寸。
      this.appliedSizeKey = '';
      this.fit();
    } catch { /* renderer 还没准备好 */ }
  }

  /**
   * WebGL 上下文丢失 / 恢复，以及窗口重新可见。
   *
   * 透明窗口挂在桌面层上时，显卡驱动重置（换分辨率、睡眠唤醒、显存回收）会让
   * 上下文短暂丢失：这段时间画布是一张空贴图，桌面会"闪"出底下的东西。
   * 这里接管默认行为，恢复后立刻按当前尺寸重画一帧，不等下一次 ticker 心跳。
   */
  attachContextGuards(app) {
    const canvas = app?.canvas;
    if (!canvas || typeof canvas.addEventListener !== 'function') return;
    this._onContextLost = (event) => {
      event.preventDefault();
      this.contextLost = true;
    };
    this._onContextRestored = () => {
      this.contextLost = false;
      this.appliedSizeKey = '';
      try { this.fit(); } catch { /* model may be gone */ }
      try { this.app?.render(); } catch { /* renderer not ready */ }
    };
    this._onVisibility = () => {
      if (document.hidden || this.contextLost) return;
      // 重新可见时 Chromium 可能已经丢掉了画布内容，补一帧。
      try { if (this.frozenNow) this.app?.render(); } catch { /* noop */ }
    };
    canvas.addEventListener('webglcontextlost', this._onContextLost, false);
    canvas.addEventListener('webglcontextrestored', this._onContextRestored, false);
    document.addEventListener('visibilitychange', this._onVisibility);
  }

  setActive(active) {
    this.active = Boolean(active);
    if (!this.app?.ticker) return;
    if (this.active) {
      // 从冻结里醒来：先解冻再启动，避免循环被重复启动。
      if (this.frozenNow) this.thaw();
      this.app.ticker.start();
      if (this.layersReady && !this.layerTimer) this.scheduleLayerRotation();
    } else {
      this.stopFreezeWatchdog();
      this.frozenNow = false;
      this.app.ticker.stop();
      clearTimeout(this.layerTimer);
      this.layerTimer = 0;
      if (!this.memoryMode && !this.monologueMode && !['idle', 'exit'].includes(this.phase)) {
        this.clearMotionTimer();
        void this.playHome({ force: true });
      }
    }
  }

  setHandlers({ onTap, onFit } = {}) {
    this.onTap = onTap || null;
    this.onFit = onFit || null;
  }

  emitFit() {
    if (!this.onFit || !this.lastFit) return;
    try { this.onFit(this.lastFit, this.character); } catch { /* host gone */ }
  }

  scheduleFit() {
    if (this.resizeFrame) cancelAnimationFrame(this.resizeFrame);
    this.resizeFrame = requestAnimationFrame(() => {
      this.resizeFrame = 0;
      this.fit();
    });
  }

  /**
   * 壁纸模式专用：让整张场景画布（模型里烤着的 MyPage 背景）至少盖满视口。
   * 「舞台缩放」是给窗口里看角色调的，缩到 86% 时画布只有 1673px 宽，
   * 1920 的桌面上两侧各空 117px —— 那就是「壁纸没铺满」的直接来源。
   */
  setCoverViewport(on) {
    const next = Boolean(on);
    if (this.coverViewport === next) return;
    this.coverViewport = next;
    this.fit();
  }

  setDisplayScale(value, { animate = true } = {}) {
    const numeric = Number(value);
    const target = clamp(Number.isFinite(numeric) ? numeric : 1, MODEL_SCALE_MIN, MODEL_SCALE_MAX);
    this.displayScaleTarget = target;
    if (!animate || !this.app || !this.model) {
      this.scaleAnim = null;
      this.displayScale = target;
      this.fit();
      return;
    }
    if (Math.abs(target - this.displayScale) < 0.002) return;
    this.scaleAnim = {
      from: this.displayScale,
      to: target,
      start: performance.now(),
      duration: 280,
    };
  }

  stepScale(now) {
    const anim = this.scaleAnim;
    if (!anim) return false;
    const t = Math.min(1, (now - anim.start) / anim.duration);
    const k = 1 - (1 - t) ** 3;
    this.displayScale = anim.from + (anim.to - anim.from) * k;
    if (t >= 1) {
      this.displayScale = anim.to;
      this.scaleAnim = null;
    }
    return true;
  }

  normalizeFocus({ zoom = 1, x = 0, y = 0, rotation = 0 } = {}) {
    const scripted = Boolean(this.memoryFraming);
    return {
      zoom: clamp(Number(zoom) || 1, scripted ? 0.5 : 0.8, scripted ? 3.5 : 1.8),
      x: clamp(Number(x) || 0, scripted ? -0.34 : -0.25, scripted ? 0.34 : 0.25),
      y: clamp(Number(y) || 0, -0.25, 0.3),
      rotation: Number(rotation) || 0,
    };
  }

  setFocus(target = {}) {
    if (this.focusFrame) cancelAnimationFrame(this.focusFrame);
    this.focusFrame = 0;
    this.focusTracks.clear();
    this.focus = this.normalizeFocus(target);
    this.fit();
  }

  setFocusSmooth(target = {}, duration = 700, { partial = false } = {}) {
    const to = this.normalizeFocus(target);
    if (!partial && (!(duration > 0) || matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      this.setFocus(target);
      return;
    }
    if (!partial) this.focusTracks.clear();
    const start = performance.now();
    const animate = duration > 0 && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const key of Object.keys(partial ? target : to)) {
      if (animate && this.focus[key] !== to[key]) {
        this.focusTracks.set(key, { from: this.focus[key] || 0, to: to[key], start, duration });
      } else {
        this.focusTracks.delete(key);
        this.focus[key] = to[key];
      }
    }
    if (!animate) this.fit();
    if (this.focusFrame || !this.focusTracks.size) return;
    const tick = (now) => {
      for (const [key, track] of this.focusTracks) {
        const t = clamp((now - track.start) / track.duration, 0, 1);
        this.focus[key] = track.to + (track.from - track.to) * (1 - t) ** 3;
        if (t === 1) this.focusTracks.delete(key);
      }
      this.fit();
      this.focusFrame = this.focusTracks.size ? requestAnimationFrame(tick) : 0;
    };
    this.focusFrame = requestAnimationFrame(tick);
  }

  setLayoutMode(mode) {
    this.layoutMode = mode === 'memory' ? 'memory' : 'myPage';
    this.fit();
  }

  /**
   * Home framing options. The stage sits the character slightly right of centre
   * so the name column on the left is not covered; the desktop pet is a
   * standalone transparent window and centres her instead.
   */
  setFraming({ anchorX, bleed, mode } = {}) {
    if (mode === 'game' || mode === 'fit') this.frameMode = mode;
    if (Number.isFinite(Number(anchorX))) this.frameAnchorX = clamp(Number(anchorX), 0.3, 0.7);
    if (Number.isFinite(Number(bleed))) this.frameBleed = clamp(Number(bleed), 0.9, 1.6);
    this.fit();
  }

  /**
   * 主页构图用的"她本人"范围。
   *
   * `bodyOnly` 只按名字排除 EF_/bg 这类图层，但很多角色把背景烤成了普通命名的
   * 部件（artmesh 之类），名字上看不出来。这种情况下 `bodyOnly` 的包围盒仍然
   * 包含背景，中心被带偏，人物看着就偏右。
   *
   * 这里优先用 hideBackdropDrawables() 已经认出来的 backdropIndices 精确剔除，
   * 只有在没有任何 backdrop 索引时才退回 bodyOnly——两边都不改变实际渲染，
   * 只影响构图用的包围盒。
   */
  bodyBoundsForFrame() {
    const core = this.model?.internalModel?.coreModel;
    if (!core?.getDrawableCount) return null;
    const skip = this.backdropIndices;
    if (!Array.isArray(skip) || !skip.length) return null;
    const skipSet = new Set(skip.map(Number));
    const total = Number(core.getDrawableCount()) || 0;
    if (!total) return null;
    const internal = this.model.internalModel;
    const pixelsPerUnit = Number(internal.pixelsPerUnit) || 1;
    const originX = Number(internal.originalWidth) / 2 || 0;
    const originY = Number(internal.originalHeight) / 2 || 0;
    const transform = internal.localTransform || { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let counted = 0;
    for (let index = 0; index < total; index += 1) {
      if (skipSet.has(index)) continue;
      try {
        if (typeof core.getDrawableDynamicFlagIsVisible === 'function' && !core.getDrawableDynamicFlagIsVisible(index)) continue;
        const opacity = typeof core.getDrawableOpacity === 'function' ? Number(core.getDrawableOpacity(index)) : 1;
        if (Number.isFinite(opacity) && opacity <= 0.001) continue;
        const raw = core.getDrawableId(index);
        const id = String(raw?.getString?.()?.s || raw?._id?.s || raw || '');
        if (EFFECT_DRAWABLE.test(id)) continue;
        const vertices = core.getDrawableVertices(index);
        if (!vertices?.length) continue;
        for (let cursor = 0; cursor + 1 < vertices.length; cursor += 2) {
          const localX = Number(vertices[cursor]) * pixelsPerUnit + originX;
          const localY = -Number(vertices[cursor + 1]) * pixelsPerUnit + originY;
          if (!Number.isFinite(localX) || !Number.isFinite(localY)) continue;
          const x = transform.a * localX + transform.c * localY + transform.tx;
          const y = transform.b * localX + transform.d * localY + transform.ty;
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x);
          maxY = Math.max(maxY, y);
          counted += 1;
        }
      } catch { /* drawable may change */ }
    }
    if (!counted || !(maxX > minX) || !(maxY > minY)) return null;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY, backdropExcluded: skipSet.size };
  }

  visibleDrawableBounds(model = this.model, { bodyOnly = false, only = null } = {}) {    const internal = model?.internalModel;
    const core = internal?.coreModel;
    const fallback = model?.getLocalBounds?.() || model?.bounds || null;
    if (!internal || !core || typeof core.getDrawableVertices !== 'function' || typeof core.getDrawableCount !== 'function') {
      return only ? null : fallback;
    }
    const total = Number(core.getDrawableCount()) || 0;
    if (!total) return only ? null : fallback;
    const pixelsPerUnit = Number(internal.pixelsPerUnit) || 1;
    const originX = Number(internal.originalWidth) / 2 || 0;
    const originY = Number(internal.originalHeight) / 2 || 0;
    const transform = internal.localTransform || { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let visibleCount = 0;
    for (let index = 0; index < total; index += 1) {
      try {
        if (typeof core.getDrawableDynamicFlagIsVisible === 'function' && !core.getDrawableDynamicFlagIsVisible(index)) continue;
        const opacity = typeof core.getDrawableOpacity === 'function' ? Number(core.getDrawableOpacity(index)) : 1;
        if (Number.isFinite(opacity) && opacity <= 0.001) continue;
        if (bodyOnly || only) {
          const raw = core.getDrawableId(index);
          const id = String(raw?.getString?.()?.s || raw?._id?.s || raw || '');
          if ((bodyOnly && EFFECT_DRAWABLE.test(id)) || (only && !only.test(id))) continue;
        }
        const vertices = core.getDrawableVertices(index);
        if (!vertices?.length) continue;
        let visible = false;
        for (let cursor = 0; cursor + 1 < vertices.length; cursor += 2) {
          const localX = Number(vertices[cursor]) * pixelsPerUnit + originX;
          const localY = -Number(vertices[cursor + 1]) * pixelsPerUnit + originY;
          if (!Number.isFinite(localX) || !Number.isFinite(localY)) continue;
          const x = transform.a * localX + transform.c * localY + transform.tx;
          const y = transform.b * localX + transform.d * localY + transform.ty;
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x);
          maxY = Math.max(maxY, y);
          visible = true;
        }
        if (visible) visibleCount += 1;
      } catch { /* drawable may change */ }
    }
    if (!visibleCount || !(maxX > minX) || !(maxY > minY)) return only ? null : fallback;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY, visibleCount, totalCount: total };
  }

  fit() {
    if (!this.app || !this.model) return;
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    /**
     * 只在"真实尺寸"变化时才下发 resize，并且下发之后立刻补一帧。
     *
     * 两个坑：
     * 1. 以前拿 `renderer.width`（它是逻辑尺寸 = 像素 / resolution）和 CSS 尺寸比，
     *    壁纸档位的 resolution 是 0.85，1254 × 0.85 再除回来是 1254.1176，
     *    永远不等于 1254 —— 于是每次 fit() 都白调一次 resize。
     * 2. renderer.resize() 会重建交换链 / 把画布清空。如果这次 resize 发生在
     *    ticker 已经画完这一帧之后（ResizeObserver → rAF 正是这个时序），
     *    合成器拿到的就是一张刚被清空的画布：屏幕上闪一下空白，下一帧才回来。
     *    所以 resize 之后必须在同一个任务里再画一帧。
     */
    const resolution = Math.max(0.1, Number(this.app.renderer.resolution) || 1);
    const sizeKey = `${width}|${height}|${Math.round(resolution * 1000)}`;
    if (this.appliedSizeKey !== sizeKey) {
      this.appliedSizeKey = sizeKey;
      try {
        this.app.renderer.resize(width, height);
        this.app.render();
      } catch {
        // 尺寸没下发成功就别记账，下一次 fit() 再试。
        this.appliedSizeKey = '';
      }
    }
    // The Memory stage uses the game's own Memory layout (position / scale /
    // rotation), which is authored to leave the left third free for captions.
    const memory = this.layoutMode === 'memory';
    const layoutKey = memory ? 'memory' : 'myPage';
    const base = this.character?.layout?.[layoutKey] || this.character?.layout?.myPage || { x: 0, y: 0, scale: 1, rotation: 0 };
    const layoutScale = Number.isFinite(Number(base.scale)) ? Math.max(0.05, Number(base.scale)) : 1;
    const offsetX = Number.isFinite(Number(base.x)) ? Number(base.x) : 0;
    const offsetY = Number.isFinite(Number(base.y)) ? Number(base.y) : 0;
    const rotation = Number.isFinite(Number(base.rotation)) ? Number(base.rotation) : 0;
    const framing = memory ? this.memoryFraming : null;
    const wide = memory && this.memoryWide;
    // 主页立绘要对齐的是"她本人"的可见范围，不是整张画面。
    // 模型里烤着的 MyPage 背景（EF_bg_* / 整块部件）通常比人宽、而且偏一侧，
    // 一旦算进包围盒，中心就被带偏（实测差 373 单位 = 明显偏右）。
    // 所以主页优先用排除背景层之后的 body 包围盒；拿不到再退回 bodyOnly。
    const bounds = framing?.body
      || this.bodyBoundsForFrame()
      || this.visibleDrawableBounds(this.model, { bodyOnly: !memory || wide });
    if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return;
    const radians = -(rotation + (this.focus.rotation || 0)) * Math.PI / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const rotatedWidth = Math.abs(cos) * bounds.width + Math.abs(sin) * bounds.height;
    const rotatedHeight = Math.abs(sin) * bounds.width + Math.abs(cos) * bounds.height;
    const pivotX = Number(this.model.pivot?.x) || 0;
    const pivotY = Number(this.model.pivot?.y) || 0;
    const localCenterX = bounds.x + bounds.width * 0.5;
    const localCenterY = bounds.y + bounds.height * 0.5;
    let scale;
    let centerX;
    let centerY;
    let autoFitScale;
    if (framing) {
      // The script uses a portrait stage. Use height-based offsets, with a
      // smaller horizontal baseline in a narrow window to keep the face visible.
      const narrow = width < 760;
      const x = width * 0.5 + this.focus.x * Math.min(width, height * 1.62);
      const y = height * ((narrow ? 0.32 : 0.38) + this.focus.y);
      autoFitScale = Math.min(height * 1.29 / bounds.height, width * 1.24 / bounds.width);
      scale = autoFitScale * layoutScale * this.displayScale * this.focus.zoom;
      const faceX = framing.x - pivotX;
      const faceY = framing.y - pivotY;
      const positionX = x - (cos * faceX - sin * faceY) * scale;
      const positionY = y - (sin * faceX + cos * faceY) * scale;
      this.model.position.set(positionX, positionY);
      centerX = positionX + (cos * (localCenterX - pivotX) - sin * (localCenterY - pivotY)) * scale;
      centerY = positionY + (sin * (localCenterX - pivotX) + cos * (localCenterY - pivotY)) * scale;
    } else if (memory) {
      // Game Memory framing: keep the authored camera, captions own the left.
      const mobileMemory = width < 640;
      const fitWidth = width * (mobileMemory ? 1 : 0.94);
      // The game gives the top of the head a little air; 96% was clipping
      // tall hairstyles at the very top of the viewport.
      const fitHeight = height * (wide ? 0.85 : mobileMemory ? 0.66 : 0.87);
      const fitScale = Math.min(fitWidth / rotatedWidth, fitHeight / rotatedHeight);
      autoFitScale = fitScale / Math.max(1, layoutScale);
      scale = autoFitScale * layoutScale * this.displayScale * this.focus.zoom;
      const renderedWidth = rotatedWidth * scale;
      const renderedHeight = rotatedHeight * scale;
      const rotatedOffsetX = (cos * (localCenterX - pivotX) - sin * (localCenterY - pivotY)) * scale;
      const rotatedOffsetY = (sin * (localCenterX - pivotX) + cos * (localCenterY - pivotY)) * scale;
      const inset = 2;
      const anchorX = wide || mobileMemory ? 0.5 : width < 1200 ? 0.72 : 0.64;
      const desiredX = width * anchorX + (wide ? 0 : offsetX * height) + this.focus.x * width;
      const desiredY = height * 0.5 - (wide ? 0 : offsetY * height) + this.focus.y * height;
      centerX = renderedWidth >= width
        ? width * anchorX + this.focus.x * width
        : Math.max(renderedWidth * 0.5 + inset, Math.min(width - renderedWidth * 0.5 - inset, desiredX));
      centerY = renderedHeight >= height
        ? height * 0.5 + this.focus.y * height
        : Math.max(renderedHeight * 0.5 + inset, Math.min(height - renderedHeight * 0.5 - inset, desiredY));
      // Phones stack the character above the caption card instead of behind it.
      if (mobileMemory && !wide) centerY = height * 0.4 + this.focus.y * height * 0.7;
      else if (memory && !wide) centerY += height * 0.02;
      this.model.position.set(centerX - rotatedOffsetX, centerY - rotatedOffsetY);
    } else if (this.frameMode === 'game') {
      // MementoMori's own MyPage camera, ported from lucky-koi's memento mode:
      // the MOC is an 8000px safety canvas, but the game draws her inside its
      // central 4000px band and maps that band onto one stage height. The
      // character is anchored at the canvas centre plus the authored
      // CharacterBasePoint offset — not fitted to her visible bounds, so a
      // weapon, wings or a companion never shrink her relative to the others.
      const internal = this.model.internalModel;
      const originalHeight = Math.max(
        1,
        Number(internal?.originalHeight) || Number(internal?.height) || 8000,
      );
      const characterAreaHeight = originalHeight * (width / height < 1.3 ? 0.565 : 0.535);
      const baseScale = height / characterAreaHeight;
      autoFitScale = baseScale;
      scale = baseScale * layoutScale * this.displayScale * this.focus.zoom;
      // 壁纸满幅：桌面上不许有空边。舞台缩放（86% 之类）会把画布缩到视口里侧，
      // 这里按"画布至少盖满视口"补一个最小倍数，构图不变、只是不留缝。
      // 直接看 body 上的类，不依赖主进程什么时候把开关送进来（首帧就要是对的）。
      const coverWallpaper = this.coverViewport
        || (typeof document !== 'undefined'
          && document.body?.classList?.contains('is-wallpaper-fullbleed'));
      if (coverWallpaper) {
        const unitsW = Number(internal?.originalWidth) || 8000;
        const unitsH = Number(internal?.originalHeight) || 8000;
        const cover = Math.max(width / (unitsW * scale), height / (unitsH * scale), 1);
        if (cover > 1.0005) {
          scale *= cover;
          autoFitScale *= cover;
        }
      }
      const renderedWidth = rotatedWidth * scale;
      const renderedHeight = rotatedHeight * scale;
      const rotatedOffsetX = (cos * (localCenterX - pivotX) - sin * (localCenterY - pivotY)) * scale;
      const rotatedOffsetY = (sin * (localCenterX - pivotX) + cos * (localCenterY - pivotY)) * scale;
      // 横向对齐的是"她本人"的可见范围中心，不是模型原点，也不是整张画面。
      //   centerX = positionX + rotatedOffsetX  →  positionX = 目标 - rotatedOffsetX
      // frameAnchorX 默认 0.5；但几何中心 ≠ 视觉重心（头发/裙摆/翅膀常把包围盒
      // 往一侧拉，实测人物实际重心比几何中心偏右约 18% 画宽），所以主页默认
      // 再往左收一点，让"她"看起来站在正中。用户拖动时再叠 focus.x。
      const anchorX = this.frameAnchorX;
      const visualNudge = this.frameMode === 'game' ? -STAGE_VISUAL_NUDGE : 0;
      const positionX = width * (anchorX + visualNudge) - rotatedOffsetX + this.focus.x * width;
      // 纵向保留原来的构图：她的身高（脚落在画面下缘附近）是这套相机的关键。
      let positionY = height * 0.46 - offsetY * height + this.focus.y * height;
      // The game happily crops the top of her hair on a tall phone screen. On a
      // landscape window that would hide her face behind the header, so only the
      // minimum nudge needed to keep her silhouette in frame is applied.
      //
      // 但这个修正只在「模型整体装得进视口」时才有意义。壁纸满幅会把 scale
      // 放大到铺满整屏，renderedHeight 远超视口高度 —— 这时无论 focus.y 取什么值
      // 头顶都会出界，于是每一次都被推回同一个 positionY，拖动就变成"只能左右、
      // 上下完全不动"。所以模型本身比视口高时跳过这层修正，让 focus.y 说了算。
      const naturalTop = positionY + rotatedOffsetY - renderedHeight * 0.5;
      const safeTop = height * 0.012;
      const canFitVertically = renderedHeight <= height;
      if (canFitVertically && naturalTop < safeTop) positionY += safeTop - naturalTop;
      this.model.position.set(positionX, positionY);
      centerX = positionX + rotatedOffsetX;
      centerY = positionY + rotatedOffsetY;
    } else {
      // Desktop pet framing, aligned with lucky-koi: the whole model is fitted
      // inside the stage with a small margin on both axes (no cropping), then
      // centred and nudged by the authored MyPage offset.
      const fitScale = Math.min(width * 0.92 / rotatedWidth, height * 0.94 / rotatedHeight);
      scale = fitScale * this.displayScale * this.focus.zoom;
      autoFitScale = scale;
      const renderedWidth = rotatedWidth * scale;
      const renderedHeight = rotatedHeight * scale;
      const inset = 2;
      const desiredX = width * 0.5 + offsetX * height + this.focus.x * width;
      const desiredY = height * 0.5 - offsetY * height + this.focus.y * height;
      centerX = renderedWidth >= width
        ? width * 0.5
        : Math.max(renderedWidth * 0.5 + inset, Math.min(width - renderedWidth * 0.5 - inset, desiredX));
      centerY = renderedHeight >= height
        ? height * 0.5
        : Math.max(renderedHeight * 0.5 + inset, Math.min(height - renderedHeight * 0.5 - inset, desiredY));
      const rotatedOffsetX = (cos * (localCenterX - pivotX) - sin * (localCenterY - pivotY)) * scale;
      const rotatedOffsetY = (sin * (localCenterX - pivotX) + cos * (localCenterY - pivotY)) * scale;
      this.model.position.set(centerX - rotatedOffsetX, centerY - rotatedOffsetY);
    }
    const renderedWidth = rotatedWidth * scale;
    const renderedHeight = rotatedHeight * scale;
    this.model.scale.set(scale);
    this.model.rotation = radians;
    const screenBounds = {
      x: centerX - renderedWidth * 0.5,
      y: centerY - renderedHeight * 0.5,
      width: renderedWidth,
      height: renderedHeight,
    };
    // 回忆字幕要避开的是"她本人"，不是她身边那一大团花、翅膀或武器：
    // 整只模型的 visibleDrawableBounds 会把特效也算进去，宽度能撑满整屏，
    // 按它避让反而会把字幕推到角色身上。这里以脸部包围盒为中心取一列。
    let personScreenBounds = null;
    if (memory) {
      if (!this.faceLocalBox) {
        this.faceLocalBox = this.visibleDrawableBounds(this.model, {
          only: FACE_DRAWABLE,
        }) || null;
      }
      if (this.faceLocalBox) {
        const face = this.faceLocalBox;
        const faceX = face.x + face.width * 0.5;
        const faceY = face.y + face.height * 0.5;
        const screenFaceX = this.model.position.x
          + (cos * (faceX - pivotX) - sin * (faceY - pivotY)) * scale;
        const faceWidth = face.width * scale;
        const half = Math.max(faceWidth * 1.9, renderedHeight * 0.155, 80);
        personScreenBounds = {
          x: screenFaceX - half,
          y: screenBounds.y,
          width: half * 2,
          height: screenBounds.height,
        };
      }
    }
    this.lastFit = {
      displayScale: this.displayScale, focus: { ...this.focus }, scale, autoFitScale,
      layoutMode: memory ? 'memory' : 'myPage',
      localBounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      screenBounds,
      personScreenBounds,
      viewport: { width, height },
    };
    this.emitFit();
  }

  async load(character, { fadeIn = true } = {}) {
    if (!character?.model) throw new Error('角色模型缺失');
    if (this.destroyed) return false;
    const token = ++this.loadToken;
    const isCurrent = () => token === this.loadToken;
    this.ready = false;
    let model;
    try {
      const app = await this.init();
      if (!isCurrent() || !app) return false;
      this.emit('loading', character.name);
      const modelUrl = new URL(character.model, new URL('/assets/memento/characters.json', location.href)).href;
      model = await window.PIXI.live2d.Live2DModel.from(modelUrl, {
        autoHitTest: false,
        autoFocus: false,
        textureOptions: { lod: false, preferCreateImageBitmap: true },
      });
      if (!isCurrent()) return false;
      this.prepareModel(model, character);
      await this.preloadHomeLoops();
      if (!isCurrent()) return false;
      await this.playHome({ force: true });
      if (!isCurrent()) return false;
      await this.attachLayers();
      if (!isCurrent()) return false;
      this.fit();
      if (!isCurrent()) return false;

      // Keep the last model on the renderer until the replacement is ready.
      // Change visibility in one turn so Pixi never draws both silhouettes.
      const previous = this.presentedModel;
      app.stage.addChild(model);
      if (previous) {
        previous.visible = false;
        this.destroyModel(previous);
      }
      this.presentedModel = model;
      this.appearAt = !previous && fadeIn && !matchMedia('(prefers-reduced-motion: reduce)').matches
        ? performance.now() : 0;
      model.alpha = this.appearAt ? 0 : 1;
      model.visible = true;
      this.nextIdleActionAt = performance.now() + 9_000 + Math.random() * 9_000;
      this.scheduleLayerRotation();
      this.scheduleFit();
      this.ready = true;
      // 加载期间主线程忙，第一次量的刷新率可能被漏帧影响；这里空闲了再校准一次。
      this.measureRefreshRate();
      this.emit('ready', character.name);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      this.emit('error', error?.message || String(error));
      throw error;
    } finally {
      if (model && model !== this.presentedModel) {
        if (model === this.model) this.discardUnpresentedModel();
        else this.destroyModel(model);
      }
    }
  }

  // Closing or replacing a scene invalidates its in-flight work. A completed
  // actor remains available for the next chapter of the same character.
  cancelPendingLoad() {
    this.loadToken += 1;
    this.discardUnpresentedModel();
    this.ready = Boolean(this.model && this.model === this.presentedModel);
  }

  discardUnpresentedModel() {
    const model = this.model;
    if (!model || model === this.presentedModel) return;
    this.clearMotionTimer();
    this.stopLayers();
    this.model = null;
    this.character = null;
    this.ready = false;
    this.destroyModel(model);
  }

  renderNow() {
    this.fit();
    this.app?.render();
  }

  prepareModel(model, character) {
    model.visible = false;
    model.eventMode = 'none';
    model.interactive = false;
    model.anchor?.set?.(0.5, 0.5);
    if (model.internalModel) {
      model.internalModel.breath = null;
      model.internalModel.eyeBlink = null;
    }
    for (const texture of model.textures || []) {
      try {
        if (texture?.source && !texture.source._gpuData) texture.source._gpuData = {};
        this.app.renderer.texture.bind(texture, 0);
      } catch { /* Pixi version */ }
    }
    this.clearMotionTimer();
    clearTimeout(this.layerTimer);
    this.layerEpoch += 1;
    this.model = model;
    this.character = character;
    this.phase = 'idle';
    this.mouthGain = Number(character?.motionProfile?.memory?.mouthInputGain) || 8;
    this.mouthSmoothing = Number(character?.motionProfile?.memory?.mouthInputSmoothing) || 1;
    this.mouth = this.mouthShape = this.mouthTarget = 0;
    this.memoryMode = false;
    this.monologueMode = false;
    this.mouthMuted = false;
    this.faceLocalBox = null;
    this.expressionMood = '';
    this.expressionFlags = 0;
    this.expressionMix = null;
    this.memoryFraming = null;
    this.memoryWide = false;
    this.memoryEnding = null;
    this.memoryLoopActive = false;
    this.paramCore = null;
    this.backdropCore = null;
    this.backdropIndices = [];
    this.backdropOriginals = null;
    this.backdropPartOriginals = null;
    this.installOverlay(model);
    this.hideBackdropDrawables();
    this.effectCore = null;
    this.effectParts = [];
    this.collectEffectParts();
    model.internalModel?.on?.('afterMotionUpdate', () => {
      if (model !== this.model) return;
      this.hideBackdropDrawables();
      // 独白 / 抒情诗只摆姿态：动作里自带的"念台词"口型全部压回 0，
      // 包括 MouthOpen / MouthForm / MouthSize / JawOpen，只闭嘴不够——
      // 口型形变也会让嘴看起来在动。
      if (this.mouthMuted) this.muteMouthParams(model.internalModel?.coreModel);
    });
    this.homeLoops = this.pickHomeLoops(model);
    this.bodyGroup = this.pickBodyGroup(model);
    this.effectGroup = this.hasMotion('EFIdle') ? 'EFIdle' : '';
    // A few characters carry an authored facial idle on top of the body loop.
    this.faceLoopGroup = this.hasMotion('IdleExpression') ? 'IdleExpression' : '';
    this.homeLayerGroup = this.homeLoops[0] || '';
    this.homeGroup = this.bodyGroup;
    this.currentMotionGroup = '';
    this.currentMotionIndex = -1;
    this.layersReady = false;
    this.layerIndex = { effect: -1, home: -1 };
    if (model.internalModel?.motionManager?.groups) {
      // We drive every motion ourselves (body loop, MyPage loop, gestures), so
      // the engine's own random-idle fallback must stay out of the way.
      model.internalModel.motionManager.groups.idle = '';
    }
  }

  destroyModel(model) {
    if (!model || model.destroyed) return;
    try { model.removeFromParent(); } catch { /* stage may be closing */ }
    try { model.destroy(); } catch { /* model may be closing */ }
  }

  stepAppearance(now) {
    if (!this.presentedModel || !this.appearAt) return;
    const progress = clamp((now - this.appearAt) / 360, 0, 1);
    this.presentedModel.alpha = 1 - (1 - progress) ** 3;
    if (progress === 1) this.appearAt = 0;
  }

  /**
   * The MyPage stage is a composition, not a single animation. The game runs
   * three motion layers at once:
   *   1. a full-body loop          — `Idle`          (90–277 curves)
   *   2. an effect / accessory loop — `EFIdle`        (~2–178 curves)
   *   3. a small MyPage loop        — `HomeIdle` / `Loop2` / `Loop3` / `Loop4`
   *                                   (1–57 curves, one type at a time)
   * Only the third one is a "loop type" (sourceLoopTypes 0–3); the first two run
   * continuously underneath it. Playing just the small loop — which is what a
   * single-motion player does — leaves the body frozen, so the body and effect
   * layers are wired up as parallel motion managers.
   */
  pickHomeLoops(model) {
    const definitions = model?.internalModel?.motionManager?.definitions || {};
    const valid = this.character?.motionProfile?.home?.validLoops || {};
    return HOME_LOOP_ORDER.filter((group) => valid[group] !== false && definitions[group]?.length);
  }

  pickBodyGroup(model) {
    const definitions = model?.internalModel?.motionManager?.definitions || {};
    for (const group of ['Idle', 'HomeIdle', 'Loop2', 'Loop3', 'Loop4']) {
      if (definitions[group]?.length) return group;
    }
    return '';
  }

  async preloadHomeLoops() {
    const manager = this.motionManager();
    if (!manager?.loadMotion) return;
    const groups = [...new Set([
      this.bodyGroup,
      this.effectGroup,
      this.faceLoopGroup,
      ...this.homeLoops,
      'IdleAction',
    ].filter(Boolean))];
    await Promise.all(groups.map(async (group) => {
      try { await manager.loadMotion(group, 0); } catch { /* motion optional */ }
      if (manager === this.motionManager()) this.applyMotionFade(group, 0, this.fadeFor(group));
    }));
  }

  availableMotions() {
    return Object.keys(this.motionManager()?.definitions || {}).filter((group) => this.hasMotion(group));
  }

  hasMotion(group) {
    return Boolean(this.model?.internalModel?.motionManager?.definitions?.[group]?.length);
  }

  motionManager() {
    return this.model?.internalModel?.motionManager || null;
  }

  parallelManagers() {
    return this.model?.internalModel?.parallelMotionManager || [];
  }

  /**
   * Start (or restart) one parallel layer. The engine shares the motion cache
   * between the primary manager and the parallel ones, so the fade values set
   * on the cached motion instance apply to the layer too.
   */
  async startLayer(index, group, { fade = null, ignore = [] } = {}) {
    const manager = this.parallelManagers()[index];
    if (!manager || !group) return false;
    const epoch = this.layerEpoch;
    try { await manager.manager.loadMotion(group, 0); } catch { return false; }
    if (epoch !== this.layerEpoch || manager !== this.parallelManagers()[index]) return false;
    // Layers use the fade the game authored for that motion (0.2–0.3 s).
    const seconds = Number.isFinite(fade) ? fade : this.fadeFor(group)[0];
    /**
     * 注意：fade 必须设在**这一层自己的**动作实例上。
     * 以前走 applyMotionFade(group, 0, …)，它查的是主管理器的 motionGroups——
     * 并行层各自缓存实例，那一份永远没被设过 fade，于是循环回到起点时用的是
     * 模型自带的 FadeInTime，把背景装饰那对锯齿波参数一路插过去（背景闪一下）。
     */
    this.applyLayerMotionFade(manager, group, seconds);
    try { manager.state?.reset?.(); } catch { /* optional */ }
    try {
      const started = await manager.startMotion(group, 0, 3, { loop: true, ignoreParamIds: ignore });
      return Boolean(started);
    } catch (error) {
      console.warn(`[live2d] layer ${group}`, error);
      return false;
    }
  }

  /** 在某个并行层的动作实例上设 fade，并在过渡结束后归零（见 scheduleFadeSettle）。 */
  applyLayerMotionFade(manager, group, seconds) {
    const value = Number.isFinite(seconds) ? seconds : this.fadeFor(group)[0];
    let motion = null;
    try { motion = manager?.manager?.motionGroups?.[group]?.[0] || null; } catch { motion = null; }
    if (!motion) {
      // 层实例拿不到就退回主管理器的缓存（两者通常共享同一份 URL 缓存）。
      this.applyMotionFade(group, 0, [value, value]);
      return;
    }
    try {
      motion.setFadeInTime?.(value);
      motion.setFadeOutTime?.(value);
      motion.setLoopFadeIn?.(false);
    } catch { /* motion instance shapes differ */ }
    this.scheduleFadeSettle(motion, value);
  }

  /** Parameter ids animated by a motion group (needs the motion to be loaded). */
  motionParameterIds(group) {
    const motion = this.motionManager()?.motionGroups?.[group]?.[0];
    const curves = motion?._motionData?.curves;
    if (!curves) return [];
    const size = typeof curves.getSize === 'function' ? curves.getSize() : curves.length;
    const ids = [];
    for (let index = 0; index < size; index += 1) {
      const curve = typeof curves.at === 'function' ? curves.at(index) : curves[index];
      const raw = curve?.id;
      const id = typeof raw === 'string' ? raw : raw?.getString?.()?.s ?? raw?.s;
      if (typeof id === 'string' && id) ids.push(id);
    }
    return ids;
  }

  async attachLayers({ memory = false } = {}) {
    const internal = this.model?.internalModel;
    if (!internal || typeof internal.extendParallelMotionManager !== 'function') return false;
    const groups = (memory ? [this.effectGroup] : [this.effectGroup, this.homeLayerGroup, this.faceLoopGroup]).filter(Boolean);
    if (!groups.length) {
      this.layersReady = false;
      return false;
    }
    const epoch = this.layerEpoch;
    try { internal.extendParallelMotionManager(groups.length); } catch { return false; }
    // Order matters: the engine applies parallel managers in array order, so the
    // small MyPage loop is written after the effect layer and wins any overlap,
    // and the facial idle is written last of all.
    this.layerIndex = {
      effect: this.effectGroup ? groups.indexOf(this.effectGroup) : -1,
      home: this.homeLayerGroup ? groups.indexOf(this.homeLayerGroup) : -1,
      face: this.faceLoopGroup ? groups.indexOf(this.faceLoopGroup) : -1,
    };
    // The effect texture must never drive her body: the effect motion may share
    // a few body parameters, so those curves are dropped from that layer.
    const bodyGroups = memory ? [this.bodyGroup, 'MemoryIn', 'MemoryLoop', 'MemoryOut', 'MemoryOutEnd'] : [this.bodyGroup];
    if (memory) {
      await Promise.all(bodyGroups.filter((group) => this.hasMotion(group)).map(async (group) => {
        try { await this.motionManager()?.loadMotion(group, 0); } catch { /* optional motion */ }
      }));
      if (epoch !== this.layerEpoch || internal !== this.model?.internalModel) return false;
    }
    const bodyIds = this.effectGroup ? [...new Set(bodyGroups.flatMap((group) => this.motionParameterIds(group)))] : [];
    await Promise.all(groups.map((group, index) => this.startLayer(index, group, {
      ignore: group === this.effectGroup ? bodyIds : [],
    })));
    if (epoch !== this.layerEpoch || internal !== this.model?.internalModel) return false;
    this.layersReady = true;
    return true;
  }

  stopLayers() {
    this.layerEpoch += 1;
    for (const manager of this.parallelManagers()) {
      try { manager.stopAllMotions(); } catch { /* optional */ }
    }
    this.layersReady = false;
  }

  scheduleLayerRotation(delay = null) {
    clearTimeout(this.layerTimer);
    this.layerTimer = 0;
    if (!this.active || this.memoryMode || this.monologueMode || this.homeLoops.length < 2) return;
    const current = this.homeLayerGroup;
    const duration = motionDuration(this.model, current, 8) * 1000;
    const wait = delay ?? clamp(duration, 4_000, 45_000);
    this.layerTimer = setTimeout(() => {
      this.layerTimer = 0;
      if (!this.active || !this.model || this.memoryMode || this.monologueMode) return;
      void this.rotateHomeLayer();
    }, wait);
  }

  async rotateHomeLayer() {
    if (this.homeLoops.length < 2 || !this.layersReady) return;
    const next = this.nextHomeLoop(this.homeLayerGroup);
    if (!next || next === this.homeLayerGroup) return;
    const epoch = this.layerEpoch;
    const index = this.layerIndex.home;
    // 交叉淡入保持 0.8s：实测把它改成瞬切反而更糟（新循环的锯齿波参数会一次性
    // 跳到起点值，背景直接亮一下）。真正要压的是"循环回到起点时再插值一次"，
    // 那件事由 applyMotionFade 里的 scheduleFadeSettle 负责。
    if (index >= 0 && await this.startLayer(index, next, { fade: 0.8 })) this.homeLayerGroup = next;
    if (epoch === this.layerEpoch) this.scheduleLayerRotation();
  }

  applyMotionFade(group, index, [fadeIn, fadeOut]) {
    const motion = this.motionManager()?.motionGroups?.[group]?.[index];
    if (!motion) return;
    try {
      if (typeof motion.setFadeInTime === 'function') motion.setFadeInTime(fadeIn);
      if (typeof motion.setFadeOutTime === 'function') motion.setFadeOutTime(fadeOut);
      // 循环回到起点时不要再拿这个 fade 插值一次（见构造函数里的说明）。
      if (typeof motion.setLoopFadeIn === 'function') motion.setLoopFadeIn(false);
    } catch { /* motion instance shapes differ between runtime builds */ }
    this.scheduleFadeSettle(motion, Math.max(Number(fadeIn) || 0, Number(fadeOut) || 0));
  }

  /**
   * 过渡用的 fade 只在这一轮切换里有意义：等它跑完就把这个动作实例的 fade 归零。
   * 动作实例是按 group 缓存复用的，不清掉的话每次循环回起点都会重新插值一遍。
   */
  scheduleFadeSettle(motion, seconds) {
    if (!motion?.setFadeInTime || !this.fadeSettleTimers) return;
    const pending = this.fadeSettleTimers.get(motion);
    if (pending) clearTimeout(pending);
    const delay = Math.max(0, (Number(seconds) || 0) * 1000) + 140;
    const timer = setTimeout(() => {
      this.fadeSettleTimers.delete(motion);
      try {
        motion.setFadeInTime(0);
        if (typeof motion.setFadeOutTime === 'function') motion.setFadeOutTime(0);
      } catch { /* motion may be released */ }
    }, delay);
    timer.unref?.();
    this.fadeSettleTimers.set(motion, timer);
  }

  fadeFor(group) {
    let fallback = FADE.home;
    if (group === 'MonologueLoop') fallback = FADE.monologue;
    else if (/^Memory/.test(group)) fallback = FADE.memory;
    else if (/^Talk/.test(group)) fallback = FADE.talk;
    else if (/^Face/.test(group)) fallback = FADE.face;
    else if (group === 'IdleAction' || group === 'IdleExpression') fallback = FADE.action;
    else if (group === 'Skill') fallback = FADE.action;
    else if (group === 'EFIdle') fallback = FADE.effect;
    else if (HOME_LOOP_ORDER.includes(group)) fallback = FADE.homeLayer;
    // Prefer the fade the game authored on the model itself (0.12–0.7s).
    const definition = this.motionManager()?.definitions?.[group]?.[0];
    const authored = Number(definition?.FadeInTime);
    const authoredOut = Number(definition?.FadeOutTime);
    const fadeIn = Number.isFinite(authored) && authored > 0 ? authored : fallback[0];
    return [fadeIn, Number.isFinite(authoredOut) && authoredOut > 0 ? authoredOut : fallback[1]];
  }

  /**
   * Start a motion with a controlled cross-fade. Every authored motion ships
   * FadeInTime 0, so without this the character snaps between poses. The
   * previous motion is released first; Cubism then blends from the pose the
   * character is already holding into the new motion over `fadeIn` seconds.
   */
  async startMotion(group, index = 0, { loop = false, priority = 3, fade = null } = {}) {
    const manager = this.motionManager();
    if (!this.model || !manager || !group || !this.hasMotion(group)) return false;
    const model = this.model;
    const epoch = this.motionEpoch;
    const request = ++this.motionRequest;
    const isCurrent = () => model === this.model && epoch === this.motionEpoch && request === this.motionRequest;
    try { await manager.loadMotion(group, index); } catch { /* fall through */ }
    if (!isCurrent() || !manager.motionGroups?.[group]?.[index]) return false;
    this.applyMotionFade(group, index, fade || this.fadeFor(group));
    try { manager.state?.reset?.(); } catch { /* optional */ }
    try {
      const started = await model.motion(group, index, priority, { loop });
      if (!isCurrent()) return false;
      if (started) {
        this.currentMotionGroup = group;
        this.currentMotionIndex = index;
      }
      return Boolean(started);
    } catch (error) {
      console.warn(`[live2d] motion ${group}`, error);
      return false;
    }
  }

  async playMotion(group, { loop = false, priority = 3, index = 0, fade = null } = {}) {
    // 单次动作（点她、切换、表情）必须满帧跑完，否则动作本身被降帧切碎，
    // 看起来就是"卡"。循环动作（HomeIdle 呼吸）不刷新，降帧照旧生效。
    if (!loop) this.markBusy();
    return this.startMotion(group, index, { loop, priority, fade });
  }

  currentHomeLoop() {
    const manager = this.motionManager();
    if (!manager) return '';
    const group = manager.state?.currentGroup;
    if (!group || group !== this.bodyGroup) return '';
    try {
      return manager.isFinished() ? '' : group;
    } catch {
      return group;
    }
  }

  clearMotionTimer() {
    clearTimeout(this.motionTimer);
    this.motionTimer = 0;
    this.motionEpoch += 1;
  }

  queueMotion(delay, fn, epoch = this.motionEpoch) {
    clearTimeout(this.motionTimer);
    this.motionTimer = setTimeout(() => {
      this.motionTimer = 0;
      if (!this.active || epoch !== this.motionEpoch || !this.model) return;
      fn();
    }, Math.max(0, delay));
  }

  nextHomeLoop(exclude = '') {
    const list = this.homeLoops;
    if (!list.length) return '';
    if (list.length === 1) return list[0];
    const pool = list.filter((group) => group !== exclude);
    return pool[Math.floor(Math.random() * pool.length)] || list[0];
  }

  /**
   * Resume the home composition: the full-body `Idle` loop as the primary
   * motion. The MyPage loop and the effect loop keep running as layers.
   */
  async playHome({ force = false } = {}) {
    if (!this.model || this.memoryMode || this.monologueMode) return false;
    this.phase = 'idle';
    const group = this.bodyGroup || this.homeLoops[0];
    if (!group) return false;
    const running = this.currentHomeLoop();
    if (!force && running === group) return true;
    const model = this.model;
    const started = await this.startMotion(group, 0, { loop: true, priority: 2 });
    if (!started || model !== this.model) return false;
    this.homeGroup = group;
    this.currentHomeGroup = group;
    return true;
  }

  async enterMemory({ scripted = false } = {}) {
    if (!this.model) return;
    this.memoryMode = true;
    this.monologueMode = false;
    this.clearMotionTimer();
    this.stopLayers();
    clearTimeout(this.layerTimer);
    this.layerTimer = 0;
    this.phase = 'memory';
    void this.attachLayers({ memory: true });
    this.resetMemoryCamera();
    this.memoryEnding = null;
    this.memoryLoopActive = false;
    this.setExpressionFlags(0, 0);
    if (scripted) return this.settleMemory();
    const epoch = this.motionEpoch;
    const entered = await this.playMotion('MemoryIn');
    if (epoch !== this.motionEpoch) return;
    if (!entered) return this.settleMemory();
    const duration = motionDuration(this.model, 'MemoryIn', 1.2);
    this.queueMotion(Math.max(180, (duration - 0.22) * 1000), () => void this.settleMemory(), epoch);
  }

  get memoryLoop() {
    return this.hasMotion('MemoryLoop') ? 'MemoryLoop' : this.bodyGroup;
  }

  settleMemory() {
    if (!this.memoryMode) return false;
    this.clearMotionTimer();
    this.phase = 'memory';
    this.memoryEnding = null;
    this.memoryLoopActive = true;
    return this.playMotion(this.memoryLoop, { loop: true, priority: 2 });
  }

  async playMemoryCue({ type, blend } = {}) {
    if (!this.memoryMode) return false;
    // Use the exported model groups where the cue has a matching local motion.
    const loop = this.memoryLoop;
    // ScenarioAnimationType values seen in memory scripts:
    // 1000 default / 7000 Memory_In / 8000 Memory_Loop / 9000 Memory_Out /
    // 10000 Memory_Out_End.  2000/3000/5000 are the MEManim_happy/sad/bright
    // mood clips and must not restart the seated loop.
    if (type === 1000 || type === 2000 || type === 3000 || type === 5000) return false;
    if (type === 8000 && this.memoryLoopActive) return false;
    const group = { 8000: loop, 7000: 'MemoryIn', 9000: 'MemoryOut', 10000: 'MemoryOutEnd' }[type];
    if (!group || !this.hasMotion(group)) return false;
    if (type === 10000) {
      this.memoryLoopActive = false;
      return (await this.finishMemory({ blend })) > 0;
    }
    if (type === 7000 || type === 9000) this.memoryLoopActive = false;
    this.phase = 'memory';
    this.memoryEnding = null;
    this.clearMotionTimer();
    const epoch = this.motionEpoch;
    const fade = blend > 0 ? [blend, this.fadeFor(group)[1]] : null;
    const started = await this.playMotion(group, { loop: group === loop, fade });
    if (type === 7000 && started && epoch === this.motionEpoch) {
      const duration = motionDuration(this.model, group, 1.2);
      this.queueMotion(Math.max(180, (duration - .22) * 1000), () => {
        void this.playMotion(loop, { loop: true, priority: 2 });
      }, epoch);
    }
    return started;
  }

  async finishMemory({ blend } = {}) {
    if (!this.model || !this.memoryMode) return 0;
    if (!this.memoryEnding) {
      this.clearMotionTimer();
      this.phase = 'memory-end';
      this.setExpressionFlags(0);
      const group = this.hasMotion('MemoryOutEnd') ? 'MemoryOutEnd' : 'MemoryOut';
      const fade = blend > 0 ? [blend, this.fadeFor(group)[1]] : null;
      this.memoryEnding = this.playMotion(group, { fade }).then((started) => (
        started ? performance.now() + motionDuration(this.model, group, 1.5) * 1000 : 0
      ));
    }
    const ending = this.memoryEnding;
    const deadline = await ending;
    return this.memoryMode && this.memoryEnding === ending ? Math.max(0, deadline - performance.now()) : 0;
  }

  async exitMemory() {
    if (!this.memoryMode) return false;
    const ending = this.phase === 'memory-end';
    this.memoryMode = false;
    this.memoryEnding = null;
    this.stopLayers();
    this.setExpressionFlags(0, 0);
    this.clearMotionTimer();
    this.phase = 'exit';
    return ending ? true : this.playMotion('MemoryOut');
  }

  async resumeLayers() {
    if (!this.active || !this.model || this.memoryMode || this.monologueMode) return;
    if (await this.attachLayers()) this.scheduleLayerRotation();
  }

  /** 独白 / 抒情诗时闭嘴：动作自带的口型会跟着念，用户不想要。 */
  setMouthMuted(muted) {
    this.mouthMuted = Boolean(muted);
    if (!this.mouthMuted) return;
    this.mouth = this.mouthShape = this.mouthTarget = 0;
    this.muteMouthParams(this.model?.internalModel?.coreModel);
  }

  /** 把动作 / 音频分析器推动的所有口型参数压回 0（独白与抒情诗用）。 */
  muteMouthParams(core = this.model?.internalModel?.coreModel) {
    if (!core) return;
    for (const index of this.mouthParams || []) this.setParam(core, index, 0);
    // 模型没有 LipSync 组时 mouthParams 可能为空，至少兜住常见的嘴。
    if (!this.mouthParams?.length) {
      for (const id of ['ParamMouthOpenY', 'ParamMouthForm', 'ParamMouthSize', 'ParamJawOpen']) {
        this.setParam(core, this.paramIndex(id), 0);
      }
    }
  }

  async enterMonologue() {
    if (!this.model || this.memoryMode || !this.hasMotion('MonologueLoop')) return false;
    this.clearMotionTimer();
    this.monologueMode = true;
    this.phase = 'monologue';
    this.stopLayers();
    clearTimeout(this.layerTimer);
    this.layerTimer = 0;
    const epoch = this.motionEpoch;
    const started = await this.playMotion('MonologueLoop', { loop: true, priority: 2 });
    if (epoch !== this.motionEpoch) return false;
    if (!started) {
      await this.exitMonologue();
      return false;
    }
    this.setFocusSmooth({ zoom: 1.12, x: 0, y: 0.025 }, 480);
    return true;
  }

  async exitMonologue() {
    if (!this.monologueMode) return;
    this.clearMotionTimer();
    this.monologueMode = false;
    this.setFocusSmooth({ zoom: 1, x: 0, y: 0 }, 480);
    await this.playHome();
    if (!this.layersReady) void this.resumeLayers();
  }

  async previewMotion(group) {
    if (!this.ready || this.memoryMode || this.monologueMode || !this.hasMotion(group)) return false;
    this.clearMotionTimer();
    clearTimeout(this.layerTimer);
    this.stopLayers();
    this.phase = 'preview';
    const epoch = this.motionEpoch;
    const state = await this.playMotion(group);
    if (epoch !== this.motionEpoch) return false;
    const restore = async () => {
      // Give the home loop time to settle before the next ambient gesture.
      this.nextIdleActionAt = Math.max(this.nextIdleActionAt, performance.now() + 9_000);
      await this.playHome({ force: true });
      if (epoch === this.motionEpoch && !this.layersReady) void this.resumeLayers();
    };
    if (!state) await restore();
    else this.queueMotion(motionDuration(this.model, group, 2) * 1000, () => void restore(), epoch);
    return state;
  }

  resetMemoryCamera({ wide = false } = {}) {
    if (!this.memoryMode) return;
    this.memoryWide = wide;
    this.memoryFraming = null;
    this.setFocus({ zoom: 1, x: 0, y: 0 });
    this.scheduleFit();
  }

  setMemoryView(view = '', shot = null, duration = 720, channels = null) {
    if (!this.memoryMode) return;
    this.memoryWide = false;
    if (shot) {
      if (!this.memoryFraming) {
        const body = this.visibleDrawableBounds(this.model, { bodyOnly: true });
        if (!body) return;
        const face = this.visibleDrawableBounds(this.model, { only: FACE_DRAWABLE });
        this.memoryFraming = {
          body,
          x: face ? face.x + face.width * 0.5 : body.x + body.width * 0.5,
          y: face ? face.y + face.height * 0.43 : body.y + body.height * 0.25,
        };
      }
      const [x = 0, y = 0] = shot.position || [];
      // The game authors 100/250% Live2D scales; our base memory fit is
      // already close, so compress the extra zoom instead of applying 2.5x.
      const zoom = shot.zoom ? 1 + (Number(shot.zoom) - 1) * 0.52 : 1;
      const focus = { zoom, x: x * 0.019, y: -y * 0.008, rotation: shot.rotation };
      const update = channels ? Object.fromEntries(channels.map((key) => [key, focus[key]])) : focus;
      this.setFocusSmooth(update, duration, { partial: Boolean(channels) });
      return;
    }
    const name = String(view || '');
    const chest = /chest/i.test(name);
    const face = /face/i.test(name);
    const left = /left/i.test(name);
    const right = /right/i.test(name);
    if (face) {
      this.setFocusSmooth({ zoom: 1.72, x: left ? -0.18 : right ? 0.18 : 0, y: 0.15 }, 720);
    } else if (chest) {
      this.setFocusSmooth({ zoom: 1.36, x: left ? -0.17 : right ? 0.17 : 0, y: 0.045 }, 720);
    } else {
      this.setFocusSmooth({ zoom: 1.12, x: 0, y: 0.02 }, 720);
    }
  }

  async playExpression(group, { returnHome = true } = {}) {
    if (!this.hasMotion(group)) return false;
    this.clearMotionTimer();
    this.phase = 'expression';
    const epoch = this.motionEpoch;
    await this.playMotion(group, { priority: 5 });
    if (returnHome) {
      const duration = motionDuration(this.model, group, 1.2);
      this.queueMotion(Math.max(650, duration * 1000 + 180), () => {
        if (this.phase !== 'expression' || this.memoryMode) return;
        void this.playHome();
      }, epoch);
    }
    return true;
  }

  setExpressionFlags(flags, blend = 0.24) {
    const value = Number(flags) || 0;
    const duration = clamp(Number(blend) || 0, 0, 120) * 1000;
    if (value === this.expressionFlags && duration > 0) return;
    const now = performance.now();
    const previous = this.expressionWeights(now);
    this.expressionFlags = value;
    this.expressionMood = FLAG_TO_MOOD.find(([flag]) => value & flag)?.[1] || '';
    const target = {};
    if (this.expressionMood) target[this.expressionMood] = 1;
    if (value & 0x80000) target.tears = 1;
    this.expressionMix = { previous, target, start: now, duration };
  }

  expressionWeights(now) {
    const mix = this.expressionMix;
    if (!mix) return {};
    if (!mix.duration || now >= mix.start + mix.duration) return mix.target;
    const weight = clamp((now - mix.start) / mix.duration, 0, 1);
    const result = {};
    for (const mood of new Set([...Object.keys(mix.previous), ...Object.keys(mix.target)])) {
      result[mood] = (mix.previous[mood] || 0) * (1 - weight) + (mix.target[mood] || 0) * weight;
    }
    return result;
  }

  async startTalk() {
    // Memory has its own seated track. Only its lip sync and emotion overlay react to speech.
    if (!this.model || this.memoryMode || this.monologueMode) return;
    this.clearMotionTimer();
    const epoch = this.motionEpoch;
    this.phase = 'in';
    const started = await this.playMotion('TalkIn', { priority: 3 });
    if (epoch !== this.motionEpoch) return;
    if (!started) return this.talkLoop(epoch);
    const duration = motionDuration(this.model, 'TalkIn', 1.2);
    this.queueMotion(Math.max(150, (duration - 0.16) * 1000), () => void this.talkLoop(epoch), epoch);
  }

  async talkLoop(epoch = this.motionEpoch) {
    if (!this.active || epoch !== this.motionEpoch || !this.model) return;
    this.phase = 'loop';
    await this.playMotion('TalkLoop', { loop: true, priority: 3 });
  }

  async endTalk() {
    if (!this.model || !['in', 'loop'].includes(this.phase)) return;
    this.clearMotionTimer();
    const epoch = this.motionEpoch;
    this.phase = 'out';
    const restore = async () => {
      await this.playHome();
      if (epoch === this.motionEpoch && !this.layersReady) void this.resumeLayers();
    };
    const started = await this.playMotion('TalkOut', { priority: 3 });
    if (epoch !== this.motionEpoch) return;
    if (!started) return restore();
    const duration = motionDuration(this.model, 'TalkOut', 1.1);
    this.queueMotion(Math.max(180, (duration - 0.18) * 1000), () => void restore(), epoch);
  }

  async react(kind = 'smile') {
    const candidates = kind === 'tap'
      ? ['FaceSmile', 'FaceGlad', 'FaceBlushing']
      : ['FaceSurprise', 'FaceGlad', 'FaceSmile'];
    const group = candidates.find((name) => this.hasMotion(name));
    if (group) await this.playExpression(group, { returnHome: true });
  }

  setPointer(x, y, active = true) {
    this.pointer.x = clamp(x, -1, 1);
    this.pointer.y = clamp(y, -1, 1);
    this.pointer.active = Boolean(active);
  }

  setAnalyser(analyser, { active = false, sampleRate = 48000 } = {}) {
    const changed = this.analyser !== analyser;
    this.analyser = analyser || null;
    this.audioActive = Boolean(active);
    this.audioContextRate = Number(sampleRate) || 48000;
    if (analyser && changed) {
      this.freq = new Uint8Array(analyser.frequencyBinCount);
      this.wave = new Uint8Array(analyser.fftSize);
    } else if (!analyser) {
      this.freq = null;
      this.wave = null;
      this.mouthTarget = 0;
    }
  }

  setAudioActive(active) {
    this.audioActive = Boolean(active);
    if (!active) this.mouthTarget = 0;
  }

  cacheParameterIndices(core) {
    if (this.paramCore === core) return;
    this.paramCore = core;
    this.paramIndices = new Map();
    const count = core?.getParameterCount?.() || 0;
    for (let index = 0; index < count; index += 1) {
      const id = core.getParameterId(index);
      const name = id?._id?.s || String(id);
      if (name) this.paramIndices.set(name, index);
    }
    this.prepareLookBindings(core);
  }

  paramIndex(id) {
    return this.paramIndices.get(id) ?? -1;
  }

  setParam(core, index, value) {
    if (index < 0 || !Number.isFinite(value)) return;
    try { core.setParameterValueByIndex(index, value); } catch { /* noop */ }
  }

  addParam(core, index, amount) {
    if (index < 0 || !Number.isFinite(amount)) return;
    try {
      const value = core.getParameterValueByIndex(index);
      let min = Number(core.getParameterMinimumValueByIndex?.(index));
      let max = Number(core.getParameterMaximumValueByIndex?.(index));
      if (!Number.isFinite(min)) min = -1e9;
      if (!Number.isFinite(max)) max = 1e9;
      core.setParameterValueByIndex(index, Math.max(min, Math.min(max, value + amount)));
    } catch { /* noop */ }
  }

  prepareLookBindings(core) {
    const profile = this.character?.motionProfile?.look || {};
    const eyeScale = Number(this.character?.motionProfile?.memory?.eyeScale);
    const scale = Number.isFinite(eyeScale) ? eyeScale : 1;
    this.lookBindings = [];
    for (const [id, rawFactor] of Object.entries(profile.parameters || {})) {
      const index = this.paramIndex(id);
      const factor = Number(rawFactor);
      if (index < 0 || !Number.isFinite(factor)) continue;
      const factorScale = id.includes('EyeBall') ? scale : 1;
      this.lookBindings.push({
        index,
        factor,
        scale: factorScale,
        vertical: /Y(?:_X|2)?$/.test(id),
      });
    }
  }

  mouthValue(dt) {
    let target = 0;
    let shape = 0;
    if (this.audioActive && this.analyser && this.freq && this.wave) {
      try {
        this.analyser.getByteFrequencyData(this.freq);
        this.analyser.getByteTimeDomainData(this.wave);
        const binHz = this.audioContextRate / this.analyser.fftSize;
        const first = Math.max(1, Math.floor(120 / binHz));
        const last = Math.min(this.freq.length - 1, Math.ceil(4200 / binHz));
        let band = 0;
        let upper = 0;
        for (let index = first; index <= last; index += 1) {
          band += this.freq[index];
          if (index * binHz >= 900) upper += this.freq[index];
        }
        let square = 0;
        for (const sample of this.wave) {
          const value = (sample - 128) / 128;
          square += value * value;
        }
        const bandAverage = band / Math.max(1, last - first + 1) / 255;
        const rms = Math.sqrt(square / this.wave.length);
        // The game authors a per-character mouth gain (4–15, 8 = neutral); it is
        // applied here so quiet and loud characters lip-sync like in-game.
        const gain = clamp((Number(this.mouthGain) || 8) / 8, 0.4, 2);
        if (rms > 0.004) {
          target = clamp((rms * 4.8 + bandAverage * 0.8 - 0.035) * gain, 0, 1);
          shape = clamp(upper / Math.max(1, band) - 0.4, -0.4, 0.4) * target;
        }
      } catch { /* analyser gone */ }
    }
    this.mouthTarget = target;
    const smoothing = clamp(this.mouthSmoothing || 1, 0.4, 1.6);
    const response = 1 - Math.exp(-(target > this.mouth ? 34 : 17) * dt / smoothing);
    this.mouth += (target - this.mouth) * response;
    this.mouthShape += (shape - this.mouthShape) * response;
    if (this.mouth < 0.003) this.mouth = 0;
    return this.mouth;
  }

  applyExpression(core, now) {
    for (const [mood, weight] of Object.entries(this.expressionWeights(now))) {
      if (weight > 0.001) this.applyExpressionMood(core, mood, weight);
    }
  }

  applyExpressionMood(core, mood, weight) {
    const add = (id, value) => this.addParam(core, this.paramIndex(id), value * weight);
    if (mood === 'smile' || mood === 'glad' || mood === 'grin') {
      add('ParamEyeLSmile', 0.65);
      add('ParamEyeRSmile', 0.65);
      add('ParamMouthForm', 0.55);
      add('ParamBrowLY', 0.12);
      add('ParamBrowRY', 0.12);
      if (mood === 'glad') add('ParamCheek', 0.35);
    } else if (mood === 'sad') {
      add('ParamBrowLAngle', -0.45);
      add('ParamBrowRAngle', -0.45);
      add('ParamMouthForm', -0.55);
      add('ParamEyeLOpen', -0.14);
      add('ParamEyeROpen', -0.14);
    } else if (mood === 'angry') {
      add('ParamBrowLAngle', 0.55);
      add('ParamBrowRAngle', 0.55);
      add('ParamBrowLForm', 0.35);
      add('ParamBrowRForm', 0.35);
      add('ParamMouthForm', -0.55);
    } else if (mood === 'surprise') {
      add('ParamBrowLY', 0.3);
      add('ParamBrowRY', 0.3);
      add('ParamEyeLOpen', 0.18);
      add('ParamEyeROpen', 0.18);
      add('ParamMouthOpenY', 0.18);
    } else if (mood === 'blush') {
      add('ParamCheek', 0.78);
      add('ParamEyeLSmile', 0.25);
      add('ParamEyeRSmile', 0.25);
    } else if (mood === 'tears') {
      add('ParamTearsIn', 1);
    } else if (mood === 'close') {
      add('ParamEyeLOpen', -1);
      add('ParamEyeROpen', -1);
    } else if (mood === 'unique') {
      add('ParamEyeLSmile', 0.4);
      add('ParamEyeRSmile', 0.4);
      add('ParamMouthForm', 0.15);
      add('ParamCheek', 0.25);
    }
  }

  /** 显示 / 隐藏模型里自带的 MyPage 背景；桌宠设置里可切换。 */
  setBackdropVisible(visible) {
    const next = Boolean(visible);
    if (next === this.showBackdrop) return;
    this.showBackdrop = next;
    this.backdropCore = null;
    this.backdropIndices = [];
    this.backdropParts = [];
    if (next) this.restoreBackdrop();
    else this.hideBackdropDrawables();
    try { this.fit(); } catch { /* not ready */ }
  }

  restoreBackdrop() {
    const core = this.model?.internalModel?.coreModel;
    const data = core?._model?.drawables;
    if (!core || !this.backdropOriginals) return;
    for (const [index, opacity] of this.backdropOriginals) {
      try { if (data?.opacities) data.opacities[index] = opacity; } catch { /* optional */ }
    }
    for (const [index, opacity] of this.backdropPartOriginals || []) {
      try { core.setPartOpacityByIndex(index, opacity); } catch { /* optional */ }
    }
    this.backdropOriginals = null;
    this.backdropPartOriginals = null;
  }

  /**
   * 找出"纯特效部件"：整个部件里所有 drawable 都以 EF_ 开头（EF_Front / EF_Weapon /
   * EF_Back / Skill_EF_G …）。它们不是她身体的一部分，而是模型里烤着的场景特效，
   * 游戏里只在技能演出时露出来。
   *
   * 这些部件的可见度绑在动作曲线上、并且是"整块"翻转的：实测 CHR_000002 的
   * EF_Front 一次有 68~80 个 drawable 同时从 0 跳到 0.9（moya 雾气、Wp_ 武器光效），
   * 一帧就整片亮起来 —— 那就是肉眼看到的"背景闪一下"。
   *
   * 注意：必须按**父部件**分组，不能只按名字前缀猜。这些层里有大量 `_1` 副本
   * （EF_F_LU3_1、EF_Wp_A2_1 …），按名字挑会漏掉一半，剩下的照样闪。
   */
  collectEffectParts() {
    const core = this.model?.internalModel?.coreModel;
    this.effectCore = core || null;
    this.effectParts = [];
    this.patchCoreUpdate(core);
    if (!core?.getDrawableCount || !core?.getPartCount) return;
    const nameOf = (raw) => String(raw?.getString?.()?.s || raw?._id?.s || raw || '');
    const partCount = Number(core.getPartCount()) || 0;
    const drawableCount = Number(core.getDrawableCount()) || 0;
    const partIsEffect = new Map();
    for (let part = 0; part < partCount; part += 1) {
      let id = '';
      try { id = nameOf(core.getPartId(part)); } catch { id = ''; }
      // Skill_EF_G 这类也是纯特效（技能光效），一并算进来。
      partIsEffect.set(part, /^EF_/i.test(id) || /^Skill_EF/i.test(id));
    }
    const buckets = new Map();
    for (let index = 0; index < drawableCount; index += 1) {
      let part = -1;
      try { part = Number(core.getDrawableParentPartIndex(index)); } catch { part = -1; }
      if (part < 0 || !partIsEffect.get(part)) continue;
      let bucket = buckets.get(part);
      if (!bucket) {
        bucket = { part, members: [], snapshot: null, drawnMean: null, heldFrames: 0 };
        buckets.set(part, bucket);
      }
      bucket.members.push(index);
    }
    // 少于 2 个 drawable 的部件不参与：单个 drawable 的变化通常是有意的细节动作。
    this.effectParts = [...buckets.values()].filter((bucket) => bucket.members.length >= 2);
  }

  /**
   * 在 `coreModel.update()` 之后压制特效部件的整块突跳。
   *
   * 必须挂在 update 之后：drawable 的可见度每帧都由参数重新算出来，写在 update
   * 之前的任何值都会被覆盖（beforeModelUpdate / afterMotionUpdate 都拦不住）。
   * update 之后到渲染之间是唯一能改它的窗口。
   */
  patchCoreUpdate(core) {
    if (!core || typeof core.update !== 'function' || core.__anemoneEffectGuard) return;
    const original = core.update.bind(core);
    core.update = (...args) => {
      const result = original(...args);
      try { this.stabilizeEffectParts(); } catch { /* model may be closing */ }
      return result;
    };
    core.__anemoneEffectGuard = true;
  }

  /**
   * 逐帧给特效部件的可见度**限速**。
   *
   * 为什么不做"按住再释放"：上一版是发现突跳就把整块钉在上一帧值、8 帧后再放开。
   * 实测这本身会制造新的闪 —— 放开那一帧把累积的差值一次性倒出来，跨度比原来的
   * 突跳还大（真实应用里局部跳变从 4.67 涨到 29.03）。
   *
   * 现在的做法是纯粹的限速：每个成员每帧最多变化 MAX_STEP。突跳会被摊成几帧的
   * 平滑过渡，永远不存在"攒着一起放"的那一下。动作本身的渐变每帧本来就小于
   * MAX_STEP，完全不受影响。
   */
  stabilizeEffectParts() {
    // 运行时可关：用 __anemoneEffectGuard = false 做 A/B 对照测量，不影响正常使用。
    if (typeof window !== 'undefined' && window.__anemoneEffectGuard === false) return;
    const core = this.model?.internalModel?.coreModel;
    if (!core || core !== this.effectCore || !this.effectParts.length) return;
    const data = core._model?.drawables;
    if (!data?.opacities) return;
    // 每帧最多走 0.10：60fps 下 0.6 的满幅翻转约 6 帧（100ms）走完。
    // 实测依据（真实 Electron、四只角色、同进程 A/B）：0.10 把整块翻转从 70 次降到 11 次；
    // 收紧到 0.06 反而升到 20 次 —— 限制太严会让"被压住的差值"越积越多，
    // 松手那一刻又成一次跳。0.10 是实测的均衡点。
    const MAX_STEP = 0.10;
    for (const entry of this.effectParts) {
      const count = entry.members.length;
      if (!entry.snapshot || entry.snapshot.length !== count) entry.snapshot = new Float32Array(count);
      for (let k = 0; k < count; k += 1) {
        const index = entry.members[k];
        const value = Number(data.opacities[index]) || 0;
        const previous = entry.snapshot[k];
        const delta = value - previous;
        if (delta > MAX_STEP) data.opacities[index] = previous + MAX_STEP;
        else if (delta < -MAX_STEP) data.opacities[index] = previous - MAX_STEP;
        entry.snapshot[k] = Number(data.opacities[index]) || 0;
      }
    }
  }

  hideBackdropDrawables() {
    const core = this.model?.internalModel?.coreModel;
    const data = core?._model?.drawables;
    if (!core?.getDrawableCount || !data?.opacities) return;
    // 用户选择「显示背景」时不隐藏，但**仍然要把背景索引算出来**：
    // 主页构图需要排除背景层来量"她本人"的包围盒（否则中心被带偏，人物看着偏右）。
    // 只是不把它们写进 opacities 而已。
    const keepVisible = Boolean(this.showBackdrop);
    // 很多角色的模型里烤了一整张“背景/相框”图层（EF_bg_*、EF_background_*、带错字的
    // EF_ackground_* …）。游戏里只在技能演出时露出来，摆到桌面上就是一整块矩形底。
    const BACKDROP = /^(?:ef[_-])?(?:bg|ackground|background|backdrop|ground|grass|sky|cloud|kumo|moya|stage|frame|window|tree|shadow|back$)/i;
    if (this.backdropCore !== core) {
      this.backdropCore = core;
      this.backdropIndices = [];
      this.backdropParts = [];
      const aggressive = Number(this.character?.number) >= 154;
      const count = Number(core.getDrawableCount()) || 0;
      const parts = new Set();
      // 整块背景往往是一个「部件」（background / EF_background_base / …），
      // 只关 drawable 会留下天空、树影、地面。部件按名字关掉更彻底。
      const partCount = Number(core.getPartCount?.() || 0);
      const hiddenPartIndices = new Set();
      for (let index = 0; index < partCount; index += 1) {
        try {
          const raw = core.getPartId(index);
          const id = String(raw?.getString?.()?.s || raw?._id?.s || raw || '');
          if (BACKDROP.test(id)) hiddenPartIndices.add(index);
        } catch { /* part is optional */ }
      }
      for (let index = 0; index < count; index += 1) {
        try {
          const raw = core.getDrawableId(index);
          const id = String(raw?.getString?.()?.s || raw?._id?.s || raw || '').toLowerCase();
          let matched = aggressive ? id.startsWith('ef_') : (BACKDROP.test(id) || this.backdropDrawableIds.has(id));
          if (!matched && hiddenPartIndices.size) {
            try {
              matched = hiddenPartIndices.has(Number(core.getDrawableParentPartIndex(index)));
            } catch { /* parent is optional */ }
          }
          if (matched) {
            this.backdropIndices.push(index);
            if (aggressive) {
              try { parts.add(Number(core.getDrawableParentPartIndex(index))); } catch { /* optional */ }
            }
          }
        } catch { /* drawable is optional */ }
      }
      for (const index of hiddenPartIndices) parts.add(index);
      this.backdropParts = [...parts].filter((index) => Number.isInteger(index) && index >= 0);
      // 背景层被藏掉之后可见范围会变小，重新适配一次，别让她缩在角落里。
      if (!keepVisible && this.backdropIndices.length) {
        const refit = () => { try { this.fit(); } catch { /* not ready */ } };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refit);
      }
    }
    if (keepVisible) return;
    for (const index of this.backdropIndices) {
      // These are the painted rectangular "back" layers baked into a few newer
      // character models. The game only reveals them during skill effects; on
      // the home/memory stages they otherwise look like a pasted picture frame.
      if (!this.backdropOriginals) {
        this.backdropOriginals = new Map();
        this.backdropPartOriginals = new Map();
      }
      if (!this.backdropOriginals.has(index)) this.backdropOriginals.set(index, Number(data.opacities[index]) || 0);
      data.opacities[index] = 0;
    }
    for (const index of this.backdropParts || []) {
      try {
        if (this.backdropPartOriginals) {
          if (!this.backdropPartOriginals.has(index)) {
            this.backdropPartOriginals.set(index, Number(core.getPartOpacityByIndex?.(index)) || 0);
          }
        }
        core.setPartOpacityByIndex(index, 0);
      } catch { /* part is optional */ }
    }
  }

  installOverlay(model) {
    const core = model?.internalModel?.coreModel;
    if (!core?.setParameterValueByIndex) return;
    this.cacheParameterIndices(core);
    const eyeLeft = this.paramIndex('ParamEyeLOpen');
    const eyeRight = this.paramIndex('ParamEyeROpen');
    const eyeBallX = this.paramIndex('ParamEyeBallX');
    const eyeBallY = this.paramIndex('ParamEyeBallY');
    const settings = model.internalModel.settings;
    const lipSyncIds = settings?.lipSyncIds || settings?.json?.Groups?.find((group) => group.Name === 'LipSync')?.Ids || [];
    const mouthForm = this.paramIndex('ParamMouthForm');
    const jawOpen = this.paramIndex('ParamJawOpen');
    const authoredMouth = lipSyncIds.map((id) => this.paramIndex(String(id))).filter((index) => index >= 0 && index !== mouthForm);
    const mouthOpen = authoredMouth.length ? authoredMouth : [this.paramIndex('ParamMouthOpenY'), jawOpen].filter((index) => index >= 0);
    // 闭嘴时要把所有会改变嘴形的参数一起按住：只关 MouthOpen 时，动作里的
    // MouthForm / MouthSize 仍会让嘴一张一合。
    const muteIds = ['ParamMouthOpenY', 'ParamMouthForm', 'ParamMouthSize', 'ParamJawOpen', ...lipSyncIds.map(String)];
    this.mouthParams = [...new Set(muteIds.map((id) => this.paramIndex(id)).filter((index) => index >= 0))];
    this.lastOverlayAt = performance.now();
    const handler = () => {
      // The outgoing model can still draw while its replacement prepares.
      if (model !== this.model) return;
      this.hideBackdropDrawables();
      const now = performance.now();
      const dt = Math.min(0.08, Math.max(0.001, (now - this.lastOverlayAt) / 1000));
      this.lastOverlayAt = now;
      const t = now / 1000;
      const authoredLook = this.memoryMode || this.monologueMode || this.phase === 'preview';
      const targetX = authoredLook ? 0 : this.pointer.active ? this.pointer.x * 0.42 : Math.sin(t * 0.31) * 0.11;
      const targetY = authoredLook ? 0 : this.pointer.active ? this.pointer.y * 0.34 : Math.sin(t * 0.23 + 1.4) * 0.06;
      const response = 1 - Math.exp(-8.5 * dt);
      this.gaze.x += (targetX - this.gaze.x) * response;
      this.gaze.y += (targetY - this.gaze.y) * response;
      if (this.lookBindings.length) {
        for (const binding of this.lookBindings) {
          this.addParam(core, binding.index, (binding.vertical ? this.gaze.y : this.gaze.x) * binding.factor * binding.scale);
        }
      } else {
        this.addParam(core, eyeBallX, this.gaze.x);
        this.addParam(core, eyeBallY, this.gaze.y);
      }
      if (now >= this.nextBlinkAt) {
        this.lastBlinkAt = now;
        this.nextBlinkAt = now + 3000 + Math.random() * 4200;
      }
      const blinkPhase = (now - this.lastBlinkAt) / 185;
      if (!authoredLook && blinkPhase >= 0 && blinkPhase < 1) {
        const openness = 1 - Math.sin(blinkPhase * Math.PI) * 0.97;
        try {
          if (eyeLeft >= 0) core.setParameterValueByIndex(eyeLeft, core.getParameterValueByIndex(eyeLeft) * openness);
          if (eyeRight >= 0) core.setParameterValueByIndex(eyeRight, core.getParameterValueByIndex(eyeRight) * openness);
        } catch { /* noop */ }
      }
      this.applyExpression(core, now);
      if (this.mouthMuted) {
        this.mouth = 0;
        this.mouthShape = 0;
        this.mouthTarget = 0;
        // 表情通道可能在 motion 之后又写了嘴形，这里在 core 更新前最后压一次。
        this.muteMouthParams(core);
      }
      const mouth = this.mouthMuted ? 0 : this.mouthValue(dt);
      if (mouth > 0.004) {
        const open = Math.min(0.92, mouth * 0.94);
        try {
          for (const index of mouthOpen) {
            const max = core.getParameterMaximumValueByIndex?.(index) || 1;
            const value = open * max * (index === jawOpen ? 0.72 : 1);
            core.setParameterValueByIndex(index, Math.max(core.getParameterValueByIndex(index), value));
          }
          this.addParam(core, mouthForm, this.mouthShape * 0.36);
        } catch { /* noop */ }
      }
    };
    model.__anemoneOverlay = handler;
    model.internalModel.on('beforeModelUpdate', handler);
  }

  /** 标记"有动静"，紧接着的几秒保持满帧。 */
  markBusy() {
    this.lastBusyAt = performance.now();
    // 冻结状态下任何交互都要立刻解冻，不能等 watchdog。
    if (this.frozenNow) this.thaw();
  }

  /** 让外部把"是否正在放歌"告诉 live2d；返回 true 时禁止冻结。 */
  setPlayingProbe(probe) {
    this.playingProbe = typeof probe === 'function' ? probe : null;
  }

  /**
   * 数一下屏幕刷新率。
   *
   * 这一步是"卡顿"的关键：Pixi 的 ticker.maxFPS 是用取模补偿来跳帧的，
   * 只有 maxFPS 能整除刷新率时才出帧均匀。144Hz 屏上设 60fps 会得到
   * 20.7ms / 13.8ms 交替（实测平均 47fps、标准差 8ms），看起来就是一顿一顿。
   * 所以所有帧率都要换算成"刷新率 ÷ 整数"。
   */
  measureRefreshRate(frames = 40) {
    if (typeof requestAnimationFrame !== 'function') return;
    const times = [];
    const tick = (t) => {
      times.push(t);
      if (times.length < frames) { requestAnimationFrame(tick); return; }
      const gaps = [];
      for (let i = 1; i < times.length; i += 1) gaps.push(times[i] - times[i - 1]);
      gaps.sort((a, b) => a - b);
      // 直接取最小/中位数都不可靠：
      //   最小值会被时间戳抖动骗到（量出 156Hz 其实是 144Hz）；
      //   中位数会被启动期漏帧拉低（量出 71Hz 其实是 145Hz）。
      // 做法：以最小间隔为基准，先去掉明显漏帧（>1.6 倍）的样本，再取中位数。
      const base = gaps[0] || 0;
      if (!base) return;
      const clean = gaps.filter((gap) => gap <= base * 1.6);
      const median = clean[Math.floor(clean.length / 2)] || base;
      if (median > 0) this.refreshHz = Math.round((1000 / median) * 10) / 10;
    };
    requestAnimationFrame(tick);
  }

  /** 把目标帧率吸附到刷新率的整数分频上，出帧才均匀。 */
  paceFps(target) {
    const want = Number(target) || 0;
    if (want <= 0) return 0;
    const hz = this.refreshHz;
    if (!hz || hz < 20) return want;
    const divisor = Math.max(1, Math.round(hz / want));
    return Math.round((hz / divisor) * 100) / 100;
  }

  /** 现在该不该冻结：只在"真的没人看"的时候成立。 */
  shouldFreeze(now = performance.now()) {
    if (!this.active || !this.app) return false;
    if (!this.freezeAfterMs) return false;
    // 注意：这里**不能**因为 frozenNow 就直接返回 true。
    // 否则看门狗永远认为"该冻着"，放歌、点她、切动作都解不开冻。
    if (this.coverFps) return false;          // 已被遮挡降帧接管，别再叠一层
    if (this.audioActive) return false;       // 正在出声：口型要跟着动
    if (this.playingProbe?.()) return false;  // 正在放歌：同样要动
    if (this.memoryMode || this.monologueMode) return false;
    // 回忆 / 独白 / 预览 / 换人过场都要保持流畅。
    if (['memory', 'memory-end', 'monologue', 'preview', 'expression', 'in', 'loop', 'out', 'exit'].includes(this.phase)) {
      return false;
    }
    return now - (this.lastBusyAt || 0) > this.freezeAfterMs;
  }

  freeze() {
    if (this.frozenNow || !this.app) return;
    this.frozenNow = true;
    // 停 ticker 之前先把这个状态画出来：停帧之后屏幕上留的就是这一帧，
    // 绝不能让合成器停在"刚清空、还没画"的那一帧上。
    try { this.app.render(); } catch { /* renderer not ready */ }
    try { this.app.ticker.stop(); } catch { /* not ready */ }
    this.startFreezeWatchdog();
  }

  thaw() {
    if (!this.frozenNow) return;
    this.frozenNow = false;
    this.stopFreezeWatchdog();
    try {
      if (this.active && this.app) {
        this.app.ticker.start();
        // 解冻后的第一帧立刻补上，别等 ticker 的下一个节拍——否则屏幕上会先
        // 空一帧（这张画布在冻结期间可能已经被合成器回收）。
        this.app.render();
      }
    } catch { /* not ready */ }
  }

  /**
   * ticker 停掉之后 frameTick 不再运行，没人能判断"该不该解冻"。
   * 用一个 1s 的轻量定时器看着：条件不再成立就 thaw，代价可以忽略。
   */
  startFreezeWatchdog() {
    if (this.freezeWatchdog) return;
    this.freezeWatchdog = setInterval(() => {
      if (!this.frozenNow) return;
      if (this.shouldFreeze(performance.now())) return;
      this.lastBusyAt = performance.now();
      this.thaw();
    }, 1000);
    this.freezeWatchdog.unref?.();
  }

  stopFreezeWatchdog() {
    if (!this.freezeWatchdog) return;
    clearInterval(this.freezeWatchdog);
    this.freezeWatchdog = 0;
  }

  /**
   * 静止降帧：人偶站着一动不动时，60fps 和 30fps 的呼吸/眨眼肉眼几乎分不出来，
   * 但 GPU 占用差一倍。有空闲 4 秒以上就降到 30fps，任何交互都会立刻回到满帧。
   */
  applyIdleFps(now) {
    const ticker = this.app?.ticker;
    if (!ticker) return;
    // 先看要不要直接冻结——比"降到几帧"更省，静止的壁纸完全不重绘。
    if (this.shouldFreeze(now)) {
      this.freeze();
      return;
    }
    if (this.frozenNow) this.thaw();
    // 注意：不能要求 phase === 'idle'。角色平时播的是 HomeIdle 循环，
    // phase 一直是 'action'，那样降帧永远不生效，等于全速空转。
    // 只按"多久没有交互/一次性动作"来判断；回忆与独白需要满帧，排除掉。
    const idle = now - (this.lastBusyAt || 0) > 4_000
      && !this.memoryMode
      && !this.monologueMode;
    // 被别的窗口盖住时（coverFps 有值）优先降到最低，用户反正看不见。
    // 帧率吸附到刷新率的整数分频，出帧才均匀（见 initRenderer 里的说明）。
    const target = this.paceFps(this.coverFps || (idle ? this.idleFps : this.maxFPS));
    /**
     * 只有"档位真的变了"才写 maxFPS。
     *
     * Pixi 的 Ticker 在 maxFPS 变化时会重算节流相位：`currentTime - (delta % minElapsedMS)`
     * 那一项一变，下一次 tick 的 delta 就被放大或吞掉一帧。实测抖动模式下帧间隔
     * p90 = 143ms、最大 175ms（正常 ~44ms），观感就是背景一顿一亮。
     *
     * 所以：
     *   1. 目标帧率和当前一致时立刻返回，绝不重复赋值（以前是原地赋同一个值也照写）；
     *   2. 加一个迟滞：满帧→低帧要等 idle 持续够久，低帧→满帧要真的有事发生，
     *      避免在阈值附近来回抖（60↔30↔60 一次就够闪两下）。
     */
    if (target === this.fpsTarget) return;
    const rising = target > this.fpsTarget;
    const nowMs = Number(now) || 0;
    // 往上跳（回到满帧）要有一点冷却：交互会连续触发 markBusy，别每一帧都升一次。
    if (rising && nowMs - (this.fpsChangedAt || 0) < 320) return;
    // 往下跳（降帧）也要有冷却，避免 idle 判定在临界点反复横跳。
    if (!rising && nowMs - (this.fpsChangedAt || 0) < 900) return;
    this.fpsTarget = target;
    this.fpsChangedAt = nowMs;
    if (ticker.maxFPS !== target) ticker.maxFPS = target;
  }

  /** 目标帧率 → 最接近"刷新率 ÷ 整数"的帧率（Pixi 的节流器只有整除时才均匀）。 */
  renderDivisor(target) {
    const want = Number(target) || 0;
    if (want <= 0) return 1;
    const hz = this.refreshHz;
    if (!hz || hz < 20) return 1;
    return Math.max(1, Math.round(hz / want));
  }

  /** 见 renderDivisor：返回吸附后的帧率绝对值。 */
  paceFps(target) {
    const want = Number(target) || 0;
    if (want <= 0) return 0;
    const hz = this.refreshHz;
    if (!hz || hz < 20) return want;
    return Math.round((hz / this.renderDivisor(want)) * 100) / 100;
  }

  frameTick(now = performance.now()) {
    if (this.stepScale(now)) this.fit();
    this.stepAppearance(now);
    this.idleTick(now);
    this.watchHome(now);
    this.applyIdleFps(now);
  }

  idleTick(now = performance.now()) {
    if (!this.active || this.phase !== 'idle' || !this.model || this.memoryMode || this.monologueMode) return;
    if (!this.ready || now < this.nextIdleActionAt) return;
    // The gesture's own length decides when the next one may start; scheduling
    // here would fire again immediately after a long IdleAction ends.
    this.nextIdleActionAt = now + 60_000;
    if (!this.hasMotion('IdleAction')) return;
    void this.playIdleAction();
  }

  /**
   * A one-shot gesture between MyPage loops: the game punctuates the idle cycle
   * with these, then settles back into a loop with a long cross-fade.
   */
  async playIdleAction() {
    if (!this.model || this.phase !== 'idle' || this.memoryMode || this.monologueMode) return;
    this.clearMotionTimer();
    const epoch = this.motionEpoch;
    this.phase = 'action';
    const started = await this.playMotion('IdleAction', { priority: 3 });
    if (epoch !== this.motionEpoch) return;
    if (!started) {
      this.phase = 'idle';
      this.nextIdleActionAt = performance.now() + 11_000 + Math.random() * 12_000;
      return;
    }
    const duration = motionDuration(this.model, 'IdleAction', 2.2);
    this.queueMotion(duration * 1000 + 140, () => {
      if (this.phase !== 'action') return;
      this.phase = 'idle';
      // Leave a long, quiet stretch of plain idle before the next gesture, so a
      // 12 s authored action does not dominate the home screen.
      this.nextIdleActionAt = performance.now() + 22_000 + Math.random() * 25_000;
      void this.playHome();
    }, epoch);
  }

  // Safety net: if a motion was released without a path back to the loop (an
  // interrupted voice, a route change, a failed load) the stage would freeze.
  watchHome(now) {
    if (!this.active || !this.ready || !this.model || !this.bodyGroup) return;
    if (this.phase !== 'idle' || this.memoryMode || this.monologueMode) {
      this.frozenSince = 0;
      return;
    }
    const manager = this.motionManager();
    if (!manager) return;
    let finished = true;
    try { finished = manager.isFinished(); } catch { finished = true; }
    if (!finished) {
      this.frozenSince = 0;
      return;
    }
    if (!this.frozenSince) {
      this.frozenSince = now;
      return;
    }
    if (now - this.frozenSince < 900) return;
    this.frozenSince = 0;
    void this.playHome({ force: true });
  }

  destroy() {
    this.destroyed = true;
    this.ready = false;
    this.active = false;
    this.loadToken += 1;
    this.stopFreezeWatchdog();
    try { this.app?.ticker?.stop(); } catch { /* not ready */ }
    this.frozenNow = false;
    this.clearMotionTimer();
    clearTimeout(this.layerTimer);
    this.layerTimer = 0;
    this.stopLayers();
    if (this.resizeFrame) cancelAnimationFrame(this.resizeFrame);
    if (this.focusFrame) cancelAnimationFrame(this.focusFrame);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.host.removeEventListener('pointermove', this._pointerMove);
    this.host.removeEventListener('pointerleave', this._pointerLeave);
    this.host.removeEventListener('click', this._hostClick);
    const canvas = this.app?.canvas;
    if (canvas && this._onContextLost) canvas.removeEventListener('webglcontextlost', this._onContextLost);
    if (canvas && this._onContextRestored) canvas.removeEventListener('webglcontextrestored', this._onContextRestored);
    if (this._onVisibility) document.removeEventListener('visibilitychange', this._onVisibility);
    this._onContextLost = null;
    this._onContextRestored = null;
    this._onVisibility = null;
    this.appliedSizeKey = '';
    this.effectParts = [];
    this.effectCore = null;
    if (this.fadeSettleTimers) {
      this.fadeSettleTimers = new WeakMap();
    }
    const models = new Set([this.model, this.presentedModel]);
    this.model = null;
    this.presentedModel = null;
    for (const model of models) this.destroyModel(model);
    if (this.app) {
      try { this.app.destroy(true, { children: true }); } catch { /* noop */ }
    }
    this.app = null;
  }
}
