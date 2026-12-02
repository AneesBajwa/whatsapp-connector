'use strict';
/**
 * The runtime's scheduler. Each tick:
 *   - holds everything while runtime-data/STOP exists or a usage-limit
 *     back-off is running;
 *   - per chat, one run at a time; across chats, maxConcurrentRuns;
 *   - a 1:1 chat waits mergeWindowSeconds of quiet, then its queued prompts
 *     run together (the newest is answered; the others get ✅ once it is);
 *   - a prompt whose request is no longer pending (answered, expired) is dropped.
 *
 * A run ends in one of:
 *   answered   the model replied, reacted ✅, or the prompt is no longer pending
 *   handed off the model asked for a stronger tier: the job runs again there
 *   limited    Claude reported a usage limit: all runs pause, the job is kept
 *   failed     retried (maxAttempts); then a fixed reply with no model, and the
 *              job is noted as unfinished for a later follow-up
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { runtimePaths } = require('./config.cjs');
const { createQueue, writeAtomic, ensureDir } = require('./queue.cjs');
const { readRequest, requestStatus, isGroup, attachmentPath } = require('./request.cjs');
const { route } = require('./router.cjs');
const { claudeArgs, runClaude, writeBrowserMcp } = require('./runner.cjs');
const { renderInstructions } = require('./instructions.cjs');
const { connector } = require('./connector.cjs');
const memory = require('./memory.cjs');
const { transcribeJob } = require('./transcribe.cjs');
const { createChrome, sessionFor } = require('./chrome.cjs');

const RETRY_DELAY_MS = 30000;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function stamp(ms) { return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); }

function createEngine({ root, config, connectorConfig, now = Date.now, log = () => {}, hooks = {}, chrome = null }) {
  const paths = runtimePaths(root);
  const chromeMode = config.browser.enabled && config.browser.mode === 'chrome';
  // The bot's real Chrome (runtime/lib/chrome.cjs); tests inject a fake.
  const browserChrome = chromeMode ? chrome || createChrome({
    port: config.browser.chrome.port, userDataDir: config.browser.chrome.userDataDir, launch: config.browser.chrome.launch,
    browserCommand: config.browser.command, log,
  }) : null;
  const queue = createQueue(paths.queue);
  const running = new Map(); // job key -> promise
  const browserRuns = new Set(); // keys of runs that have the browser (one Chrome profile: one at a time)
  const runningChats = new Set();
  const inFlight = new Set();

  const state = () => readJson(paths.state, {});
  const saveState = (s) => { ensureDir(paths.data); writeAtomic(paths.state, JSON.stringify(s, null, 2)); };
  const today = () => new Date(now()).toISOString().slice(0, 10);

  function usage() {
    const s = state();
    return s.usage && s.usage.date === today() ? s.usage : { date: today(), haiku: 0, sonnet: 0, opus: 0 };
  }
  function countRun(tier, delta = 1) {
    const s = state();
    const u = usage();
    u[tier] = Math.max(0, (u[tier] || 0) + delta);
    saveState({ ...s, usage: u });
  }

  function logRun(entry) {
    ensureDir(paths.data);
    fs.appendFileSync(paths.runs, `${JSON.stringify({ at: new Date(now()).toISOString(), ...entry })}\n`, { mode: 0o600 });
  }

  const cli = (args, opts = {}) => connector(config.connector.command, args, { cwd: root, ...opts });

  async function replyFixed(job, text, dir) {
    ensureDir(dir);
    const file = path.join(dir, `fixed-${Date.now()}.txt`);
    fs.writeFileSync(file, text, { mode: 0o600 });
    if (job.kind === 'routine') return cli(['notify', '--jid', job.notifyTo, '--text-file', file]);
    return cli(['reply', '--jid', job.chat, '--id', job.promptId, '--text-file', file]);
  }

  /** What a job asks: its request file, or for a routine, the routine's text. */
  function requestOf(job) {
    if (job.kind === 'routine') {
      return { kind: 'routine', promptText: job.text, attachments: [], from: `${job.principalName} (routine)`, chat: job.chat, id: null };
    }
    return readRequest(job.requestFile);
  }

  // A prompt still waiting for its answer: 'in_progress' is a prompt the runtime
  // marked ⏳ while a usage limit held it (the connector then gives it longer).
  const WAITING = new Set(['pending', 'in_progress']);

  /**
   * While a usage limit holds everything, mark each waiting prompt ⏳ once, so
   * the sender knows it is not lost (and the connector waits longer before
   * expiring it). Routines and watch requests get nothing.
   */
  let signalling = null;
  function signalHeld() {
    if (!config.heldSignal) return Promise.resolve();
    if (!signalling) signalling = signalEach().catch((e) => log(`⏳: ${e.message}`)).finally(() => { signalling = null; });
    return signalling;
  }
  async function signalEach() {
    {
      for (const j of queue.list()) {
        if (j.kind !== 'prompt' || j.signalled || inFlight.has(j.key)) continue;
        if (requestStatus(j.requestFile) !== 'pending') continue;
        // One try per prompt, success or not: it is only a courtesy, and a
        // failing connector must not be hit on every tick of a long hold.
        const r = await cli(['react', '--jid', j.chat, '--id', j.promptId, '--emoji', '⏳']);
        if (r.code !== 0) log(`⏳ for ${j.key} failed: ${(r.stderr || '').trim()}`);
        const cur = queue.list().find((x) => x.key === j.key);
        if (cur) queue.save({ ...cur, signalled: r.code === 0 ? true : 'failed' });
      }
    }
  }

  function held() {
    if (fs.existsSync(paths.stop)) return 'stopped';
    const until = state().backoffUntil || 0;
    if (now() < until) return 'usage-limit';
    return null;
  }

  /** Choose what to start now. Returns the batches started. */
  function tick() {
    const h = held();
    if (h === 'usage-limit') signalHeld();
    if (h) return [];
    const started = [];
    const jobs = queue.list().filter((j) => !inFlight.has(j.key));
    const byChat = new Map();
    for (const j of jobs) {
      if (!byChat.has(j.chat)) byChat.set(j.chat, []);
      byChat.get(j.chat).push(j);
    }
    for (const [chat, list] of byChat) {
      if (running.size >= config.maxConcurrentRuns) break;
      if (runningChats.has(chat)) continue;
      if (list.some((j) => j.notBefore && j.notBefore > now())) continue; // a retry pending: keep its batch together
      const ready = list.filter((j) => !j.notBefore || j.notBefore <= now());
      if (!ready.length) continue;
      // Drop prompts that are no longer waiting for an answer.
      const live = [];
      for (const j of ready) {
        const status = j.kind === 'prompt' ? requestStatus(j.requestFile) : 'pending';
        if (!WAITING.has(status)) {
          queue.remove(j.key);
          logRun({ key: j.key, outcome: 'dropped', status });
        } else live.push(j);
      }
      if (!live.length) continue;
      let batch;
      const carried = live.find((j) => j.tier || j.batchKeys);
      if (carried) {
        batch = [carried, ...live.filter((j) => (carried.batchKeys || []).includes(j.key))];
      } else if (!isGroup(chat) && live.every((j) => j.kind === 'prompt')) {
        const newest = Math.max(...list.map((j) => j.receivedAt));
        if (now() - newest < config.mergeWindowSeconds * 1000) continue;
        const sorted = [...live].sort((a, b) => a.receivedAt - b.receivedAt);
        batch = [sorted[sorted.length - 1], ...sorted.slice(0, -1)];
      } else {
        batch = [live[0]];
      }
      const browser = usesBrowser(batch[0]);
      if (browser && browserRuns.size) continue;
      started.push(start(batch, browser));
    }
    return started;
  }

  /**
   * Close the bot's browser session after a browser run (also after a timeout
   * kill), so the next chat never inherits its tabs. Logins stay in the
   * profile folder. Needs a command ending in "mcp" (["agent-browser","mcp"]).
   */
  function closeBrowser() {
    const cmd = config.browser.command;
    if (cmd[cmd.length - 1] !== 'mcp') return Promise.resolve();
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd[0], [...cmd.slice(1, -1), 'close'], {
          stdio: 'ignore', env: { ...process.env, AGENT_BROWSER_SESSION: 'bot-runtime', AGENT_BROWSER_PROFILE: paths.browserProfile },
        });
      } catch (e) { log(`browser close: ${e.message}`); resolve(); return; }
      const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
      child.on('error', (e) => { clearTimeout(timer); log(`browser close: ${e.message}`); resolve(); });
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
  }

  /**
   * May this job have the browser at all (browser.who)? The browser can be
   * signed in to the owner's accounts, so by default only a principal's own
   * 1:1 chat and their routines get it. The one check used for the gate, the
   * MCP config, the allowed tools and the instructions.
   */
  function browserAllowed(job, request) {
    if (!config.browser.enabled) return false;
    if (job.kind === 'routine') return true;
    const who = config.browser.who;
    if (who === 'everyone') return true;
    const principal = / \(allowed sender, principal\)/.test((request && request.from) || '');
    return principal && (who === 'principals' || !isGroup(job.chat));
  }

  /**
   * "typing..." in the chat while a run works on a prompt: now and every 20 s
   * (WhatsApp drops it after about 25 s). Best effort: the first failure (no
   * listener, say) ends it for this run. Returns stop().
   */
  function startTyping(job) {
    if (!config.typing || job.kind !== 'prompt' || !job.promptId) return async () => {};
    let alive = true;
    let busy = null;
    const args = ['typing', '--jid', job.chat, '--id', job.promptId];
    const ping = () => {
      if (!alive || busy) return;
      busy = cli(args).then((r) => { if (r.code !== 0) alive = false; }, () => { alive = false; }).finally(() => { busy = null; });
    };
    ping();
    const timer = setInterval(ping, 20000);
    if (timer.unref) timer.unref();
    return async () => {
      clearInterval(timer);
      if (busy) await busy;
      const was = alive;
      alive = false;
      if (was) await cli([...args, '--stop']).catch(() => {});
    };
  }

  function usesBrowser(job) {
    try {
      const request = requestOf(job);
      return browserAllowed(job, request) && route({ job, request, config }).tier !== 'haiku';
    } catch { return false; }
  }

  function start(batch, browser = false) {
    const [primary] = batch;
    if (browser) browserRuns.add(primary.key);
    for (const j of batch) inFlight.add(j.key);
    runningChats.add(primary.chat);
    const p = runBatch(primary, batch.slice(1))
      .catch((e) => { log(`run failed: ${e.stack || e.message}`); })
      .finally(() => {
        for (const j of batch) inFlight.delete(j.key);
        runningChats.delete(primary.chat);
        running.delete(primary.key);
        browserRuns.delete(primary.key);
        if (hooks.onIdle && !running.size) hooks.onIdle();
      });
    running.set(primary.key, p);
    return p;
  }

  function prepareJobDir(primary, siblings, tier) {
    const dir = path.join(paths.jobs, `${stamp(now())}-${primary.key}-${tier}`);
    ensureDir(dir);
    const copyReq = (job, name) => {
      fs.copyFileSync(job.requestFile, path.join(dir, name));
      for (const a of readRequest(job.requestFile).attachments) {
        const src = attachmentPath(root, a.file);
        if (!src || !fs.existsSync(src)) continue;
        const dest = path.resolve(dir, a.file);
        if (!dest.startsWith(dir + path.sep)) continue;
        ensureDir(path.dirname(dest));
        fs.copyFileSync(src, dest);
      }
    };
    if (primary.kind === 'routine') {
      fs.writeFileSync(path.join(dir, 'request.md'), [
        `# Routine for ${primary.principalName}`, '',
        `${primary.principalName} set this up to run on a schedule, and it is due now. Do what it says. Your reply (the job tool's reply) is sent to ${primary.principalName}'s chat as a new message; there is no message to quote or react to.`, '',
        '## Routine', ...String(primary.text).split('\n').map((l) => `> ${l}`), '',
      ].join('\n'), { mode: 0o600 });
    } else copyReq(primary, 'request.md');
    const siblingNames = siblings.map((s, i) => { const n = `earlier-${i + 1}.md`; copyReq(s, n); return n; });
    return { dir, siblingNames };
  }

  async function runBatch(primary, siblings) {
    try {
      await runBatchInner(primary, siblings);
    } catch (e) {
      log(`run failed: ${e.stack || e.message}`);
      await failAttempt(primary, siblings, { key: primary.key, tier: primary.tier || null, error: e.message }, path.join(paths.data, 'fixed'));
    }
  }

  /** A run that did not finish: retry later, or give up with the fixed reply. */
  async function failAttempt(primary, siblings, base, dir) {
    const attempts = (primary.attempts || 0) + 1;
    if (attempts < config.maxAttempts) {
      queue.save({ ...primary, attempts, notBefore: now() + RETRY_DELAY_MS, batchKeys: siblings.map((s) => s.key), tier: base.tier || primary.tier || null });
      logRun({ ...base, outcome: 'retry', attempts });
      return;
    }
    let fixed = { code: null };
    try {
      fixed = await replyFixed(primary, config.fallbackText, dir);
      for (const s of siblings) await cli(['react', '--jid', s.chat, '--id', s.promptId, '--emoji', '✅']);
    } catch (e) { log(`fallback reply failed: ${e.message}`); }
    for (const j of [primary, ...siblings]) queue.remove(j.key);
    if (hooks.onUnfinished) {
      let request = null;
      try { request = requestOf(primary); } catch { /* gone */ }
      hooks.onUnfinished({ job: primary, tier: base.tier, request });
    }
    logRun({ ...base, outcome: 'failed', attempts, fallbackCode: fixed.code });
  }

  async function runBatchInner(primary, siblings) {
    const request = requestOf(primary);
    // A typed answer to an approval ("1", "send it") is settled here, with no model.
    const settled = hooks.intercept ? await hooks.intercept({ primary, siblings, request }) : null;
    if (settled) {
      for (const j of [primary, ...siblings]) queue.remove(j.key);
      logRun({ key: primary.key, ...settled });
      return;
    }
    const { tier, why } = route({ job: primary, request, config });
    if (usage()[tier] >= config.runsPerDay[tier]) {
      const r = await replyFixed(primary, config.capText, path.join(paths.data, 'fixed'));
      for (const s of siblings) await cli(['react', '--jid', s.chat, '--id', s.promptId, '--emoji', '✅']);
      for (const j of [primary, ...siblings]) queue.remove(j.key);
      logRun({ key: primary.key, tier, outcome: 'capped', replyCode: r.code });
      return;
    }
    countRun(tier); // before any await: two chats starting together must not both slip under the cap
    const { dir, siblingNames } = prepareJobDir(primary, siblings, tier);
    const memoryDir = memory.ensureChat(paths.memory, primary.chat);
    const { transcripts, unheard } = primary.kind === 'routine' ? { transcripts: [], unheard: [] }
      : await transcribeJob({ dir, requests: [primary, ...siblings], config, log });
    const extra = hooks.prepare ? hooks.prepare({ dir, primary, request }) : { notes: '', principal: null };
    const jobFile = {
      chat: primary.chat, promptId: primary.promptId, siblings: siblings.map((s) => s.promptId),
      connectorCommand: config.connector.command, root, tier, hops: primary.hops || 0, maxHandoffs: config.maxHandoffs,
      kind: primary.kind, memoryDir, principal: extra.principal || null, notifyTo: primary.notifyTo || null,
    };
    fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(jobFile, null, 2), { mode: 0o600 });
    const instructionsFile = path.join(dir, 'instructions.md');
    let noBrowserWhy = null;
    let browser = null;
    let browserMode = null;
    let session = null;
    if (tier !== 'haiku' && browserAllowed(primary, request)) {
      if (!chromeMode) {
        browserMode = 'isolated';
        browser = writeBrowserMcp(dir, config.browser, { AGENT_BROWSER_PROFILE: paths.browserProfile, AGENT_BROWSER_SESSION: 'bot-runtime' });
      } else {
        const ready = await browserChrome.ensure();
        if (ready.ok) {
          browserMode = 'chrome';
          session = sessionFor(`${primary.key}#${primary.hops || 0}#${primary.attempts || 0}`);
          fs.writeFileSync(path.join(dir, 'browser-before.json'), JSON.stringify(await browserChrome.pageTargets()), { mode: 0o600 });
          browser = writeBrowserMcp(dir, config.browser, { AGENT_BROWSER_SESSION: session, BOT_BROWSER_CDP_PORT: String(config.browser.chrome.port) });
        } else {
          noBrowserWhy = 'the browser is not available right now';
          log(`chrome: ${ready.why}`);
        }
      }
    } else if (tier !== 'haiku') {
      noBrowserWhy = config.browser.enabled ? 'the browser is only for the owner\'s own requests' : null;
    }
    if (session) {
      jobFile.browser = { mode: 'chrome', session, port: config.browser.chrome.port };
      jobFile.browserCommand = config.browser.command; // bot-tool's `recording` drives the same session
      fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(jobFile, null, 2), { mode: 0o600 });
    }
    fs.writeFileSync(instructionsFile, renderInstructions({
      assistant: connectorConfig.assistantName, tier, siblings: siblingNames, transcripts, unheard,
      canHandOff: (primary.hops || 0) < config.maxHandoffs, memoryDir, notes: extra.notes,
      routine: primary.kind === 'routine', principal: !!extra.principal, browser: browserMode, noBrowserWhy,
    }), { mode: 0o600 });
    const prompt = 'A new WhatsApp request is in request.md in your working folder. Handle it as your instructions say, using the job tool.';
    const args = claudeArgs({ tier, model: config.claude.models[tier], prompt, instructionsFile, addDirs: [memoryDir], mcpConfigFile: browser, chrome: browserMode === 'chrome' });
    const env = { ...process.env, BOT_JOB_DIR: dir, PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}` };
    const stopTyping = startTyping(primary);
    let r;
    try {
      r = await runClaude({ command: config.claude.command, args, cwd: dir, env, timeoutMs: config.runTimeoutSeconds * 1000 });
    } finally { await stopTyping(); }
    if (browserMode === 'isolated') await closeBrowser();
    if (browserMode === 'chrome') {
      try {
        const { closed } = await browserChrome.cleanupRun({ jobDir: dir, session });
        if (closed.length) log(`chrome: closed ${closed.length} tab(s) of ${primary.key}`);
      } catch (e) { log(`chrome cleanup: ${e.message}`); }
    }
    fs.writeFileSync(path.join(dir, 'claude-result.json'), JSON.stringify({ code: r.code, timedOut: r.timedOut, result: r.result, stderr: r.stderr.slice(-4000) }, null, 2), { mode: 0o600 });

    const replies = readJson(path.join(dir, 'replied.json'), []);
    const reacted = readJson(path.join(dir, 'reacted.json'), {}).emoji === '✅';
    const handoff = readJson(path.join(dir, 'handoff.json'), null);
    const status = primary.kind === 'routine' ? null : requestStatus(primary.requestFile);
    const base = { key: primary.key, tier, why, ms: r.ms, code: r.code, timedOut: r.timedOut, cost: r.result && r.result.total_cost_usd };

    if (r.usageLimited && !replies.length) {
      const s = state();
      saveState({ ...s, backoffUntil: now() + config.usageBackoffMinutes * 60000 });
      countRun(tier, -1);
      logRun({ ...base, outcome: 'usage-limit' });
      return;
    }
    if (handoff && !replies.length && (WAITING.has(status) || primary.kind === 'routine')) {
      const next = { ...primary, tier: handoff.tier, hops: (primary.hops || 0) + 1, batchKeys: siblings.map((s) => s.key), handoffWhy: handoff.why };
      queue.save(next);
      logRun({ ...base, outcome: 'handed-off', to: handoff.tier });
      return;
    }
    if (replies.length || reacted || (status && !WAITING.has(status))) {
      if (replies.length) {
        for (const s of siblings) await cli(['react', '--jid', s.chat, '--id', s.promptId, '--emoji', '✅']);
      }
      for (const j of [primary, ...siblings]) queue.remove(j.key);
      if (hooks.afterRun) {
        try { await hooks.afterRun({ dir, primary, request }); } catch (e) { log(`after run: ${e.stack || e.message}`); }
      }
      memory.logJob(paths.memory, primary.chat, {
        at: now(), from: request.from, prompt: [...siblings.map((s) => readRequest(s.requestFile).promptText), request.promptText].join('\n'),
        reply: replies.map((x) => x.text).filter(Boolean).join('\n') || (reacted ? '(closed with ✅, no reply)' : '(no reply)'), tier,
      });
      logRun({ ...base, outcome: 'answered', replies: replies.length, reacted });
      return;
    }
    await failAttempt(primary, siblings, base, dir);
  }

  /** Wait for every run in progress. */
  async function idle() {
    while (running.size || signalling) await Promise.all([...running.values(), signalling]);
  }

  return { tick, idle, held, usage, running: () => running.size, paths, chrome: browserChrome };
}

module.exports = { createEngine };
