// WAV (PCM 16-bit) 编码：无压缩、兼容性最好，体积也最大
const clamp16 = (v) => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);

export function encodeWav(channels, sampleRate, onProgress) {
  const numCh = channels.length;
  const frames = channels[0].length;
  const blockAlign = numCh * 2;
  const dataSize = frames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < numCh; c++) {
      view.setInt16(offset, clamp16(Math.round(channels[c][i] * 32767)), true);
      offset += 2;
    }
    if ((i & 0xffff) === 0) onProgress?.((i / frames) * 0.98);
  }
  onProgress?.(1);
  return new Uint8Array(buffer);
}
