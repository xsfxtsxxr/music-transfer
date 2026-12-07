// FLAC 位流回读校验：确认自己生成的流能被独立解析器还原
import { encodeFlac } from '../src/encode/flac.js';

class BitReader {
  constructor(bytes, bitPos = 0) { this.b = bytes; this.pos = bitPos; }
  read(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const bit = (this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
      v = (v << 1) | bit;
      this.pos++;
    }
    return v;
  }
  readSigned(n) {
    const v = this.read(n);
    return v & (1 << (n - 1)) ? v - (1 << n) : v;
  }
  align() { this.pos = (this.pos + 7) & ~7; }
}

function crc8(bytes) {
  let c = 0;
  for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff; }
  return c;
}
function crc16(bytes) {
  let c = 0;
  for (const b of bytes) { c ^= b << 8; for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff; }
  return c;
}

function parseStreamInfo(bytes) {
  const b = bytes;
  const blockLen = (b[5] << 16) | (b[6] << 8) | b[7];
  const si = b.slice(8, 8 + blockLen);
  const rate = (si[10] << 12) | (si[11] << 4) | (si[12] >> 4);
  const channels = ((si[12] >> 1) & 7) + 1;
  const bps = (((si[12] & 1) << 4) | (si[13] >> 4)) + 1;
  const total = ((si[13] & 0x0f) * 2 ** 32) + ((si[14] << 24) >>> 0) + (si[15] << 16) + (si[16] << 8) + si[17];
  return { blockLen, minBlock: (si[0] << 8) | si[1], maxBlock: (si[2] << 8) | si[3], rate, channels, bps, total };
}

function skipMetadata(bytes) {
  let pos = 4;
  for (;;) {
    const last = bytes[pos] & 0x80;
    const type = bytes[pos] & 0x7f;
    const len = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    pos += 4 + len;
    if (last || type === 127) break;
  }
  return pos;
}

function parseSubframe(br, blocksize, bps) {
  const zero = br.read(1);
  const type = br.read(6);
  const wasted = br.read(1);
  if (zero !== 0) throw new Error('子帧 padding 位不为 0');
  if (wasted) throw new Error('未预期的 wasted bits');

  if (type === 0) return new Int32Array(blocksize).fill(br.readSigned(bps));
  if (type === 1) {
    const out = new Int32Array(blocksize);
    for (let i = 0; i < blocksize; i++) out[i] = br.readSigned(bps);
    return out;
  }
  if (type < 8 || type > 12) throw new Error('不支持的子帧类型: ' + type);

  const order = type - 8;
  const out = new Int32Array(blocksize);
  for (let i = 0; i < order; i++) out[i] = br.readSigned(bps);
  const method = br.read(2);
  if (method !== 0) throw new Error('未预期的 residual coding method: ' + method);
  const partitionOrder = br.read(4);
  const partitions = 1 << partitionOrder;
  let idx = order;
  for (let p = 0; p < partitions; p++) {
    const count = (blocksize >> partitionOrder) - (p === 0 ? order : 0);
    let k = br.read(4);
    if (k === 15) {
      const raw = br.read(5);
      for (let i = 0; i < count; i++) {
        const u = br.read(raw || 1);
        const r = (u >>> 1) ^ -(u & 1);
        out[idx] = r + predict(out, idx, order);
        idx++;
      }
      continue;
    }
    for (let i = 0; i < count; i++) {
      let q = 0;
      while (br.read(1) === 0) q++;
      const rem = k ? br.read(k) : 0;
      const u = (q << k) | rem;
      const r = (u >>> 1) ^ -(u & 1);
      out[idx] = r + predict(out, idx, order);
      idx++;
    }
  }
  return out;
}

function predict(out, i, order) {
  if (order === 0) return 0;
  if (order === 1) return out[i - 1];
  if (order === 2) return 2 * out[i - 1] - out[i - 2];
  if (order === 3) return 3 * out[i - 1] - 3 * out[i - 2] + out[i - 3];
  return 4 * out[i - 1] - 6 * out[i - 2] + 4 * out[i - 3] - out[i - 4];
}

