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

export function bindPetDialogue({
  audio, getCharacter, playVoice, stopVoice, showBubble, voiceEnabled, setVoiceEnabled,
  onOpenChange = null, playSong: playSongOverride = null, focusOnOpen = true,
  runAction = null,
} = {}) {
  const chat = $('#petChat');
  if (!chat) return null;
  const toggle = $('#petChatToggle');
  const log = $('#petChatLog');
  const input = $('#petChatInput');
  const send = $('#petChatSend');
  const clear = $('#petChatClear');
  const status = $('#petChatStatus');
  const attachBtn = $('#petChatAttach');
  const attachInput = $('#petChatAttachInput');
  const attachStrip = $('#petChatAttachments');
  const aiForm = $('#petDialogueForm');
  const aiUrl = $('#petAiUrl');
  const aiModel = $('#petAiModel');
  const aiKey = $('#petAiKey');
  const clearKey = $('#petAiClearKey');
  const models = $('#petModelOptions');
  const aiMessage = $('#petAiMessage');
  const voiceForm = $('#petVoiceForm');
  const voiceUrl = $('#petVoiceUrl');
  const voiceEngineDir = $('#petVoiceEngineDir');
  const voiceToggle = $('#petVoiceEnabled');
  const voiceMessage = $('#petVoiceMessage');
  const voiceStart = $('#petVoiceStart');
  const voiceTest = $('#petVoiceTest');
  const hasSettings = Boolean(aiForm && aiUrl && aiModel && aiKey && clearKey && models && aiMessage
    && voiceForm && voiceUrl && voiceToggle && voiceMessage && voiceStart && voiceTest);
  const notifyOpen = typeof onOpenChange === 'function'
    ? onOpenChange
    : (open) => window.anemone?.pet?.setChatOpen?.(open);
  let dialogueConfig;
  let offlineFallback = false;
  let chatJob;
  let settingsJob;
  let selectedTab = 'dialogue';
  let turns = [];
  let pending = '';
  let pendingAttachments = [];
  let busy = false;
  let canClear = false;

  function notice(text = '') {
    status.textContent = text;
    status.hidden = !text;
  }

  function updateMode() {
    $('#petChatMode').textContent = dialogueConfig?.configured && !offlineFallback ? 'AI 对话' : '离线台词';
  }

  function syncSend() {
    const character = getCharacter();
    send.disabled = busy || !character || (!input.value.trim() && !pendingFiles.length);
  }

  function render() {
    const character = getCharacter();
    $('#petChatName').textContent = character?.name || '桌宠聊天';
    const avatar = $('#petChatAvatar');
    avatar.hidden = !character?.thumb;
    if (character?.thumb && avatar.getAttribute('src') !== character.thumb) avatar.src = character.thumb;
    updateMode();
    syncSend();
    clear.disabled = !character || (!canClear && !pending);
    log.replaceChildren();
    const visibleTurns = pending ? [...turns, { who: 'user', text: pending, attachments: pendingAttachments }] : turns;
    if (!visibleTurns.length) {
      const empty = document.createElement('p');
      empty.className = 'pet-chat__empty';
      empty.textContent = busy ? '正在读取对话…' : '和她打个招呼；也可以拖一张图片或文件进来说点什么。';
      log.append(empty);
    }
    for (const turn of visibleTurns) {
      const mine = turn.who === 'user';
      const item = document.createElement('div');
      item.className = `pet-chat__turn${mine ? ' pet-chat__turn--user' : ''}`;
      const label = document.createElement('small');
      label.textContent = mine ? '你' : (turn.source === 'offline' ? `${character?.name || '桌宠'} · 离线台词` : character?.name || '桌宠');
      item.append(label);
      if (Array.isArray(turn.attachments) && turn.attachments.length) {
        const strip = document.createElement('div');
        strip.className = 'pet-chat__files';
        for (const file of turn.attachments) {
          if (file.preview) {
            const img = document.createElement('img');
            img.src = file.preview;
            img.alt = file.name || '';
            img.title = file.name || '';
            strip.append(img);
          } else {
            const chip = document.createElement('span');
            chip.className = 'pet-chat__file';
            chip.textContent = `📄 ${file.name}`;
            strip.append(chip);
          }
        }
        item.append(strip);
      }
      const text = document.createElement('p');
      text.textContent = turn.text;
      item.append(text);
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
    if (aiKey) aiKey.value = '';
    if (clearKey) clearKey.checked = false;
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
    if (open === !chat.hidden) return;
    chat.hidden = !open;
    document.body.classList.toggle('pet-chat-open', open);
    toggle?.classList.toggle('is-on', open);
    toggle?.setAttribute('aria-expanded', String(open));
    notifyOpen(open);
    if (open) {
      markActivity();
      void refreshChat();
      if (focusOnOpen) input.focus({ preventScroll: true });
    } else {
      cancelChat();
      toggle?.focus({ preventScroll: true });
    }
  }

  async function synthesize(characterId, text, delivery, signal) {
    const blob = await request('speak', { body: { characterId, text, mood: delivery?.mood,
      rate: delivery?.rate, fragmentInterval: delivery?.fragmentInterval }, signal, wav: true });
    signal.throwIfAborted();
    const url = URL.createObjectURL(blob);
    return playVoice(url, characterId, { rate: delivery?.rate, temporary: true });
  }

  /** 合成一段音频，返回 blob URL（不播放），方便多段并行准备。 */
  async function synthesizeBlob(characterId, text, delivery, signal) {
    const blob = await request('speak', { body: { characterId, text, mood: delivery?.mood,
      rate: delivery?.rate, fragmentInterval: delivery?.fragmentInterval }, signal, wav: true });
    signal.throwIfAborted();
    return URL.createObjectURL(blob);
  }

  /** 播一段并等到它念完（或超时），多段回复之间靠它排队。 */
  function playAndWait(url, characterId, { rate = 1, chars = 20 } = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      // 播放被浏览器拒绝 / 音频坏了时也要往下走，别把整段对话卡死。
      const timer = setTimeout(finish, Math.max(3500, chars * 260) + 4000);
      let started = false;
      try {
        started = playVoice(url, characterId, { rate, temporary: true, onFinish: finish });
      } catch {
        started = false;
      }
      if (!started) setTimeout(finish, Math.min(3200, Math.max(900, chars * 130)));
    });
  }

  /**
   * 一次回复里的多段：一句一句说。
   * 文本先出来（气泡立刻显示），语音并行合成，按顺序播；上一段念完再出下一段。
   */
  async function presentSegments(segments, characterId, { job, name, source = 'remote', asTurns = true } = {}) {
    const list = Array.isArray(segments) && segments.length ? segments : null;
    if (!list) return false;
    const stillActive = () => (!job || !job.signal?.aborted) && getCharacter()?.id === characterId;
    const urls = [];
    if (voiceEnabled()) {
      // 并行准备：第一段在播的时候，后面的已经在合成了。
      const pending = list.map((segment) => synthesizeBlob(characterId, segment.speech || segment.text, segment.delivery, job?.signal)
        .catch(() => ''));
      for (const task of pending) urls.push(await task);
    }
    for (const [index, segment] of list.entries()) {
      if (!stillActive()) break;
      if (asTurns) {
        turns = [...turns, { who: 'actor', text: segment.text, source }].slice(-16);
        canClear = true;
        render();
      }
      showBubble(segment.text.length > 100 ? `${segment.text.slice(0, 100)}…` : segment.text, name);
      const url = urls[index];
      if (url) {
        await playAndWait(url, characterId, { rate: segment.delivery?.rate || 1, chars: [...segment.text].length });
      } else {
        // 没语音（关掉了或合成失败）：按字数给一点阅读时间，让多段有节奏。
        await new Promise((resolve) => setTimeout(resolve, Math.min(4200, Math.max(900, [...segment.text].length * 130))));
      }
    }
    return true;
  }

  function playSong(song) {
    if (typeof playSongOverride === 'function') { playSongOverride(song); return; }
    const pet = window.anemone?.pet;
    if (pet?.playSong) { pet.playSong(song); return; }
    localStorage.setItem('anemone.petSong', JSON.stringify({ number: song.number, language: song.language, time: Date.now() }));
  }

  /* ---- 工具动作 ---------------------------------------------------------- */

  /**
   * 服务端执行完工具后会把「要让界面做的事」交回来。
   * 这里按顺序执行，并把结果写成一行提示，让她说过的话有据可查。
   */
  function applyActions(actions) {
    const notes = [];
    for (const action of actions) {
      try {
        if (action.action === 'play_song') {
          const hit = (action.candidates || [])[0];
          if (hit?.number) {
            playSong({ number: hit.number, title: hit.title, language: 'ja' });
            notes.push(`正在播放《${hit.title}》。`);
          } else notes.push(`曲库里没有找到「${action.query}」。`);
          continue;
        }
        if (action.action === 'open_memory') {
          const hit = (action.candidates || [])[0];
          if (hit?.id && typeof runAction === 'function') {
            const done = runAction('open_memory', { characterId: hit.id });
            notes.push(done === false ? '没有找到她的回忆。' : `打开${hit.name}的回忆。`);
          } else notes.push(`没有找到「${action.query}」的回忆。`);
          continue;
        }
        if (action.action === 'switch_character') {
          const hit = (action.candidates || [])[0];
          if (hit?.id && typeof runAction === 'function') {
            runAction('switch_character', { characterId: hit.id });
            notes.push(`换成${hit.name}了。`);
          } else notes.push(`名册里没有「${action.query}」。`);
          continue;
        }
        if (action.action === 'reminder') {
          const minutes = Math.max(1, Math.min(1440, Number(action.minutes) || 0));
          const text = String(action.text || '');
          if (!minutes || !text) continue;
          setTimeout(() => {
            showBubble(text, getCharacter()?.name || '桌宠');
            notice(`提醒：${text}`);
          }, minutes * 60_000);
          notes.push(`约好 ${minutes} 分钟后提醒你。`);
        }
      } catch (error) {
        notes.push(`动作没做成：${error.message}`);
      }
    }
    if (notes.length) notice(notes.join(' '));
  }

  /* ---- 附件 ------------------------------------------------------------- */

  let pendingFiles = [];
  const MAX_FILES = 4;
  const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
  const MAX_TEXT_BYTES = 120 * 1024;
  const MAX_PDF_BYTES = 80 * 1024 * 1024;
  const TEXT_EXT = /\.(txt|md|markdown|json|ya?ml|csv|log|ini|conf|xml|html?|css|js|mjs|cjs|ts|py|java|c|cpp|h|hpp|cs|go|rs|sh|ps1|bat|srt|lrc)$/i;

  function sizeText(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function renderAttachments() {
    if (!attachStrip) return;
    attachStrip.replaceChildren();
    attachStrip.hidden = pendingFiles.length === 0;
    pendingFiles.forEach((file, index) => {
      const chip = document.createElement('span');
      chip.className = 'pet-attach__chip';
      if (file.preview) {
        const img = document.createElement('img');
        img.src = file.preview;
        img.alt = '';
        chip.append(img);
      } else {
        const glyph = document.createElement('i');
        glyph.className = 'pet-attach__glyph';
        glyph.textContent = file.kind === 'text' ? 'TXT' : 'FILE';
        chip.append(glyph);
      }
      const label = document.createElement('b');
      label.textContent = file.name.length > 18 ? `${file.name.slice(0, 16)}…` : file.name;
      chip.append(label);
      const drop = document.createElement('button');
      drop.type = 'button';
      drop.className = 'pet-attach__remove';
      drop.setAttribute('aria-label', `移除 ${file.name}`);
      drop.textContent = '×';
      drop.addEventListener('click', () => {
        pendingFiles = pendingFiles.filter((_, i) => i !== index);
        renderAttachments();
        syncSend();
      });
      chip.append(drop);
      attachStrip.append(chip);
    });
  }

  function readAsText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsText(file);
    });
  }

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }

  async function addFiles(fileList) {
    const files = [...(fileList || [])];
    for (const file of files) {
      if (pendingFiles.length >= MAX_FILES) { notice(`一次最多带 ${MAX_FILES} 个附件。`); break; }
      const isPdf = /\.pdf$/i.test(file.name || '') || file.type === 'application/pdf';
      if (isPdf) {
        if (file.size > MAX_PDF_BYTES) { notice(`PDF「${file.name}」超过 ${(MAX_PDF_BYTES / 1024 / 1024).toFixed(0)} MB。`); continue; }
        notice(`正在读「${file.name}」…`);
        try {
          const { readPdf } = await import('./pdf-reader.js');
          const result = await readPdf(file, {
            message: input.value.trim(),
            onProgress: (text) => notice(text),
          });
          if (!result.text.trim()) {
            notice('这份 PDF 没读出文字（可能是纯图片且 OCR 不可用）。');
            continue;
          }
          pendingFiles.push({
            kind: 'text',
            name: file.name,
            type: 'application/pdf',
            text: result.text,
            sizeText: `${sizeText(file.size)} · ${result.pages} 页${result.scanned ? ' · OCR' : ''}`,
            pdf: { pages: result.pages, scanned: result.scanned, ocrPages: result.ocrPages },
          });
          notice(result.scanned
            ? `已识别 ${result.ocrPages.length} 页（扫描件，其余按需再读）。`
            : `已读取 ${result.pages} 页文字。`);
        } catch (error) {
          notice(`读 PDF 失败：${error.message}`);
        }
        continue;
      }
      const isImage = /^image\//.test(file.type);
      if (isImage) {
        if (file.size > MAX_IMAGE_BYTES) { notice(`图片「${file.name}」超过 4 MB。`); continue; }
        const dataUrl = await readAsDataUrl(file);
        pendingFiles.push({ kind: 'image', name: file.name || '图片', type: file.type, dataUrl, preview: dataUrl, sizeText: sizeText(file.size) });
        continue;
      }
      const textual = TEXT_EXT.test(file.name || '') || /^text\//.test(file.type);
      if (textual && file.size <= MAX_TEXT_BYTES) {
        const text = await readAsText(file);
        pendingFiles.push({ kind: 'text', name: file.name || '文本', type: file.type, text, sizeText: sizeText(file.size) });
        continue;
      }
      pendingFiles.push({ kind: 'file', name: file.name || '文件', type: file.type, sizeText: sizeText(file.size) });
    }
    renderAttachments();
    syncSend();
  }

  function clearAttachments() {
    pendingFiles = [];
    renderAttachments();
  }

  async function sendMessage(event) {
    event.preventDefault();
    const message = input.value.trim();
    const characterId = getCharacter()?.id;
    if ((!message && !pendingFiles.length) || !characterId || busy) return;
    audio.ensureContext();
    markActivity();
    const job = newChatJob();
    const outgoing = pendingFiles.map(({ preview, ...rest }) => rest);
    const shownText = message || '（发来了一份文件）';
    input.value = '';
    clearAttachments();
    pending = shownText;
    pendingAttachments = outgoing.map((item) => ({ kind: item.kind, name: item.name, preview: item.preview }));
    render();
    notice('等她回复…');
    try {
      const result = await request('chat', { body: { characterId, message, attachments: outgoing }, signal: job.signal });
      if (!active(job, characterId)) return;
      const sentAttachments = pendingAttachments;
      pending = '';
      pendingAttachments = [];
      const segments = Array.isArray(result.segments) ? result.segments : [];
      const multi = segments.length > 1;
      if (!multi) {
        turns = [...turns, { who: 'user', text: shownText, attachments: sentAttachments }, { who: 'actor', text: result.text, source: result.source }].slice(-16);
      } else {
        // 多段：先落用户这一句，角色的话由 presentSegments 一段一段加进记录。
        turns = [...turns, { who: 'user', text: shownText, attachments: sentAttachments }].slice(-16);
      }
      canClear = true;
      if (result.source !== 'action') offlineFallback = result.source === 'offline';
      busy = false;
      render();
      if (!multi) showBubble(result.text.length > 100 ? `${result.text.slice(0, 100)}…` : result.text, result.name);
      const warning = result.error ? [result.hint, result.error].filter(Boolean).join(' ') : '';
      notice(warning || result.hintVision || '');
      if (result.play) playSong(result.play);
      if (Array.isArray(result.actions) && result.actions.length) applyActions(result.actions);
      if (multi) {
        await presentSegments(segments, characterId, { job, name: result.name, source: result.source });
        if (active(job, characterId)) notice(warning);
        return;
      }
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
      // 不管这一轮成没成功，都要把 job / busy 放开，否则主动搭话和下一句都被卡住。
      if (chatJob === job) chatJob = null;
      busy = false;
      if (getCharacter()?.id === characterId) render();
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
    if (!form) return;
    for (const button of form.querySelectorAll('.pet-setting-actions > button')) button.disabled = working;
  }

  async function runSettings(form, message, task) {
    if (!form || !message) return;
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
    if (!info.available) {
      voiceMessage.textContent = info.hint
        || `${info.error || info.engine?.error || '语音引擎尚未连接。'} ${info.hasProfile ? '' : '当前角色可播放游戏原声，暂无合成参考音。'}`;
      return;
    }
    voiceMessage.textContent = `${info.hasProfile ? '语音引擎已连接。' : '语音引擎已连接；当前角色暂无合成参考音。'}`;
  }

  function saveVoice(operation) {
    if (operation === 'test') audio.ensureContext();
    return runSettings(voiceForm, voiceMessage, async (signal) => {
      const config = await request('voice-config', {
        body: { url: voiceUrl.value.trim(), engineDir: voiceEngineDir?.value.trim() || '' },
        signal,
      });
      signal.throwIfAborted();
      voiceUrl.value = config.url;
      if (voiceEngineDir) voiceEngineDir.value = config.engineDir || '';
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

  /* ---- 主动搭话 ---------------------------------------------------------- */

  const PROACTIVE_KEY = 'anemone.petProactive';
  const PROACTIVE_DEFAULTS = { enabled: true, minMinutes: 22 };
  let proactiveTimer = 0;
  let lastActivity = Date.now();
  let proactiveReading = null;

  function proactiveSettings() {
    try {
      const stored = JSON.parse(localStorage.getItem(PROACTIVE_KEY) || '{}');
      return {
        enabled: stored.enabled !== false,
        minMinutes: Math.min(180, Math.max(3, Number(stored.minMinutes) || PROACTIVE_DEFAULTS.minMinutes)),
      };
    } catch {
      return { ...PROACTIVE_DEFAULTS };
    }
  }

  function saveProactiveSettings(patch) {
    const next = { ...proactiveSettings(), ...patch };
    try { localStorage.setItem(PROACTIVE_KEY, JSON.stringify(next)); } catch { /* noop */ }
    scheduleProactive();
    return next;
  }

  /** 任何互动都算「她在陪你」，把主动说话的计时重来。 */
  function markActivity() {
    lastActivity = Date.now();
    scheduleProactive();
  }

  function scheduleProactive() {
    clearTimeout(proactiveTimer);
    const settings = proactiveSettings();
    if (!settings.enabled) return;
    const wait = settings.minMinutes * 60_000 + Math.round(Math.random() * 6 * 60_000);
    proactiveTimer = setTimeout(() => { void fireProactive(); }, wait);
  }

  function proactiveClaimed() {
    // 主窗口和桌宠窗口各跑一份计时器，用 localStorage 的抢占时间戳避免同时开口。
    try {
      const key = 'anemone.petProactive.claim';
      const last = Number(localStorage.getItem(key) || 0);
      if (Date.now() - last < 90_000) return true;
      localStorage.setItem(key, String(Date.now()));
      return false;
    } catch {
      return false;
    }
  }

  async function fireProactive({ force = false } = {}) {
    const settings = proactiveSettings();
    if (!settings.enabled && !force) return;
    scheduleProactive();
    const characterId = getCharacter()?.id;
    if (!characterId || busy || pending || chatJob || chat.hidden === false) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const idleMinutes = Math.round((Date.now() - lastActivity) / 60_000);
    if (!force && idleMinutes < settings.minMinutes) return;
    if (!force && proactiveClaimed()) return;
    proactiveReading?.abort?.();
    const controller = new AbortController();
    proactiveReading = controller;
    try {
      const result = await request('proactive', {
        body: { characterId, idleMinutes },
        signal: controller.signal,
      });
      if (!result?.ok || !Array.isArray(result.segments) || !result.segments.length) return;
      // 不打断她的对话：只有还空闲、且没有新消息时才开口。
      if (busy || pending || chatJob || !chat.hidden) return;
      if (!proactiveSettings().enabled) return;
      await presentSegments(result.segments, characterId, { name: result.name, source: 'proactive' });
    } catch { /* 主动搭话失败就安静待着 */ } finally {
      if (proactiveReading === controller) proactiveReading = null;
    }
  }

  function selectTab(tab) {
    selectedTab = tab;
    for (const button of document.querySelectorAll('[data-pet-settings-tab]')) {
      button.setAttribute('aria-pressed', String(button.dataset.petSettingsTab === tab));
    }
    for (const page of document.querySelectorAll('[data-pet-settings-page]')) page.hidden = page.dataset.petSettingsPage !== tab;
  }

  function openSettings() {
    if (!hasSettings) return false;
    selectTab(selectedTab);
    models.hidden = true;
    voiceToggle.checked = voiceEnabled();
    void runSettings(selectedTab === 'voice' ? voiceForm : aiForm, selectedTab === 'voice' ? voiceMessage : aiMessage, async (signal) => {
      const config = await request('config', { signal });
      signal.throwIfAborted();
      fillAi(config.dialogue);
      voiceUrl.value = config.voice.url;
    if (voiceEngineDir) voiceEngineDir.value = config.voice.engineDir || '';
    if (voiceEngineDir) voiceEngineDir.value = config.voice.engineDir || '';
      aiMessage.textContent = '未配置时会播放角色的本地台词。';
      if (selectedTab === 'voice') await readVoiceStatus(signal);
      else voiceMessage.textContent = '';
    });
    return true;
  }

  $('#petChatClose')?.addEventListener('click', () => setOpen(false));
  $('#petChatForm')?.addEventListener('submit', sendMessage);
  clear?.addEventListener('click', clearHistory);
  input?.addEventListener('input', syncSend);
  input?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!send.disabled) input.form.requestSubmit();
  });
  // 附件：按钮选文件、粘贴图片、拖进输入框。
  attachBtn?.addEventListener('click', () => attachInput?.click());
  attachInput?.addEventListener('change', (event) => {
    const files = [...(event.target.files || [])];
    event.target.value = '';
    void addFiles(files);
  });
  input?.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.items || [])]
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (!files.length) return;
    event.preventDefault();
    void addFiles(files);
  });
  chat.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    chat.classList.add('is-dropping');
  });
  chat.addEventListener('dragleave', (event) => {
    if (event.target === chat) chat.classList.remove('is-dropping');
  });
  chat.addEventListener('drop', (event) => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    chat.classList.remove('is-dropping');
    void addFiles(event.dataTransfer.files);
  });
  toggle?.addEventListener('click', () => setOpen(chat.hidden));
  if (hasSettings) {
    aiForm.addEventListener('submit', (event) => { event.preventDefault(); void saveAi(); });
    $('#petAiModels')?.addEventListener('click', () => saveAi('models'));
    $('#petAiTest')?.addEventListener('click', () => saveAi('test'));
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
  }

  scheduleProactive();

  return {
    openChat() { setOpen(true); },
    closeChat() { setOpen(false); },
    toggleChat() { setOpen(chat.hidden); },
    isOpen() { return !chat.hidden; },
    openSettings,
    closeSettings: cancelSettings,
    hasSettings,
    // 主动搭话：界面上的任何互动都调一次，把计时重来。
    markActivity,
    proactive: proactiveSettings,
    setProactive: saveProactiveSettings,
    fireProactive,
    characterChanged() {
      cancelSettings();
      input.value = '';
      clearAttachments();
      markActivity();
      void refreshChat();
    },
    dismissChat() {
      if (chat.hidden) return false;
      setOpen(false);
      return true;
    },
    suspend() {
      clearTimeout(proactiveTimer);
      cancelChat();
      cancelSettings();
      render();
    },
    resume() {
      scheduleProactive();
      if (!chat.hidden) void refreshChat();
    },
  };
}
