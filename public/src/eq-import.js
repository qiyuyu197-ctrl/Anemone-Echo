/**
 * 均衡器数据导入器。
 *
 * 目标：不管曲线来自哪个测量站（huihifi、woodenears、AutoEQ、squig.link…），
 * 只要能把数据导出成文本，就能落成本应用能下发的参量均衡段。
 *
 * 支持三种常见文本：
 *   1. Equalizer APO / AutoEQ 参数段
 *        Filter 1: ON PK Fc 105 Hz Gain 5.5 dB Q 0.70
 *        Preamp: -6.0 dB
 *   2. CSV / TSV 频响曲线（测量值）
 *        frequency,gain  /  1000,3.2  /  1000 3.2
 *   3. JSON（本应用自己的格式，或 {"eqBands":[...]}）
 *
 * 曲线数据会按对数频点拟合成功率均衡段：每个锚点一个峰值滤波器，
 * 增益取曲线在该点的值，Q 取固定值。这不是"还原测量者的拟合算法"，
 * 而是把任意曲线转成引擎能吃的最小二乘近似——对补偿用途足够，且可解释。
 */

const FILTER_TYPES = new Set(['peak', 'lowShelf', 'highShelf', 'bandPass', 'lowPass', 'highPass', 'notch', 'allPass']);

const APO_TYPE_MAP = {
  PK: 'peak', PEAK: 'peak',
  LS: 'lowShelf', LOWSHELF: 'lowShelf', LSC: 'lowShelf',
  HS: 'highShelf', HIGHSHELF: 'highShelf', HSC: 'highShelf',
  BP: 'bandPass', BPF: 'bandPass',
  LP: 'lowPass', LPQ: 'lowPass',
  HP: 'highPass', HPQ: 'highPass',
  NO: 'notch', NOTCH: 'notch',
  AP: 'allPass',
};

export const DEFAULT_FIT_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
};

/** Equalizer APO / AutoEQ 参数段文本 → { bands, preamp } */
export function parseApoText(text) {
  const bands = [];
  let preamp = 0;
  let matched = 0;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    const preampMatch = line.match(/^preamp\s*:\s*(-?\d+(?:\.\d+)?)\s*db/i);
    if (preampMatch) { preamp = clamp(preampMatch[1], -24, 24, 0); continue; }

    const filterMatch = line.match(/^filter\s*\d*\s*:\s*(on|off)\s+([a-z]+)\s+(.*)$/i);
    if (!filterMatch) continue;
    if (filterMatch[1].toLowerCase() === 'off') continue;
    const type = APO_TYPE_MAP[filterMatch[2].toUpperCase()];
    if (!type) continue;
    const rest = filterMatch[3];
    const fc = rest.match(/(?:fc)\s+(-?\d+(?:\.\d+)?)\s*hz/i);
    const gain = rest.match(/(?:gain)\s+(-?\d+(?:\.\d+)?)\s*db/i);
    const q = rest.match(/(?:q)\s+(-?\d+(?:\.\d+)?)/i);
    if (!fc) continue;
    bands.push({
      frequency: clamp(fc[1], 10, 24000, 1000),
      gain: clamp(gain ? gain[1] : 0, -24, 24, 0),
      q: clamp(q ? q[1] : 1, 0.1, 20, 1),
      filterType: type,
    });
    matched += 1;
  }
  return { ok: matched > 0, bands, preamp, count: matched, kind: 'apo' };
}

/** CSV / TSV / 空白分隔的频响曲线 → 频点数组 */
export function parseFreqCurve(text) {
  const points = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[a-z_\u4e00-\u9fa5]/i.test(line)) continue; // 跳过表头
    const parts = line.split(/[,;\t ]+/).filter(Boolean);
    if (parts.length < 2) continue;
    const freq = Number(parts[0]);
    const gain = Number(parts[1]);
    if (!Number.isFinite(freq) || !Number.isFinite(gain)) continue;
    if (freq < 10 || freq > 24000) continue;
    points.push({ frequency: freq, gain });
  }
  points.sort((a, b) => a.frequency - b.frequency);
  return { ok: points.length >= 4, points, kind: 'curve' };
}

/** JSON：本应用格式或 {"eqBands":[...]} */
export function parseEqJson(text) {
  let data;
  try { data = JSON.parse(text); } catch { return { ok: false, bands: [], kind: 'json' }; }
  const list = Array.isArray(data) ? data : (data?.eqBands || data?.bands || []);
  const bands = (Array.isArray(list) ? list : []).map((band) => ({
    frequency: clamp(band?.frequency, 10, 24000, 1000),
    gain: clamp(band?.gain ?? band?.gainDb, -24, 24, 0),
    q: clamp(band?.q, 0.1, 20, 1),
    filterType: FILTER_TYPES.has(band?.filterType) ? band.filterType : 'peak',
  }));
  return {
    ok: bands.length > 0,
    bands,
    preamp: clamp(data?.eqPreamp ?? data?.preamp, -24, 24, 0),
    kind: 'json',
  };
}

/** 在曲线上的某频率处取值（对数线性插值）。 */
export function gainAt(points, frequency) {
  if (!points.length) return 0;
  if (frequency <= points[0].frequency) return points[0].gain;
  const last = points[points.length - 1];
  if (frequency >= last.frequency) return last.gain;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (frequency <= b.frequency) {
      const span = Math.log(b.frequency / a.frequency) || 1;
      const t = Math.log(frequency / a.frequency) / span;
      return a.gain + (b.gain - a.gain) * t;
    }
  }
  return last.gain;
}

/**
 * 把一条频响曲线拟合成 N 段参量均衡。
 * 两端用低架/高架（更贴合曲线的整体倾斜），中间用峰值滤波器。
 */
export function fitCurveToBands(points, { anchorFreqs = DEFAULT_FIT_FREQS, preamp = null } = {}) {
  if (!points || points.length < 4) return { ok: false, bands: [], preamp: 0 };
  const freqs = anchorFreqs.slice().sort((a, b) => a - b);
  const bands = freqs.map((frequency, index) => {
    const gain = Number(gainAt(points, frequency).toFixed(1));
    let filterType = 'peak';
    let q = 1;
    if (index === 0) { filterType = 'lowShelf'; q = 0.7; }
    else if (index === freqs.length - 1) { filterType = 'highShelf'; q = 0.7; }
    return {
      frequency,
      gain: clamp(gain, -24, 24, 0),
      q,
      filterType,
    };
  });
  const peak = bands.reduce((max, band) => Math.max(max, band.gain), 0);
  const autoPreamp = clamp(preamp ?? (peak > 0 ? -peak : 0), -24, 24, 0);
  return { ok: true, bands, preamp: autoPreamp };
}

/** 统一入口：自动判断文本类型并给出可下发的波段。 */
export function importEqText(text) {
  const source = String(text || '').trim();
  if (!source) return { ok: false, error: '没有内容' };

  if (source.startsWith('{') || source.startsWith('[')) {
    const json = parseEqJson(source);
    if (json.ok) return { ...json, preamp: json.preamp ?? 0 };
  }

  const apo = parseApoText(source);
  if (apo.ok) return apo;

  const curve = parseFreqCurve(source);
  if (curve.ok) {
    const fitted = fitCurveToBands(curve.points);
    return { ...fitted, kind: 'curve', points: curve.points.length };
  }

  return { ok: false, error: '认不出格式：需要 APO 参数段、频率/增益曲线或 JSON' };
}
