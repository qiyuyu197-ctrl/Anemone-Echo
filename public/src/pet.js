import { $, clamp, esc, fetchJson, restoreDesktopPreferences, Storage } from './util.js';
import { Live2DActor } from './live2d.js';
import { AudioBus } from './audio.js';
import { bindPetDialogue, PROACTIVE_INTERVAL_DEFAULT } from './pet-dialogue.js';
import { sfx } from './sfx.js';
import { normalizeVoiceLang, mypageVoiceUrl, characterHasUsVoice } from './voice-lang.js';
import {
  FONT_SCALE_MIN, FONT_SCALE_MAX, applyFontScale, normalizeFontScale, readFontScale, saveFontScale,
} from './font-scale.js';

const params = new URLSearchParams(location.search);
const desktop = Boolean(window.anemone?.desktop);
if (!desktop || params.get('bg') === '1') document.body.classList.add('is-web');
document.body.classList.toggle('is-desktop', desktop);

const DEFAULT_SETTINGS = {
  scale: 100,
  alwaysOnTop: true,
  sfx: true,
  voice: true,
  bubbleFont: 18,
  showBackdrop: true,
};
const state = {
  characters: [],
  byId: new Map(),
  character: null,
  actor: null,
  audio: null,
  settings: { ...DEFAULT_SETTINGS },
  bubbleTimer: 0,
  loadingToken: 0,
  dragging: false,
  dragStarted: false,
  holdTimer: 0,
  pressPoint: null,
  moved: false,
  // 她实际占的那块区域（由 Live2D 的 fit 计算给出），拖动和点击只在这块内生效。
  modelBounds: null,
  suppressClick: false,
  dialogue: null,
  suspended: false,
  greetingTimer: 0,
  hintShown: false,
  // 语音语种跟主窗口共用 anemone.voiceLang，改一边两边都变。
  voiceLang: normalizeVoiceLang(Storage.read('voiceLang', 'jp')),
  // 界面字号同样与主窗口共用。
  fontScale: readFontScale(),
};

const els = {
  stage: $('#petStage'),
  host: $('#petActor'),
  fallback: $('#petFallback'),
  loading: $('#petLoading'),
  bubble: $('#petBubble'),
  bubbleName: $('#petBubbleName'),
  bubbleText: $('#petBubbleText'),
  tools: $('.pet-tools'),
  toolsZone: $('#petToolsZone'),
  switchBtn: $('#petSwitch'),
  settingsBtn: $('#petSettings'),
  pinBtn: $('#petPin'),
  hideBtn: $('#petHide'),
  settingsSheet: $('#petSettingsSheet'),
  pickerSheet: $('#petPickerSheet'),
  picker: $('#petPicker'),
  pickerSearch: $('#petPickerSearch'),
  scale: $('#petScale'),
  scaleValue: $('#petScaleValue'),
  fontSize: $('#petFontSize'),
  fontValue: $('#petFontValue'),
  fontScale: $('#petFontScale'),
  fontScaleValue: $('#petFontScaleValue'),
  voiceLang: $('#petVoiceLang'),
  alwaysOnTop: $('#petAlwaysOnTop'),
  sfxToggle: $('#petSfx'),
  proactive: $('#petProactive'),
  proactiveInterval: $('#petProactiveInterval'),
  proactiveIntervalValue: $('#petProactiveIntervalValue'),
  backdrop: $('#petBackdrop'),
  openMain: $('#petOpenMain'),
  toast: $('#petToast'),
};

function readSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem('anemone.petSettings') || '{}');
    const queryScale = Number(params.get('scale'));
    // v1 的默认气泡字号太小（13/16），升级时统一抬到 18；用户之后再改就照他改的。
    const version = Number(stored.version) || 1;
    const storedFont = clamp(Number(stored.bubbleFont) || 18, 12, 28);
    return {
      scale: Number.isFinite(queryScale) && queryScale > 0
        ? clamp(queryScale, 55, 240)
        : clamp(Number(stored.scale) || 100, 55, 240),
      alwaysOnTop: stored.alwaysOnTop !== false,
      sfx: stored.sfx !== false,
      voice: stored.voice !== false,
      bubbleFont: version >= 2 ? storedFont : Math.max(18, storedFont),
      showBackdrop: stored.showBackdrop !== false,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem('anemone.petSettings', JSON.stringify({ ...state.settings, version: 2 }));
  } catch { /* noop */ }
}

