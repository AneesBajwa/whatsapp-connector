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

// ---------------------------------------------------------------- config

const { loadConfig, saveWatchlist } = require('../lib/config.cjs');

const SENDERS = [
  { number: '+14165550123', name: 'Mike', role: 'principal' },
  { number: '+14165550124', name: 'Sara', role: 'member' },
];
const BOT_CONFIG = {
  mode: 'bot', assistantName: 'Acme Assistant', replyPrefix: 'Acme: ', ownerName: 'Anees',
  bot: { allowedSenders: SENDERS },
};

function withConfigDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-config-'));
  const write = (config, name = 'muse-config.json') => fs.writeFileSync(path.join(dir, name), JSON.stringify(config));
  try { return fn(dir, write); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('config: owner mode and the name Muse are the defaults', () => withConfigDir((dir, write) => {
  write({});
  const c = loadConfig(dir);
  assert.equal(c.mode, 'owner');
  assert.equal(c.assistantName, 'Muse');
  assert.equal(c.replyPrefix, 'Muse: ');
  assert.equal(c.bot, null);
  assert.equal(c.limits.promptsPerSenderPerHour, 30);
}));

test('config: replyPrefix follows assistantName unless it is set', () => withConfigDir((dir, write) => {
  write({ assistantName: 'Jarvis' });
  assert.equal(loadConfig(dir).replyPrefix, 'Jarvis: ');
  write({ assistantName: 'Jarvis', replyPrefix: 'J> ' });
  assert.equal(loadConfig(dir).replyPrefix, 'J> ');
}));

test('config: a bot block is read with its defaults', () => withConfigDir((dir, write) => {
  write(BOT_CONFIG);
  const c = loadConfig(dir);
  assert.equal(c.mode, 'bot');
  assert.deepEqual(c.bot, {
    allowedSenders: SENDERS, dmRequiresTrigger: false, groupsRequireTrigger: true,
    approvalText: 'ask the principal in this WhatsApp chat',
  });
}));

test('config: bot mode errors name the problem', () => withConfigDir((dir, write) => {
  const bad = (bot, pattern, extra = {}) => {
    write({ ...BOT_CONFIG, ...extra, bot });
    assert.throws(() => loadConfig(dir), pattern);
  };
  write({ ...BOT_CONFIG, mode: 'Bot' });
  assert.throws(() => loadConfig(dir), /mode must be "owner" or "bot" \(got "Bot"\)/);
  bad(undefined, /bot must be an object/);
  bad({ allowedSenders: [] }, /allowedSenders must list at least one sender/);
  bad({ allowedSenders: [SENDERS[1]] }, /at least one sender with "role": "principal"/);
  bad({ allowedSenders: [{ ...SENDERS[0], number: '4165550123' }] }, /E\.164 form, like "\+14165550123"/);
  bad({ allowedSenders: [{ ...SENDERS[0], number: '+1 416 555 0123' }] }, /E\.164/);
  bad({ allowedSenders: [SENDERS[0], { ...SENDERS[1], number: SENDERS[0].number }] }, /\+14165550123 is listed twice/);
  bad({ allowedSenders: [{ ...SENDERS[0], role: 'admin' }] }, /role must be "principal" or "member" \(got "admin"\)/);
  bad({ allowedSenders: [{ ...SENDERS[0], name: '' }] }, /name must be 1-60 characters/);
  bad({ allowedSenders: [{ ...SENDERS[0], name: 'Mike <x@y>' }] }, /name must be 1-60 characters/);
  bad({ allowedSenders: SENDERS, dmRequiresTrigger: 'no' }, /dmRequiresTrigger must be true or false/);
  bad({ allowedSenders: SENDERS, approvalText: 'a\nb' }, /approvalText must be one line/);
  bad({ allowedSenders: SENDERS }, /promptsPerSenderPerHour must be a whole number/, { limits: { promptsPerSenderPerHour: 0 } });
}));

test('config: an empty replyPrefix is allowed in bot mode only', () => withConfigDir((dir, write) => {
  write({ ...BOT_CONFIG, replyPrefix: '' });
  assert.equal(loadConfig(dir).replyPrefix, '');
  write({ replyPrefix: '' });
  assert.throws(() => loadConfig(dir), /replyPrefix cannot be empty in owner mode/);
}));

test('config: a bot block is ignored, with a warning, while mode is owner', () => withConfigDir((dir, write) => {
  write({ bot: { allowedSenders: 'nonsense' } });
  const warnings = [];
  const c = loadConfig(dir, { log: (line) => warnings.push(line) });
  assert.equal(c.bot, null);
  assert.ok(warnings.some((w) => /"bot" block is ignored while mode is "owner"/.test(w)), warnings.join('\n'));
}));

test('config: connector-config.json is preferred when both files exist, and the watchlist is saved to it', () => withConfigDir((dir, write) => {
  write({ assistantName: 'Old' });
  write({ assistantName: 'New', allChats: false }, 'connector-config.json');
  const warnings = [];
  assert.equal(loadConfig(dir, { log: (line) => warnings.push(line) }).assistantName, 'New');
  assert.ok(warnings.some((w) => /both connector-config\.json and muse-config\.json exist/.test(w)), warnings.join('\n'));
  saveWatchlist(dir, [{ jid: '120363000000000001@g.us', name: 'Crew' }]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'connector-config.json'), 'utf8')).watchlist.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'muse-config.json'), 'utf8')).watchlist, undefined);
  fs.rmSync(path.join(dir, 'connector-config.json'));
  write({ mode: 'nope' }, 'connector-config.json');
  assert.throws(() => loadConfig(dir), /^Error: connector-config\.json: mode must be/);
}));

