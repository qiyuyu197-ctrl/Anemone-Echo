import { $ } from './util.js';
import { typeText, audioDuration, countSpeechUnits } from './typewriter.js';

/**
 * 主动搭话的间隔范围（分钟）。
 * 设置面板和桌宠窗口共用这三个数，改一处两边都变。
 */
export const PROACTIVE_INTERVAL_MIN = 1;
export const PROACTIVE_INTERVAL_MAX = 180;
export const PROACTIVE_INTERVAL_DEFAULT = 22;

/** 把任意输入收成 1–180 的整数分钟。 */
export function normalizeProactiveInterval(value) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return PROACTIVE_INTERVAL_DEFAULT;
  return Math.max(PROACTIVE_INTERVAL_MIN, Math.min(PROACTIVE_INTERVAL_MAX, Math.round(minutes)));
}

/** 主动搭话的偏好存在 `anemone.petProactive`：{ enabled, intervalMinutes, minMinutes }。 */
export const PROACTIVE_STORE_KEY = 'petProactive';

function readProactiveStoreRaw() {
  try {
    const raw = JSON.parse(localStorage.getItem(`anemone.${PROACTIVE_STORE_KEY}`) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeProactiveStore(patch) {
  const merged = { ...readProactiveStoreRaw(), ...patch };
  try {
    localStorage.setItem(`anemone.${PROACTIVE_STORE_KEY}`, JSON.stringify(merged));
  } catch { /* storage blocked */ }
  return merged;
}

/**
 * 开关读的是同一个键。
 *
 * 以前设置面板写 `anemone.proactive`、桌宠窗口写 `anemone.petProactive`：
 * 在主窗口关掉主动搭话，桌宠窗口那份计时器完全不知道，照样会开口。
 */
export function readProactiveEnabled() {
  return readProactiveStoreRaw().enabled !== false;
}

export function writeProactiveEnabled(value) {
  const enabled = Boolean(value);
  writeProactiveStore({ enabled });
  return enabled;
}

/** 读一次间隔（设置面板和桌宠窗口都用它，避免两边各写一套解析）。 */
export function readProactiveInterval() {
  const stored = readProactiveStoreRaw();
  return normalizeProactiveInterval(stored.intervalMinutes ?? stored.minMinutes);
}

/** 只改间隔，不动开关；写回 minMinutes 是为了让旧版本读到时不是默认值。 */
export function writeProactiveInterval(value) {
  const minutes = normalizeProactiveInterval(value);
  writeProactiveStore({ intervalMinutes: minutes, minMinutes: minutes });
  return minutes;
}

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
    signal?.throwIfAborted?.();
    const url = URL.createObjectURL(blob);
    return playVoice(url, characterId, { rate: delivery?.rate, temporary: true });
  }

  /** 合成一段音频，返回 blob URL（不播放），方便多段并行准备。 */
  async function synthesizeBlob(characterId, text, delivery, signal) {
    const blob = await request('speak', { body: { characterId, text, mood: delivery?.mood,
      rate: delivery?.rate, fragmentInterval: delivery?.fragmentInterval }, signal, wav: true });
    /**
     * 主动搭话没有 AbortController（不是用户发起的一轮对话），signal 是 undefined。
     * 以前这里直接 `signal.throwIfAborted()`，于是主动搭话在**拿到 wav 之后**抛
     * TypeError，被 presentSegments 的 .catch(() => '') 吞掉 —— 现象就是自动搭话
     * 永远只有文字、没有声音，还看不出错在哪。
     */
    signal?.throwIfAborted?.();
    return URL.createObjectURL(blob);
  }

  /**
   * 播一段并等到它念完（或超时），多段回复之间靠它排队。
   *
   * 关键点：语音结束的回调是**同步接上下一段**的触发点，超时只是兜底。
   * 兜底时间按「这段音频的真实时长 + 余量」给，不能按字数估 ——
   * 短句字数少、估出来的超时却可能比音频还长，多段之间就会多插一段静默。
   */
  function playAndWait(url, characterId, { rate = 1, chars = 20, seconds = 0 } = {}) {
    const expected = Number(seconds) > 0
      ? (Number(seconds) / Math.max(0.5, Number(rate) || 1)) * 1000
      : Math.max(2000, chars * 220);
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      // 播放被浏览器拒绝 / 音频坏了时也要往下走，别把整段对话卡死。
      const timer = setTimeout(finish, expected + 2500);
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
   * 一次回复里的多段：合并成**一条连续的话**说出来。
   *
   * 以前是逐段串行：第 1 段念完 → 空一拍 → 第 2 段念完 → 空一拍。观感上像
   * 一台机器一句一句往外挤，而且每段之间那 1~1.5 秒气泡是空的（实测 1352ms
   * 拍到空白）。用户要的是「一口气把话说完」。
   *
   * 现在的做法：
   *   1. 先把所有段拼成一条文本（段与段之间换行），一次性显示；
   *   2. 语音仍然按段合成、按段播放（接口本来就是一段一个 wav），但**不留间隙**：
   *      下一段的音频在第一段播完的同一时刻接上；
   *   3. 文字由「所有段的总时长」统一驱动，所以整条话是连续长出来的，
   *      而不是每段各开一个打字机、中间重新开始。
   */
  async function presentSegments(segments, characterId, { job, name, source = 'remote', asTurns = true, proactive = false } = {}) {
    const list = Array.isArray(segments) && segments.length ? segments : null;
    if (!list) return false;
    const stillActive = () => (!job || !job.signal?.aborted) && getCharacter()?.id === characterId;
    let pending = [];
    if (voiceEnabled()) {
      // 主动开口没有点击手势：先把音频图谱建起来，否则合成好了也播不出声。
      if (proactive) {
        try { audio?.ensureContext?.(); } catch { /* noop */ }
      }
      // 并行准备：整条话的音频一次性排队合成，播第一段时后面的已经在路上了。
      pending = list.map((segment, index) => synthesizeBlob(characterId, segment.speech || segment.text, segment.delivery, job?.signal)
        .catch((error) => {
          console.warn(`[pet] 第 ${index + 1} 段语音合成失败：`, error?.message || error);
          if (proactive && index === 0) notice('语音引擎没接上，这一句只有文字。');
          return '';
        }));
    }

    // 整条话的文本：多段之间换行，读起来是一段完整的发言。
    const lines = list.map((segment) => String(segment.text || '').trim()).filter(Boolean);
    const fullText = lines.join('\n');
    const spoken = fullText.length > 240 ? `${fullText.slice(0, 240)}…` : fullText;
    if (!spoken) return false;

    // 聊天记录一次性补齐，不让它在说话过程中一条条往上冒。
    if (asTurns) {
      turns = [
        ...turns,
        ...list.map((segment) => ({ who: 'actor', text: String(segment.text || '').trim(), source })),
      ].filter((turn) => turn.text).slice(-16);
      canClear = true;
      render();
    }

    const rate = Number(list[0]?.delivery?.rate) || 1;
    /**
     * 语音预算：等太久不出字比"只有文字"更难受，所以只等第一段。
     * 主动搭话给得短（1.5s）：引擎冷启动要十几秒，不能让她干等着。
     */
    const voiceBudget = proactive ? 1500 : 0;
    const firstUrl = await settleVoice(pending[0], voiceBudget);
    if (!stillActive()) {
      if (firstUrl) URL.revokeObjectURL(firstUrl);
      return false;
    }
    // 第一段的真实时长（拿不到就是 0，后面按字数估）。
    const firstSeconds = firstUrl ? await audioDuration(firstUrl) : 0;

    /**
     * 整条话该用多久长出来。
     *
     * 先给每段一个预估值（有音频用它的真实时长，没有就按字数估），加起来
     * 就是总时长 —— 一开始就按"整条话"铺，而不是只按第一段铺（那样 39 个字
     * 会在一秒出头全涌出来，后面两段的声音还在放，字却已经到底了）。
     * 后面某段真正轮到、拿到准确时长时，再用 extendTo 顺延修正。
     */
    const estimate = (index) => {
      const text = String(list[index]?.text || '');
      return Math.max(0.7, countSpeechUnits(text) / 9);
    };
    const timings = list.map((_, index) => (index === 0
      ? (firstSeconds > 0 ? firstSeconds / rate : estimate(0))
      : estimate(index)));

    // 已确定落地的音频（第 0 段此刻就有了，后面轮到谁再补谁）。
    const urls = [firstUrl];
    const typing = typeText(spoken, {
      onUpdate: (partial) => showBubble(partial, name, { typing: true }),
      unitsPerSecond: 9,
    });
    const totalAtStart = timings.reduce((sum, value) => sum + value, 0);
    if (firstUrl) typing.syncToDuration(totalAtStart);
    else typing.play();

    /**
     * 一段接一段地播，中间不留空档。
     *
     * 后一段的音频如果还没合成完，就把打字机延长到"它真的接上"为止 ——
     * 于是文字会继续慢慢往下长，而不是停在某一句上干等（以前每段之间
     * 那 1~1.5 秒的空白就是这么来的）。
     */
    for (const [index, ready] of pending.entries()) {
      if (!stillActive()) break;
      const text = String(list[index]?.text || '');
      const units = countSpeechUnits(text);
      let url = urls[index];
      // 这段音频的真实时长（秒），交给 playAndWait 做超时兜底。
      let seconds = index === 0 ? firstSeconds : 0;
      if (!url && ready) {
        /**
         * 轮到它了但合成还没回来：给一个短窗口。
         * 第一段已经等过预算了（firstUrl 拿到了就在 urls[0] 里），走到这里说明
         * 它当时就没合成出来，不必再等一次 —— 多等一秒只会让声音和文字错位。
         * 后面几段给 1.2s：引擎不可用时不该让整段话卡住，文字照常往下长就行。
         */
        url = await settleVoice(ready, index === 0 ? 0 : 1200);
        urls[index] = url;
        if (!url && stillActive()) {
          typing.extendTo(timings.reduce((sum, value) => sum + value, 0) + Math.max(0.7, units / 9));
        }
        if (url) {
          seconds = await audioDuration(url);
          timings[index] = seconds > 0 ? seconds / rate : Math.max(0.7, units / 9);
          typing.extendTo(timings.reduce((sum, value) => sum + value, 0));
        }
      } else if (url && seconds <= 0) {
        // 已经有音频但时长还没量（第 0 段量过；这里兜住以后新增的分支）。
        seconds = await audioDuration(url);
        if (seconds > 0) timings[index] = seconds / rate;
      }
      if (!stillActive()) break;
      if (!url) {
        // 这段确实没有语音：按字数留出说话的时间，但文字照常继续长。
        await new Promise((resolve) => {
          const started = performance.now();
          const wait = () => {
            if (!stillActive() || performance.now() - started > 2600) { resolve(); return; }
            setTimeout(wait, 100);
          };
          setTimeout(wait, 100);
        });
        continue;
      }
      await playAndWait(url, characterId, { rate, chars: text.length, seconds });
    }
    typing.finish();
    return true;
  }

  /**
   * 取一段合成结果。budget > 0 时最多等这么久：超时返回空串（走"只有文字"的路），
   * 并且把迟到的 blob URL 释放掉。
   */
  function settleVoice(task, budget) {
    if (!task) return Promise.resolve('');
    if (!(budget > 0)) return task;
    const timeout = new Promise((resolve) => { setTimeout(() => resolve(''), budget); });
    return Promise.race([task, timeout]).then((url) => {
      if (!url) {
        // 已经放弃等待：等它回来就立刻吊销，免得这些 wav 一直挂在内存里。
        task.then((late) => { if (late) URL.revokeObjectURL(late); }).catch(() => {});
      }
      return url;
    });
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

  const PROACTIVE_KEY = `anemone.${PROACTIVE_STORE_KEY}`;
  let proactiveTimer = 0;
  let lastActivity = Date.now();
  let proactiveReading = null;

  function proactiveSettings() {
    const stored = readProactiveStoreRaw();
    return {
      enabled: stored.enabled !== false,
      // 老版本只存过 minMinutes，两个键都认，读旧的不会退回默认值。
      intervalMinutes: normalizeProactiveInterval(
        stored.intervalMinutes ?? stored.minMinutes,
      ),
    };
  }

  function saveProactiveSettings(patch = {}) {
    const current = proactiveSettings();
    const enabled = patch.enabled === undefined ? current.enabled : Boolean(patch.enabled);
    const intervalMinutes = normalizeProactiveInterval(
      patch.intervalMinutes === undefined ? current.intervalMinutes : patch.intervalMinutes,
    );
    writeProactiveStore({
      enabled,
      intervalMinutes,
      // 兼容旧版本读 minMinutes 的地方。
      minMinutes: intervalMinutes,
    });
    scheduleProactive();
    return { enabled, intervalMinutes };
  }

  /** 任何互动都算「她在陪你」，把主动说话的计时重来。 */
  function markActivity() {
    lastActivity = Date.now();
    scheduleProactive();
  }

  function scheduleProactive() {
    clearTimeout(proactiveTimer);
    proactiveTimer = 0;
    const settings = proactiveSettings();
    if (!settings.enabled) return;
    const base = settings.intervalMinutes * 60_000;
    /**
     * 抖动按间隔成比例，最多 90 秒。
     * 以前是固定再加 0~6 分钟：定 5 分钟的人实际要等 5~11 分钟，看着像设置没生效。
     */
    const jitter = Math.round(Math.min(90_000, base * 0.12) * Math.random());
    proactiveTimer = setTimeout(() => { void fireProactive(); }, base + jitter);
  }

  /**
   * 主动搭话前先把语音引擎拉起来。
   *
   * 手动聊天时用户点过按钮，浏览器/引擎都有了"用户意图"，也有几十秒的等待预期；
   * 主动开口这两样都没有：没有手势，也没人替我们等模型加载。所以这里提前并行
   * 预热（引擎冷启动要十几秒），否则合成请求会在引擎还没起来时就超时，
   * 结果只剩文字、没有声音。
   */
  function warmVoiceEngine() {
    if (!voiceEnabled()) return;
    void request('warm-voice', { body: {} }).catch(() => {});
    // 没有用户手势时 WebAudio 图谱可能还没建，先建好再播才拿得到口型。
    try { audio?.ensureContext?.(); } catch { /* noop */ }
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
    if (!force && idleMinutes < settings.intervalMinutes) return;
    if (!force && proactiveClaimed()) return;
    proactiveReading?.abort?.();
    const controller = new AbortController();
    proactiveReading = controller;
    // 和生成台词并行：她说话的这十几秒正好用来把引擎叫起来。
    warmVoiceEngine();
    try {
      const result = await request('proactive', {
        body: { characterId, idleMinutes },
        signal: controller.signal,
      });
      if (!result?.ok || !Array.isArray(result.segments) || !result.segments.length) return;
      // 不打断她的对话：只有还空闲、且没有新消息时才开口。
      if (busy || pending || chatJob || !chat.hidden) return;
      if (!proactiveSettings().enabled) return;
      await presentSegments(result.segments, characterId, {
        name: result.name, source: 'proactive', proactive: true,
      });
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

  // 主窗口和桌宠窗口各有一份计时器：一边改了间隔 / 开关，另一边立刻重排。
  window.addEventListener('storage', (event) => {
    if (event.key !== PROACTIVE_KEY) return;
    scheduleProactive();
  });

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
