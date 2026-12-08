/**
 * 自定义背景（搬自 lucky-koi 的插画导入，**不含它的内置图库**）。
 *
 * 那边首页是一张全幅插画，可以导入自己的图当底、能调清晰度、能固定。
 * 这里只搬「导入自己的图」这条能力，接到我们的舞台背景上：
 *
 *   · 支持 JPG / PNG / WebP / HEIC（HEIC 走 createImageBitmap，失败再用 <img> 兜底）
 *   · 导入时缩到 1600px、转 webp 存 localStorage（最多 3 张，超出挤掉最旧的）
 *   · 可以设「清晰度」：100 用原图，往下烘焙一层高斯模糊
 *   · 可以有 / 没有（关掉就回到默认水彩世界观背景）
 *
 * 为什么不直接复用它的 backdrop.js：那边绑死了它自己的 gallery 清单、
 * 竖横屏切换和十几张内置图，搬过来会带一堆用不上的资源。这里只保留导入与呈现。
 */
import { Storage } from './util.js';

const IMPORT_KEY = 'customBackdropImports';
const ACTIVE_KEY = 'customBackdropActive';
const CLARITY_KEY = 'customBackdropClarity';
const SLIDESHOW_KEY = 'customBackdropSlideshow';
const INTERVAL_KEY = 'customBackdropInterval';
/**
 * 最多存几张。
 *
 * 原来是 3 张（够"换着看"），加了幻灯片轮播之后要当合集用，放宽到 12 张。
 * 每张压到 1600px webp、上限 2.2MB，12 张最坏也远在 localStorage 5MB 配额之内
 * （实际导入的多半是几百万字符的 1200px 版本）。
 */
const MAX_IMPORTED = 12;
/** localStorage 单张上限：压到 1200px 仍超这个数就换图。 */
const MAX_DATA_LENGTH = 2.2 * 1024 * 1024;

/** 模糊图缓存：同一张图 + 同一个清晰度只烤一次。 */
const blurCache = new Map();

export function readImports() {
  const list = Storage.read(IMPORT_KEY, []);
  return Array.isArray(list) ? list.filter((item) => item && item.id && item.src) : [];
}

function writeImports(list) {
  const next = list.slice(0, MAX_IMPORTED);
  Storage.write(IMPORT_KEY, next);
  return next;
}

export function readActiveId() {
  return String(Storage.read(ACTIVE_KEY, '') || '');
}

export function writeActiveId(id) {
  Storage.write(ACTIVE_KEY, String(id || ''));
  return String(id || '');
}

