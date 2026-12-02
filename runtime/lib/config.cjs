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
  browser: { enabled: true, command: ['agent-browser', 'mcp'] },
  transcribe: { command: null, timeoutSeconds: 120 },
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
  if (c.transcribe.command !== null) {
    argv(c.transcribe.command, 'transcribe.command');
    if (!c.transcribe.command.some((a) => a.includes('{file}'))) throw new Error('runtime-config.json: "transcribe.command" must contain "{file}" where the audio file goes');
  }
  posInt(c.transcribe.timeoutSeconds, 'transcribe.timeoutSeconds');
  for (const k of ['fallbackText', 'capText']) {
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
  };
}

module.exports = { loadRuntimeConfig, runtimePaths, DEFAULTS, TIERS };
