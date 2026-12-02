'use strict';
/**
 * Phase 3: what the assistant does without being asked, always through the
 * connector's `notify` (a principal's own 1:1 chat, daily cap, quiet hours).
 *
 * Approvals ("pending actions"). A run that wants a message sent to someone
 * else calls `bot-tool propose`. After the run the runtime (not the model)
 * snapshots the draft, shows it to the principal and asks with a poll
 * [Send it, Edit it first, Skip for now]. The answer is a vote (read from the
 * poll's tally) or a typed 1/2/3 in that chat, handled before any model
 * call. "Send it" sends exactly the snapshot; "Edit it first" gives the
 * principal's next message the draft to rework; unanswered for followUpHours
 * gets one reminder; after pendingHours the action expires.
 *
 * Routines (bot-tool routine add/list/remove, principal 1:1 chats only): due
 * ones run as a job whose reply goes out with notify, or (--as-is) are sent
 * as written with no model.
 *
 * Unfinished jobs (failed after retries) get one note to the principal after
 * followUpHours.
 *
 * State: runtime-data/loops.json, routines.json, actions/<id>.txt. Only the
 * daemon writes them; bot-tool leaves its requests in the job folder.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runtimePaths } = require('./config.cjs');
const { writeAtomic, ensureDir } = require('./queue.cjs');
const { isGroup } = require('./request.cjs');
const { nextDue, describe } = require('./routines.cjs');
const { checkProactive, inQuietHours } = require('../../lib/notify.cjs');

const OPTIONS = ['Send it', 'Edit it first', 'Skip for now'];
const CHOICES = ['send', 'edit', 'skip'];
const TYPED = [
  /^(1|send|send it|yes|yes please|ok|okay|approve|approved|go ahead)$/i,
  /^(2|edit|edit it|edit it first|change it|change)$/i,
  /^(3|skip|skip it|skip for now|no|cancel|don't send|dont send)$/i,
];
const VOTE_CHECK_MS = 15000;
const HOUR = 3600 * 1000;

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const newId = (p) => `${p}${crypto.randomBytes(4).toString('hex')}`;

/** A typed answer to an approval: 'send' | 'edit' | 'skip' | null. */
function typedChoice(text) {
  const t = String(text || '').trim().replace(/[.!]+$/, '').trim();
  const i = TYPED.findIndex((re) => re.test(t));
  return i < 0 ? null : CHOICES[i];
}

/** The principal who sent a request in their own 1:1 chat, or null. */
function principalOf(connectorConfig, request, chat) {
  if (!request || isGroup(chat)) return null;
  const m = /^(.*?) \(allowed sender, principal\)/.exec(request.from || '');
  if (!m) return null;
  const s = connectorConfig.bot.allowedSenders.find((x) => x.role === 'principal' && x.name === m[1]);
  return s ? { name: s.name, number: s.number } : null;
}

function senderName(request) {
  return oneLine(String((request && request.from) || 'someone').replace(/\s*<[^>]*>\s*$/, '').replace(/\s*\([^)]*\)\s*$/, ''), 60);
}

