'use strict';
/**
 * `notify` (bot mode only): a message the assistant starts itself, not an
 * answer to a prompt. Used by the bot runtime for routines, approvals and
 * follow-ups. Deliberately narrow:
 *
 *   - only to a principal's own 1:1 chat (bot.allowedSenders, role
 *     "principal"); never a group, a member or anyone else;
 *   - at most proactive.maxPerDay in any 24 hours;
 *   - not during proactive.quietHours (local time), so nothing pings at night;
 *   - text (with the reply prefix) or one single-choice poll.
 *
 * Settings, all optional, in muse-config.json:
 *   "proactive": { "maxPerDay": 20, "quietHours": { "start": "21:00", "end": "07:00" } }
 * Set "quietHours" to null for none.
 */

const fs = require('fs');
const path = require('path');
const { phoneDigits } = require('./senders.cjs');

const DEFAULTS = { maxPerDay: 20, quietHours: { start: '21:00', end: '07:00' } };
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 24 * 3600 * 1000;

function checkProactive(raw, fileName = 'muse-config.json') {
  const bad = (why) => new Error(`${fileName}: proactive${why}`);
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) throw bad(' must be an object');
  const p = { ...DEFAULTS, ...(raw || {}) };
  if (!Number.isInteger(p.maxPerDay) || p.maxPerDay < 0) throw bad('.maxPerDay must be a whole number of 0 or more');
  if (p.quietHours !== null) {
    const q = p.quietHours;
    if (!q || typeof q !== 'object' || !HHMM.test(q.start) || !HHMM.test(q.end)) throw bad('.quietHours must be { "start": "HH:MM", "end": "HH:MM" } or null');
  }
  return p;
}

const minutes = (hhmm) => { const m = HHMM.exec(hhmm); return Number(m[1]) * 60 + Number(m[2]); };

/** True when `date` (local time) falls in the quiet hours; the window may cross midnight. */
function inQuietHours(quietHours, date) {
  if (!quietHours) return false;
  const now = date.getHours() * 60 + date.getMinutes();
  const start = minutes(quietHours.start);
  const end = minutes(quietHours.end);
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

/** The principal a chat belongs to, or null. Accepts +digits, a phone-number JID, or a LID the store knows. */
function principalChat(config, store, jid) {
  const input = String(jid || '').trim();
  let digits = /^\+\d{6,15}$/.test(input) ? input.slice(1) : phoneDigits(input);
  if (!digits && /@lid$/.test(input) && store) digits = phoneDigits(store.alias(input));
  if (!digits) return null;
  const sender = config.bot.allowedSenders.find((s) => s.number === `+${digits}` && s.role === 'principal');
  return sender ? { jid: `${digits}@s.whatsapp.net`, sender } : null;
}

/** Poll file: { "question": "...", "options": ["...", "..."] } (2-12 options). */
function readPoll(file, command = 'notify') {
  let poll;
  try { poll = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { error: `${command}: --poll-file is not valid JSON (${e.message})` }; }
  const okText = (s, n) => typeof s === 'string' && s.trim() && s.length <= n;
  if (!poll || !okText(poll.question, 255)) return { error: `${command}: the poll needs a "question" (up to 255 characters)` };
  if (!Array.isArray(poll.options) || poll.options.length < 2 || poll.options.length > 12 || !poll.options.every((o) => okText(o, 100))) {
    return { error: `${command}: the poll needs 2-12 "options" of up to 100 characters` };
  }
  if (new Set(poll.options.map((o) => o.trim())).size !== poll.options.length) return { error: `${command}: poll options must differ` };
  return { poll: { name: poll.question.trim(), values: poll.options.map((o) => o.trim()), selectableCount: 1 } };
}

function createNotifyLog(root) {
  const file = path.join(root, 'store', 'notify-log.json');
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).filter((t) => Number.isFinite(t)); } catch { return []; } };
  return {
    countSince: (since) => read().filter((t) => t > since).length,
    add(at) {
      const list = [...read().filter((t) => t > at - DAY_MS), at];
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify(list), { mode: 0o600 });
    },
  };
}

/**
 * Check a notify request. Returns { error } or { jid, content, kind }.
 * `text` is the message text already read from --text / --text-file.
 */
function prepareNotify({ config, store, root, args, text, now = new Date() }) {
  if (!config || config.mode !== 'bot') return { error: 'notify: only available in bot mode' };
  let proactive;
  try { proactive = checkProactive(config.proactive); } catch (e) { return { error: `notify: ${e.message}` }; }
  if (!args.jid) return { error: 'notify requires --jid <principal number or chat>' };
  const target = principalChat(config, store, args.jid);
  if (!target) return { error: `notify: ${args.jid} is not a principal's own chat; notify only messages a principal (bot.allowedSenders with "role": "principal") in their 1:1 chat` };
  if (!!text === !!args.pollFile) return { error: 'notify requires either --text/--text-file or --poll-file' };
  if (inQuietHours(proactive.quietHours, now)) {
    return { error: `notify: quiet hours (${proactive.quietHours.start}-${proactive.quietHours.end}); try again after ${proactive.quietHours.end}`, quiet: true };
  }
  const log = createNotifyLog(root);
  if (log.countSince(now.getTime() - DAY_MS) >= proactive.maxPerDay) return { error: `notify: daily limit reached (${proactive.maxPerDay} in 24 hours)`, capped: true };
  if (args.pollFile) {
    const r = readPoll(args.pollFile);
    if (r.error) return r;
    return { jid: target.jid, content: { poll: r.poll }, kind: 'poll', log };
  }
  return { jid: target.jid, content: { text }, kind: 'text', log };
}

module.exports = { prepareNotify, checkProactive, inQuietHours, principalChat, readPoll, DEFAULTS };
