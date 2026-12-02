'use strict';
/**
 * What a run is doing, shown in the prompt's chat while it works (connector
 * `progress`, through the listener):
 *
 *   - a status line once the run has taken firstAfterSeconds, then edited in
 *     place every intervalSeconds: the time so far and the last few steps
 *     (what the model said it is doing, and its tool calls in plain words).
 *     When something was posted below it (a screenshot, a message the model
 *     sent), the next update is a new status line at the bottom instead;
 *   - page screenshots the browser proxy wrote to <job>/progress.jsonl (chrome
 *     mode, a principal's own 1:1 chat only), sent as they come;
 *   - at the end, the last status line becomes "Finished in m:ss" (or
 *     "Stopped ...");
 *   - with a live view (lib/liveview.cjs), a "Watch live" link under the
 *     steps while the run works (the final line drops it: the link has ended).
 *
 * Best effort throughout: a failed progress message never affects the run.
 * Text typed into web pages is never shown.
 */

const fs = require('fs');
const path = require('path');

const KEEP_STEPS = 4;
const STEP_MAX = 140;
const POLL_MS = 1500;

const clip = (s, n = STEP_MAX) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const firstSentence = (s) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); const m = /^(.{12,}?[.!?:])(\s|$)/.exec(t); return clip(m ? m[1] : t); };
const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function where(u) {
  try {
    const url = new URL(u);
    const p = url.pathname === '/' ? '' : url.pathname;
    return clip(`${url.host.replace(/^www\./, '')}${p}`, 70);
  } catch { return clip(u, 70); }
}

const BOT_TOOL_STEPS = {
  read: 'Reading the chat', reply: 'Sending the answer', react: 'Reacting', download: 'Opening the attachment',
  handoff: 'Passing this to a stronger model', 'send-image': 'Sending a picture', 'send-video': 'Sending a video',
  propose: 'Messaging someone for you', routine: 'Updating routines', code: 'Opening a Claude Code session', ask: 'Waiting for your vote on the poll',
  handover: 'Waiting for you to take over the page',
};
const BROWSER_STEPS = {
  read: 'Reading the page', snapshot: 'Looking at the page', fill: 'Typing into a field', type: 'Typing into a field',
  check: 'Ticking a box', uncheck: 'Unticking a box', select: 'Choosing an option', scroll: 'Scrolling',
  wait_ms: 'Waiting for the page', wait_for_selector: 'Waiting for the page', wait_for_text: 'Waiting for the page', wait_for_load: 'Waiting for the page',
  screenshot: 'Taking a screenshot', get_text: 'Reading text on the page', get_url: null, get_title: null, close: null,
  back: 'Going back', forward: 'Going forward', reload: 'Reloading the page',
};

/** One tool call in plain words, or null for one not worth showing. */
function describeTool(name, input = {}) {
  const n = String(name || '');
  const m = /^mcp__browser__agent_browser_(.+)$/.exec(n);
  if (m) {
    const t = m[1];
    if (t === 'open') return `Opening ${where(input.url)}`;
    if (t === 'click') return /^@?e\d+$/.test(String(input.selector || '')) || !input.selector ? 'Clicking on the page' : `Clicking ${clip(input.selector, 50)}`;
    if (t === 'press') return `Pressing ${clip(input.key, 20)}`;
    return Object.prototype.hasOwnProperty.call(BROWSER_STEPS, t) ? BROWSER_STEPS[t] : 'Using the browser';
  }
  if (n === 'Bash') {
    const c = /bot-tool\.cjs\s+([a-z-]+)/.exec(String(input.command || ''));
    return c ? BOT_TOOL_STEPS[c[1]] || 'Working' : 'Working';
  }
  if (/^mcp__claude_ai_Gmail__/.test(n)) return 'Checking your email';
  if (/^mcp__claude_ai_Google_Calendar__/.test(n)) return 'Checking your calendar';
  if (n === 'WebSearch') return `Searching the web: ${clip(input.query, 60)}`;
  if (n === 'WebFetch') return `Fetching ${where(input.url)}`;
  if (n === 'Read') return /request\.md$|earlier-\d+\.md$|steer-\d+\.md$/.test(String(input.file_path || '')) ? 'Reading the request' : 'Reading notes';
  if (n === 'Write' || n === 'Edit') return /answer|reply|draft/i.test(String(input.file_path || '')) ? 'Writing the answer' : 'Writing notes';
  return null;
}

/** The steps in one stream-json event (the model's own words first). */
function stepsOf(ev) {
  if (!ev || ev.type !== 'assistant' || !ev.message || !Array.isArray(ev.message.content)) return [];
  const out = [];
  for (const b of ev.message.content) {
    if (b.type === 'thinking' && b.thinking && b.thinking.trim()) out.push(`💭 ${firstSentence(b.thinking)}`);
    else if (b.type === 'text' && b.text && b.text.trim()) out.push(`💭 ${firstSentence(b.text)}`);
    else if (b.type === 'tool_use') { const d = describeTool(b.name, b.input || {}); if (d) out.push(d); }
  }
  return out;
}

/**
 * @param {object} o
 * @param {object} o.job       { chat, promptId }
 * @param {string} o.dir       the job folder
 * @param {object} o.settings  config.progress
 * @param {function} o.cli     connector argv -> Promise<{ code, json }>
 */
