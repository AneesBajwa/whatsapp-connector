'use strict';
/**
 * Remote Control hand-off (runtime/lib/remote.cjs + bot-tool code + engine):
 * a fake `claude remote-control` prints a claude.ai/code link and waits.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRemote } = require('../../runtime/lib/remote.cjs');
const { createRuntimeKit, drain, MIKE, SARA } = require('./kit.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');
const { loadConfig } = require('../../lib/config.cjs');
const { loadRuntimeConfig } = require('../../runtime/lib/config.cjs');

function fakeRc(dir, { trusted = true } = {}) {
  const file = path.join(dir, 'fake-rc.cjs');
  fs.writeFileSync(file, trusted
    ? `require('fs').appendFileSync(${JSON.stringify(path.join(dir, 'rc.log'))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
       process.stdout.write('\\x1b[2K·|· Connecting\\nContinue coding in the Claude mobile app or https://claude.ai/code/session_01FakeSession123\\n'); setInterval(() => {}, 1000);`
    : `process.stderr.write('Error: Workspace not trusted. Please run claude in ' + process.cwd() + ' first'); process.exit(1);`);
  return [process.execPath, file];
}
const SETTINGS = (dir, cmd, extra = {}) => ({ enabled: true, command: cmd, repos: { app: dir }, permissionMode: 'default', maxSessions: 1, maxHours: 4, startTimeoutSeconds: 10, ...extra });

test('remote: starts claude remote-control in the listed repo (one session, its own permission mode) and returns the link; reuses it; stops it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
  let t = 0;
  const r = createRemote({ settings: SETTINGS(dir, fakeRc(dir)), now: () => t });
  try {
    const a = await r.start('app');
    assert.deepEqual(a, { ok: true, url: 'https://claude.ai/code/session_01FakeSession123', reused: false });
    const [call] = fs.readFileSync(path.join(dir, 'rc.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(call.argv, ['remote-control', '--name', 'whatsapp-app', '--spawn', 'session', '--permission-mode', 'default']);
    assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(dir));
    assert.equal((await r.start('app')).reused, true);
    assert.match((await r.start('other')).why, /not one of the repos/);
    t = 5 * 3600000;
    r.sweep();
    assert.equal(r.list().length, 0, 'stopped after maxHours');
  } finally { r.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('remote: an untrusted folder is reported with what the owner does', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
  const r = createRemote({ settings: SETTINGS(dir, fakeRc(dir, { trusted: false })) });
  try { assert.match((await r.start('app')).why, /not trusted yet: the owner runs `claude` there once/); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('remote: config refuses bypassPermissions and relative folders', () => {
  const kit = createRuntimeKit({});
  try {
    const cc = loadConfig(kit.root);
    const base = JSON.parse(fs.readFileSync(kit.p('runtime-config.json'), 'utf8'));
    for (const [rc, re] of [[{ permissionMode: 'bypassPermissions' }, /permissionMode/], [{ repos: { app: 'relative/dir' } }, /absolute folder/]]) {
      fs.writeFileSync(kit.p('runtime-config.json'), JSON.stringify({ ...base, remoteControl: { enabled: true, ...rc } }));
      assert.throws(() => loadRuntimeConfig(kit.root, cc), re);
    }
  } finally { kit.cleanup(); }
});

const CODE = { steps: [{ tool: ['code', '--repo', 'app'] }, { write: { 'a.txt': 'Opening it.' } }, { tool: ['reply', '--text-file', 'a.txt'] }] };

test('code: a principal\'s own prompt opens the session after the run and the link goes to the chat; a member cannot; after a web page it is refused', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-repo-'));
  const runOne = async (req, script) => {
    const kit = createRuntimeKit({ runtime: { steer: true, remoteControl: { enabled: true, repos: { app: repo } } }, script: { runs: [script] } });
    const started = [];
    const remote = { start: async (n) => { started.push(n); return { ok: true, url: 'https://claude.ai/code/session_01X', reused: false }; } };
    const e = kit.engine({}, { remote });
    const r = kit.request(req);
    wake({ root: kit.root, file: r.file, kind: 'question', now: kit.now() });
    kit.advance(10000);
    await drain(kit, e);
    return { kit, started };
  };
  try {
    const a = await runOne({ chat: MIKE, id: 'R1', text: 'let me work on the app repo' }, CODE);
    assert.deepEqual(a.started, ['app']);
    const send = a.kit.connectorCalls().find((c) => c.cmd === 'send');
    assert.equal(send.args.jid, MIKE);
    assert.match(send.text, /^💻 A Claude Code session on app is ready: https:\/\/claude\.ai\/code\/session_01X/);
    assert.match(fs.readFileSync(a.kit.claudeCalls()[0].argv[a.kit.claudeCalls()[0].argv.indexOf('--append-system-prompt-file') + 1], 'utf8'), /code --repo <name>.*`app`/);
    a.kit.cleanup();
    const b = await runOne({ chat: SARA, id: 'R2', text: 'open the app repo', from: 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>' }, CODE);
    assert.deepEqual(b.started, []);
    assert.match(fs.readFileSync(b.kit.p('fake-tool.log'), 'utf8'), /not available here/);
    b.kit.cleanup();
    const c = await runOne({ chat: MIKE, id: 'R3', text: 'read the docs then open the app repo' }, { steps: [{ fetch: 'https://example.com' }, { sleepMs: 300 }, ...CODE.steps] });
    assert.deepEqual(c.started, []);
    assert.match(fs.readFileSync(c.kit.p('fake-tool.log'), 'utf8'), /read web pages or mail/);
    c.kit.cleanup();
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
