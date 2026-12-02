'use strict';
/**
 * The bot's browser in "chrome" mode: a real Google Chrome, started normally
 * (no automation flags, its own cookie store), with its own profile folder
 * that the owner signs in to by hand, and a debugging port on 127.0.0.1.
 * agent-browser attaches to it per run (`--cdp <port> --pin-tab`, added by
 * runtime/bin/browser-mcp.cjs), each run in a fresh session on its own tab.
 *
 *   ensure()        Chrome on the port, and started with OUR profile folder
 *                   (else another program owns the port: never attach).
 *                   One launch at a time; after a failed launch, none for a minute
 *   cleanupRun()    after a run: end the session, close the run's tabs (the
 *                   ones it drove and any they opened); the owner's tabs and
 *                   the tabs of runs still at work (keep) stay
 *   ensureTab()     at least one tab open (a blank one when there is none)
 *   keep()          the daemon's watchdog (browser.chrome.keepOpen): Chrome
 *                   running, one tab open, and, while no run has the browser,
 *                   stale tabs closed: a page whose address has not changed
 *                   for staleMs, and every blank tab but one
 *   sweepSessions() at start: end bot-* sessions a crash left behind
 *
 * Chrome refuses remote debugging on its default profile (Chrome 136+), and
 * the bot should not hold the everyday profile anyway: this is a dedicated
 * profile, like the apply lanes in ai-job-search.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const LOOPBACK = '127.0.0.1';
const LAUNCH_BACKOFF_MS = 60000;
const BLANK = new Set(['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/']);
const isBlank = (url) => BLANK.has(url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

/** Session name for one run: fresh per job, so a stale pin can never carry over. */
const sessionFor = (jobKey) => `bot-${crypto.createHash('sha1').update(String(jobKey)).digest('hex').slice(0, 10)}`;

