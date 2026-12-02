'use strict';
/**
 * Live view (runtime/lib/liveview.cjs): a view-only page per browser run, on a
 * token link that ends with the run. Here on 127.0.0.1 with a stub capture
 * (the real one is Page.captureScreenshot over the debugging port).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLiveView } = require('../../runtime/lib/liveview.cjs');
const { createProgress } = require('../../runtime/lib/progress.cjs');

test('live view: the page and frames of the run\'s own tab, nothing else; the link ends with the run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lv-'));
  const asked = [];
  const lv = createLiveView({ settings: { enabled: true, port: 0, intervalSeconds: 2 }, chromePort: 9, host: '127.0.0.1', capture: async (port, id) => { asked.push(id); return { jpg: Buffer.from('JPEGDATA'), page: 'example.com/a' }; } });
  try {
    const s = await lv.start();
    assert.ok(s.ok, s.why);
    const v = lv.open(dir);
    assert.match(v.url, /^http:\/\/127\.0\.0\.1:\d+\/v\/[0-9a-f]{32}$/);
    const page = await fetch(v.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*script-src 'nonce-/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.match(await page.text(), /frame\.jpg/);
    assert.equal((await fetch(`${v.url}/frame.jpg`)).status, 204, 'no tab yet');
    fs.writeFileSync(path.join(dir, 'browser-targets.json'), JSON.stringify(['T1', 'T2']));
    const f = await fetch(`${v.url}/frame.jpg?1`);
    assert.equal(f.status, 200);
    assert.equal(f.headers.get('content-type'), 'image/jpeg');
    assert.equal(Buffer.from(await f.arrayBuffer()).toString(), 'JPEGDATA');
    assert.deepEqual(asked, ['T2'], 'the run\'s latest tab');
    assert.equal((await fetch(`${v.url}/frame.jpg?2`)).status, 200);
    assert.equal(asked.length, 1, 'frames are cached for half the interval');
    const base = v.url.replace(/\/v\/.*/, '');
    assert.equal((await fetch(`${base}/v/${'0'.repeat(32)}`)).status, 404, 'unknown token');
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(v.url, { method: 'POST' })).status, 404, 'GET only');
    lv.close(v.token);
    assert.equal((await fetch(v.url)).status, 410);
    assert.equal((await fetch(`${v.url}/frame.jpg`)).status, 410);
  } finally { lv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('live view: off, or no address to listen on, means no link', async () => {
  const off = createLiveView({ settings: { enabled: false, port: 0, intervalSeconds: 2 }, chromePort: 9, host: '127.0.0.1' });
  assert.deepEqual(await off.start(), { ok: false, why: 'liveView is off' });
  assert.equal(off.open('/tmp'), null);
  const none = createLiveView({ settings: { enabled: true, port: 0, intervalSeconds: 2 }, chromePort: 9, host: null });
  assert.equal((await none.start()).ok, false);
  assert.equal(none.open('/tmp'), null);
});

test('progress: the status line carries the live link while the run works; the final line drops it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvp-'));
  const sent = [];
  let t = 0;
  const cli = async (args) => { sent.push(args); return { code: 0, json: { id: 'S1' } }; };
  const pr = createProgress({ job: { chat: '1@s.whatsapp.net', promptId: 'P1' }, dir, settings: { firstAfterSeconds: 0, intervalSeconds: 5 }, cli, now: () => t, view: 'http://100.1.2.3:9355/v/abc' });
  try {
    pr.note('Opening example.com');
    pr.start();
    await new Promise((r) => setTimeout(r, 1700));
    t = 65000;
    await pr.stop();
    const texts = sent.map((a) => a[a.indexOf('--text') + 1]);
    assert.match(texts[0], /• Opening example\.com\n\n👁 Watch live:\nhttp:\/\/100\.1\.2\.3:9355\/v\/abc$/);
    assert.doesNotMatch(texts.at(-1), /Watch live/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('progress: with a live view the first status line (with the link) goes out at once, not after firstAfterSeconds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvp-'));
  const sent = [];
  const cli = async (args) => { sent.push(args); return { code: 0, json: { id: 'S1' } }; };
  const pr = createProgress({ job: { chat: '1@s.whatsapp.net', promptId: 'P1' }, dir, settings: { firstAfterSeconds: 600, intervalSeconds: 5 }, cli, now: () => 0, view: 'http://100.1.2.3:9355/v/abc' });
  try {
    pr.start();
    await new Promise((r) => setTimeout(r, 1700));
    assert.match(sent[0][sent[0].indexOf('--text') + 1], /Watch live:\nhttp:\/\/100\.1\.2\.3:9355\/v\/abc/);
  } finally { await pr.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test('progress: the live link is sent once per task: status lines after a screenshot leave it out, and its message says ended at the end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvp-'));
  fs.mkdirSync(path.join(dir, 'shots'));
  const sent = [];
  let n = 0;
  let t = 0;
  const cli = async (args) => { sent.push(args); n += 1; return { code: 0, json: { id: `M${n}` } }; };
  const view = 'http://100-1-2-3.sslip.io:9355/v/abc';
  const pr = createProgress({ job: { chat: '1@s.whatsapp.net', promptId: 'P1' }, dir, settings: { firstAfterSeconds: 0, intervalSeconds: 1 }, cli, now: () => t, shots: true, view });
  const shot = (i) => { fs.writeFileSync(path.join(dir, 'shots', `${i}.png`), 'PNG'); fs.appendFileSync(path.join(dir, 'progress.jsonl'), `${JSON.stringify({ type: 'shot', file: `shots/${i}.png`, url: `https://example.com/${i}` })}\n`); };
  try {
    pr.note('Opening example.com');
    pr.start();
    await new Promise((r) => setTimeout(r, 1700)); // first status line, with the link
    for (const i of [1, 2]) { shot(i); t += 5000; pr.note(`Step ${i}`); await new Promise((r) => setTimeout(r, 1700)); }
    t += 5000;
    await pr.stop();
    const news = sent.filter((a) => a.includes('--text') && !a.includes('--edit')).map((a) => a[a.indexOf('--text') + 1]);
    assert.ok(news.length >= 2, 'a new status line after the screenshot');
    assert.equal(news.filter((x) => x.includes(view)).length, 1, 'the link is in one message only');
    const edits = sent.filter((a) => a.includes('--edit'));
    const linkMsg = edits.find((a) => a[a.indexOf('--edit') + 1] === 'M1' && /Live view ended/.test(a[a.indexOf('--text') + 1]));
    assert.ok(linkMsg, 'the link message is marked ended');
    assert.ok(!sent.slice(1).some((a) => a.includes('--text') && a[a.indexOf('--text') + 1].includes(view) && a[a.indexOf('--edit') + 1] !== 'M1'), 'no other message ever carries it');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('live view: serve mode listens on 127.0.0.1, maps the tailnet port with tailscale serve, links https on the cert name, unmaps at stop', async () => {
  const calls = [];
  const lv = createLiveView({ settings: { enabled: true, port: 0, intervalSeconds: 2, linkName: 'serve' }, chromePort: 1, certName: () => 'mac.tail1.ts.net', serve: (port, on) => { calls.push([port, on]); return { ok: true }; } });
  const r = await lv.start();
  try {
    assert.equal(r.ok, true);
    assert.equal(r.url, 'https://mac.tail1.ts.net:0');
    assert.deepEqual(calls, [[0, true]]);
    assert.match(lv.open('/tmp').url, /^https:\/\/mac\.tail1\.ts\.net:0\/v\/[0-9a-f]{32}$/);
  } finally { lv.stop(); }
  assert.deepEqual(calls, [[0, true], [0, false]]);
  const failing = createLiveView({ settings: { enabled: true, port: 0, intervalSeconds: 2, linkName: 'serve' }, chromePort: 1, certName: () => 'mac.tail1.ts.net', serve: () => ({ ok: false, why: 'HTTPS disabled' }) });
  const f = await failing.start();
  assert.equal(f.ok, false);
  assert.match(f.why, /tailscale serve: HTTPS disabled/);
  assert.equal(failing.open('/tmp'), null);
});
