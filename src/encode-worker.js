// 编码 Worker：接收主线程解码好的 PCM，输出 MP3 / FLAC / WAV
import { encodeMp3 } from './encode/mp3.js';
import { encodeFlac } from './encode/flac.js';
import { encodeWav } from './encode/wav.js';

self.onmessage = (event) => {
  const { id, type, payload } = event.data || {};
  if (type !== 'ENCODE') return;

  try {
    const channels = payload.channels.map((buffer) => new Float32Array(buffer));
    const report = (p) => self.postMessage({ id, type: 'ENCODE_PROGRESS', progress: p });

    let bytes;
    let ext;
    let mime;
    let formatLabel;

    if (payload.target === 'mp3') {
      bytes = encodeMp3(channels, payload.sampleRate, payload.bitrate, report);
      ext = '.mp3';
      mime = 'audio/mpeg';
      formatLabel = `MP3 · ${payload.bitrate} kbps`;
    } else if (payload.target === 'flac') {
      bytes = encodeFlac(channels, payload.sampleRate, payload.tags || {}, report);
      ext = '.flac';
      mime = 'audio/flac';
      formatLabel = 'FLAC 无损';
    } else if (payload.target === 'wav') {
      bytes = encodeWav(channels, payload.sampleRate, report);
      ext = '.wav';
      mime = 'audio/wav';
      formatLabel = 'WAV PCM 16-bit';
    } else {
      throw Object.assign(new Error('未知的目标格式'), { code: 'BAD_TARGET' });
    }

    self.postMessage({
      id,
      type: 'ENCODE_DONE',
      payload: { audioBuffer: bytes.buffer, ext, mime, formatLabel, pcmBytes: channels[0].length * 4 },
    }, [bytes.buffer]);
  } catch (err) {
    self.postMessage({
      id,
      type: 'ENCODE_ERROR',
      message: (err && err.message) || '编码失败',
      code: (err && err.code) || 'ENCODE_FAILED',
    });
  }
};
