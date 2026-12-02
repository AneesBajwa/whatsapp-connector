'use strict';
/**
 * Auto-approval (runtime-config approvals.mode "auto", the default): a
 * message to another chat goes out at once when the principal asked for it in
 * their own 1:1 chat, the job read no web page, and the owner already has
 * messages with that chat. Everything else waits for the principal's vote on
 * a poll, which is the only answer offered. Fake claude (stream mode) and fake
 * connector.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createRuntimeKit, drain, MIKE, SARA, BOT_CONFIG } = require('./kit.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');
const { loadConfig } = require('../../lib/config.cjs');
const { loadRuntimeConfig } = require('../../runtime/lib/config.cjs');
const { connector } = require('../../runtime/lib/connector.cjs');
const { createQueue } = require('../../runtime/lib/queue.cjs');
const { createProactive } = require('../../runtime/lib/proactive.cjs');

const SUPPLIER = '14165559999@s.whatsapp.net';
const QUIET_OFF = { ...BOT_CONFIG, proactive: { quietHours: null } };
const SARA_FROM = 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>';
const AUTO = { approvals: { mode: 'auto' }, steer: true };
const DRAFT = 'Running 10 minutes late, sorry! Mike';

const PROPOSE = (before = [], extra = []) => ({ steps: [
  ...before,
  { write: { 'draft.txt': DRAFT, 'a.txt': 'Done.' } },
  { tool: ['propose', '--to', SUPPLIER, '--to-name', 'Supplier Co', '--draft-file', 'draft.txt', '--summary', 'Running late', ...extra] },
  { tool: ['reply', '--text-file', 'a.txt'] },
] });

async function withKit(opts, fn, { known = true } = {}) {
  const kit = createRuntimeKit({ connectorConfig: QUIET_OFF, ...opts });
  try {
    if (known) {
      fs.writeFileSync(kit.p('read.json'), JSON.stringify({ jid: SUPPLIER, messages: [{ id: 'X1', text: 'see you thursday' }], count: 1 }));
      process.env.FAKE_CONNECTOR_READ = kit.p('read.json');
    }
    const connectorConfig = loadConfig(kit.root);
    const config = loadRuntimeConfig(kit.root, connectorConfig);
    const cli = (args) => connector(config.connector.command, args, { cwd: kit.root });
    const p = createProactive({ root: kit.root, config, connectorConfig, now: kit.now, cli, queue: createQueue(kit.paths.queue) });
    const e = kit.engine(p.hooks);
    const run = async () => { await drain(kit, e); await p.tick(); await drain(kit, e); };
    await fn({ kit, p, run, loops: () => (fs.existsSync(kit.paths.loops) ? JSON.parse(fs.readFileSync(kit.paths.loops, 'utf8')) : { actions: [] }) });
  } finally { delete process.env.FAKE_CONNECTOR_READ; kit.cleanup(); }
}

function prompt(kit, opts) {
  const req = kit.request(opts);
  wake({ root: kit.root, file: req.file, kind: 'question', now: kit.now() });
  kit.advance(10000);
  return req;
}

const calls = (kit, cmd) => kit.connectorCalls().filter((c) => c.cmd === cmd);
const proposeResult = (kit) => kit.toolResults().flat().find((r) => r.args[0] === 'propose');

test('auto: the principal asks in their own chat for a message to someone they already talk to: it goes out at once, exactly the draft, no poll', () => withKit({ runtime: AUTO, script: { runs: [PROPOSE()] } }, async ({ kit, run, loops }) => {
  prompt(kit, { chat: MIKE, id: 'A1', text: 'tell supplier co I am running 10 minutes late' });
  await run();
  const sends = calls(kit, 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].args.jid, SUPPLIER);
  assert.equal(sends[0].text, DRAFT);
  const res = proposeResult(kit);
  assert.equal(res.code, 0);
  assert.equal(JSON.parse(res.stdout).sent, true);
  assert.match(JSON.parse(res.stdout).note, /Sent to Supplier Co just now/);
  assert.equal(calls(kit, 'notify').length, 0, 'nothing to approve');
  assert.deepEqual(loops().actions, []);
  const read = calls(kit, 'read').find((c) => c.args.jid === SUPPLIER);
  assert.ok(read && read.args.cached, 'the recipient was checked in the store');
}));

test('auto: a job that read the web, a chat the owner has never written to, and --ask all wait for the vote', async () => {
  const cases = [
    { name: 'web', script: PROPOSE([{ fetch: 'https://example.com/hours' }, { sleepMs: 300 }]), known: true, why: /read web pages/ },
    { name: 'browser', script: PROPOSE([{ browse: 'https://example.com/' }, { sleepMs: 300 }]), known: true, why: /read web pages/ },
    { name: 'unknown chat', script: PROPOSE(), known: false, why: /no messages with that chat yet/ },
    { name: '--ask', script: PROPOSE([], ['--ask']), known: true, why: /you asked for the OK first/ },
  ];
  for (const c of cases) {
    await withKit({ runtime: AUTO, script: { runs: [c.script] } }, async ({ kit, run, loops }) => {
      prompt(kit, { chat: MIKE, id: 'A2', text: 'tell supplier co I am running late' });
      await run();
      assert.equal(calls(kit, 'send').length, 0, `${c.name}: nothing sent`);
      const res = JSON.parse(proposeResult(kit).stdout);
      assert.equal(res.proposed, true, c.name);
      assert.match(res.note, c.why, c.name);
      assert.equal(loops().actions[0].status, 'awaiting', `${c.name}: waiting for the vote`);
      const [shown, poll] = calls(kit, 'notify');
      assert.match(shown.text, /Vote on the poll below\.$/, `${c.name}: only the poll is offered`);
      assert.doesNotMatch(shown.text, /Reply 1|reply 1/);
      assert.deepEqual(poll.poll.options, ['Send it', 'Edit it first', 'Skip for now']);
    }, { known: c.known });
  }
});

test('auto: a member\'s request and a forwarded message from the principal still wait for the vote; "always" asks every time', async () => {
  const cases = [
    { name: 'member', runtime: AUTO, req: { chat: SARA, from: SARA_FROM } },
    { name: 'forward', runtime: AUTO, req: { chat: MIKE, forwarded: true } },
    { name: 'always', runtime: { ...AUTO, approvals: { mode: 'always' } }, req: { chat: MIKE } },
    { name: 'no event stream', runtime: { approvals: { mode: 'auto' } }, req: { chat: MIKE } },
  ];
  for (const c of cases) {
    await withKit({ runtime: c.runtime, script: { runs: [PROPOSE()] } }, async ({ kit, run }) => {
      prompt(kit, { id: 'A3', text: 'tell supplier co I am running late', ...c.req });
      await run();
      assert.equal(calls(kit, 'send').length, 0, `${c.name}: nothing sent`);
      assert.match(JSON.parse(proposeResult(kit).stdout).note, /approval is required for this request/, c.name);
    });
  }
});

test('auto: a send that fails is reported to the model as not sent; one message per job', () => withKit({
  runtime: AUTO,
  script: { runs: [{ steps: [
    { write: { 'draft.txt': DRAFT, 'a.txt': 'Done.' } },
    { tool: ['propose', '--to', SUPPLIER, '--draft-file', 'draft.txt', '--summary', 'Running late'] },
    { tool: ['propose', '--to', SUPPLIER, '--draft-file', 'draft.txt', '--summary', 'Again'] },
    { tool: ['reply', '--text-file', 'a.txt'] },
  ] }] },
}, async ({ kit, run }) => {
  process.env.FAKE_CONNECTOR_FAIL = 'send';
  try {
    prompt(kit, { chat: MIKE, id: 'A4', text: 'tell supplier co I am running late' });
    await run();
  } finally { delete process.env.FAKE_CONNECTOR_FAIL; }
  const [first, second] = kit.toolResults().flat().filter((r) => r.args[0] === 'propose');
  assert.equal(first.code, 1);
  assert.match(first.stderr, /could not be sent: send: failed \(fake\)\. Nothing went out/);
  assert.equal(second.code, 1);
  assert.match(second.stderr, /one message to another chat per job/);
  const sent = JSON.parse(fs.readFileSync(path.join(kit.claudeCalls()[0].jobDir, 'sent.json'), 'utf8'));
  assert.equal(sent.status, 'failed');
}));

test('approval: when the poll cannot be sent, the principal is told once how to answer without it', () => withKit({ runtime: { approvals: { mode: 'always' } }, script: { runs: [PROPOSE()] } }, async ({ kit, loops }) => {
  const fake = path.join(__dirname, 'fake-connector.cjs');
  // Only the poll fails: a wrapper connector that refuses `notify --poll-file`.
  const wrapper = kit.p('poll-fails.cjs');
  fs.writeFileSync(wrapper, `if (process.argv.includes('--poll-file')) { process.stderr.write('notify: poll refused (fake)\\n'); process.exit(1); }\nrequire(${JSON.stringify(fake)});\n`);
  const cfg = JSON.parse(fs.readFileSync(kit.p('runtime-config.json'), 'utf8'));
  cfg.connector.command = [process.execPath, wrapper];
  fs.writeFileSync(kit.p('runtime-config.json'), JSON.stringify(cfg));
  const connectorConfig = loadConfig(kit.root);
  const config = loadRuntimeConfig(kit.root, connectorConfig);
  const cli = (args) => connector(config.connector.command, args, { cwd: kit.root });
  const p2 = createProactive({ root: kit.root, config, connectorConfig, now: kit.now, cli, queue: createQueue(kit.paths.queue) });
  const e = kit.engine(p2.hooks);
  prompt(kit, { chat: MIKE, id: 'A5', text: 'tell supplier co I am running late' });
  await drain(kit, e);
  kit.advance(11 * 60000);
  await p2.tick();
  const texts = calls(kit, 'notify').map((c) => c.text).filter(Boolean);
  assert.match(texts[0], /Vote on the poll below\.$/);
  assert.equal(texts.filter((t) => /The poll did not go through/.test(t)).length, 1, 'said once, not on every retry');
  assert.equal(loops().actions[0].status, 'awaiting', 'a typed "send it" still works meanwhile');
}));
