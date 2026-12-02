'use strict';
/**
 * Live view (liveView.enabled, chrome mode): while a browser run works, a
 * private link shows its tab, refreshed every couple of seconds. View only:
 * the server answers two GETs (the page and a JPEG of the run's tab) and
 * nothing else; it never clicks, types or switches tabs. Frames are taken
 * over the debugging port with Page.captureScreenshot on the run's own tab
 * (the last one browser-targets.json lists), which works on a background tab
 * and does not disturb the run.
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

const PAGE = (nonce, everyMs) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Live view</title>
<style>body{margin:0;background:#111;color:#ddd;font:14px -apple-system,system-ui,sans-serif}img{display:block;width:100%;height:auto}#s{padding:8px 12px}</style></head>
<body><div id="s">Connecting…</div><img id="f" alt="">
<script nonce="${nonce}">
const f=document.getElementById('f'),s=document.getElementById('s');let url=null;
async function tick(){try{const r=await fetch(location.pathname+'/frame.jpg?'+Date.now(),{cache:'no-store'});
if(r.status===410){s.textContent='This run has ended.';return;}
if(r.status===204){s.textContent='No page open yet…';}
else if(r.ok){const b=await r.blob();if(url)URL.revokeObjectURL(url);url=URL.createObjectURL(b);f.src=url;s.textContent='Live · '+new Date().toLocaleTimeString()+' · '+(r.headers.get('x-page')||'');}
}catch(e){s.textContent='Connection lost, retrying…';}setTimeout(tick,${everyMs});}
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

function createLiveView({ settings, chromePort, host = undefined, linkHost = undefined, log = () => {}, capture = captureTab, serve = tailscaleServe, certName = tailscaleCertName }) {
  const runs = new Map(); // token -> { dir, ended, last: { at, jpg, page } }
  const ended = new Set();
  let server = null;
  let base = null;
  let served = null; // the port `tailscale serve` maps for us, to remove at stop
  const everyMs = Math.max(1, settings.intervalSeconds || 2) * 1000;

  async function frame(run) {
    const t = Date.now();
    if (run.last && t - run.last.at < everyMs / 2) return run.last;
    const ids = readJson(path.join(run.dir, 'browser-targets.json'), []);
    const id = ids[ids.length - 1];
    if (!id) return null;
    const c = await capture(chromePort, id);
    if (!c) return null;
    run.last = { at: t, ...c };
    return run.last;
  }

  async function handle(req, res) {
    const headers = { 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
    const m = req.method === 'GET' && /^\/v\/([0-9a-f]{32})(\/frame\.jpg)?(\?.*)?$/.exec(req.url || '');
    // A visible body on 404: a blank page would look the same as a connection that never arrived.
    if (!m) { res.writeHead(404, { ...headers, ...TEXT }); res.end('Live view: nothing here.'); return; }
    const run = runs.get(m[1]);
    if (!run) { res.writeHead(ended.has(m[1]) ? 410 : 404, { ...headers, ...TEXT }); res.end(ended.has(m[1]) ? 'This run has ended.' : 'Live view: nothing here.'); return; }
    if (!m[2]) {
      log(`live view: page opened from ${String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim()}`);
      const nonce = crypto.randomBytes(12).toString('base64');
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `default-src 'none'; img-src blob:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'` });
      res.end(PAGE(nonce, everyMs));
      return;
    }
    const f = await frame(run).catch(() => null);
    if (!f) { res.writeHead(204, headers); res.end(); return; }
    res.writeHead(200, { ...headers, 'Content-Type': 'image/jpeg', 'X-Page': encodeURIComponent(f.page).replace(/%2F/g, '/') });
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
      runs.delete(token);
      ended.add(token);
      if (ended.size > 200) ended.delete(ended.values().next().value);
    },
    active: () => runs.size,
  };
}

module.exports = { createLiveView, tailscaleIp, tailscaleName, tailscaleCertName };
