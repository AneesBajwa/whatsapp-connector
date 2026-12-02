'use strict';
/**
 * Live view (liveView.enabled, chrome mode): while a browser run works, a
 * private link shows its tab, refreshed every couple of seconds. Frames are taken
 * over the debugging port with Page.captureScreenshot on the run's own tab
 * (the last one browser-targets.json lists), which works on a background tab
 * and does not disturb the run. The first input of a hand-over brings the
 * run's tab to the front (Page.bringToFront), so a tab that is not the
 * active one is not throttled while a person drives it.
 *
 * Hand-over (remote control): only while the run has asked for it. A run that
 * meets a check it cannot pass (a CAPTCHA) calls `bot-tool handover`, which
 * writes handover.json { state: "open", reason } in its job folder and waits.
 * While that is open, the page turns into a remote control for the run's own
 * tab: pointer down/move/up (taps, drags, sliders), typed text, a few keys and
 * scrolling, sent as CDP Input events, never anything else; "Done" closes it
 * and hands the tab back. Only behind tailscale serve (https, where Tailscale
 * names the viewer), and only for the Mac owner's own Tailscale login: with no
 * owner login known, or on a plain-http link, input is refused. Also refused
 * at any other time and from another origin. Typed text is never logged or
 * stored.
 *
 * Reach: the server listens only on this Mac's Tailscale address (100.x, from
 * `tailscale ip -4`), so only devices on the owner's tailnet can open it; no
 * Tailscale, no live view. Each run gets a random token, and the link stops
 * working when the run ends. Never the debugging port itself, never the
 * agent-browser dashboard (it shows every session on this Mac).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

// A body without a type (and nosniff) is a download on Chrome for iOS: probed live.
const TEXT = { 'Content-Type': 'text/plain; charset=utf-8' };
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const KEYS = { Enter: 13, Tab: 9, Backspace: 8, Escape: 27 };
const ACTIONS = new Set(['down', 'move', 'up', 'wheel', 'text', 'key', 'done']);

/** A CDP connection kept open (the hand-over sends many events): { ready, send(method, params), close() }. */
function cdpSession(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const p = pending.get(m.id); if (p) { pending.delete(m.id); p(m.result || null); } };
  const ready = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('cdp: could not connect')); });
  ws.onclose = () => { for (const p of pending.values()) p(null); pending.clear(); };
  return {
    ready,
    send: (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); try { ws.send(JSON.stringify({ id: i, method, params })); } catch { pending.delete(i); resolve(null); } }),
    close: () => { try { ws.close(); } catch { /* closed */ } },
  };
}

/**
 * The default driver: one hand-over input on tab `id`. x, y are 0..1 of the frame; the frame is the CSS viewport
 * (taken at device scale, 2x here), so they are scaled by Page.getLayoutMetrics, not by image pixels.
 */
async function driveTab(chromePort, id, state, act) {
  if (!state.cdp) {
    let list = null;
    try { list = await (await fetch(`http://127.0.0.1:${chromePort}/json/list`, { signal: AbortSignal.timeout(2000) })).json(); } catch { return false; }
    const tab = Array.isArray(list) && list.find((x) => x.id === id && x.type === 'page');
    if (!tab || !tab.webSocketDebuggerUrl) return false;
    state.cdp = cdpSession(tab.webSocketDebuggerUrl);
    try { await state.cdp.ready; } catch { state.cdp = null; return false; }
    await state.cdp.send('Page.bringToFront'); // a tab that is not the active one may be throttled
  }
  const c = state.cdp;
  if (act.a === 'text') return !!(await c.send('Input.insertText', { text: act.text }));
  if (act.a === 'key') {
    const code = KEYS[act.key];
    const base = { key: act.key, code: act.key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
    await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (act.key === 'Enter') await c.send('Input.dispatchKeyEvent', { type: 'char', ...base, text: '\r' });
    return !!(await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }));
  }
  if (!state.vp || act.a === 'down' || act.a === 'wheel') {
    const m = await c.send('Page.getLayoutMetrics');
    const v = m && (m.cssVisualViewport || m.visualViewport);
    if (!v) return false;
    state.vp = { w: v.clientWidth, h: v.clientHeight };
  }
  const x = act.x * state.vp.w;
  const y = act.y * state.vp.h;
  if (act.a === 'wheel') return !!(await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: act.dy * state.vp.h }));
  const type = act.a === 'down' ? 'mousePressed' : act.a === 'up' ? 'mouseReleased' : 'mouseMoved';
  return !!(await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: act.a === 'up' ? 0 : 1, clickCount: 1, pointerType: 'mouse' }));
}

