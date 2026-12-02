'use strict';
/**
 * Quick answers the runtime gives itself, with no model and no daily-cap run:
 *
 *   help     "help", "menu", "what can you do"         what the assistant does
 *   status   "status", "what are you working on", ...  this chat's tasks; with any running, in a
 *                                                       principal's own chat, a "Stop one?" poll
 *   usage    "usage", "usage today", "limits"          today's runs per model (principals only)
 *
 * Only a whole message counts (a word or two, trailing punctuation ignored), so
 * "what's my status at work?" still goes to the model.
 */

const WORDS = {
  help: /^(help|\/help|menu|commands|what can you do|what do you do)$/,
  status: /^(status|tasks|what are you (doing|working on)|what are you up to|what'?s running|are you (busy|working))$/,
  usage: /^(usage|usage today|limits|how much (have i|did i) use(d)?( today)?)$/,
};

const norm = (text) => String(text || '').toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').trim();

/** 'help' | 'status' | 'usage' | null */
function quickCommand(text) {
  const t = norm(text);
  if (!t || t.length > 40) return null;
  for (const [k, re] of Object.entries(WORDS)) if (re.test(t)) return k;
  return null;
}

const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function helpText({ assistant, principal, browser, mail, routines }) {
  return [
    `I'm ${assistant}. Ask me anything, the way you'd text a friend.`,
    '',
    'Things I can do:',
    '• Answer questions and look things up',
    ...(browser ? ['• Use websites for you (I send screenshots and a live view while I work)'] : []),
    ...(principal ? ['• Draft and send messages to people for you (you OK them first)'] : []),
    ...(principal && mail ? ['• Check your email and calendar'] : []),
    ...(principal && routines ? ['• Reminders and daily briefings ("every weekday at 7:30 tell me my meetings")'] : []),
    '',
    'While I work: send another message to steer me, "stop" to stop, "+ <task>" to start a second task beside it.',
    `Quick words: "status" (what I'm working on)${principal ? ', "usage" (today\'s use)' : ''}, "help" (this).`,
  ].join('\n');
}

/** tasks: [{ label, startedAt, step }] running; queued: count. */
function statusText({ tasks, queued, now }) {
  if (!tasks.length && !queued) return 'Nothing right now: I\'m free. Send me something to do.';
  const lines = tasks.map((t, i) => `${i + 1}. ${clip(t.label, 60)} · ${mmss(now - t.startedAt)}${t.step ? `\n   ${clip(t.step, 70)}` : ''}`);
  return [
    tasks.length ? `Working on ${tasks.length === 1 ? 'one task' : `${tasks.length} tasks`}:` : '',
    ...lines,
    queued ? `${tasks.length ? '\n' : ''}${queued} more waiting to start.` : '',
  ].filter(Boolean).join('\n');
}

function usageText({ usage, caps }) {
  const row = (tier, name) => `• ${name}: ${usage[tier] || 0} of ${caps[tier]}`;
  return ['Today so far (runs per model):', row('haiku', 'Quick (Haiku)'), row('sonnet', 'Standard (Sonnet)'), row('opus', 'Deep (Opus)'), '', 'Quick words like this one do not count.'].join('\n');
}

/** The "Stop one?" poll for running tasks (at most 11 of them; WhatsApp polls take 12 options). */
function stopPoll(tasks) {
  const seen = new Set();
  const options = tasks.slice(0, 11).map((t, i) => {
    let o = `Stop ${i + 1}: ${clip(t.label, 80)}`;
    while (seen.has(o)) o += ' ';
    seen.add(o);
    return o;
  });
  return { question: 'Stop one of these?', options: [...options, 'Keep going'] };
}

module.exports = { quickCommand, helpText, statusText, usageText, stopPoll };
