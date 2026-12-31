// Protocol smoke test against a running relay (open mode or token via
// NTFY_TOKEN env). Usage: node test/protocol.mjs [baseUrl]
const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const headers = process.env.NTFY_TOKEN
  ? { Authorization: `Bearer ${process.env.NTFY_TOKEN}` } : {};
let failures = 0;
const assert = (cond, name) => {
  console.log(cond ? 'PASS' : 'FAIL', name);
  if (!cond) failures++;
};
const topic = 'test-' + Math.random().toString(36).slice(2, 14);

let r = await fetch(`${BASE}/v1/health`);
assert(r.status === 200, 'health');

const ws = new WebSocket(
  `${BASE.replace('http', 'ws')}/${topic}/ws?since=none` +
  (process.env.NTFY_TOKEN
    ? `&auth=${encodeURIComponent(btoa(process.env.NTFY_TOKEN))}` : ''));
const received = [];
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('ws timeout')), 10000);
  ws.onmessage = async (e) => {
    const m = JSON.parse(e.data);
    received.push(m);
    if (m.event === 'open') {
      await fetch(`${BASE}/${topic}`, {
        method: 'POST', body: 'hello ws',
        headers: { ...headers, Title: 'Smoke', Priority: '4' },
      });
    }
    if (m.message === 'hello ws') { clearTimeout(timer); resolve(); }
  };
  ws.onerror = reject;
}).catch((e) => assert(false, `websocket (${e.message})`));
assert(received.some((m) => m.event === 'open'), 'ws open event');
assert(received.some((m) => m.message === 'hello ws' && m.title === 'Smoke'),
  'ws receives published message');
ws.close();

r = await fetch(`${BASE}/${topic}/json?poll=1`, { headers });
const pollText = await r.text();
assert(pollText.includes('hello ws'), 'poll returns cache');

r = await fetch(`${BASE}/`, {
  method: 'POST',
  headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify({ topic, title: '中文标题', message: 'json hi' }),
});
const published = await r.json();
assert(r.status === 200 && published.title === '中文标题', 'JSON publish');

r = await fetch(`${BASE}/${topic}`, {
  method: 'POST', body: 'delayed hi',
  headers: { ...headers, Delay: '2s' },
});
assert(r.status === 200, 'delayed publish ack');
await new Promise((res) => setTimeout(res, 2600));
r = await fetch(`${BASE}/${topic}/json?poll=1`, { headers });
assert((await r.text()).includes('delayed hi'), 'delayed visible after due');

console.log(failures ? `${failures} FAILURES` : 'ALL PASS');
process.exit(failures ? 1 : 0);
