/**
 * server-lib/wav-tools.mjs — 合成语音的「呼吸整理」
 * ------------------------------------------------------------------
 * GPT-SoVITS 用游戏里的 Mypage 语音做参考，参考本身是切成 9.6 秒的片段，
 * 里面带着很长的静音。克隆出来的句子于是经常变成这样：
 *
 *   [2.05 秒静音] ……说 6 秒 …… [1.4 秒死寂] …… 再说 2 秒 …… [0.3 秒]
 *
 * 播放时的听感就是「半天不出声，一开口又赶着念完」——用户说的「情绪有点赶」。
 * 这里只做三件不改变音色的事：
 *   1. 剪掉开头超过 ~90ms、结尾超过 ~180ms 的静音，让声音尽快跟上气泡；
 *   2. 把句子内部超过上限的死寂压到目标长度，保留正常的呼吸停顿；
 *   3. 头尾各加 4ms 淡入淡出，剪切口不会有爆音。
 *
 * 只处理 16bit PCM WAV；其它格式原样返回，宁可不动也不能弄坏音频。
 */

const RIFF = 'RIFF';
const WAVE = 'WAVE';

function chunkId(buffer, offset) {
  return buffer.subarray(offset, offset + 4).toString('ascii');
}

/** 解析最小的 RIFF/WAVE（跳过 LIST 等附加块），返回 PCM 的 fmt + data 位置。 */
export function readPcmWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null;
  if (chunkId(buffer, 0) !== RIFF || chunkId(buffer, 8) !== WAVE) return null;
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = chunkId(buffer, offset);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > buffer.length) break;
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        byteRate: buffer.readUInt32LE(body + 8),
        blockAlign: buffer.readUInt16LE(body + 12),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = { offset: body, size };
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) return null;
  if (fmt.format !== 1 || fmt.bitsPerSample !== 16) return null;
  if (![1, 2].includes(fmt.channels)) return null;
  if (!fmt.sampleRate) return null;
  if (data.offset + data.size > buffer.length) return null;
  if (data.size < fmt.blockAlign) return null;
  return { ...fmt, dataOffset: data.offset, dataSize: data.size };
}

