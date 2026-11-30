/**
 * Character studio: edit a persona, carry it around as a character card, and
 * move chat memory between installs.
 *
 * The card is plain JSON. The PNG variant embeds the same JSON in a tEXt chunk
 * ("chara"), which is how SillyTavern-style card images work, so the image is
 * still a normal picture everywhere else.
 */
import { $ } from './util.js';

const FIELD_IDS = {
  name: '#personaName',
  address: '#personaAddress',
  description: '#personaDescription',
  personality: '#personaPersonality',
  style: '#personaStyle',
  greeting: '#personaGreeting',
  example: '#personaExample',
  voiceLines: '#personaVoiceLines',
  notes: '#personaNotes',
};

async function api(path, { method = 'GET', body, raw = false } = {}) {
  const response = await fetch(path, {
    method,
    headers: { 'X-Anemone-Pet': '1', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new Error(problem?.error || `接口返回 HTTP ${response.status}`);
  }
  return raw ? response.blob() : response.json();
}

/* ---------------- PNG card: tEXt chunk ---------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function textChunk(keyword, text) {
  const payload = new TextEncoder().encode(`${keyword}\0${text}`);
  const type = new TextEncoder().encode('tEXt');
  const body = new Uint8Array(type.length + payload.length);
  body.set(type, 0);
  body.set(payload, type.length);
  const out = new Uint8Array(12 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.length);
  out.set(body, 4);
  view.setUint32(8 + payload.length, crc32(body));
  return out;
}

/** 在 IEND 之前插入 tEXt，PNG 其余部分原样保留。 */
export function embedPngText(pngBytes, keyword, text) {
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  let offset = 8; // signature
  while (offset < pngBytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...pngBytes.slice(offset + 4, offset + 8));
    if (type === 'IEND') {
      const chunk = textChunk(keyword, text);
      const out = new Uint8Array(pngBytes.length + chunk.length);
      out.set(pngBytes.slice(0, offset), 0);
      out.set(chunk, offset);
      out.set(pngBytes.slice(offset), offset + chunk.length);
      return out;
    }
    offset += 12 + length;
  }
  return pngBytes;
}

/** 从 PNG 里读回 tEXt（keyword=chara 或 anemone.character-card）。 */
export function readPngText(pngBytes) {
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  let offset = 8;
  while (offset + 8 <= pngBytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...pngBytes.slice(offset + 4, offset + 8));
    if (type === 'tEXt') {
      const payload = pngBytes.slice(offset + 8, offset + 8 + length);
      const split = payload.indexOf(0);
      const keyword = new TextDecoder().decode(payload.slice(0, split));
      const text = new TextDecoder().decode(payload.slice(split + 1));
      if (keyword === 'chara' || keyword === 'anemone.character-card') {
        // SillyTavern 的 chara 是 base64 的 JSON。
        try { return JSON.parse(text); } catch { /* 试 base64 */ }
        try { return JSON.parse(decodeURIComponent(escape(atob(text)))); } catch { /* 不是这张卡 */ }
        try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)))); } catch { /* noop */ }
      }
    }
    if (type === 'IEND') break;
    offset += 12 + length;
  }
  return null;
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function bindPersonaStudio({ getCharacter, toast = () => {}, onSaved = () => {} } = {}) {
  const sheet = $('#personaSheet');
  if (!sheet) return null;
  const body = $('#personaBody');
  const status = $('#personaStatus');
  let currentId = '';
  let view = null;
  let busy = false;

  function notice(text, tone = '') {
    if (!status) return;
    status.textContent = text;
    status.dataset.tone = tone;
  }

  function setBusy(on) {
    busy = on;
    for (const button of body.querySelectorAll('button')) button.disabled = on;
  }

  function fill(data) {
    view = data;
    currentId = data.id;
    $('#personaTitle').textContent = `${data.current?.name || data.official?.name || data.id} · 角色设定`;
    $('#personaSubtitle').textContent = data.edited
      ? `本机改过（${String(data.updatedAt || '').slice(0, 16).replace('T', ' ')}），随时可以恢复官方版本。`
      : '改的是本机这份设定，随时可以恢复官方版本。';
    const current = data.current || {};
    $(FIELD_IDS.name).value = current.name || '';
    $(FIELD_IDS.address).value = current.address || '';
    $(FIELD_IDS.description).value = current.description || '';
    $(FIELD_IDS.personality).value = current.personality || '';
    $(FIELD_IDS.style).value = current.style || '';
    $(FIELD_IDS.greeting).value = current.greeting || '';
    $(FIELD_IDS.example).value = current.example || '';
    $(FIELD_IDS.notes).value = current.notes || '';
    $(FIELD_IDS.voiceLines).value = (current.voiceLines || []).join('\n');
    for (const [key, selector] of Object.entries(FIELD_IDS)) {
      const node = $(selector);
      const official = data.official?.[key];
      const value = Array.isArray(official) ? official.join('\n') : (official || '');
      node.placeholder = value ? `官方：${String(value).slice(0, 60)}${String(value).length > 60 ? '…' : ''}` : node.placeholder;
    }
    $('#personaPrompt').hidden = true;
  }

  function collect() {
    return {
      name: $(FIELD_IDS.name).value.trim(),
      address: $(FIELD_IDS.address).value.trim(),
      description: $(FIELD_IDS.description).value.trim(),
      personality: $(FIELD_IDS.personality).value.trim(),
      style: $(FIELD_IDS.style).value.trim(),
      greeting: $(FIELD_IDS.greeting).value.trim(),
      example: $(FIELD_IDS.example).value.trim(),
      notes: $(FIELD_IDS.notes).value.trim(),
      voiceLines: $(FIELD_IDS.voiceLines).value.split('\n').map((line) => line.trim()).filter(Boolean),
    };
  }

  async function open(characterId) {
    if (!characterId) return;
    sheet.hidden = false;
    document.body.classList.add('has-sheet');
    setBusy(true);
    notice('正在读取设定…');
    try {
      const data = await api(`/api/persona/${characterId}`);
      fill(data);
      notice(data.hasPersona ? '' : '这一位还没有官方档案，导入角色卡也能开始。');
    } catch (error) {
      notice(error.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  function close() {
    sheet.hidden = true;
  }

  async function save() {
    if (!currentId || busy) return;
    setBusy(true);
    notice('正在保存…');
    try {
      const data = await api(`/api/persona/${currentId}`, { method: 'PUT', body: collect() });
      fill(data);
      notice('已保存；她下一次开口就会用这份设定。', 'ok');
      toast('角色设定已保存。');
      onSaved(currentId);
    } catch (error) {
      notice(error.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    if (!currentId || busy) return;
    if (!window.confirm('恢复成官方人设？本机改过的内容会被清掉。')) return;
    setBusy(true);
    try {
      const data = await api(`/api/persona/${currentId}/reset`, { method: 'POST', body: {} });
      fill(data);
      notice('已恢复官方版本。', 'ok');
      onSaved(currentId);
    } catch (error) {
      notice(error.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function preview() {
    if (!currentId || busy) return;
    const node = $('#personaPrompt');
    node.hidden = false;
    node.textContent = '正在生成…';
    try {
      // 先存一次，保证预览看到的就是马上会生效的版本。
      await api(`/api/persona/${currentId}`, { method: 'PUT', body: collect() });
      const result = await api(`/api/pet/prompt?characterId=${encodeURIComponent(currentId)}`);
      node.textContent = result.prompt || '(空)';
      notice('');
      onSaved(currentId);
    } catch (error) {
      node.textContent = error.message;
    }
  }

  async function exportJson() {
    if (!currentId) return;
    try {
      const card = await api(`/api/cards/${currentId}`);
      download(new Blob([JSON.stringify(card, null, 2)], { type: 'application/json' }),
        `${currentId}-card.json`);
      notice('角色卡已导出（JSON）。', 'ok');
    } catch (error) {
      notice(error.message, 'error');
    }
  }

  async function exportPng() {
    if (!currentId) return;
    try {
      const card = await api(`/api/cards/${currentId}`);
      const character = getCharacter?.() || {};
      const art = character.art || card.character?.art || '';
      const width = 768;
      const height = 1024;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      const paper = ctx.createLinearGradient(0, 0, width, height);
      paper.addColorStop(0, '#fbf6ec');
      paper.addColorStop(1, '#e9dcc8');
      ctx.fillStyle = paper;
      ctx.fillRect(0, 0, width, height);
      if (art) {
        const image = await new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => resolve(null);
          img.src = art;
        });
        if (image) {
          const scale = Math.max(width / image.width, height / image.height);
          const w = image.width * scale;
          const h = image.height * scale;
          ctx.globalAlpha = 0.9;
          ctx.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
          ctx.globalAlpha = 1;
        }
      }
      const veil = ctx.createLinearGradient(0, height * 0.55, 0, height);
      veil.addColorStop(0, 'rgba(251,246,236,0)');
      veil.addColorStop(1, 'rgba(251,246,236,0.96)');
      ctx.fillStyle = veil;
      ctx.fillRect(0, height * 0.55, width, height * 0.45);
      ctx.fillStyle = '#5b3f33';
      ctx.font = '600 15px Georgia, serif';
      ctx.fillText('ANEMONE ECHO · CHARACTER CARD', 56, height - 168);
      ctx.fillStyle = '#3d2a22';
      ctx.font = '700 46px Georgia, serif';
      ctx.fillText(String(card.persona?.name || card.character?.name || currentId), 56, height - 112);
      ctx.fillStyle = 'rgba(91,63,51,.75)';
      ctx.font = '400 16px Georgia, serif';
      ctx.fillText(`${card.character?.id || currentId} · 这份 PNG 里存着完整设定`, 56, height - 74);

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const embedded = embedPngText(bytes, 'chara', btoa(unescape(encodeURIComponent(JSON.stringify(card)))));
      download(new Blob([embedded], { type: 'image/png' }), `${currentId}-card.png`);
      notice('角色卡已导出（PNG，设定内嵌在图片里）。', 'ok');
    } catch (error) {
      notice(error.message, 'error');
    }
  }

  async function importCardFile(file) {
    if (!file || !currentId) return;
    setBusy(true);
    notice('正在读取角色卡…');
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let card = null;
      if (file.type === 'image/png' || file.name.toLowerCase().endsWith('.png')) {
        const embedded = readPngText(bytes);
        if (!embedded) throw new Error('这张 PNG 里没有角色卡数据');
        card = embedded;
      } else {
        card = JSON.parse(new TextDecoder().decode(bytes));
      }
      const data = await api('/api/cards/import', {
        method: 'POST',
        body: { card, targetId: currentId },
      });
      fill(data);
      notice('角色卡已导入并套用到这一位。', 'ok');
      onSaved(currentId);
    } catch (error) {
      notice(error.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function exportMemory() {
    if (!currentId) return;
    try {
      const memory = await api(`/api/memory-io?characterId=${encodeURIComponent(currentId)}`);
      download(new Blob([JSON.stringify(memory, null, 2)], { type: 'application/json' }),
        `${currentId}-memory.json`);
      const count = memory.turns?.length || 0;
      notice(count ? `已导出 ${count} 条记忆。` : '这一位还没有聊天记忆，导出的是一份空档案。', 'ok');
    } catch (error) {
      notice(error.message, 'error');
    }
  }

  async function importMemoryFile(file) {
    if (!file || !currentId) return;
    setBusy(true);
    try {
      const memory = JSON.parse(new TextDecoder().decode(await file.arrayBuffer()));
      const mode = $('#personaMemoryMerge').checked ? 'merge' : 'replace';
      const result = await api('/api/memory-io', {
        method: 'POST',
        body: { memory, mode, targetId: currentId },
      });
      notice(`记忆已导入（${result.mode === 'merge' ? '合并' : '替换'}）。`, 'ok');
    } catch (error) {
      notice(error.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  $('#personaSave')?.addEventListener('click', () => void save());
  $('#personaReset')?.addEventListener('click', () => void reset());
  $('#personaPreview')?.addEventListener('click', () => void preview());
  $('#personaExportJson')?.addEventListener('click', () => void exportJson());
  $('#personaExportPng')?.addEventListener('click', () => void exportPng());
  $('#personaImport')?.addEventListener('click', () => $('#personaImportFile').click());
  $('#personaImportFile')?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    void importCardFile(file);
  });
  $('#personaMemoryExport')?.addEventListener('click', () => void exportMemory());
  $('#personaMemoryImport')?.addEventListener('click', () => $('#personaMemoryFile').click());
  $('#personaMemoryFile')?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    void importMemoryFile(file);
  });

  return { open, close, isOpen: () => !sheet.hidden };
}
