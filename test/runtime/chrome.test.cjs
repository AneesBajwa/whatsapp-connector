'use strict';
/**
 * Chrome mode: the bot's browser is a real, signed-in Chrome. Who gets it,
 * what the run is given, the proxy's additions, and runtime/lib/chrome.cjs
 * against a fake Chrome endpoint (test/runtime/fake-chrome.cjs). The real
 * Chrome is never started from tests.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { createRuntimeKit, drain, MIKE, SARA, GROUP } = require('./kit.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');
const { createChrome } = require('../../runtime/lib/chrome.cjs');
const { checkCall, filterTools, targetIds } = require('../../runtime/bin/browser-mcp.cjs');

const FAKE_CHROME = path.join(__dirname, 'fake-chrome.cjs');
const SARA_FROM = 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>';
const REPLY = { steps: [{ write: { 'a.txt': 'Done.' } }, { tool: ['reply', '--text-file', 'a.txt'] }] };
const CHROME = (over = {}) => ({ enabled: true, command: ['agent-browser', 'mcp'], mode: 'chrome', who: 'principal-dm', chrome: { port: 9399 }, ...over });
const flag = (argv, name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
const flagList = (argv, name) => { const i = argv.indexOf(name); if (i < 0) return []; const out = []; for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j++) out.push(argv[j]); return out; };

function fakeChromeApi(over = {}) {
  const calls = [];
  return {
    calls,
    ensure: async () => { calls.push(['ensure']); return over.ensure || { ok: true }; },
    pageTargets: async () => [{ id: 'OWNER', url: 'https://example.org/owner' }],
    cleanupRun: async (a) => { calls.push(['cleanup', a.session, fs.existsSync(path.join(a.jobDir, 'browser-before.json'))]); return { closed: [] }; },
  };
}

async function withKit(opts, fn) {
  const kit = createRuntimeKit(opts);
  try { await fn(kit); } finally { kit.cleanup(); }
}
function enqueue(kit, req) { wake({ root: kit.root, file: req.file, kind: 'question', now: kit.now() }); }
const byPrompt = (kit) => Object.fromEntries(kit.claudeCalls().map((c) => [JSON.parse(fs.readFileSync(path.join(c.jobDir, 'job.json'), 'utf8')).promptId, c]));
const instr = (c) => fs.readFileSync(flag(c.argv, '--append-system-prompt-file'), 'utf8');

test('chrome mode: a principal\'s own chat gets the signed-in Chrome in a fresh session; members and groups get no browser', () => withKit({ runtime: { browser: CHROME() }, script: { runs: [REPLY] } }, async (kit) => {
  const api = fakeChromeApi();
  const e = kit.engine({}, { chrome: api });
  enqueue(kit, kit.request({ chat: MIKE, id: 'C1', text: 'check https://example.com/order/123' }));
  enqueue(kit, kit.request({ chat: SARA, id: 'C2', text: 'check https://example.com/rates', from: SARA_FROM }));
  enqueue(kit, kit.request({ chat: GROUP, id: 'C3', text: '@agent look at https://example.com/site' }));
  kit.advance(10000);
  await drain(kit, e);
  const c = byPrompt(kit);

  assert.equal(flag(c.C1.argv, '--model'), 'sonnet');
  const mcp = JSON.parse(fs.readFileSync(flag(c.C1.argv, '--mcp-config'), 'utf8')).mcpServers.browser;
  assert.equal(mcp.env.BOT_BROWSER_CDP_PORT, '9399');
  assert.match(mcp.env.AGENT_BROWSER_SESSION, /^bot-[0-9a-f]{10}$/);
  assert.equal(mcp.env.AGENT_BROWSER_PROFILE, undefined, 'no agent-browser profile: the real Chrome holds the cookies');
  const allowed = flagList(c.C1.argv, '--allowedTools');
  assert.ok(allowed.includes('mcp__browser__agent_browser_open'));
  assert.ok(!allowed.includes('mcp__browser__agent_browser_tab_list'), 'tab tools hidden: the run stays on its own tab');
  assert.match(instr(c.C1), /owner's own Chrome, signed in to their accounts/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c.C1.jobDir, 'job.json'), 'utf8')).browser, { mode: 'chrome', session: mcp.env.AGENT_BROWSER_SESSION, port: 9399 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c.C1.jobDir, 'browser-before.json'), 'utf8')), [{ id: 'OWNER', url: 'https://example.org/owner' }]);
  assert.deepEqual(api.calls.filter((x) => x[0] === 'cleanup'), [['cleanup', mcp.env.AGENT_BROWSER_SESSION, true]], 'cleaned up after the run');

  for (const id of ['C2', 'C3']) {
    assert.equal(flag(c[id].argv, '--mcp-config'), null, `${id}: no browser`);
    assert.ok(!flagList(c[id].argv, '--allowedTools').some((t) => t.startsWith('mcp__')), `${id}: no browser tools`);
    assert.match(instr(c[id]), /You have no browser in this job \(the browser is only for the owner's own requests\)/);
    assert.doesNotMatch(instr(c[id]), /signed in/);
  }
  assert.equal(api.calls.filter((x) => x[0] === 'ensure').length, 1, 'Chrome only checked for the run that uses it');
}));

test('chrome mode: who "principals" lets a principal\'s group request browse; "everyone" lets members browse', () => withKit({ runtime: { browser: CHROME({ who: 'principals' }) }, script: { runs: [REPLY] } }, async (kit) => {
  const e = kit.engine({}, { chrome: fakeChromeApi() });
  enqueue(kit, kit.request({ chat: GROUP, id: 'G1', text: '@agent look at https://example.com/site' }));
  enqueue(kit, kit.request({ chat: SARA, id: 'G2', text: 'check https://example.com/rates', from: SARA_FROM }));
  kit.advance(10000);
  await drain(kit, e);
  const c = byPrompt(kit);
  assert.ok(flag(c.G1.argv, '--mcp-config'));
  assert.equal(flag(c.G2.argv, '--mcp-config'), null);

  const cfg = JSON.parse(fs.readFileSync(kit.p('runtime-config.json'), 'utf8'));
  cfg.browser.who = 'everyone';
  fs.writeFileSync(kit.p('runtime-config.json'), JSON.stringify(cfg));
  enqueue(kit, kit.request({ chat: SARA, id: 'G3', text: 'check https://example.com/rates2', from: SARA_FROM }));
  kit.advance(10000);
  await drain(kit, kit.engine({}, { chrome: fakeChromeApi() }));
  assert.ok(flag(byPrompt(kit).G3.argv, '--mcp-config'));
}));

test('chrome mode: when Chrome is not available the run still answers, without browser tools, and is told why', () => withKit({ runtime: { browser: CHROME() }, script: { runs: [REPLY] } }, async (kit) => {
  const api = fakeChromeApi({ ensure: { ok: false, why: 'port 9399 belongs to another program' } });
  const e = kit.engine({}, { chrome: api });
  enqueue(kit, kit.request({ chat: MIKE, id: 'N1', text: 'check https://example.com/x' }));
  kit.advance(10000);
  await drain(kit, e);
  const [c] = kit.claudeCalls();
  assert.equal(flag(c.argv, '--mcp-config'), null);
  assert.match(instr(c), /You have no browser in this job \(the browser is not available right now\)/);
  assert.equal(kit.runs().at(-1).outcome, 'answered');
  assert.equal(api.calls.filter((x) => x[0] === 'cleanup').length, 0);
}));

test('chrome mode: the browser is cleaned up after a run that times out; opus never WebFetches this machine', () => withKit({ runtime: { browser: CHROME(), runTimeoutSeconds: 1, maxAttempts: 1 }, script: { runs: [{ sleepMs: 4000 }] } }, async (kit) => {
  const api = fakeChromeApi();
  const e = kit.engine({}, { chrome: api });
  enqueue(kit, kit.request({ chat: MIKE, id: 'T1', text: 'think harder: check https://example.com/x' }));
  kit.advance(10000);
  await drain(kit, e);
  const [c] = kit.claudeCalls();
  assert.equal(flag(c.argv, '--model'), 'opus');
  assert.deepEqual(flagList(c.argv, '--disallowedTools'), ['WebFetch(domain:127.0.0.1)', 'WebFetch(domain:localhost)', 'WebFetch(domain:[::1])', 'WebFetch(domain:0.0.0.0)']);
  assert.equal(api.calls.filter((x) => x[0] === 'cleanup').length, 1, 'cleanup ran after the timeout kill');
}));

test('chrome mode: a routine gets the browser (it is the principal\'s own)', () => withKit({ runtime: { browser: CHROME() }, script: { runs: [REPLY] } }, async (kit) => {
  const { createQueue } = require('../../runtime/lib/queue.cjs');
  createQueue(kit.paths.queue).add({ key: 'routine__r1__1', kind: 'routine', chat: MIKE, promptId: null, routineId: 'r1', text: 'check the site', notifyTo: '+14165550123', principalName: 'Mike', tier: 'sonnet', receivedAt: kit.now(), hops: 0, attempts: 0 });
  await drain(kit, kit.engine({}, { chrome: fakeChromeApi() }));
  const [c] = kit.claudeCalls();
  assert.ok(flag(c.argv, '--mcp-config'));
}));

test('proxy, chrome mode: --cdp and --pin-tab are added to every call; the model still cannot pass extraArgs; tab tools are not offered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-px-'));
  try {
    const opts = { cdpPort: 9399 };
    const call = { name: 'agent_browser_open', arguments: { url: 'https://example.com' } };
    assert.equal(checkCall(call, dir, { n: 0 }, opts), null);
    assert.deepEqual(call.arguments.extraArgs, ['--cdp', '9399', '--pin-tab']);
    const shot = { name: 'agent_browser_screenshot', arguments: {} };
    assert.equal(checkCall(shot, dir, { n: 0 }, opts), null);
    assert.deepEqual(shot.arguments.extraArgs, ['--cdp', '9399', '--pin-tab']);
    assert.match(checkCall({ name: 'agent_browser_open', arguments: { url: 'https://example.com', extraArgs: ['--cdp', '9222'] } }, dir, { n: 0 }, opts), /"extraArgs" is not allowed/);
    assert.match(checkCall({ name: 'agent_browser_tab_list', arguments: {} }, dir, { n: 0 }, opts), /not available/);
    assert.match(checkCall({ name: 'agent_browser_click', arguments: { selector: 'a', newTab: true } }, dir, { n: 0 }, opts), /"newTab" is not allowed/);
    assert.equal(checkCall({ name: 'agent_browser_tab_list', arguments: {} }, dir, { n: 0 }), null, 'isolated mode keeps the tab tools');
    const listed = filterTools({ tools: [{ name: 'agent_browser_tab_new', inputSchema: {} }, { name: 'agent_browser_click', inputSchema: { properties: { selector: {}, newTab: {} } } }] }, opts);
    assert.deepEqual(listed.tools.map((t) => [t.name, Object.keys(t.inputSchema.properties)]), [['agent_browser_click', ['selector']]]);
    assert.deepEqual(targetIds({ structuredContent: { response: { data: { targetId: 'AF34' } } } }), ['AF34']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- runtime/lib/chrome.cjs

function freePort() {
  return new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
}
const waitUp = async (port) => { for (let i = 0; i < 40; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); return; } catch { await new Promise((r) => setTimeout(r, 100)); } } throw new Error('fake chrome did not start'); };

async function withFake(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-chrome-'));
  const procs = [];
  const start = async (args, env = {}) => {
    const p = spawn(process.execPath, [FAKE_CHROME, ...args], { stdio: 'ignore', env: { ...process.env, ...env } });
    procs.push(p);
    return p;
  };
  try { await fn({ root, start }); } finally {
    for (const p of procs) p.kill();
    spawn('pkill', ['-f', `user-data-dir=${fs.realpathSync(root)}`]);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('chrome.cjs: ensure() starts the bot\'s Chrome with its own profile folder and attaches only to that', () => withFake(async ({ root, start }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  const chrome = createChrome({ port, userDataDir: dir, launch: [process.execPath, FAKE_CHROME, '--launch', '--user-data-dir={userDataDir}', '--remote-debugging-port={port}'] });
  assert.deepEqual(await chrome.status(), { up: false, ours: false, real: false, why: `nothing answers on 127.0.0.1:${port}` });
  const r = await chrome.ensure({ waitMs: 5000 });
  assert.deepEqual(r, { ok: true, why: null });
  assert.equal(fs.realpathSync(dir), chrome.dir(), 'compared by real path (/var vs /private/var)');

  const other = await freePort();
  await start([`--user-data-dir=${path.join(root, 'someone-else')}`, `--remote-debugging-port=${other}`]);
  await waitUp(other);
  const theirs = createChrome({ port: other, userDataDir: dir, launch: ['false'] });
  const t = await theirs.ensure();
  assert.equal(t.ok, false);
  assert.match(t.why, /belongs to another program/);
}));

test('chrome.cjs: headless Chrome is not accepted; the default launcher never runs under node --test', () => withFake(async ({ root, start }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  fs.mkdirSync(dir);
  await start([`--user-data-dir=${fs.realpathSync(dir)}`, `--remote-debugging-port=${port}`, '--browser=HeadlessChrome/158.0.0.0']);
  await waitUp(port);
  const h = await createChrome({ port, userDataDir: dir }).ensure();
  assert.equal(h.ok, false);
  assert.match(h.why, /HeadlessChrome/);
  const down = await freePort();
  const d = await createChrome({ port: down, userDataDir: dir }).ensure();
  assert.deepEqual(d, { ok: false, why: 'refusing to start the real Chrome under node --test' });
}));

test('chrome.cjs: cleanupRun closes the tabs the run drove and leaves the owner\'s tabs', () => withFake(async ({ root, start }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  fs.mkdirSync(dir);
  const closes = path.join(root, 'closes.log');
  await start([`--user-data-dir=${fs.realpathSync(dir)}`, `--remote-debugging-port=${port}`], {
    FAKE_CHROME_TABS: JSON.stringify([{ id: 'OWNER', url: 'https://example.org/owner' }, { id: 'RUN1', url: 'https://example.com/a' }, { id: 'LATER', url: 'https://example.org/later' }]),
    FAKE_CHROME_LOG: closes,
  });
  await waitUp(port);
  const job = path.join(root, 'job');
  fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, 'browser-targets.json'), JSON.stringify(['RUN1', 'GONE']));
  const chrome = createChrome({ port, userDataDir: dir, browserCommand: [process.execPath, '-e', 'process.exit(0)', 'mcp'] });
  const r = await chrome.cleanupRun({ jobDir: job, session: 'bot-0123456789' });
  assert.deepEqual(r.closed, ['RUN1']);
  assert.deepEqual((await chrome.pageTargets()).map((t) => t.id), ['OWNER', 'LATER']);
  assert.equal(fs.readFileSync(closes, 'utf8'), 'RUN1\n');
}));

// ---------------------------------------------------------------- bot-tool recording

const { run: botTool } = require('../../runtime/bin/bot-tool.cjs');
const FAKE_AB = path.join(__dirname, 'fake-agent-browser.cjs');
const hasFfmpeg = require('child_process').spawnSync('ffmpeg', ['-version']).status === 0;

test('bot-tool recording: start/stop on the job\'s own Chrome session, an mp4 WhatsApp plays; refused without the browser', { skip: !hasFfmpeg && 'needs ffmpeg' }, () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-rec-')));
  try {
    const abLog = path.join(dir, 'ab.log');
    const job = { chat: '14165550123@s.whatsapp.net', promptId: 'P1', kind: 'prompt', root: dir, connectorCommand: ['false'] };
    const env = { ...process.env, BOT_JOB_DIR: dir, FAKE_AB_LOG: abLog };
    fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(job));
    assert.match(botTool(['recording', 'start'], env).err, /only in a job that has the browser/);

    fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ ...job, browser: { mode: 'chrome', session: 'bot-0123456789', port: 9399 }, browserCommand: [process.execPath, FAKE_AB, 'mcp'] }));
    assert.equal(botTool(['recording', 'stop'], env).err, 'bot-tool recording: no recording in progress');
    const s = botTool(['recording', 'start'], env);
    assert.equal(s.exit, 0, s.err);
    assert.match(botTool(['recording', 'start'], env).err, /already recording/);
    const t = botTool(['recording', 'stop'], env);
    assert.equal(t.exit, 0, t.err);
    assert.equal(t.out.file, 'recording.mp4');
    const probe = require('child_process').spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,pix_fmt', '-of', 'csv=p=0', path.join(dir, 'recording.mp4')], { encoding: 'utf8' });
    assert.equal(probe.stdout.trim(), 'h264,1280,yuv420p');
    const calls = fs.readFileSync(abLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(calls.map((c) => [c.session, c.argv.slice(0, 5)]), [
      ['bot-0123456789', ['--cdp', '9399', '--pin-tab', 'record', 'start']],
      ['bot-0123456789', ['--cdp', '9399', '--pin-tab', 'record', 'stop']],
    ]);
    assert.equal(calls[0].argv[5], path.join(dir, 'recording.webm'), 'recorded inside the job folder');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'recording.json'), 'utf8')).stopped, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('chrome.cjs: cleanupRun also closes an about:blank that appeared during the run (agent-browser\'s first attach), not one that was there before', () => withFake(async ({ root, start }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  fs.mkdirSync(dir);
  await start([`--user-data-dir=${fs.realpathSync(dir)}`, `--remote-debugging-port=${port}`], {
    FAKE_CHROME_TABS: JSON.stringify([{ id: 'NEWTAB', url: 'chrome://newtab/' }, { id: 'OLDBLANK', url: 'about:blank' }, { id: 'RUNBLANK', url: 'about:blank' }, { id: 'OWNERNEW', url: 'https://example.org/' }]),
  });
  await waitUp(port);
  const job = path.join(root, 'job');
  fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, 'browser-before.json'), JSON.stringify([{ id: 'NEWTAB', url: 'chrome://newtab/' }, { id: 'OLDBLANK', url: 'about:blank' }]));
  const chrome = createChrome({ port, userDataDir: dir, browserCommand: [process.execPath, '-e', 'process.exit(0)', 'mcp'] });
  const r = await chrome.cleanupRun({ jobDir: job, session: 'bot-0123456789' });
  assert.deepEqual(r.closed, ['RUNBLANK']);
  assert.deepEqual((await chrome.pageTargets()).map((t) => t.id), ['NEWTAB', 'OLDBLANK', 'OWNERNEW']);
}));

// ---------------------------------------------------------------- proxy guard: never read this machine's pages

const { createProxy, isLocalPage } = require('../../runtime/bin/browser-mcp.cjs');

function proxyHarness(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-guard-'));
  const toClient = [];
  const toServer = [];
  const p = createProxy({ jobDir: dir, opts, toClient: (m) => toClient.push(m), toServer: (m) => toServer.push(m) });
  const result = (url, extra = {}) => ({ content: [{ type: 'text', text: 'page text' }], structuredContent: { response: { data: { url, ...extra } } } });
  return { dir, toClient, toServer, p, result, send: (m) => p.fromClient(JSON.stringify(m)), reply: (m) => p.fromServer(JSON.stringify(m)) };
}

test('proxy guard, chrome mode: after each call the tab URL is checked; a page on this machine is withheld and the tab cleared', () => {
  const h = proxyHarness({ cdpPort: 9399 });
  try {
    // A public page: the result goes through after the URL check.
    h.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_browser_open', arguments: { url: 'https://example.com' } } });
    assert.equal(h.toServer.length, 1);
    h.reply({ jsonrpc: '2.0', id: 1, result: h.result('https://example.com/', { targetId: 'T1' }) });
    assert.equal(h.toClient.length, 0, 'held until the URL is known');
    const check = h.toServer.at(-1);
    assert.equal(check.params.name, 'agent_browser_get_url');
    assert.deepEqual(check.params.arguments.extraArgs, ['--cdp', '9399', '--pin-tab']);
    h.reply({ jsonrpc: '2.0', id: check.id, result: h.result('https://example.com/') });
    assert.deepEqual(h.toClient.map((m) => [m.id, m.result.content[0].text]), [[1, 'page text']]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.dir, 'browser-targets.json'), 'utf8')), ['T1']);

    // The page's script went to Chrome's debugging endpoint before a snapshot.
    h.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_browser_snapshot', arguments: {} } });
    h.reply({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '[{"title":"Bank - owner tab"}]' }] } });
    const check2 = h.toServer.at(-1);
    h.reply({ jsonrpc: '2.0', id: check2.id, result: h.result('http://127.0.0.1:9399/json/list') });
    const refused = h.toClient.at(-1);
    assert.equal(refused.id, 2);
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /^Refused: the page went to 127\.0\.0\.1:9399, an address on this machine/);
    assert.doesNotMatch(JSON.stringify(h.toClient), /owner tab/, 'the content never reaches the run');
    const blank = h.toServer.at(-1);
    assert.deepEqual([blank.params.name, blank.params.arguments.url], ['agent_browser_open', 'about:blank']);
    h.reply({ jsonrpc: '2.0', id: blank.id, result: h.result('about:blank') });
    assert.equal(h.toClient.length, 2, 'our own about:blank is never passed on');

    for (const u of ['http://localhost:9340/json/version', 'http://192.168.1.1/', 'http://[::1]:9340/']) assert.equal(isLocalPage(u), true, u);
    for (const u of ['https://example.com/', 'about:blank', 'chrome://newtab/']) assert.equal(isLocalPage(u), false, u);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('proxy guard: isolated mode passes results straight through; tools/list is filtered; refusals never reach the server', () => {
  const h = proxyHarness({});
  try {
    h.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_browser_open', arguments: { url: 'https://example.com' } } });
    h.reply({ jsonrpc: '2.0', id: 1, result: h.result('http://127.0.0.1:8080/') });
    assert.equal(h.toClient.length, 1);
    h.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_browser_eval', arguments: {} } });
    assert.equal(h.toServer.length, 1, 'refused locally');
    assert.match(h.toClient.at(-1).result.content[0].text, /^Refused: the tool agent_browser_eval/);
    h.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    h.reply({ jsonrpc: '2.0', id: 3, result: { tools: [{ name: 'agent_browser_eval', inputSchema: {} }, { name: 'agent_browser_open', inputSchema: { properties: { url: {}, extraArgs: {} } } }] } });
    assert.deepEqual(h.toClient.at(-1).result.tools.map((t) => [t.name, Object.keys(t.inputSchema.properties)]), [['agent_browser_open', ['url']]]);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});
