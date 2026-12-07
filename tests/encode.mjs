// 编码器结构自测：node tests/encode.mjs
import assert from 'node:assert/strict';
import { encodeWav } from '../src/encode/wav.js';
import { encodeFlac } from '../src/encode/flac.js';
import { encodeMp3 } from '../src/encode/mp3.js';
import { probeSampleRate } from '../src/probe.js';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (err) { fail++; console.error(`  ✗ ${name}\n    ${err.message}`); }
}

const RATE = 44100;
const FRAMES = RATE * 2 + 137; // 跨多个 FLAC block 的非整数倍长度
function wave(freq, amp, n = FRAMES) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.sin((i / RATE) * 2 * Math.PI * freq) * amp;
  return out;
}
const left = wave(440, 0.6);
const right = wave(660, 0.4);

console.log('\n== WAV ==');
let wav;
check('输出 RIFF/WAVE 头且长度正确', () => {
  wav = encodeWav([left, right], RATE);
  const text = (o) => String.fromCharCode(...wav.slice(o, o + 4));
  assert.equal(text(0), 'RIFF');
  assert.equal(text(8), 'WAVE');
  assert.equal(text(12), 'fmt ');
  assert.equal(text(36), 'data');
  const view = new DataView(wav.buffer);
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), RATE);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), FRAMES * 4);
  assert.equal(wav.length, 44 + FRAMES * 4);
});
check('PCM 样本可逐点回读', () => {
  const view = new DataView(wav.buffer);
  for (let i = 0; i < FRAMES; i += 977) {
    const l = view.getInt16(44 + i * 4, true);
    const r = view.getInt16(44 + i * 4 + 2, true);
    assert.ok(Math.abs(l - Math.round(left[i] * 32767)) <= 1, `L@${i}`);
    assert.ok(Math.abs(r - Math.round(right[i] * 32767)) <= 1, `R@${i}`);
  }
});
check('采样率探测命中 WAV 头', () => assert.equal(probeSampleRate(wav), RATE));

console.log('\n== FLAC ==');
let flac;
check('fLaC 魔数与 STREAMINFO 字段正确', () => {
  flac = encodeFlac([left, right], RATE, { title: '测试曲', artist: '测试歌手', album: '测试专辑' }, () => {});
  const text = String.fromCharCode(...flac.slice(0, 4));
  assert.equal(text, 'fLaC');
  const blockType = flac[4] & 0x7f;
  const blockLen = (flac[5] << 16) | (flac[6] << 8) | flac[7];
  assert.equal(blockType, 0);
  assert.equal(blockLen, 34);
  const si = flac.slice(8, 42);
  assert.equal((si[0] << 8) | si[1], 4096); // min block
  assert.equal((si[2] << 8) | si[3], 4096); // max block
  const rate = (si[10] << 12) | (si[11] << 4) | (si[12] >> 4);
  const channels = ((si[12] >> 1) & 0x07) + 1;
  const bps = (((si[12] & 1) << 4) | (si[13] >> 4)) + 1;
  assert.equal(rate, RATE);
  assert.equal(channels, 2);
  assert.equal(bps, 16);
  const total = ((si[13] & 0x0f) * 2 ** 32) + ((si[14] << 24) >>> 0) + (si[15] << 16) + (si[16] << 8) + si[17];
  assert.equal(total, FRAMES);
});
check('VORBIS_COMMENT 带上标题/艺术家', () => {
  const pos = 42;
  const type = flac[pos] & 0x7f;
  assert.equal(type, 4);
  const len = (flac[pos + 1] << 16) | (flac[pos + 2] << 8) | flac[pos + 3];
  const body = Buffer.from(flac.slice(pos + 4, pos + 4 + len)).toString('utf8');
  assert.ok(body.includes('TITLE=测试曲'));
  assert.ok(body.includes('ARTIST=测试歌手'));
  assert.ok(body.includes('ALBUM=测试专辑'));
});
check('帧同步码与帧数正确', () => {
  const firstAudio = 42 + ((flac[43] << 16) | (flac[44] << 8) | flac[45]) + 4;
  const b = flac[firstAudio];
  const c = flac[firstAudio + 1];
  assert.equal(b, 0xff, 'frame sync first byte');
  assert.equal(c & 0xfc, 0xf8, 'frame sync second byte');
  const frames = Math.ceil(FRAMES / 4096);
  let count = 0;
  for (let i = firstAudio; i < flac.length - 1; i++) {
    if (flac[i] === 0xff && (flac[i + 1] & 0xfc) === 0xf8) count++;
  }
  assert.ok(count >= frames, `帧数 ${count} 应 >= ${frames}`);
});
check('采样率探测命中 STREAMINFO', () => assert.equal(probeSampleRate(flac), RATE));

console.log('\n== MP3 ==');
check('编码输出有效帧同步头', () => {
  const mp3 = encodeMp3([left, right], RATE, 192, () => {});
  assert.ok(mp3.length > 4000, `体积过小: ${mp3.length}`);
  assert.equal(mp3[0], 0xff);
  assert.equal(mp3[1] & 0xe0, 0xe0);
  assert.equal(probeSampleRate(mp3), RATE);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
if (fail) process.exitCode = 1;