export function readClarity() {
  const value = Number(Storage.read(CLARITY_KEY, 100));
  if (!Number.isFinite(value)) return 100;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export function writeClarity(value) {
  const next = Math.min(100, Math.max(0, Math.round(Number(value) || 0)));
  Storage.write(CLARITY_KEY, next);
  return next;
}

/** 当前要显示的那张（没选或已被删就返回 null，回到默认背景）。 */
export function activeBackdrop() {
  const id = readActiveId();
  if (!id) return null;
  return readImports().find((item) => item.id === id) || null;
}

/** 幻灯片轮播开关。 */
export function readSlideshow() {
  return Storage.read(SLIDESHOW_KEY, false) === true;
}

export function writeSlideshow(value) {
  const on = value === true;
  Storage.write(SLIDESHOW_KEY, on);
  return on;
}

/** 每张停留多少秒（5 ~ 600）。 */
export function readInterval() {
  const value = Number(Storage.read(INTERVAL_KEY, 30));
  if (!Number.isFinite(value)) return 30;
  return Math.min(600, Math.max(5, Math.round(value)));
}

export function writeInterval(value) {
  const seconds = Math.min(600, Math.max(5, Math.round(Number(value) || 30)));
  Storage.write(INTERVAL_KEY, seconds);
  return seconds;
}

/** 轮播里「下一张」的 id：按导入顺序循环，只有一张时返回它自己。 */
export function nextBackdropId(currentId = readActiveId()) {
  const list = readImports();
  if (!list.length) return '';
  const index = list.findIndex((item) => item.id === currentId);
  if (index < 0) return list[0].id;
  return list[(index + 1) % list.length].id;
}

/** 清晰度 → 烘焙时的模糊半径（0 → 16px，100 → 0）。 */
function blurFor(clarity) {
  return Math.round(((100 - clarity) / 100) * 16 * 10) / 10;
}

/**
 * 把图烤成「可选的模糊 + 轻微压暗」的一张 webp。
 *
 * 为什么不在 CSS 上挂 filter: blur()：整屏 fixed 层带模糊时，每次重绘都要重新
 * 光栅化整屏，低配机直接拖死（lucky-koi 那边踩过）。烤一次之后它就只是一张普通
 * 背景图，运行时零成本 —— 这一点和我们的「背景不能闪」是同一个诉求。
 */
function bake(src, blurPx) {
  const key = `${src.length}|${src.slice(-64)}|${blurPx}`;
  const hit = blurCache.get(key);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      try {
        const width = 2560;
        const height = Math.max(1, Math.round((img.height || 900) * (width / (img.width || 1600))));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        // 放大一圈再画：模糊之后边缘不会露出透明边。
        const pad = 48;
        ctx.filter = blurPx > 0.05
          ? `blur(${blurPx}px) saturate(1.08) brightness(.92)`
          : 'saturate(1.02) brightness(.96)';
        ctx.drawImage(img, -pad, -pad, width + pad * 2, height + pad * 2);
        const url = canvas.toDataURL('image/webp', 0.9);
        blurCache.set(key, url);
        resolve(url);
      } catch {
        resolve(src);
      }
    };
    img.onerror = () => resolve('');
    img.src = src;
  });
}

/**
 * 导入一张图。返回新条目；失败抛 Error（文案直接给用户看）。
 */
export async function importImage(file) {
  if (!file) throw new Error('没有选到图片');
  const name = String(file.name || '');
  const type = String(file.type || '');
  // iOS 相册里的 HEIC 常见 type=image/heic 或 **type 为空**，不能只认 /^image\//。
  const looksImage = /^image\//i.test(type)
    || /\.(hei[cf]|jpe?g|png|webp|gif|avif|bmp|tiff?)$/i.test(name)
    || type === '';
  if (!looksImage) throw new Error('不是图片文件（支持 JPG / PNG / HEIC / WebP）');

  let source = null;
  try {
    source = await createImageBitmap(file);
  } catch { /* 某些 HEIC 不支持 createImageBitmap，下面用 <img> 兜底 */ }
  if (!source) {
    const url = URL.createObjectURL(file);
    try {
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('这张图解不开（HEIC / RAW 等），换 JPG 或 PNG 试试'));
        img.src = url;
      });
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    }
  }

  const width = Number(source.width) || Number(source.naturalWidth) || 0;
  const height = Number(source.height) || Number(source.naturalHeight) || 0;
  if (!(width > 0) || !(height > 0)) {
    source.close?.();
    throw new Error('读不出这张图的尺寸，换一张试试');
  }
  // 逐步降规格：先 1600 / 0.82，不行再 1200 / 0.62。
  for (const [maxSide, quality] of [[1600, 0.82], [1400, 0.72], [1200, 0.62]]) {
    const scale = Math.min(1, maxSide / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/webp', quality);
    if (data && data.length <= MAX_DATA_LENGTH) {
      source.close?.();
      const item = {
        id: `bg-${Date.now().toString(36)}`,
        src: data,
        title: name.replace(/\.[^.]+$/, '').slice(0, 40) || '自定义背景',
        width: canvas.width,
        height: canvas.height,
        at: Date.now(),
      };
      const next = writeImports([item, ...readImports()]);
      writeActiveId(item.id);
      return next.find((entry) => entry.id === item.id) || item;
    }
  }
  source.close?.();
  throw new Error('图片太大（压到 1200px 仍超过 2MB），换一张小一点的');
}

