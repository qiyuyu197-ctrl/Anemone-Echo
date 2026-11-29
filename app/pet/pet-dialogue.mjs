import { forwardAbort } from './forward-abort.mjs';
/**
 * server-lib/pet-dialogue.mjs — 桌宠对白（角色人设 + 可选的 OpenAI 兼容接口）
 * ------------------------------------------------------------------
 * 之前的版本只把角色名塞进 3 行系统提示，而且接口地址缺 `/chat/completions`
 * 时静默回退到 5 句写死的台词，所以「配了 API 也还是那几句」。
 *
 * 现在：
 *   · 每个角色读取 public/assets/memento/personas/<CHR_ID>.json（由
 *     tools/build-pet-personas.mjs 从游戏人物介绍 + 小故事 + 首页台词生成）；
 *   · 系统提示词带上人物介绍、前两章经历、称呼、口吻样例，以及**现在几点**和
 *     「什么场合该用什么情绪、什么语速」的语气调度表；
 *   · 模型按 mood + pace 输出这句话的情绪和快慢，服务端再用
 *     public/src/pet-delivery.js 换算成实际语速和句间停顿；
 *   · 保留每个角色的多轮上下文，回复才会「接得住」上一句；
 *   · 接口地址自动补 `/chat/completions`，模型名写错时按接口返回的可用模型
 *     自动纠正一次；所有失败都会带回真实原因，不再假装成功；
 *   · 离线时改用角色自己的首页台词，而不是同一套通用短句。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  atmosphereFor,
  normalizeMood,
  normalizePace,
  planDelivery,
} from '../../public/src/pet-delivery.js';

const CONFIG_FILE = 'pet-chat.json';
const HISTORY_FILE = 'pet-chat-history.json';
const CONFIG_KEYS = new Set(['url', 'model', 'apiKey']);
const MAX_MESSAGE = 300;
const MAX_REPLY = 120;
const MAX_SPEECH = 180;
const MAX_HISTORY_TURNS = 16;
const REQUEST_TIMEOUT = 32_000;
const PERSONA_ID = /^CHR_\d{6}$/;

const WORLD = [
  '《MementoMori》的世界已被名为「诅咒」的灾厄摧毁：国家倾覆，魔女背负着不幸的宿命。',
  '玩家是统率魔女的「领主」，也是她熟悉、愿意亲近的人。',
  '现在是和平的日常时间——她待在桌面上陪着你，不是在战斗或演剧情。',
].join('');

const REPLY_FORMAT = [
  '只输出一个 JSON 对象，不要 Markdown 代码块、不要 JSON 以外的任何文字：',
  '{"text":"简体中文回复，1~2 句，不超过 60 字","speech":"同一句意思的自然日语口语，供日语语音朗读，不超过 55 字","mood":"neutral","pace":"normal"}',
  'text 里只能有简体中文；speech 里只能有日语。',
  'mood 只能选 neutral / happy / soft / tsun / serious 之一：平静、开心、柔软（难过、温柔、陪着）、傲娇害羞、认真。',
  'pace 只能选 slow / normal / quick 之一：这句话该说多快。slow 放慢、留白；normal 日常；quick 轻快、短促。',
  'speech 要像真人直接说出口：一次只说一件事，需要停顿的地方用「、」或「……」，不要一路念到底，不写括号里的动作或旁白。',
].join('\n');

const VOICE_DIRECTION = [
  '【语气调度｜先判断场合，再决定情绪和语速】',
  '· 日常闲聊 / 他随口搭话：mood=neutral，pace=normal。只回应他说的那一件事，别急着追问。',
  '· 他刚回来、刚打开桌宠：先轻轻接一句「你回来啦」之类的，mood=neutral 或 happy，pace=normal。',
  '· 他说累、困、难过、被骂、压力大、睡不好：mood=soft，pace=slow。句子更短，先陪着；不要分析、不要讲道理、不要连着问问题。',
  '· 他夸你、谢你、分享好消息：mood=happy，pace=normal；也可以 tsun（嘴上不在意，其实很高兴），但只说一句，不要连珠炮。',
  '· 他逗你、说你笨蛋、故意惹你：mood=tsun，pace=normal。短句、别扭一点，不要长篇解释。',
  '· 说重要的事、约好、叮嘱他照顾自己：mood=serious，pace=slow。少开玩笑、少用感叹号。',
  '· 深夜或清晨：整体放轻放慢；他困了就道晚安，不要拉着他聊。',
  '· 他沉默、只回「嗯」「哦」：不要追问，给一句安静的陪伴，或轻轻换个轻松的话题。',
  '· 一条回复里只保留一种情绪；不要前半句撒娇、后半句又讲大道理。',
].join('\n');

function clean(value, max = 500) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function sha1(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex');
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const SCENE_NOTES = {
  'deep-night': '已经是深夜，四周很安静。她要把声音放轻、放慢；领主还没睡就轻轻提醒他休息，但不要念叨。',
  'early-morning': '现在是清晨，领主刚醒或正要开始一天。语气轻一点，不要一上来就热闹。',
  morning: '现在是上午。日常的节奏就好，不用刻意兴奋。',
  afternoon: '现在是午后。可以放松地闲聊，注意别把两三件事挤在一句里。',
  evening: '现在是傍晚。说话可以软一点，问问领主今天过得怎么样。',
  night: '现在是晚上。语气慢慢收下来，不要越聊越亢奋。',
};

/** 把「现在几点」交给模型，语气调度才有场合可依。 */
function sceneLine(now = new Date()) {
  const date = now instanceof Date ? now : new Date();
  const clock = `${date.getMonth() + 1}月${date.getDate()}日（周${WEEKDAYS[date.getDay()]}）`
    + `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const atmosphere = atmosphereFor(date.getHours());
  return `${clock}，${atmosphere.label}。${SCENE_NOTES[atmosphere.id] || SCENE_NOTES.afternoon}`;
}

/** 把用户填的地址补全成可用的 chat/completions 地址，并给出备用候选 */
function endpointCandidates(raw) {
  const value = String(raw || '').trim();
  if (!value) return [];
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('对话接口地址不是合法 URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('对话接口只支持 http/https');
  if (url.username || url.password || url.search || url.hash) throw new Error('对话接口地址不能包含登录信息、查询参数或片段');
  const base = `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  const list = [];
  if (/\/chat\/completions$/i.test(base)) list.push(base);
  else if (/\/v\d+$/i.test(base)) list.push(`${base}/chat/completions`);
  else {
    list.push(`${base}/v1/chat/completions`);
    list.push(`${base}/chat/completions`);
  }
  return [...new Set(list)];
}

