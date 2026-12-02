'use strict';
/**
 * muse-config.json: where Muse listens and how it behaves. Missing settings
 * fall back to the defaults below.
 *
 * allChats (default true): the owner's @<triggerWord> works in every chat
 * (groups and 1:1 chats, including "Message yourself"). Set it to false to
 * listen only in the chats on the watchlist; the watchlist is kept either way
 * and never defaults to anything.
 *
 * delivery (default off): push each new file in requests/ to Muse by running
 * a command, instead of something watching the folder (see lib/delivery.cjs).
 *
 * mode (default "owner"): "bot" makes the linked account the assistant
 * itself, prompted by the senders in the "bot" block (see README, Bot mode).
 * Read from connector-config.json when that file exists, else muse-config.json.
 */

const fs = require('fs');
const path = require('path');
const { writeAtomic } = require('./message-store.cjs');

const DEFAULTS = {
  // "owner": the linked account is the owner's, and only their own @<word>
  // messages are prompts. "bot": the linked account is the assistant, and
  // prompts come from the senders listed under "bot".
  mode: 'owner',
  assistantName: 'Muse',
  bot: null,
  allChats: true,
  watchlist: [],
  triggerWord: 'agent',
  replyPrefix: 'Muse: ',
  ownerName: 'the owner',
  promptMaxAgeMinutes: 60,
  contextMessages: 30,
  limits: { promptsPerChatPerHour: 20, promptsPerSenderPerHour: 30, repliesPerPrompt: 3, repliesPerChatPerHour: 30, sendsPerHour: 30, reactionsPerHour: 120, editsPerHour: 30 },
  expireAfterMinutes: 30,
  health: { alertAfterMinutes: 10, inboundSilenceAlertMinutes: 0 },
  retentionDays: 90,
  // Escalating live checks to the main agent: off until the VM routes
  // requests/escalations/ to it (see HANDOFF-VM.md).
  escalation: { enabled: false },
  // Push delivery to Muse: off until the VM sets the commands (see HANDOFF-VM.md).
  delivery: { enabled: false, commands: {}, timeoutSeconds: 30 },
  // Owner mode: bot-mode features the owner can switch on one by one. Every
  // message they send goes out as the owner's account, so all are off by default.
  ownerExtras: { progress: false, typing: false, polls: false },
  // Owner mode: voice notes saved for a request are run through this command
  // (an argv list with "{file}", no shell) and the transcript goes into the request.
  transcribe: { command: null, timeoutSeconds: 120 },
};

const OWNER_EXTRAS = Object.keys(DEFAULTS.ownerExtras);

const DELIVERY_TARGETS = ['request', 'escalation'];

const CONFIG_FILES = ['connector-config.json', 'muse-config.json'];

/** The config file in use: connector-config.json when present, else muse-config.json. */
function configFile(root, { log = () => {} } = {}) {
  const present = CONFIG_FILES.filter((name) => fs.existsSync(path.join(root, name)));
  if (present.length > 1) log('warning: both connector-config.json and muse-config.json exist; using connector-config.json');
  return path.join(root, present[0] || 'muse-config.json');
}

const E164 = /^\+[1-9]\d{6,14}$/;
const ROLES = ['principal', 'member'];
const BOT_DEFAULTS = { dmRequiresTrigger: false, groupsRequireTrigger: true, approvalText: 'ask the principal in this WhatsApp chat' };

