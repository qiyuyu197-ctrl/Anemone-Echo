/**
 * public/src/pet/delivery.js — 桌宠的「语气调度」
 * ------------------------------------------------------------------
 * 问题：以前所有回复共用一个语速（默认 1.50×），而模型十次里有六七次不给
 * mood，于是难过、撒娇、认真、玩笑都用同一条「登录问候」参考音、同一个速度
 * 念出来——听感就是「情绪很赶、没在听你说话」。
 *
 * 现在把「什么话、什么氛围、什么场合 → 用什么情绪和语速说」做成一张表：
 *   · mood     ＝ 情绪底色（平静 / 开心 / 柔软 / 傲娇 / 认真）
 *   · occasion ＝ 场合（安慰、道别、问候、道谢、被夸、回忆、约定、打趣、点歌…）
 *   · pace     ＝ 模型自己给的快慢提示（slow / normal / quick）
 *   · 时段     ＝ 凌晨、清晨、白天、傍晚、深夜，深夜会自动放轻放慢
 *   · 领主状态 ＝ 他这句是累了 / 很开心 / 一般，累了就先放慢再安慰
 * 最终 rate 会乘上用户在「声音」里调的整体偏好（0.85~1.20×）。
 *
 * 这个文件被浏览器（public/src/pet/pet.js）和 Node 服务端
 * （server-lib/pet-dialogue.mjs）同时 import，所以不能碰 DOM 或 Node API。
 */

export const MOODS = ['neutral', 'happy', 'soft', 'tsun', 'serious'];
export const PACES = ['slow', 'normal', 'quick'];

export const MOOD_LABELS = {
  neutral: '平静',
  happy: '开心',
  soft: '柔软',
  tsun: '傲娇',
  serious: '认真',
};

export const PACE_LABELS = {
  slow: '放慢',
  normal: '日常',
  quick: '轻快',
};

/** 模型偶尔会写同义词，全部折回五种情绪底色。 */
const MOOD_ALIASES = {
  neutral: 'neutral', calm: 'neutral', default: 'neutral', normal: 'neutral', relaxed: 'neutral',
  happy: 'happy', excited: 'happy', joy: 'happy', cheerful: 'happy', glad: 'happy', proud: 'happy',
  soft: 'soft', sad: 'soft', gentle: 'soft', lonely: 'soft', worried: 'soft', tender: 'soft',
  sleepy: 'soft', tired: 'soft', pity: 'soft',
  tsun: 'tsun', tsundere: 'tsun', shy: 'tsun', pout: 'tsun', embarrassed: 'tsun', bashful: 'tsun',
  serious: 'serious', angry: 'serious', determined: 'serious', firm: 'serious', solemn: 'serious',
  // 模型偶尔把枚举写成中文
  平静: 'neutral', 日常: 'neutral', 开心: 'happy', 高兴: 'happy', 柔软: 'soft', 难过: 'soft',
  温柔: 'soft', 傲娇: 'tsun', 害羞: 'tsun', 认真: 'serious', 严肃: 'serious',
};

const PACE_ALIASES = {
  slow: 'slow', slower: 'slow', soft: 'slow', calm: 'slow', gentle: 'slow', lazy: 'slow',
  normal: 'normal', medium: 'normal', default: 'normal', steady: 'normal', neutral: 'normal',
  quick: 'quick', fast: 'quick', faster: 'quick', excited: 'quick', lively: 'quick', cheerful: 'quick',
  慢: 'slow', 放慢: 'slow', 正常: 'normal', 日常: 'normal', 快: 'quick', 轻快: 'quick',
};

export function normalizeMood(value) {
  const key = String(value || '').trim().toLowerCase();
  if (MOODS.includes(key)) return key;
  return MOOD_ALIASES[key] || '';
}

export function normalizePace(value) {
  const key = String(value || '').trim().toLowerCase();
  if (PACES.includes(key)) return key;
  return PACE_ALIASES[key] || '';
}