/** 气泡字号跟着设置走，其它桌宠文字按同一比例缩放。 */
function applyBubbleFont() {
  const size = clamp(Number(state.settings.bubbleFont) || 18, 12, 28);
  document.documentElement.style.setProperty('--pet-bubble-font', `${size}px`);
  document.documentElement.style.setProperty('--pet-ui-scale', String(Math.max(0.85, size / 13)));
}

function syncFontUi() {
  if (!els.fontSize) return;
  els.fontSize.value = String(state.settings.bubbleFont);
  if (els.fontValue) els.fontValue.textContent = `${state.settings.bubbleFont}px`;
}

/** 界面字号：与主界面共用 anemone.fontScale，改动会通过 storage 事件互通。 */
function syncFontScaleUi() {
  if (!els.fontScale) return;
  els.fontScale.min = String(FONT_SCALE_MIN);
  els.fontScale.max = String(FONT_SCALE_MAX);
  els.fontScale.value = String(state.fontScale);
  if (els.fontScaleValue) els.fontScaleValue.textContent = `${state.fontScale}%`;
}

function setFontScale(percent, { persist = false } = {}) {
  state.fontScale = normalizeFontScale(percent);
  if (persist) saveFontScale(state.fontScale);
  else applyFontScale(state.fontScale);
  syncFontScaleUi();
  return state.fontScale;
}

/** 语种按钮的激活态；本角色没有英配时把英语按钮标灰。 */
function syncVoiceLangUi() {
  if (!els.voiceLang) return;
  const hasUs = Boolean(state.character?.voicesUs?.length);
  for (const button of els.voiceLang.querySelectorAll('button[data-value]')) {
    const id = normalizeVoiceLang(button.dataset.value);
    button.classList.toggle('is-active', id === state.voiceLang);
    button.setAttribute('aria-pressed', String(id === state.voiceLang));
    if (id === 'us') {
      button.disabled = !hasUs;
      button.title = hasUs ? '' : '这位角色没有英语配音';
    }
  }
}

function setVoiceLang(value) {
  const next = normalizeVoiceLang(value);
  if (next === 'us' && !state.character?.voicesUs?.length) return;
  state.voiceLang = next;
  Storage.write('voiceLang', next);
  syncVoiceLangUi();
  toast(next === 'us' ? '桌宠语音：英语配音' : '桌宠语音：日语原声');
  // 立刻用新语种说一句，确认真的换了。
  if (next === 'us') speak();
}

function normalizeAssetPath(value) {
  const text = String(value || '');
  if (!text) return '';
  if (/^(?:https?:|data:|\/)/i.test(text)) return text;
  return `/assets/memento/${text.replace(/^\.\//, '')}`;
}

/* ---- 工具按钮：默认隐藏，点她才出现 ---- */
let toolsTimer = 0;
function revealTools(hold = 4500) {
  if (!els.tools) return;
  els.tools.classList.add('is-open');
  clearTimeout(toolsTimer);
  if (hold > 0) toolsTimer = setTimeout(() => els.tools?.classList.remove('is-open'), hold);
}

function hideTools(delay = 0) {
  clearTimeout(toolsTimer);
  if (!els.tools) return;
  if (delay > 0) toolsTimer = setTimeout(() => els.tools?.classList.remove('is-open'), delay);
  else els.tools.classList.remove('is-open');
}

