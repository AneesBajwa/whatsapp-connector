'use strict';
/**
 * Phase 5: the browser proxy. agent-browser's tools take launcher arguments
 * (--executable-path ran /bin/sh in a probe), file:// URLs and screenshot
 * paths anywhere; the proxy lets through only safe tools and arguments.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { checkCall, filterTools } = require('../../runtime/bin/browser-mcp.cjs');

const PROXY = path.resolve(__dirname, '..', '..', 'runtime', 'bin', 'browser-mcp.cjs');
const JOB = fs.realpathSync(os.tmpdir());

test('proxy: launcher arguments, other sessions, eval and unknown tools are refused', () => {
  const c = { n: 0 };
  const call = (name, args) => checkCall({ name, arguments: args }, JOB, c);
  assert.match(call('agent_browser_open', { url: 'about:blank', extraArgs: ['--executable-path', '/bin/sh'] }), /"extraArgs" is not allowed/);
  assert.match(call('agent_browser_open', { url: 'https://a.com', session: 'default' }), /"session" is not allowed/);
  assert.match(call('agent_browser_click', { selector: '#a', namespace: 'x' }), /"namespace" is not allowed/);
  assert.match(call('agent_browser_eval', { script: '1' }), /not available/);
  assert.match(call('agent_browser_tools_profiles', {}), /not available/);
  assert.match(call('agent_browser_close', { all: true }), /"all" is not allowed/);
  assert.equal(call('agent_browser_click', { selector: '@e3', timeoutMs: 5000 }), null);
});

test('proxy: only http(s) addresses open; file:// and others are refused', () => {
  const c = { n: 0 };
  for (const url of ['file:///etc/hosts', 'FILE:///x', 'chrome://settings', 'javascript:alert(1)', 'view-source:https://a.com', 'data:text/html,hi']) {
    assert.match(checkCall({ name: 'agent_browser_open', arguments: { url } }, JOB, c), /only http\(s\)/, url);
  }
  assert.match(checkCall({ name: 'agent_browser_tab_new', arguments: { url: 'file:///etc/hosts' } }, JOB, c), /only http\(s\)/);
  assert.match(checkCall({ name: 'agent_browser_read', arguments: { url: 'file:///etc/hosts' } }, JOB, c), /only http\(s\)/);
  assert.equal(checkCall({ name: 'agent_browser_open', arguments: { url: 'https://example.com/a?b=1' } }, JOB, c), null);
});

test('proxy: screenshots are saved in the job folder only', () => {
  const c = { n: 0 };
  const p1 = { name: 'agent_browser_screenshot', arguments: {} };
  assert.equal(checkCall(p1, JOB, c), null);
  assert.equal(p1.arguments.path, path.join(JOB, 'screenshot-1.png'));
  const p2 = { name: 'agent_browser_screenshot', arguments: { path: 'shot.png' } };
  assert.equal(checkCall(p2, JOB, c), null);
  assert.equal(p2.arguments.path, path.join(JOB, 'shot.png'));
  assert.match(checkCall({ name: 'agent_browser_screenshot', arguments: { path: '/etc/x.png' } }, JOB, c), /working folder/);
  assert.match(checkCall({ name: 'agent_browser_screenshot', arguments: { path: '../x.png' } }, JOB, c), /working folder/);
  assert.match(checkCall({ name: 'agent_browser_screenshot', arguments: { screenshotDir: '/tmp' } }, JOB, c), /"screenshotDir" is not allowed/);
});

test('proxy: the tool list shows only allowed tools and arguments', () => {
  const out = filterTools({ tools: [
    { name: 'agent_browser_open', inputSchema: { type: 'object', properties: { url: {}, extraArgs: {}, session: {}, timeoutMs: {} }, required: ['url'] } },
    { name: 'agent_browser_eval', inputSchema: { type: 'object', properties: { script: {} } } },
  ] });
  assert.deepEqual(out.tools.map((t) => t.name), ['agent_browser_open']);
  assert.deepEqual(Object.keys(out.tools[0].inputSchema.properties), ['url', 'timeoutMs']);
  assert.equal(out.tools[0].inputSchema.additionalProperties, false);
});

test('proxy: end to end over stdio, a refused call never reaches the browser', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-'));
  const log = path.join(dir, 'server.log');
  const fake = path.join(dir, 'fake-server.cjs');
  fs.writeFileSync(fake, `
    const fs = require('fs'); let buf = '';
    process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(m) + '\\n');
      if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'agent_browser_open', inputSchema: { type: 'object', properties: { url: {}, extraArgs: {} } } }, { name: 'agent_browser_eval', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
      else if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ok' }] } }) + '\\n');
    } });`);
  const child = spawn(process.execPath, [PROXY], { env: { ...process.env, BOT_JOB_DIR: dir, BOT_BROWSER_COMMAND: JSON.stringify([process.execPath, fake]) }, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = new Map();
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); replies.set(m.id, m); } });
  const ask = (id, method, params) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); };
  ask(1, 'tools/list', {});
  ask(2, 'tools/call', { name: 'agent_browser_open', arguments: { url: 'file:///etc/hosts' } });
  ask(3, 'tools/call', { name: 'agent_browser_open', arguments: { url: 'https://example.com' } });
  const until = Date.now() + 5000;
  while (replies.size < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  child.kill();
  assert.deepEqual(replies.get(1).result.tools.map((t) => [t.name, Object.keys(t.inputSchema.properties)]), [['agent_browser_open', ['url']]]);
  assert.equal(replies.get(2).result.isError, true);
  assert.match(replies.get(2).result.content[0].text, /only http\(s\)/);
  assert.equal(replies.get(3).result.content[0].text, 'ok');
  const seen = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(seen.map((m) => m.id), [1, 3], 'the refused call was never forwarded');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('browser proxy: this machine and the local network are refused; public sites are not', () => {
  const { okUrl } = require('../../runtime/bin/browser-mcp.cjs');
  for (const u of ['http://localhost:3000', 'http://127.0.0.1', 'http://10.0.0.5/admin', 'http://192.168.1.1', 'http://172.20.0.1', 'http://169.254.169.254/latest/meta-data',
    'http://[::1]:8080', 'http://[fd00::1]/', 'http://nas/', 'http://printer.local', 'http://app.localhost', 'http://user:pw@example.com', 'http://0.0.0.0:9222', 'http://[::ffff:127.0.0.1]/']) {
    assert.equal(okUrl(u), false, u);
  }
  for (const u of ['https://example.com', 'https://www.example.com/path?q=1', 'http://8.8.8.8', 'about:blank', 'https://172.15.0.1']) assert.equal(okUrl(u), true, u);
});

test('proxy: once the runtime flags that the job read mail (control/mail.json), every browser call is refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-'));
  const ctl = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-ctl-'));
  const log = path.join(dir, 'server.log');
  const fake = path.join(dir, 'fake-server.cjs');
  fs.writeFileSync(fake, `
    const fs = require('fs'); let buf = '';
    process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(m) + '\\n');
      if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ok' }] } }) + '\\n');
    } });`);
  const child = spawn(process.execPath, [PROXY], { env: { ...process.env, BOT_JOB_DIR: dir, BOT_CONTROL_DIR: ctl, BOT_BROWSER_COMMAND: JSON.stringify([process.execPath, fake]) }, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = new Map();
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); replies.set(m.id, m); } });
  const ask = (id, method, params) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); };
  const wait = async (n) => { const until = Date.now() + 5000; while (replies.size < n && Date.now() < until) await new Promise((r) => setTimeout(r, 20)); };
  try {
    ask(1, 'tools/call', { name: 'agent_browser_open', arguments: { url: 'https://example.com' } });
    await wait(1);
    assert.equal(replies.get(1).result.content[0].text, 'ok', 'before: browsing works');
    fs.writeFileSync(path.join(ctl, 'mail.json'), '{}');
    ask(2, 'tools/call', { name: 'agent_browser_open', arguments: { url: 'https://example.com/?q=secret' } });
    ask(3, 'tools/call', { name: 'agent_browser_snapshot', arguments: {} });
    await wait(3);
    for (const id of [2, 3]) {
      assert.equal(replies.get(id).result.isError, true);
      assert.match(replies.get(id).result.content[0].text, /read the owner's mail or calendar, so the browser is off/);
    }
    const seen = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.method === 'tools/call');
    assert.deepEqual(seen.map((m) => m.id), [1], 'nothing after the flag reached the browser');
  } finally { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(ctl, { recursive: true, force: true }); }
});
