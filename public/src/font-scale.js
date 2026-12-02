/**
 * 界面字号偏好。
 *
 * 样式表里的 px 字号都写成 `calc(<n>px * var(--font-scale, 1))`，所以只要在
 * 根元素上写一个倍率，主界面、回忆剧场、抽屉、设置页和桌宠窗口会一起缩放。
 * 回忆剧场的字幕走 `--mt-unit`（按设计稿高度换算），CSS 里也乘了同一个变量。
 */
import { clamp, Storage } from './util.js';

export const FONT_SCALE_KEY = 'fontScale';
export const FONT_SCALE_MIN = 85;
export const FONT_SCALE_MAX = 150;
export const FONT_SCALE_DEFAULT = 100;

/** 把任意输入收成 85–150 的整数百分比。 */
export function normalizeFontScale(value) {
  const percent = Number(value);
  if (!Number.isFinite(percent)) return FONT_SCALE_DEFAULT;
  return clamp(Math.round(percent), FONT_SCALE_MIN, FONT_SCALE_MAX);
}

export function readFontScale() {
  return normalizeFontScale(Storage.read(FONT_SCALE_KEY, FONT_SCALE_DEFAULT));
}

/** 写入根元素，返回实际生效的百分比。 */
export function applyFontScale(percent) {
  const value = normalizeFontScale(percent);
  const root = document.documentElement;
  root.style.setProperty('--font-scale', String(value / 100));
  root.dataset.fontScale = String(value);
  return value;
}

export function saveFontScale(percent) {
  const value = applyFontScale(percent);
  Storage.write(FONT_SCALE_KEY, value);
  return value;
}

/** 当前倍率（0.85–1.5），给需要自己算像素的地方用（回忆字幕、画布文字）。 */
export function fontScaleFactor() {
  const declared = Number(document.documentElement.style.getPropertyValue('--font-scale'));
  if (Number.isFinite(declared) && declared > 0) return declared;
  return readFontScale() / 100;
}

/**
 * 主界面与桌宠窗口是两个文档：一边改了字号，另一边通过 storage 事件跟上。
 * （目前两边各自在 storage 监听里处理，这个助手留给需要单独订阅的地方。）
 */
export function watchFontScale(onChange) {
  window.addEventListener('storage', (event) => {
    if (event.key !== `anemone.${FONT_SCALE_KEY}`) return;
    let next = FONT_SCALE_DEFAULT;
    try { next = normalizeFontScale(event.newValue == null ? FONT_SCALE_DEFAULT : JSON.parse(event.newValue)); }
    catch { next = FONT_SCALE_DEFAULT; }
    const applied = applyFontScale(next);
    if (typeof onChange === 'function') onChange(applied);
  });
}