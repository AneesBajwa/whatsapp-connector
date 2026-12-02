'use strict';
/**
 * runtime-config.json (git-ignored, next to muse-config.json): how the bot
 * runtime runs Claude Code for each prompt. Every key is optional.
 *
 * The runtime only works with a connector in bot mode: it answers prompts
 * from allowed senders. Owner mode keeps whatever wakes Muse today.
 */

const fs = require('fs');
const path = require('path');

const TIERS = ['haiku', 'sonnet', 'opus'];

const DEFAULTS = {
  // argv of the Claude Code CLI; the runtime adds its own flags.
  claude: { command: ['claude'], models: { haiku: 'haiku', sonnet: 'sonnet', opus: 'opus' } },
  // argv of the connector CLI; null means `node <root>/bin/whatsapp-cli.cjs`.
  connector: { command: null },
  maxConcurrentRuns: 2,
  runTimeoutSeconds: 900,
  mergeWindowSeconds: 8,
  maxHandoffs: 2,
  maxAttempts: 2,
  usageBackoffMinutes: 30,
  runsPerDay: { haiku: 300, sonnet: 60, opus: 30 },
  workChats: [],
  fallbackText: "Sorry, I couldn't finish that just now. Please try again in a bit.",
  capText: "I've hit today's limit for this kind of request. Please try again tomorrow.",
  stoppedText: 'Stopped, as you asked.',
  // mode "chrome": a real, signed-in Google Chrome (runtime/lib/chrome.cjs); "isolated": agent-browser's own profile.
  // who: which jobs get the browser. "principal-dm" (a principal's own 1:1 chat, and their routines),
  // "principals" (any chat where a principal asked), "everyone" (members too).
  browser: {
    // maxConcurrent: browser runs at the same time (chrome mode; each in its own tab). Isolated mode: one.
    enabled: true, command: ['agent-browser', 'mcp'], mode: 'chrome', who: 'principal-dm', maxConcurrent: 3,
    // keepOpen: the runtime keeps this Chrome running with one tab open, and closes stale tabs (a page
    // unchanged for staleTabMinutes, extra blank tabs) whenever no run is using the browser.
    chrome: { port: 9340, userDataDir: null, launch: null, keepOpen: true, staleTabMinutes: 15 },
  },
  transcribe: { command: null, timeoutSeconds: 120 },
  // "typing..." in the chat while a run works on a prompt (connector `typing`, through the listener only).
  typing: true,
  // ⏳ on a prompt held by a Claude usage limit (once per prompt).
  heldSignal: true,
  // While a run works on a prompt (runtime/lib/progress.cjs, connector `progress`): a status line
  // after firstAfterSeconds, edited every intervalSeconds; with screenshots, the browser's pages
  // (chrome mode, a principal's own 1:1 chat): each new page, and every screenshotEverySeconds
  // while it acts on one, at most maxScreenshots per run.
  progress: { enabled: true, firstAfterSeconds: 10, intervalSeconds: 10, screenshots: true, screenshotEverySeconds: 10, maxScreenshots: 30 },
  // A new message in a 1:1 chat while a run works there is handed to that run; "stop" ends it.
  steer: true,
  // A 1:1 message starting "+ " or "new task:" runs as a task of its own, beside the one already working.
  parallel: true,
  // The owner's claude.ai connectors (Gmail, Google Calendar), read-only, in a principal's own chat and
  // their routines. Off by default. Only tools named here run; each must be a search/get/list/suggest tool.
  connectors: {
    enabled: false,
    tools: [
      'mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__get_thread', 'mcp__claude_ai_Gmail__get_message',
      'mcp__claude_ai_Google_Calendar__list_calendars', 'mcp__claude_ai_Google_Calendar__list_events',
      'mcp__claude_ai_Google_Calendar__get_event', 'mcp__claude_ai_Google_Calendar__search_events',
    ],
  },
  // The owner's Gmail and Google Calendar, read-only, through the local server runtime/bin/google-mcp.cjs and the
  // owner's own Google OAuth client (consent once: node runtime/bin/google-auth.cjs --client ... --token ...).
  // Same chats as connectors. Files default to runtime-data/google/client.json and token.json. Off by default.
  google: { enabled: false, clientFile: null, tokenFile: null },
  // At start and hourly: logs over logMaxMB rotated (logKeep old copies), job folders older than jobsKeepDays removed.
  housekeeping: { enabled: true, logMaxMB: 10, logKeep: 3, jobsKeepDays: 30 },
  // Hand-off to a real Claude Code session (claude remote-control) on a repo the owner listed
  // (repos: { "name": "/abs/folder" }, each trusted once by running `claude` there). Off by default.
  remoteControl: { enabled: false, command: ['claude'], repos: {}, permissionMode: 'default', maxSessions: 2, maxHours: 4, startTimeoutSeconds: 30 },
  // Chrome mode: a view-only live link to a browser run's tab, in its status line (principal's own chat).
  // Served only on this Mac's Tailscale address; off unless Tailscale is set up.
  liveView: { enabled: false, port: 9355, intervalSeconds: 2, linkName: 'serve' },
  // macOS: no idle sleep while the runtime runs (caffeinate -is, tied to its pid).
  keepAwake: true,
  // A message to another chat (bot-tool propose): "auto" sends it at once when the principal asked for it in
  // their own 1:1 chat, the job has not read web pages, and the owner already has messages with that chat;
  // anything else, and every message with "always", waits for the principal's vote on a poll.
  // check: after web pages were read, a small model compares a message to another chat with the
  // principal's own words before it goes out without a poll. alwaysOk: numbers (owner-set) that need
  // no earlier messages in the chat to be auto-approved; the check still applies.
  approvals: { mode: 'auto', check: { enabled: true, command: ['claude'], model: 'haiku', timeoutSeconds: 45 }, alwaysOk: [] },
  pendingHours: 24,
  followUpHours: 4,
};

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

