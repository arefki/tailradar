// capture-screenshots.mjs — regenerate screenshots/ from the live site (zero deps, Node 18+).
// Usage:
//   1. Serve the site:  python3 -m http.server 8123 --directory public
//   2. Launch Chrome:   <chrome> --headless=new --no-sandbox --remote-debugging-port=9222 \
//                          --window-size=1280,900 --user-data-dir=/tmp/tailradar-shot-profile about:blank
//   3. Run:             node scripts/capture-screenshots.mjs [baseUrl] [outDir]
// Captures the same three shots as v1: radar (full page, top token selected),
// detail (full page, ZARU #3 selected — mint + freeze authority both active),
// watchlist (viewport, ACT starred + "Watchlist only" filter).
import { writeFileSync } from 'node:fs';

const BASE = process.argv[2] || 'http://127.0.0.1:8123/';
const OUT = process.argv[3] || 'screenshots';
const CHROME = 'http://127.0.0.1:9222';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newPage() {
  const res = await fetch(CHROME + '/json/new?about:blank', { method: 'PUT' });
  if (!res.ok) throw new Error('/json/new failed: HTTP ' + res.status);
  const target = await res.json();
  return target.webSocketDebuggerUrl;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let id = 0;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    };
    ws.onopen = () =>
      resolve({
        send: (method, params = {}) =>
          new Promise((res, rej) => {
            const mid = ++id;
            pending.set(mid, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id: mid, method, params }));
          }),
        close: () => ws.close(),
      });
    ws.onerror = reject;
  });
}

async function evalJs(cdp, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
}

async function waitFor(cdp, expr, timeoutMs = 20000) {
  const start = Date.now();
  for (;;) {
    const v = await evalJs(cdp, expr).catch(() => null);
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for: ' + expr);
    await sleep(300);
  }
}

async function shot(cdp, path, fullPage) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: fullPage });
  writeFileSync(path, Buffer.from(r.data, 'base64'));
  console.log('wrote ' + path);
}

const wsUrl = await newPage();
const cdp = await connect(wsUrl);
await cdp.send('Page.enable');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await cdp.send('Page.navigate', { url: BASE });
await waitFor(cdp, `document.querySelectorAll('#radar-list .radar-row').length === 15`);
await sleep(800); // let icons/fonts settle

// 1. radar — full page, top token (ACT) auto-selected
await shot(cdp, OUT + '/radar.png', true);

// 2. detail — select ZARU #3 (mint + freeze authority both active)
await evalJs(cdp, `document.querySelector('[data-token-id="zar-universal"]').click()`);
await sleep(500);
await shot(cdp, OUT + '/detail.png', true);

// 3. watchlist — star ACT, switch to "Watchlist only", viewport shot
await evalJs(cdp, `document.querySelector('[data-watch-id="act-i-the-ai-prophecy"]').click()`);
await sleep(300);
await evalJs(cdp, `document.querySelector('button[data-filter="watchlist"]').click()`);
await waitFor(cdp, `document.querySelectorAll('#radar-list .radar-row').length === 1`);
await sleep(500);
await shot(cdp, OUT + '/watchlist.png', false);

cdp.close();
console.log('DONE — 3 screenshots.');
