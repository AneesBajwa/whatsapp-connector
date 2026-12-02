'use strict';
/**
 * Bot mode self-test (temporary, for testing without a second phone number):
 * the linked account's own "Message yourself" chat stands in for a
 * principal's 1:1 chat. `bot.selfTest: true` in the config, with exactly one
 * allowed sender: a principal whose number is the account's own.
 *
 *   - Only a message sent with the `self-test` command counts as a prompt: the
 *     command records the message id ("selftest:<id>" in the state book)
 *     before it sends. The bot's own replies, captions, polls and anything
 *     typed on the phone are never prompts; nothing in the text decides.
 *   - Outbound lock: while selfTest is set, the connector sends to nobody but
 *     the account's own chat (every send goes through actions.sendAndStore).
 *   - Fails closed: if the linked account's number is not the configured
 *     principal's, self-test stays off and every send is refused.
 */

const { bareJid } = require('./message-store.cjs');
const { phoneDigits } = require('./senders.cjs');

const tagKey = (id) => `selftest:${id}`;

/** null when self-test is not configured; else { on, why, pn, own:Set, principal }. */
function selfTestState(config, rt) {
  if (!config || config.mode !== 'bot' || !config.bot || !config.bot.selfTest) return null;
  const principal = config.bot.allowedSenders[0];
  const digits = phoneDigits(rt && typeof rt.me === 'function' ? rt.me() : null);
  if (!digits) return { on: false, why: 'the linked account is not known yet (not connected)', principal };
  if (principal.number !== `+${digits}`) return { on: false, why: `the linked account (+${digits}) is not the self-test principal (${principal.number})`, principal };
  const pn = `${digits}@s.whatsapp.net`;
  const own = new Set([pn]);
  const lid = rt && typeof rt.meLid === 'function' ? rt.meLid() : null;
  if (lid) own.add(bareJid(lid));
  if (rt && rt.store && typeof rt.store.alias === 'function') {
    const alt = rt.store.alias(pn);
    if (alt) own.add(bareJid(alt));
  }
  return { on: true, why: null, pn, own, principal };
}

/** True for a stored message, a raw message ({ key }) or a bare key the self-test command sent into the own chat. */
function isSelfTestMessage(config, rt, book, entry) {
  if (!entry || !book) return false;
  const key = entry.key || entry;
  const id = entry.id || key.id;
  const chat = entry.chatJid || key.remoteJid;
  const fromMe = entry.fromMe !== undefined ? entry.fromMe : key.fromMe;
  if (!id || !chat || !fromMe || !book.marked(tagKey(id))) return false;
  const st = selfTestState(config, rt);
  return !!(st && st.on && st.own.has(bareJid(chat)));
}

/** Install the outbound lock on a runtime when self-test is configured. */
function installOutboundGuard(rt, config) {
  if (!config || config.mode !== 'bot' || !config.bot || !config.bot.selfTest) return;
  rt.outboundGuard = (jid) => {
    const st = selfTestState(config, rt);
    if (!st || !st.on) return `self-test mode is set but off (${st ? st.why : 'not configured'}); nothing is sent`;
    return st.own.has(bareJid(String(jid))) ? null : `self-test mode: only the account's own chat may be messaged (refused ${jid})`;
  };
}

module.exports = { selfTestState, isSelfTestMessage, installOutboundGuard, tagKey };