function createProactive({ root, config, connectorConfig, now = Date.now, log = () => {}, cli, queue }) {
  const paths = runtimePaths(root);
  const actionsDir = path.join(paths.data, 'actions');
  const loadLoops = () => readJson(paths.loops, { actions: [], unfinished: [] });
  const saveLoops = (l) => { ensureDir(paths.data); writeAtomic(paths.loops, JSON.stringify(l, null, 2)); };
  const loadRoutines = () => readJson(paths.routines, []);
  const saveRoutines = (r) => { ensureDir(paths.data); writeAtomic(paths.routines, JSON.stringify(r, null, 2)); };
  const principals = connectorConfig.bot.allowedSenders.filter((s) => s.role === 'principal');
  const proactive = checkProactive(connectorConfig.proactive);
  const quiet = () => inQuietHours(proactive.quietHours, new Date(now()));
  let lastVoteCheck = 0;
  let busy = false;

  async function notifyText(to, text) {
    ensureDir(actionsDir);
    const file = path.join(actionsDir, `notify-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`);
    fs.writeFileSync(file, text, { mode: 0o600 });
    const r = await cli(['notify', '--jid', to, '--text-file', file]);
    fs.rmSync(file, { force: true });
    return r;
  }

  async function notifyPoll(to, question) {
    ensureDir(actionsDir);
    const file = path.join(actionsDir, `poll-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ question: question.slice(0, 255), options: OPTIONS }), { mode: 0o600 });
    const r = await cli(['notify', '--jid', to, '--poll-file', file]);
    fs.rmSync(file, { force: true });
    return r;
  }

  // ------------------------------------------------------------ approvals

  /** Show the draft and the poll to the principal. Leaves the action 'unsent' when notify is held (quiet hours, cap). */
  async function deliver(action) {
    const draft = fs.readFileSync(action.draftFile, 'utf8');
    const target = action.toName ? `${action.toName} (${action.to})` : action.to;
    if (!action.textSent) {
      const r = await notifyText(action.principal.number, `${action.requester} asked me to send this to ${target}:\n\n${draft}\n\n(${action.summary})`);
      if (r.code !== 0) { log(`approval ${action.id}: not shown yet: ${oneLine(r.stderr, 200)}`); return; }
      action.textSent = true;
    }
    const p = await notifyPoll(action.principal.number, `Send this to ${action.toName || action.to}?`);
    if (p.code !== 0 || !p.json || !p.json.id) { log(`approval ${action.id}: poll not sent yet: ${oneLine(p.stderr, 200)}`); return; }
    action.pollId = p.json.id;
    action.status = 'awaiting';
    action.deliveredAt = now();
  }

  /** Act on the principal's answer. Returns the confirmation text. */
  async function resolve(action, choice) {
    action.answeredAt = now();
    if (choice === 'send') {
      const r = await cli(['send', '--jid', action.to, '--text-file', action.draftFile]);
      if (r.code === 0) { action.status = 'sent'; return `Sent to ${action.toName || action.to}.`; }
      action.status = 'failed';
      return `I couldn't send it to ${action.toName || action.to}: ${oneLine(r.stderr, 200) || 'the send failed'}.`;
    }
    if (choice === 'edit') { action.status = 'editing'; return 'OK, tell me what to change.'; }
    action.status = 'skipped';
    return 'OK, skipped. Nothing was sent.';
  }

  function createAction({ dir, request, chat, proposal }) {
    const principal = principalOf(connectorConfig, request, chat) || (principals[0] && { name: principals[0].name, number: principals[0].number });
    if (!principal) return null;
    ensureDir(actionsDir);
    const id = newId('a');
    const draftFile = path.join(actionsDir, `${id}.txt`);
    fs.writeFileSync(draftFile, proposal.draft, { mode: 0o600 });
    const loops = loadLoops();
    for (const a of loops.actions) if (a.status === 'editing' && a.principal.number === principal.number) a.status = 'superseded';
    const action = {
      id, status: 'unsent', createdAt: now(), principal, to: proposal.to, toName: proposal.toName || null, summary: proposal.summary,
      requester: senderName(request), fromChat: chat, draftFile, textSent: false, pollId: null, followedUp: false, jobDir: path.basename(dir),
    };
    loops.actions.push(action);
    saveLoops(loops);
    return action;
  }

  // ------------------------------------------------------------ engine hooks

  /** Before any model call: a typed 1/2/3 from a principal with an approval waiting. */
  async function intercept({ primary, siblings, request }) {
    if (primary.kind !== 'prompt') return false;
    const principal = principalOf(connectorConfig, request, primary.chat);
    const choice = principal && typedChoice(request.promptText);
    if (!choice) return false;
    const loops = loadLoops();
    const action = loops.actions.filter((a) => a.status === 'awaiting' && a.principal.number === principal.number).sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!action) return false;
    const text = await resolve(action, choice);
    saveLoops(loops);
    ensureDir(actionsDir);
    const file = path.join(actionsDir, `answer-${primary.promptId}.txt`);
    fs.writeFileSync(file, text, { mode: 0o600 });
    await cli(['reply', '--jid', primary.chat, '--id', primary.promptId, '--text-file', file]);
    fs.rmSync(file, { force: true });
    for (const s of siblings) await cli(['react', '--jid', s.chat, '--id', s.promptId, '--emoji', '✅']);
    log(`approval ${action.id}: ${choice} (typed)`);
    return { outcome: 'approval', action: action.id, choice };
  }

  /** Extra context for a run: the draft the principal is editing. */
  function prepare({ dir, primary, request }) {
    const principal = principalOf(connectorConfig, request, primary.chat);
    if (!principal) return { notes: '', principal: null };
    const editing = loadLoops().actions.find((a) => a.status === 'editing' && a.principal.number === principal.number);
    let notes = '';
    if (editing && fs.existsSync(editing.draftFile)) {
      fs.writeFileSync(path.join(dir, 'pending-draft.md'), `To: ${editing.toName ? `${editing.toName} ` : ''}\`${editing.to}\`\nAbout: ${editing.summary}\n\n${fs.readFileSync(editing.draftFile, 'utf8')}`, { mode: 0o600 });
      notes += '\n## A draft being edited\nThe principal asked to change the draft in `pending-draft.md` before it is sent. If this message says what to change, write the new draft and propose it again (same --to). The old draft is replaced.\n';
    }
    return { notes, principal };
  }

  /** After a run that ended well: its proposal and routine changes. */
  async function afterRun({ dir, primary, request }) {
    const proposal = readJson(path.join(dir, 'proposal.json'), null);
    if (proposal) {
      const action = createAction({ dir, request, chat: primary.chat, proposal });
      if (action) {
        const loops = loadLoops();
        const a = loops.actions.find((x) => x.id === action.id);
        await deliver(a);
        saveLoops(loops);
        log(`approval ${a.id}: ${a.status}`);
      }
    }
    const ops = readJson(path.join(dir, 'routine-ops.json'), []);
    if (ops.length) {
      const routines = loadRoutines();
      for (const op of ops) {
        if (op.op === 'add') {
          const due = nextDue(op.schedule, now());
          if (due) routines.push({ ...op.routine, nextDue: due, createdAt: now() });
        } else if (op.op === 'remove') {
          const i = routines.findIndex((r) => r.id === op.id && r.owner === op.owner);
          if (i >= 0) routines.splice(i, 1);
        }
      }
      saveRoutines(routines);
    }
  }

  function onUnfinished({ job, request }) {
    const loops = loadLoops();
    const principal = principalOf(connectorConfig, request, job.chat) || principals[0];
    loops.unfinished.push({ at: now(), chat: job.chat, from: senderName(request), prompt: oneLine(request && request.promptText, 300), to: principal.number });
    saveLoops(loops);
  }

  // ------------------------------------------------------------ timers

  async function checkVotes(loops) {
    const waiting = loops.actions.filter((a) => a.status === 'awaiting' && a.pollId);
    const byPrincipal = new Map();
    for (const a of waiting) byPrincipal.set(a.principal.number, [...(byPrincipal.get(a.principal.number) || []), a]);
    for (const [number, list] of byPrincipal) {
      const r = await cli(['read', '--jid', `${number.slice(1)}@s.whatsapp.net`, '--cached', '--days', '3', '--limit', '500']);
      if (r.code !== 0 || !r.json || !Array.isArray(r.json.messages)) continue;
      for (const a of list) {
        const m = r.json.messages.find((x) => x.id === a.pollId);
        const options = m && m.poll && m.poll.options;
        if (!options) continue;
        const i = options.findIndex((o) => o.votes > 0);
        if (i < 0 || i > 2) continue;
        const text = await resolve(a, CHOICES[i]);
        await notifyText(a.principal.number, text);
        log(`approval ${a.id}: ${CHOICES[i]} (vote)`);
      }
    }
  }

  async function runTimers() {
    const t = now();
    const loops = loadLoops();
    for (const a of loops.actions) {
      if (['unsent', 'awaiting', 'editing'].includes(a.status) && t - a.createdAt > config.pendingHours * HOUR) { a.status = 'expired'; continue; }
      if (a.status === 'unsent' && !quiet()) await deliver(a);
    }
    if (t - lastVoteCheck >= VOTE_CHECK_MS && loops.actions.some((a) => a.status === 'awaiting')) {
      lastVoteCheck = t;
      await checkVotes(loops);
    }
    if (!quiet()) {
      for (const a of loops.actions) {
        if (a.status === 'awaiting' && !a.followedUp && t - a.deliveredAt > config.followUpHours * HOUR) {
          const r = await notifyText(a.principal.number, `Still waiting for your OK: ${a.summary}. Use the poll above, or reply 1 to send it, 2 to edit it, 3 to skip it.`);
          if (r.code === 0) a.followedUp = true;
        }
      }
      const keep = [];
      for (const u of loops.unfinished) {
        if (t - u.at > config.followUpHours * HOUR) {
          const r = await notifyText(u.to, `Earlier I couldn't finish a request from ${u.from}: "${u.prompt}". It may need asking again.`);
          if (r.code === 0) continue;
        }
        keep.push(u);
      }
      loops.unfinished = keep;
    }
    // Keep finished actions for a week, for the record.
    loops.actions = loops.actions.filter((a) => ['unsent', 'awaiting', 'editing'].includes(a.status) || t - (a.answeredAt || a.createdAt) < 7 * 24 * HOUR);
    saveLoops(loops);

    const routines = loadRoutines();
    let changed = false;
    for (const r of [...routines]) {
      if (r.nextDue > t || quiet()) continue;
      if (r.asIs) {
        const res = await notifyText(r.notifyTo, r.text);
        if (res.code !== 0) continue;
      } else {
        queue.add({
          key: `routine__${r.id}__${r.nextDue}`, kind: 'routine', chat: r.chat, promptId: null, routineId: r.id, text: r.text,
          notifyTo: r.notifyTo, principalName: r.ownerName, tier: r.tier || null, receivedAt: t, hops: 0, attempts: 0,
        });
      }
      r.lastRun = t;
      const due = nextDue(r.schedule, t);
      if (due) r.nextDue = due; else routines.splice(routines.indexOf(r), 1);
      changed = true;
    }
    if (changed) saveRoutines(routines);
  }

  /** One timer pass at a time; errors are logged, never thrown. */
  function tick() {
    if (busy) return null;
    busy = true;
    return runTimers().catch((e) => log(`timers: ${e.stack || e.message}`)).finally(() => { busy = false; });
  }

  return { tick, hooks: { intercept, prepare, afterRun, onUnfinished }, typedChoice, describe };
}

module.exports = { createProactive, typedChoice, principalOf, OPTIONS };
