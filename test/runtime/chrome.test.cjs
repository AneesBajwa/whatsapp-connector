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
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(kit.control(c.C1.jobDir), 'browser-before.json'), 'utf8')), [{ id: 'OWNER', url: 'https://example.org/owner' }]);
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

// ---------------------------------------------------------------- the keeper (browser always open)

test('chrome.cjs keep(): starts Chrome when it is down and opens a tab when there is none', () => withFake(async ({ root }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  const log = path.join(root, 'chrome.log');
  process.env.FAKE_CHROME_TABS = '[]';
  process.env.FAKE_CHROME_LOG = log;
  try {
    const chrome = createChrome({ port, userDataDir: dir, launch: [process.execPath, FAKE_CHROME, '--launch', '--user-data-dir={userDataDir}', '--remote-debugging-port={port}'] });
    const r = await chrome.keep();
    assert.deepEqual(r, { ok: true, why: null, closed: [], opened: true });
    assert.deepEqual((await chrome.pageTargets()).map((t) => t.url), ['about:blank']);
    assert.equal(fs.readFileSync(log, 'utf8'), 'new PUT\n', 'Chrome wants PUT for /json/new');
    assert.deepEqual(await chrome.keep(), { ok: true, why: null, closed: [], opened: false }, 'one tab is enough');
  } finally { delete process.env.FAKE_CHROME_TABS; delete process.env.FAKE_CHROME_LOG; }
}));

test('chrome.cjs keep(): a page unchanged for staleMs is closed, extra blanks too, never the last tab; nothing is closed while a run has the browser', () => withFake(async ({ root, start }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  fs.mkdirSync(dir);
  const log = path.join(root, 'chrome.log');
  await start([`--user-data-dir=${fs.realpathSync(dir)}`, `--remote-debugging-port=${port}`], {
    FAKE_CHROME_TABS: JSON.stringify([{ id: 'OLD', url: 'https://example.org/left-over' }, { id: 'B1', url: 'about:blank' }, { id: 'B2', url: 'chrome://newtab/' }]),
    FAKE_CHROME_LOG: log,
  });
  await waitUp(port);
  let clock = 1000000;
  const chrome = createChrome({ port, userDataDir: dir, launch: ['false'], now: () => clock });
  const STALE = 15 * 60000;
  let r = await chrome.keep({ staleMs: STALE });
  assert.deepEqual(r.closed, ['B2'], 'first look: the page is new to the keeper; the second blank goes');
  clock += STALE;
  r = await chrome.keep({ staleMs: STALE, busy: true });
  assert.deepEqual(r.closed, [], 'a run has the browser: its tabs are not judged');
  r = await chrome.keep({ staleMs: STALE });
  assert.deepEqual(r.closed, ['OLD']);
  assert.deepEqual((await chrome.pageTargets()).map((t) => t.id), ['B1'], 'the blank tab stays: the browser always has one');
  clock += STALE * 4;
  r = await chrome.keep({ staleMs: STALE });
  assert.deepEqual(r.closed, [], 'a blank tab is never stale');
}));

test('chrome.cjs keep(): when every tab is stale a fresh blank one is opened first', () => withFake(async ({ root, start }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  fs.mkdirSync(dir);
  await start([`--user-data-dir=${fs.realpathSync(dir)}`, `--remote-debugging-port=${port}`], { FAKE_CHROME_TABS: JSON.stringify([{ id: 'A', url: 'https://example.org/a' }]) });
  await waitUp(port);
  let clock = 0;
  const chrome = createChrome({ port, userDataDir: dir, launch: ['false'], now: () => clock });
  await chrome.keep({ staleMs: 1000 });
  clock = 5000;
  const r = await chrome.keep({ staleMs: 1000 });
  assert.deepEqual(r, { ok: true, why: null, closed: ['A'], opened: false });
  assert.deepEqual((await chrome.pageTargets()).map((t) => t.url), ['about:blank']);
}));

