/**
 * Long-term facts the desktop pet keeps about you.
 * ------------------------------------------------------------------
 * Chat history is short (16 turns) and gets trimmed, so it is not memory.
 * This store holds small, durable statements like "他在做毕业设计，deadline 是 12 月"
 * that the agent writes with the `remember` tool and reads back into the
 * system prompt on every turn.
 *
 * Stored per character in data/pet-facts.json so two characters do not share
 * a memory of you.
 */
import fs from 'node:fs';
import path from 'node:path';

const FACTS_FILE = 'pet-facts.json';
const MAX_FACTS = 60;
const MAX_FACT_LENGTH = 240;

function cleanFact(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, MAX_FACT_LENGTH);
}

export function createPetMemory({ dataDir, log = () => {} }) {
  const file = path.join(dataDir, FACTS_FILE);
  let cache = null;

  function read() {
    if (cache) return cache;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const out = { version: 1, characters: {} };
      if (raw && typeof raw === 'object' && raw.characters) {
        for (const [id, list] of Object.entries(raw.characters)) {
          if (!/^CHR_\d{6}$/.test(id) || !Array.isArray(list)) continue;
          out.characters[id] = list
            .filter((item) => item && item.text)
            .map((item) => ({
              id: String(item.id || ''),
              text: cleanFact(item.text),
              at: item.at || 0,
              hits: Number(item.hits) || 0,
            }))
            .filter((item) => item.text)
            .slice(-MAX_FACTS);
        }
      }
      cache = out;
    } catch {
      cache = { version: 1, characters: {} };
    }
    return cache;
  }

  function write(next) {
    fs.mkdirSync(dataDir, { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(temp, file);
    cache = next;
  }

  function list(characterId) {
    return (read().characters[characterId] || []).slice();
  }

  function remember(characterId, text) {
    if (!/^CHR_\d{6}$/.test(String(characterId || ''))) throw new Error('角色编号无效');
    const value = cleanFact(text);
    if (!value) throw new Error('要记住的内容是空的');
    const next = read();
    const list = (next.characters[characterId] || []).slice();
    const existing = list.find((item) => item.text === value);
    if (existing) {
      existing.at = Date.now();
      existing.hits += 1;
      write(next);
      return { ok: true, duplicate: true, fact: existing };
    }
    const fact = {
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      text: value,
      at: Date.now(),
      hits: 0,
    };
    list.push(fact);
    next.characters[characterId] = list.slice(-MAX_FACTS);
    write(next);
    log('info', '记住了一件事', { characterId });
    return { ok: true, duplicate: false, fact };
  }

  function forget(characterId, factId) {
    const next = read();
    const list = next.characters[characterId] || [];
    const before = list.length;
    next.characters[characterId] = list.filter((item) => item.id !== factId);
    write(next);
    return { ok: true, removed: before - next.characters[characterId].length };
  }

  function clear(characterId) {
    const next = read();
    const removed = (next.characters[characterId] || []).length;
    delete next.characters[characterId];
    write(next);
    return { ok: true, removed };
  }

  /** 关键词命中数排序；没有命中就按最近写入，保证提示词里总有几条。 */
  function recall(characterId, query = '', limit = 6) {
    const list = list(characterId);
    if (!list.length) return [];
    const words = String(query || '')
      .toLowerCase()
      .split(/[\s,，。、!！?？;；:：()（）\[\]【】]+/)
      .filter((word) => word.length >= 2);
    const scored = list.map((item) => {
      const text = item.text.toLowerCase();
      let score = 0;
      for (const word of words) if (text.includes(word)) score += 2;
      return { item, score };
    });
    scored.sort((a, b) => (b.score - a.score) || (b.item.at - a.item.at));
    const picked = scored.filter((entry) => entry.score > 0).slice(0, limit);
    const fill = scored.filter((entry) => !picked.includes(entry)).slice(0, Math.max(0, limit - picked.length));
    return [...picked, ...fill]
      .slice(0, limit)
      .map((entry) => {
        const item = entry.item;
        item.hits += 1;
        return { id: item.id, text: item.text, at: item.at };
      });
  }

  return { list, remember, forget, clear, recall, _file: file };
}