/* ---------------- 情绪底色 → 语速 / 句间停顿 ---------------- */

// GPT-SoVITS 的正式语速参数是 speed_factor（默认 1.0，官方 webui 范围 0.6~1.65）。
// 本机 SakuraTTS 原生后端没有实现 speed_factor（会 400），只能在播放端做很小的
// 整体调整。这里刻意把范围收得很窄（0.94~1.06）：
//   · 参考音本身已经决定了 80% 的语速和情绪；
//   · 同一段对话里如果一会儿 0.7×、一会儿 1.5×，听感会「极不正常」；
//   · 情绪差异交给参考音、短句和停顿，不靠把整句话拉慢。
const MOOD_RATE = {
  neutral: 1.0,
  happy: 1.02,
  soft: 0.97,
  tsun: 1.0,
  serious: 0.98,
};

// 服务端会把合成音频里超过上限的死寂压到 targetGap 附近，这里给的是
// 「两句之间该留多少」的基准；柔软的句子可以留得比日常长一点。
const MOOD_GAP = {
  neutral: 0.2,
  happy: 0.16,
  soft: 0.26,
  tsun: 0.18,
  serious: 0.24,
};

const PACE_BY_MOOD = {
  neutral: 'normal',
  happy: 'normal',
  soft: 'slow',
  tsun: 'normal',
  serious: 'slow',
};

const PACE_RATE = { slow: -0.02, normal: 0, quick: 0.015 };
const PACE_GAP = { slow: 0.015, normal: 0, quick: -0.02 };

/* ---------------- 场 合 ---------------- */

const OCCASION_LABELS = {
  comfort: '安慰陪伴',
  farewell: '道别',
  greeting: '打招呼',
  apology: '道歉',
  gratitude: '道谢',
  praise: '被夸',
  memory: '回忆',
  promise: '约定',
  serious: '认真叮嘱',
  tease: '打趣傲娇',
  request: '答应点歌',
  question: '轻声追问',
  playful: '俏皮',
  daily: '日常',
};

const OCCASION_RATE = {
  comfort: -0.012,
  farewell: -0.01,
  greeting: 0,
  apology: -0.01,
  gratitude: -0.005,
  praise: 0.008,
  memory: -0.015,
  promise: -0.008,
  serious: -0.008,
  tease: 0.005,
  request: 0.01,
  question: 0,
  playful: 0.012,
  daily: 0,
};

const OCCASION_GAP = {
  comfort: 0.02,
  farewell: 0.02,
  greeting: 0,
  apology: 0.015,
  gratitude: 0,
  praise: 0,
  memory: 0.03,
  promise: 0.01,
  serious: 0.01,
  tease: 0,
  request: -0.03,
  question: -0.01,
  playful: -0.02,
  daily: 0,
};

const FAREWELL_RE = /晚安|再见|明天见|下次见|早点睡|去睡吧|おやすみ|またね|さようなら/;
const GREETING_RE = /你回来|回来了|欢迎回来|早上好|晚上好|下午好|你来了|おかえり|おはよう|こんばんは|ただいま/;
const APOLOGY_RE = /对不起|抱歉|原谅|是我不好|ごめん|申し訳/;
const GRATITUDE_RE = /谢谢|谢啦|感谢|ありがとう|感謝/;
const MEMORY_RE = /以前|曾经|那时候|那时|回忆|记得|那时候|小时候|昔|あの頃|思い出|覚えて/;
const PROMISE_RE = /一定|答应|约好|发誓|守护|别担心|放心|絶対|約束|守る|任せて/;
const SERIOUS_RE = /重要|认真|注意|小心|不能|必须|千万|覚悟|大事/;
const TEASE_RE = /哼|才不|笨蛋|讨厌|别扭|别闹|ふん|ばか|別に|うるさい|知らない/;
const PLAYFUL_RE = /哈哈|呵呵|ふふ|えへへ|嘻嘻|嘿嘿|真期待/;
const PRAISE_USER_RE = /厉害|好棒|真棒|优秀|了不起|可爱|好厉害|すごい|さすが/;

