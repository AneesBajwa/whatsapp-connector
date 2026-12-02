'use strict';
/**
 * Bot mode: is a stored message from someone on the allowlist?
 *
 * The allowlist is phone numbers. WhatsApp addresses a sender either by
 * phone number (…@s.whatsapp.net, …@hosted) or by LID (…@lid), and a message
 * may carry both forms, one, or (history sync) only whichever the phone
 * stored. So:
 *
 *   1. a phone-number form on the message itself (senderJid, senderAltJid)
 *      decides, and nothing else is consulted;
 *   2. otherwise the store's alias for the message's JID (learned from
 *      earlier messages, or from the session's own LID map) decides;
 *   3. otherwise the sender is "unresolved". The caller may try one lookup
 *      and ask again; until a number is known the answer is never "allowed".
 *
 * Fails closed: no number, a number that is not listed, or two numbers that
 * disagree all mean "not allowed".
 */

const { bareJid, isLid } = require('./message-store.cjs');

const PHONE_JID = /^(\d{5,15})@(s\.whatsapp\.net|hosted)$/;

function phoneDigits(jid) {
  const m = PHONE_JID.exec(bareJid(jid) || '');
  return m ? m[1] : null;
}

function createSenders(config, store) {
  const list = (config.bot && config.bot.allowedSenders) || [];
  const byDigits = new Map(list.map((s) => [s.number.slice(1), s]));

  /** { status: 'allowed', sender, jid } | { status: 'denied' } | { status: 'unresolved', jid } */
  function resolve(entry) {
    if (!entry || entry.fromMe) return { status: 'denied' };
    const own = [entry.senderJid, entry.senderAltJid].filter((j) => typeof j === 'string' && j).map(bareJid);
    if (!own.length) return { status: 'denied' };
    let digits = own.map(phoneDigits).filter(Boolean);
    if (!digits.length) digits = own.map((j) => phoneDigits(store.alias(j))).filter(Boolean);
    if (!digits.length) return { status: 'unresolved', jid: own.find(isLid) || own[0] };
    const sender = byDigits.get(digits[0]);
    if (!sender || digits.some((d) => d !== digits[0])) return { status: 'denied' };
    return { status: 'allowed', sender, jid: own[0] };
  }

  return { resolve, count: byDigits.size };
}

module.exports = { createSenders, phoneDigits };