function defaultLaunch(dir, port) {
  return ['open', '-gna', 'Google Chrome', '--args', `--user-data-dir=${dir}`, `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check'];
}

function run(cmd, args, { timeoutMs = 15000, env } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, env: env || process.env }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

async function getJson(url, timeoutMs = 2000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

/** One CDP command over the browser websocket. */
function cdp(wsUrl, method, params = {}, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let ws;
    const done = (v) => { try { ws.close(); } catch { /* closed */ } resolve(v); };
    const timer = setTimeout(() => done(null), timeoutMs);
    try { ws = new WebSocket(wsUrl); } catch { clearTimeout(timer); resolve(null); return; }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) { clearTimeout(timer); done(m.result || null); } };
    ws.onerror = () => { clearTimeout(timer); done(null); };
  });
}

/**
 * @param {object} o
 * @param {number} o.port
 * @param {string} o.userDataDir   created if missing; compared and launched by its real path
 * @param {string[]|null} o.launch argv with {userDataDir} and {port}; null = open -gna "Google Chrome" ...
 * @param {string[]} o.browserCommand  agent-browser argv ending in "mcp" (its CLI is the same minus "mcp")
 */
function createChrome({ port, userDataDir, launch = null, browserCommand = ['agent-browser', 'mcp'], log = () => {}, now = Date.now }) {
  const base = `http://${LOOPBACK}:${port}`;
  const dir = () => { fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 }); return fs.realpathSync(userDataDir); };
  const cli = browserCommand[browserCommand.length - 1] === 'mcp' ? browserCommand.slice(0, -1) : null;

  const version = () => getJson(`${base}/json/version`);

  /** Command line of the process listening on the port, or null. */
  async function listenerCommand() {
    const l = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
    const pid = l.stdout.split('\n').map((s) => s.trim()).find(Boolean);
    if (!pid) return null;
    const p = await run('ps', ['-o', 'command=', '-p', pid]);
    return p.stdout.trim() || null;
  }

  /** { up, ours, real, browser, why } without starting anything. */
  async function status() {
    const v = await version();
    if (!v) return { up: false, ours: false, real: false, why: `nothing answers on ${LOOPBACK}:${port}` };
    const cmd = await listenerCommand();
    const ours = !!cmd && cmd.includes(`--user-data-dir=${dir()}`);
    const real = /^Chrome\//.test(v.Browser || '');
    const why = !ours ? `port ${port} belongs to another program, not the bot's Chrome (${dir()})`
      : !real ? `the browser on port ${port} is ${v.Browser}, not regular Chrome` : null;
    return { up: true, ours, real, browser: v.Browser, why };
  }

  let ensuring = null;
  let launchAfter = 0;
  /** Make sure the bot's Chrome is up. Returns { ok, why }. One at a time: a second caller shares the first one's launch. */
  function ensure(opts) {
    if (!ensuring) ensuring = ensureOnce(opts).finally(() => { ensuring = null; });
    return ensuring;
  }

  async function ensureOnce({ waitMs = 10000 } = {}) {
    let s = await status();
    if (s.up) return { ok: s.ours && s.real, why: s.why };
    if (!launch && process.env.NODE_TEST_CONTEXT) return { ok: false, why: 'refusing to start the real Chrome under node --test' };
    if (now() < launchAfter) return { ok: false, why: `Chrome is not running; the last start failed, trying again in ${Math.ceil((launchAfter - now()) / 1000)} s` };
    launchAfter = now() + LAUNCH_BACKOFF_MS; // cleared once it is up
    const d = dir();
    const argv = (launch || defaultLaunch(d, port)).map((a) => a.replace('{userDataDir}', d).replace('{port}', String(port)));
    const r = await run(argv[0], argv.slice(1), { timeoutMs: 15000 });
    if (r.code !== 0) return { ok: false, why: `could not start Chrome: ${r.stderr.trim() || `exit ${r.code}`}` };
    for (let t = 0; t < waitMs; t += 500) {
      await sleep(500);
      s = await status();
      if (s.up) break;
    }
    if (!s.up) return { ok: false, why: `Chrome did not open its debugging port ${port} within ${waitMs / 1000} s` };
    launchAfter = 0;
    log(`chrome: started on ${port} (${s.browser})`);
    return { ok: s.ours && s.real, why: s.why };
  }

  async function pageTargets() {
    const list = await getJson(`${base}/json/list`);
    return Array.isArray(list) ? list.filter((t) => t.type === 'page').map((t) => ({ id: t.id, url: t.url })) : [];
  }

  async function newTab(url = 'about:blank') {
    try {
      const r = await fetch(`${base}/json/new?${url}`, { method: 'PUT', signal: AbortSignal.timeout(3000) });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  }

  async function closeTab(id) {
    const r = await fetch(`${base}/json/close/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
    return !!(r && r.ok);
  }

  /** At least one tab open: Chrome on a Mac keeps running with no window, and agent-browser then opens a stray blank of its own. */
  async function ensureTab() {
    if ((await pageTargets()).length) return false;
    return !!(await newTab());
  }

  const seen = new Map(); // tab id -> { url, since }: when its address last changed
  /**
   * The watchdog pass. busy: a run has the browser (its tabs are not ours to
   * judge), so only Chrome and the one tab are kept. Returns { ok, why, closed, opened }.
   */
  async function keep({ busy = false, staleMs = 15 * 60000 } = {}) {
    const s = await ensure();
    if (!s.ok) return { ok: false, why: s.why, closed: [], opened: false };
    const t = now();
    const tabs = await pageTargets();
    const ids = new Set(tabs.map((x) => x.id));
    for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
    for (const x of tabs) { const k = seen.get(x.id); if (!k || k.url !== x.url) seen.set(x.id, { url: x.url, since: t }); }
    const closed = [];
    if (!busy) {
      const blanks = tabs.filter((x) => isBlank(x.url));
      const stale = [...tabs.filter((x) => !isBlank(x.url) && t - seen.get(x.id).since >= staleMs), ...blanks.slice(1)];
      if (stale.length && stale.length === tabs.length) await newTab(); // the spare first: never no tab at all
      for (const x of stale) if (await closeTab(x.id)) { closed.push(x.id); seen.delete(x.id); }
    }
    const opened = await ensureTab();
    return { ok: true, why: null, closed, opened };
  }

  /** End an agent-browser session (disconnects; never quits a Chrome it attached to). */
  function closeSession(session) {
    if (!cli) return Promise.resolve();
    return run(cli[0], [...cli.slice(1), 'close'], { env: { ...process.env, AGENT_BROWSER_SESSION: session } });
  }

  /**
   * After a run (also after a timeout kill): end the session, then close the tabs the run drove (browser-targets.json, written
   * by the proxy) and every tab they opened. Other tabs are left alone.
   */
  async function cleanupRun({ jobDir, session, keep = new Set(), othersActive = false }) {
    await closeSession(session);
    // Functions are read now, after the session has ended: a run that started meanwhile counts.
    if (typeof keep === 'function') keep = keep();
    if (typeof othersActive === 'function') othersActive = othersActive();
    const mine = new Set(readJson(path.join(jobDir, 'browser-targets.json'), []));
    // agent-browser's first attach to a Chrome with no ordinary tab also opens
    // an about:blank of its own (probed, 0.38.2): one that appeared during the
    // run and is still blank goes too.
    // With other runs at work a new blank may be theirs: it is left to the keeper (extra blanks, once idle).
    const before = othersActive ? null : readJson(path.join(jobDir, 'browser-before.json'), null);
    if (Array.isArray(before)) {
      const had = new Set(before.map((t) => t.id));
      for (const t of await pageTargets()) if (t.url === 'about:blank' && !had.has(t.id)) mine.add(t.id);
    }
    if (!mine.size) return { closed: [] };
    const v = await version();
    const infos = v && v.webSocketDebuggerUrl ? ((await cdp(v.webSocketDebuggerUrl, 'Target.getTargets')) || {}).targetInfos || [] : [];
    let grew = true;
    while (grew) { // tabs opened by the run's tabs, and by those, ...
      grew = false;
      for (const t of infos) if (t.openerId && mine.has(t.openerId) && !mine.has(t.targetId)) { mine.add(t.targetId); grew = true; }
    }
    const open = new Set((await pageTargets()).map((t) => t.id));
    const closed = [];
    for (const id of mine) {
      if (open.has(id) && !keep.has(id) && await closeTab(id)) closed.push(id);
    }
    return { closed };
  }

  /** End bot-* sessions left by a crash. */
  async function sweepSessions() {
    if (!cli) return [];
    const r = await run(cli[0], [...cli.slice(1), 'session', 'list']);
    const stale = r.stdout.split('\n').map((l) => l.replace(/^[\s→*]+/, '').trim()).filter((s) => /^bot-[0-9a-f]{10}$/.test(s));
    for (const s of stale) await closeSession(s);
    return stale;
  }

  return { port, ensure, status, pageTargets, cleanupRun, ensureTab, keep, sweepSessions, closeSession, dir };
}

module.exports = { createChrome, sessionFor, defaultLaunch };