function baseOf(endpoint) {
  return String(endpoint || '').replace(/\/chat\/completions\/?$/i, '');
}

function safeEndpoint(raw) {
  return endpointCandidates(raw)[0] || '';
}

/** JSON 里偶尔多一个尾逗号 / 少了花括号：按字段名把 text / speech 抠出来，别让日语混进中文。 */
function extractField(source, name) {
  const match = String(source || '').match(new RegExp(`"${name}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`));
  if (!match) return '';
  const value = match[1];
  try { return JSON.parse(`"${value}"`); } catch { /* 非法转义就按原文用 */ }
  return value
    .replace(/\\n/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function parseJsonReply(content) {
  const text = String(content || '').trim();
  const candidate = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || text;
  for (const attempt of [candidate, text.match(/\{[\s\S]*\}/)?.[0] || '']) {
    if (!attempt) continue;
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === 'object') {
        return {
          text: clean(parsed.text || parsed.reply || parsed.zh || '', MAX_REPLY),
          speech: clean(parsed.speech || parsed.japanese || parsed.ja || '', MAX_SPEECH),
          mood: normalizeMood(parsed.mood || parsed.emotion),
          pace: normalizePace(parsed.pace || parsed.speed || parsed.rate),
        };
      }
    } catch { /* 不是合法 JSON 就继续 */ }
  }
  // 模型把 JSON 写坏（尾逗号、缺括号）时，字段其实还在：直接按 key 取，别走「中文 + 日语」猜测。
  const fieldText = extractField(text, 'text') || extractField(text, 'reply') || extractField(text, 'zh');
  if (fieldText) {
    return {
      text: clean(fieldText, MAX_REPLY),
      speech: clean(
        extractField(text, 'speech') || extractField(text, 'japanese') || extractField(text, 'ja'),
        MAX_SPEECH,
      ),
      mood: normalizeMood(extractField(text, 'mood') || extractField(text, 'emotion')),
      pace: normalizePace(extractField(text, 'pace')),
    };
  }
  // 模型偶尔不按 JSON 回：把「中文 + 空格 + 日语」拆开，至少别让日语进中文气泡。
  const plain = text
    .replace(/^["'「『]+|["'」』]+$/g, '')
    .replace(/^\s*(?:text|zh|中文)\s*[:：]\s*/i, '')
    .replace(/\s*(?:speech|ja|日语)\s*[:：]\s*/gi, '\n')
    .trim();
  const kana = /[\u3040-\u30ff]/;
  const chars = [...plain];
  const kanaAt = chars.findIndex((char) => kana.test(char));
  if (kanaAt > 2) {
    // 日语单词也可能以汉字开头（「疲れた」），往回退到最近的中文句末标点，
    // 否则「疲」会留在中文气泡里、日语语音从「れた」开始念。
    let splitAt = kanaAt;
    for (let index = kanaAt - 1; index >= Math.max(0, kanaAt - 6); index -= 1) {
      if (/[。！？!?；;\n]/.test(chars[index])) {
        splitAt = index + 1;
        break;
      }
    }
    return {
      text: clean(chars.slice(0, splitAt).join('').replace(/[，,、\s]+$/, ''), MAX_REPLY),
      speech: clean(chars.slice(splitAt).join('').replace(/^[\s、，,]+/, ''), MAX_SPEECH),
    };
  }
  return { text: clean(plain, MAX_REPLY), speech: '' };
}

/** 从「The supported API model names are a, b」里取出可用模型 */
function modelOptionsFromError(message) {
  const text = String(message || '');
  const match = text.match(/supported API model names are ([^.;]+)/i)
    || text.match(/available models[^:]*:\s*([^.;]+)/i);
  if (!match) return [];
  return match[1]
    .split(/[,/]|\band\b/gi)
    .map((item) => item.trim().replace(/^`|`$/g, ''))
    .filter((item) => /^[\w.:/-]+$/.test(item))
    .slice(0, 12);
}

function editDistance(a, b) {
  const left = [...String(a)];
  const right = [...String(b)];
  if (!left.length || !right.length) return Math.max(left.length, right.length);
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function closestModel(wanted, options) {
  let best = '';
  let bestScore = Infinity;
  for (const option of options) {
    if (option === wanted) continue;
    const score = editDistance(wanted, option);
    if (score < bestScore) { best = option; bestScore = score; }
  }
  return bestScore > 0 && bestScore <= 2 ? best : '';
}

export function createPetDialogue({ dataDir, personaDir = '', log = () => {} }) {
  const configPath = path.join(dataDir, CONFIG_FILE);
  const historyPath = path.join(dataDir, HISTORY_FILE);
  let config = readConfig();
  let history = readHistory();
  let resolved = { base: '', endpoint: '' };
  let modelCache = { at: 0, endpoint: '', models: [], error: '' };
  let lastOffline = new Map();
  const historyRevision = new Map();
  let configRevision = 0;
  const personaCache = new Map();

  /* ---------------- 配置 ---------------- */

  function readConfig() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
    } catch { /* 首次运行 */ }
    return {
      url: clean(raw.url, 400),
      model: clean(raw.model, 100),
      apiKey: String(raw.apiKey || '').trim(),
    };
  }

  function saveConfig(value = config) {
    fs.mkdirSync(dataDir, { recursive: true });
    const temp = `${configPath}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, configPath);
  }

  function configure(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('对话配置格式不正确');
    }
    for (const key of Object.keys(patch)) {
      if (!CONFIG_KEYS.has(key)) throw new Error(`未知的对话配置项：${key}`);
    }
    const next = {
      url: Object.prototype.hasOwnProperty.call(patch, 'url') ? clean(patch.url, 400) : config.url,
      model: Object.prototype.hasOwnProperty.call(patch, 'model') ? clean(patch.model, 100) : config.model,
      apiKey: Object.prototype.hasOwnProperty.call(patch, 'apiKey')
        ? String(patch.apiKey || '').trim()
        : config.apiKey,
    };
    if (next.url) safeEndpoint(next.url); // 校验 URL
    saveConfig(next);
    config = next;
    configRevision += 1;
    resolved = { base: '', endpoint: '' };
    modelCache = { at: 0, endpoint: '', models: [], error: '' };
    return publicConfig();
  }

  function publicConfig() {
    let endpoint = '';
    try { endpoint = resolved.endpoint || (config.url ? safeEndpoint(config.url) : ''); } catch { /* 旧配置损坏时只展示原文 */ }
    return {
      url: config.url,
      endpoint,
      model: config.model,
      keySet: Boolean(config.apiKey),
      configured: Boolean(config.url && config.model),
    };
  }

  function redact(value, key = config.apiKey) {
    const message = String(value || '');
    return key ? message.split(key).join('[API Key]') : message;
  }

  /* ---------------- 上下文 ---------------- */

  function readHistory() {
    try {
      const raw = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const value = {};
      for (const [id, turns] of Object.entries(raw)) {
        if (!PERSONA_ID.test(id) || !Array.isArray(turns)) continue;
        value[id] = turns
          .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant'))
          .map((turn) => ({ role: turn.role, content: clean(turn.content, 1200) }))
          .filter((turn) => turn.content)
          .slice(-MAX_HISTORY_TURNS);
      }
      return value;
    } catch {
      return {};
    }
  }

  function saveHistory() {
    fs.mkdirSync(dataDir, { recursive: true });
    const temp = `${historyPath}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(history, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, historyPath);
  }

  function remember(characterId, turns) {
    if (!PERSONA_ID.test(characterId)) return;
    const list = history[characterId] || [];
    list.push(...turns);
    history[characterId] = list
      .filter((turn) => turn && turn.content)
      .slice(-MAX_HISTORY_TURNS);
    saveHistory();
  }

  function resetHistory(characterId) {
    if (!PERSONA_ID.test(characterId)) throw new Error('角色编号无效');
    historyRevision.set(characterId, (historyRevision.get(characterId) || 0) + 1);
    delete history[characterId];
    saveHistory();
  }

  /** 给页面恢复上次的对话（只回中文显示文本，不回日语朗读文本） */
  function historyFor(characterId) {
    if (!PERSONA_ID.test(String(characterId || ''))) return [];
    const turns = history[characterId] || [];
    return turns
      .map((turn) => {
        if (turn.role === 'user') return { who: 'user', text: clean(turn.content, MAX_MESSAGE) };
        const parsed = parseJsonReply(turn.content);
        let source;
        try { source = JSON.parse(turn.content)?.source; } catch { /* legacy reply */ }
        return { who: 'actor', text: parsed.text || clean(turn.content, MAX_REPLY), source };
      })
      .filter((turn) => turn.text)
      .slice(-MAX_HISTORY_TURNS);
  }

  /* ---------------- 人设 ---------------- */

  function loadPersona(characterId) {
    if (!personaDir || !PERSONA_ID.test(String(characterId || ''))) return null;
    const file = path.join(personaDir, `${characterId}.json`);
    let stat;
    try { stat = fs.statSync(file); } catch { return null; }
    const cached = personaCache.get(characterId);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.data;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      personaCache.set(characterId, { mtimeMs: stat.mtimeMs, data });
      return data;
    } catch (error) {
      log('warning', '人设文件读取失败', { characterId, error: clean(error?.message, 120) });
      return null;
    }
  }

  function personaSummary(characterId) {
    const persona = loadPersona(characterId);
    if (!persona) return null;
    return {
      id: persona.id,
      name: persona.name,
      description: persona.profile?.description || '',
      birthday: persona.profile?.birthday || '',
      height: persona.profile?.height || 0,
      voiceActor: persona.profile?.voiceActor || '',
      job: persona.profile?.job || '',
      address: persona.address || '',
      storyChapters: Array.isArray(persona.story) ? persona.story.length : 0,
      voiceLines: Array.isArray(persona.voiceLines) ? persona.voiceLines.slice(0, 6) : [],
      storyTitles: Array.isArray(persona.story) ? persona.story.map((item) => item.chapter) : [],
      generatedAt: persona.generatedAt || '',
    };
  }

  function systemPrompt(persona, fallbackName, now = new Date()) {
    const name = clean(persona?.name || fallbackName, 24) || '伊利亚';
    const profile = persona?.profile || {};
    const lines = [];
    lines.push(`你正在扮演手游《MementoMori》里的角色「${name}」。玩家把你放在电脑桌面上，随时点开和你说话。`);
    lines.push('');
    lines.push('【输出格式｜先记住】');
    lines.push(REPLY_FORMAT);
    lines.push('');
    lines.push(`【世界观】${WORLD}`);
    lines.push('');
    lines.push(`【现在】${sceneLine(now)}`);
    if (profile.description) {
      lines.push('');
      lines.push(`【人物介绍】${clean(profile.description, 600)}`);
    }
    const meta = [];
    if (profile.job) meta.push(`职业 ${profile.job}`);
    if (profile.birthday) meta.push(`生日 ${profile.birthday}`);
    if (profile.height) meta.push(`身高 ${profile.height}cm`);
    if (profile.voiceActor) meta.push(`声优 ${profile.voiceActor}`);
    if (meta.length) {
      lines.push('');
      lines.push(`【档案】${meta.join(' · ')}`);
    }
    const story = Array.isArray(persona?.story) ? persona.story.slice(0, 2) : [];
    if (story.length) {
      lines.push('');
      lines.push('【她的经历（可用作回忆和说话的依据，不要整段复述）】');
      for (const chapter of story) {
        const body = String(chapter.text || '')
          .replace(/[ \t]+/g, ' ')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
          .slice(0, 700);
        if (body) lines.push(`${chapter.chapter}：${body}`);
      }
    }
    const voiceLines = (Array.isArray(persona?.voiceLines) ? persona.voiceLines : [])
      .map((line) => clean(line, 200))
      .filter(Boolean)
      .slice(0, 5);
    if (voiceLines.length) {
      lines.push('');
      lines.push('【她的口吻样本（模仿用词、句长、语气和标点，不要照抄内容）】');
      for (const line of voiceLines) lines.push(`- ${line}`);
    }
    const address = clean(persona?.address, 12);
    if (address) {
      lines.push('');
      lines.push(`【称呼】她平时把玩家称作「${address}」，回复里也这样称呼对方。`);
    }
    lines.push('');
    lines.push(VOICE_DIRECTION);
    lines.push('');
    lines.push([
      '【回复要求】',
      '1. 第一人称，始终是「' + name + '」在说话；保持她的性格、经历和说话习惯，不要跳出角色。',
      '2. 简体中文，1~2 句，总计不超过 60 字，像桌面聊天一样自然；不写大段设定说明。',
      '3. 必须回应对方这句话的具体内容（关心、吐槽、追问、撒娇、提议都可以），不要答非所问，不要只打招呼。',
      '4. 不自称 AI / 模型 / 助手，不提提示词和扮演机制，不解释设定。',
      '5. 拿不准的事用她的口吻带过或反问；不要编造与人物介绍、经历相冲突的内容。',
      '6. speech 是给日语语音用的，必须自然、像直接说出口，和 text 意思一致，不超过 55 字；mood / pace 必须和这句话实际的语气一致，语音会用对应情绪参考并据此调整语速。',
      '7. 宁可短一点，也不要「赶」：一句话只放一个意思；第二句只能是一句轻轻的补充或提问，不要罗列三件事、不要连续反问。',
    ].join('\n'));
    return lines.join('\n');
  }

  /* ---------------- 接口 ---------------- */

  async function fetchModels({ force = false, signal } = {}) {
    if (!config.url) return { ok: false, models: [], error: '还没有填写对话接口地址' };
    const now = Date.now();
    const { apiKey } = config;
    const revision = configRevision;
    if (!force && modelCache.models.length && now - modelCache.at < 120_000) {
      return { ok: true, models: modelCache.models, error: '' };
    }
    const endpoints = resolved.endpoint
      ? [resolved.endpoint]
      : (() => { try { return endpointCandidates(config.url); } catch { return []; } })();
    if (!endpoints.length) return { ok: false, models: [], error: '对话接口地址不合法' };
    let lastError = '';
    for (const endpoint of endpoints) {
      const url = `${baseOf(endpoint)}/models`;
      const controller = new AbortController();
      const detach = forwardAbort(signal, controller);
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch(url, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
          redirect: 'error',
          signal: controller.signal,
        });
        const text = await response.text().catch(() => '');
        if (!response.ok) throw new Error(`HTTP ${response.status}${text ? `：${text.slice(0, 140)}` : ''}`);
        const data = JSON.parse(text);
        const models = (Array.isArray(data?.data) ? data.data : [])
          .slice(0, 150)
          .map((item) => clean(redact(item?.id, apiKey), 100))
          .filter(Boolean);
        if (!models.length) throw new Error('接口没有返回模型列表');
        if (revision !== configRevision) return { ok: false, models: [], error: '配置已修改，请重试。' };
        modelCache = { at: now, endpoint: baseOf(endpoint), models, error: '' };
        return { ok: true, models, error: '' };
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error?.name === 'AbortError' ? '读取模型列表超时' : String(error?.message || error);
      } finally {
        clearTimeout(timer);
        detach();
      }
    }
    if (revision !== configRevision) return { ok: false, models: [], error: '配置已修改，请重试。' };
    modelCache = { at: now, endpoint: '', models: [], error: redact(lastError, apiKey).slice(0, 200) };
    return { ok: false, models: [], error: modelCache.error };
  }

  /** speech 偶发为空时补一次日语翻译。 */
  async function fallbackSpeech(text, endpoint, settings, signal) {
    const messages = [
      {
        role: 'system',
        content: '你是日语口语本地化。把用户给你的中文台词改写成自然、简短、适合角色说出口的日语，只输出日语，不要中文、引号、解释或前后缀。',
      },
      { role: 'user', content: text },
    ];
    const result = await postChat(endpoint, messages, settings, signal, 12_000);
    const content = String(result.content || '')
      .trim()
      .replace(/^["'「『]+|["'」』]+$/g, '')
      .replace(/^(?:日语|日本語|Japanese)\s*[:：]\s*/i, '')
      .trim();
    if (!/[\u3040-\u30ff]/.test(content)) return '';
    return clean(content, MAX_SPEECH);
  }

  async function postChat(endpoint, messages, settings, signal, timeout = REQUEST_TIMEOUT) {
    const controller = new AbortController();
    const detach = forwardAbort(signal, controller);
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
        },
        redirect: 'error',
        signal: controller.signal,
        body: JSON.stringify({
          model: settings.model,
          temperature: 0.9,
          max_tokens: 420,
          messages,
        }),
      });
      const text = await response.text().catch(() => '');
      if (!response.ok) {
        const detail = (() => {
          try { return JSON.parse(text)?.error?.message || text; } catch { return text; }
        })();
        const error = new Error(`HTTP ${response.status}${detail ? `：${String(detail).slice(0, 220)}` : ''}`);
        error.status = response.status;
        error.body = String(detail || '').slice(0, 400);
        throw error;
      }
      let data;
      try { data = JSON.parse(text); } catch { throw new Error('对话接口返回的不是 JSON'); }
      const content = data?.choices?.[0]?.message?.content ?? data?.reply ?? data?.text ?? '';
      if (!content) throw new Error('对话接口没有返回文本（检查模型名和接口路径）');
      return { content, model: clean(data?.model, 80) };
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error(`对话接口超时（${Math.round(timeout / 1000)} 秒）`);
      throw error;
    } finally {
      clearTimeout(timer);
      detach();
    }
  }

  /* ---------------- 对话 ---------------- */

  function offlineReply(message, character, characterName) {
    const lines = (character?.captions || []).map((caption, index) => ({
      text: clean(caption, 600),
      audio: character?.voices?.[index] || '',
    })).filter((line) => line.text);
    const fallback = clean(characterName, 24)
      ? `${clean(characterName, 24)}就在这里。连上 AI 之后，我就能自己回答你了。`
      : '我在这里。连上 AI 之后，我就能自己回答你了。';
    let line = { text: fallback, audio: '' };
    if (lines.length) {
      const key = character?.id || characterName;
      const seed = parseInt(sha1(message).slice(0, 8), 16);
      const last = lastOffline.get(key) ?? -1;
      let index = seed % lines.length;
      if (lines.length > 1 && index === last) index = (index + 1) % lines.length;
      lastOffline.set(key, index);
      line = lines[index];
    }
    // 离线台词也要有情绪和语速：同一句「你回来啦」在深夜和中午念得不一样。
    const delivery = planDelivery({
      text: line.text,
      userMessage: message,
      hour: new Date().getHours(),
    });
    return {
      text: line.text,
      audio: line.audio,
      speech: '',
      mood: delivery.mood,
      pace: delivery.pace,
      delivery,
      source: 'offline',
    };
  }

  function hintFor(error) {
    const message = String(error?.message || error || '');
    if (error?.status === 401 || error?.status === 403) {
      return 'API Key 无效或没有权限：在「AI 对话」里重新填写 Key。';
    }
    if (error?.status === 404) {
      return '接口地址不对：填 https://api.deepseek.com 这样的域名即可，后面会自动补 /chat/completions。';
    }
    if (/model/i.test(message) && /(not exist|not found|unsupported|supported API model names)/i.test(message)) {
      return '模型名不对：点「测试连接」会列出接口支持的模型名。';
    }
    if (/timeout|超时|abort/i.test(message)) {
      return '接口超时：检查网络或代理，或者换一个接口地址。';
    }
    if (/ENOTFOUND|ECONNREFUSED|fetch failed|network/i.test(message)) {
      return '连不上接口：检查网络、代理和地址是否写错。';
    }
    return '';
  }

  let playLibrary = null;

  function mementoPlayLibrary() {
    if (playLibrary) return playLibrary;
    playLibrary = [];
    if (!personaDir) return playLibrary;
    try {
      const mementoDir = path.dirname(personaDir);
      const data = JSON.parse(fs.readFileSync(path.join(mementoDir, 'songs.json'), 'utf8'));
      const entries = Array.isArray(data?.songs) ? data.songs : Object.values(data?.songs || {});
      playLibrary = entries.filter((entry) => (
        entry
        && PERSONA_ID.test(String(entry.characterId || ''))
        && (entry.title?.ja || entry.title?.en)
      ));
    } catch (error) {
      log('warning', '桌宠歌曲清单读取失败', { error: clean(error?.message || error, 160) });
    }
    return playLibrary;
  }

  function normalizePlayText(value) {
    return String(value || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[《》「」『』“”"'’‘\s，。！？、,.!?~～…-]/g, '');
  }

  function playTarget(message) {
    const text = String(message || '').trim();
    const match = text.match(
      /^(?:请|能不能|可以)?\s*(?:播放|放一首|放首|放一下|来一首|来首|我想听|想听|听一下)\s*[《「『“"']?\s*([^》」』”"'”，。！？!?\n]{1,60})/i,
    );
    if (!match) return '';
    return clean(
      match[1]
        .replace(/(?:的)?(?:歌曲|歌|音乐|曲子|吧|呗|好吗|可以吗|谢谢|呀|啊)$/gi, '')
        .replace(/^[《「『“"']|[》」』”"']$/g, ''),
      60,
    );
  }

  function resolvePlayRequest(message) {
    const target = playTarget(message);
    if (!target) return null;
    const needle = normalizePlayText(target);
    if (!needle) return null;
    for (const song of mementoPlayLibrary()) {
      const candidates = [
        { value: song.title?.ja, language: 'ja' },
        { value: song.title?.en, language: 'en' },
        { value: song.name, language: 'ja' },
      ].filter((item) => item.value);
      for (const item of candidates) {
        const name = normalizePlayText(item.value);
        if (!name) continue;
        if (needle === name || needle.includes(name)) {
          return {
            type: 'memento',
            number: song.number,
            characterId: song.characterId,
            characterName: song.name || '',
            language: item.language,
            title: song.title?.[item.language] || song.title?.ja || song.name || target,
            query: target,
          };
        }
      }
    }
    return { type: 'query', query: target, title: target };
  }

  async function chat(input = {}, { signal } = {}) {
    const message = clean(input.message, MAX_MESSAGE);
    if (!message) throw new Error('缺少消息内容');
    const { character } = input;
    const characterId = input.characterId;
    const persona = loadPersona(characterId);
    const name = persona?.name || character?.name || '伊利亚';
    const settings = { ...config };
    const revision = configRevision;
    const historyVersion = historyRevision.get(characterId) || 0;
    const configured = Boolean(settings.url && settings.model);
    const keepHistory = input.remember !== false;
    const finish = (reply) => {
      signal?.throwIfAborted();
      if (keepHistory && historyVersion === (historyRevision.get(characterId) || 0)) {
        remember(characterId, [
          { role: 'user', content: message },
          { role: 'assistant', content: JSON.stringify({ text: reply.text, mood: reply.mood, pace: reply.pace, source: reply.source }) },
        ]);
      }
      return { name, configured, ...reply };
    };
    const offline = (error) => finish({
      ...offlineReply(message, character, name),
      error: error ? clean(redact(error.message, settings.apiKey), 300) : '',
      hint: error ? hintFor(error) : '',
    });
    const play = keepHistory ? resolvePlayRequest(message) : null;
    if (play) {
      return finish({
        source: 'action',
        text: play.type === 'memento' ? `为你播放《${play.title}》。` : `本地曲库里没有找到《${play.title}》。`,
        play: play.type === 'memento' ? play : null,
      });
    }
    if (!configured) return offline();

    let candidates;
    try { candidates = resolved.endpoint ? [resolved.endpoint] : endpointCandidates(settings.url); }
    catch (error) { return offline(error); }
    const turns = keepHistory ? history[characterId] || [] : [];
    const previousTurns = [...turns].reverse();
    const previousReply = parseJsonReply(previousTurns.find((turn) => turn.role === 'assistant')?.content);
    const previousUser = previousTurns.find((turn) => turn.role === 'user');
    const system = systemPrompt(persona, name);
    let lastError;
    let repair;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let retry = false;
      for (const endpoint of candidates) {
        try {
          signal?.throwIfAborted();
          const messages = [
            { role: 'system', content: attempt && !repair ? `${system}\n不要照抄上一条已说过的台词。` : system },
            ...turns.map(({ role, content }) => ({ role, content: role === 'assistant' ? parseJsonReply(content).text : content })),
            { role: 'user', content: message },
          ];
          const result = await postChat(endpoint, messages, settings, signal);
          const parsed = parseJsonReply(redact(result.content, settings.apiKey));
          const text = parsed.text;
          if (!text) throw new Error('模型回复为空');
          if (!attempt && text === previousReply.text) {
            retry = true;
            break;
          }
          let speech = parsed.speech || '';
          if (!/[ぁ-ヺ]/.test(speech)) {
            speech = await fallbackSpeech(text, endpoint, settings, signal).catch(() => '');
            speech = redact(speech, settings.apiKey);
          }
          const delivery = planDelivery({
            text, speech, mood: parsed.mood, pace: parsed.pace, userMessage: message,
            previousUserMessage: previousUser?.content, previousMood: previousReply.mood,
          });
          signal?.throwIfAborted();
          if (revision === configRevision) {
            resolved = { endpoint };
            if (repair) {
              const next = { ...config, model: settings.model };
              saveConfig(next);
              config = next;
            }
          }
          return finish({ text, speech, mood: delivery.mood, pace: delivery.pace,
            delivery, source: 'remote', model: redact(result.model || settings.model, settings.apiKey),
            ...(repair ? { repairedModel: repair } : {}),
          });
        } catch (error) {
          signal?.throwIfAborted();
          lastError = error;
          if (!attempt && error.status === 400) {
            const options = modelOptionsFromError(redact(error.body, settings.apiKey));
            const model = options.length && closestModel(settings.model, options);
            if (model) {
              repair = { from: settings.model, to: model };
              settings.model = model;
              retry = true;
            }
          }
          if (error.status !== 404) break;
        }
      }
      if (!retry) break;
    }
    return offline(lastError || new Error('对话接口没有响应'));
  }

  async function testConnection(character, options) {
    const started = Date.now();
    const result = await chat({
      message: '在吗？用一句话跟我打个招呼，顺便说说你现在在做什么。',
      characterId: character.id,
      character,
      remember: false,
    }, options);
    return {
      ok: result.source === 'remote',
      ms: Date.now() - started,
      reply: result,
      models: modelCache.models,
    };
  }

  return {
    configure,
    config: publicConfig,
    chat,
    testConnection,
    fetchModels,
    resetHistory,
    historyFor,
    persona: personaSummary,
    systemPromptFor(characterId, name = '') {
      return systemPrompt(loadPersona(characterId), name);
    },
    _configFile: configPath,
    _historyFile: historyPath,
    _personaDir: personaDir,
  };
}
