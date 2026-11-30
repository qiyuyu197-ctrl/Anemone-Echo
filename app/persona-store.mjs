/**
 * Persona settings + character cards + chat memory import/export.
 * ------------------------------------------------------------------
 * The generated persona files under `public/assets/memento/personas/` are
 * derived from the game's own data and get rebuilt, so user edits never go
 * there. They live in `data/persona-overrides.json` and are merged on read:
 *
 *   base persona (generated) + override (user) -> effective persona
 *
 * A "character card" is a portable JSON document (plus an optional PNG with
 * the same JSON embedded in a tEXt chunk, the way SillyTavern does it) that
 * carries the editable persona fields for one character. Memory export is the
 * chat history for one character or the whole roster.
 */
import fs from 'node:fs';
import path from 'node:path';

const PERSONA_ID = /^CHR_\d{6}$/;
const OVERRIDES_FILE = 'persona-overrides.json';
const CARD_SPEC = 'anemone.character-card';
const MEMORY_SPEC = 'anemone.memory';
export const CARD_VERSION = 1;

/** Editable fields: anything else is ignored on import/save. */
const FIELD_LIMITS = {
  name: 40,
  address: 24,
  title: 60,
  description: 1200,
  personality: 1200,
  style: 800,
  greeting: 400,
  example: 1200,
  notes: 800,
};

function cleanText(value, limit) {
  const text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  return text.slice(0, limit);
}

function cleanLines(value, limit = 12, lineLimit = 200) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/\n+/);
  return list
    .map((line) => cleanText(line, lineLimit))
    .filter(Boolean)
    .slice(0, limit);
}

export function normalizeOverride(payload = {}) {
  const out = {};
  for (const [key, limit] of Object.entries(FIELD_LIMITS)) {
    if (payload[key] === undefined) continue;
    const text = cleanText(payload[key], limit);
    if (text) out[key] = text;
    else if (key === 'name') out[key] = '';
    else out[key] = '';
  }
  if (payload.voiceLines !== undefined) {
    out.voiceLines = cleanLines(payload.voiceLines, 12, 200);
  }
  return out;
}