function parseFrames(bytes, si) {
  const frames = [];
  let pos = skipMetadata(bytes);
  while (pos + 6 < bytes.length) {
    const frameStart = pos;
    const sync = (bytes[pos] << 6) | (bytes[pos + 1] >> 2);
    if (sync !== 0x3ffe) { frames.push({ error: '帧同步位不匹配 @' + pos }); break; }
    const bsCode = bytes[pos + 2] >> 4;
    const srCode = bytes[pos + 2] & 0x0f;
    const chCode = bytes[pos + 3] >> 4;
    const ssCode = (bytes[pos + 3] >> 1) & 7;
    if ((bytes[pos + 3] & 1) !== 0) throw new Error('帧头保留位不为 0');
    let p = pos + 4;
    // UTF-8 帧号
    let first = bytes[p++];
    let extra = 0;
    if (first & 0x80) {
      if ((first & 0xe0) === 0xc0) extra = 1;
      else if ((first & 0xf0) === 0xe0) extra = 2;
      else if ((first & 0xf8) === 0xf0) extra = 3;
      else if ((first & 0xfc) === 0xf8) extra = 4;
      else if ((first & 0xfe) === 0xfc) extra = 5;
      else extra = 6;
      p += extra;
    }
    let blocksize;
    if (bsCode === 6) { blocksize = bytes[p] + 1; p += 1; }
    else if (bsCode === 7) { blocksize = ((bytes[p] << 8) | bytes[p + 1]) + 1; p += 2; }
    else if (bsCode === 1) blocksize = 192;
    else if (bsCode >= 2 && bsCode <= 5) blocksize = 576 << (bsCode - 2);
    else blocksize = 256 << (bsCode - 8);
    if (srCode === 12) p += 1;
    else if (srCode === 13 || srCode === 14) p += 2;

    const headerEnd = p;
    const expectedCrc8 = bytes[p];
    const actualCrc8 = crc8(bytes.subarray(frameStart, headerEnd));
    if (expectedCrc8 !== actualCrc8) throw new Error(`CRC-8 不匹配 @${frameStart}: 写入 ${expectedCrc8} 计算 ${actualCrc8}`);

    const br = new BitReader(bytes, (p + 1) * 8);
    const chCount = chCode < 8 ? chCode + 1 : 2;
    const subs = [];
    for (let c = 0; c < chCount; c++) subs.push(parseSubframe(br, blocksize, si.bps));
    br.align();
    const frameEnd = br.pos >> 3;
    const expectedCrc16 = (bytes[frameEnd] << 8) | bytes[frameEnd + 1];
    const actualCrc16 = crc16(bytes.subarray(frameStart, frameEnd));
    if (expectedCrc16 !== actualCrc16) throw new Error(`CRC-16 不匹配 @${frameStart}: 写入 ${expectedCrc16} 计算 ${actualCrc16}`);

    frames.push({ blocksize, bsCode, srCode, chCode, ssCode, subs, bytes: frameEnd + 2 - frameStart });
    pos = frameEnd + 2;
  }
  return frames;
}

// ---- 测试 ----
const rate = 44100;
const n = 5000; // 跨两帧
const src = new Float32Array(n);
for (let i = 0; i < n; i++) src[i] = Math.sin((i / rate) * 2 * Math.PI * 440) * 0.6;
const expect = Int16Array.from(src, (v) => Math.round(v * 32767));

const flac = encodeFlac([src], rate, { title: 'T', artist: 'A' });
console.log('文件字节:', flac.length);
const si = parseStreamInfo(flac);
console.log('STREAMINFO:', si);

try {
  const frames = parseFrames(flac, si);
  console.log('帧数:', frames.length);
  for (const f of frames) console.log('  帧:', { blocksize: f.blocksize, bsCode: f.bsCode, bytes: f.bytes, samples: f.subs[0].length });
  const decoded = frames.flatMap((f) => Array.from(f.subs[0]));
  let maxDiff = 0;
  for (let i = 0; i < Math.min(decoded.length, expect.length); i++) {
    maxDiff = Math.max(maxDiff, Math.abs(decoded[i] - expect[i]));
  }
  console.log('解出样本数:', decoded.length, '最大误差:', maxDiff);
  console.log(maxDiff === 0 && decoded.length === expect.length ? '\n位流自洽 ✓' : '\n位流不一致 ✗');
} catch (err) {
  console.error('解析失败:', err.message);
  process.exitCode = 1;
}
