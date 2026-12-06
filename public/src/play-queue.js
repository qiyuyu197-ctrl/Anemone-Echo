/**
 * Shared playback queue for character songs, imported local files and online tracks.
 *
 * Modes:
 *   list    — play in order, wrap around
 *   single  — repeat the current item (handled by the caller)
 *   shuffle — play a stable permutation; previous walks back through it
 *
 * The permutation is rebuilt only when the queue content changes or the mode
 * switches to shuffle. Rebuilding keeps the current item first, so switching
 * modes never jumps to a different track.
 */

export const PLAY_MODES = Object.freeze(['list', 'shuffle', 'single']);

export function normalizePlayMode(value) {
  return PLAY_MODES.includes(value) ? value : 'list';
}

function uniformWeight() {
  return 1;
}

export class PlayQueue {
  constructor(items = [], { mode = 'list', keyOf = (item) => item, weightOf = uniformWeight } = {}) {
    this.items = [];
    this.mode = normalizePlayMode(mode);
    this.keyOf = keyOf;
    this.weightOf = weightOf;
    this.index = 0;
    this.order = [];
    this.orderPos = 0;
    this.setItems(items);
  }

  get size() {
    return this.items.length;
  }

  signature() {
    return this.items.map((item) => String(this.keyOf(item))).join('\u0001');
  }

  setItems(items, { current } = {}) {
    this.items = Array.isArray(items) ? [...items] : [];
    const found = current === undefined || current === null
      ? -1
      : this.items.findIndex((item) => String(this.keyOf(item)) === String(current));
    // -1 means "no current item": next() starts at the first, prev() at the last.
    this.index = found;
    this.rebuild();
  }

  setMode(mode) {
    const next = normalizePlayMode(mode);
    if (next === this.mode) return;
    this.mode = next;
    this.rebuild();
  }

  setWeights(weightOf) {
    this.weightOf = typeof weightOf === 'function' ? weightOf : uniformWeight;
    if (this.mode === 'shuffle') this.rebuild();
  }

  rebuild() {
    const count = this.items.length;
    const indices = Array.from({ length: count }, (_, index) => index);
    if (this.mode !== 'shuffle' || count <= 1) {
      this.order = indices;
      this.orderPos = Math.max(0, this.index);
      return;
    }
    // Weighted random permutation (Efraimidis–Spirakis). Weight 1 is uniform.
    const keyed = indices.map((index) => {
      const weight = Math.max(0.0001, Number(this.weightOf(this.items[index], index)) || 0.0001);
      return { index, key: Math.pow(Math.random(), 1 / weight) };
    });
    keyed.sort((a, b) => b.key - a.key);
    const currentPos = keyed.findIndex((entry) => entry.index === this.index);
    if (currentPos > 0) {
      const [current] = keyed.splice(currentPos, 1);
      keyed.unshift(current);
    }
    this.order = keyed.map((entry) => entry.index);
    this.orderPos = 0;
  }

  selectByKey(key) {
    const index = this.items.findIndex((item) => String(this.keyOf(item)) === String(key));
    if (index < 0) return false;
    this.index = index;
    const pos = this.order.indexOf(index);
    if (pos >= 0) this.orderPos = pos;
    else this.rebuild();
    return true;
  }

  current() {
    return this.items[this.index] || null;
  }

  next(direction = 1) {
    const count = this.items.length;
    if (!count) return null;
    if (count === 1) {
      this.index = 0;
      this.orderPos = 0;
      return this.items[0];
    }
    if (this.mode === 'shuffle') {
      const size = this.order.length;
      if (this.index < 0) {
        this.orderPos = direction > 0 ? 0 : size - 1;
      } else {
        this.orderPos = (this.orderPos + direction + size) % size;
      }
      this.index = this.order[this.orderPos];
      return this.items[this.index];
    }
    if (this.index < 0) this.index = direction > 0 ? 0 : count - 1;
    else this.index = (this.index + direction + count) % count;
    this.orderPos = Math.max(0, this.index);
    return this.items[this.index];
  }
}