/* ---------------- 领主这句话的状态 ---------------- */

const USER_LOW_RE = /累|困|烦|难过|不开心|心情不好|压力|加班|熬夜|失眠|哭|被骂|失败|难受|无聊|没意思|撑不住|不想动|头疼|头痛|生病|病了|不舒服|好冷|沮丧|郁闷|焦虑|崩溃|糟透|不顺|疲惫/;
const USER_HIGH_RE = /开心|高兴|好耶|棒|好听|喜欢|成功|考过|过了|放假|赢了|太好了|哈哈|爽|赞|惊喜|期待|不错/;

/** 他在跟你说「我累了 / 我好开心」——语音要先照顾他的状态。 */
export function detectUserTone(message) {
  const text = String(message || '').trim();
  if (!text) return 'neutral';
  if (USER_LOW_RE.test(text)) return 'low';
  if (USER_HIGH_RE.test(text)) return 'high';
  return 'neutral';
}

/* ---------------- 时段：氛围 ---------------- */

export function atmosphereFor(hour = new Date().getHours()) {
  const value = Number(hour);
  const h = Number.isFinite(value) ? ((Math.floor(value) % 24) + 24) % 24 : new Date().getHours();
  if (h < 5) return { id: 'deep-night', label: '凌晨', rate: -0.01, gap: 0.025 };
  if (h < 8) return { id: 'early-morning', label: '清晨', rate: -0.005, gap: 0.015 };
  if (h < 12) return { id: 'morning', label: '上午', rate: 0.003, gap: 0 };
  if (h < 17) return { id: 'afternoon', label: '午后', rate: 0, gap: 0 };
  if (h < 20) return { id: 'evening', label: '傍晚', rate: 0, gap: 0 };
  if (h < 23) return { id: 'night', label: '晚上', rate: -0.005, gap: 0.01 };
  return { id: 'deep-night', label: '深夜', rate: -0.01, gap: 0.025 };
}

/* ---------------- 模型没给 mood 时的兜底推断 ---------------- */

const MOOD_CUES = {
  happy: [
    { re: /开心|高兴|快乐|喜欢|笑|谢谢|太好了|愛|爱|嬉し|楽しい|ありがとう|大好き|うれ|やった|うれしい|很高兴|真棒|太好啦|よかった/, weight: 1.2 },
  ],
  soft: [
    { re: /难过|伤心|寂寞|哭|对不起|抱歉|寂|悲|涙|ごめん|会いたい|辛|累|疲惫|休息|陪着|安静|慢慢|ゆっくり|お疲れ|大丈夫|心配|そばに|慢慢来|不急/, weight: 1.1 },
  ],
  tsun: [
    { re: /哼|才不|笨蛋|讨厌|别扭|害羞|別に|ばか|ふん|嫌|ムッ|うるさい|知らない|だって/, weight: 1.6 },
  ],
  serious: [
    { re: /重要|一定|守护|认真|放心|誓|絶対|守|覚悟|約束|请务必|千万|记住|答应|不能|必须/, weight: 1.2 },
  ],
};

function scoreMood(body, userTone, previousUserTone, previousMood) {
  const scores = { neutral: 0.15, happy: 0, soft: 0, tsun: 0, serious: 0 };
  for (const mood of ['happy', 'soft', 'tsun', 'serious']) {
    for (const cue of MOOD_CUES[mood]) {
      if (cue.re.test(body)) scores[mood] += cue.weight;
    }
  }
  // 标点也是语气：感叹号偏开心，省略号偏柔软，句尾问号偏平静的追问。
  if (/[！!]/.test(body)) scores.happy += 0.4;
  if (/……|\.\.\./.test(body)) scores.soft += 0.45;
  if (/[？?]\s*$/.test(body)) scores.neutral += 0.15;
  if (userTone === 'low' || previousUserTone === 'low') scores.soft += 0.9;
  if (userTone === 'high') scores.happy += 0.35;
  if (previousMood && Object.prototype.hasOwnProperty.call(scores, previousMood)) {
    scores[previousMood] += 0.12;
  }
  return scores;
}

