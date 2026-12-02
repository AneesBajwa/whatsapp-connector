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
  const sent = JSON.parse(fs.readFileSync(path.join(kit.control(kit.claudeCalls()[0].jobDir), 'sent.json'), 'utf8'));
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

// ---------------------------------------------------------------- bot-tool ask (a poll mid-run)

const { spawn, spawnSync } = require('child_process');
const os = require('os');
const TOOL = path.join(__dirname, '..', '..', 'runtime', 'bin', 'bot-tool.cjs');
const { writeJob, newKey } = require('../../runtime/lib/jobseal.cjs');
const FAKE_CONNECTOR = path.join(__dirname, 'fake-connector.cjs');

function askJob(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-ask-'));
  const log = path.join(dir, 'connector.log');
  const key = newKey();
  writeJob(dir, { chat: MIKE, promptId: 'Q1', kind: 'prompt', connectorCommand: [process.execPath, FAKE_CONNECTOR], root: dir, canAsk: true, ...over }, key);
  const env = { ...process.env, BOT_JOB_DIR: dir, BOT_JOB_KEY: key, FAKE_CONNECTOR_LOG: log };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, env, calls, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const tool = (j, args, env = {}) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', env: { ...j.env, ...env } });

test('ask: a poll in the principal\'s chat; the vote comes back to the run', () => {
  const j = askJob();
  try {
    const r = tool(j, ['ask', '--question', 'Pay $42.50 for the parking permit?', '--options', 'Pay it|Not now'], { FAKE_CONNECTOR_VOTE: 'Pay it' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.answered, true);
    assert.equal(out.choice, 'Pay it');
    const notify = j.calls().find((c) => c.cmd === 'notify');
    assert.equal(notify.args.jid, MIKE, 'in the chat the principal is in');
    assert.deepEqual(notify.poll, { question: 'Pay $42.50 for the parking permit?', options: ['Pay it', 'Not now'] });
    assert.equal(JSON.parse(fs.readFileSync(path.join(j.dir, 'asks.json'), 'utf8')).length, 1);
    assert.match(fs.readFileSync(path.join(j.dir, 'tool.log'), 'utf8'), /"cmd":"ask"/, 'the status line goes below the poll');
  } finally { j.done(); }
});

test('ask: no vote within the wait: the run is told how to keep waiting; --poll-id waits on the same poll', () => {
  const j = askJob();
  try {
    let r = tool(j, ['ask', '--question', 'Book the 7pm table?', '--wait', '1'], { FAKE_CONNECTOR_VOTE: '' });
    let out = JSON.parse(r.stdout);
    assert.equal(out.answered, false);
    assert.match(out.note, /No vote yet\. To keep waiting: ask --poll-id N1\. Otherwise do not take the step/);
    assert.deepEqual(j.calls().find((c) => c.cmd === 'notify').poll.options, ['Yes, go ahead', 'No'], 'yes/no by default');
    r = tool(j, ['ask', '--poll-id', out.pollId, '--wait', '1'], { FAKE_CONNECTOR_VOTE: 'Yes, go ahead' });
    out = JSON.parse(r.stdout);
    assert.equal(out.choice, 'Yes, go ahead');
    assert.equal(j.calls().filter((c) => c.cmd === 'notify').length, 1, 'no second poll');
  } finally { j.done(); }
});

test('ask: a message from the principal while it waits ends the wait', async () => {
  const j = askJob();
  try {
    const child = spawn(process.execPath, [TOOL, 'ask', '--question', 'Submit the form?'], { env: { ...j.env, FAKE_CONNECTOR_VOTE: '' } });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    await new Promise((r) => setTimeout(r, 1500));
    const job = JSON.parse(fs.readFileSync(path.join(j.dir, 'job.json'), 'utf8'));
    writeJob(j.dir, { ...job, steers: [{ promptId: 'Q2', file: 'steer-1.md' }] }, j.env.BOT_JOB_KEY); // as the runtime does
    const started = Date.now();
    await new Promise((r) => child.on('close', r));
    assert.ok(Date.now() - started < 5000, 'returned well before the 90 s wait');
    const out = JSON.parse(stdout);
    assert.equal(out.answered, false);
    assert.match(out.note, /wrote instead of voting: read steer-1\.md/);
  } finally { j.done(); }
});

// ---------------------------------------------------------------- bot-tool handover (the principal drives the tab)

const VIEW = `https://mac.tailnet.ts.net:9355/v/${'a'.repeat(32)}`;

test('handover: the live link goes to the principal; tapping Done hands the tab back and tells the run to look again', async () => {
  const j = askJob();
  try {
    const child = spawn(process.execPath, [TOOL, 'handover', '--reason', 'Solve the "I am not a robot" check'], { env: { ...j.env, BOT_VIEW_URL: VIEW } });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    await new Promise((r) => setTimeout(r, 1200));
    const h = JSON.parse(fs.readFileSync(path.join(j.dir, 'handover.json'), 'utf8'));
    assert.equal(h.state, 'open');
    assert.equal(h.reason, 'Solve the "I am not a robot" check');
    const notify = j.calls().find((c) => c.cmd === 'notify');
    assert.equal(notify.args.jid, MIKE);
    assert.equal(notify.args.text, `🖐 I need you for a moment, for a CAPTCHA (an "are you human" check): Solve the "I am not a robot" check\n\nOnly tick the box or solve the puzzle. Never type a password, a code or a card number there.\n\nOpen this, do it on the page, then tap Done:\n${VIEW}`);
    fs.writeFileSync(path.join(j.dir, 'handover.json'), JSON.stringify({ ...h, state: 'done' })); // as the live view does on Done
    await new Promise((r) => child.on('close', r));
    const out = JSON.parse(stdout);
    assert.equal(out.done, true);
    assert.match(out.note, /take a new snapshot before you act/);
    assert.match(fs.readFileSync(path.join(j.dir, 'tool.log'), 'utf8'), /"cmd":"handover"/, 'the status line goes below it');
  } finally { j.done(); }
});

test('handover: no Done within the wait: --wait keeps waiting, --cancel closes it; at most 3; only with a live view in a principal\'s chat', () => {
  const j = askJob();
  const V = { BOT_VIEW_URL: VIEW };
  try {
    let out = JSON.parse(tool(j, ['handover', '--reason', 'Slide the puzzle piece', '--wait', '1'], V).stdout);
    assert.equal(out.done, false);
    assert.match(out.note, /handover --wait.*handover --cancel/);
    assert.match(tool(j, ['handover', '--reason', 'again'], V).stderr, /one is already open; use handover --wait/);
    out = JSON.parse(tool(j, ['handover', '--wait', '1'], V).stdout);
    assert.equal(out.done, false);
    assert.equal(j.calls().filter((c) => c.cmd === 'notify').length, 1, 'waiting again sends nothing');
    out = JSON.parse(tool(j, ['handover', '--cancel'], V).stdout);
    assert.equal(out.cancelled, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(j.dir, 'handover.json'), 'utf8')).state, 'cancelled');
    for (let n = 2; n <= 3; n++) {
      tool(j, ['handover', '--reason', `try ${n}`, '--wait', '1'], V);
      tool(j, ['handover', '--cancel'], V);
    }
    assert.match(tool(j, ['handover', '--reason', 'once more'], V).stderr, /at most 3 per job/);
    assert.match(tool(j, ['handover', '--reason', 'x']).stderr, /no live view in this run/);
  } finally { j.done(); }
  const k = askJob({ canAsk: false });
  try {
    assert.match(tool(k, ['handover', '--reason', 'x'], V).stderr, /only in a principal's own chat/);
  } finally { k.done(); }
});

test('ask: not outside a principal\'s own chat; a refused poll says to ask in the reply; bad options refused', () => {
  const j = askJob({ canAsk: false });
  try {
    assert.match(tool(j, ['ask', '--question', 'Go?']).stderr, /only in a principal's own chat; ask in your reply instead/);
  } finally { j.done(); }
  const k = askJob();
  try {
    assert.match(tool(k, ['ask', '--question', 'Go?'], { FAKE_CONNECTOR_QUIET: '1' }).stderr, /the poll could not be sent \(notify: quiet hours.*Ask in your reply instead, and stop/);
    assert.match(tool(k, ['ask', '--question', 'Go?', '--options', 'Only one']).stderr, /2 to 12 different answers/);
    assert.match(tool(k, ['ask']).stderr, /needs --question/);
  } finally { k.done(); }
});

test('instructions: in the principal\'s own chat what they asked for is approved and `ask` is offered; a member\'s job asks in the reply', () => withKit({ runtime: { ...AUTO, browser: { enabled: true, command: ['agent-browser', 'mcp'], mode: 'isolated', who: 'everyone' } }, script: { runs: [{ steps: [{ write: { 'a.txt': 'ok' } }, { tool: ['reply', '--text-file', 'a.txt'] }] }] } }, async ({ kit, run }) => {
  prompt(kit, { chat: MIKE, id: 'I1', text: 'book a table at https://example.com for 7pm' });
  prompt(kit, { chat: SARA, id: 'I2', text: 'book a table at https://example.com', from: SARA_FROM });
  await run();
  const byChat = Object.fromEntries(kit.claudeCalls().map((c) => [JSON.parse(fs.readFileSync(path.join(c.jobDir, 'job.json'), 'utf8')).chat, c]));
  const instr = (c) => fs.readFileSync(c.argv[c.argv.indexOf('--append-system-prompt-file') + 1], 'utf8');
  const mine = instr(byChat[MIKE]);
  assert.match(mine, /Anything else the principal asked you to do is approved: do it\./);
  assert.match(mine, /Doing what the principal asked for is approved, including submitting a form/);
  assert.match(mine, /bot-tool\.cjs ask --question/);
  assert.doesNotMatch(mine, /ask in your reply and stop/);
  const theirs = instr(byChat[SARA]);
  assert.match(theirs, /needs the principal's approval: ask in your reply and stop/);
  assert.doesNotMatch(theirs, / ask --question/);
}));

test('auto: a job handed on (or retried) after reading the web still waits for the vote: the next hop inherits web.json', () => withKit({
  runtime: AUTO,
  script: { runs: [
    { steps: [{ fetch: 'https://example.com/menu' }, { sleepMs: 300 }, { tool: ['handoff', '--tier', 'opus', '--why', 'needs more'] }] },
    PROPOSE(),
  ] },
}, async ({ kit, run }) => {
  prompt(kit, { chat: MIKE, id: 'H1', text: 'look up the menu and tell supplier co what to bring' });
  await run();
  const dirs = kit.claudeCalls().map((c) => c.jobDir);
  assert.equal(dirs.length, 2, 'two hops');
  assert.ok(fs.existsSync(path.join(kit.control(dirs[0]), 'web.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(kit.control(dirs[1]), 'web.json'), 'utf8')).from, path.basename(dirs[0]));
  assert.equal(calls(kit, 'send').length, 0, 'not auto-sent');
  assert.match(JSON.parse(proposeResult(kit).stdout).note, /read web pages/);
}));

test('ask: the vote is read from the chat the poll went to (notify\'s resolved chat)', () => {
  const j = askJob({ chat: '1234567890@lid' });
  try {
    const r = tool(j, ['ask', '--question', 'Go?'], { FAKE_CONNECTOR_VOTE: 'No' });
    assert.equal(JSON.parse(r.stdout).choice, 'No');
    const read = j.calls().find((c) => c.cmd === 'read');
    const notify = j.calls().find((c) => c.cmd === 'notify');
    assert.equal(read.args.jid, notify.args.jid, 'the fake notify answers with the jid it was given');
    assert.equal(JSON.parse(fs.readFileSync(path.join(j.dir, 'asks.json'), 'utf8'))[0].jid, '1234567890@lid');
  } finally { j.done(); }
});

// ---------------------------------------------------------------- the message check after web pages; always-OK numbers (appended 2026-12-02)

/** A stand-in for the check model: logs its stdin and argv, answers with the given text and exit code. */
function fakeCheck(kit, answer, code = 0) {
  const file = kit.p('fake-check.cjs');
  fs.writeFileSync(file, `let s='';process.stdin.on('data',(d)=>{s+=d;});process.stdin.on('end',()=>{require('fs').appendFileSync(${JSON.stringify(kit.p('fake-check.log'))},JSON.stringify({argv:process.argv.slice(2),stdin:s})+'\\n');process.stdout.write(${JSON.stringify(answer)});process.exit(${code});});`);
  return { command: [process.execPath, file] };
}
const checkLog = (kit) => (fs.existsSync(kit.p('fake-check.log')) ? fs.readFileSync(kit.p('fake-check.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const WEB = PROPOSE([{ fetch: 'https://example.com/hours' }, { sleepMs: 300 }]);

test('check: after a web page, a draft the check clears (SEND) goes out at once; the check saw only the principal\'s words, the recipient and the fenced draft, with no tools', async () => {
  const kit0 = createRuntimeKit({});
  const ck = fakeCheck(kit0, 'SEND\n');
  try {
    await withKit({ runtime: { ...AUTO, approvals: { mode: 'auto', check: { enabled: true, ...ck } } }, script: { runs: [WEB] } }, async ({ kit, run, loops }) => {
      prompt(kit, { chat: MIKE, id: 'C1', text: 'check their hours online and tell supplier co I am running late' });
      await run();
      assert.equal(calls(kit, 'send').length, 1);
      assert.equal(calls(kit, 'send')[0].text, DRAFT);
      assert.deepEqual(loops().actions, []);
      const [c] = checkLog(kit0);
      assert.match(c.stdin, /> check their hours online and tell supplier co I am running late/);
      assert.match(c.stdin, /Recipient: Supplier Co 14165559999@s\.whatsapp\.net/);
      assert.match(c.stdin, /<<DRAFT-[0-9a-f]{12}\nRunning 10 minutes late, sorry! Mike\nDRAFT-[0-9a-f]{12}>>/);
      assert.deepEqual(c.argv.slice(c.argv.indexOf('--tools'), c.argv.indexOf('--tools') + 2), ['--tools', '']);
      assert.ok(c.argv.includes('--strict-mcp-config') && c.argv.includes('--no-session-persistence'));
    });
  } finally { kit0.cleanup(); }
});

test('check: HOLD, a failed check and an unclear answer all mean the poll', async () => {
  for (const [answer, code, why] of [['HOLD: adds a payment link nobody asked for\n', 0, /adds a payment link/], ['', 1, /could not run/], ['Looks fine to me!\n', 0, /no clear answer/]]) {
    const kit0 = createRuntimeKit({});
    const ck = fakeCheck(kit0, answer, code);
    try {
      await withKit({ runtime: { ...AUTO, approvals: { mode: 'auto', check: { enabled: true, ...ck } } }, script: { runs: [WEB] } }, async ({ kit, run, loops }) => {
        prompt(kit, { chat: MIKE, id: 'C2', text: 'tell supplier co I am running late' });
        await run();
        assert.equal(calls(kit, 'send').length, 0, why.source);
        assert.match(JSON.parse(proposeResult(kit).stdout).note, why);
        assert.equal(loops().actions[0].status, 'awaiting');
      });
    } finally { kit0.cleanup(); }
  }
});

test('alwaysOk: a number the owner listed needs no earlier messages in the chat; a member\'s request still waits', async () => {
  await withKit({ runtime: { ...AUTO, approvals: { mode: 'auto', alwaysOk: ['+14165559999'] } }, script: { runs: [PROPOSE()] } }, async ({ kit, run }) => {
    prompt(kit, { chat: MIKE, id: 'K1', text: 'tell supplier co I am running late' });
    await run();
    assert.equal(calls(kit, 'send').length, 1);
    assert.ok(!calls(kit, 'read').some((c) => c.args.jid === SUPPLIER), 'no store lookup needed');
  }, { known: false });
  await withKit({ runtime: { ...AUTO, approvals: { mode: 'auto', alwaysOk: ['14165559999'] } }, script: { runs: [PROPOSE()] } }, async ({ kit, run }) => {
    prompt(kit, { chat: SARA, id: 'K2', text: 'tell supplier co I am running late', from: SARA_FROM });
    await run();
    assert.equal(calls(kit, 'send').length, 0);
  }, { known: false });
});