function toast(text, ms = 2400) {
  clearTimeout(state.toastTimer);
  els.toast.textContent = text;
  els.toast.hidden = false;
  state.toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

/**
 * 气泡固定在右侧独立的一条里（和 lucky-koi 一样），不再为了躲气泡推动立绘。
 * 这里只负责把用户设定的缩放应用到角色身上。
 */
const BUBBLE_ANCHOR = { idle: 0.5, talking: 0.5 };
const BUBBLE_SCALE = { idle: 1, talking: 1 };
let anchorAnimFrame = 0;
function shiftForBubble(talking) {
  const actor = state.actor;
  if (!actor?.setDisplayScale) return;
  const baseScale = (state.settings.scale / 100) * (talking ? BUBBLE_SCALE.talking : BUBBLE_SCALE.idle);
  actor.setDisplayScale(baseScale);
  if (typeof actor.setFraming === 'function') actor.setFraming({ anchorX: BUBBLE_ANCHOR.idle });
}

function showBubble(text, name = state.character?.name || '', { typing = false } = {}) {
  if (state.suspended) return;
  clearTimeout(state.greetingTimer);
  /**
   * 打字机每推进一个字都会调进来（typing: true）。
   * 这种调用只管换字，不能重置"7 秒后收起"的计时器 —— 否则字多的句子永远收不起来；
   * 句子出完后 hideBubbleSoon() 会重新起一个短计时。
   */
  if (!typing) clearTimeout(state.bubbleTimer);
  els.bubbleName.textContent = name;
  els.bubbleText.textContent = text;
  els.bubble.hidden = false;
  shiftForBubble(true);
  if (typing) return;
  state.bubbleTimer = setTimeout(() => {
    els.bubble.hidden = true;
    shiftForBubble(false);
  }, 7000);
}

function hideBubbleSoon() {
  clearTimeout(state.bubbleTimer);
  state.bubbleTimer = setTimeout(() => {
    els.bubble.hidden = true;
    shiftForBubble(false);
  }, 2800);
}

function setLoading(on, text = '唤醒桌宠…') {
  els.loading.classList.toggle('is-done', !on);
  const p = els.loading.querySelector('p');
  if (p) p.textContent = text;
}

function storedCharacterId() {
  const fromQuery = params.get('character');
  if (fromQuery) return fromQuery;
  try {
    const stored = JSON.parse(localStorage.getItem('anemone.petCharacter') || '{}');
    if (stored.id) return stored.id;
  } catch { /* noop */ }
  return 'CHR_000002';
}

function chooseDefaultCharacter() {
  return state.byId.get(storedCharacterId())
    || state.characters.find((character) => character.hasModel)
    || state.characters[0]
    || null;
}

async function loadCharacter(character, { syncStorage = false } = {}) {
  if (!character || !character.hasModel) {
    toast('这一位角色的素材还没有解包。');
    return;
  }
  if (state.actor?.character?.id === character.id && state.actor?.ready && state.character?.id === character.id) {
    return;
  }
  const token = ++state.loadingToken;
  stopVoice();
  clearTimeout(state.greetingTimer);
  clearTimeout(state.bubbleTimer);
  state.character = character;
  syncVoiceLangUi();
  state.dialogue.characterChanged();
  els.bubble.hidden = true;
  shiftForBubble(false);
  els.host.style.visibility = 'hidden';
  els.fallback.hidden = true;
  state.actor?.setActive(false);
  setLoading(true, `唤醒${character.name}…`);
  if (syncStorage) {
    try {
      localStorage.setItem('anemone.petCharacter', JSON.stringify({
        id: character.id, name: character.name, thumb: character.thumb, scale: state.settings.scale,
      }));
    } catch { /* noop */ }
  }
  try {
    if (!state.actor) {
      state.actor = new Live2DActor(els.host, { maxFPS: 36, resolution: 1.4, hideBackdrop: state.settings.showBackdrop === false });
      // 桌宠是透明窗口：只显示她本人，整只按舞台比例放进来（不裁切、不额外放大）。
      state.actor.setFraming({ mode: 'fit', anchorX: 0.5 });
      state.actor.setHandlers({
        onFit: (fit) => { state.modelBounds = fit?.screenBounds || null; },
      });
      state.actor.setFocus({ zoom: 1, x: 0, y: 0.02 });
      state.actor.setDisplayScale(state.settings.scale / 100, { animate: false });
    }
    const loaded = await state.actor.load(character, { fadeIn: true });
    if (!loaded || token !== state.loadingToken) return;
    state.actor.setActive(!state.suspended);
    state.actor.setFocus({ zoom: 1, x: 0, y: 0.02 });
    state.actor.setDisplayScale(state.settings.scale / 100);
    state.actor.renderNow();
    els.host.style.visibility = '';
    els.fallback.hidden = true;
    setLoading(false);
    if (desktop && !state.hintShown) {
      state.hintShown = true;
      setTimeout(() => {
        if (state.suspended || state.dragging) return;
        els.stage.classList.add('is-hint');
        // 第一次进来把右上角的按钮亮一下，让人知道点她能出菜单。
        try {
          if (localStorage.getItem('anemone.petToolsSeen') !== '1') {
            revealTools(6500);
            localStorage.setItem('anemone.petToolsSeen', '1');
          }
        } catch { /* storage may be blocked */ }
        setTimeout(() => els.stage.classList.remove('is-hint'), 4800);
      }, 900);
    }
    if (state.audio.voicePlayback?.owner === state && !state.suspended) {
      state.audio.bindVoiceActor(state, state.actor);
      void state.actor.startTalk();
    }
    state.greetingTimer = setTimeout(() => {
      if (token !== state.loadingToken || state.dragging || state.suspended || !els.bubble.hidden) return;
      const line = (character.captions || [])[0];
      if (line) showBubble(line);
    }, 1200);
  } catch (error) {
    if (token !== state.loadingToken) return;
    console.warn('[pet] Live2D failed', error);
    els.host.style.visibility = 'hidden';
    state.actor?.setActive(false);
    setLoading(false);
    const art = normalizeAssetPath(character.art) || normalizeAssetPath(character.thumb);
    if (art) {
      els.fallback.src = art;
    }
    els.fallback.hidden = !art;
    toast('Live2D 加载失败，已切换为静态立绘。');
  }
}

function currentActor() {
  const actor = state.actor;
  return actor?.ready && actor.model?.visible && actor.character?.id === state.character?.id
    && els.host.style.visibility !== 'hidden' ? actor : null;
}

function stopVoice() {
  state.audio.stopVoice(state);
}

function playVoice(url, characterId, { rate = 1, temporary = false, onFinish = null } = {}) {
  const release = () => { if (temporary) URL.revokeObjectURL(url); };
  if (!url || state.suspended || state.character?.id !== characterId || !state.settings.voice) {
    release();
    return false;
  }
  const started = state.audio.playVoice(temporary ? url : normalizeAssetPath(url), {
    owner: state, actor: currentActor(), rate,
    onFinish: (reason) => {
      release();
      if (state.character?.id !== characterId) return;
      void currentActor()?.endTalk();
      if (reason !== 'cancelled') hideBubbleSoon();
      if (reason === 'error') toast('桌宠语音播放失败。');
      try { onFinish?.(reason); } catch { /* noop */ }
    },
  });
  if (started) void currentActor()?.startTalk();
  return started;
}

function speak() {
  const character = state.character;
  const actor = currentActor();
  if (state.suspended || !character || (!actor && els.fallback.hidden)) return;
  // 聊天面板开着的时候点她，不要用原声台词盖掉 AI 的回复。
  if (state.dialogue?.isOpen?.()) return;
  const voices = character.voices || [];
  const captions = character.captions || [];
  // 优先挑这个语种真的有的那条；英配缺号时退回日配，而不是哑掉。
  const candidates = voices
    .map((_, index) => index)
    .filter((index) => state.voiceLang !== 'us' || characterHasUsVoice(character, index));
  const pool = candidates.length ? candidates : voices.map((_, index) => index);
  const index = pool[Math.floor(Math.random() * pool.length)] ?? 0;
  if (!playVoice(mypageVoiceUrl(voices, index, state.voiceLang), character.id)) void actor?.react('tap');
  showBubble(captions[index] || captions[0] || '……', character.name);
}

function syncVisibility(open = !desktop || window.anemone.pet.isOpen()) {
  const suspended = !open || document.hidden;
  if (state.suspended === suspended) return;
  state.suspended = suspended;
  if (suspended) {
    clearTimeout(state.greetingTimer);
    clearTimeout(state.bubbleTimer);
    els.bubble.hidden = true;
    shiftForBubble(false);
    state.dialogue.suspend();
    state.actor?.setActive(false);
    closeSheets();
  } else {
    currentActor()?.setActive(true);
    state.dialogue.resume();
  }
}

function openSheet(which) {
  closeSheets();
  hideTools();
  const sheet = which === 'settings' ? els.settingsSheet : els.pickerSheet;
  sheet.hidden = false;
  if (which === 'settings') {
    els.scale.value = String(state.settings.scale);
    els.scaleValue.textContent = `${state.settings.scale}%`;
    els.alwaysOnTop.checked = state.settings.alwaysOnTop;
    els.sfxToggle.checked = state.settings.sfx;
    if (els.proactive) els.proactive.checked = state.dialogue?.proactive?.().enabled !== false;
    syncProactiveIntervalUi();
    if (els.backdrop) els.backdrop.checked = state.settings.showBackdrop !== false;
    syncFontUi();
    syncVoiceLangUi();
    state.dialogue.openSettings();
  } else {
    els.pickerSearch.value = '';
    renderPicker();
    els.pickerSearch.focus();
  }
}

/** 让滑块与数字跟上当前的间隔（可能在主窗口里被改过）。 */
function syncProactiveIntervalUi() {
  const minutes = state.dialogue?.proactive?.().intervalMinutes ?? PROACTIVE_INTERVAL_DEFAULT;
  if (els.proactiveInterval) els.proactiveInterval.value = String(minutes);
  if (els.proactiveIntervalValue) els.proactiveIntervalValue.textContent = `${minutes} 分钟`;
  return minutes;
}

function closeSheets() {
  if (!els.settingsSheet.hidden) state.dialogue.closeSettings();
  els.settingsSheet.hidden = true;
  els.pickerSheet.hidden = true;
}

function renderPicker() {
  if (!els.picker) return;
  const query = els.pickerSearch.value.trim().toLowerCase();
  els.picker.innerHTML = state.characters
    .filter((character) => character.hasModel && (!query || `${character.name} ${character.id}`.toLowerCase().includes(query)))
    .map((character) => `
      <button type="button" class="pet-picker__item${character.id === state.character?.id ? ' is-active' : ''}" data-pet-character="${esc(character.id)}">
        <img src="${esc(normalizeAssetPath(character.thumb))}" alt="" loading="lazy" draggable="false">
        <span>${esc(character.name)}</span>
      </button>
    `).join('') || '<p class="pet-picker__empty">没有找到匹配的角色。</p>';
}

/**
 * 判断一个点是不是落在她身上。
 * 桌宠窗口是透明的，窗口比人大一圈；拖动和点击只在模型实际显示的范围内生效，
 * 免得在空白处按住也会把整只把她拖走、或者空白处点一下就说话。
 */
function insideModel(clientX, clientY, pad = 10) {
  const bounds = state.modelBounds;
  if (!bounds) return true;
  const host = els.host.getBoundingClientRect();
  const x = clientX - host.left;
  const y = clientY - host.top;
  return x >= bounds.x - pad && x <= bounds.x + bounds.width + pad
    && y >= bounds.y - pad && y <= bounds.y + bounds.height + pad;
}

function bindDrag() {
  if (!desktop || !window.anemone?.pet) return;
  const stage = els.stage;
  // 和 lucky-koi 一致：长按 320ms 开始拖；拖之前的轻微移动不取消长按，
  // 只用来判断“这次是拖还是点”。
  const holdMs = 320;
  const tolerance = 9;
  const finish = () => {
    clearTimeout(state.holdTimer);
    state.holdTimer = 0;
    if (state.dragging) {
      window.anemone.pet.endDrag();
      state.dragging = false;
      state.dragStarted = false;
      els.stage.classList.remove('is-dragging');
      state.suppressClick = true;
      setTimeout(() => { state.suppressClick = false; }, 120);
    } else if (state.moved) {
      // 移动过但没到长按时间：算“划过”，也不该触发台词。
      state.suppressClick = true;
      setTimeout(() => { state.suppressClick = false; }, 120);
    }
    state.pressPoint = null;
    state.moved = false;
  };
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    state.dialogue?.markActivity?.();
    if (event.target.closest('.pet-tools, .pet-sheet, .pet-bubble, .pet-tool')) return;
    if (!insideModel(event.clientX, event.clientY)) return;
    state.pressPoint = { x: event.screenX, y: event.screenY };
    state.moved = false;
    state.dragging = false;
    state.dragStarted = false;
    clearTimeout(state.holdTimer);
    state.holdTimer = setTimeout(() => {
      if (!state.pressPoint) return;
      state.dragging = true;
      state.dragStarted = true;
      state.suppressClick = true;
      stage.classList.add('is-dragging');
      window.anemone.pet.beginDrag({ screenX: state.pressPoint.x, screenY: state.pressPoint.y });
    }, holdMs);
    try { stage.setPointerCapture?.(event.pointerId); } catch { /* not capturable */ }
  });
  stage.addEventListener('pointermove', (event) => {
    if (!state.pressPoint) return;
    if (!state.dragging) {
      // 移动只标记“这次不是点击”，不打断长按——否则手一抖拖动就没了。
      const dx = Math.abs(event.screenX - state.pressPoint.x);
      const dy = Math.abs(event.screenY - state.pressPoint.y);
      if (dx > tolerance || dy > tolerance) state.moved = true;
      return;
    }
    event.preventDefault();
    window.anemone.pet.moveDrag({ screenX: event.screenX, screenY: event.screenY });
  });
  stage.addEventListener('pointerup', finish);
  stage.addEventListener('pointercancel', finish);
  stage.addEventListener('lostpointercapture', finish);
  window.addEventListener('blur', finish);
  window.addEventListener('pagehide', finish);
  document.addEventListener('visibilitychange', () => { if (document.hidden) finish(); });
}

