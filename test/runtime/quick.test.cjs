'use strict';
/**
 * Quick words ("help", "status", "usage") answered by the runtime with no
 * model; the "Stop one?" poll; the "Try again?" poll after a request fails for
 * good; the first-message hello; the phone-length answer rule. Fake Claude and
 * fake connector (a poll's vote comes from FAKE_CONNECTOR_VOTE).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createRuntimeKit, drain, MIKE, SARA } = require('./kit.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');
const { quickCommand, statusText, stopPoll } = require('../../runtime/lib/quick.cjs');

const LIVE = { steer: true, progress: { enabled: true, firstAfterSeconds: 1, intervalSeconds: 5, screenshots: false, screenshotEverySeconds: 10, maxScreenshots: 30 } };
const REPLY = (text = 'Done.') => ({ steps: [{ write: { 'answer.txt': text } }, { tool: ['reply', '--text-file', 'answer.txt'] }] });
const SLOW = { steps: [{ say: 'Working on it.' }, { sleepMs: 20000 }, { write: { 'a.txt': 'late' } }, { tool: ['reply', '--text-file', 'a.txt'] }] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enqueue = (kit, req) => wake({ root: kit.root, file: req.file, kind: 'question', now: kit.now() });
const SARA_FROM = 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>';

async function withKit(opts, fn) {
  const kit = createRuntimeKit(opts);
  try { await fn(kit); } finally { delete process.env.FAKE_CONNECTOR_VOTE; kit.cleanup(); }
}

test('quick words: whole short messages only', () => {
  for (const t of ['help', 'Help!', 'what can you do?', 'menu']) assert.equal(quickCommand(t), 'help', t);
  for (const t of ['status', 'What are you working on?', "what's running", 'Are you busy?']) assert.equal(quickCommand(t), 'status', t);
  for (const t of ['usage', 'Usage today', 'limits']) assert.equal(quickCommand(t), 'usage', t);
  for (const t of ['help me write an email', "what's my status at work?", 'stop', '', 'usage of the word "irregardless"']) assert.equal(quickCommand(t), null, t);
  assert.equal(statusText({ tasks: [], queued: 0, now: 0 }), "Nothing right now: I'm free. Send me something to do.");
  assert.deepEqual(stopPoll([{ label: 'book the inspection' }, { label: 'find a plumber' }]).options, ['Stop 1: book the inspection', 'Stop 2: find a plumber', 'Keep going']);
});

test('help and usage: answered at once with no model and no daily-cap run; a member\'s "usage" goes to the model', () => withKit({ script: { runs: [REPLY('You get a fair share.')] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ id: 'H1', text: 'help' }));
  kit.advance(10000);
  await drain(kit, e);
  enqueue(kit, kit.request({ id: 'U1', text: 'Usage today?' }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 0, 'no model');
  const replies = kit.connectorCalls().filter((c) => c.cmd === 'reply');
  assert.equal(replies[0].args.id, 'H1');
  assert.match(replies[0].text, /^I'm Acme Assistant\./);
  assert.match(replies[0].text, /Draft and send messages to people for you/, 'a principal hears what principals get');
  assert.match(replies[0].text, /Quick words: "status".*"usage"/);
  assert.equal(replies[1].args.id, 'U1');
  assert.match(replies[1].text, /Today so far.*\n• Quick \(Haiku\): 0 of \d+\n• Standard \(Sonnet\): 0 of \d+/);
  assert.deepEqual(kit.runs().map((r) => [r.outcome, r.cmd]), [['quick', 'help'], ['quick', 'usage']]);
  assert.deepEqual(e.usage(), { date: '2026-12-02', haiku: 0, sonnet: 0, opus: 0 });
  enqueue(kit, kit.request({ id: 'U2', chat: SARA, text: 'usage', from: SARA_FROM }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 1, 'a member\'s "usage" is an ordinary message');
}));

test('status while a run works: the task list, a "Stop one?" poll; a vote on it stops that run', () => withKit({ runtime: LIVE, script: { runs: [SLOW] } }, async (kit) => {
  enqueue(kit, kit.request({ id: 'P1', text: 'book the inspection' }));
  const e = kit.engine({});
  kit.advance(9000);
  assert.equal(e.tick().length, 1);
  await sleep(300);
  enqueue(kit, kit.request({ id: 'S1', text: 'what are you working on?' }));
  e.tick();
  await sleep(1500);
  const calls = kit.connectorCalls();
  const status = calls.find((c) => c.cmd === 'reply' && c.args.id === 'S1');
  assert.ok(status, 'status answered while the run works');
  assert.match(status.text, /^Working on one task:\n1\. book the inspection · 0:0\d/);
  const poll = calls.find((c) => c.cmd === 'notify' && c.poll);
  assert.deepEqual(poll.poll, { question: 'Stop one of these?', options: ['Stop 1: book the inspection', 'Keep going'] });
  assert.equal(kit.claudeCalls().length, 1, 'the status never reached the model, nor the run (no steer)');
  process.env.FAKE_CONNECTOR_VOTE = 'Stop 1: book the inspection';
  kit.advance(6000);
  const t = Date.now();
  e.tick();
  await sleep(800);
  await e.idle();
  assert.ok(Date.now() - t < 8000, 'stopped without waiting for the run');
  const stopped = kit.connectorCalls().find((c) => c.cmd === 'reply' && c.args.id === 'P1');
  assert.equal(stopped.text, 'Stopped, as you asked.');
  assert.deepEqual(kit.runs().map((r) => r.outcome).sort(), ['quick', 'stopped']);
  assert.equal(kit.queued().length, 0);
}));

test('a request that fails for good: the fallback, then a "Try again?" poll; "Try again" reruns it with the original request, answered as a new message', () => withKit({ runtime: { maxAttempts: 1 }, script: { runs: [{ exit: 1, stderr: 'boom' }, REPLY('Found it the second time.')] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ id: 'F1', text: 'find the permit number', attachments: [{ name: 'scan.pdf', mimetype: 'application/pdf' }] }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.runs().at(-1).outcome, 'failed');
  const calls = kit.connectorCalls();
  assert.match(calls.find((c) => c.cmd === 'reply' && c.args.id === 'F1').text, /couldn't finish/);
  const poll = calls.find((c) => c.cmd === 'notify' && c.poll);
  assert.deepEqual(poll.poll, { question: 'Try that again?', options: ['Try again', 'No thanks'] });
  assert.equal(poll.args.jid, MIKE);
  process.env.FAKE_CONNECTOR_VOTE = 'Try again';
  for (let i = 0; i < 10 && !kit.queued().length; i++) { kit.advance(6000); e.tick(); await sleep(300); } // votes are read in the background
  assert.equal(kit.queued().length, 1, 'the vote queued a rerun');
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 2, 'ran again');
  const answer = kit.connectorCalls().filter((c) => c.cmd === 'notify' && !c.poll).pop();
  assert.equal(answer.args.jid, MIKE);
  assert.match(answer.text || answer.args.text || '', /Found it the second time\./);
  const dir = path.join(kit.paths.jobs, fs.readdirSync(kit.paths.jobs).find((d) => d.startsWith('2') && d.includes('retry__')));
  assert.match(fs.readFileSync(path.join(dir, 'request.md'), 'utf8'), /Mike asked you to try again[\s\S]*> find the permit number/);
  assert.match(fs.readFileSync(path.join(dir, 'original-request.md'), 'utf8'), /Message ID: `F1`/);
  assert.ok(fs.existsSync(path.join(dir, 'files', 'F1', 'scan.pdf')), 'with its attachments');
  assert.equal(kit.connectorCalls().filter((c) => c.cmd === 'notify' && c.poll).length, 1, 'no second poll');
}));

test('a member\'s failed request gets the fallback but no poll (polls go only to a principal\'s own chat)', () => withKit({ runtime: { maxAttempts: 1 }, script: { runs: [{ exit: 1, stderr: 'boom' }] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ id: 'F2', chat: SARA, text: 'find it', from: SARA_FROM }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.connectorCalls().filter((c) => c.cmd === 'notify').length, 0);
}));

test('first message from a sender: the run is told to say hello and mention "help"; later ones are not; answers stay phone-length', () => withKit({ script: { runs: [REPLY('Hi!'), REPLY('Sure.')] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ id: 'W1', chat: SARA, text: 'hi there', from: SARA_FROM }));
  kit.advance(10000);
  await drain(kit, e);
  enqueue(kit, kit.request({ id: 'W2', chat: SARA, text: 'and another thing', from: SARA_FROM }));
  kit.advance(10000);
  await drain(kit, e);
  const instr = fs.readdirSync(kit.paths.jobs).sort().map((d) => fs.readFileSync(path.join(kit.paths.jobs, d, 'instructions.md'), 'utf8'));
  assert.match(instr[0], /## First message\nThis is the first time Sara has written to you\. Start your reply with one short hello: you are Acme Assistant, and they can write "help"/);
  assert.doesNotMatch(instr[1], /## First message/);
  assert.match(instr[1], /fits on a phone screen[\s\S]*Want the details\?/);
}));

test('a Stop that lands between two runs (a hand-off waiting in the queue) drops the queued run and says "Stopped"', () => withKit({ script: { runs: [{ steps: [{ tool: ['handoff', '--tier', 'opus', '--why', 'needs more'] }] }, REPLY('should not run')] } }, async (kit) => {
  enqueue(kit, kit.request({ id: 'G1', text: 'plan my trip' }));
  const e = kit.engine();
  kit.advance(10000);
  e.tick();
  await e.idle();
  const files = kit.queued();
  assert.equal(files.length, 1, 'the hand-off is queued');
  const waiting = files.map((f) => JSON.parse(fs.readFileSync(path.join(kit.paths.queue, f), 'utf8')));
  assert.equal(waiting[0].tier, 'opus');
  assert.equal(e.stop(waiting[0].key), true);
  for (let i = 0; i < 20 && !kit.connectorCalls().some((c) => c.cmd === 'reply'); i++) await sleep(50);
  assert.equal(kit.queued().length, 0);
  const reply = kit.connectorCalls().find((c) => c.cmd === 'reply');
  assert.equal(reply.args.id, 'G1');
  assert.equal(reply.text, 'Stopped, as you asked.');
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 1, 'the stronger model never ran');
  assert.equal(kit.runs().at(-1).outcome, 'stopped');
  assert.equal(e.stop(waiting[0].key), false, 'nothing left to stop');
}));

test('a Stop while the stronger model\'s run is starting (in flight, not yet running) is kept: that run never starts', () => withKit({ script: { runs: [{ steps: [{ tool: ['handoff', '--tier', 'opus', '--why', 'needs more'] }] }, REPLY('should not run')] } }, async (kit) => {
  enqueue(kit, kit.request({ id: 'G2', text: 'plan my trip' }));
  const e = kit.engine();
  kit.advance(10000);
  e.tick();
  await e.idle();
  const [waiting] = kit.queued().map((f) => JSON.parse(fs.readFileSync(path.join(kit.paths.queue, f), 'utf8')));
  kit.advance(10000);
  assert.equal(e.tick().length, 1, 'the opus run is starting');
  assert.equal(e.stop(waiting.key), true, 'taken while it starts');
  await e.idle();
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 1, 'the stronger model never ran');
  assert.equal(kit.connectorCalls().find((c) => c.cmd === 'reply' && c.args.id === 'G2').text, 'Stopped, as you asked.');
  assert.equal(kit.queued().length, 0);
}));

test('a Stop on a queued hand-off also ends the messages batched with it (✅), so none starts on its own later', () => withKit({ script: { runs: [{ steps: [{ tool: ['handoff', '--tier', 'opus', '--why', 'needs more'] }] }, REPLY('should not run')] } }, async (kit) => {
  enqueue(kit, kit.request({ id: 'B1', text: 'plan my trip' }));
  enqueue(kit, kit.request({ id: 'B2', text: 'and book the hotel' }));
  const e = kit.engine();
  kit.advance(10000);
  e.tick();
  await e.idle();
  const queued = kit.queued().map((f) => JSON.parse(fs.readFileSync(path.join(kit.paths.queue, f), 'utf8')));
  const primary = queued.find((j) => j.tier === 'opus');
  assert.deepEqual(primary.batchKeys.length, 1, 'B2 went with it');
  assert.equal(e.stop(primary.key), true);
  for (let i = 0; i < 20 && !kit.connectorCalls().some((c) => c.cmd === 'react' && c.args.emoji === '✅'); i++) await sleep(50);
  assert.equal(kit.queued().length, 0, 'nothing left to start');
  const sib = queued.find((x) => x.key === primary.batchKeys[0]);
  assert.ok(kit.connectorCalls().some((c) => c.cmd === 'react' && c.args.id === sib.promptId && c.args.emoji === '✅'), 'the batched message is ✅');
  assert.equal(kit.connectorCalls().find((c) => c.cmd === 'reply').args.id, primary.promptId, '"Stopped" answers the task');
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 1);
}));
