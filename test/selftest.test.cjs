'use strict';
/**
 * Bot self-test mode (lib/selftest.cjs): the account's own chat stands in for
 * a principal's 1:1 chat, for testing without a second number. Only messages
 * the `self-test` command sent are prompts; the connector sends to nobody else.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createKit, waMessage, waitUntil, cliAsync } = require('./helpers/harness.cjs');
const { isSelfTestMessage, selfTestState, tagKey } = require('../lib/selftest.cjs');
const { loadConfig } = require('../lib/config.cjs');

const OWN = '14165550199@s.whatsapp.net';
const OWN_LID = '88880000111@lid';
const OTHER = '14165550123@s.whatsapp.net';
const CREDS = { registered: false, account: { details: 'x' }, me: { id: '14165550199:3@s.whatsapp.net', name: 'x' } };
const SELF = { number: '+14165550199', name: 'Anees (self-test)', role: 'principal' };
const CONFIG = (bot = {}) => ({ mode: 'bot', assistantName: 'Acme Assistant', replyPrefix: 'Acme: ', ownerName: 'Anees', proactive: { quietHours: null }, bot: { allowedSenders: [SELF], selfTest: true, ...bot } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const requestFiles = (kit) => (kit.exists('requests')
  ? fs.readdirSync(kit.path('requests')).filter((f) => f.endsWith('.md') && !f.includes('-lifecycle-') && !f.includes('-alert-')) : []);
const reactions = (kit) => kit.sends().filter((s) => s.content.react).map((s) => ({ jid: s.jid, emoji: s.content.react.text, id: s.content.react.key.id }));
const texts = (kit) => kit.sends().filter((s) => s.content.text !== undefined && !s.content.react);

async function withBot({ config = CONFIG(), creds = CREDS } = {}, fn) {
  const kit = createKit({ creds, config });
  const listener = kit.startListener({});
  try {
    await waitUntil(async () => kit.exists('listener.sock') && (await cliAsync(kit, ['status'])).result?.connected === true, { what: 'listener to connect', timeout: 10000 });
    await fn(kit);
  } finally {
    await listener.stop();
    kit.cleanup();
  }
}

test('self-test: a self-test message is a prompt from the self-test principal; the bot\'s own reply in the same chat is not', () => withBot({}, async (kit) => {
  const s = await cliAsync(kit, ['self-test', '--text', 'when is the concrete pour?']);
  assert.equal(s.exit, 0, s.stderr);
  assert.equal(s.result.jid, OWN);
  const id = s.result.id;
  await waitUntil(() => requestFiles(kit).length === 1 && reactions(kit).some((r) => r.emoji === '👀' && r.id === id), { what: 'request + 👀' });
  const req = fs.readFileSync(kit.path(`requests/${requestFiles(kit)[0]}`), 'utf8');
  assert.match(req, /Anees \(self-test\) \(allowed sender, principal\)/);
  assert.match(req, /> when is the concrete pour\?/);
  assert.doesNotMatch(req, /\(this assistant\)[^\n]*concrete pour/, 'the prompt is not labelled as the assistant');

  const r = await cliAsync(kit, ['reply', '--jid', OWN, '--id', id, '--text', 'Thursday at 7.']);
  assert.equal(r.exit, 0, r.stderr);
  // The reply, a reaction and a plain send land in the same chat: none is a prompt.
  const plain = await cliAsync(kit, ['send', '--jid', OWN, '--text', 'a caption-like line with no prefix']);
  assert.equal(plain.exit, 0, plain.stderr);
  kit.queue([waMessage({ chat: OWN, id: 'PHONE1', text: 'typed on the phone, untagged', fromMe: true })]);
  await waitUntil(() => kit.queueEmpty(), { what: 'delivery' });
  await sleep(1200);
  assert.equal(requestFiles(kit).length, 1, 'still only the self-test prompt');
  // Long after start-up (no start-up scan left to find it): the echo of the
  // send alone makes it a prompt (handleMessages gets a bare key).
  const s2 = await cliAsync(kit, ['self-test', '--text', 'and the rebar delivery?']);
  assert.equal(s2.exit, 0, s2.stderr);
  await waitUntil(() => requestFiles(kit).length === 2, { what: 'second request from the echo', timeout: 3000 });
}));

test('self-test: the outbound lock refuses every chat but the account\'s own (send, reply elsewhere); notify to the self principal works', () => withBot({}, async (kit) => {
  const before = kit.sends().length;
  const out = await cliAsync(kit, ['send', '--jid', OTHER, '--text', 'hello']);
  assert.notEqual(out.exit, 0);
  assert.match(out.stderr, /self-test mode: only the account's own chat may be messaged/);
  const grp = await cliAsync(kit, ['send', '--jid', '120363000000000001@g.us', '--text', 'hello']);
  assert.notEqual(grp.exit, 0);
  assert.equal(kit.sends().length, before, 'nothing went out');
  const n = await cliAsync(kit, ['notify', '--jid', '+14165550199', '--text', 'Your 7am reminder.']);
  assert.equal(n.exit, 0, n.stderr);
  assert.equal(texts(kit).at(-1).jid, OWN);
}));

test('self-test: off (and every send refused) when the linked account is not the self-test principal', () => withBot({ creds: { ...CREDS, me: { id: '14165550777:2@s.whatsapp.net', name: 'x' } } }, async (kit) => {
  const s = await cliAsync(kit, ['self-test', '--text', 'hi']);
  assert.equal(s.exit, 1);
  assert.match(s.stderr, /self-test: off: the linked account \(\+14165550777\) is not the self-test principal/);
  const out = await cliAsync(kit, ['send', '--jid', '14165550777@s.whatsapp.net', '--text', 'hello']);
  assert.notEqual(out.exit, 0);
  assert.match(out.stderr, /self-test mode is set but off/);
  assert.equal(kit.sends().filter((x) => !x.content.react).length, 0);
}));

test('self-test: without bot.selfTest the command is refused and own messages stay ignored', () => withBot({ config: CONFIG({ selfTest: false }) }, async (kit) => {
  const s = await cliAsync(kit, ['self-test', '--text', 'hi']);
  assert.equal(s.exit, 1);
  assert.match(s.stderr, /only available with "bot": \{ "selfTest": true \}/);
}));

test('self-test: with no listener the command exits 5 and never logs in', () => {
  const kit = createKit({ creds: CREDS, config: CONFIG() });
  try {
    const r = kit.cli(['self-test', '--text', 'hi']);
    assert.equal(r.exit, 5);
    assert.equal(kit.sends().length, 0);
  } finally { kit.cleanup(); }
});

test('self-test: the outbound lock also holds for one-shot sends with no listener running', () => {
  const kit = createKit({ creds: CREDS, config: CONFIG() });
  try {
    const r = kit.cli(['send', '--jid', OTHER, '--text', 'hello']);
    assert.notEqual(r.exit, 0);
    assert.match(r.stderr, /self-test mode: only the account's own chat may be messaged/);
    assert.equal(kit.sends().length, 0);
  } finally { kit.cleanup(); }
});

test('self-test: config fails closed (exactly one principal) and is off by default', () => {
  const kit = createKit({ creds: CREDS, config: CONFIG({ allowedSenders: [SELF, { number: '+14165550123', name: 'Mike', role: 'principal' }] }) });
  try {
    assert.throws(() => loadConfig(path.dirname(kit.path('muse-config.json'))), /selfTest needs exactly one allowed sender/);
    fs.writeFileSync(kit.path('muse-config.json'), JSON.stringify(CONFIG({ allowedSenders: [{ ...SELF, role: 'member' }, { number: '+14165550123', name: 'Mike', role: 'principal' }] })));
    assert.throws(() => loadConfig(path.dirname(kit.path('muse-config.json'))), /selfTest needs exactly one allowed sender/);
    fs.writeFileSync(kit.path('muse-config.json'), JSON.stringify(CONFIG({ selfTest: 'yes' })));
    assert.throws(() => loadConfig(path.dirname(kit.path('muse-config.json'))), /selfTest must be true or false/);
    fs.writeFileSync(kit.path('muse-config.json'), JSON.stringify({ ...CONFIG(), bot: { allowedSenders: [SELF] } }));
    assert.equal(loadConfig(path.dirname(kit.path('muse-config.json'))).bot.selfTest, undefined);
  } finally { kit.cleanup(); }
});

test('isSelfTestMessage: tagged, own, from the account, in the own chat (phone-number or LID form); nothing else', () => {
  const config = { mode: 'bot', bot: { selfTest: true, allowedSenders: [SELF] } };
  const rt = { me: () => '14165550199:3@s.whatsapp.net', meLid: () => '88880000111:3@lid', store: { alias: () => null } };
  const marks = new Set([tagKey('T1')]);
  const book = { marked: (k) => marks.has(k) };
  const m = (o) => ({ id: 'T1', chatJid: OWN, fromMe: true, ...o });
  assert.equal(isSelfTestMessage(config, rt, book, m()), true);
  assert.equal(isSelfTestMessage(config, rt, book, m({ chatJid: OWN_LID })), true);
  assert.equal(isSelfTestMessage(config, rt, book, { key: { id: 'T1', remoteJid: OWN, fromMe: true } }), true);
  // A bare key, as messages.upsert hands it to handleMessages.
  assert.equal(isSelfTestMessage(config, rt, book, { id: 'T1', remoteJid: OWN, fromMe: true }), true);
  assert.equal(isSelfTestMessage(config, rt, book, { id: 'T1', remoteJid: OWN_LID, fromMe: true }), true);
  assert.equal(isSelfTestMessage(config, rt, book, { id: 'T1', remoteJid: OTHER, fromMe: true }), false);
  assert.equal(isSelfTestMessage(config, rt, book, m({ id: 'T2' })), false, 'untagged');
  assert.equal(isSelfTestMessage(config, rt, book, m({ chatJid: OTHER })), false, 'tagged id in another chat');
  assert.equal(isSelfTestMessage(config, rt, book, m({ fromMe: false })), false, 'not from the account');
  assert.equal(isSelfTestMessage({ ...config, bot: { ...config.bot, selfTest: false } }, rt, book, m()), false);
  assert.equal(selfTestState({ ...config, mode: 'owner' }, rt), null);
});