function bindUi() {
  els.stage.addEventListener('click', (event) => {
    if (state.suppressClick) { event.preventDefault(); return; }
    if (event.target.closest('.pet-tools, .pet-sheet, .pet-bubble, .pet-tool')) return;
    if (!insideModel(event.clientX, event.clientY)) return;
    speak();
  });
  // 点空白处收起工具按钮
  document.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.pet-tools, .pet-tool')) return;
    if (event.target.closest('#petStage')) return;
    hideTools();
  }, true);
  els.tools?.addEventListener('pointerenter', () => revealTools(0));
  els.tools?.addEventListener('pointerleave', () => hideTools(900));
  // 鼠标移到右上角那块区域就把按钮唤出来
  els.toolsZone?.addEventListener('pointerenter', () => revealTools(0));
  els.toolsZone?.addEventListener('pointerleave', () => hideTools(700));
  els.stage.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openSheet('settings');
  });
  els.pickerSearch.addEventListener('input', renderPicker);
  els.switchBtn.addEventListener('click', () => openSheet('picker'));
  els.settingsBtn.addEventListener('click', () => openSheet('settings'));
  els.hideBtn.addEventListener('click', () => {
    syncVisibility(false);
    if (window.anemone?.pet?.hide) window.anemone.pet.hide();
    else window.close();
  });
  els.pinBtn.addEventListener('click', async () => {
    if (!window.anemone?.pet?.setAlwaysOnTop) {
      toast('浏览器预览无法置顶；桌面版可用。');
      return;
    }
    state.settings.alwaysOnTop = !state.settings.alwaysOnTop;
    await window.anemone.pet.setAlwaysOnTop(state.settings.alwaysOnTop);
    els.pinBtn.classList.toggle('is-on', state.settings.alwaysOnTop);
    els.alwaysOnTop.checked = state.settings.alwaysOnTop;
    saveSettings();
    toast(state.settings.alwaysOnTop ? '已置顶' : '已取消置顶');
  });
  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-close-pet-sheet]')) closeSheets();
    const pick = event.target.closest('[data-pet-character]');
    if (pick) {
      const character = state.byId.get(pick.dataset.petCharacter);
      if (character) {
        closeSheets();
        loadCharacter(character, { syncStorage: true });
      }
    }
  });
  els.scale.addEventListener('input', () => {
    state.settings.scale = Number(els.scale.value) || 100;
    els.scaleValue.textContent = `${state.settings.scale}%`;
    state.actor?.setDisplayScale(state.settings.scale / 100);
    saveSettings();
  });
  els.fontSize?.addEventListener('input', () => {
    state.settings.bubbleFont = clamp(Number(els.fontSize.value) || 18, 12, 28);
    applyBubbleFont();
    syncFontUi();
    saveSettings();
  });
  els.fontScale?.addEventListener('input', () => setFontScale(els.fontScale.value));
  els.fontScale?.addEventListener('change', () => setFontScale(els.fontScale.value, { persist: true }));
  els.voiceLang?.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-value]');
    if (!button) return;
    setVoiceLang(button.dataset.value);
  });
  els.alwaysOnTop.addEventListener('change', async () => {
    state.settings.alwaysOnTop = els.alwaysOnTop.checked;
    await window.anemone?.pet?.setAlwaysOnTop?.(state.settings.alwaysOnTop);
    els.pinBtn.classList.toggle('is-on', state.settings.alwaysOnTop);
    saveSettings();
  });
  els.sfxToggle.addEventListener('change', () => {
    state.settings.sfx = els.sfxToggle.checked;
    sfx.setEnabled(state.settings.sfx);
    saveSettings();
  });
  els.proactive?.addEventListener('change', () => {
    state.dialogue?.setProactive?.({ enabled: els.proactive.checked });
    saveSettings();
  });
  // 间隔滑块：拖动时只更新数字，松手才落盘（主窗口那份计时器靠 storage 事件跟上）。
  els.proactiveInterval?.addEventListener('input', () => {
    if (els.proactiveIntervalValue) {
      els.proactiveIntervalValue.textContent = `${els.proactiveInterval.value} 分钟`;
    }
  });
  els.proactiveInterval?.addEventListener('change', () => {
    const minutes = state.dialogue?.setProactive?.({ intervalMinutes: Number(els.proactiveInterval.value) })
      ?.intervalMinutes ?? Number(els.proactiveInterval.value);
    if (els.proactiveIntervalValue) els.proactiveIntervalValue.textContent = `${minutes} 分钟`;
    els.proactiveInterval.value = String(minutes);
    toast(`她会安静 ${minutes} 分钟后自己开口。`, 2600);
  });
  els.backdrop?.addEventListener('change', () => {
    state.settings.showBackdrop = els.backdrop.checked;
    state.actor?.setBackdropVisible(state.settings.showBackdrop);
    saveSettings();
  });
  els.openMain.addEventListener('click', () => {
    if (window.anemone?.window?.showMain) window.anemone.window.showMain();
    else window.open('/', 'anemone-echo-main');
    if (window.anemone?.pet?.hide) window.anemone.pet.hide();
  });
  window.addEventListener('keydown', (event) => {
    if (event.code === 'Escape') {
      if (!els.settingsSheet.hidden || !els.pickerSheet.hidden) closeSheets();
      else if (!state.dialogue.dismissChat() && window.anemone?.pet?.hide) window.anemone.pet.hide();
    }
    if (event.code === 'Space' && !event.repeat && !event.target.closest?.('input, textarea, button, [contenteditable]')
        && els.settingsSheet.hidden && els.pickerSheet.hidden) {
      event.preventDefault();
      speak();
    }
  });
  window.addEventListener('storage', (event) => {
    if (event.key === 'anemone.fontScale') {
      try { setFontScale(JSON.parse(event.newValue ?? '100')); } catch { setFontScale(100); }
      return;
    }
    if (event.key === 'anemone.voiceLang' && event.newValue) {
      state.voiceLang = normalizeVoiceLang(JSON.parse(event.newValue || '"jp"'));
      syncVoiceLangUi();
      return;
    }
    if (event.key === 'anemone.petProactive') {
      // 主窗口里改了开关或间隔：这里的滑块和计时器都要跟上。
      if (els.proactive) els.proactive.checked = state.dialogue?.proactive?.().enabled !== false;
      syncProactiveIntervalUi();
      return;
    }
    if (event.key !== 'anemone.petCharacter' || !event.newValue) return;
    try {
      const stored = JSON.parse(event.newValue);
      if (stored.id && stored.id !== state.character?.id) {
        const character = state.byId.get(stored.id);
        if (character) loadCharacter(character);
      }
    } catch { /* noop */ }
  });
  document.addEventListener('visibilitychange', () => syncVisibility());
  window.addEventListener('pagehide', () => syncVisibility(false));
  window.addEventListener('pageshow', () => syncVisibility());
  window.anemone?.pet?.onState(syncVisibility);
}

