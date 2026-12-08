'use strict';

/**
 * 极简 ZIP 读写（store / deflate，无加密、无 zip64）。
 *
 * 为什么自己写：应用只有 qq-music-api 一个依赖，不想为了"离线更新包"
 * 再引入一个会被杀软盯上的解压库；而 zlib 是 Node 自带的，deflate 够用。
 *
 * 应用侧只用 readZip（读补丁包），打包工具用 writeZip（生成补丁包）。
 * 两边同一份实现，格式不会跑偏。
 */

const zlib = require('node:zlib');

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function dosDateTime(date = new Date()) {
  const time = ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0x0f) << 5)
    | (date.getDate() & 0x1f);
  return { time, day };
}

/**
 * 写一个 zip。entries: [{ name, data, method? }]
 * method 可选 'deflate'（默认）或 'store'（已经压缩过的文件用它更省事）。
 */
function writeZip(entries, { date = new Date(), comment = '' } = {}) {
  const { time, day } = dosDateTime(date);
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(String(entry.name).replace(/\\/g, '/'), 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const store = entry.method === 'store';
    const body = store ? data : zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, name, body);

    const head = Buffer.alloc(46);
    head.writeUInt32LE(SIG_CENTRAL, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(FLAG_UTF8, 8);
    head.writeUInt16LE(store ? 0 : 8, 10);
    head.writeUInt16LE(time, 12);
    head.writeUInt16LE(day, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(body.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt16LE(0, 30);
    head.writeUInt16LE(0, 32);
    head.writeUInt16LE(0, 34);
    head.writeUInt16LE(0, 36);
    head.writeUInt32LE(0, 38);
    head.writeUInt32LE(offset, 42);
    central.push(head, name);

    offset += local.length + name.length + body.length;
  }

  const centralBuffer = Buffer.concat(central);
  const commentBuffer = Buffer.from(comment || '', 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuffer.length, 20);

  return Buffer.concat([...chunks, centralBuffer, eocd, commentBuffer]);
}

/** 读 zip，返回 Map<name, Buffer>。目录条目跳过。 */
function readZip(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let eocd = -1;
  const limit = Math.max(0, buf.length - 0xffff - 22);
  for (let i = buf.length - 22; i >= limit; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip：找不到中央目录');
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const files = new Map();

  let pointer = cdOffset;
  for (let index = 0; index < total; index += 1) {
    if (pointer + 46 > buf.length || buf.readUInt32LE(pointer) !== SIG_CENTRAL) {
      throw new Error('zip 中央目录损坏');
    }
    const flags = buf.readUInt16LE(pointer + 8);
    const method = buf.readUInt16LE(pointer + 10);
    const compressedSize = buf.readUInt32LE(pointer + 20);
    const uncompressedSize = buf.readUInt32LE(pointer + 24);
    const nameLength = buf.readUInt16LE(pointer + 28);
    const extraLength = buf.readUInt16LE(pointer + 30);
    const commentLength = buf.readUInt16LE(pointer + 32);
    const localOffset = buf.readUInt32LE(pointer + 42);
    const nameBuf = buf.subarray(pointer + 46, pointer + 46 + nameLength);
    const name = nameBuf.toString(flags & FLAG_UTF8 ? 'utf8' : 'latin1');

    pointer += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;

    if (buf.readUInt32LE(localOffset) !== SIG_LOCAL) throw new Error(`zip 条目损坏：${name}`);
    const localNameLength = buf.readUInt16LE(localOffset + 26);
    const localExtraLength = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const body = buf.subarray(dataStart, dataStart + compressedSize);
    if (body.length !== compressedSize) throw new Error(`zip 条目被截断：${name}`);

    let data;
    if (method === 0) data = Buffer.from(body);
    else if (method === 8) data = zlib.inflateRawSync(body);
    else throw new Error(`不支持的压缩方式 ${method}：${name}`);

    if (uncompressedSize && data.length !== uncompressedSize) {
      throw new Error(`zip 条目长度不符：${name}`);
    }
    if (name === '__MACOSX/._' || name.startsWith('__MACOSX/')) continue;
    files.set(name, data);
  }
  return files;
}

module.exports = { readZip, writeZip, crc32 };