test('chrome.cjs ensure(): callers at the same moment share one launch; after a failed launch none for a minute', () => withFake(async ({ root }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  const launches = path.join(root, 'launches.log');
  let clock = 0;
  const chrome = createChrome({ port, userDataDir: dir, now: () => clock, launch: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(launches)}, 'x')`] });
  const [a, b] = await Promise.all([chrome.ensure({ waitMs: 500 }), chrome.ensure({ waitMs: 500 })]);
  assert.equal(a.ok, false);
  assert.equal(b, a, 'the second caller shares the first launch');
  assert.equal(fs.readFileSync(launches, 'utf8'), 'x');
  const c = await chrome.ensure({ waitMs: 500 });
  assert.match(c.why, /trying again in 60 s/);
  assert.equal(fs.readFileSync(launches, 'utf8'), 'x', 'no second launch within the minute');
  clock += 61000;
  await chrome.ensure({ waitMs: 500 });
  assert.equal(fs.readFileSync(launches, 'utf8'), 'xx');
}));

test('chrome mode: after a run\'s cleanup the browser is left with a tab (keepOpen)', () => withKit({ runtime: { browser: CHROME() }, script: { runs: [REPLY] } }, async (kit) => {
  const api = fakeChromeApi();
  api.ensureTab = async () => { api.calls.push(['ensureTab']); return true; };
  const e = kit.engine({}, { chrome: api });
  enqueue(kit, kit.request({ chat: MIKE, id: 'K1', text: 'check https://example.com/' }));
  kit.advance(10000);
  await drain(kit, e);
  assert.deepEqual(api.calls.map((c) => c[0]), ['ensure', 'cleanup', 'ensureTab']);
  assert.equal(e.browserBusy(), false);
}));

// ---------------------------------------------------------------- several browser runs at once (a tab each)

test('chrome mode: browser runs in different chats go at the same time, up to browser.maxConcurrent; each cleanup spares the others\' tabs', () => withKit({ runtime: { browser: CHROME({ who: 'everyone', maxConcurrent: 2 }), maxConcurrentRuns: 3 }, script: { runs: [{ sleepMs: 400, ...REPLY }] } }, async (kit) => {
  const api = fakeChromeApi();
  const seen = [];
  api.cleanupRun = async (a) => { seen.push({ dir: a.jobDir, keep: [...(typeof a.keep === 'function' ? a.keep() : a.keep)], othersActive: typeof a.othersActive === 'function' ? a.othersActive() : a.othersActive }); return { closed: [] }; };
  const e = kit.engine({}, { chrome: api });
  enqueue(kit, kit.request({ chat: MIKE, id: 'M1', text: 'check https://example.com/a' }));
  enqueue(kit, kit.request({ chat: SARA, id: 'S1', text: 'check https://example.com/b', from: SARA_FROM }));
  enqueue(kit, kit.request({ chat: GROUP, id: 'G1', text: '@agent check https://example.com/c', from: 'Mike (allowed sender, principal) <14165550123@s.whatsapp.net>' }));
  kit.advance(10000);
  const first = e.tick();
  assert.equal(first.length, 2, 'two browser runs at once; the third waits for a free slot');
  // The first run's tabs, as the proxy records them, while both work.
  await new Promise((r) => setTimeout(r, 150));
  const dirs = fs.readdirSync(kit.paths.jobs).map((d) => path.join(kit.paths.jobs, d));
  for (const [i, d] of dirs.entries()) fs.writeFileSync(path.join(kit.control(d), 'browser-targets.json'), JSON.stringify([`TAB${i}`]));
  await e.idle();
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 3);
  const firstDone = seen[0];
  assert.equal(firstDone.othersActive, true, 'the other run was still at work');
  assert.equal(firstDone.keep.length, 1, 'its tab is spared');
  assert.ok(!firstDone.keep.includes(JSON.parse(fs.readFileSync(path.join(firstDone.dir, 'browser-targets.json'), 'utf8'))[0]), 'never its own');
  assert.deepEqual(seen.at(-1), { ...seen.at(-1), othersActive: false, keep: [] }, 'the last one alone');
}));

test('chrome.cjs: cleanupRun never closes a tab of another run, and leaves a new blank to the keeper while others work', () => withFake(async ({ root, start }) => {
  const port = await freePort();
  const dir = path.join(root, 'profile');
  fs.mkdirSync(dir);
  await start([`--user-data-dir=${fs.realpathSync(dir)}`, `--remote-debugging-port=${port}`], {
    FAKE_CHROME_TABS: JSON.stringify([{ id: 'KEEPER', url: 'chrome://newtab/' }, { id: 'MINE', url: 'https://example.com/a' }, { id: 'THEIRS', url: 'https://example.com/b' }, { id: 'BLANK', url: 'about:blank' }]),
  });
  await waitUp(port);
  const job = path.join(root, 'job');
  fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, 'browser-targets.json'), JSON.stringify(['MINE', 'THEIRS']));
  fs.writeFileSync(path.join(job, 'browser-before.json'), JSON.stringify([{ id: 'KEEPER', url: 'chrome://newtab/' }]));
  const chrome = createChrome({ port, userDataDir: dir, browserCommand: [process.execPath, '-e', 'process.exit(0)', 'mcp'] });
  const r = await chrome.cleanupRun({ jobDir: job, session: 'bot-0123456789', keep: new Set(['THEIRS']), othersActive: true });
  assert.deepEqual(r.closed, ['MINE']);
  assert.deepEqual((await chrome.pageTargets()).map((t) => t.id), ['KEEPER', 'THEIRS', 'BLANK']);
}));

test('chrome mode: a principal\'s own browser run gets a live-view link, closed when the run ends; members and groups get none', () => withKit({ runtime: { browser: CHROME({ who: 'everyone' }), steer: true, progress: { enabled: true, firstAfterSeconds: 1, intervalSeconds: 5, screenshots: true, screenshotEverySeconds: 10, maxScreenshots: 30 } }, script: { runs: [REPLY] } }, async (kit) => {
  const opened = [];
  const closed = [];
  const liveView = { open: (dir) => { opened.push(dir); return { token: `tk${opened.length}`, url: `http://100.1.2.3:9355/v/tk${opened.length}` }; }, close: (t) => closed.push(t) };
  const e = kit.engine({}, { chrome: fakeChromeApi(), liveView });
  enqueue(kit, kit.request({ chat: MIKE, id: 'L1', text: 'check https://example.com/order/123' }));
  enqueue(kit, kit.request({ chat: SARA, id: 'L2', text: 'check https://example.com/rates', from: SARA_FROM }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(opened.length, 1, 'only the principal\'s own chat');
  assert.match(path.basename(opened[0]), /__L1-/);
  assert.deepEqual(closed, ['tk1']);
}));

test('a Stop that lands while a run is closing: a run that answered stays answered; one that was handing off is stopped, not requeued', () => withKit({
  runtime: { browser: CHROME({ who: 'everyone' }) },
  script: { runs: [{ steps: [{ write: { 'a.txt': 'Here it is.' } }, { tool: ['reply', '--text-file', 'a.txt'] }] }, { steps: [{ tool: ['handoff', '--tier', 'opus', '--why', 'more'] }] }, REPLY] },
}, async (kit) => {
  const api = fakeChromeApi();
  let e;
  api.cleanupRun = async () => { for (const k of [...(kit.__keys || [])]) e.stop(k); return { closed: [] }; }; // the vote lands mid-close
  e = kit.engine({}, { chrome: api });
  kit.__keys = ['14165550123_s.whatsapp.net__L1'];
  enqueue(kit, kit.request({ chat: MIKE, id: 'L1', text: 'check https://example.com/a' }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.runs().at(-1).outcome, 'answered', 'its answer stands');
  kit.__keys = ['14165550123_s.whatsapp.net__L2'];
  enqueue(kit, kit.request({ chat: MIKE, id: 'L2', text: 'check https://example.com/b' }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.runs().at(-1).outcome, 'stopped');
  assert.equal(kit.claudeCalls().length, 2, 'the hand-off was not run');
  assert.equal(kit.connectorCalls().find((c) => c.cmd === 'reply' && c.args.id === 'L2').text, 'Stopped, as you asked.');
  assert.equal(kit.queued().length, 0);
}));
