// Mock OpenAI-compatible endpoint for testing the pet agent loop.
// Scenario chosen by model name:
//   mock-tools     -> tool_calls first, then a final JSON reply
//   mock-actions   -> rejects `tools` (400), then returns actions in JSON
//   mock-novision  -> rejects image content (400), like a text-only model
import { createServer } from 'node:http';

const state = new Map();

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mock-tools' }, { id: 'mock-actions' }, { id: 'mock-novision' }] }));
    return;
  }
  if (!url.pathname.endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
    return;
  }
  let body;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid json' } }));
    return;
  }
  const model = body.model || '';
  const seen = state.get(model) || 0;
  state.set(model, seen + 1);

  if (model === 'mock-actions' && Array.isArray(body.tools)) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'tools is not supported by this endpoint' } }));
    return;
  }

  // mock-plain：模型不按 JSON 回，只给一段纯文本，用来验证解析兜底不会退成离线台词。
  if (model === 'mock-plain') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model,
      choices: [{ message: { role: 'assistant', content: '嗯……今天也辛苦了。' } }],
    }));
    return;
  }
  if (model === 'mock-novision' && JSON.stringify(body.messages || []).includes('image_url')) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid content: image_url not supported' } }));
    return;
  }

  const hasToolResult = (body.messages || []).some((m) => m.role === 'tool');
  const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
  const userText = typeof lastUser?.content === 'string'
    ? lastUser.content
    : (lastUser?.content || []).find((part) => part.type === 'text')?.text || '';
  const imageCount = Array.isArray(lastUser?.content)
    ? lastUser.content.filter((part) => part.type === 'image_url').length
    : 0;
  const hasFileText = /玩家发来的文件/.test(userText);

  if (model === 'mock-tools' && !hasToolResult) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model,
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'remember', arguments: JSON.stringify({ fact: '他养了一只叫小白的猫' }) } },
            { id: 'c2', type: 'function', function: { name: 'play_song', arguments: JSON.stringify({ query: '莫妮卡' }) } },
            { id: 'c3', type: 'function', function: { name: 'set_reminder', arguments: JSON.stringify({ text: '该喝水了', minutes: 30 }) } },
          ],
        },
      }],
    }));
    return;
  }

  if (model === 'mock-actions' && !hasToolResult) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model,
      choices: [{
        message: {
          role: 'assistant',
          content: JSON.stringify({
            text: '记下了，回头我提醒你。',
            speech: 'おぼえておくね。',
            mood: 'soft',
            pace: 'normal',
            actions: [{ tool: 'remember', args: { fact: '他下周三要交毕业设计' } }],
          }),
        },
      }],
    }));
    return;
  }

  const text = hasFileText
    ? `看到了，你发的文件里有「${(userText.match(/玩家发来的文件：([^】]+)/) || [])[1] || '内容'}」。节选：${userText.slice(0, 60).replace(/\s+/g, ' ')}`
    : `收到啦${imageCount ? `，看到你发的 ${imageCount} 张图` : ''}。`;
  const proactive = /现在是你主动开口|他没有在说话/.test(JSON.stringify(body.messages || []));
  const multi = /多说两句|多句|连着说/.test(userText) || proactive;
  const payload = multi
    ? {
      segments: [
        { text: '嗯，我在。', speech: 'うん、いるよ。', mood: 'neutral' },
        { text: '今天也辛苦了，先喝口水吧。', speech: 'きょうも、おつかれさま。', mood: 'soft' },
      ],
      mood: 'soft',
      pace: 'normal',
    }
    : { text, speech: 'うけとったよ。', mood: 'happy', pace: 'normal' };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    model,
    choices: [{ message: { role: 'assistant', content: JSON.stringify(payload) } }],
  }));
});

server.listen(9123, '127.0.0.1', () => console.log('mock agent endpoint on http://127.0.0.1:9123'));
