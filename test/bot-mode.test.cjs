'use strict';
/**
 * Offline tests for bot mode: the linked account is the assistant, and
 * prompts come from other people on an allowlist. Also: the configurable
 * assistant name, and proof that owner mode still writes the same text.
 * Stubbed library, temp folders, no WhatsApp.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createKit, waMessage, waitUntil, cliAsync, QR_LINKED, KIT_ROOT } = require('./helpers/harness.cjs');
const { renderAll } = require('./helpers/golden-inputs.cjs');

const GOLDEN = path.join(__dirname, 'fixtures', 'owner-golden');
const GROUP = '120363000000000001@g.us';
const OTHER_GROUP = '120363000000000999@g.us';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- owner mode is unchanged

test('owner mode: request, watch, escalation, alert and event text is unchanged with the default assistantName', () => {
  const out = renderAll(path.join(KIT_ROOT, 'lib'));
  assert.deepEqual(Object.keys(out).sort(), fs.readdirSync(GOLDEN).sort());
  for (const [name, text] of Object.entries(out)) {
    assert.equal(text, fs.readFileSync(path.join(GOLDEN, name), 'utf8'), name);
  }
});

// The text the fixtures cannot reach (it is built inside the engine and the
// CLI): written here against untouched main, word for word.
test('owner mode: the expiry alert and the CLI refusals read exactly as before', async () => {
  const kit = createKit({
    creds: QR_LINKED,
    config: { ownerName: 'Alex', watchlist: [{ jid: GROUP, name: 'Test Group' }], expireAfterMinutes: 0.03 },
  });
  const listener = kit.startListener();
  try {
    await waitUntil(async () => kit.exists('listener.sock') && (await cliAsync(kit, ['status'])).result?.connected === true,
      { what: 'listener to connect', timeout: 10000 });
    const refused = await cliAsync(kit, ['reply', '--jid', GROUP, '--id', 'NOPE', '--text', 'x']);
    assert.ok(refused.stderr.includes(`reply: NOPE is not a prompt from Alex in ${GROUP}; Muse only replies to the owner's own @agent prompts`), refused.stderr);
    const watch = await cliAsync(kit, ['watchlist', 'add', '--jid', GROUP]);
    assert.ok(watch.stderr.includes('watchlist add: Muse already listens for @agent in every chat ("allChats" is on in muse-config.json). The watchlist only applies when allChats is false.'), watch.stderr);
    kit.queue([waMessage({ chat: GROUP, id: 'P1', text: '@agent anyone there?', fromMe: true })]);
    const alertFile = await waitUntil(
      () => kit.exists('requests') && fs.readdirSync(kit.path('requests')).find((f) => f.includes('-alert-expired')),
      { what: 'expiry alert', timeout: 15000 },
    );
    const alert = fs.readFileSync(kit.path(`requests/${alertFile}`), 'utf8').split('\n');
    assert.deepEqual(alert.slice(0, 7), [
      '# Muse alert: no answer in Test Group',
      '',
      'Status: pending',
      'Kind: alert',
      'Needs approval: no. Tell Alex in the Muse app.',
      '',
      "Muse did not answer Alex's @agent prompt in Test Group within 0 minutes, so the prompt now shows ⌛.",
    ]);
    assert.equal(alert.at(-2), 'Check that Muse is running and the requests hook is set up. The prompt can still be answered with `reply`.');
  } finally {
    await listener.stop();
    kit.cleanup();
  }
});
