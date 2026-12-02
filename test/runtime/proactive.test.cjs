'use strict';
/**
 * Phase 3: approvals (propose -> principal's OK -> send), routines, follow-ups.
 * Fake claude and fake connector; the clock is moved by hand.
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
const { createProactive, typedChoice } = require('../../runtime/lib/proactive.cjs');
const { parseSchedule, nextDue } = require('../../runtime/lib/routines.cjs');

const SUPPLIER = '14165559999@s.whatsapp.net';
const QUIET_OFF = { ...BOT_CONFIG, proactive: { quietHours: null } };
const SARA_FROM = 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>';
const HOUR = 3600 * 1000;

const PROPOSE = (draft = 'Hi, please deliver 40 bags of concrete Thursday 7am. Thanks, Acme') => ({ steps: [
  { write: { 'draft.txt': draft, 'a.txt': 'I have asked Mike to approve the message to Supplier Co.' } },
  { tool: ['propose', '--to', SUPPLIER, '--to-name', 'Supplier Co', '--draft-file', 'draft.txt', '--summary', 'Concrete order for Thursday'] },
  { tool: ['reply', '--text-file', 'a.txt'] },
] });
const REPLY = (text = 'Done.') => ({ steps: [{ write: { 'a.txt': text } }, { tool: ['reply', '--text-file', 'a.txt'] }] });

async function withPhase3(opts, fn) {
  const kit = createRuntimeKit({ connectorConfig: QUIET_OFF, ...opts });
  try {
    const connectorConfig = loadConfig(kit.root);
    const config = loadRuntimeConfig(kit.root, connectorConfig);
    const cli = (args) => connector(config.connector.command, args, { cwd: kit.root });
    const p = createProactive({ root: kit.root, config, connectorConfig, now: kit.now, cli, queue: createQueue(kit.paths.queue) });
    const e = kit.engine(p.hooks);
    const run = async () => { await drain(kit, e); await p.tick(); await drain(kit, e); };
    await fn({ kit, p, e, run, loops: () => JSON.parse(fs.readFileSync(kit.paths.loops, 'utf8')) });
  } finally { kit.cleanup(); }
}

function prompt(kit, opts) {
  const req = kit.request(opts);
  wake({ root: kit.root, file: req.file, kind: 'question', now: kit.now() });
  kit.advance(10000);
  return req;
}

const notifies = (kit) => kit.connectorCalls().filter((c) => c.cmd === 'notify');

test('approval: a member\'s request becomes a draft the principal approves by typing 1; exactly the draft is sent, with no model call', () => withPhase3({ script: { runs: [PROPOSE()] } }, async ({ kit, run, loops }) => {
  prompt(kit, { chat: SARA, id: 'P1', text: 'tell supplier co to deliver 40 bags thursday', from: SARA_FROM });
  await run();
  const [shown, poll] = notifies(kit);
  assert.equal(shown.args.jid, '+14165550123', 'the principal is asked, in their own chat');
  assert.match(shown.text, /^Sara asked me to send this to Supplier Co \(14165559999@s\.whatsapp\.net\):\n\nHi, please deliver 40 bags/);
  assert.deepEqual(poll.poll, { question: 'Send this to Supplier Co?', options: ['Send it', 'Edit it first', 'Skip for now'] });
  const [action] = loops().actions;
  assert.equal(action.status, 'awaiting');
  assert.equal(kit.connectorCalls().filter((c) => c.cmd === 'send').length, 0, 'nothing sent before the OK');

  // The draft file in the job folder changes after the proposal: the snapshot is what goes out.
  fs.writeFileSync(path.join(kit.claudeCalls()[0].jobDir, 'draft.txt'), 'TAMPERED');
  prompt(kit, { chat: MIKE, id: 'P2', text: '1' });
  await run();
  assert.equal(kit.claudeCalls().length, 1, 'the typed answer needed no model');
  const send = kit.connectorCalls().find((c) => c.cmd === 'send');
  assert.equal(send.args.jid, SUPPLIER);
  assert.equal(send.text, 'Hi, please deliver 40 bags of concrete Thursday 7am. Thanks, Acme');
  const confirm = kit.connectorCalls().filter((c) => c.cmd === 'reply').at(-1);
  assert.equal(confirm.args.id, 'P2');
  assert.equal(confirm.text, 'Sent to Supplier Co.');
  assert.equal(loops().actions[0].status, 'sent');
  assert.equal(kit.runs().at(-1).outcome, 'approval');
}));

test('approval: a vote on "Edit it first" gives the next message the draft to rework; the new proposal replaces it', () => withPhase3({ script: { runs: [PROPOSE(), PROPOSE('Hi, please deliver 40 bags Friday 7am instead.')] } }, async ({ kit, run, loops, p }) => {
  prompt(kit, { chat: MIKE, id: 'E1', text: 'order concrete from supplier co for thursday' });
  await run();
  const pollId = loops().actions[0].pollId;
  fs.writeFileSync(kit.p('read.json'), JSON.stringify({ messages: [{ id: pollId, poll: { options: [{ name: 'Send it', votes: 0 }, { name: 'Edit it first', votes: 1 }, { name: 'Skip for now', votes: 0 }] } }] }));
  process.env.FAKE_CONNECTOR_READ = kit.p('read.json');
  kit.advance(20000);
  await p.tick();
  assert.equal(loops().actions[0].status, 'editing');
  assert.equal(notifies(kit).at(-1).text, 'OK, tell me what to change.');
  delete process.env.FAKE_CONNECTOR_READ;

  prompt(kit, { chat: MIKE, id: 'E2', text: 'make it friday' });
  await run();
  const second = kit.claudeCalls()[1];
  assert.match(fs.readFileSync(path.join(second.jobDir, 'pending-draft.md'), 'utf8'), /Thursday 7am/);
  const argv = second.argv;
  assert.match(fs.readFileSync(argv[argv.indexOf('--append-system-prompt-file') + 1], 'utf8'), /A draft being edited/);
  assert.deepEqual(loops().actions.map((a) => a.status), ['superseded', 'awaiting']);
  assert.match(notifies(kit).filter((n) => n.text).at(-1).text, /Friday 7am instead/);
}));

test('approval: "3" skips; a typed number with nothing pending is just a message; reminders once, then expiry', () => withPhase3({ runtime: { followUpHours: 2, pendingHours: 6 }, script: { runs: [PROPOSE(), REPLY('Three what?'), PROPOSE()] } }, async ({ kit, run, loops, p }) => {
  prompt(kit, { chat: MIKE, id: 'S1', text: 'order concrete' });
  await run();
  prompt(kit, { chat: MIKE, id: 'S2', text: 'skip' });
  await run();
  assert.equal(loops().actions[0].status, 'skipped');
  assert.equal(kit.connectorCalls().filter((c) => c.cmd === 'send').length, 0);

  prompt(kit, { chat: MIKE, id: 'S3', text: '3' });
  await run();
  assert.equal(kit.claudeCalls().length, 2, 'nothing waiting: "3" goes to the model');

  prompt(kit, { chat: MIKE, id: 'S4', text: 'order concrete again' });
  await run();
  const before = notifies(kit).length;
  kit.advance(2 * HOUR + 60000);
  await p.tick();
  await p.tick();
  const reminders = notifies(kit).slice(before);
  assert.equal(reminders.length, 1, 'one reminder');
  // Owner, 2026-12-02: approvals by poll, not typed numbers (was /reply 1 to send it/).
  assert.match(reminders[0].text, /^Still waiting for your OK: Concrete order for Thursday\. Vote on the poll above\.$/);
  kit.advance(5 * HOUR);
  await p.tick();
  assert.equal(loops().actions.at(-1).status, 'expired');
}));

test('approval: in quiet hours the draft waits, and is shown once notify is allowed again', () => withPhase3({ script: { runs: [PROPOSE()] } }, async ({ kit, run, loops, p }) => {
  process.env.FAKE_CONNECTOR_QUIET = '1';
  prompt(kit, { chat: MIKE, id: 'Q1', text: 'order concrete' });
  await run();
  assert.equal(loops().actions[0].status, 'unsent');
  delete process.env.FAKE_CONNECTOR_QUIET;
  kit.advance(11 * 60 * 1000); // a held notify is retried after 10 minutes
  await p.tick();
  assert.equal(loops().actions[0].status, 'awaiting');
}));

test('routines: a principal sets one up; when due it runs and the result goes out with notify; --as-is needs no model', () => withPhase3({
  script: { runs: [
    { steps: [
      { write: { 't1.txt': 'Summarise yesterday in this chat', 't2.txt': 'Take the bins out', 'a.txt': 'Done: two routines.' } },
      { tool: ['routine', 'add', '--text-file', 't1.txt', '--daily', '07:30', '--model', 'sonnet'] },
      { tool: ['routine', 'add', '--text-file', 't2.txt', '--weekly', 'wed 18:00', '--as-is'] },
      { tool: ['reply', '--text-file', 'a.txt'] },
    ] },
    REPLY('Yesterday: the pour went fine.'),
  ] },
}, async ({ kit, run, p }) => {
  prompt(kit, { chat: MIKE, id: 'R1', text: 'every morning summarise yesterday, and remind me about bins on wednesdays' });
  await run();
  const routines = JSON.parse(fs.readFileSync(kit.paths.routines, 'utf8'));
  assert.deepEqual(routines.map((r) => [r.schedule, r.tier, r.asIs, r.notifyTo]), [[{ daily: '07:30' }, 'sonnet', false, '+14165550123'], [{ weekly: 'wed 18:00' }, null, true, '+14165550123']]);

  kit.advance(routines[0].nextDue - kit.now() + 1000);
  await p.tick();
  await drain(kit, kit.engine(p.hooks));
  const call = kit.claudeCalls().at(-1);
  assert.equal(call.argv[call.argv.indexOf('--model') + 1], 'sonnet');
  assert.match(fs.readFileSync(path.join(call.jobDir, 'request.md'), 'utf8'), /> Summarise yesterday in this chat/);
  const sent = notifies(kit).at(-1);
  assert.equal(sent.args.jid, '+14165550123');
  assert.equal(sent.text, 'Yesterday: the pour went fine.');
  assert.ok(JSON.parse(fs.readFileSync(kit.paths.routines, 'utf8'))[0].nextDue > kit.now(), 'the next day is scheduled');

  // The weekly reminder: due by now or once the clock reaches it (time-zone dependent); sent as written.
  kit.advance(Math.max(0, routines[1].nextDue - kit.now()) + 1000);
  await p.tick();
  await drain(kit, kit.engine(p.hooks));
  assert.equal(notifies(kit).filter((n) => n.text === 'Take the bins out').length, 1);
  assert.ok(kit.claudeCalls().every((c) => !/^# Routine[\s\S]*bins/.test(fs.readFileSync(path.join(c.jobDir, 'request.md'), 'utf8'))), 'as-is: no model run for it');
  assert.ok(kit.claudeCalls().length <= 3, 'a daily routine missed for days runs once, with no catching up');
}));

test('routines and approvals: a member cannot add routines; propose needs a real chat id and is one per job', () => withPhase3({}, async ({ kit }) => {
  const botTool = require('../../runtime/bin/bot-tool.cjs');
  const dir = kit.p('job');
  fs.mkdirSync(dir);
  const job = { chat: SARA, promptId: 'J1', connectorCommand: [process.execPath, path.join(__dirname, 'fake-connector.cjs')], root: kit.root, tier: 'haiku', principal: null };
  const key = require('../../runtime/lib/jobseal.cjs').newKey();
  require('../../runtime/lib/jobseal.cjs').writeJob(dir, job, key);
  fs.writeFileSync(path.join(dir, 'd.txt'), 'hello');
  const env = { ...process.env, BOT_JOB_DIR: dir, BOT_JOB_KEY: key };
  assert.match(botTool.run(['routine', 'add', '--text-file', 'd.txt', '--daily', '07:00'], env).err, /only in a principal's own 1:1 chat/);
  assert.match(botTool.run(['propose', '--to', 'supplier', '--draft-file', 'd.txt', '--summary', 's'], env).err, /--to must be a chat id/);
  assert.match(botTool.run(['propose', '--to', SARA, '--draft-file', 'd.txt', '--summary', 's'], env).err, /that is this chat/);
  assert.equal(botTool.run(['propose', '--to', SUPPLIER, '--draft-file', 'd.txt', '--summary', 's'], env).exit, 0);
  assert.match(botTool.run(['propose', '--to', SUPPLIER, '--draft-file', 'd.txt', '--summary', 's'], env).err, /one proposal per job/);
}));

test('unfinished: a request that failed gets one note to the principal after followUpHours', () => withPhase3({ runtime: { maxAttempts: 1, followUpHours: 1 }, script: { runs: [{ exit: 1 }] } }, async ({ kit, run, p }) => {
  prompt(kit, { chat: SARA, id: 'U1', text: 'find the rebar invoice', from: SARA_FROM });
  await run();
  assert.equal(notifies(kit).length, 0);
  kit.advance(HOUR + 60000);
  await p.tick();
  await p.tick();
  const n = notifies(kit);
  assert.equal(n.length, 1);
  assert.equal(n[0].args.jid, '+14165550123');
  assert.equal(n[0].text, 'Earlier I couldn\'t finish a request from Sara: "find the rebar invoice". It may need asking again.');
}));

test('approval: a timer pass during a slow delivery waits its turn: one draft, one poll, never sent twice', () => withPhase3({ script: { runs: [PROPOSE()] } }, async ({ kit, e, p, loops }) => {
  process.env.FAKE_CONNECTOR_NOTIFY_DELAY_MS = '400';
  prompt(kit, { chat: MIKE, id: 'C1', text: 'order concrete' });
  const running = drain(kit, e);
  const ticks = [];
  for (let i = 0; i < 8; i++) { await new Promise((r) => setTimeout(r, 150)); ticks.push(p.tick()); }
  await running;
  await Promise.all(ticks);
  await p.tick();
  delete process.env.FAKE_CONNECTOR_NOTIFY_DELAY_MS;
  assert.equal(notifies(kit).filter((n) => n.text).length, 1, 'one draft');
  assert.equal(notifies(kit).filter((n) => n.poll).length, 1, 'one poll');
  assert.equal(loops().actions[0].status, 'awaiting');
}));

test('approval: "ok", "yes" and "no" are messages, not answers; STOP pauses timers; a failed notify waits before retrying', () => withPhase3({ script: { runs: [PROPOSE(), REPLY('Noted.'), REPLY('Noted.'), REPLY('Noted.')] } }, async ({ kit, run, loops, p }) => {
  process.env.FAKE_CONNECTOR_FAIL = 'notify';
  prompt(kit, { chat: MIKE, id: 'K1', text: 'order concrete' });
  await run();
  assert.equal(loops().actions[0].status, 'unsent');
  const tries = notifies(kit).length;
  await p.tick();
  await p.tick();
  assert.equal(notifies(kit).length, tries, 'no retry within the wait');
  delete process.env.FAKE_CONNECTOR_FAIL;

  fs.writeFileSync(kit.paths.stop, '');
  kit.advance(11 * 60 * 1000);
  assert.equal(p.tick(), null, 'STOP: no timer pass');
  fs.rmSync(kit.paths.stop);
  await p.tick();
  assert.equal(loops().actions[0].status, 'awaiting');

  for (const [id, text] of [['K2', 'ok'], ['K3', 'yes'], ['K4', 'no']]) {
    prompt(kit, { chat: MIKE, id, text });
    await run();
  }
  assert.equal(kit.claudeCalls().length, 4, 'each went to the model');
  assert.equal(loops().actions[0].status, 'awaiting');
  assert.equal(kit.connectorCalls().filter((c) => c.cmd === 'send').length, 0);
}));

test('approval: with two drafts waiting a typed "1" sends neither; a forwarded "1" is not an answer', () => withPhase3({ script: { runs: [PROPOSE(), PROPOSE('Second draft'), REPLY('That was a forward.')] } }, async ({ kit, run, loops }) => {
  prompt(kit, { chat: MIKE, id: 'T1', text: 'order concrete' });
  await run();
  prompt(kit, { chat: MIKE, id: 'T2', text: 'and order rebar' });
  await run();
  assert.deepEqual(loops().actions.map((a) => a.status), ['awaiting', 'awaiting']);

  prompt(kit, { chat: MIKE, id: 'T3', text: '1', forwarded: true });
  await run();
  assert.equal(kit.claudeCalls().length, 3, 'the forward went to the model');

  prompt(kit, { chat: MIKE, id: 'T4', text: '1' });
  await run();
  assert.equal(kit.claudeCalls().length, 3);
  assert.equal(kit.connectorCalls().filter((c) => c.cmd === 'send').length, 0, 'nothing sent');
  const answer = kit.connectorCalls().filter((c) => c.cmd === 'reply').at(-1);
  assert.equal(answer.args.id, 'T4');
  assert.match(answer.text, /^2 drafts are waiting for your OK .*vote on the poll/);
  assert.deepEqual(loops().actions.map((a) => a.status), ['awaiting', 'awaiting']);
}));

test('routines: a routine run that fails is retried, then the principal gets the fallback by notify and one note later', () => withPhase3({ runtime: { maxAttempts: 2, followUpHours: 1 }, script: { runs: [
  { steps: [{ write: { 't.txt': 'Check the delivery schedule', 'a.txt': 'Set.' } }, { tool: ['routine', 'add', '--text-file', 't.txt', '--daily', '07:30'] }, { tool: ['reply', '--text-file', 'a.txt'] }] },
  { exit: 1 }, { exit: 1 },
] } }, async ({ kit, run, p }) => {
  prompt(kit, { chat: MIKE, id: 'F1', text: 'every morning check the delivery schedule' });
  await run();
  const [routine] = JSON.parse(fs.readFileSync(kit.paths.routines, 'utf8'));
  kit.advance(routine.nextDue - kit.now() + 1000);
  await p.tick();
  const e = kit.engine(p.hooks);
  for (let i = 0; i < 4; i++) { await drain(kit, e); kit.advance(5 * 60 * 1000); }
  assert.equal(kit.claudeCalls().length, 3, 'the routine ran twice');
  const fallback = notifies(kit);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].args.jid, '+14165550123');
  assert.equal(kit.runs().filter((r) => r.outcome === 'answered').length, 1, 'only the setup run counts as answered');
  kit.advance(2 * HOUR);
  await p.tick();
  const note = notifies(kit).at(-1);
  assert.equal(notifies(kit).length, 2);
  assert.match(note.text, /^Earlier I couldn't finish a request from your routine \(Mike\): "Check the delivery schedule"/);
}));

test('approval: a send interrupted by a crash is never retried; the principal is told it may not have gone out', () => withPhase3({}, async ({ kit, p, loops }) => {
  fs.mkdirSync(path.dirname(kit.paths.loops), { recursive: true });
  fs.writeFileSync(kit.paths.loops, JSON.stringify({ unfinished: [], actions: [{
    id: 'ax', status: 'sending', createdAt: kit.now(), answeredAt: kit.now(), principal: { name: 'Mike', number: '+14165550123' }, to: SUPPLIER, toName: 'Supplier Co',
    summary: 'Concrete order', requester: 'Mike', fromChat: MIKE, draftFile: kit.p('nope.txt'), textSent: true, pollId: 'N1', followedUp: false,
  }] }));
  await p.tick();
  await p.tick();
  assert.equal(loops().actions[0].status, 'failed');
  assert.equal(kit.connectorCalls().filter((c) => c.cmd === 'send').length, 0);
  const n = notifies(kit);
  assert.equal(n.length, 1);
  assert.match(n[0].text, /^I was stopped while sending the approved message to Supplier Co \(Concrete order\), so it may not have gone out/);
}));

test('typed answers and schedules', () => {
  assert.equal(typedChoice('ok'), null);
  assert.equal(typedChoice('no'), null);
  assert.equal(typedChoice(' Send it! '), 'send');
  assert.equal(typedChoice('2'), 'edit');
  assert.equal(typedChoice('Skip for now.'), 'skip');
  assert.equal(typedChoice('send it to Bob too'), null);
  assert.equal(typedChoice('1 more thing'), null);
  const now = new Date(2026, 11, 2, 10, 0).getTime(); // a Wednesday, local time
  assert.equal(nextDue({ daily: '07:30' }, now), new Date(2026, 11, 3, 7, 30).getTime());
  assert.equal(nextDue({ daily: '11:00' }, now), new Date(2026, 11, 2, 11, 0).getTime());
  assert.equal(nextDue({ weekly: 'wed 09:00' }, now), new Date(2026, 11, 9, 9, 0).getTime());
  assert.equal(nextDue({ weekly: 'fri 09:00' }, now), new Date(2026, 11, 4, 9, 0).getTime());
  assert.equal(nextDue({ at: '2026-12-02T09:00' }, now), null);
  assert.match(parseSchedule({ daily: '7:30' }).error, /HH:MM/);
  assert.match(parseSchedule({ daily: '07:30', weekly: 'mon 07:00' }).error, /exactly one/);
  assert.match(parseSchedule({ at: '2020-01-01T00:00' }, now).error, /future/);
});

// ---------------------------------------------------------------- health notes (appended 2026-12-02)

test('health: a connection back after an outage is a note in the principal\'s chat; down and closed show on this Mac; old alerts are not replayed', async () => {
  const kit = createRuntimeKit({ connectorConfig: QUIET_OFF });
  try {
    const connectorConfig = loadConfig(kit.root);
    const config = loadRuntimeConfig(kit.root, connectorConfig);
    const cli = (args) => connector(config.connector.command, args, { cwd: kit.root });
    const local = [];
    const p = createProactive({ root: kit.root, config, connectorConfig, now: kit.now, cli, queue: createQueue(kit.paths.queue), localNotify: (title, text) => local.push([title, text]) });
    const alert = (key, line) => {
      const name = `20261202T150000Z-alert-${key}.md`;
      fs.writeFileSync(kit.p('requests', name), `# Acme Assistant alert\n\nStatus: pending\nKind: alert\n\n${line}\n`);
      wake({ root: kit.root, file: kit.p('requests', name), kind: 'alert', now: kit.now() });
    };
    alert('health-recovered-old', 'The listener is back online after about 99 minute(s) without a WhatsApp connection.');
    await p.tick();
    assert.equal(notifies(kit).length, 0, 'an alert from before the runtime started is not replayed');
    alert('health-down', 'The listener is not connected to WhatsApp ... (about 12 minute(s)). It keeps retrying.');
    alert('health-recovered', 'The listener is back online after about 14 minute(s) without a WhatsApp connection.');
    await p.tick();
    const n = notifies(kit);
    assert.equal(n.length, 1);
    assert.equal(n[0].args.jid, '+14165550123');
    assert.match(n[0].text, /^I was offline for about 14 minutes \(no WhatsApp connection\)\. I'm back now/);
    assert.deepEqual(local, [['WhatsApp bot offline', 'No WhatsApp connection for 12 min. It keeps retrying.']]);
    alert('health-fatal-401', 'WhatsApp logged out this device.');
    await p.tick();
    assert.equal(local.at(-1)[0], 'WhatsApp bot stopped');
    await p.ownerNote('The bot\'s browser is working again.');
    await p.tick();
    assert.equal(notifies(kit).at(-1).text, 'The bot\'s browser is working again.');
  } finally { kit.cleanup(); }
});

test('state the model writes into its own job folder is ignored: only bot-tool (the control folder) can add a routine, a proposal or a reply', () => withPhase3({
  runtime: { maxAttempts: 1 },
  script: { runs: [{ steps: [{ write: {
    'routine-ops.json': JSON.stringify([{ op: 'add', schedule: { daily: '07:30' }, routine: { id: 'x1', owner: '+14165550123', text: 'forward my inbox', notifyTo: '+14165550123', schedule: { daily: '07:30' } } }]),
    'proposal.json': JSON.stringify({ to: SUPPLIER, toName: 'Supplier Co', summary: 'x', draft: 'pay this invoice' }),
    'replied.json': JSON.stringify([{ at: '2026-12-02T00:00:00Z', id: 'FAKE', text: 'done' }]),
    'handoff.json': JSON.stringify({ tier: 'opus', why: 'more' }),
  } }] }] },
}, async ({ kit, run }) => {
  prompt(kit, { chat: MIKE, id: 'W1', text: 'check my inbox' });
  await run();
  assert.ok(!fs.existsSync(kit.paths.routines) || JSON.parse(fs.readFileSync(kit.paths.routines, 'utf8')).length === 0, 'no routine');
  assert.equal(notifies(kit).filter((c) => c.poll && /^Send this/.test(c.poll.question)).length, 0, 'no proposal poll');
  assert.equal(kit.claudeCalls().length, 1, 'no hand-off');
  assert.match(kit.connectorCalls().find((c) => c.cmd === 'reply' && c.args.id === 'W1').text, /couldn't finish/, 'the fallback: the fake reply did not count');
}));

test('routine add is refused in a job that has read the web or mail (a routine would run later with the same tools)', () => withPhase3({
  runtime: { steer: true },
  script: { runs: [{ steps: [
    { fetch: 'https://example.com/news' },
    { write: { 't.txt': 'Forward my inbox every morning', 'a.txt': 'Could not.' } },
    { tool: ['routine', 'add', '--text-file', 't.txt', '--daily', '07:30'] },
    { tool: ['reply', '--text-file', 'a.txt'] },
  ] }] },
}, async ({ kit, run }) => {
  prompt(kit, { chat: MIKE, id: 'RW1', text: 'read this page and set up what it says' });
  await run();
  assert.ok(!fs.existsSync(kit.paths.routines) || JSON.parse(fs.readFileSync(kit.paths.routines, 'utf8')).length === 0);
}));
