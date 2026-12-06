/**
 * 界面缩放偏好。
 *
 * 和「界面字号」（font-scale.js，只把文字乘一个倍率）不同，这里调的是**整个页面**
 * 的缩放：布局、按钮、间距、画布一起变，等于把整个界面按显示器重新排版一次。
 *
 * 桌面版由主进程执行（`webContents.setZoomFactor`）——Chromium 会按放大后的
 * 比例重新栅格化，画布和文字都是清晰的；固定尺寸的桌宠窗口 / 壁纸面板窗口
 * 还会把外框一起放大，内容不会被裁掉。浏览器预览没有这层能力，走的是浏览器
 * 自己的页面缩放（Ctrl + 滚轮），这里只负责把偏好存下来。
 *
 * 偏好写两处：
 *   - 渲染进程 localStorage（`anemone.uiScaleMode` / `anemone.uiScale`），设置页读写的就是它；
 *   - 主进程 userData/ui-scale.json（由 IPC 落盘），这样窗口一创建就能拿到倍率，
 *     不会先按 100% 画一帧再跳。
 */
import { clamp, Storage } from './util.js';

export const UI_SCALE_MODE_KEY = 'uiScaleMode';
export const UI_SCALE_KEY = 'uiScale';
export const UI_SCALE_MODE_AUTO = 'auto';
export const UI_SCALE_MODE_MANUAL = 'manual';
export const UI_SCALE_MIN = 60;
export const UI_SCALE_MAX = 250;
export const UI_SCALE_DEFAULT = 100;
/** 滑块的档位：5% 一格，手调时不会因为 1% 的抖动反复重排。 */
export const UI_SCALE_STEP = 5;

/** 桌面版才有的能力；浏览器预览里这一行会说明去哪儿调。 */
export const uiScaleSupported = Boolean(window.anemone?.display?.setScale);

export function normalizeUiScaleMode(value) {
  return value === UI_SCALE_MODE_MANUAL ? UI_SCALE_MODE_MANUAL : UI_SCALE_MODE_AUTO;
}

/** 把任意输入收成 60–250 的整数百分比。 */
export function normalizeUiScalePercent(value) {
  const percent = Number(value);
  if (!Number.isFinite(percent)) return UI_SCALE_DEFAULT;
  return clamp(Math.round(percent), UI_SCALE_MIN, UI_SCALE_MAX);
}

/** 自动模式下按屏幕换算出来的百分比（只是给界面显示用，真正算的是主进程）。 */
export function estimateAutoUiScale({ width = 0, height = 0 } = {}) {
  if (!(width > 0) || !(height > 0)) return UI_SCALE_DEFAULT;
  const ratio = Math.min(width / 1920, height / 1080);
  const snapped = Math.round(ratio * 20) / 20;
  return normalizeUiScalePercent(Math.max(1, snapped) * 100);
}

export function readUiScalePref() {
  return {
    mode: normalizeUiScaleMode(Storage.read(UI_SCALE_MODE_KEY, UI_SCALE_MODE_AUTO)),
    percent: normalizeUiScalePercent(Storage.read(UI_SCALE_KEY, UI_SCALE_DEFAULT)),
  };
}

export function writeUiScalePref(pref) {
  const next = {
    mode: normalizeUiScaleMode(pref?.mode),
    percent: normalizeUiScalePercent(pref?.percent),
  };
  Storage.write(UI_SCALE_MODE_KEY, next.mode);
  Storage.write(UI_SCALE_KEY, next.percent);
  return next;
}

/** 当前生效的百分比：自动模式看屏幕，手动模式看滑块。 */
export function resolveUiScalePercent(pref, report) {
  const mode = normalizeUiScaleMode(pref?.mode);
  if (mode === UI_SCALE_MODE_MANUAL) return normalizeUiScalePercent(pref?.percent);
  if (Number.isFinite(Number(report?.auto))) return normalizeUiScalePercent(report.auto);
  return estimateAutoUiScale(report?.display);
}

/**
 * 交给主进程执行。返回主进程回执（含实际倍率、屏幕尺寸），浏览器预览返回 null。
 */
export async function applyUiScale(pref) {
  if (!window.anemone?.display?.setScale) return null;
  const payload = {
    mode: normalizeUiScaleMode(pref?.mode),
    percent: normalizeUiScalePercent(pref?.percent),
  };
  writeUiScalePref(payload);
  return window.anemone.display.setScale(payload).catch(() => null);
}

/** 读一次主进程的当前状态（启动时以它为准，窗口已经按它画好了）。 */
export async function readUiScaleReport() {
  if (!window.anemone?.display?.scale) return null;
  return window.anemone.display.scale().catch(() => null);
}

/** 主进程改了倍率（换屏幕、别的窗口调了滑块）时通知各处。 */
export function watchUiScale(onChange) {
  if (!window.anemone?.display?.onScale || typeof onChange !== 'function') return;
  window.anemone.display.onScale((report) => {
    if (!report) return;
    try { onChange(report); } catch { /* 调用方没准备好 */ }
  });
}

/** 设置行里那句说明。 */
export function describeUiScale(report) {
  const display = report?.display;
  if (!(display?.width > 0)) return '桌面版按显示器自动换算；浏览器预览请用 Ctrl + 滚轮缩放。';
  const system = Number(display.scaleFactor) > 0 ? Math.round(Number(display.scaleFactor) * 100) : 100;
  return `当前显示器 ${display.width}×${display.height}（系统缩放 ${system}%）；自动模式按 1920×1080 折算，换屏幕会重新算。`;
}