// ---------------------------------------------------------------- wording

const { wording } = require('../lib/wording.cjs');
const { DEFAULTS } = require('../lib/config.cjs');
const botConfig = (extra = {}) => ({
  ...DEFAULTS, ...BOT_CONFIG, ...extra,
  bot: { dmRequiresTrigger: false, groupsRequireTrigger: true, approvalText: 'ask the principal in this WhatsApp chat', allowedSenders: SENDERS, ...(extra.bot || {}) },
});

test('wording: owner mode names the owner and the assistant app', () => {
  const w = wording({ ...DEFAULTS, ownerName: 'Alex' });
  assert.equal(w.bot, false);
  assert.equal(w.tell, 'Tell Alex in the Muse app.');
  assert.equal(w.needsApproval, "still needs Alex's approval in the Muse app");
  assert.equal(wording({ ...DEFAULTS, ownerName: 'Alex', assistantName: 'Jarvis' }).tell, 'Tell Alex in the Jarvis app.');
  assert.equal(wording(null).tell, 'Tell the owner in the Muse app.');
});

test('wording: bot mode addresses the principal, never an app', () => {
  const w = wording(botConfig());
  assert.equal(w.bot, true);
  assert.equal(w.who, 'the principal (Mike)');
  assert.equal(w.tell, 'Tell the principal (Mike); how is up to you.');
  assert.equal(w.needsApproval, 'still needs approval from the principal (Mike): ask the principal in this WhatsApp chat');
  for (const phrase of Object.values(w)) assert.doesNotMatch(String(phrase), /\bapp\b|Muse|Anees/);
});

