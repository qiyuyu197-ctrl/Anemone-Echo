/**
 * Local OCR through the engine that ships with Windows (Windows.Media.Ocr).
 * No model download, no Python, no GPU: one PNG in, text out.
 *
 * CJK output comes back with a space between every glyph ("春 天 与 阿 修 罗"),
 * which both wastes tokens and hurts the prompt, so it is normalised here.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'ocr-windows.ps1');
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const OCR_TIMEOUT = 45_000;

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** Windows 会给每个汉字之间插空格；只在两个 CJK 字符之间删掉，英文单词保持原样。 */
export function normalizeOcrText(raw) {
  const text = String(raw || '').replace(/\r\n?/g, '\n');
  return text
    .split('\n')
    .map((line) => {
      const chars = [...line];
      let out = '';
      for (let i = 0; i < chars.length; i += 1) {
        const ch = chars[i];
        if (ch === ' ' && CJK.test(out.slice(-1)) && CJK.test(chars[i + 1] || '')) continue;
        out += ch;
      }
      return out.replace(/\s+/g, ' ').trim();
    })
    .filter(Boolean)
    .join('\n');
}

export function createOcr({ dataDir, log = () => {} }) {
  const workDir = path.join(dataDir, '.ocr-tmp');
  let chain = Promise.resolve();

  function available() {
    return process.platform === 'win32' && fs.existsSync(SCRIPT);
  }

  function runOnce(file) {
    return new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', SCRIPT, '-Path', file,
      ], { windowsHide: true });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* noop */ }
        reject(new Error('OCR 超时'));
      }, OCR_TIMEOUT);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(new Error(`OCR 启动失败：${error.message}`));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`OCR 失败（exit ${code}）：${err.trim().slice(0, 160) || '没有输出'}`));
          return;
        }
        resolve(out);
      });
    });
  }

  /** 一页一张图；用一条串行链避免多个 PowerShell 同时抢 OCR 引擎。 */
  function recognize(dataUrl) {
    if (!available()) return Promise.reject(new Error('这台机器没有可用的 OCR'));
    const match = /^data:image\/(png|jpe?g);base64,(.+)$/i.exec(String(dataUrl || ''));
    if (!match) return Promise.reject(new Error('OCR 只接受 PNG / JPEG 图片'));
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
      return Promise.reject(new Error('图片太大或为空'));
    }
    const job = chain.then(async () => {
      fs.mkdirSync(workDir, { recursive: true });
      const file = path.join(workDir, `page-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
      fs.writeFileSync(file, buffer);
      try {
        const raw = await runOnce(file);
        const text = normalizeOcrText(raw);
        log('info', 'OCR 完成', { chars: text.length });
        return { text, chars: text.length };
      } finally {
        try { fs.unlinkSync(file); } catch { /* 临时文件删不掉也无所谓 */ }
      }
    });
    chain = job.catch(() => {});
    return job;
  }

  return { available, recognize, _script: SCRIPT };
}
