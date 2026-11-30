/**
 * Tools the desktop pet can actually use.
 * ------------------------------------------------------------------
 * Two kinds:
 *   • server tools  — run here (remember / recall / search_library),
 *   • client actions — returned to the UI to perform (play a song, open a
 *     memory chapter, switch character, set a reminder).
 *
 * The model sees OpenAI-style function schemas. Endpoints that do not support
 * tool calling still work: the reply JSON may carry an `actions` array and the
 * same registry executes it.
 */

const MAX_ACTIONS = 3;

/** 角色/歌曲检索用的小索引，避免每次工具调用都扫整份名册。 */
function buildIndex({ characters = [], songs = [] }) {
  const characterRows = characters.map((character) => ({
    id: character.id,
    name: character.name || '',
    aliases: [character.name2, character.nameEn].filter(Boolean),
    number: character.number || 0,
  }));
  const songRows = songs.map((song) => ({
    number: song.number,
    title: song.title?.ja || song.title?.en || '',
    titleZh: song.title?.zh || song.title?.en || '',
    character: song.name || '',
    characterId: song.characterId || '',
  }));
  return { characters: characterRows, songs: songRows };
}

function scoreText(haystack, needle) {
  const text = String(haystack || '').toLowerCase();
  const query = String(needle || '').toLowerCase().trim();
  if (!query) return 0;
  if (text === query) return 100;
  if (text.startsWith(query)) return 70;
  if (text.includes(query)) return 45;
  let score = 0;
  for (const char of query) if (text.includes(char)) score += 1;
  return score >= 3 ? score : 0;
}

export function createPetTools({ memory, getLibrary = () => ({ characters: [], songs: [] }), log = () => {} }) {
  let indexCache = null;
  // 名册是静态的，但曲库可能要等 bootstrap 建好；缓存 30 秒足够。
  let indexAt = 0;
  function index() {
    if (!indexCache || Date.now() - indexAt > 30_000) {
      indexCache = buildIndex(getLibrary());
      indexAt = Date.now();
    }
    return indexCache;
  }

  function searchLibrary(query, { limit = 6 } = {}) {
    const { characters, songs } = index();
    const rankedCharacters = characters
      .map((row) => ({
        row,
        score: Math.max(scoreText(row.name, query), ...row.aliases.map((alias) => scoreText(alias, query))),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => ({ id: entry.row.id, name: entry.row.name, number: entry.row.number }));
    const rankedSongs = songs
      .map((row) => ({ row, score: Math.max(scoreText(row.title, query), scoreText(row.titleZh, query)) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((entry) => ({
        number: entry.row.number,
        title: entry.row.title || entry.row.titleZh,
        character: entry.row.character,
      }));
    return { characters: rankedCharacters, songs: rankedSongs };
  }

  /** 模型看得到的工具清单（OpenAI function calling 格式）。 */
  const schemas = [
    {
      type: 'function',
      function: {
        name: 'remember',
        description: '把关于玩家的一件值得长期记住的事写进记忆（偏好、近况、约定、重要的人或日期）。只记稳定的事实，不要记一次性的闲聊。',
        parameters: {
          type: 'object',
          properties: {
            fact: { type: 'string', description: '一句话事实，用她的视角写，例如「他最近在赶毕业设计，12 月 5 日交」。' },
          },
          required: ['fact'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'recall',
        description: '查询自己以前记住的关于玩家的事。',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string', description: '想回忆的关键词。' } },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_library',
        description: '在本机的角色名册和角色曲库里搜索；想知道有没有某个角色或某首歌时用。',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string', description: '角色名或歌名的一部分。' } },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'play_song',
        description: '播放一首角色歌。',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string', description: '歌名或角色名。' } },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'open_memory',
        description: '打开某个角色的回忆剧场，从第一话开始读。',
        parameters: {
          type: 'object',
          properties: { character: { type: 'string', description: '角色名或编号。' } },
          required: ['character'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'switch_character',
        description: '把桌面上的角色换成另一位。',
        parameters: {
          type: 'object',
          properties: { character: { type: 'string', description: '角色名或编号。' } },
          required: ['character'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'set_reminder',
        description: '给自己（也是给玩家）设一个定时提醒，到点她会主动说话。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '到点要说的话或提醒内容。' },
            minutes: { type: 'number', description: '多少分钟后提醒，最小 1，最大 1440。' },
          },
          required: ['text', 'minutes'],
        },
      },
    },
  ];

  const CLIENT_TOOLS = new Set(['play_song', 'open_memory', 'switch_character', 'set_reminder']);

  function execute(name, args, { characterId }) {
    const tool = String(name || '');
    const input = args && typeof args === 'object' ? args : {};
    if (tool === 'remember') return memory.remember(characterId, input.fact);
    if (tool === 'recall') return { facts: memory.recall(characterId, String(input.query || ''), 8) };
    if (tool === 'search_library') return searchLibrary(String(input.query || ''));
    if (CLIENT_TOOLS.has(tool)) {
      // 客户端动作：服务端只做校验，真正执行交给界面。
      if (tool === 'set_reminder') {
        const minutes = Math.max(1, Math.min(1440, Number(input.minutes) || 0));
        const text = String(input.text || '').trim().slice(0, 200);
        if (!text || !minutes) return { ok: false, error: '提醒内容或时间不合法' };
        return { ok: true, client: true, action: 'reminder', text, minutes };
      }
      const query = String(input.query || input.character || '').trim();
      if (!query) return { ok: false, error: '缺少搜索内容' };
      const found = searchLibrary(query, { limit: 3 });
      return {
        ok: true,
        client: true,
        action: tool,
        query,
        candidates: tool === 'play_song' ? found.songs : found.characters,
      };
    }
    return { ok: false, error: `没有这个工具：${tool}` };
  }

  /** 把模型给的 tool_calls 变成可执行的批量动作。 */
  function runCalls(calls, context) {
    return calls.slice(0, MAX_ACTIONS).map((call) => {
      const name = call?.function?.name || call?.name || '';
      let args = call?.function?.arguments ?? call?.arguments ?? {};
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = {}; }
      }
      let result;
      try {
        result = execute(name, args, context);
      } catch (error) {
        result = { ok: false, error: String(error?.message || error).slice(0, 160) };
      }
      log('info', '桌宠用了工具', { tool: name, ok: result?.ok !== false });
      return { id: call?.id || '', name, args, result };
    });
  }

  return { schemas, execute, runCalls, searchLibrary, _clientTools: CLIENT_TOOLS };
}