export function createPersonaStore({ dataDir, personaDir, chatHistoryFile = '', log = () => {} }) {
  const overridesPath = path.join(dataDir, OVERRIDES_FILE);
  const historyPath = chatHistoryFile || path.join(dataDir, 'pet-chat-history.json');
  let cache = null;

  function readOverrides() {
    if (cache) return cache;
    try {
      const raw = JSON.parse(fs.readFileSync(overridesPath, 'utf8'));
      const characters = raw?.characters && typeof raw.characters === 'object' ? raw.characters : {};
      const value = { version: 1, characters: {} };
      for (const [id, patch] of Object.entries(characters)) {
        if (!PERSONA_ID.test(id) || !patch || typeof patch !== 'object') continue;
        value.characters[id] = normalizeOverride(patch);
      }
      cache = value;
    } catch {
      cache = { version: 1, characters: {} };
    }
    return cache;
  }

  function writeOverrides(next) {
    fs.mkdirSync(dataDir, { recursive: true });
    const temp = `${overridesPath}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, overridesPath);
    cache = next;
  }

  function readBase(id) {
    if (!personaDir || !PERSONA_ID.test(id)) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(personaDir, `${id}.json`), 'utf8'));
    } catch {
      return null;
    }
  }

  /** 官方人设 + 用户改动合成后的有效人设。 */
  function load(id) {
    const base = readBase(id);
    const override = readOverrides().characters[id];
    if (!base) return override ? { id, ...override, custom: true } : null;
    if (!override) return base;
    const merged = {
      ...base,
      name: override.name || base.name,
      address: override.address ?? base.address,
      profile: { ...(base.profile || {}) },
      voiceLines: Array.isArray(override.voiceLines) && override.voiceLines.length
        ? override.voiceLines
        : base.voiceLines,
      editor: {
        title: override.title || '',
        personality: override.personality || '',
        style: override.style || '',
        greeting: override.greeting || '',
        example: override.example || '',
        notes: override.notes || '',
      },
      edited: true,
    };
    if (override.description) merged.profile.description = override.description;
    return merged;
  }

  function save(id, payload) {
    if (!PERSONA_ID.test(String(id || ''))) throw new Error('角色编号无效');
    const patch = normalizeOverride(payload);
    const next = { ...readOverrides(), characters: { ...readOverrides().characters } };
    const existing = next.characters[id] || {};
    const merged = { ...existing, ...patch };
    // 空字段表示「恢复官方这一项」，直接删掉键。
    for (const [key, value] of Object.entries(merged)) {
      if (value === '' || (Array.isArray(value) && !value.length)) delete merged[key];
    }
    if (Object.keys(merged).length) {
      merged.updatedAt = new Date().toISOString();
      next.characters[id] = merged;
    } else {
      delete next.characters[id];
    }
    writeOverrides(next);
    return describe(id);
  }

  function reset(id) {
    if (!PERSONA_ID.test(String(id || ''))) throw new Error('角色编号无效');
    const next = { ...readOverrides(), characters: { ...readOverrides().characters } };
    delete next.characters[id];
    writeOverrides(next);
    return describe(id);
  }

  function isEdited(id) {
    return Boolean(readOverrides().characters[id]);
  }

  /** 给前端编辑器用的完整视图：官方值、当前值、是否改过。 */
  function describe(id) {
    const base = readBase(id);
    const override = readOverrides().characters[id] || null;
    const effective = load(id);
    const pick = (persona) => ({
      name: persona?.name || '',
      address: persona?.address || '',
      description: persona?.profile?.description || '',
      voiceLines: Array.isArray(persona?.voiceLines) ? persona.voiceLines : [],
      title: persona?.editor?.title || '',
      personality: persona?.editor?.personality || '',
      style: persona?.editor?.style || '',
      greeting: persona?.editor?.greeting || '',
      example: persona?.editor?.example || '',
      notes: persona?.editor?.notes || '',
    });
    return {
      id,
      edited: Boolean(override),
      updatedAt: override?.updatedAt || '',
      official: base ? pick(base) : null,
      current: effective ? pick(effective) : null,
      hasPersona: Boolean(base),
    };
  }

  /* ---------------- 角色卡 ---------------- */

  function exportCard(id) {
    const view = describe(id);
    if (!view.current) throw new Error('这一位还没有角色档案');
    const current = view.current;
    const card = {
      spec: CARD_SPEC,
      spec_version: CARD_VERSION,
      exportedAt: new Date().toISOString(),
      character: { id, name: current.name },
      persona: {
        name: current.name,
        address: current.address,
        description: current.description,
        title: current.title,
        personality: current.personality,
        style: current.style,
        greeting: current.greeting,
        example: current.example,
        notes: current.notes,
        voice_lines: current.voiceLines,
      },
      origin: { app: 'Anemone Echo', source: 'MementoMori' },
      editedFields: view.edited ? Object.keys(readOverrides().characters[id] || {}) : [],
    };
    return card;
  }

  /** 兼容别的角色卡格式：尽量把常见字段读出来。 */
  function readCardPersona(card) {
    const persona = card?.persona && typeof card.persona === 'object' ? card.persona : card?.data || card || {};
    const firstMessage = Array.isArray(persona.first_mes)
      ? persona.first_mes.join('\n')
      : (persona.first_mes ?? persona.greeting ?? persona.firstMessage ?? '');
    const example = Array.isArray(persona.mes_example)
      ? persona.mes_example.join('\n')
      : (persona.mes_example ?? persona.example ?? persona.exampleDialogue ?? '');
    return {
      name: persona.name ?? card?.character?.name ?? '',
      address: persona.address ?? persona.user_address ?? '',
      description: persona.description ?? persona.personality ?? '',
      title: persona.title ?? persona.creator_notes ?? '',
      personality: persona.personality ?? '',
      style: persona.style ?? persona.speech_style ?? '',
      greeting: firstMessage,
      example,
      notes: persona.notes ?? persona.scenario ?? '',
      voiceLines: persona.voice_lines ?? persona.voiceLines ?? persona.mes_example ?? [],
    };
  }

  function importCard(card, { targetId = '' } = {}) {
    if (!card || typeof card !== 'object') throw new Error('角色卡内容不是有效的 JSON');
    if (card.spec && card.spec !== CARD_SPEC && !card.spec.startsWith('chara_card')) {
      throw new Error(`不认识的角色卡格式：${String(card.spec).slice(0, 40)}`);
    }
    const id = String(targetId || card?.character?.id || '').toUpperCase();
    if (!PERSONA_ID.test(id)) {
      throw new Error('角色卡里没有有效的角色编号（CHR_000000）');
    }
    if (!readBase(id) && !readOverrides().characters[id]) {
      throw new Error(`本机没有 ${id} 的角色档案，无法导入`);
    }
    const payload = normalizeOverride(readCardPersona(card));
    const saved = save(id, payload);
    log('info', '导入角色卡', { id, edited: saved.edited });
    return saved;
  }

  /* ---------------- 记忆（聊天记录） ---------------- */

  function readHistoryAll() {
    try {
      const raw = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
      const out = {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
      for (const [id, turns] of Object.entries(raw)) {
        if (!PERSONA_ID.test(id) || !Array.isArray(turns)) continue;
        out[id] = turns
          .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant'))
          .map((turn) => ({ role: turn.role, content: cleanText(turn.content, 1200) }))
          .filter((turn) => turn.content);
      }
      return out;
    } catch {
      return {};
    }
  }

  function writeHistoryAll(value) {
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    const temp = `${historyPath}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, historyPath);
  }

  function exportMemory(id = '') {
    const all = readHistoryAll();
    if (id) {
      if (!PERSONA_ID.test(id)) throw new Error('角色编号无效');
      return {
        spec: MEMORY_SPEC,
        spec_version: 1,
        exportedAt: new Date().toISOString(),
        character: { id },
        turns: all[id] || [],
      };
    }
    return {
      spec: MEMORY_SPEC,
      spec_version: 1,
      exportedAt: new Date().toISOString(),
      characters: Object.entries(all).map(([cid, turns]) => ({ id: cid, turns })),
    };
  }

  /** merge：保留原有记录并按时间追加；replace：整体替换。 */
  function importMemory(payload, { mode = 'merge', targetId = '' } = {}) {
    if (!payload || typeof payload !== 'object') throw new Error('记忆文件内容不是有效的 JSON');
    const entries = [];
    if (Array.isArray(payload.characters)) {
      for (const entry of payload.characters) {
        if (entry?.id) entries.push({ id: String(entry.id).toUpperCase(), turns: entry.turns });
      }
    } else if (Array.isArray(payload.turns)) {
      const id = String(targetId || payload?.character?.id || '').toUpperCase();
      if (!PERSONA_ID.test(id)) throw new Error('记忆文件里没有有效的角色编号');
      entries.push({ id, turns: payload.turns });
    } else {
      throw new Error('记忆文件格式不认识');
    }
    const all = readHistoryAll();
    let imported = 0;
    for (const entry of entries) {
      if (!PERSONA_ID.test(entry.id) || !Array.isArray(entry.turns)) continue;
      const incoming = entry.turns
        .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant'))
        .map((turn) => ({ role: turn.role, content: cleanText(turn.content, 1200) }))
        .filter((turn) => turn.content);
      if (!incoming.length) continue;
      if (mode === 'replace') {
        all[entry.id] = incoming.slice(-120);
      } else {
        const existing = all[entry.id] || [];
        const seen = new Set(existing.map((turn) => `${turn.role}\u0000${turn.content}`));
        const fresh = incoming.filter((turn) => !seen.has(`${turn.role}\u0000${turn.content}`));
        all[entry.id] = [...existing, ...fresh].slice(-120);
      }
      imported += 1;
    }
    writeHistoryAll(all);
    log('info', '导入记忆', { characters: imported, mode });
    return { imported, characters: Object.keys(all).length, mode };
  }

  return {
    load,
    save,
    reset,
    describe,
    isEdited,
    exportCard,
    importCard,
    exportMemory,
    importMemory,
    _paths: { overridesPath, historyPath },
  };
}
