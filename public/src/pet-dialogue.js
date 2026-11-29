import { $ } from './util.js';

async function request(action, { characterId, body, signal, wav } = {}) {
  const query = characterId ? `?${new URLSearchParams({ characterId })}` : '';
  const response = await fetch(`/api/pet/${action}${query}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Anemone-Pet': '1', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body), signal,
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new Error(problem?.error || `桌宠接口返回 HTTP ${response.status}`);
  }
  return wav ? response.blob() : response.json();
}

export function bindPetDialogue({ audio, getCharacter, playVoice, stopVoice, showBubble, voiceEnabled, setVoiceEnabled }) {
  const pet = window.anemone?.pet;
  const chat = $('#petChat');
  const toggle = $('#petChatToggle');
  const log = $('#petChatLog');
  const input = $('#petChatInput');
  const send = $('#petChatSend');
  const clear = $('#petChatClear');
  const status = $('#petChatStatus');
  const aiForm = $('#petDialogueForm');
  const aiUrl = $('#petAiUrl');
  const aiModel = $('#petAiModel');
  const aiKey = $('#petAiKey');
  const clearKey = $('#petAiClearKey');
  const models = $('#petModelOptions');
  const aiMessage = $('#petAiMessage');
  const voiceForm = $('#petVoiceForm');
  const voiceUrl = $('#petVoiceUrl');
  const voiceToggle = $('#petVoiceEnabled');
  const voiceMessage = $('#petVoiceMessage');
  const voiceStart = $('#petVoiceStart');
  const voiceTest = $('#petVoiceTest');
  let dialogueConfig;
  let offlineFallback = false;
  let chatJob;
  let settingsJob;
  let selectedTab = 'dialogue';
  let turns = [];
  let pending = '';
  let busy = false;
  let canClear = false;

  function notice(text = '') {
    status.textContent = text;
    status.hidden = !text;
  }

  function updateMode() {
    $('#petChatMode').textContent = dialogueConfig?.configured && !offlineFallback ? 'AI 对话' : '离线台词';
  }

  function render() {
    const character = getCharacter();
    $('#petChatName').textContent = character?.name || '桌宠聊天';
    const avatar = $('#petChatAvatar');
    avatar.hidden = !character?.thumb;
    if (character?.thumb && avatar.getAttribute('src') !== character.thumb) avatar.src = character.thumb;
    updateMode();
    send.disabled = busy || !character || !input.value.trim();
    clear.disabled = !character || (!canClear && !pending);
    log.replaceChildren();
    const visibleTurns = pending ? [...turns, { who: 'user', text: pending }] : turns;
    if (!visibleTurns.length) {
      const empty = document.createElement('p');
      empty.className = 'pet-chat__empty';
      empty.textContent = busy ? '正在读取对话…' : '和她打个招呼，或试试「播放 + 角色名」。';
      log.append(empty);
    }
    for (const turn of visibleTurns) {
      const mine = turn.who === 'user';
      const item = document.createElement('div');
      item.className = `pet-chat__turn${mine ? ' pet-chat__turn--user' : ''}`;
      const label = document.createElement('small');
      label.textContent = mine ? '你' : (turn.source === 'offline' ? `${character?.name || '桌宠'} · 离线台词` : character?.name || '桌宠');
      const text = document.createElement('p');
      text.textContent = turn.text;
      item.append(label, text);
      log.append(item);
    }
    log.scrollTop = log.scrollHeight;
  }

  function cancelChat() {
    chatJob?.abort();
    chatJob = null;
    pending = '';
    busy = false;
    stopVoice();
    notice();
  }

  function cancelSettings() {
    settingsJob?.abort();
    settingsJob = null;
    aiKey.value = '';
    clearKey.checked = false;
    setFormBusy(aiForm, false);
    setFormBusy(voiceForm, false);
  }

  function newChatJob() {
    cancelChat();
    chatJob = new AbortController();
    busy = true;
    return chatJob;
  }

  function active(job, characterId) {
    return !job.signal.aborted && !chat.hidden && getCharacter()?.id === characterId;
  }

  async function refreshChat() {
    cancelChat();
    turns = [];
    offlineFallback = false;
    canClear = false;
    const characterId = getCharacter()?.id;
    if (chat.hidden || !characterId) { render(); return; }
    const job = newChatJob();
    render();
    try {
      const [history, config] = await Promise.all([
        request('history', { characterId, signal: job.signal }), request('config', { signal: job.signal }),
      ]);
      if (!active(job, characterId)) return;
      turns = history.turns;
      offlineFallback = turns.at(-1)?.source === 'offline';
      canClear = Boolean(turns.length);
      dialogueConfig = config.dialogue;
    } catch (error) {
      if (active(job, characterId)) notice(error.message);
    } finally {
      if (active(job, characterId)) { busy = false; render(); }
    }
  }

  function setOpen(open) {
    chat.hidden = !open;
    document.body.classList.toggle('pet-chat-open', open);
    toggle.classList.toggle('is-on', open);
    toggle.setAttribute('aria-expanded', String(open));
    pet?.setChatOpen?.(open);
    if (open) { void refreshChat(); input.focus(); }
    else { cancelChat(); toggle.focus({ preventScroll: true }); }
  }

  async function synthesize(characterId, text, delivery, signal) {
    const blob = await request('speak', { body: { characterId, text, mood: delivery?.mood,
      rate: delivery?.rate, fragmentInterval: delivery?.fragmentInterval }, signal, wav: true });
    signal.throwIfAborted();
    const url = URL.createObjectURL(blob);
    return playVoice(url, characterId, { rate: delivery?.rate, temporary: true });
  }

  function playSong(song) {
    if (pet?.playSong) { pet.playSong(song); return; }
    localStorage.setItem('anemone.petSong', JSON.stringify({ number: song.number, language: song.language, time: Date.now() }));
  }

  async function sendMessage(event) {
    event.preventDefault();
    const message = input.value.trim();
    const characterId = getCharacter()?.id;
    if (!message || !characterId || busy) return;
    audio.ensureContext();
    const job = newChatJob();
    input.value = '';
    pending = message;
    render();
    notice('等她回复…');
    try {
      const result = await request('chat', { body: { characterId, message }, signal: job.signal });
      if (!active(job, characterId)) return;
      pending = '';
      turns = [...turns, { who: 'user', text: message }, { who: 'actor', text: result.text, source: result.source }].slice(-16);
      canClear = true;
      if (result.source !== 'action') offlineFallback = result.source === 'offline';
      busy = false;
      render();
      showBubble(result.text.length > 100 ? `${result.text.slice(0, 100)}…` : result.text, result.name);
      const warning = result.error ? [result.hint, result.error].filter(Boolean).join(' ') : '';
      notice(warning);
      if (result.play) playSong(result.play);
      if (!voiceEnabled()) return;
      if (result.audio) playVoice(result.audio, characterId);
      if (result.source === 'remote') {
        if (!result.speech) { notice('已收到文字回复，日语朗读文本生成失败。'); return; }
        notice('正在合成日语语音…');
        await synthesize(characterId, result.speech, result.delivery, job.signal);
        if (active(job, characterId)) notice(warning);
      }
    } catch (error) {
      if (!active(job, characterId)) return;
      if (pending) {
        input.value ||= pending;
        pending = '';
        notice(error.message);
      } else notice(`已收到文字回复。${error.message}`);
    } finally {
      if (active(job, characterId)) { busy = false; render(); }
    }
  }

  async function clearHistory() {
    const characterId = getCharacter()?.id;
    if (!characterId || !window.confirm(`清空与${getCharacter().name}的聊天记录？`)) return;
    const job = newChatJob();
    notice('正在清空…');
    render();
    clear.disabled = true;
    try {
      await request('clear', { body: { characterId }, signal: job.signal });
      if (!active(job, characterId)) return;
      turns = [];
      canClear = false;
      input.value = '';
      notice('已清空当前角色的对话记录。');
    } catch (error) {
      if (active(job, characterId)) notice(error.message);
    } finally {
      if (active(job, characterId)) { busy = false; render(); }
    }
  }

  function setFormBusy(form, working) {
    for (const button of form.querySelectorAll('.pet-setting-actions > button')) button.disabled = working;
  }

  async function runSettings(form, message, task) {
    settingsJob?.abort();
    const job = settingsJob = new AbortController();
    setFormBusy(aiForm, form === aiForm);
    setFormBusy(voiceForm, form === voiceForm);
    message.textContent = '处理中…';
    try { await task(job.signal); }
    catch (error) { if (!job.signal.aborted) message.textContent = error.message; }
    finally { if (settingsJob === job) setFormBusy(form, false); }
  }

  function fillAi(config) {
    if (!dialogueConfig || dialogueConfig.url !== config.url || dialogueConfig.model !== config.model) offlineFallback = false;
    dialogueConfig = config;
    aiUrl.value = config.url;
    aiModel.value = config.model;
    aiKey.value = '';
    clearKey.checked = false;
    aiKey.placeholder = config.keySet ? '已保存，留空则继续使用' : '按服务商要求填写';
    updateMode();
  }

  function saveAi(operation) {
    return runSettings(aiForm, aiMessage, async (signal) => {
      const body = { url: aiUrl.value.trim(), model: aiModel.value.trim() };
      if (clearKey.checked || aiKey.value.trim()) body.apiKey = clearKey.checked ? '' : aiKey.value.trim();
      const config = await request('dialogue-config', { body, signal });
      signal.throwIfAborted();
      fillAi(config);
      models.hidden = true;
      if (operation === 'models') {
        const result = await request('models', { body: {}, signal });
        signal.throwIfAborted();
        if (!result.ok) throw new Error(result.error);
        models.replaceChildren(...result.models.map((model) => {
          const button = document.createElement('button');
          button.type = 'button'; button.className = 'pet-small-btn'; button.textContent = model; button.title = model;
          button.addEventListener('click', () => { aiModel.value = model; aiModel.focus(); });
          return button;
        }));
        models.hidden = false;
        aiMessage.textContent = '请选择模型，再点保存或测试。';
      } else if (operation === 'test') {
        const result = await request('test', { body: { characterId: getCharacter()?.id }, signal });
        signal.throwIfAborted();
        if (!result.ok) throw new Error([result.reply.hint, result.reply.error].filter(Boolean).join(' ') || '请填写接口地址和模型。');
        if (result.reply.repairedModel) {
          const updated = await request('config', { signal });
          signal.throwIfAborted();
          fillAi(updated.dialogue);
        }
        aiMessage.textContent = `连接成功 · ${result.ms} ms\n${result.reply.text}`;
      } else aiMessage.textContent = config.configured ? '对话设置已保存。' : '已保存，当前使用离线台词。';
    });
  }

  async function readVoiceStatus(signal) {
    const characterId = getCharacter()?.id;
    if (!characterId) return;
    const info = await request('voice-status', { characterId, signal });
    signal.throwIfAborted();
    voiceMessage.textContent = `${info.available ? '语音引擎已连接。' : (info.error || info.engine.error || '语音引擎尚未连接。')} ${info.hasProfile ? '' : '当前角色可播放游戏原声，暂无合成参考音。'}`;
  }

  function saveVoice(operation) {
    if (operation === 'test') audio.ensureContext();
    return runSettings(voiceForm, voiceMessage, async (signal) => {
      const config = await request('voice-config', { body: { url: voiceUrl.value.trim() }, signal });
      signal.throwIfAborted();
      voiceUrl.value = config.url;
      if (operation === 'start') {
        voiceMessage.textContent = '正在启动本机引擎，首次启动可能需要稍候…';
        await request('start-voice', { body: {}, signal });
      }
      if (operation === 'test') {
        if (!voiceEnabled()) throw new Error('请先打开「播放桌宠语音」。');
        cancelChat();
        render();
        voiceMessage.textContent = '正在合成测试语音…';
        const played = await synthesize(getCharacter()?.id, 'こんにちは。今日も、あなたのそばにいるよ。', null, signal);
        voiceMessage.textContent = played ? '正在播放测试语音。' : '已生成测试语音。';
      } else await readVoiceStatus(signal);
    });
  }

  function selectTab(tab) {
    selectedTab = tab;
    for (const button of document.querySelectorAll('[data-pet-settings-tab]')) {
      button.setAttribute('aria-pressed', String(button.dataset.petSettingsTab === tab));
    }
    for (const page of document.querySelectorAll('[data-pet-settings-page]')) page.hidden = page.dataset.petSettingsPage !== tab;
  }

  function openSettings() {
    selectTab(selectedTab);
    models.hidden = true;
    voiceToggle.checked = voiceEnabled();
    void runSettings(selectedTab === 'voice' ? voiceForm : aiForm, selectedTab === 'voice' ? voiceMessage : aiMessage, async (signal) => {
      const config = await request('config', { signal });
      signal.throwIfAborted();
      fillAi(config.dialogue);
      voiceUrl.value = config.voice.url;
      aiMessage.textContent = '未配置时会播放角色的本地台词。';
      if (selectedTab === 'voice') await readVoiceStatus(signal);
      else voiceMessage.textContent = '';
    });
  }

  toggle.addEventListener('click', () => setOpen(chat.hidden));
  $('#petChatClose').addEventListener('click', () => setOpen(false));
  $('#petChatForm').addEventListener('submit', sendMessage);
  clear.addEventListener('click', clearHistory);
  input.addEventListener('input', () => { send.disabled = busy || !getCharacter() || !input.value.trim(); });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!send.disabled) input.form.requestSubmit();
  });
  aiForm.addEventListener('submit', (event) => { event.preventDefault(); void saveAi(); });
  $('#petAiModels').addEventListener('click', () => saveAi('models'));
  $('#petAiTest').addEventListener('click', () => saveAi('test'));
  voiceForm.addEventListener('submit', (event) => { event.preventDefault(); void saveVoice(); });
  voiceStart.addEventListener('click', () => saveVoice('start'));
  voiceTest.addEventListener('click', () => saveVoice('test'));
  voiceToggle.addEventListener('change', () => {
    setVoiceEnabled(voiceToggle.checked);
    if (!voiceToggle.checked) {
      stopVoice();
      if (!busy) { chatJob?.abort(); notice(); }
    }
  });
  for (const button of document.querySelectorAll('[data-pet-settings-tab]')) {
    button.addEventListener('click', () => {
      const previousTab = selectedTab;
      selectTab(button.dataset.petSettingsTab);
      if (selectedTab === 'voice' && previousTab !== 'voice') {
        void runSettings(voiceForm, voiceMessage, readVoiceStatus);
      }
    });
  }

  return {
    openSettings,
    closeSettings: cancelSettings,
    characterChanged() {
      cancelSettings();
      input.value = '';
      void refreshChat();
    },
    dismissChat() {
      if (chat.hidden) return false;
      setOpen(false);
      return true;
    },
    suspend() {
      cancelChat();
      cancelSettings();
      render();
    },
    resume() { if (!chat.hidden) void refreshChat(); },
  };
}
