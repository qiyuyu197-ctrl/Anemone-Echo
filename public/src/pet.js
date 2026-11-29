import { $, clamp, esc, fetchJson, restoreDesktopPreferences } from './util.js';
import { Live2DActor } from './live2d.js';
import { AudioBus } from './audio.js';
import { bindPetDialogue } from './pet-dialogue.js';
import { sfx } from './sfx.js';

const params = new URLSearchParams(location.search);
const desktop = Boolean(window.anemone?.desktop);
if (!desktop || params.get('bg') === '1') document.body.classList.add('is-web');
document.body.classList.toggle('is-desktop', desktop);

const DEFAULT_SETTINGS = {
  scale: 100,
  alwaysOnTop: true,
  sfx: true,
  voice: true,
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
  suppressClick: false,
  dialogue: null,
  suspended: false,
  greetingTimer: 0,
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
  alwaysOnTop: $('#petAlwaysOnTop'),
  sfxToggle: $('#petSfx'),
  openMain: $('#petOpenMain'),
  toast: $('#petToast'),
};

function readSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem('anemone.petSettings') || '{}');
    const queryScale = Number(params.get('scale'));
    return {
      scale: Number.isFinite(queryScale) && queryScale > 0
        ? clamp(queryScale, 62, 180)
        : clamp(Number(stored.scale) || 100, 62, 180),
      alwaysOnTop: stored.alwaysOnTop !== false,
      sfx: stored.sfx !== false,
      voice: stored.voice !== false,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try { localStorage.setItem('anemone.petSettings', JSON.stringify(state.settings)); } catch { /* noop */ }
}

function normalizeAssetPath(value) {
  const text = String(value || '');
  if (!text) return '';
  if (/^(?:https?:|data:|\/)/i.test(text)) return text;
  return `/assets/memento/${text.replace(/^\.\//, '')}`;
}

function toast(text, ms = 2400) {
  clearTimeout(state.toastTimer);
  els.toast.textContent = text;
  els.toast.hidden = false;
  state.toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

function showBubble(text, name = state.character?.name || '') {
  if (state.suspended) return;
  clearTimeout(state.greetingTimer);
  clearTimeout(state.bubbleTimer);
  els.bubbleName.textContent = name;
  els.bubbleText.textContent = text;
  els.bubble.hidden = false;
  state.bubbleTimer = setTimeout(() => { els.bubble.hidden = true; }, 7000);
}

function hideBubbleSoon() {
  clearTimeout(state.bubbleTimer);
  state.bubbleTimer = setTimeout(() => { els.bubble.hidden = true; }, 2800);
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
  state.dialogue.characterChanged();
  els.bubble.hidden = true;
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
      state.actor = new Live2DActor(els.host, { maxFPS: 36, resolution: 1.4 });
      // The pet is its own transparent window: she is centred, cropped from the
      // top of her head, and may bleed a little at the sides so she fills it.
      state.actor.setFraming({ mode: 'fit', anchorX: 0.5, bleed: 1.24 });
      state.actor.setFocus({ zoom: 1.55, x: 0, y: 0.03 });
      state.actor.setDisplayScale(state.settings.scale / 100, { animate: false });
    }
    const loaded = await state.actor.load(character, { fadeIn: true });
    if (!loaded || token !== state.loadingToken) return;
    state.actor.setActive(!state.suspended);
    state.actor.setFocus({ zoom: 1.55, x: 0, y: 0.03 });
    state.actor.setDisplayScale(state.settings.scale / 100);
    state.actor.renderNow();
    els.host.style.visibility = '';
    els.fallback.hidden = true;
    setLoading(false);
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

function playVoice(url, characterId, { rate = 1, temporary = false } = {}) {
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
    },
  });
  if (started) void currentActor()?.startTalk();
  return started;
}

function speak() {
  const character = state.character;
  const actor = currentActor();
  if (state.suspended || !character || (!actor && els.fallback.hidden)) return;
  const voices = character.voices || [];
  const captions = character.captions || [];
  const index = Math.floor(Math.random() * voices.length);
  if (!playVoice(voices[index], character.id)) void actor?.react('tap');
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
  const sheet = which === 'settings' ? els.settingsSheet : els.pickerSheet;
  sheet.hidden = false;
  if (which === 'settings') {
    els.scale.value = String(state.settings.scale);
    els.scaleValue.textContent = `${state.settings.scale}%`;
    els.alwaysOnTop.checked = state.settings.alwaysOnTop;
    els.sfxToggle.checked = state.settings.sfx;
    state.dialogue.openSettings();
  } else {
    els.pickerSearch.value = '';
    renderPicker();
    els.pickerSearch.focus();
  }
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

function bindDrag() {
  if (!desktop || !window.anemone?.pet) return;
  const stage = els.stage;
  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (event.target.closest('.pet-tools, .pet-sheet, .pet-bubble, .pet-tool')) return;
    state.pressPoint = { x: event.screenX, y: event.screenY };
    state.dragging = false;
    state.dragStarted = false;
    clearTimeout(state.holdTimer);
    state.holdTimer = setTimeout(() => {
      state.dragging = true;
      state.dragStarted = true;
      state.suppressClick = true;
      stage.classList.add('is-dragging');
      window.anemone.pet.beginDrag({ screenX: state.pressPoint.x, screenY: state.pressPoint.y });
    }, 300);
    stage.setPointerCapture?.(event.pointerId);
  });
  stage.addEventListener('pointermove', (event) => {
    if (!state.pressPoint) return;
    if (!state.dragging) {
      const dx = Math.abs(event.screenX - state.pressPoint.x);
      const dy = Math.abs(event.screenY - state.pressPoint.y);
      if (dx > 8 || dy > 8) {
        clearTimeout(state.holdTimer);
        state.holdTimer = 0;
        state.pressPoint = null;
      }
      return;
    }
    event.preventDefault();
    window.anemone.pet.moveDrag({ screenX: event.screenX, screenY: event.screenY });
  });
  const finish = () => {
    clearTimeout(state.holdTimer);
    state.holdTimer = 0;
    if (state.dragging) {
      window.anemone.pet.endDrag();
      state.dragging = false;
      els.stage.classList.remove('is-dragging');
      setTimeout(() => { state.suppressClick = false; }, 80);
    }
    state.pressPoint = null;
  };
  stage.addEventListener('pointerup', finish);
  stage.addEventListener('pointercancel', finish);
}

function bindUi() {
  els.stage.addEventListener('click', (event) => {
    if (state.suppressClick) { event.preventDefault(); return; }
    if (event.target.closest('.pet-tools, .pet-sheet, .pet-bubble, .pet-tool')) return;
    speak();
  });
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
  sfx.setEnabled(state.settings.sfx);
  sfx.bind();
  state.audio = new AudioBus();
  state.audio.setVolume(0.84);
  state.dialogue = bindPetDialogue({
    audio: state.audio, getCharacter: () => state.character,
    playVoice, stopVoice, showBubble,
    voiceEnabled: () => state.settings.voice,
    setVoiceEnabled(on) { state.settings.voice = on; saveSettings(); },
  });
  bindUi();
  bindDrag();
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
