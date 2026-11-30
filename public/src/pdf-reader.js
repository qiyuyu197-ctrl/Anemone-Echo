/**
 * Read a PDF far enough for the desktop pet to talk about it.
 *
 * Two paths:
 *   • PDFs with a text layer  -> pull the text out directly (fast, exact);
 *   • scanned PDFs (images only) -> render pages and OCR them with the
 *     Windows OCR engine, a few pages at a time so attaching never hangs.
 *
 * pdf.js is vendored under /vendor/pdfjs (Apache-2.0) so this works offline.
 */

const PDFJS_PATH = '/vendor/pdfjs/pdf.min.js';
const WORKER_PATH = '/vendor/pdfjs/pdf.worker.min.js';

// 扫描件按页 OCR，别一次性把 188 页都送进去。
const OCR_PAGE_BUDGET = 6;
const OCR_MAX_PAGES_ON_DEMAND = 3;
const RENDER_SCALE = 2;
// 文本层最多收这么多字、这么多页；一本书全塞进去模型也读不完，
// 而且逐页取文本在几百页的书上会明显卡住「附加文件」这个动作。
const TEXT_CHAR_BUDGET = 240_000;
const TEXT_PAGE_BUDGET = 120;

let pdfjsPromise = null;

function loadPdfjs() {
  if (pdfjsPromise) return pdfjsPromise;
  pdfjsPromise = new Promise((resolve, reject) => {
    if (window.pdfjsLib) { resolve(window.pdfjsLib); return; }
    const script = document.createElement('script');
    script.src = PDFJS_PATH;
    script.async = true;
    script.onload = () => {
      const lib = window.pdfjsLib;
      if (!lib) { reject(new Error('pdf.js 没有挂到 window')); return; }
      lib.GlobalWorkerOptions.workerSrc = WORKER_PATH;
      resolve(lib);
    };
    script.onerror = () => reject(new Error('pdf.js 加载失败'));
    document.head.append(script);
  });
  return pdfjsPromise;
}

async function openDocument(file) {
  const lib = await loadPdfjs();
  const bytes = new Uint8Array(await file.arrayBuffer());
  return lib.getDocument({ data: bytes, isEvalSupported: false }).promise;
}

async function pageText(doc, pageNumber) {
  try {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    return content.items.map((item) => item.str).join('').trim();
  } catch {
    return '';
  }
}

/** 渲染一页成 PNG data URL，交给服务端 OCR。 */
async function pageImage(doc, pageNumber) {
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: RENDER_SCALE });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  // alpha:false 很关键：pdf.js 只画内容、不铺底色，透明画布导出后
  // 会被 OCR 当成黑底，整页识别成空。这里先把纸白铺死。
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, viewport }).promise;
  page.cleanup();
  return canvas.toDataURL('image/png');
}

async function ocrPage(doc, pageNumber, signal) {
  const image = await pageImage(doc, pageNumber);
  const response = await fetch('/api/pet/ocr', {
    method: 'POST',
    headers: { 'X-Anemone-Pet': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ image }),
    signal,
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new Error(problem?.error || `OCR 接口返回 HTTP ${response.status}`);
  }
  const data = await response.json();
  return String(data.text || '');
}

/** 从消息里找出「第 12 页」「12-20页」「p12」这类页码。 */
export function pagesFromMessage(message) {
  const text = String(message || '');
  const pages = new Set();
  for (const match of text.matchAll(/(\d{1,4})\s*(?:-|–|~|到|至)\s*(\d{1,4})\s*页/g)) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    for (let n = start; n <= Math.min(end, start + OCR_MAX_PAGES_ON_DEMAND - 1); n += 1) pages.add(n);
  }
  for (const match of text.matchAll(/第\s*(\d{1,4})\s*页/g)) pages.add(Number(match[1]));
  for (const match of text.matchAll(/\bp\.?\s*(\d{1,4})\b/gi)) pages.add(Number(match[1]));
  return [...pages].filter((n) => Number.isFinite(n) && n > 0);
}

/**
 * @returns {{ pages:number, scanned:boolean, text:string, ocrPages:number[], title:string }}
 */
export async function readPdf(file, { message = '', signal, onProgress = () => {} } = {}) {
  const doc = await openDocument(file);
  try {
    const total = doc.numPages || 0;
    let title = '';
    try {
      const meta = await doc.getMetadata();
      title = String(meta?.info?.Title || '').trim();
    } catch { /* 元数据可有可无 */ }

    const probePages = Math.min(3, total);
    const probe = [];
    for (let n = 1; n <= probePages; n += 1) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      probe.push(await pageText(doc, n));
    }
    const probeChars = probe.join('').length;
    const scanned = probeChars < Math.max(40, probePages * 20);

    const requested = pagesFromMessage(message)
      .filter((n) => n >= 1 && n <= total)
      .slice(0, OCR_MAX_PAGES_ON_DEMAND);

    if (!scanned) {
      const parts = [];
      let chars = 0;
      const lastPage = Math.min(total, TEXT_PAGE_BUDGET);
      for (let n = 1; n <= lastPage; n += 1) {
        if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
        const text = n <= probePages ? probe[n - 1] : await pageText(doc, n);
        if (!text) continue;
        parts.push(`〔第 ${n} 页〕\n${text}`);
        chars += text.length;
        if (chars >= TEXT_CHAR_BUDGET) break;
        if (n % 10 === 0) onProgress(`读取第 ${n} / ${lastPage} 页…`);
      }
      const note = lastPage < total || chars >= TEXT_CHAR_BUDGET
        ? `（全文共 ${total} 页，这里先读前 ${parts.length} 页。）\n\n`
        : '';
      return { pages: total, scanned: false, text: `${note}${parts.join('\n\n')}`, ocrPages: [], title };
    }

    // 扫描件：先读前几页认识这本书，再补上消息里点名的页。
    const budgetPages = [];
    for (let n = 1; n <= Math.min(OCR_PAGE_BUDGET, total); n += 1) budgetPages.push(n);
    for (const n of requested) if (!budgetPages.includes(n)) budgetPages.push(n);
    const parts = [];
    const ocrPages = [];
    for (const [index, n] of budgetPages.entries()) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      onProgress(`正在识别第 ${n} 页（${index + 1}/${budgetPages.length}）…`);
      const text = await ocrPage(doc, n, signal);
      ocrPages.push(n);
      if (text) parts.push(`〔第 ${n} 页〕\n${text}`);
    }
    const body = parts.join('\n\n');
    const note = `（这是一份扫描版 PDF，共 ${total} 页；下面是第 ${ocrPages.join('、')} 页的识别文字，其余页面按需再读。）`;
    return { pages: total, scanned: true, text: `${note}\n\n${body}`, ocrPages, title };
  } finally {
    try { await doc.destroy(); } catch { /* noop */ }
  }
}
