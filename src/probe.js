// 轻量采样率探测：decodeAudioData 会把音频重采样到 AudioContext 的采样率，
// 所以先用 header 里读到的真实采样率建 context，避免不必要的重采样。
function hasPrefix(buf, str, offset = 0) {
  for (let i = 0; i < str.length; i++) {
    if (buf[offset + i] !== str.charCodeAt(i)) return false;
  }
  return true;
}

const u32le = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const u32be = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

function mp3SampleRate(b) {
  let off = 0;
  if (b.length > 10 && hasPrefix(b, 'ID3')) {
    const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
    off = 10 + size;
  }
  const limit = Math.min(b.length - 4, off + 262144);
  for (let i = off; i < limit; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const version = (b[i + 1] >> 3) & 3; // 0=MPEG2.5, 1=保留, 2=MPEG2, 3=MPEG1
    const layer = (b[i + 1] >> 1) & 3;
    const rateIndex = (b[i + 2] >> 2) & 3;
    if (version === 1 || layer === 0 || rateIndex === 3) continue;
    const base = [44100, 48000, 32000][rateIndex];
    return version === 3 ? base : version === 2 ? base / 2 : base / 4;
  }
  return 0;
}

function wavSampleRate(b) {
  for (let i = 12; i + 16 < b.length && i < 4096; i++) {
    if (hasPrefix(b, 'fmt ', i)) return u32le(b, i + 12);
  }
  return u32le(b, 24); // 标准 44 字节头的兜底位置
}

function findBox(b, start, end, target, depth = 0) {
  if (depth > 6) return null;
  let p = start;
  while (p + 8 <= end) {
    const size = u32be(b, p);
    if (size < 8) break;
    const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    const bodyStart = p + 8;
    const bodyEnd = Math.min(end, p + size);
    if (type === target) return { start: p, bodyStart, bodyEnd };
    if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(type)) {
      const found = findBox(b, bodyStart, bodyEnd, target, depth + 1);
      if (found) return found;
    }
    p = bodyEnd;
  }
  return null;
}

function m4aSampleRate(b) {
  const mdhd = findBox(b, 0, b.length, 'mdhd');
  if (!mdhd || mdhd.bodyEnd - mdhd.bodyStart < 20) return 0;
  const version = b[mdhd.bodyStart];
  if (version === 0) return u32be(b, mdhd.bodyStart + 12);
  if (mdhd.bodyEnd - mdhd.bodyStart < 28) return 0;
  return u32be(b, mdhd.bodyStart + 20);
}

function oggSampleRate(b) {
  const head = b.subarray(0, Math.min(b.length, 8192));
  const text = String.fromCharCode(...head.subarray(0, 512));
  if (text.includes('OpusHead')) return 48000;
  let idx = -1;
  for (let i = 0; i + 6 < head.length; i++) {
    if (head[i] === 0x01 && hasPrefix(head, 'vorbis', i + 1)) { idx = i; break; }
  }
  if (idx >= 0 && idx + 16 <= b.length) return u32le(b, idx + 12);
  return 0;
}

export function probeSampleRate(bytes) {
  const b = bytes;
  if (!b || b.length < 12) return 0;
  try {
    if (hasPrefix(b, 'fLaC') && b.length >= 21) {
      return (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
    }
    if (hasPrefix(b, 'OggS')) return oggSampleRate(b);
    if (hasPrefix(b, 'RIFF') && hasPrefix(b, 'WAVE', 8)) return wavSampleRate(b);
    if (hasPrefix(b, 'ftyp', 4)) return m4aSampleRate(b);
    if (hasPrefix(b, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return mp3SampleRate(b);
    if (hasPrefix(b, 'FORM')) return 0;
    return 0;
  } catch {
    return 0;
  }
}