/**
 * 模型漏掉 mood 时，从中文 + 日语 + 领主状态里猜一个。
 * 推断顺序：认真 > 傲娇 > 柔软 > 开心 > 平静，同分时优先更明确的那一种。
 */
export function inferMood({ text = '', speech = '', userTone = 'neutral', previousUserTone = 'neutral', previousMood = '' } = {}) {
  const body = `${text} ${speech}`.trim();
  if (!body) return 'neutral';
  const scores = scoreMood(body, userTone, previousUserTone, previousMood);
  let best = 'neutral';
  let bestScore = 0;
  for (const mood of ['serious', 'tsun', 'soft', 'happy', 'neutral']) {
    if (scores[mood] > bestScore) {
      best = mood;
      bestScore = scores[mood];
    }
  }
  return bestScore >= 0.4 ? best : 'neutral';
}

/* ---------------- 场 合 判 断 ---------------- */

export function detectOccasion({
  text = '',
  speech = '',
  userMessage = '',
  userTone = 'neutral',
  mood = 'neutral',
  intent = '',
  hour = new Date().getHours(),
} = {}) {
  const body = `${text} ${speech}`.trim();
  const message = String(userMessage || '');
  const atmosphere = atmosphereFor(hour);
  if (intent === 'play') return 'request';
  if (FAREWELL_RE.test(body)) return 'farewell';
  // 领主已经说累了 / 难过了：先按「陪着」处理，哪怕她这句是打招呼或道歉。
  if (userTone === 'low') return 'comfort';
  if (GREETING_RE.test(body)) return 'greeting';
  if (APOLOGY_RE.test(body)) return 'apology';
  if (GRATITUDE_RE.test(body)) return 'gratitude';
  if (atmosphere.id === 'deep-night' && mood === 'soft') return 'comfort';
  if (PRAISE_USER_RE.test(message) && userTone !== 'low') return 'praise';
  if (MEMORY_RE.test(body)) return 'memory';
  if (PROMISE_RE.test(body)) return 'promise';
  if (mood === 'serious' || SERIOUS_RE.test(body)) return 'serious';
  if (mood === 'tsun' || TEASE_RE.test(body)) return 'tease';
  if (PLAYFUL_RE.test(body) && mood === 'happy') return 'playful';
  if (/[？?]\s*$/.test(body) || /[？?]/.test(body.slice(-8))) return 'question';
  return 'daily';
}

/* ---------------- 汇总成一次「怎么说」 ---------------- */

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * 决定这一句该怎么念。
 *
 * @param {object} input
 * @param {string} input.text         中文显示文本
 * @param {string} input.speech       日语朗读文本
 * @param {string} [input.mood]       模型给的情绪；缺省时推断
 * @param {string} [input.pace]       模型给的快慢；缺省时按情绪取
 * @param {string} [input.userMessage]     领主这一句
 * @param {string} [input.previousUserMessage] 领主上一句（只回「嗯」时沿用刚才的情绪）
 * @param {string} [input.previousMood]     上一条回复的情绪（避免语气突变）
 * @param {number} [input.hour]       0~23，缺省用本机时间
 * @param {string} [input.intent]     'play' 表示在答应点歌
 * @returns {{mood:string,moodLabel:string,pace:string,paceLabel:string,occasion:string,occasionLabel:string,
 *   atmosphere:string,atmosphereLabel:string,userTone:string,rate:number,fragmentInterval:number,
 *   label:string,reason:string}}
 */
