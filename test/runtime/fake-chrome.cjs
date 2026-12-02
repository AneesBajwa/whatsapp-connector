#!/usr/bin/env node
'use strict';
/**
 * Stand-in for the bot's Chrome in tests: Chrome's debugging HTTP endpoints
 * (/json/version, /json/list, /json/close/<id>) on 127.0.0.1. Started like the
 * real one, with --user-data-dir=<dir> and --remote-debugging-port=<port> on
 * its command line, so the runtime's ownership check sees the same thing.
 *   --launch   start a detached server with the same arguments and exit (a launcher, like `open -gna`)
 *   --browser  the Browser string to report (default Chrome/158.0.0.0)
 * Tabs: FAKE_CHROME_TABS (JSON list of {id,url}); closes (the id) and new tabs ("new <method>")
 * are appended to FAKE_CHROME_LOG.
 */
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');

const arg = (name) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
if (process.argv.includes('--launch')) {
  const child = spawn(process.execPath, [__filename, ...process.argv.slice(2).filter((a) => a !== '--launch')], { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  process.exit(0);
}
const port = Number(arg('remote-debugging-port'));
let tabs = JSON.parse(process.env.FAKE_CHROME_TABS || '[{"id":"OWNER","url":"https://example.org/owner"}]').map((t) => ({ ...t, type: 'page' }));
const log = process.env.FAKE_CHROME_LOG;
let made = 0;
http.createServer((req, res) => {
  const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url === '/json/version') return send({ Browser: arg('browser') || 'Chrome/158.0.0.0', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` });
  if (req.url === '/json/list') return send(tabs);
  if (req.url.startsWith('/json/new')) { if (log) fs.appendFileSync(log, `new ${req.method}\n`); const t = { id: `T${++made}`, url: decodeURIComponent(req.url.split('?')[1] || 'about:blank'), type: 'page' }; tabs.push(t); return send(t); }
  const m = /^\/json\/close\/(.+)$/.exec(req.url);
  if (m) { tabs = tabs.filter((t) => t.id !== decodeURIComponent(m[1])); if (log) fs.appendFileSync(log, `${decodeURIComponent(m[1])}\n`); res.end('Target is closing'); return; }
  res.writeHead(404); res.end();
}).listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), Number(process.env.FAKE_CHROME_LIFETIME_MS || 60000)).unref();
