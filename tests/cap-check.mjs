// 读取测试页 <pre id="out"> 的结果（真实时间，适合解码/编码等异步验证）
// 运行：node tests/cap-check.mjs
//      CAP_URL=http://localhost:4173/tests/encode-check.html node tests/cap-check.mjs
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
const PORT = 9331;
const URL_ = process.env.CAP_URL || 'http://localhost:4173/tests/encode-check.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-extensions', `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/ut-cap-cdp', 'about:blank'], { stdio: 'ignore' });

let ws;
try {
  let version = null;
  for (let i = 0; i < 40; i++) { try { version = await (await fetch(`http://localhost:${PORT}/json/version`)).json(); break; } catch { await sleep(200); } }
  const created = await (await fetch(`http://localhost:${PORT}/json/new?${encodeURIComponent(URL_)}`, { method: 'PUT' })).json();
  ws = new WebSocket(created.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let seq = 0; const pending = new Map();
  ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const send = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });

  await send('Runtime.enable');
  let text = '';
  for (let i = 0; i < 40; i++) {
    const r = await send('Runtime.evaluate', { expression: 'document.getElementById("out") ? document.getElementById("out").textContent : ""', returnByValue: true });
    text = (r.result && r.result.result && r.result.result.value) || '';
    if (text && text !== 'RUNNING') break;
    await sleep(500);
  }
  console.log(text);
} catch (err) {
  console.error('探测失败:', err.message);
  process.exitCode = 1;
} finally {
  if (ws) ws.close();
  chrome.kill();
}