/** The Tailscale login of this Mac's user (who may drive a hand-over behind tailscale serve), or null. */
function tailscaleOwnerLogin() {
  for (const bin of TS_BINS) {
    try {
      const d = JSON.parse(execFileSync(bin, ['status', '--json'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
      const u = d.User && d.Self && d.User[String(d.Self.UserID)];
      return u && u.LoginName ? String(u.LoginName) : null;
    } catch { /* next */ }
  }
  return null;
}

function cdp(wsUrl, method, params = {}, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let ws;
    const done = (v) => { try { ws.close(); } catch { /* closed */ } resolve(v); };
    const timer = setTimeout(() => done(null), timeoutMs);
    try { ws = new WebSocket(wsUrl); } catch { clearTimeout(timer); resolve(null); return; }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) { clearTimeout(timer); done(m.result || null); } };
    ws.onerror = () => { clearTimeout(timer); done(null); };
  });
}

const TS_BINS = ['tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

function tailscaleIp() {
  for (const bin of TS_BINS) {
    try {
      const ip = execFileSync(bin, ['ip', '-4'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0].trim();
      if (/^100\.\d+\.\d+\.\d+$/.test(ip)) return ip;
    } catch { /* next */ }
  }
  return null;
}

/** This Mac's MagicDNS name (machine.tailnet.ts.net), or null. WhatsApp makes a tappable link of a name, not of a bare 100.x address. */
function tailscaleName() {
  for (const bin of ['tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    try {
      const d = JSON.parse(execFileSync(bin, ['status', '--json'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
      if (d.CurrentTailnet && d.CurrentTailnet.MagicDNSEnabled === false) return null;
      const name = String((d.Self && d.Self.DNSName) || '').replace(/\.$/, '');
      return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(name) ? name.toLowerCase() : null;
    } catch { /* next */ }
  }
  return null;
}

/** The name Tailscale can issue an HTTPS certificate for (CertDomains: HTTPS enabled on the tailnet), or null. */
function tailscaleCertName() {
  for (const bin of TS_BINS) {
    try {
      const d = JSON.parse(execFileSync(bin, ['status', '--json'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
      const n = Array.isArray(d.CertDomains) && d.CertDomains[0];
      return n && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(n) ? n.toLowerCase() : null;
    } catch { /* next */ }
  }
  return null;
}

/** `tailscale serve`: https on the tailnet at :port -> http://127.0.0.1:port (on), or that mapping removed (off). */
function tailscaleServe(port, on) {
  const args = on ? ['serve', '--bg', `--https=${port}`, `http://127.0.0.1:${port}`] : ['serve', `--https=${port}`, 'off'];
  for (const bin of TS_BINS) {
    try { execFileSync(bin, args, { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }); return { ok: true }; } catch (e) {
      if (e.code === 'ENOENT') continue;
      return { ok: false, why: String(e.stderr || e.message).trim().split('\n')[0].slice(0, 200) };
    }
  }
  return { ok: false, why: 'tailscale CLI not found' };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** who: what gets the page back on Done ("the bot", the assistant's name, "Claude"). */
const PAGE = (nonce, everyMs, who = 'the bot') => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Live view</title>
<style>body{margin:0;background:#111;color:#ddd;font:15px -apple-system,system-ui,sans-serif}img{display:block;width:100%;height:auto;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
#s{padding:8px 12px}#c{display:none;padding:10px 12px;background:#1d2a1d;border-bottom:1px solid #2f4a2f}#c.on{display:block}
#r{margin:0 0 8px;line-height:1.35}#row{display:flex;gap:6px;margin:8px 0}#t{flex:1;min-width:0;font-size:16px;padding:8px;border-radius:8px;border:1px solid #555;background:#000;color:#fff}
button{font-size:15px;padding:8px 10px;border-radius:8px;border:1px solid #555;background:#2a2a2a;color:#eee}#done{width:100%;padding:12px;font-size:17px;font-weight:600;background:#1f7a3a;border-color:#2c9a4c;color:#fff}
img.ctl{touch-action:pinch-zoom;outline:3px solid #2c9a4c;outline-offset:-3px}</style></head>
<body><div id="s">Connecting…</div>
<div id="c"><p id="r"></p><p style="margin:0 0 6px;color:#f5c26b">Only for a CAPTCHA or an "are you human" check. Never type a password, a code or a card number here.</p><p style="margin:0 0 6px;color:#aaa">Tap or drag on the picture to click and slide; pinch with two fingers to zoom. Use the box to type.</p>
<div id="row"><input id="t" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Type here, then Send"><button id="send">Send</button></div>
<div id="row2" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px"><button data-k="Enter">Enter</button><button data-k="Tab">Tab</button><button data-k="Backspace">⌫</button><button data-w="-0.6">Scroll ▲</button><button data-w="0.6">Scroll ▼</button></div>
<button id="done">Done: hand back to ${esc(who)}</button></div>
<img id="f" alt="">
<script nonce="${nonce}">
const f=document.getElementById('f'),s=document.getElementById('s'),c=document.getElementById('c'),r=document.getElementById('r'),t=document.getElementById('t');
let url=null,ctl=false,timer=null,down=false,lastMove=0,busy=false;
const here=location.pathname;
async function post(o){try{const x=await fetch(here+'/input',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)});
if(x.status===409){setCtl(null);}else if(!x.ok){let m='';try{m=(await x.json()).error;}catch(_){}s.textContent='Not sent: '+(m||x.status);}return x.ok;}catch(e){s.textContent='Not sent: connection lost';return false;}}
function setCtl(reason){ctl=!!reason;c.classList.toggle('on',ctl);f.classList.toggle('ctl',ctl);if(reason)r.textContent='🖐 Your turn: '+reason;}
function norm(e){const b=f.getBoundingClientRect();return{x:Math.min(1,Math.max(0,(e.clientX-b.left)/b.width)),y:Math.min(1,Math.max(0,(e.clientY-b.top)/b.height))};}
async function tick(soon){clearTimeout(timer);if(busy){timer=setTimeout(tick,200);return;}busy=true;
try{const x=await fetch(here+'/frame.jpg?'+Date.now(),{cache:'no-store'});
if(x.status===410){s.textContent='This run has ended.';setCtl(null);busy=false;return;}
const h=x.headers.get('x-handover');setCtl(h?decodeURIComponent(h):null);
if(x.status===204){s.textContent='No page open yet…';}
else if(x.ok){const b=await x.blob();if(url)URL.revokeObjectURL(url);url=URL.createObjectURL(b);f.src=url;s.textContent=(ctl?'You have control · ':'Live · ')+new Date().toLocaleTimeString()+' · '+(x.headers.get('x-page')||'');}
}catch(e){s.textContent='Connection lost, retrying…';}busy=false;timer=setTimeout(tick,soon||(ctl?700:${everyMs}));}
f.addEventListener('pointerdown',async(e)=>{if(!ctl||!e.isPrimary)return;e.preventDefault();down=true;try{f.setPointerCapture(e.pointerId);}catch(_){}await post({a:'down',...norm(e)});});
f.addEventListener('pointermove',async(e)=>{if(!ctl||!down||!e.isPrimary)return;e.preventDefault();const n=Date.now();if(n-lastMove<40)return;lastMove=n;await post({a:'move',...norm(e)});});
async function up(e){if(!ctl||!down)return;down=false;e.preventDefault();await post({a:'up',...norm(e)});tick(150);}
f.addEventListener('pointerup',up);f.addEventListener('pointercancel',up);
f.addEventListener('contextmenu',(e)=>{if(ctl)e.preventDefault();});
document.getElementById('send').addEventListener('click',async()=>{if(!t.value)return;await post({a:'text',text:t.value});t.value='';tick(150);});
t.addEventListener('keydown',async(e)=>{if(e.key==='Enter'){e.preventDefault();document.getElementById('send').click();}});
for(const b of document.querySelectorAll('[data-k]'))b.addEventListener('click',async()=>{await post({a:'key',key:b.dataset.k});tick(150);});
for(const b of document.querySelectorAll('[data-w]'))b.addEventListener('click',async()=>{await post({a:'wheel',x:0.5,y:0.5,dy:parseFloat(b.dataset.w)});tick(150);});
document.getElementById('done').addEventListener('click',async()=>{await post({a:'done'});setCtl(null);s.textContent=${JSON.stringify(`Handed back to ${who}. Thanks!`).replace(/</g, '\\u003c')};tick(800);});
tick();
</script></body></html>`;

/**
 * @param {object} o
 * @param {object} o.settings  config.liveView: { enabled, port, intervalSeconds }
 * @param {number} o.chromePort
 * @param {string|null} o.host  listen address; default: the Tailscale IPv4 address
 */
/** One JPEG of tab `id` over the debugging port: { jpg, page } or null. */
async function captureTab(chromePort, id) {
  let list = null;
  try { list = await (await fetch(`http://127.0.0.1:${chromePort}/json/list`, { signal: AbortSignal.timeout(2000) })).json(); } catch { return null; }
  const tab = Array.isArray(list) && list.find((x) => x.id === id && x.type === 'page');
  if (!tab || !tab.webSocketDebuggerUrl) return null;
  const r = await cdp(tab.webSocketDebuggerUrl, 'Page.captureScreenshot', { format: 'jpeg', quality: 55 });
  if (!r || !r.data) return null;
  let page = '';
  try { const u = new URL(tab.url); page = `${u.host}${u.pathname === '/' ? '' : u.pathname}`.slice(0, 80); } catch { /* none */ }
  return { jpg: Buffer.from(r.data, 'base64'), page };
}

function createLiveView({ settings, chromePort, host = undefined, linkHost = undefined, log = () => {}, capture = captureTab, serve = tailscaleServe, certName = tailscaleCertName, drive = driveTab, ownerLogin = tailscaleOwnerLogin }) {
  const runs = new Map(); // token -> { dir, ended, last: { at, jpg, page } }
  const ended = new Set();
  let server = null;
  let base = null;
  let served = null; // the port `tailscale serve` maps for us, to remove at stop
  let owner = null; // behind tailscale serve: the only Tailscale login that may drive a hand-over
  const everyMs = Math.max(1, settings.intervalSeconds || 2) * 1000;

  const handoverOf = (run) => { const h = readJson(path.join(run.dir, 'handover.json'), null); return h && h.state === 'open' ? h : null; };
  const tabOf = (run) => { const ids = readJson(path.join(run.dir, 'browser-targets.json'), []); return ids[ids.length - 1] || null; };
  function endControl(run) { if (run.drv && run.drv.cdp) run.drv.cdp.close(); run.drv = null; }

  async function frame(run) {
    const t = Date.now();
    // In a hand-over a tap must show at once: a much shorter cache.
    if (run.last && t - run.last.at < (handoverOf(run) ? 150 : everyMs / 2)) return run.last;
    const id = tabOf(run);
    if (!id) return null;
    const c = await capture(chromePort, id);
    if (!c) return null;
    run.last = { at: t, ...c };
    return run.last;
  }

  function readBody(req, max) {
    return new Promise((resolve) => {
      let body = '';
      let over = false;
      req.on('data', (d) => { if (over) return; body += d; if (body.length > max) { over = true; resolve(null); } });
      req.on('end', () => { if (!over) resolve(body); });
      req.on('error', () => resolve(null));
    });
  }

  /** POST /v/<token>/input: one hand-over action. */
  async function input(req, res, headers, token) {
    const json = (code, o) => { res.writeHead(code, { ...headers, 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const run = runs.get(token);
    if (!run) return json(ended.has(token) ? 410 : 404, { error: 'no such run' });
    let origin = null;
    try { origin = new URL(String(req.headers.origin || '')).origin; } catch { /* none */ }
    if (!base || origin !== new URL(base).origin) return json(403, { error: 'wrong origin' });
    if (!/^application\/json\b/.test(String(req.headers['content-type'] || ''))) return json(415, { error: 'json only' });
    // Fail closed: input only behind tailscale serve (which names the viewer) and only from the owner's login.
    if (!owner || req.headers['tailscale-user-login'] !== owner) return json(403, { error: 'only the Mac owner\'s Tailscale login may take control (over the https link)' });
    const body = await readBody(req, 4096);
    let act = null;
    try { act = JSON.parse(body); } catch { /* bad */ }
    const num01 = (v) => typeof v === 'number' && v >= 0 && v <= 1;
    const ok = act && ACTIONS.has(act.a)
      && (!['down', 'move', 'up', 'wheel'].includes(act.a) || (num01(act.x) && num01(act.y)))
      && (act.a !== 'wheel' || (typeof act.dy === 'number' && Math.abs(act.dy) <= 3))
      && (act.a !== 'text' || (typeof act.text === 'string' && act.text.length > 0 && act.text.length <= 500))
      && (act.a !== 'key' || Object.prototype.hasOwnProperty.call(KEYS, act.key));
    if (!ok) return json(400, { error: 'not an action' });
    const h = handoverOf(run);
    if (!h) return json(409, { error: `${settings.who || 'the bot'} has not asked for help` });
    if (act.a === 'done') {
      fs.writeFileSync(path.join(run.dir, 'handover.json'), JSON.stringify({ ...h, state: 'done', doneAt: new Date().toISOString() }), { mode: 0o600 });
      endControl(run);
      run.last = null;
      log('live view: hand-over done');
      return json(200, { ok: true });
    }
    if (!run.drv) { run.drv = {}; log('live view: the owner took control'); } // once per hand-over; never what they type
    const id = tabOf(run);
    const done = id ? await drive(chromePort, id, run.drv, act).catch(() => false) : false;
    run.last = null;
    return json(done ? 200 : 502, done ? { ok: true } : { error: 'the tab did not take it' });
  }

  async function handle(req, res) {
    const headers = { 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
    const pm = req.method === 'POST' && /^\/v\/([0-9a-f]{32})\/input$/.exec(req.url || '');
    if (pm) { await input(req, res, headers, pm[1]); return; }
    const m = req.method === 'GET' && /^\/v\/([0-9a-f]{32})(\/frame\.jpg)?(\?.*)?$/.exec(req.url || '');
    // A visible body on 404: a blank page would look the same as a connection that never arrived.
    if (!m) { res.writeHead(404, { ...headers, ...TEXT }); res.end('Live view: nothing here.'); return; }
    const run = runs.get(m[1]);
    if (!run) { res.writeHead(ended.has(m[1]) ? 410 : 404, { ...headers, ...TEXT }); res.end(ended.has(m[1]) ? 'This run has ended.' : 'Live view: nothing here.'); return; }
    if (!m[2]) {
      log(`live view: page opened from ${String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim()}`);
      const nonce = crypto.randomBytes(12).toString('base64');
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `default-src 'none'; img-src blob:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'` });
      res.end(PAGE(nonce, everyMs, settings.who || 'the bot'));
      return;
    }
    const f = await frame(run).catch(() => null);
    if (!f) { res.writeHead(204, headers); res.end(); return; }
    const h = handoverOf(run);
    if (!h && run.drv) endControl(run); // closed by the bot (cancelled, timed out)
    res.writeHead(200, { ...headers, 'Content-Type': 'image/jpeg', 'X-Page': encodeURIComponent(f.page).replace(/%2F/g, '/'), ...(h ? { 'X-Handover': encodeURIComponent(String(h.reason || 'the bot needs you').slice(0, 200)) } : {}) });
    res.end(f.jpg);
  }

  return {
    /** Start listening. Returns { ok, url|why }. */
    start() {
      if (!settings.enabled) return Promise.resolve({ ok: false, why: 'liveView is off' });
      const addr = host === undefined ? tailscaleIp() : host;
      // Links use the MagicDNS name when there is one (it resolves to the same 100.x address on the tailnet).
      // How the link names this Mac. WhatsApp makes a tappable link only of a name, not of a bare 100.x address.
      //   sslip     100-x-y-z.sslip.io: public DNS answers with the 100.x address (works whatever DNS the phone's browser
      //             uses; probed: Chrome on iOS could not resolve the MagicDNS name with Tailscale DNS on). Only the
      //             address goes to sslip.io; the token never leaves the tailnet. Reachable only on the tailnet.
      //   magicdns  machine.tailnet.ts.net: needs the viewing browser to use Tailscale DNS
      //   ip        the bare address (not tappable in WhatsApp)
      const how = settings.linkName || 'sslip';
      const name = linkHost !== undefined ? linkHost
        : host !== undefined ? null
          : how === 'magicdns' ? tailscaleName()
            : how === 'sslip' && /^100\.\d+\.\d+\.\d+$/.test(addr) ? `${addr.replace(/\./g, '-')}.sslip.io`
              : null;
      //   serve     (default) https://machine.tailnet.ts.net:<port> with a real certificate: `tailscale serve` takes the
      //             tailnet port and proxies to this server on 127.0.0.1. Chrome insists on https for names (probed: it
      //             never fell back to http on the sslip link). Needs HTTPS on the tailnet; the name then appears in
      //             public certificate-transparency logs (the owner agreed, 2026-12-02). Falls back to sslip without it.
      const cert = host === undefined && linkHost === undefined && how === 'serve' ? certName() : null;
      if (!addr && !cert) return Promise.resolve({ ok: false, why: 'no Tailscale address (is Tailscale running?)' });
      if (cert) {
        return new Promise((resolve) => {
          server = http.createServer((req, res) => { handle(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* sent */ } }); });
          server.on('error', (e) => { log(`live view: ${e.message}`); server = null; base = null; resolve({ ok: false, why: e.message }); });
          server.listen(settings.port, '127.0.0.1', () => {
            const r = serve(settings.port, true);
            if (!r.ok) { server.close(); server = null; resolve({ ok: false, why: `tailscale serve: ${r.why}` }); return; }
            served = settings.port;
            base = `https://${cert}:${settings.port}`;
            owner = ownerLogin();
            resolve({ ok: true, url: base });
          });
        });
      }
      return new Promise((resolve) => {
        server = http.createServer((req, res) => { handle(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* sent */ } }); });
        // Who reaches the port at all, apart from this Mac: a link that hangs on another device with no line here never left that device.
        server.on('connection', (sock) => { if (sock.remoteAddress !== addr) log(`live view: connection from ${sock.remoteAddress}`); });
        // A browser that tries https first sends a TLS hello (first byte 0x16) to this plain-http port; dropping the
        // connection at once lets it fall back to http instead of waiting.
        server.on('clientError', (e, sock) => {
          const tls = e.rawPacket && e.rawPacket[0] === 0x16;
          log(`live view: ${tls ? 'https attempt (TLS hello) on the http port' : `bad request (${e.code || e.message})`} from ${sock.remoteAddress}`);
          try { sock.destroy(); } catch { /* gone */ }
        });
        server.on('error', (e) => { log(`live view: ${e.message}`); server = null; base = null; resolve({ ok: false, why: e.message }); });
        server.listen(settings.port, addr, () => { base = `http://${name || addr}:${server.address().port}`; resolve({ ok: true, url: base }); });
      });
    },
    stop() {
      if (server) server.close();
      if (served !== null) { const r = serve(served, false); if (!r.ok) log(`live view: could not remove the tailscale serve mapping: ${r.why}`); }
      server = null; base = null; served = null;
    },
    /** A link for one run (its job folder), or null when the view is not up. */
    open(dir) {
      if (!base) return null;
      const token = crypto.randomBytes(16).toString('hex');
      runs.set(token, { dir, last: null });
      return { token, url: `${base}/v/${token}` };
    },
    /** The run ended: its link answers "ended" from now on. */
    close(token) {
      if (!token || !runs.has(token)) return;
      endControl(runs.get(token));
      runs.delete(token);
      ended.add(token);
      if (ended.size > 200) ended.delete(ended.values().next().value);
    },
    active: () => runs.size,
    ready: () => !!base,
    /** Whether a hand-over can work: the https link with a known owner login. */
    canControl: () => !!(base && served !== null && owner),
    port: () => (server && server.address() ? server.address().port : null),
  };
}

module.exports = { createLiveView, tailscaleIp, tailscaleName, tailscaleCertName, tailscaleOwnerLogin, driveTab };
