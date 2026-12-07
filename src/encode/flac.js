// FLAC 编码器（零依赖）：fixed predictor order 0-4 + Rice 编码，16 bit 采样
// 输出符合 FLAC 规范的流，带 STREAMINFO 与可选 VORBIS_COMMENT（标题/艺术家/专辑）
import { utf8, concat } from '../utils.js';

const BLOCK_SIZE = 4096;
const BPS = 16;
const MAX_LPC_ORDER = 4;

class BitWriter {
  constructor(capacity = 8192) {
    this.buf = new Uint8Array(Math.max(64, capacity));
    this.len = 0;
    this.acc = 0;
    this.nbits = 0;
  }

  _byte(b) {
    if (this.len === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = b;
  }

  bits(value, count) {
    if (count <= 0) return;
    const v = value & ((1 << count) - 1);
    this.acc = ((this.acc << count) | v) >>> 0;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.nbits -= 8;
      this._byte((this.acc >>> this.nbits) & 0xff);
    }
    this.acc = this.nbits ? this.acc & ((1 << this.nbits) - 1) : 0;
  }

  unary(q) {
    while (q >= 8) {
      this.bits(0, 8);
      q -= 8;
    }
    this.bits(1, q + 1);
  }

  align() {
    if (this.nbits) this.bits(0, 8 - this.nbits);
  }

  bytes() {
    return this.buf.subarray(0, this.len);
  }
}

function crc8(bytes) {
  let c = 0;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

function crc16(bytes) {
  let c = 0;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) c = c & 0x8000 ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff;
  }
  return c;
}

// 选择最省位的子帧表示：verbatim 或 fixed order 0-4
function analyzeSubframe(samples) {
  const n = samples.length;
  let best = { type: 'verbatim', bits: 8 + n * BPS };
  const maxOrder = Math.min(MAX_LPC_ORDER, n - 1);

  for (let order = 0; order <= maxOrder; order++) {
    const count = n - order;
    const res = new Int32Array(count);
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const idx = i + order;
      let pred = 0;
      if (order === 1) pred = samples[idx - 1];
      else if (order === 2) pred = 2 * samples[idx - 1] - samples[idx - 2];
      else if (order === 3) pred = 3 * samples[idx - 1] - 3 * samples[idx - 2] + samples[idx - 3];
      else if (order === 4) {
        pred = 4 * samples[idx - 1] - 6 * samples[idx - 2] + 4 * samples[idx - 3] - samples[idx - 4];
      }
      const r = samples[idx] - pred;
      const u = (r << 1) ^ (r >> 31); // zigzag
      res[i] = u;
      sum += u;
    }

    const mean = sum / count;
    let k = Math.round(Math.log2(mean + 1));
    if (k < 0) k = 0;
    if (k > 14) k = 14;

    let bits = 8 + order * BPS + 2 + 4 + 4;
    for (let i = 0; i < count; i++) bits += (res[i] >>> k) + 1 + k;
    if (bits < best.bits) best = { type: 'fixed', order, k, res, bits };
  }
  return best;
}

function writeSubframe(bw, samples, plan) {
  bw.bits(0, 1); // zero padding bit
  if (plan.type === 'verbatim') {
    bw.bits(0b000001, 6);
    bw.bits(0, 1); // wasted bits
    for (let i = 0; i < samples.length; i++) bw.bits(samples[i] & 0xffff, BPS);
    return;
  }
  bw.bits(0b001000 | plan.order, 6);
  bw.bits(0, 1);
  for (let i = 0; i < plan.order; i++) bw.bits(samples[i] & 0xffff, BPS);
  bw.bits(0, 2); // residual coding method: partitioned Rice (4-bit params)
  bw.bits(0, 4); // partition order 0 → 单个 partition
  bw.bits(plan.k, 4);
  for (let i = 0; i < plan.res.length; i++) {
    const u = plan.res[i];
    bw.unary(u >>> plan.k);
    if (plan.k > 0) bw.bits(u & ((1 << plan.k) - 1), plan.k);
  }
}

function writeUtf8Number(bw, value) {
  if (value < 0x80) {
    bw.bits(value, 8);
    return;
  }
  let count = 2;
  if (value >= 0x800) count = 3;
  if (value >= 0x10000) count = 4;
  if (value >= 0x200000) count = 5;
  if (value >= 0x4000000) count = 6;
  if (value >= 0x80000000) count = 7;
  const prefix = [0, 0, 0xc0, 0xe0, 0xf0, 0xf8, 0xfc, 0xfe][count];
  const parts = new Array(count);
  let v = value;
  for (let i = count - 1; i >= 1; i--) {
    parts[i] = 0x80 | (v % 64);
    v = Math.floor(v / 64);
  }
  parts[0] = prefix | v;
  for (let i = 0; i < count; i++) bw.bits(parts[i], 8);
}

const RATE_CODES = {
  88200: 0b0001, 176400: 0b0010, 192000: 0b0011, 8000: 0b0100,
  16000: 0b0101, 22050: 0b0110, 24000: 0b0111, 32000: 0b1000,
  44100: 0b1001, 48000: 0b1010, 96000: 0b1011,
};

