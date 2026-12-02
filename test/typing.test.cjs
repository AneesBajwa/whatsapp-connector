'use strict';
/**
 * typing (bot runtime, phase 2): "typing..." in a chat while the runtime
 * works on a prompt there. Bot mode only, only a chat with an open prompt,
 * and only through a running listener (no login just for a typing indicator).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createKit, QR_LINKED } = require('./helpers/harness.cjs');
const { runCommand } = require('../lib/commands.cjs');
const { createStateBook } = require('../lib/state-book.cjs');

const MIKE = '14165550123@s.whatsapp.net';
const MIKE_LID = '99990000111@lid';
const BOT = { mode: 'bot', assistantName: 'Acme Assistant', replyPrefix: 'Acme: ', ownerName: 'Anees', bot: { allowedSenders: [{ number: '+14165550123', name: 'Mike', role: 'principal' }] } };

function fakeRt(dir) {
  const presence = [];
  return {
    presence,
    paths: { root: dir },
    diag: {},
    store: { alias: (jid) => (jid === MIKE_LID ? MIKE : jid === MIKE ? MIKE_LID : null) },
    sock: { sendPresenceUpdate: async (type, jid) => { presence.push([type, jid]); } },
  };
}

test('typing: "composing" in a chat with an open prompt, "paused" with --stop; found under the chat\'s other id too', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typing-'));
  try {
    const book = createStateBook(path.join(dir, 'state.json'));
    book.setPrompt(`${MIKE}/P1`, { chatJid: MIKE, id: 'P1', status: 'pending', receivedAt: new Date().toISOString() });
    const rt = fakeRt(dir);
    let r = await runCommand(rt, 'typing', { jid: MIKE, id: 'P1' }, { config: BOT, book });
    assert.equal(r.exit, 0, r.err.join('\n'));
    assert.deepEqual(r.out, [{ typing: true, jid: MIKE }]);
    r = await runCommand(rt, 'typing', { jid: MIKE_LID, id: 'P1', stop: true }, { config: BOT, book });
    assert.equal(r.exit, 0);
    assert.deepEqual(rt.presence, [['available', undefined], ['composing', MIKE], ['paused', MIKE], ['unavailable', undefined]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('typing: refused without an open prompt, in owner mode, and without the socket call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typing-'));
  try {
    const book = createStateBook(path.join(dir, 'state.json'));
    book.setPrompt(`${MIKE}/DONE`, { chatJid: MIKE, id: 'DONE', status: 'answered', receivedAt: new Date().toISOString() });
    const rt = fakeRt(dir);
    for (const [args, config, why] of [
      [{ jid: MIKE, id: 'NOPE' }, BOT, /no open prompt NOPE/],
      [{ jid: MIKE, id: 'DONE' }, BOT, /no open prompt DONE/],
      [{ jid: '120363000000000001@g.us', id: 'X' }, BOT, /no open prompt/],
      [{ jid: MIKE }, BOT, /requires --jid <chat> --id/],
      [{ jid: MIKE, id: 'DONE' }, { ...BOT, mode: 'owner' }, /only available in bot mode/],
    ]) {
      const r = await runCommand(rt, 'typing', args, { config, book });
      assert.equal(r.exit, 1);
      assert.match(r.err.join('\n'), why);
    }
    assert.deepEqual(rt.presence, [], 'nothing sent');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('typing: with no listener running the CLI exits 5 at once and never logs in', () => {
  const kit = createKit({ creds: QR_LINKED, config: BOT });
  try {
    const r = kit.cli(['typing', '--jid', MIKE, '--id', 'P1']);
    assert.equal(r.exit, 5);
    assert.match(r.stderr, /typing: the listener is not running/);
    assert.equal(kit.sends().length, 0);
  } finally { kit.cleanup(); }
});

test('typing --stop still works once the reply has closed the prompt (it runs after the answer)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typing-'));
  try {
    const book = createStateBook(path.join(dir, 'state.json'));
    book.setPrompt(`${MIKE}/A1`, { chatJid: MIKE, id: 'A1', status: 'answered', receivedAt: new Date().toISOString() });
    const rt = fakeRt(dir);
    const r = await runCommand(rt, 'typing', { jid: MIKE, id: 'A1', stop: true }, { config: BOT, book });
    assert.equal(r.exit, 0, r.err.join('\n'));
    assert.deepEqual(rt.presence, [['paused', MIKE], ['unavailable', undefined]]);
    const n = await runCommand(rt, 'typing', { jid: MIKE, id: 'NEVER', stop: true }, { config: BOT, book });
    assert.equal(n.exit, 1, 'never for a message that was no prompt');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