export function planDelivery(input = {}) {
  const text = String(input.text || '');
  const speech = String(input.speech || '');
  const userMessage = String(input.userMessage || '');
  const previousUserMessage = String(input.previousUserMessage || '');
  const hour = Number.isFinite(Number(input.hour)) ? Number(input.hour) : new Date().getHours();
  const atmosphere = atmosphereFor(hour);

  const userTone = detectUserTone(userMessage);
  const previousTone = detectUserTone(previousUserMessage);
  // 他只回「嗯」「哦」时，沿用刚才那句的状态，别一秒变回轻快。
  const effectiveUserTone = userTone === 'neutral' && previousTone !== 'neutral' ? previousTone : userTone;

  const explicitMood = normalizeMood(input.mood);
  let mood = explicitMood
    || inferMood({
      text,
      speech,
      userTone: effectiveUserTone,
      previousUserTone: previousTone,
      previousMood: normalizeMood(input.previousMood),
    });
  let pace = normalizePace(input.pace) || PACE_BY_MOOD[mood];
  // 柔软、认真、或者领主正难过的时候，不允许「轻快」把句子赶完。
  if ((mood === 'soft' || mood === 'serious') && pace === 'quick') pace = 'normal';
  if (effectiveUserTone === 'low' && pace === 'quick') pace = 'normal';

  const occasion = detectOccasion({
    text,
    speech,
    userMessage,
    userTone: effectiveUserTone,
    mood,
    intent: input.intent || '',
    hour,
  });
  // 模型没给 mood 时：道别、深夜的陪伴都该软下来，而不是用最亮的登录问候念。
  if (!explicitMood && mood === 'neutral' && (occasion === 'farewell' || occasion === 'comfort')) {
    mood = 'soft';
    if (!normalizePace(input.pace)) pace = 'slow';
    else if (pace === 'quick') pace = 'normal';
  }

  let rate = MOOD_RATE[mood]
    + (OCCASION_RATE[occasion] || 0)
    + PACE_RATE[pace]
    + atmosphere.rate;
  if (effectiveUserTone === 'low') rate -= 0.008;
  if (effectiveUserTone === 'high') rate += 0.005;
  // 官方 speed_factor 默认 1.0；这里只允许非常轻微的整体浮动，
  // 避免同一段对话里出现 0.7× / 1.5× 这种「语速极不正常」的跳变。
  rate = round2(clamp(rate, 0.94, 1.06));

  let gap = MOOD_GAP[mood]
    + (OCCASION_GAP[occasion] || 0)
    + PACE_GAP[pace]
    + atmosphere.gap;
  if (effectiveUserTone === 'low') gap += 0.01;
  if (/……/.test(speech)) gap += 0.015;
  gap = round2(clamp(gap, 0.12, 0.32));

  const reason = [
    `${MOOD_LABELS[mood]}（${mood}）`,
    `${OCCASION_LABELS[occasion]}（${occasion}）`,
    `${PACE_LABELS[pace]}（${pace}）`,
    `${atmosphere.label}（${atmosphere.id}）`,
    effectiveUserTone === 'low' ? '领主累了' : (effectiveUserTone === 'high' ? '领主心情不错' : ''),
  ].filter(Boolean).join(' · ');

  return {
    mood,
    moodLabel: MOOD_LABELS[mood],
    pace,
    paceLabel: PACE_LABELS[pace],
    occasion,
    occasionLabel: OCCASION_LABELS[occasion],
    atmosphere: atmosphere.id,
    atmosphereLabel: atmosphere.label,
    userTone: effectiveUserTone,
    rate,
    fragmentInterval: gap,
    label: `${MOOD_LABELS[mood]} · ${OCCASION_LABELS[occasion]}`,
    reason,
  };
}

/** 给设置页和日志用的短句，例如「柔软 · 安慰陪伴 · 0.83×」。 */
export function describeDelivery(delivery) {
  if (!delivery || typeof delivery !== 'object') return '';
  return delivery.label || '';
}