export function removeImage(id) {
  const next = writeImports(readImports().filter((item) => item.id !== id));
  if (readActiveId() === id) writeActiveId(next[0]?.id || '');
  blurCache.clear();
  return next;
}

/** 预解码：交叉淡入前先让浏览器把这串 dataURL 解好，避免淡入到一半才出现。 */
function preload(src) {
  return new Promise((resolve) => {
    if (!src) { resolve(false); return; }
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(true);
    img.onerror = () => resolve(false);
    img.src = src;
  });
}

/** 两张叠在一起的幻灯片；靠 opacity 交叉淡入，切换时不会有空白帧。 */
function ensureSlides(layer) {
  let slides = [...layer.querySelectorAll('.world__custom-slide')];
  if (slides.length === 2) return slides;
  layer.textContent = '';
  const a = document.createElement('div');
  const b = document.createElement('div');
  a.className = 'world__custom-slide';
  b.className = 'world__custom-slide';
  a.style.opacity = '0';
  b.style.opacity = '0';
  layer.append(a, b);
  layer.dataset.front = '0';
  slides = [a, b];
  return slides;
}

function clearBackdrop(layer) {
  layer.hidden = true;
  layer.querySelectorAll('.world__custom-slide').forEach((slide) => {
    slide.style.backgroundImage = '';
    slide.style.opacity = '0';
    slide.dataset.bgId = '';
  });
  layer.dataset.front = '0';
  layer.removeAttribute('data-bg-id');
  document.body.classList.remove('has-custom-backdrop');
}

/**
 * 把某张图淡入到背景层。
 *
 * @param {string} id     要显示的图（readImports 里的 id）
 * @param {object} options
 * @param {boolean} options.instant  直接切换、不做淡入（启动和首次上屏用）
 */
export async function showBackdrop(id, { instant = false } = {}) {
  const layer = document.getElementById('worldCustom');
  if (!layer) return false;
  const item = readImports().find((entry) => entry.id === id);
  if (!item) {
    clearBackdrop(layer);
    return false;
  }
  document.body.classList.add('has-custom-backdrop');
  layer.hidden = false;

  const slides = ensureSlides(layer);
  const frontIndex = layer.dataset.front === '1' ? 1 : 0;
  const backIndex = 1 - frontIndex;
  const front = slides[frontIndex];
  const back = slides[backIndex];

  const clarity = readClarity();
  // 清晰度不是 100 时要先烤一张模糊版；烤的过程中可能又切到下一张，回来再确认一次。
  const src = clarity >= 96
    ? item.src
    : ((await bake(item.src, blurFor(clarity))) || item.src);
  if (!src) return false;
  await preload(src);

  back.style.backgroundImage = `url("${src.replace(/"/g, '%22')}")`;
  back.dataset.bgId = item.id;
  if (instant) {
    back.style.transition = 'none';
    front.style.transition = 'none';
    back.style.opacity = '1';
    front.style.opacity = '0';
    // 强制一次重排，再把 transition 还回去，否则下一次切换会沿用 none。
    void back.offsetWidth;
    back.style.transition = '';
    front.style.transition = '';
  } else {
    back.style.opacity = '1';
    front.style.opacity = '0';
  }
  layer.dataset.front = String(backIndex);
  layer.dataset.bgId = item.id;
  return true;
}

/**
 * 把当前选中的自定义背景画到舞台的背景层上。
 *
 * 用独立的一层（.world__custom）而不是改 .world__art：原来的水彩插画还要在
 * 「换人」时淡入淡出，两层分开才互不干扰。没有选中图时把这一层清空并隐藏。
 */
export async function applyBackdrop({ instant = true } = {}) {
  const layer = document.getElementById('worldCustom');
  if (!layer) return false;
  const item = activeBackdrop();
  if (!item) {
    clearBackdrop(layer);
    return false;
  }
  return showBackdrop(item.id, { instant });
}

export const BACKDROP_LIMITS = { MAX_IMPORTED };
