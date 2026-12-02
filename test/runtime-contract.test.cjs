'use strict';
/**
 * The connector side of what the bot runtime relies on, through the real
 * listener (stubbed library): ⏳ on a waiting prompt leaves it answerable and
 * reads back as "in_progress" with the runtime's own parser; `typing` reaches
 * the socket with the prompt found (config and state book passed over IPC).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createKit, waitUntil, cliAsync, QR_LINKED } = require('./helpers/harness.cjs');
const { requestStatus } = require('../runtime/lib/request.cjs');

const MIKE_PN = '14165550123@s.whatsapp.net';
const BOT_CONFIG = {
  mode: 'bot', assistantName: 'Acme Assistant', replyPrefix: 'Acme: ', ownerName: 'Anees',
  bot: { allowedSenders: [{ number: '+14165550123', name: 'Mike', role: 'principal' }] },
};

const requestFiles = (kit) => (kit.exists('requests')
  ? fs.readdirSync(kit.path('requests')).filter((f) => f.endsWith('.md') && !f.includes('-lifecycle-') && !f.includes('-alert-')) : []);
const reactions = (kit) => kit.sends().filter((s) => s.content.react).map((s) => s.content.react.text);
const dm = (from, id, text) => ({ key: { remoteJid: from, id, fromMe: false }, pushName: 'Mike', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text } });

async function withBot(fn) {
  const kit = createKit({ creds: QR_LINKED, config: BOT_CONFIG });
  const listener = kit.startListener({});
  try {
    await waitUntil(async () => kit.exists('listener.sock') && (await cliAsync(kit, ['status'])).result?.connected === true, { what: 'listener to connect', timeout: 10000 });
    kit.queue([dm(MIKE_PN, 'D1', 'when is the concrete pour?')]);
    await waitUntil(() => requestFiles(kit).length >= 1 && reactions(kit).includes('👀'), { what: 'request + 👀' });
    await fn(kit, kit.path(`requests/${requestFiles(kit)[0]}`));
  } finally {
    await listener.stop();
    kit.cleanup();
  }
}

test('⏳ on a waiting prompt: the runtime reads "in_progress", and the prompt can still be answered', () => withBot(async (kit, file) => {
  assert.equal(requestStatus(file), 'pending');
  const r = await cliAsync(kit, ['react', '--jid', MIKE_PN, '--id', 'D1', '--emoji', '⏳']);
  assert.equal(r.exit, 0, r.stderr);
  assert.equal(requestStatus(file), 'in_progress');
  const a = await cliAsync(kit, ['reply', '--jid', MIKE_PN, '--id', 'D1', '--text', 'Thursday at 7.']);
  assert.equal(a.exit, 0, a.stderr);
  assert.equal(requestStatus(file), 'answered');
}));

test('typing over the listener finds the open prompt and reaches the socket', () => withBot(async (kit) => {
  // The stub library has no sendPresenceUpdate, so getting this far shows the
  // listener passed the config (bot mode) and the state book (prompt found).
  for (const extra of [[], ['--stop']]) {
    const t = await cliAsync(kit, ['typing', '--jid', MIKE_PN, '--id', 'D1', ...extra]);
    assert.equal(t.exit, 1);
    assert.match(t.stderr, /typing: this connection cannot send a typing indicator/);
  }
  const n = await cliAsync(kit, ['typing', '--jid', MIKE_PN, '--id', 'NOPE']);
  assert.match(n.stderr, /no open prompt NOPE/);
}));
