// MP3 编码：基于 lamejs（LAME 的 JS 移植），纯前端、无网络请求
import { lamejs } from '../../vendor/lamejs.js';

export const MP3_SAMPLE_RATES = new Set([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]);

const toInt16 = (src) => {
  const out = new Int16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const v = Math.round(src[i] * 32767);
    out[i] = v < -32768 ? -32768 : v > 32767 ? 32767 : v;
  }
  return out;
};

/**
 * @param {Float32Array[]} channels 1 或 2 声道
 * @param {number} sampleRate 必须是 lamejs 支持的采样率
 * @param {number} bitrate kbps
 */
export function encodeMp3(channels, sampleRate, bitrate = 192, onProgress) {
  if (!MP3_SAMPLE_RATES.has(sampleRate)) {
    throw new Error(`MP3 编码不支持 ${sampleRate} Hz 采样率`);
  }
  const numCh = Math.min(2, channels.length);
  const frames = channels[0].length;
  const encoder = new lamejs.Mp3Encoder(numCh, sampleRate, bitrate);
  const left = toInt16(channels[0]);
  const right = numCh > 1 ? toInt16(channels[1]) : null;

  const parts = [];
  let total = 0;
  const chunk = 1152 * 16;

  for (let offset = 0; offset < frames; offset += chunk) {
    const end = Math.min(offset + chunk, frames);
    const buf = numCh > 1
      ? encoder.encodeBuffer(left.subarray(offset, end), right.subarray(offset, end))
      : encoder.encodeBuffer(left.subarray(offset, end));
    if (buf.length) {
      const bytes = Uint8Array.from(buf);
      parts.push(bytes);
      total += bytes.length;
    }
    onProgress?.(Math.min(1, end / frames));
  }

  const tail = Uint8Array.from(encoder.flush());
  if (tail.length) {
    parts.push(tail);
    total += tail.length;
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  onProgress?.(1);
  return out;
}