async function boot() {
  await restoreDesktopPreferences();
  state.settings = readSettings();
  state.fontScale = readFontScale();
  applyFontScale(state.fontScale);
  syncFontScaleUi();
  applyBubbleFont();
  syncFontUi();
  sfx.setEnabled(state.settings.sfx);
  sfx.bind();
  state.audio = new AudioBus();
  state.audio.setVolume(0.84);
  state.dialogue = bindPetDialogue({
    audio: state.audio, getCharacter: () => state.character,
    playVoice, stopVoice, showBubble,
    voiceEnabled: () => state.settings.voice,
    setVoiceEnabled(on) { state.settings.voice = on; saveSettings(); },
    // 桌宠窗口里的 agent 动作：换人就在这个小窗口里换，回忆则交给主窗口。
    runAction(name, payload = {}) {
      if (name === 'switch_character' && payload.characterId) {
        const character = state.byId?.get(payload.characterId);
        if (character) {
          loadCharacter(character, { syncStorage: true });
          return true;
        }
        return false;
      }
      if (name === 'open_memory' && payload.characterId) {
        window.anemone?.pet?.openMain?.();
        return true;
      }
      return false;
    },
  });
  bindUi();
  bindDrag();
  syncProactiveIntervalUi();
  syncVisibility();
  try {
    const bootstrap = await fetchJson('/api/bootstrap');
    state.characters = (bootstrap.characters || []).map((character) => ({
      ...character,
      hasModel: true,
      thumb: normalizeAssetPath(character.thumb),
      voices: (character.voices || []).map(normalizeAssetPath),
      art: normalizeAssetPath(character.art) || `/assets/memento/art/${character.id}.png`,
    }));
    state.byId = new Map(state.characters.map((character) => [character.id, character]));
  } catch (error) {
    toast(`读取角色清单失败：${error.message}`, 5000);
    setLoading(false);
    return;
  }
  const character = chooseDefaultCharacter();
  if (!character) {
    setLoading(false);
    toast('没有可用的 Live2D 角色。');
    return;
  }
  void loadCharacter(character);
  els.pinBtn.classList.toggle('is-on', state.settings.alwaysOnTop);
  if (desktop) {
    window.anemone?.pet?.setAlwaysOnTop?.(state.settings.alwaysOnTop);
  }
  if (desktop) window.anemone?.pet?.ready?.();
  // 语音开着就后台预热引擎，第一次说话不用等模型加载。
  if (state.settings.voice) {
    fetch('/api/pet/warm-voice', {
      method: 'POST',
      headers: { 'X-Anemone-Pet': '1', 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => {});
  }
  window.__anemonePet = {
    state,
    speak,
    loadCharacter,
    get actor() { return state.actor; },
    get audio() { return state.audio; },
    setScale(value) {
      state.settings.scale = clamp(Number(value) || 100, 62, 180);
      els.scale.value = String(state.settings.scale);
      state.actor?.setDisplayScale(state.settings.scale / 100);
    },
  };
}

boot().catch((error) => {
  console.error(error);
  setLoading(false);
  toast(`桌宠启动失败：${error.message}`, 6000);
});
