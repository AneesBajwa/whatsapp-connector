'use strict';
/**
 * progress (bot runtime): what the runtime is doing on a prompt, in that
 * prompt's chat: a status line it edits in place, and page screenshots.
 * Listener only; new messages only while the prompt is open; edits only of
 * the prompt's own progress messages; hidden from `read` and from the next
 * request's context; never counted toward sendsPerHour / editsPerHour.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createKit, waMessage, waitUntil, cliAsync, QR_LINKED } = require('./helpers/harness.cjs');

const MIKE = '14165550123@s.whatsapp.net';
const CONFIG = {
  mode: 'bot', assistantName: 'Acme Assistant', replyPrefix: 'Acme: ', ownerName: 'Anees', proactive: { quietHours: null },
  limits: { sendsPerHour: 1, editsPerHour: 1 },
  bot: { allowedSenders: [{ number: '+14165550123', name: 'Mike', role: 'principal' }] },
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const requestFiles = (kit) => (kit.exists('requests')
  ? fs.readdirSync(kit.path('requests')).filter((f) => f.endsWith('.md') && !f.includes('-lifecycle-') && !f.includes('-alert-')) : []);

async function withPrompt(fn) {
  const kit = createKit({ creds: QR_LINKED, config: CONFIG });
  const listener = kit.startListener({});
  try {
    await waitUntil(async () => kit.exists('listener.sock') && (await cliAsync(kit, ['status'])).result?.connected === true, { what: 'listener', timeout: 10000 });
    kit.queue([waMessage({ chat: MIKE, id: 'P1', text: 'check the permit portal', name: 'Mike' })]);
    await waitUntil(() => requestFiles(kit).length === 1, { what: 'request' });
    await fn(kit);
  } finally {
    await listener.stop();
    kit.cleanup();
  }
}

test('progress: a status line, edited in place, and a screenshot, in the prompt\'s chat; prefixed; outside the hourly send/edit limits', () => withPrompt(async (kit) => {
  const s = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--text', '⏳ Working (0:10)\n• Opening example.com']);
  assert.equal(s.exit, 0, s.stderr);
  assert.equal(s.result.kind, 'text');
  const id = s.result.id;
  const e = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--edit', id, '--text', '⏳ Working (0:20)\n• Reading the page']);
  assert.equal(e.exit, 0, e.stderr);
  const e2 = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--edit', id, '--text', '⏳ Working (0:30)']);
  assert.equal(e2.exit, 0, e2.stderr);
  fs.writeFileSync(kit.path('shot.png'), PNG);
  const i = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--file', kit.path('shot.png'), '--caption', '🌐 example.com']);
  assert.equal(i.exit, 0, i.stderr);
  const sends = kit.sends().filter((x) => x.jid === MIKE && !x.content.react);
  assert.equal(sends[0].content.text, 'Acme: ⏳ Working (0:10)\n• Opening example.com');
  assert.equal(sends[1].content.text, 'Acme: ⏳ Working (0:20)\n• Reading the page');
  assert.equal(sends[1].content.edit.id, id);
  assert.equal(sends[3].content.caption, 'Acme: 🌐 example.com');
  assert.ok(sends[3].content.image, 'an image');
}));

test('progress: hidden from read and from the next request\'s context; the conversation is not', () => withPrompt(async (kit) => {
  const s = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--text', 'STATUS-LINE-XYZ']);
  assert.equal(s.exit, 0, s.stderr);
  const r = await cliAsync(kit, ['reply', '--jid', MIKE, '--id', 'P1', '--text', 'the permit is approved']);
  assert.equal(r.exit, 0, r.stderr);
  const read = await cliAsync(kit, ['read', '--jid', MIKE, '--cached']);
  const texts = read.result.messages.map((m) => m.text);
  assert.ok(texts.some((t) => /permit is approved/.test(t || '')));
  assert.ok(!texts.some((t) => /STATUS-LINE-XYZ/.test(t || '')), 'progress line not in read');
  kit.queue([waMessage({ chat: MIKE, id: 'P2', text: 'and the inspection?', name: 'Mike' })]);
  await waitUntil(() => requestFiles(kit).length === 2, { what: 'second request' });
  const second = requestFiles(kit).map((f) => fs.readFileSync(kit.path(`requests/${f}`), 'utf8')).find((t) => /inspection/.test(t));
  assert.match(second, /permit is approved/);
  assert.doesNotMatch(second, /STATUS-LINE-XYZ/);
}));

test('progress: no new messages once the prompt is answered, but its own status line can still be edited; other ids and other prompts refused', () => withPrompt(async (kit) => {
  const s = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--text', 'working']);
  assert.equal(s.exit, 0, s.stderr);
  const r = await cliAsync(kit, ['reply', '--jid', MIKE, '--id', 'P1', '--text', 'done']);
  assert.equal(r.exit, 0, r.stderr);
  const late = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--text', 'late']);
  assert.notEqual(late.exit, 0);
  assert.match(late.stderr, /no open prompt P1/);
  const fin = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--edit', s.result.id, '--text', '✓ Finished in 0:42']);
  assert.equal(fin.exit, 0, fin.stderr);
  const other = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'P1', '--edit', 'NOTMINE', '--text', 'x']);
  assert.match(other.stderr, /not a progress message of prompt P1/);
  const none = await cliAsync(kit, ['progress', '--jid', MIKE, '--id', 'NOPE', '--text', 'x']);
  assert.match(none.stderr, /no open prompt NOPE/);
}));

test('progress: refused in owner mode; with no listener it exits 5', async () => {
  const kit = createKit({ creds: QR_LINKED, config: { ...CONFIG, mode: 'owner' } });
  try {
    const r = kit.cli(['progress', '--jid', MIKE, '--id', 'P1', '--text', 'x']);
    assert.equal(r.exit, 5);
    assert.equal(kit.sends().length, 0);
  } finally { kit.cleanup(); }
});
