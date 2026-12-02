'use strict';
/**
 * What the sender sees while they wait: "typing..." during a run, and ⏳ on a
 * prompt held by a Claude usage limit.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { createRuntimeKit, drain, MIKE } = require('./kit.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');
const { createQueue } = require('../../runtime/lib/queue.cjs');

const REPLY = { steps: [{ write: { 'a.txt': 'Done.' } }, { tool: ['reply', '--text-file', 'a.txt'] }] };

async function withKit(opts, fn) {
  const kit = createRuntimeKit(opts);
  try { await fn(kit); } finally { kit.cleanup(); }
}
function prompt(kit, opts) {
  const req = kit.request(opts);
  wake({ root: kit.root, file: req.file, kind: 'question', now: kit.now() });
  kit.advance(10000);
  return req;
}
const calls = (kit, cmd) => kit.connectorCalls().filter((c) => c.cmd === cmd);

test('typing: shown in the prompt\'s chat when a run starts, cleared when it ends', () => withKit({ runtime: { typing: true }, script: { runs: [{ sleepMs: 300, ...REPLY }] } }, async (kit) => {
  prompt(kit, { chat: MIKE, id: 'T1', text: 'when is the pour?' });
  await drain(kit, kit.engine());
  const t = calls(kit, 'typing');
  assert.deepEqual(t.map((c) => [c.args.jid, c.args.id, !!c.args.stop]), [[MIKE, 'T1', false], [MIKE, 'T1', true]]);
  const order = kit.connectorCalls().map((c) => c.cmd);
  assert.ok(order.indexOf('typing') < order.indexOf('reply'), 'typing before the answer');
}));

test('typing: a failure (no listener) ends it for the run, which still answers; routines show none', () => withKit({ runtime: { typing: true }, script: { runs: [REPLY, REPLY] } }, async (kit) => {
  process.env.FAKE_CONNECTOR_FAIL = 'typing';
  prompt(kit, { chat: MIKE, id: 'F1', text: 'hello' });
  await drain(kit, kit.engine());
  delete process.env.FAKE_CONNECTOR_FAIL;
  assert.equal(calls(kit, 'typing').length, 1, 'one try, no --stop after a failure');
  assert.equal(kit.runs().at(-1).outcome, 'answered');

  createQueue(kit.paths.queue).add({ key: 'routine__r1__1', kind: 'routine', chat: MIKE, promptId: null, routineId: 'r1', text: 'summary', notifyTo: '+14165550123', principalName: 'Mike', tier: 'haiku', receivedAt: kit.now(), hops: 0, attempts: 0 });
  await drain(kit, kit.engine());
  assert.equal(calls(kit, 'typing').length, 1, 'no typing for a routine');
}));

test('usage limit: each waiting prompt gets ⏳ once and stays queued (not dropped as no longer pending); answered when the limit lifts', () => withKit({ runtime: { heldSignal: true }, script: { runs: [{ exit: 1, stderr: 'Claude AI usage limit reached|1796200000' }, REPLY, REPLY] } }, async (kit) => {
  const e = kit.engine();
  prompt(kit, { chat: MIKE, id: 'U1', text: 'first' });
  await drain(kit, e);
  assert.equal(e.held(), 'usage-limit');
  prompt(kit, { chat: '14165550124@s.whatsapp.net', id: 'U2', text: 'second', from: 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>' });
  e.tick(); await e.idle();
  e.tick(); await e.idle();
  const hour = calls(kit, 'react').filter((c) => c.args.emoji === '⏳').map((c) => c.args.id).sort();
  assert.deepEqual(hour, ['U1', 'U2'], 'once each, however many ticks');
  assert.equal(kit.queued().length, 2);
  assert.ok(createQueue(kit.paths.queue).list().every((j) => j.signalled));
  assert.ok(!calls(kit, 'reply').length, 'no fallback reply');

  kit.advance(31 * 60000);
  await drain(kit, e);
  assert.deepEqual(kit.runs().slice(-2).map((r) => r.outcome), ['answered', 'answered'], 'in_progress prompts still run');
  assert.deepEqual(kit.queued(), []);
}));

test('usage limit: a failed ⏳ is not retried on every tick', () => withKit({ runtime: { heldSignal: true }, script: { runs: [{ exit: 1, stderr: 'Claude AI usage limit reached|1796200000' }] } }, async (kit) => {
  const e = kit.engine();
  prompt(kit, { chat: MIKE, id: 'X1', text: 'first' });
  process.env.FAKE_CONNECTOR_FAIL = 'react';
  try {
    await drain(kit, e);
    for (let i = 0; i < 5; i++) { kit.advance(60000); e.tick(); await e.idle(); }
  } finally { delete process.env.FAKE_CONNECTOR_FAIL; }
  assert.equal(calls(kit, 'react').length, 1);
  assert.equal(e.held(), 'usage-limit');
  assert.equal(kit.queued().length, 1, 'still queued');
}));