/** 按 PCM 数据重新拼一个干净的 44 字节头 WAV。 */
export function buildPcmWav(format, pcm) {
  const header = Buffer.alloc(44);
  header.write(RIFF, 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write(WAVE, 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(format.channels, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(format.sampleRate * format.blockAlign, 28);
  header.writeUInt16LE(format.blockAlign, 32);
  header.writeUInt16LE(format.bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** 读一下这段 WAV 有多长（毫秒）；解析失败返回 0。 */
export function wavDurationMs(buffer) {
  const format = readPcmWav(buffer);
  if (!format) return 0;
  const frames = Math.floor(format.dataSize / format.blockAlign);
  return Math.round((frames / format.sampleRate) * 1000);
}

function frameValue(buffer, offset, channels) {
  let peak = 0;
  for (let channel = 0; channel < channels; channel += 1) {
    const value = Math.abs(buffer.readInt16LE(offset + channel * 2));
    if (value > peak) peak = value;
  }
  return peak;
}

/**
 * 剪静音 + 压长停顿。
 *
 * @param {Buffer} buffer 原始 WAV
 * @param {object} [options]
 * @param {number} [options.leadMs]        开头最多保留多少静音（默认 90）
 * @param {number} [options.tailMs]        结尾最多保留多少静音（默认 180）
 * @param {number} [options.targetGapMs]   过长停顿压到多少（默认 300）
 * @param {number} [options.maxGapMs]      超过多少算「过长」（默认 target + 260）
 * @param {number} [options.windowMs]      静音检测窗口（默认 10）
 * @param {number} [options.voiceThreshold] 绝对静音阈值，按峰值再自适应放大
 * @returns {{buffer: Buffer, stats: object}}
 */
export function normalizeSpeechWav(buffer, options = {}) {
  const format = readPcmWav(buffer);
  if (!format) {
    return { buffer, stats: { skipped: 'unsupported-wav' } };
  }
  const {
    leadMs = 90,
    tailMs = 180,
    windowMs = 10,
    voiceThreshold = 180,
    targetGapMs = 300,
  } = options;
  const maxGapMs = Number.isFinite(Number(options.maxGapMs))
    ? Number(options.maxGapMs)
    : targetGapMs + 260;

  const { channels, sampleRate, blockAlign, dataOffset, dataSize } = format;
  const totalFrames = Math.floor(dataSize / blockAlign);
  if (totalFrames < 2) return { buffer, stats: { skipped: 'too-short' } };

  const framesPerWindow = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const windowCount = Math.floor(totalFrames / framesPerWindow);
  if (windowCount < 3) return { buffer, stats: { skipped: 'too-short' } };

  const rmsOfWindow = (index) => {
    let sum = 0;
    const start = index * framesPerWindow;
    for (let frame = 0; frame < framesPerWindow; frame += 1) {
      const value = frameValue(buffer, dataOffset + (start + frame) * blockAlign, channels);
      sum += value * value;
    }
    return Math.sqrt(sum / framesPerWindow);
  };

  let peak = 0;
  const levels = new Array(windowCount);
  for (let index = 0; index < windowCount; index += 1) {
    const level = rmsOfWindow(index);
    levels[index] = level;
    if (level > peak) peak = level;
  }
  if (peak < voiceThreshold) return { buffer, stats: { skipped: 'silent' } };
  const threshold = Math.max(voiceThreshold, peak * 0.035);
  const voiced = levels.map((level) => level >= threshold);

  let first = voiced.indexOf(true);
  if (first < 0) return { buffer, stats: { skipped: 'silent' } };
  let last = voiced.length - 1;
  while (last > first && !voiced[last]) last -= 1;

  // 短于 60ms 的缝隙本来就不够长，不算「死寂」，也别去切它。
  const minGapFrames = Math.max(1, Math.round((sampleRate * 60) / 1000));
  const leadFrames = Math.min(
    Math.round((sampleRate * leadMs) / 1000),
    first * framesPerWindow,
  );
  const tailKeep = Math.min(
    Math.round((sampleRate * tailMs) / 1000),
    totalFrames - Math.min(totalFrames, (last + 1) * framesPerWindow),
  );
  const startFrame = first * framesPerWindow - leadFrames;
  const endFrame = Math.min(totalFrames, (last + 1) * framesPerWindow + tailKeep);

  const maxGapFrames = Math.max(
    minGapFrames,
    Math.round((sampleRate * maxGapMs) / 1000),
  );
  const targetGapFrames = Math.max(
    minGapFrames,
    Math.min(maxGapFrames, Math.round((sampleRate * targetGapMs) / 1000)),
  );

  // 找出 [first, last] 之间所有需要压短的静音段（按窗口计）。
  const cuts = [];
  let runStart = -1;
  let removedFrames = 0;
  for (let index = first; index <= last + 1; index += 1) {
    const isQuiet = index <= last && !voiced[index];
    if (isQuiet && runStart < 0) {
      runStart = index;
      continue;
    }
    if (!isQuiet && runStart >= 0) {
      const runFrames = Math.min(
        (index - runStart) * framesPerWindow,
        endFrame - runStart * framesPerWindow,
      );
      if (runFrames > maxGapFrames) {
        const remove = runFrames - targetGapFrames;
        // 从静音正中间切掉，前后各留一半，切口落在静音里，不会伤到字音。
        const cutStart = runStart * framesPerWindow + Math.floor((runFrames - remove) / 2);
        const cutEnd = cutStart + remove;
        if (cutEnd <= endFrame && cutStart >= startFrame) {
          cuts.push([cutStart, cutEnd]);
          removedFrames += cutEnd - cutStart;
        }
      }
      runStart = -1;
    }
  }

  const source = buffer.subarray(dataOffset, dataOffset + dataSize);
  const pieces = [];
  let cursor = startFrame;
  for (const [cutStart, cutEnd] of cuts) {
    pieces.push(source.subarray(cursor * blockAlign, cutStart * blockAlign));
    cursor = cutEnd;
  }
  pieces.push(source.subarray(cursor * blockAlign, endFrame * blockAlign));
  let pcm = Buffer.concat(pieces);

  // 头尾淡入淡出，剪掉开头静音后不会「啪」一下出声。
  const outputFrames = pcm.length / blockAlign;
  const fadeFrames = Math.min(Math.round((sampleRate * 4) / 1000), Math.floor(outputFrames / 2));
  for (let frame = 0; frame < fadeFrames; frame += 1) {
    const gain = frame / fadeFrames;
    for (let channel = 0; channel < channels; channel += 1) {
      const at = frame * blockAlign + channel * 2;
      pcm.writeInt16LE(Math.round(pcm.readInt16LE(at) * gain), at);
      const tailAt = (outputFrames - 1 - frame) * blockAlign + channel * 2;
      pcm.writeInt16LE(Math.round(pcm.readInt16LE(tailAt) * gain), tailAt);
    }
  }

  const originalTailFrames = Math.max(0, totalFrames - (last + 1) * framesPerWindow);
  const originalLeadFrames = first * framesPerWindow;
  const stats = {
    sampleRate,
    originalMs: Math.round((totalFrames / sampleRate) * 1000),
    outputMs: Math.round((outputFrames / sampleRate) * 1000),
    trimmedLeadMs: Math.round(((originalLeadFrames - leadFrames) / sampleRate) * 1000),
    trimmedTailMs: Math.round(((originalTailFrames - tailKeep) / sampleRate) * 1000),
    removedGapMs: Math.round((removedFrames / sampleRate) * 1000),
    gaps: cuts.length,
    threshold: Math.round(threshold),
  };
  return { buffer: buildPcmWav(format, pcm), stats };
}
