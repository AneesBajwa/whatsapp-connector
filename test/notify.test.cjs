'use strict';
/**
 * notify (bot runtime, phase 3): the assistant starts a message, but only to
 * a principal's own 1:1 chat, within a daily cap, outside quiet hours.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createKit, QR_LINKED } = require('./helpers/harness.cjs');
const { inQuietHours, checkProactive } = require('../lib/notify.cjs');

const MIKE = '14165550123@s.whatsapp.net';
const BOT = (proactive = { quietHours: null }) => ({
  mode: 'bot', assistantName: 'Acme Assistant', replyPrefix: 'Acme: ', ownerName: 'Anees', proactive,
  bot: { allowedSenders: [{ number: '+14165550123', name: 'Mike', role: 'principal' }, { number: '+14165550124', name: 'Sara', role: 'member' }] },
});

function withKit(config, fn) {
  const kit = createKit({ creds: QR_LINKED, config });
  try { return fn(kit); } finally { kit.cleanup(); }
}

test('notify: a text goes to the principal\'s 1:1 chat with the reply prefix', () => withKit(BOT(), (kit) => {
  for (const jid of ['+14165550123', MIKE]) {
    const r = kit.cli(['notify', '--jid', jid, '--text', 'Your 7am pour reminder.']);
    assert.equal(r.exit, 0, r.stderr);
    assert.equal(r.result.jid, MIKE);
    assert.equal(r.result.kind, 'text');
  }
  const sends = kit.sends();
  assert.equal(sends.length, 2);
  assert.equal(sends[0].jid, MIKE);
  assert.equal(sends[0].content.text, 'Acme: Your 7am pour reminder.');
  assert.equal(sends[0].quoted, undefined, 'not a reply to anything');
}));

test('notify: a single-choice poll', () => withKit(BOT(), (kit) => {
  const file = kit.path('poll.json');
  fs.writeFileSync(file, JSON.stringify({ question: 'Send the draft to Supplier Co?', options: ['Send it', 'Edit it first', 'Skip for now'] }));
  const r = kit.cli(['notify', '--jid', MIKE, '--poll-file', file]);
  assert.equal(r.exit, 0, r.stderr);
  assert.deepEqual(r.result.poll, ['Send it', 'Edit it first', 'Skip for now']);
  assert.deepEqual(kit.sends()[0].content.poll, { name: 'Send the draft to Supplier Co?', values: ['Send it', 'Edit it first', 'Skip for now'], selectableCount: 1 });
  fs.writeFileSync(file, JSON.stringify({ question: 'Q?', options: ['only one'] }));
  assert.match(kit.cli(['notify', '--jid', MIKE, '--poll-file', file]).stderr, /2-12 "options"/);
}));

test('notify: never to a member, a stranger, a group, or in owner mode', () => {
  withKit(BOT(), (kit) => {
    for (const jid of ['+14165550124', '14165550124@s.whatsapp.net', '+19995550000', '120363000000000001@g.us', '900000000001234@lid']) {
      const r = kit.cli(['notify', '--jid', jid, '--text', 'hi']);
      assert.equal(r.exit, 1, jid);
      assert.match(r.stderr, /not a principal's own chat/, jid);
    }
    assert.equal(kit.sends().length, 0);
  });
  withKit(undefined, (kit) => {
    const r = kit.cli(['notify', '--jid', MIKE, '--text', 'hi']);
    assert.equal(r.exit, 1);
    assert.match(r.stderr, /only available in bot mode/);
    assert.equal(kit.sends().length, 0);
  });
});

test('notify: the daily cap, and quiet hours (exit 4, nothing sent)', () => {
  withKit(BOT({ maxPerDay: 1, quietHours: null }), (kit) => {
    assert.equal(kit.cli(['notify', '--jid', MIKE, '--text', 'one']).exit, 0);
    const r = kit.cli(['notify', '--jid', MIKE, '--text', 'two']);
    assert.equal(r.exit, 1);
    assert.match(r.stderr, /daily limit reached \(1 in 24 hours\)/);
    assert.equal(kit.sends().length, 1);
  });
  const now = new Date();
  const hh = (h) => `${String((h + 24) % 24).padStart(2, '0')}:00`;
  withKit(BOT({ quietHours: { start: hh(now.getHours()), end: hh(now.getHours() + 2) } }), (kit) => {
    const r = kit.cli(['notify', '--jid', MIKE, '--text', 'late']);
    assert.equal(r.exit, 4);
    assert.match(r.stderr, /quiet hours/);
    assert.equal(kit.sends().length, 0);
  });
});

test('notify: quiet hours may cross midnight; settings are checked', () => {
  const at = (h, m = 0) => new Date(2026, 11, 2, h, m);
  const night = { start: '21:00', end: '07:00' };
  assert.equal(inQuietHours(night, at(22)), true);
  assert.equal(inQuietHours(night, at(3)), true);
  assert.equal(inQuietHours(night, at(7)), false);
  assert.equal(inQuietHours(night, at(12)), false);
  assert.equal(inQuietHours({ start: '12:00', end: '13:00' }, at(12, 30)), true);
  assert.equal(inQuietHours(null, at(3)), false);
  assert.deepEqual(checkProactive(undefined), { maxPerDay: 20, quietHours: { start: '21:00', end: '07:00' } });
  assert.throws(() => checkProactive({ quietHours: { start: '9pm', end: '07:00' } }), /quietHours/);
  assert.throws(() => checkProactive({ maxPerDay: -1 }), /maxPerDay/);
});
