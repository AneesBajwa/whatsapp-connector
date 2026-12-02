'use strict';
/**
 * Phase 3: what the assistant does without being asked, always through the
 * connector's `notify` (a principal's own 1:1 chat, daily cap, quiet hours).
 *
 * Approvals ("pending actions"). A run that wants a message sent to someone
 * else calls `bot-tool propose`; unless auto-approval sent it at once, after
 * the run the runtime (not the model) snapshots the draft, shows it to the
 * principal and asks with a poll [Send it, Edit it first, Skip for now]. The
 * answer is a vote (read from the poll's tally). A typed 1/2/3 (or "send it",
 * ...) in that chat still counts, handled before any model call, but only the
 * poll is offered, unless the poll could not be sent. "Send it" sends exactly the snapshot; "Edit it first" gives the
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
 * Health: the listener's connection alerts (requests/*-alert-health-*.md,
 * logged by wake in runtime-data/events.log) become notes for the principal.
 * "Down" and "closed for good" can't go out over WhatsApp, so they show as a
 * notification on this Mac (localNotify); "back" goes to the principal's
 * chat. ownerNote() queues any other note (the daemon's Chrome watchdog).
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
// Only the poll's own answers: "ok" or "no" said in passing must never send or drop a message.
const TYPED = [
  /^(1|send|send it)$/i,
  /^(2|edit|edit it|edit it first)$/i,
  /^(3|skip|skip it|skip for now)$/i,
];
const VOTE_CHECK_MS = 5000;
const RETRY_MS = 10 * 60 * 1000; // a notify that failed (quiet hours, cap, connector down) waits this long
const VOTE_BACKOFF_MS = 5 * 60 * 1000;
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

function createProactive({ root, config, connectorConfig, now = Date.now, log = () => {}, cli, queue, localNotify = () => {} }) {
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
  let voteBackoffUntil = 0;
  let busy = false;
  // Every read-modify-write of loops.json / routines.json runs under this one
  // lock, so a timer pass and a run's hooks never save over each other.
  let chain = Promise.resolve();
  const locked = (fn) => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
  const stopped = () => fs.existsSync(paths.stop);
  const due = (item) => !item.retryAt || item.retryAt <= now();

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
      const r = await notifyText(action.principal.number, `${action.requester} asked me to send this to ${target}:\n\n${draft}\n\n(${action.summary})\n\nVote on the poll below.`);
      if (r.code !== 0) { action.retryAt = now() + RETRY_MS; log(`approval ${action.id}: not shown yet: ${oneLine(r.stderr, 200)}`); return; }
      action.textSent = true;
      // Shown: a typed 1/2/3 works from now on, even if the poll does not go out.
      action.status = 'awaiting';
      action.deliveredAt = now();
    }
    const p = await notifyPoll(action.principal.number, `Send this to ${action.toName || action.to}?`);
    if (p.code !== 0 || !p.json || !p.json.id) {
      action.retryAt = now() + RETRY_MS;
      log(`approval ${action.id}: poll not sent yet: ${oneLine(p.stderr, 200)}`);
      // "Vote below" with nothing below: say how to answer without it (once).
      if (!action.pollFallbackSent) {
        const f = await notifyText(action.principal.number, 'The poll did not go through. Reply "send it", "edit" or "skip" instead (the poll follows when it can).');
        if (f.code === 0) action.pollFallbackSent = true;
      }
      return;
    }
    action.pollId = p.json.id;
    action.retryAt = null;
  }

  /** Act on the principal's answer (inside the lock). Returns the confirmation text. */
  async function resolve(loops, action, choice) {
    action.answeredAt = now();
    if (choice === 'send') {
      // Saved before the send: if the daemon dies mid-send, it is never sent again.
      action.status = 'sending';
      saveLoops(loops);
      const r = await cli(['send', '--jid', action.to, '--text-file', action.draftFile]);
      if (r.code === 0) { action.status = 'sent'; return `Sent to ${action.toName || action.to}.`; }
      action.status = 'failed';
      return `I couldn't send it to ${action.toName || action.to}: ${oneLine(r.stderr, 200) || 'the send failed'}.`;
    }
    if (choice === 'edit') { action.status = 'editing'; return 'OK, tell me what to change.'; }
    action.status = 'skipped';
    return 'OK, skipped. Nothing was sent.';
  }

  function createAction(loops, { dir, request, chat, proposal }) {
    const principal = principalOf(connectorConfig, request, chat) || (principals[0] && { name: principals[0].name, number: principals[0].number });
    if (!principal) return null;
    ensureDir(actionsDir);
    const id = newId('a');
    const draftFile = path.join(actionsDir, `${id}.txt`);
    fs.writeFileSync(draftFile, proposal.draft, { mode: 0o600 });
    for (const a of loops.actions) if (a.status === 'editing' && a.principal.number === principal.number) a.status = 'superseded';
    const action = {
      id, status: 'unsent', createdAt: now(), principal, to: proposal.to, toName: proposal.toName || null, summary: proposal.summary,
      requester: senderName(request), fromChat: chat, draftFile, textSent: false, pollId: null, followedUp: false, jobDir: path.basename(dir),
    };
    loops.actions.push(action);
    return action;
  }

  const needsDelivery = (a) => (a.status === 'unsent' || (a.status === 'awaiting' && !a.pollId)) && due(a);

  // ------------------------------------------------------------ engine hooks

  /** Before any model call: a typed 1/2/3 from a principal with an approval waiting. */
  async function intercept({ primary, siblings, request }) {
    // A forward is someone else's words: it never approves anything.
    if (primary.kind !== 'prompt' || request.forwarded) return false;
    const principal = principalOf(connectorConfig, request, primary.chat);
    const choice = principal && typedChoice(request.promptText);
    if (!choice) return false;
    return locked(async () => {
      const loops = loadLoops();
      const waiting = loops.actions.filter((a) => a.status === 'awaiting' && a.principal.number === principal.number);
      if (!waiting.length) return false;
      // With more than one waiting, a bare "1" could mean either: settle none of them.
      const action = waiting.length === 1 ? waiting[0] : null;
      let text;
      if (action) {
        text = await resolve(loops, action, choice);
        saveLoops(loops);
      } else {
        text = `${waiting.length} drafts are waiting for your OK (${waiting.map((a) => a.summary).join('; ')}). Please vote on the poll under the one you mean.`;
      }
      ensureDir(actionsDir);
      const file = path.join(actionsDir, `answer-${primary.promptId}.txt`);
      fs.writeFileSync(file, text, { mode: 0o600 });
      await cli(['reply', '--jid', primary.chat, '--id', primary.promptId, '--text-file', file]);
      fs.rmSync(file, { force: true });
      for (const s of siblings) await cli(['react', '--jid', s.chat, '--id', s.promptId, '--emoji', '✅']);
      log(action ? `approval ${action.id}: ${choice} (typed)` : `approval: typed ${choice} with ${waiting.length} waiting; asked to vote`);
      return { outcome: 'approval', action: action ? action.id : null, choice: action ? choice : 'ambiguous' };
    });
  }

  /** Would this prompt settle a waiting approval (a typed 1/2/3 from its principal)? Read-only. */
  function awaitsChoice({ request, chat }) {
    if (!request || request.forwarded) return false;
    const principal = principalOf(connectorConfig, request, chat);
    if (!principal || !typedChoice(request.promptText)) return false;
    return loadLoops().actions.some((a) => a.status === 'awaiting' && a.principal.number === principal.number);
  }

  /** Extra context for a run: the draft the principal is editing. Read-only. */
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
  function afterRun({ dir, control, primary, request }) {
    return locked(async () => {
      const proposal = readJson(path.join(control || dir, 'proposal.json'), null);
      if (proposal) {
        const loops = loadLoops();
        const action = createAction(loops, { dir, request, chat: primary.chat, proposal });
        if (action) {
          saveLoops(loops);
          if (!quiet() && !stopped()) await deliver(action);
          saveLoops(loops);
          log(`approval ${action.id}: ${action.status}`);
        }
      }
      const ops = readJson(path.join(control || dir, 'routine-ops.json'), []);
      if (ops.length) {
        const routines = loadRoutines();
        for (const op of ops) {
          if (op.op === 'add') {
            const next = nextDue(op.schedule, now());
            if (next) routines.push({ ...op.routine, nextDue: next, createdAt: now() });
          } else if (op.op === 'remove') {
            const i = routines.findIndex((r) => r.id === op.id && r.owner === op.owner);
            if (i >= 0) routines.splice(i, 1);
          }
        }
        saveRoutines(routines);
      }
    });
  }

  function onUnfinished({ job, request }) {
    return locked(() => {
      const loops = loadLoops();
      const to = job.kind === 'routine' ? job.notifyTo : (principalOf(connectorConfig, request, job.chat) || principals[0]).number;
      const from = job.kind === 'routine' ? `your routine (${job.principalName})` : senderName(request);
      loops.unfinished.push({ at: now(), key: job.key, chat: job.chat, from, prompt: oneLine(request && request.promptText, 300), to });
      saveLoops(loops);
    }).catch((e) => log(`unfinished: ${e.message}`));
  }

  /** The principal tapped "Try again": the later "I couldn't finish" note for that request is not needed. */
  function dropUnfinished(key) {
    return locked(() => {
      const loops = loadLoops();
      const keep = loops.unfinished.filter((u) => u.key !== key);
      if (keep.length !== loops.unfinished.length) { loops.unfinished = keep; saveLoops(loops); }
    }).catch((e) => log(`unfinished: ${e.message}`));
  }

  // ------------------------------------------------------------ timers

  async function checkVotes(loops) {
    const waiting = loops.actions.filter((a) => a.status === 'awaiting' && a.pollId);
    const byPrincipal = new Map();
    for (const a of waiting) byPrincipal.set(a.principal.number, [...(byPrincipal.get(a.principal.number) || []), a]);
    for (const [number, list] of byPrincipal) {
      const r = await cli(['read', '--jid', `${number.slice(1)}@s.whatsapp.net`, '--cached', '--days', '3', '--limit', '500']);
      if (r.code !== 0 || !r.json || !Array.isArray(r.json.messages)) {
        voteBackoffUntil = now() + VOTE_BACKOFF_MS;
        log(`votes: could not read ${number}'s chat: ${oneLine(r.stderr, 200)}`);
        return;
      }
      for (const a of list) {
        const m = r.json.messages.find((x) => x.id === a.pollId);
        const options = m && m.poll && m.poll.options;
        if (!options) continue;
        const i = options.findIndex((o) => o.votes > 0);
        if (i < 0 || i > 2) continue;
        const text = await resolve(loops, a, CHOICES[i]);
        saveLoops(loops);
        await notifyText(a.principal.number, text);
        log(`approval ${a.id}: ${CHOICES[i]} (vote)`);
      }
    }
  }

  /** New connection alerts since the last pass (the first pass only marks where the log ends). */
  function readHealth(loops) {
    let body = '';
    try { body = fs.readFileSync(paths.events, 'utf8'); } catch { return; }
    if (typeof loops.eventsOffset !== 'number' || loops.eventsOffset > body.length) { loops.eventsOffset = body.length; return; }
    const fresh = body.slice(loops.eventsOffset);
    const cut = fresh.lastIndexOf('\n');
    if (cut < 0) return;
    loops.eventsOffset += cut + 1;
    const to = principals[0] && principals[0].number;
    for (const line of fresh.slice(0, cut).split('\n').filter(Boolean)) {
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      const m = ev.kind === 'alert' && /-alert-(health-down|health-recovered|health-fatal)/.exec(ev.file || '');
      if (!m) continue;
      let text = '';
      try { text = fs.readFileSync(path.join(root, 'requests', path.basename(ev.file)), 'utf8'); } catch { /* gone */ }
      const mins = /about (\d+) minute/.exec(text);
      if (m[1] === 'health-down') localNotify('WhatsApp bot offline', `No WhatsApp connection${mins ? ` for ${mins[1]} min` : ''}. It keeps retrying.`);
      else if (m[1] === 'health-fatal') localNotify('WhatsApp bot stopped', 'WhatsApp closed the session. See logs/listener.log; it may need linking again.');
      else if (to) loops.unfinished.push({ at: 0, to, text: `I was offline${mins ? ` for about ${mins[1]} minutes` : ''} (no WhatsApp connection). I'm back now, and messages sent meanwhile are being picked up.` });
      log(`health: ${m[1]}`);
    }
  }

  /** A note for the first principal, sent on the next timer pass (quiet hours and the cap apply; retried). */
  function ownerNote(text) {
    return locked(() => {
      const loops = loadLoops();
      const to = principals[0] && principals[0].number;
      if (!to) return;
      loops.unfinished.push({ at: 0, to, text });
      saveLoops(loops);
    }).catch((e) => log(`owner note: ${e.message}`));
  }

  async function runTimers() {
    const t = now();
    const loops = loadLoops();
    readHealth(loops);
    for (const a of loops.actions) {
      // Only a crash leaves 'sending' behind (sends happen under the lock): never retried.
      if (a.status === 'sending') {
        a.status = 'failed';
        log(`approval ${a.id}: interrupted mid-send; not retried`);
        loops.unfinished.push({ at: 0, chat: a.fromChat, to: a.principal.number, text: `I was stopped while sending the approved message to ${a.toName || a.to} (${a.summary}), so it may not have gone out. Please check before asking again.` });
        continue;
      }
      if (['unsent', 'awaiting', 'editing'].includes(a.status) && t - a.createdAt > config.pendingHours * HOUR) { a.status = 'expired'; continue; }
      if (needsDelivery(a) && !quiet()) { await deliver(a); saveLoops(loops); }
    }
    if (t - lastVoteCheck >= VOTE_CHECK_MS && t >= voteBackoffUntil && loops.actions.some((a) => a.status === 'awaiting' && a.pollId)) {
      lastVoteCheck = t;
      await checkVotes(loops);
    }
    if (!quiet()) {
      for (const a of loops.actions) {
        if (a.status === 'awaiting' && !a.followedUp && t - a.deliveredAt > config.followUpHours * HOUR && (!a.followRetryAt || a.followRetryAt <= t)) {
          const r = await notifyText(a.principal.number, `Still waiting for your OK: ${a.summary}. Vote on the poll above.`);
          if (r.code === 0) a.followedUp = true; else a.followRetryAt = t + RETRY_MS;
        }
      }
      const keep = [];
      for (const u of loops.unfinished) {
        if (t - u.at > config.followUpHours * HOUR && due(u)) {
          const r = await notifyText(u.to, u.text || `Earlier I couldn't finish a request from ${u.from}: "${u.prompt}". It may need asking again.`);
          if (r.code === 0) continue;
          u.retryAt = t + RETRY_MS;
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
      if (r.nextDue > t || quiet() || !due(r)) continue;
      if (r.asIs) {
        const res = await notifyText(r.notifyTo, r.text);
        if (res.code !== 0) { r.retryAt = t + RETRY_MS; changed = true; log(`routine ${r.id}: not sent: ${oneLine(res.stderr, 200)}`); continue; }
      } else {
        queue.add({
          key: `routine__${r.id}__${r.nextDue}`, kind: 'routine', chat: r.chat, promptId: null, routineId: r.id, text: r.text,
          notifyTo: r.notifyTo, principalName: r.ownerName, tier: r.tier || null, receivedAt: t, hops: 0, attempts: 0,
        });
      }
      r.lastRun = t;
      r.retryAt = null;
      const next = nextDue(r.schedule, t);
      if (next) r.nextDue = next; else routines.splice(routines.indexOf(r), 1);
      changed = true;
    }
    if (changed) saveRoutines(routines);
  }

  /** One timer pass at a time, under the lock; nothing while STOP is set. Errors are logged, never thrown. */
  function tick() {
    if (busy || stopped()) return null;
    busy = true;
    return locked(runTimers).catch((e) => log(`timers: ${e.stack || e.message}`)).finally(() => { busy = false; });
  }

  return { tick, ownerNote, hooks: { intercept, prepare, afterRun, onUnfinished, dropUnfinished, awaitsChoice }, typedChoice, describe };
}

module.exports = { createProactive, typedChoice, principalOf, OPTIONS };
