// 主线程解码：Worker 里没有 OfflineAudioContext，所以解码放在主线程，
// 编码再交给 Worker（CPU 密集，避免卡界面）。
import { probeSampleRate } from './probe.js';

const MP3_RATES = new Set([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000]);

export const TARGETS = {
  original: { label: '保持原始格式', hint: '直接还原原始音频流，零音质损失、零重编码' },
  mp3: { label: 'MP3', hint: '有损压缩，体积小、兼容性最好' },
  flac: { label: 'FLAC', hint: '无损压缩，体积约为 WAV 的一半' },
  wav: { label: 'WAV', hint: '无压缩 PCM，体积最大，适合二次编辑' },
};

export function isSameFormat(target, ext) {
  return String(ext || '').toLowerCase().replace('.', '') === target;
}

function decodeError(err) {
  const e = new Error(
    '浏览器无法解码这首音频，可能是 APE / WavPack / DSD / AMR 等格式。'
    + '请把输出格式改回「保持原始格式」，或先用其他工具转为 MP3 / FLAC 后再处理。'
  );
  e.code = 'DECODE_FAILED';
  e.cause = err;
  return e;
}

/**
 * 解密后的音频字节 → PCM（Float32 各声道）
 * @param {Uint8Array} bytes
 * @param {'mp3'|'flac'|'wav'} target
 */
export async function decodeToPcm(bytes, target) {
  const probed = probeSampleRate(bytes);
  const sourceRate = probed >= 3000 && probed <= 384000 ? probed : 48000;

  let audioBuffer;
  try {
    const ctx = new OfflineAudioContext(1, 1, sourceRate);
    audioBuffer = await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  } catch (err) {
    throw decodeError(err);
  }

  const maxChannels = target === 'mp3' ? 2 : 8;
  const outChannels = Math.max(1, Math.min(audioBuffer.numberOfChannels, maxChannels));
  let outRate = audioBuffer.sampleRate;
  if (target === 'mp3' && !MP3_RATES.has(outRate)) outRate = 48000;

  let rendered = audioBuffer;
  if (outRate !== audioBuffer.sampleRate || outChannels !== audioBuffer.numberOfChannels) {
    try {
      const length = Math.max(1, Math.ceil((audioBuffer.length * outRate) / audioBuffer.sampleRate));
      const oac = new OfflineAudioContext(outChannels, length, outRate);
      const source = oac.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(oac.destination);
      source.start();
      rendered = await oac.startRendering();
    } catch (err) {
      throw decodeError(err);
    }
  }

  const channels = [];
  for (let i = 0; i < rendered.numberOfChannels; i++) {
    channels.push(rendered.getChannelData(i).slice());
  }

  return {
    channels,
    sampleRate: rendered.sampleRate,
    length: rendered.length,
    duration: rendered.duration,
    sourceSampleRate: audioBuffer.sampleRate,
    resampled: rendered.sampleRate !== audioBuffer.sampleRate,
  };
}
