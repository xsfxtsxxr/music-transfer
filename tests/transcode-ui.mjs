// 转码 UI 端到端：选择 MP3 / FLAC / WAV 后，真实走完 解密 → 解码 → 编码 → 卡片
// 运行：node tests/transcode-ui.mjs（需 npm run dev 或设置 APP_URL）
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const PORT = 9241;
const APP = process.env.APP_URL || 'http://localhost:4173/';
const PROFILE = process.env.CHROME_PROFILE || '/tmp/unlocktune-transcode-profile';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!CHROME) { console.error('未找到 Chrome / Edge'); process.exit(0); }

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
  '--disable-extensions', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, 'about:blank',
], { stdio: 'ignore' });

let ws;
try {
  let version = null;
  for (let i = 0; i < 40; i++) {
    try { version = await (await fetch(`http://localhost:${PORT}/json/version`)).json(); break; }
    catch { await sleep(200); }
  }
  if (!version) throw new Error('Chrome 调试端口未就绪');

  const created = await (await fetch(`http://localhost:${PORT}/json/new?${encodeURIComponent(APP)}`, { method: 'PUT' })).json();
  ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });

  let seq = 0;
  const pending = new Map();
  const logs = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      logs.push(msg.params.args.map((a) => a.value || a.description).join(' '));
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      logs.push('EXCEPTION ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
    }
  });
  const send = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });

  await send('Runtime.enable');
  for (let i = 0; i < 60; i++) {
    const r = await send('Runtime.evaluate', { expression: '!!document.querySelector(".fmt-pill") && !!document.getElementById("fileInput")', returnByValue: true });
    if (r.result?.result?.value) break;
    await sleep(250);
  }

  const expression = `(async () => {
    const mod = (p) => import(new URL(p, location.href).href);
    const u = await mod('/src/utils.js');
    const aes = await mod('/src/aes.js');
    const ncm = await mod('/src/ncm.js');
    const { encodeWav } = await mod('/src/encode/wav.js');
    const { utf8, concat, pkcs7Pad, hexToBytes, encodeBase64, writeU32le } = u;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const u32 = (v) => { const b = new Uint8Array(4); writeU32le(b, 0, v); return b; };

    // 生成 1 秒真实可解码的 WAV，作为 NCM 载荷
    const pcm = new Float32Array(44100);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin((i / 44100) * 2 * Math.PI * 440) * 0.5;
    const wav = encodeWav([pcm], 44100);

    const key = hexToBytes('00112233445566778899aabbccddeeff');
    const keyRaw = Uint8Array.from(aes.aesEcbEncrypt(pkcs7Pad(concat(utf8('neteasecloudmusic'), key)), ncm.NCM_CORE_KEY), (b) => b ^ 0x64);
    const metaStr = 'music:' + JSON.stringify({ musicName: '转码测试', artist: [['歌手', 1]], album: '专辑', format: 'wav' });
    const metaEnc = aes.aesEcbEncrypt(pkcs7Pad(utf8(metaStr)), ncm.NCM_META_KEY);
    const metaBlock = Uint8Array.from(concat(utf8("163 key(Don't modify):"), utf8(encodeBase64(metaEnc))), (b) => b ^ 0x63);
    const box = ncm.buildKeyBox(key);
    const encAudio = Uint8Array.from(wav, (b, i) => b ^ box[i & 255]);
    const bytes = concat(utf8('CTENFDAM'), new Uint8Array(2), u32(keyRaw.length), keyRaw,
      u32(metaBlock.length), metaBlock, new Uint8Array(9), u32(0), encAudio);

    const input = document.getElementById('fileInput');
    const inject = () => {
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'demo.ncm'));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const pick = (fmt) => document.querySelector('.fmt-pill[data-format="' + fmt + '"]').click();
    const waitFor = async (ext, tag, exclude) => {
      for (let i = 0; i < 400; i++) {
        const card = document.querySelector('.file-card.done');
        if (card) {
          const text = card.querySelector('.fc-result').textContent;
          if (text.includes(ext) && (!exclude || !text.includes(exclude))) {
            return {
              tag,
              name: card.querySelector('.fc-name').textContent,
              result: card.querySelector('.fc-result').textContent.replace(/\\s+/g, ' ').trim(),
              hasDownload: !!card.querySelector('.fc-actions .btn'),
            };
          }
        }
        const err = document.querySelector('.file-card.error');
        if (err) return { tag, error: err.querySelector('.fc-error').textContent };
        await sleep(100);
      }
      return { tag, error: 'timeout' };
    };

    const out = [];
    // 1) MP3
    pick('mp3');
    inject();
    out.push(await waitFor('.mp3', 'mp3'));

    // 2) 运行中切换 FLAC → 应自动重跑为 flac
    pick('flac');
    out.push(await waitFor('.flac', 'flac-after-switch'));

    // 3) WAV
    pick('wav');
    out.push(await waitFor('.wav', 'wav'));

    // 4) 切回原始格式 → 直接输出源音频，不重编码
    pick('original');
    await sleep(400);
    out.push(await waitFor('.wav', 'original', '重编码'));

    // 5) 先设 320 kbps 再选 MP3，验证码率生效
    const sel = document.getElementById('mp3Bitrate');
    sel.value = '320';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    pick('mp3');
    out.push(await waitFor('320 kbps', 'mp3-320'));

    return out;
  })()`;

  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.result?.exceptionDetails) {
    throw new Error('页面异常: ' + JSON.stringify(res.result.exceptionDetails.exception || res.result.exceptionDetails.text));
  }
  const value = res.result?.result?.value || [];
  console.log('\n== 转码 UI 端到端 ==');
  for (const row of value) console.log(JSON.stringify(row));

  const problems = [];
  if (!value[0] || !String(value[0].result || '').includes('MP3')) problems.push('MP3 结果不符合预期');
  if (!value[1] || !String(value[1].result || '').includes('FLAC')) problems.push('切换 FLAC 未重跑');
  if (!value[2] || !String(value[2].result || '').includes('WAV')) problems.push('WAV 结果不符合预期');
  if (!value[3] || !String(value[3].result || '').includes('.wav') || String(value[3].result || '').includes('重编码')) problems.push('原始格式未按原样输出');
  if (!value[4] || !String(value[4].result || '').includes('320 kbps')) problems.push('码率切换未生效');
  for (const row of value) if (row.error) problems.push(row.tag + ': ' + row.error);

  if (logs.length) console.log('\n控制台错误:\n' + logs.join('\n'));
  if (problems.length) {
    console.error('\n失败项:\n- ' + problems.join('\n- '));
    process.exitCode = 1;
  } else {
    console.log('\n转码 UI 端到端：通过');
  }
} catch (err) {
  console.error('测试失败:', err.message);
  process.exitCode = 1;
} finally {
  if (ws) ws.close();
  chrome.kill();
}
