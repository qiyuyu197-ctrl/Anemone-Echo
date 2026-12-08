/**
 * 打字机效果：让气泡里的文字按语音的进度出现。
 *
 * 官方游戏里台词是一句一句「长」出来的，而且和配音同步：字出现在她念到的地方，
 * 不是整句话先甩上去再配音。这里把这件事做成公共模块，主窗口台词条和桌宠气泡
 * 共用一套节拍，免得两边速度不一致。
 *
 * 两种推进方式：
 *   - 有语音时用 `syncToDuration`：音频一开始播放，就按它的真实时长把整句铺满，
 *     念完字刚好出完。中文/日文一个假名算一个字，长句和短句都各自合适。
 *   - 没有语音时用 `play`：按固定的每秒字数推进，作为兜底节奏。
 *
 * 实现上只用一个 rAF 循环，句尾一次性补齐剩余字符，不会因为掉帧把字卡在中途。
 */

/** 中文 / 日文 / 韩文按「一个字」算，西文按单词算 —— 这样两侧的"字数"对得上。 */
export function countSpeechUnits(text) {
  const value = String(text || '');
  let units = 0;
  let inWord = false;
  for (const char of value) {
    if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(char)) {
      units += 1;
      inWord = false;
    } else if (/[A-Za-z0-9\u00c0-\u024f]/.test(char)) {
      if (!inWord) {
        units += 1;
        inWord = true;
      }
    } else {
      inWord = false;
    }
  }
  return Math.max(1, units);
}

const DEFAULT_UNITS_PER_SECOND = 9;

/**
 * 把一句话按"念到哪儿显示到哪儿"推进。
 *
 * @returns {object} 控制器：{ stop, finish, done, chars, get progress }
 */
export function typeText(text, {
  onUpdate,
  onDone = null,
  unitsPerSecond = DEFAULT_UNITS_PER_SECOND,
  now = () => performance.now(),
} = {}) {
  const full = String(text || '');
  const chars = [...full];
  let shown = 0;
  let stopped = false;
  let finished = false;
  let frame = 0;
  let startedAt = 0;
  let totalMs = 0;
  const emit = () => {
    if (stopped) return;
    try { onUpdate?.(chars.slice(0, shown).join(''), shown, chars.length); } catch { /* ui gone */ }
  };
  const complete = () => {
    if (finished) return;
    finished = true;
    shown = chars.length;
    emit();
    stop();
    try { onDone?.(); } catch { /* ui gone */ }
  };
  const tick = () => {
    frame = 0;
    if (stopped || finished) return;
    const elapsed = now() - startedAt;
    if (totalMs > 0) {
      const progress = Math.min(1, elapsed / totalMs);
      const next = Math.round(chars.length * progress);
      if (next !== shown) { shown = next; emit(); }
      if (elapsed >= totalMs) { complete(); return; }
    }
    frame = requestAnimationFrame(tick);
  };
  const start = () => {
    // 重新对齐时长时不要把 startedAt 拨回去：已经出来的字不该再退。
    if (!startedAt) startedAt = now();
    if (!frame && !finished && !stopped) frame = requestAnimationFrame(tick);
  };
  function stop() {
    stopped = true;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
  }

  // 第一帧立刻把第一个字放出来，气泡不会先空着。
  if (chars.length) { shown = 1; emit(); }
  if (!chars.length) { finished = true; try { onDone?.(); } catch { /* noop */ } }

  return {
    chars: chars.length,
    get progress() { return chars.length ? shown / chars.length : 1; },
    /** 没有语音时的兜底节奏。 */
    play() {
      if (finished || stopped || !chars.length) return;
      const units = countSpeechUnits(full);
      totalMs = Math.max(700, Math.min(9000, (units / unitsPerSecond) * 1000));
      start();
    },
    /**
     * 跟着一段音频走：durationSec 是它的真实时长。
     * 音频还没拿到 duration 时传 0，会先按兜底节奏跑，拿到再对齐。
     */
    syncToDuration(durationSec) {
      if (finished || stopped || !chars.length) return;
      const seconds = Number(durationSec);
      if (Number.isFinite(seconds) && seconds > 0.15) {
        totalMs = Math.max(260, seconds * 1000);
        start();
      } else {
        this.play();
      }
    },
    /**
     * 后一段语音比预期晚到：从"现在"起把剩余的字铺到新的时长上。
     * 已经长出来的字保留，只重新分配剩下的进度，不会跳字也不会倒退。
     */
    extendTo(durationSec) {
      if (finished || stopped || !chars.length) return;
      const seconds = Number(durationSec);
      if (!(Number.isFinite(seconds) && seconds > 0.15)) return;
      const elapsed = startedAt ? now() - startedAt : 0;
      const remaining = Math.max(0, seconds * 1000 - elapsed);
      // 剩余进度按"还没出的字"折算，等价于把总时长平移到能刚好走完。
      const shownRatio = shown / chars.length;
      const totalForRest = shownRatio >= 1 ? remaining : remaining / Math.max(0.05, 1 - shownRatio);
      totalMs = Math.max(elapsed + remaining, Math.max(260, totalForRest));
      start();
    },
    /** 语音被打断 / 播放失败：把剩下的字立刻补完，别留半句在屏幕上。 */
    finish() { complete(); },
    stop,
  };
}

/**
 * 读一段音频的时长（秒）。拿不到就返回 0，由调用方退回兜底节奏。
 * 用一次性的 Audio 元素读 metadata，不参与播放，也不占音频图谱。
 */
export function audioDuration(url) {
  return new Promise((resolve) => {
    if (!url) { resolve(0); return; }
    const probe = new Audio();
    probe.preload = 'metadata';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.removeAttribute('src');
      try { probe.load(); } catch { /* element closing */ }
      resolve(Number.isFinite(value) && value > 0 ? value : 0);
    };
    const timer = setTimeout(() => finish(0), 3000);
    probe.addEventListener('loadedmetadata', () => finish(probe.duration));
    probe.addEventListener('error', () => finish(0));
    try {
      probe.src = url;
    } catch {
      finish(0);
    }
  });
}