test('assistantName: alerts and events are titled with it', () => {
  const { writeAlert } = require('../lib/alerts.cjs');
  const { writeEvent } = require('../lib/lifecycle.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-name-'));
  try {
    const read = (name) => fs.readFileSync(path.join(root, 'requests', name), 'utf8');
    const alert = read(writeAlert({ root, config: botConfig(), key: 'k', title: 'down', lines: ['x'] }));
    assert.match(alert, /^# Acme Assistant alert: down$/m);
    assert.match(alert, /^Needs approval: no\. Tell the principal \(Mike\); how is up to you\.$/m);
    const event = read(writeEvent({ root, config: botConfig(), event: 'crashed', title: 'crashed', notify: true, lines: ['x'], now: 1767323045000 }));
    assert.match(event, /^# Acme Assistant event: crashed$/m);
    assert.match(event, /Tell the principal \(Mike\)/);
    assert.doesNotMatch(alert + event, /Muse/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- store fields, empty prefix

const { createStore } = require('../lib/message-store.cjs');
const { hasPrefix, withPrefix } = require('../lib/prompts.cjs');

test('store: an incoming forwarded message and a disappearing timer are kept without the raw message', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-store-'));
  try {
    const store = createStore(dir);
    const chat = '14165550123@s.whatsapp.net';
    store.addMessages([
      { key: { remoteJid: chat, id: 'F1', fromMe: false }, messageTimestamp: 1767323045, message: { extendedTextMessage: { text: 'pay now', contextInfo: { isForwarded: true, forwardingScore: 1 } } } },
      { key: { remoteJid: chat, id: 'T1', fromMe: false }, messageTimestamp: 1767323046, message: { extendedTextMessage: { text: 'hi', contextInfo: { expiration: 604800 } } } },
      { key: { remoteJid: chat, id: 'N1', fromMe: false }, messageTimestamp: 1767323047, message: { conversation: 'plain' } },
    ]);
    assert.equal(store.get(chat, 'F1').forwarded, true);
    assert.equal(store.get(chat, 'F1').raw, undefined);
    assert.equal(store.get(chat, 'T1').expiration, 604800);
    assert.equal('forwarded' in store.get(chat, 'N1'), false);
    assert.equal('expiration' in store.get(chat, 'N1'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prefix: an empty reply prefix matches nothing and adds nothing', () => {
  assert.equal(hasPrefix('hello', ''), false);
  assert.equal(hasPrefix('hello', '  '), false);
  assert.equal(withPrefix('hello', ''), 'hello');
  assert.equal(hasPrefix('muse: hi', 'Muse: '), true);
  assert.equal(withPrefix('hi', 'Muse: '), 'Muse: hi');
});

// ---------------------------------------------------------------- sender resolution

const { createSenders } = require('../lib/senders.cjs');

const MIKE_PN = '14165550123@s.whatsapp.net';
const MIKE_LID = '900000000000001@lid';
const SARA_PN = '14165550124@s.whatsapp.net';
const STRANGER_PN = '14165559999@s.whatsapp.net';
const STRANGER_LID = '900000000000009@lid';

test('senders: phone-number and LID forms resolve to the allowlist entry; anything else fails closed', () => {
  const aliases = { [MIKE_LID]: MIKE_PN };
  const senders = createSenders(botConfig(), { alias: (jid) => aliases[jid] || null });
  const from = (senderJid, senderAltJid, extra = {}) => senders.resolve({ fromMe: false, senderJid, senderAltJid, ...extra });

  assert.equal(from(MIKE_PN).status, 'allowed');
  assert.equal(from(MIKE_PN).sender.name, 'Mike');
  assert.equal(from(MIKE_PN).sender.role, 'principal');
  assert.equal(from('14165550123:7@s.whatsapp.net').status, 'allowed', 'a device part is ignored');
  assert.equal(from('14165550123@hosted').status, 'allowed', 'the hosted phone-number form');
  assert.equal(from(STRANGER_LID, SARA_PN).sender.name, 'Sara', 'the alt form on the message');
  assert.equal(from(MIKE_LID).status, 'allowed', 'a stored alias');
  assert.equal(from(MIKE_LID).jid, MIKE_LID, 'the JID reported is the one on the message');

  assert.equal(from(STRANGER_PN).status, 'denied');
  assert.equal(from(MIKE_LID, STRANGER_PN).status, 'denied', 'the number on the message beats a stored alias');
  assert.deepEqual(from(STRANGER_LID), { status: 'unresolved', jid: STRANGER_LID });
  assert.equal(from(null).status, 'denied');
  assert.equal(senders.resolve({ fromMe: true, senderJid: MIKE_PN }).status, 'denied', 'the assistant itself is never a sender');
  assert.equal(senders.resolve(null).status, 'denied');
  assert.equal(senders.count, 2);
});