function sampleRateCode(rate) {
  if (RATE_CODES[rate] !== undefined) return { code: RATE_CODES[rate], extra: null };
  if (rate % 1000 === 0 && rate / 1000 <= 255) return { code: 0b1100, extra: { bits: 8, value: rate / 1000 } };
  if (rate <= 65535) return { code: 0b1101, extra: { bits: 16, value: rate } };
  if (rate % 10 === 0 && rate / 10 <= 65535) return { code: 0b1110, extra: { bits: 16, value: rate / 10 } };
  return { code: 0b0000, extra: null };
}

function writeFrame(bw, channelSamples, frameIndex, sampleRate) {
  const blockSize = channelSamples[0].length;
  const numCh = channelSamples.length;
  const start = bw.len;

  const sr = sampleRateCode(sampleRate);

  bw.bits(0x3ffe, 14); // sync code
  bw.bits(0, 1); // reserved
  bw.bits(0, 1); // fixed block size
  const bsCode = blockSize === BLOCK_SIZE ? 0b1100 : 0b0111;
  bw.bits(bsCode, 4);
  bw.bits(sr.code, 4);
  bw.bits(numCh - 1, 4); // independent channels
  bw.bits(0b100, 3); // 16 bit per sample
  bw.bits(0, 1); // reserved
  writeUtf8Number(bw, frameIndex);
  if (bsCode === 0b0111) bw.bits(blockSize - 1, 16);
  if (sr.extra) bw.bits(sr.extra.value, sr.extra.bits);

  const headerEnd = bw.len;
  bw.bits(crc8(bw.buf.subarray(start, headerEnd)), 8);

  for (let c = 0; c < numCh; c++) {
    writeSubframe(bw, channelSamples[c], analyzeSubframe(channelSamples[c]));
  }

  bw.align();
  bw.bits(crc16(bw.buf.subarray(start, bw.len)), 16);
}

function blockHeader(last, type, length) {
  return Uint8Array.from([
    (last ? 0x80 : 0) | type,
    (length >> 16) & 0xff,
    (length >> 8) & 0xff,
    length & 0xff,
  ]);
}

function streamInfo(sampleRate, numCh, totalSamples, blockSize) {
  const bw = new BitWriter(48);
  bw.bits(blockSize, 16);
  bw.bits(blockSize, 16);
  bw.bits(0, 24); // min frame size
  bw.bits(0, 24); // max frame size
  bw.bits(sampleRate, 20);
  bw.bits(numCh - 1, 3);
  bw.bits(BPS - 1, 5);
  bw.bits(Math.floor(totalSamples / 1048576), 16);
  bw.bits(totalSamples % 1048576, 20);
  for (let i = 0; i < 16; i++) bw.bits(0, 8); // MD5 留空（表示未知）
  return bw.bytes().slice();
}

function vorbisComment(tags) {
  const entries = [];
  if (tags.title) entries.push(`TITLE=${tags.title}`);
  if (tags.artist) entries.push(`ARTIST=${tags.artist}`);
  if (tags.album) entries.push(`ALBUM=${tags.album}`);
  if (!entries.length) return null;

  const vendor = utf8('UnlockTune');
  const encoded = entries.map((entry) => utf8(entry.replace(/[\r\n]+/g, ' ')));
  let size = 4 + vendor.length + 4;
  for (const e of encoded) size += 4 + e.length;

  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let off = 0;
  view.setUint32(off, vendor.length, true); off += 4;
  out.set(vendor, off); off += vendor.length;
  view.setUint32(off, encoded.length, true); off += 4;
  for (const e of encoded) {
    view.setUint32(off, e.length, true); off += 4;
    out.set(e, off); off += e.length;
  }
  return out;
}

/**
 * @param {Float32Array[]} channels 各声道 PCM（-1..1）
 * @param {number} sampleRate 采样率
 * @param {{title?:string, artist?:string, album?:string}} tags
 */
export function encodeFlac(channels, sampleRate, tags = {}, onProgress) {
  const numCh = channels.length;
  const total = channels[0].length;
  if (total < 16) throw new Error('音频太短，无法编码为 FLAC');

  const ints = channels.map((channel) => {
    const out = new Int32Array(channel.length);
    for (let i = 0; i < channel.length; i++) {
      const v = Math.round(channel[i] * 32767);
      out[i] = v < -32768 ? -32768 : v > 32767 ? 32767 : v;
    }
    return out;
  });

  const blockSize = Math.min(BLOCK_SIZE, total);
  const comment = vorbisComment(tags);
  const header = [utf8('fLaC'), blockHeader(comment ? 0 : 1, 0, 34), streamInfo(sampleRate, numCh, total, blockSize)];
  if (comment) header.push(blockHeader(1, 4, comment.length), comment);

  const bw = new BitWriter(1 << 20);
  let frame = 0;
  for (let offset = 0; offset < total; offset += BLOCK_SIZE) {
    const size = Math.min(BLOCK_SIZE, total - offset);
    const slice = ints.map((ch) => ch.subarray(offset, offset + size));
    writeFrame(bw, slice, frame++, sampleRate);
    onProgress?.(Math.min(1, (offset + size) / total));
  }

  return concat(...header, bw.bytes());
}