function argv(v, name) {
  if (v === null) return null;
  if (!Array.isArray(v) || !v.length || !v.every((s) => typeof s === 'string' && s)) {
    throw new Error(`runtime-config.json: "${name}" must be a list of strings, e.g. ["claude"]`);
  }
  return v;
}

function posInt(v, name) {
  if (!Number.isInteger(v) || v < 1) throw new Error(`runtime-config.json: "${name}" must be a whole number of 1 or more`);
  return v;
}

/**
 * Load and check runtime-config.json. `connector` is the connector's loaded
 * config (lib/config.cjs): bot mode is required, and a run must finish before
 * the prompt expires.
 */
function loadRuntimeConfig(root, connector) {
  const file = path.join(root, 'runtime-config.json');
  let raw = {};
  if (fs.existsSync(file)) {
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      throw new Error(`runtime-config.json: not valid JSON (${e.message})`);
    }
    if (!isObj(raw)) throw new Error('runtime-config.json: must be a JSON object');
  }
  const c = merge(DEFAULTS, raw);
  if (!connector || connector.mode !== 'bot') {
    throw new Error('the bot runtime needs the connector in bot mode ("mode": "bot" in the connector config)');
  }
  argv(c.claude.command, 'claude.command');
  for (const t of TIERS) {
    if (typeof c.claude.models[t] !== 'string' || !c.claude.models[t]) throw new Error(`runtime-config.json: "claude.models.${t}" must be a model name`);
    posInt(c.runsPerDay[t], `runsPerDay.${t}`);
  }
  c.connector.command = argv(c.connector.command, 'connector.command') || [process.execPath, path.join(root, 'bin', 'whatsapp-cli.cjs')];
  for (const k of ['maxConcurrentRuns', 'runTimeoutSeconds', 'maxAttempts', 'usageBackoffMinutes', 'pendingHours', 'followUpHours']) posInt(c[k], k);
  for (const k of ['mergeWindowSeconds', 'maxHandoffs']) {
    if (!Number.isInteger(c[k]) || c[k] < 0) throw new Error(`runtime-config.json: "${k}" must be a whole number of 0 or more`);
  }
  if (c.runTimeoutSeconds >= connector.expireAfterMinutes * 60) {
    throw new Error(`runtime-config.json: "runTimeoutSeconds" (${c.runTimeoutSeconds}) must be under the connector's expireAfterMinutes (${connector.expireAfterMinutes} min), or prompts expire mid-run`);
  }
  if (!Array.isArray(c.workChats) || !c.workChats.every((j) => typeof j === 'string')) throw new Error('runtime-config.json: "workChats" must be a list of chat JIDs');
  if (c.browser.enabled) argv(c.browser.command, 'browser.command');
  if (!['chrome', 'isolated'].includes(c.browser.mode)) throw new Error('runtime-config.json: "browser.mode" must be "chrome" or "isolated"');
  if (!['principal-dm', 'principals', 'everyone'].includes(c.browser.who)) throw new Error('runtime-config.json: "browser.who" must be "principal-dm", "principals" or "everyone"');
  posInt(c.browser.maxConcurrent, 'browser.maxConcurrent');
  const ch = c.browser.chrome;
  if (!Number.isInteger(ch.port) || ch.port < 1024 || ch.port > 65535) throw new Error('runtime-config.json: "browser.chrome.port" must be a port number from 1024 to 65535');
  if (ch.userDataDir !== null && (typeof ch.userDataDir !== 'string' || !ch.userDataDir)) throw new Error('runtime-config.json: "browser.chrome.userDataDir" must be a folder path or null');
  argv(ch.launch, 'browser.chrome.launch');
  if (typeof ch.keepOpen !== 'boolean') throw new Error('runtime-config.json: "browser.chrome.keepOpen" must be true or false');
  posInt(ch.staleTabMinutes, 'browser.chrome.staleTabMinutes');
  ch.userDataDir = ch.userDataDir ? path.resolve(root, ch.userDataDir) : path.join(root, 'runtime-data', 'chrome-profile');
  if (c.transcribe.command !== null) {
    argv(c.transcribe.command, 'transcribe.command');
    if (!c.transcribe.command.some((a) => a.includes('{file}'))) throw new Error('runtime-config.json: "transcribe.command" must contain "{file}" where the audio file goes');
  }
  posInt(c.transcribe.timeoutSeconds, 'transcribe.timeoutSeconds');
  if (typeof c.typing !== 'boolean') throw new Error('runtime-config.json: "typing" must be true or false');
  if (typeof c.heldSignal !== 'boolean') throw new Error('runtime-config.json: "heldSignal" must be true or false');
  if (typeof c.steer !== 'boolean') throw new Error('runtime-config.json: "steer" must be true or false');
  if (typeof c.parallel !== 'boolean') throw new Error('runtime-config.json: "parallel" must be true or false');
  if (!isObj(c.connectors) || typeof c.connectors.enabled !== 'boolean' || !Array.isArray(c.connectors.tools)) throw new Error('runtime-config.json: "connectors" needs enabled (true/false) and tools (a list)');
  for (const t of c.connectors.tools) {
    if (typeof t !== 'string' || !/^mcp__claude_ai_[A-Za-z0-9_]+__(search|get|list|suggest)_[a-z_]+$/.test(t)) throw new Error(`runtime-config.json: connectors.tools: ${JSON.stringify(t)} is not a read-only claude.ai connector tool (search_/get_/list_/suggest_ only)`);
  }
  const hk = c.housekeeping;
  if (!isObj(hk) || typeof hk.enabled !== 'boolean') throw new Error('runtime-config.json: "housekeeping" needs enabled (true/false)');
  posInt(hk.logMaxMB, 'housekeeping.logMaxMB');
  posInt(hk.logKeep, 'housekeeping.logKeep');
  posInt(hk.jobsKeepDays, 'housekeeping.jobsKeepDays');
  if (hk.jobsKeepDays < 2) throw new Error('runtime-config.json: housekeeping.jobsKeepDays must be 2 or more');
  const g = c.google;
  if (!isObj(g) || typeof g.enabled !== 'boolean') throw new Error('runtime-config.json: "google" needs enabled (true/false)');
  for (const k of ['clientFile', 'tokenFile']) {
    if (g[k] !== null && g[k] !== undefined && (typeof g[k] !== 'string' || !path.isAbsolute(g[k]))) throw new Error(`runtime-config.json: google.${k} must be an absolute path (or null for the default)`);
  }
  if (g.enabled && c.connectors.enabled) throw new Error('runtime-config.json: turn on "google" or "connectors", not both (both are the owner\'s mail and calendar)');
  const rc = c.remoteControl;
  if (!isObj(rc) || typeof rc.enabled !== 'boolean' || !isObj(rc.repos)) throw new Error('runtime-config.json: "remoteControl" needs enabled (true/false) and repos ({ name: folder })');
  argv(rc.command, 'remoteControl.command');
  for (const [n, d] of Object.entries(rc.repos)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,40}$/i.test(n) || typeof d !== 'string' || !path.isAbsolute(d)) throw new Error(`runtime-config.json: remoteControl.repos: "${n}" needs a short name and an absolute folder`);
  }
  // Never bypassPermissions (or dontAsk): the session keeps Claude Code's own permission prompts.
  if (!['default', 'acceptEdits', 'plan', 'auto'].includes(rc.permissionMode)) throw new Error('runtime-config.json: "remoteControl.permissionMode" must be default, acceptEdits, plan or auto');
  posInt(rc.maxSessions, 'remoteControl.maxSessions');
  posInt(rc.maxHours, 'remoteControl.maxHours');
  posInt(rc.startTimeoutSeconds, 'remoteControl.startTimeoutSeconds');
  if (!isObj(c.liveView) || typeof c.liveView.enabled !== 'boolean') throw new Error('runtime-config.json: "liveView.enabled" must be true or false');
  posInt(c.liveView.port, 'liveView.port');
  posInt(c.liveView.intervalSeconds, 'liveView.intervalSeconds');
  if (!['serve', 'sslip', 'magicdns', 'ip'].includes(c.liveView.linkName)) throw new Error('runtime-config.json: "liveView.linkName" must be "serve", "sslip", "magicdns" or "ip"');
  if (typeof c.keepAwake !== 'boolean') throw new Error('runtime-config.json: "keepAwake" must be true or false');
  if (!isObj(c.approvals) || !['auto', 'always'].includes(c.approvals.mode)) throw new Error('runtime-config.json: "approvals.mode" must be "auto" or "always"');
  const ck = c.approvals.check;
  if (!isObj(ck) || typeof ck.enabled !== 'boolean' || !Array.isArray(ck.command) || !ck.command.length || ck.command.some((x) => typeof x !== 'string') || typeof ck.model !== 'string') throw new Error('runtime-config.json: "approvals.check" needs enabled (true/false), command (argv) and model');
  posInt(ck.timeoutSeconds, 'approvals.check.timeoutSeconds');
  if (!Array.isArray(c.approvals.alwaysOk) || c.approvals.alwaysOk.some((n) => !/^\+?\d{7,15}$/.test(String(n)))) throw new Error('runtime-config.json: "approvals.alwaysOk" must be a list of phone numbers');
  for (const k of ['enabled', 'screenshots']) {
    if (typeof c.progress[k] !== 'boolean') throw new Error(`runtime-config.json: "progress.${k}" must be true or false`);
  }
  for (const k of ['firstAfterSeconds', 'intervalSeconds', 'screenshotEverySeconds', 'maxScreenshots']) posInt(c.progress[k], `progress.${k}`);
  if (c.progress.intervalSeconds < 5) throw new Error('runtime-config.json: "progress.intervalSeconds" must be at least 5');
  for (const k of ['fallbackText', 'capText', 'stoppedText']) {
    if (typeof c[k] !== 'string' || !c[k].trim()) throw new Error(`runtime-config.json: "${k}" must be text`);
  }
  return c;
}

/** Where the runtime keeps its files. */
function runtimePaths(root) {
  const data = path.join(root, 'runtime-data');
  return {
    data,
    queue: path.join(data, 'queue'),
    jobs: path.join(data, 'jobs'),
    memory: path.join(data, 'memory'),
    events: path.join(data, 'events.log'),
    runs: path.join(data, 'runs.log'),
    usage: path.join(data, 'usage.json'),
    state: path.join(data, 'state.json'),
    stop: path.join(data, 'STOP'),
    routines: path.join(data, 'routines.json'),
    loops: path.join(data, 'loops.json'),
    browserProfile: path.join(data, 'browser-profile'),
    googleClient: path.join(data, 'google', 'client.json'),
    googleToken: path.join(data, 'google', 'token.json'),
  };
}

module.exports = { loadRuntimeConfig, runtimePaths, DEFAULTS, TIERS };