function createProgress({ job, dir, control = null, settings, cli, now = Date.now, log = () => {}, shots = false, view = null }) {
  const started = now();
  const steps = [];
  let total = 0;
  let statusId = null;
  let statusAt = 0;
  let lastText = null;
  let buried = false;
  let chain = Promise.resolve();
  let timer = null;
  let shotOffset = 0;
  let toolLines = 0;
  let ended = false;
  let replied = false; // the answer is out: no new status lines (the prompt is closed)
  let failures = 0;
  let viewMsgId = null; // the one status message that carries the live link (once per task)
  let viewText = null;

  const call = async (args) => {
    const r = await cli(['progress', '--jid', job.chat, '--id', job.promptId, ...args]);
    if (r.code !== 0) log(`progress ${args[0]} refused (exit ${r.code}): ${String(r.stderr || r.stdout || '').trim().slice(0, 200)}`);
    return r;
  };
  const queue = (fn) => { chain = chain.then(fn).catch((e) => log(`progress: ${e.message}`)); return chain; };

  function addSteps(list) {
    for (const s of list) {
      total += 1;
      if (steps[steps.length - 1] === s) continue;
      steps.push(s);
      if (steps.length > KEEP_STEPS) steps.shift();
    }
  }

  function render(final = null) {
    if (final) return `${final} in ${mmss(now() - started)}${total ? ` · ${total} step${total === 1 ? '' : 's'}` : ''}`;
    // The link goes in the first status message only: later ones (after a screenshot buries it) leave it out.
    const withView = view && (!viewMsgId || (viewMsgId === statusId && !buried));
    return [`⏳ Working… ${mmss(now() - started)}`, ...steps.map((s) => `• ${s}`), ...(withView ? ['', `👁 Watch live:\n${view}`] : [])].join('\n');
  }

  /** Anything the model posted itself (a picture, a kept-open reply) sits below the status line. */
  function checkToolLog() {
    let lines;
    try { lines = fs.readFileSync(path.join(dir, 'tool.log'), 'utf8').split('\n').filter(Boolean); } catch { return; }
    for (const l of lines.slice(toolLines)) {
      try {
        const cmd = JSON.parse(l).cmd;
        if (/^(send-image|send-video|reply|ask|handover)$/.test(cmd)) buried = true;
        if (cmd === 'reply') replied = true;
      } catch { /* skip */ }
    }
    toolLines = lines.length;
  }

  async function sendStatus(text) {
    if (failures >= 3) return;
    if (statusId && !buried) {
      const r = await call(['--edit', statusId, '--text', text]);
      if (r.code === 0) { lastText = text; if (statusId === viewMsgId) viewText = text; } else failures += 1; // never a new message instead
      return;
    }
    const r = await call(['--text', text]);
    if (r.code === 0 && r.json && r.json.id) {
      statusId = r.json.id; buried = false; lastText = text;
      if (view && !viewMsgId && text.includes(view)) { viewMsgId = statusId; viewText = text; }
    } else failures += 1;
  }

  function relayShots() {
    if (!shots) return;
    let body;
    try { body = fs.readFileSync(path.join(control || dir, 'progress.jsonl'), 'utf8'); } catch { return; } // written by the proxy, not the run
    const fresh = body.slice(shotOffset);
    const cut = fresh.lastIndexOf('\n');
    if (cut < 0) return;
    shotOffset += cut + 1;
    for (const line of fresh.slice(0, cut).split('\n').filter(Boolean)) {
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type !== 'shot' || typeof ev.file !== 'string') continue;
      const file = path.resolve(dir, ev.file);
      if (!file.startsWith(dir + path.sep)) continue;
      queue(async () => {
        if (ended) return;
        const r = await call(['--file', file, '--caption', `🌐 ${where(ev.url || '')}`]);
        if (r.code === 0) buried = true;
      });
    }
  }

  function poll() {
    relayShots();
    checkToolLog();
    const t = now();
    // With a live view the link goes out at once: browser runs are often done in under a minute.
    if (!view && t - started < settings.firstAfterSeconds * 1000) return;
    if (statusId && t - statusAt < settings.intervalSeconds * 1000) return;
    statusAt = t;
    queue(async () => { if (!ended && !replied) { const text = render(); if (text !== lastText || buried) await sendStatus(text); } });
  }

  return {
    onEvent(ev) { addSteps(stepsOf(ev)); },
    /** Note a step the runtime itself took (a message added mid-run). */
    note(step) { addSteps([step]); },
    start() {
      if (timer) return;
      timer = setInterval(poll, POLL_MS);
      if (timer.unref) timer.unref();
    },
    /** End: the last status line says how it ended. Resolves when every progress message is out. */
    async stop(final = '✓ Finished') {
      if (timer) clearInterval(timer);
      timer = null;
      relayShots(); // the last page too
      await chain;
      ended = true;
      if (statusId) await queue(async () => { await call(['--edit', statusId, '--text', render(final)]); });
      // The link's message, when it is not the last one: the link has ended.
      if (viewMsgId && viewMsgId !== statusId && viewText) {
        await queue(async () => { await call(['--edit', viewMsgId, '--text', viewText.replace(/\n\n👁 Watch live:\n\S+$/, '\n\n👁 Live view ended')]); });
      }
    },
    steps: () => [...steps],
  };
}

module.exports = { createProgress, describeTool, stepsOf, mmss, where };