/** The "bot" block, checked and with its defaults. Sender names end up in request files as trusted text: one line, no <>. */
function checkBot(raw, fileName) {
  const bad = (why) => new Error(`${fileName}: bot${why}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad(' must be an object with "allowedSenders" (mode is "bot")');
  if (!Array.isArray(raw.allowedSenders) || !raw.allowedSenders.length) throw bad('.allowedSenders must list at least one sender');
  const seen = new Set();
  const allowedSenders = raw.allowedSenders.map((s, i) => {
    const at = `.allowedSenders[${i}]`;
    if (!s || typeof s !== 'object') throw bad(`${at} must be { "number", "name", "role" }`);
    if (typeof s.number !== 'string' || !E164.test(s.number)) {
      throw bad(`${at}.number must be a phone number in E.164 form, like "+14165550123": a plus sign, the country code, digits only (got ${JSON.stringify(s.number)})`);
    }
    if (seen.has(s.number)) throw bad(`${at}.number ${s.number} is listed twice`);
    seen.add(s.number);
    const name = typeof s.name === 'string' ? s.name.trim() : '';
    if (!/^[^\u0000-\u001F\u007F<>]{1,60}$/.test(name)) throw bad(`${at}.name must be 1-60 characters on one line, without < or > (got ${JSON.stringify(s.name)})`);
    if (!ROLES.includes(s.role)) throw bad(`${at}.role must be "principal" or "member" (got ${JSON.stringify(s.role)})`);
    return { number: s.number, name, role: s.role };
  });
  if (!allowedSenders.some((s) => s.role === 'principal')) throw bad('.allowedSenders needs at least one sender with "role": "principal"');
  const merged = { ...BOT_DEFAULTS, ...raw };
  // Testing without a second number (lib/selftest.cjs): fail closed.
  const selfTest = merged.selfTest === undefined ? false : merged.selfTest;
  if (typeof selfTest !== 'boolean') throw bad(`.selfTest must be true or false (got ${JSON.stringify(merged.selfTest)})`);
  if (selfTest && (allowedSenders.length !== 1 || allowedSenders[0].role !== 'principal')) {
    throw bad('.selfTest needs exactly one allowed sender: a principal whose number is this WhatsApp account\'s own');
  }
  for (const key of ['dmRequiresTrigger', 'groupsRequireTrigger']) {
    if (typeof merged[key] !== 'boolean') throw bad(`.${key} must be true or false (got ${JSON.stringify(merged[key])})`);
  }
  if (typeof merged.approvalText !== 'string' || !merged.approvalText.trim() || /[\r\n]/.test(merged.approvalText)) {
    throw bad('.approvalText must be one line of text');
  }
  return {
    allowedSenders,
    dmRequiresTrigger: merged.dmRequiresTrigger,
    groupsRequireTrigger: merged.groupsRequireTrigger,
    approvalText: merged.approvalText.trim(),
    ...(selfTest ? { selfTest: true } : {}),
  };
}

function checkDelivery(d, fileName = 'muse-config.json') {
  const bad = (why) => new Error(`${fileName}: delivery ${why}`);
  if (typeof d.enabled !== 'boolean') throw bad(`.enabled must be true or false (got ${JSON.stringify(d.enabled)})`);
  if (!d.commands || typeof d.commands !== 'object' || Array.isArray(d.commands)) throw bad('.commands must be an object');
  for (const [target, cmd] of Object.entries(d.commands)) {
    if (!DELIVERY_TARGETS.includes(target)) throw bad(`.commands has an unknown target ${JSON.stringify(target)} (use ${DELIVERY_TARGETS.join(' or ')})`);
    if (!Array.isArray(cmd) || !cmd.length || !cmd.every((a) => typeof a === 'string' && a.length)) {
      throw bad(`.commands.${target} must be a list of strings: the program and its arguments`);
    }
    if (!path.isAbsolute(cmd[0])) throw bad(`.commands.${target} must start with an absolute path (got ${JSON.stringify(cmd[0])})`);
  }
  if (d.enabled && !d.commands.request) throw bad('.enabled needs delivery.commands.request');
  const t = Number(d.timeoutSeconds);
  if (!Number.isFinite(t) || t < 1 || t > 300) throw bad(`.timeoutSeconds must be 1-300 (got ${JSON.stringify(d.timeoutSeconds)})`);
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function checkOwnerExtras(raw, fileName) {
  const bad = (why) => new Error(`${fileName}: ownerExtras${why}`);
  if (raw === undefined) return { ...DEFAULTS.ownerExtras };
  if (!isObject(raw)) throw bad(` must be an object like ${JSON.stringify(DEFAULTS.ownerExtras)}`);
  for (const key of Object.keys(raw)) {
    if (!OWNER_EXTRAS.includes(key)) throw bad(` has an unknown key ${JSON.stringify(key)} (use ${OWNER_EXTRAS.join(', ')})`);
    if (typeof raw[key] !== 'boolean') throw bad(`.${key} must be true or false (got ${JSON.stringify(raw[key])})`);
  }
  return { ...DEFAULTS.ownerExtras, ...raw };
}

function checkTranscribe(raw, fileName) {
  const bad = (why) => new Error(`${fileName}: transcribe${why}`);
  if (raw === undefined) return { ...DEFAULTS.transcribe };
  if (!isObject(raw)) throw bad(' must be an object like { "command": ["whisper-cli", "-f", "{file}"], "timeoutSeconds": 120 }');
  const t = { ...DEFAULTS.transcribe, ...raw };
  if (t.command !== null) {
    if (!Array.isArray(t.command) || !t.command.length || !t.command.every((a) => typeof a === 'string' && a.length)) {
      throw bad('.command must be null or a list of strings: the program and its arguments');
    }
    if (!t.command.some((a) => a.includes('{file}'))) throw bad('.command must contain "{file}" where the audio file goes');
  }
  if (!Number.isInteger(t.timeoutSeconds) || t.timeoutSeconds < 1 || t.timeoutSeconds > 600) {
    throw bad(`.timeoutSeconds must be a whole number from 1 to 600 (got ${JSON.stringify(t.timeoutSeconds)})`);
  }
  return { command: t.command, timeoutSeconds: t.timeoutSeconds };
}

const JID_PATTERN = /^[0-9A-Za-z.:_-]+@(g\.us|s\.whatsapp\.net|lid)$/;

function loadConfig(root, { log = () => {} } = {}) {
  const file = configFile(root, { log });
  const fileName = path.basename(file);
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${fileName} is unreadable: ${e.message}`);
    log('warning: no muse-config.json; using the defaults');
  }
  const config = {
    ...DEFAULTS,
    ...raw,
    limits: { ...DEFAULTS.limits, ...(raw.limits || {}) },
    health: { ...DEFAULTS.health, ...(raw.health || {}) },
    escalation: { ...DEFAULTS.escalation, ...(raw.escalation || {}) },
    delivery: { ...DEFAULTS.delivery, ...(raw.delivery || {}) },
  };
  checkDelivery(config.delivery, fileName);
  if (raw.allChats !== undefined && typeof raw.allChats !== 'boolean') {
    throw new Error(`${fileName}: allChats must be true or false (got ${JSON.stringify(raw.allChats)})`);
  }
  if (!/^[\p{L}\p{N}_]+$/u.test(config.triggerWord)) {
    throw new Error(`${fileName}: triggerWord must be letters, digits or _ (got ${JSON.stringify(config.triggerWord)})`);
  }
  if (!['owner', 'bot'].includes(config.mode)) {
    throw new Error(`${fileName}: mode must be "owner" or "bot" (got ${JSON.stringify(config.mode)})`);
  }
  const assistantName = typeof config.assistantName === 'string' ? config.assistantName.trim() : '';
  if (!/^[^\u0000-\u001F\u007F]{1,40}$/.test(assistantName)) {
    throw new Error(`${fileName}: assistantName must be 1-40 characters on one line (got ${JSON.stringify(config.assistantName)})`);
  }
  config.assistantName = assistantName;
  if (raw.replyPrefix === undefined) config.replyPrefix = `${assistantName}: `;
  if (typeof config.replyPrefix !== 'string') throw new Error(`${fileName}: replyPrefix must be text (got ${JSON.stringify(config.replyPrefix)})`);
  if (config.mode === 'owner' && !config.replyPrefix.trim()) {
    throw new Error(`${fileName}: replyPrefix cannot be empty in owner mode: it is what tells ${assistantName}'s replies apart from the owner's own messages`);
  }
  const perSender = config.limits.promptsPerSenderPerHour;
  if (!Number.isInteger(perSender) || perSender < 1) {
    throw new Error(`${fileName}: limits.promptsPerSenderPerHour must be a whole number of 1 or more (got ${JSON.stringify(perSender)})`);
  }
  if (config.mode === 'bot') config.bot = checkBot(raw.bot, fileName);
  else {
    if (raw.bot !== undefined) log(`warning: ${fileName}: the "bot" block is ignored while mode is "owner"`);
    config.bot = null;
  }
  if (config.mode === 'owner') {
    config.ownerExtras = checkOwnerExtras(raw.ownerExtras, fileName);
    config.transcribe = checkTranscribe(raw.transcribe, fileName);
  } else {
    // Bot mode has these already: progress, typing and notify (with polls) for
    // the bot runtime, which also transcribes voice notes itself (runtime-config.json).
    if (raw.ownerExtras !== undefined) log(`warning: ${fileName}: the "ownerExtras" block is ignored while mode is "bot"`);
    if (raw.transcribe !== undefined) log(`warning: ${fileName}: "transcribe" is ignored while mode is "bot" (the bot runtime transcribes voice notes; see runtime-config.json)`);
    config.ownerExtras = { ...DEFAULTS.ownerExtras };
    config.transcribe = { ...DEFAULTS.transcribe };
  }
  const seen = new Set();
  config.watchlist = (Array.isArray(raw.watchlist) ? raw.watchlist : []).filter((w) => {
    if (!w || typeof w.jid !== 'string' || !JID_PATTERN.test(w.jid)) {
      log(`warning: ignoring watchlist entry with an invalid jid: ${JSON.stringify(w && w.jid)}`);
      return false;
    }
    if (seen.has(w.jid)) return false;
    seen.add(w.jid);
    return true;
  }).map((w) => ({ jid: w.jid, name: typeof w.name === 'string' && w.name ? w.name : null }));
  return config;
}

/**
 * Only the delivery settings, for when the rest of muse-config.json is
 * invalid: the listener can still push the crash event that says so. Null
 * when even those cannot be read.
 */
function loadDeliverySettings(root) {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(root), 'utf8'));
    const d = { ...DEFAULTS.delivery, ...((raw && raw.delivery) || {}) };
    checkDelivery(d);
    return d;
  } catch {
    return null;
  }
}

/** Replace the watchlist in muse-config.json, keeping every other setting. */
function saveWatchlist(root, watchlist) {
  const file = configFile(root);
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  raw.watchlist = watchlist.map((w) => ({ jid: w.jid, name: w.name || null }));
  writeAtomic(file, `${JSON.stringify(raw, null, 2)}\n`);
}

/** An owner-mode extra (ownerExtras.<key>) that is switched on. Never in bot mode. */
function ownerExtra(config, key) {
  return !!config && config.mode !== 'bot' && !!(config.ownerExtras && config.ownerExtras[key] === true);
}

module.exports = { loadConfig, loadDeliverySettings, saveWatchlist, configFile, ownerExtra, DEFAULTS, JID_PATTERN };
