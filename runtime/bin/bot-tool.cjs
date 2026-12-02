#!/usr/bin/env node
'use strict';
/**
 * The only command a bot run may execute. It acts on ONE job, found through
 * BOT_JOB_DIR (set by the runtime, never by the model): the chat and the
 * prompt are fixed there, so no argument can point it at another chat.
 *
 *   read [--days 7] [--limit 200]        recent messages in this chat
 *   reply --text-file <file> [--keep-open]   answer the prompt (quotes it, sets ✅)
 *   react --emoji <✅|❌|👍|❤️|😂|🙏>     react to the prompt (✅ closes one that needs no answer)
 *   download --id <message id>            save a message's media into the job folder
 *   handoff --tier <sonnet|opus> --why "<reason>"   pass the job to a stronger model
 *   send-image --file <png|jpg> [--caption "..."]   send a picture (e.g. a screenshot) to this chat
 *   send-video --file <mp4> [--caption "..."]        send a playable video to this chat
 *   propose --to <jid> [--to-name "..."] --draft-file <file> --summary "..."   ask the principal to approve sending a message elsewhere
 *   routine add --text-file <file> (--daily HH:MM | --weekly "mon HH:MM" | --at YYYY-MM-DDTHH:MM) [--model <tier>] [--as-is]
 *   routine list | routine remove --id <id>      (a principal's own 1:1 chat only)
 *   recording start | recording stop      screen-record this job's browser tab (chrome mode); stop leaves recording.mp4
 *
 * Files named here must be inside the job folder. Output: one JSON line.
 */

const fs = require('fs');
const path = require('path');
const { connectorSync } = require('../lib/connector.cjs');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const { TIERS, runtimePaths } = require('../lib/config.cjs');
const { parseSchedule, describe } = require('../lib/routines.cjs');

const JID = /^[0-9A-Za-z.:_-]+@(g\.us|s\.whatsapp\.net|lid)$/;

const RECORD_MAX_S = 120;
const VIDEO_MAX_BYTES = 16 * 1024 * 1024; // what WhatsApp accepts everywhere

/** ffmpeg on PATH or where Homebrew puts it (launchd's PATH is short). */
function findFfmpeg(env = process.env) {
  const dirs = [...String(env.PATH || '').split(':'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean);
  for (const d of dirs) { const f = path.join(d, 'ffmpeg'); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ } }
  return null;
}

/**
 * recording start | stop, on the job's own tab of the bot's Chrome (the same
 * agent-browser session the browser tools use). Stop converts to an H.264 mp4
 * that WhatsApp plays: at most RECORD_MAX_S seconds, at most 1280 px wide.
 */
function recording(sub, { dir, job, fail, log, env }) {
  const b = job.browser;
  if (!b || b.mode !== 'chrome' || !Array.isArray(job.browserCommand)) return fail('bot-tool recording: only in a job that has the browser');
  const base = job.browserCommand[job.browserCommand.length - 1] === 'mcp' ? job.browserCommand.slice(0, -1) : job.browserCommand;
  const ab = (a, timeout) => spawnSync(base[0], [...base.slice(1), '--cdp', String(b.port), '--pin-tab', ...a], { env: { ...env, AGENT_BROWSER_SESSION: b.session }, encoding: 'utf8', timeout });
  const stateFile = path.join(dir, 'recording.json');
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
  const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s), { mode: 0o600 });
  const why = (r) => ((r.stderr || r.stdout || '').trim().split('\n').pop() || (r.error && r.error.message) || `exit ${r.status}`);
  if (sub === 'start') {
    if (state && !state.stopped) return fail('bot-tool recording: already recording; run `recording stop` first');
    const ffmpeg = findFfmpeg(env);
    if (!ffmpeg) return fail('bot-tool recording: this computer has no ffmpeg, so recording is not available');
    const webm = path.join(dir, 'recording.webm');
    const r = ab(['record', 'start', webm], 30000);
    log({ cmd: 'recording start', code: r.status });
    if (r.status !== 0) return fail(`bot-tool recording start: ${why(r)}`);
    save({ startedAt: Date.now(), file: 'recording.webm', stopped: false });
    return { exit: 0, out: { recording: true, note: `Do the steps in the browser now, then run recording stop (the first ${RECORD_MAX_S} s are kept).` } };
  }
  if (sub === 'stop') {
    if (!state || state.stopped) return fail('bot-tool recording: no recording in progress');
    const r = ab(['record', 'stop'], 60000);
    save({ ...state, stopped: true });
    log({ cmd: 'recording stop', code: r.status });
    const webm = path.join(dir, state.file);
    if (r.status !== 0 || !fs.existsSync(webm)) return fail(`bot-tool recording stop: ${r.status !== 0 ? why(r) : 'no video was written'}`);
    const mp4 = path.join(dir, 'recording.mp4');
    const c = spawnSync(findFfmpeg(env) || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', webm, '-t', String(RECORD_MAX_S), '-an',
      '-vf', "scale='min(1280,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4], { encoding: 'utf8', timeout: 180000 });
    if (c.status !== 0 || !fs.existsSync(mp4)) return fail(`bot-tool recording stop: could not convert the video (${why(c)})`);
    const bytes = fs.statSync(mp4).size;
    if (bytes > VIDEO_MAX_BYTES) return fail(`bot-tool recording stop: the video is ${Math.round(bytes / 1048576)} MB, too big to send; record fewer steps`);
    return { exit: 0, out: { file: 'recording.mp4', bytes, seconds: Math.min(RECORD_MAX_S, Math.round((Date.now() - state.startedAt) / 1000)), next: 'send-video --file recording.mp4 --caption "..."' } };
  }
  return fail('bot-tool recording: use `recording start` or `recording stop`');
}

const EMOJIS = new Set(['✅', '❌', '👍', '❤️', '😂', '🙏', '👀']);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[k] = true; else { out[k] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

function loadJob(env = process.env) {
  const dir = env.BOT_JOB_DIR;
  if (!dir || !fs.existsSync(path.join(dir, 'job.json'))) throw new Error('bot-tool: no job (BOT_JOB_DIR is not set by the runtime)');
  return { dir, job: JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8')) };
}

function inside(dir, file) {
  const p = path.resolve(dir, String(file));
  if (p !== dir && !p.startsWith(dir + path.sep)) throw new Error(`bot-tool: ${file} is outside the job folder`);
  return p;
}

function appendJson(file, value) {
  const list = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  list.push(value);
  fs.writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 });
}

function run(argv, env = process.env) {
  try {
    return runCommand(argv, env);
  } catch (e) {
    if (/no job/.test(e.message)) throw e;
    return { exit: 1, err: e.message };
  }
}

function runCommand(argv, env) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  const { dir, job } = loadJob(env);
  const cli = (a) => connectorSync(job.connectorCommand, a, { cwd: job.root });
  const fail = (msg) => ({ exit: 1, err: msg });
  const pass = (r, extra = {}) => (r.code === 0 ? { exit: 0, out: { ...(r.json || {}), ...extra } } : fail((r.stderr || 'connector command failed').trim()));
  const log = (entry) => fs.appendFileSync(path.join(dir, 'tool.log'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);

  if (cmd === 'read') {
    const days = Math.min(Math.max(parseInt(args.days, 10) || 7, 1), 90);
    const limit = Math.min(Math.max(parseInt(args.limit, 10) || 200, 1), 500);
    log({ cmd, days, limit });
    return pass(cli(['read', '--jid', job.chat, '--days', String(days), '--limit', String(limit), '--cached']));
  }
  if (cmd === 'reply' && job.kind === 'routine') {
    if (typeof args['text-file'] !== 'string') return fail('bot-tool reply: needs --text-file <file in the job folder>');
    const file = inside(dir, args['text-file']);
    if (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').trim()) return fail('bot-tool reply: the answer file is missing or empty');
    const r = cli(['notify', '--jid', job.notifyTo, '--text-file', file]);
    log({ cmd, routine: true, file: path.basename(file), code: r.code });
    if (r.code === 0) appendJson(path.join(dir, 'replied.json'), { at: new Date().toISOString(), id: r.json && r.json.id, text: r.json && r.json.text });
    return pass(r);
  }
  if (cmd === 'reply') {
    if (!job.promptId) return fail('bot-tool reply: this job has no prompt to answer');
    if (typeof args['text-file'] !== 'string') return fail('bot-tool reply: needs --text-file <file in the job folder>');
    const file = inside(dir, args['text-file']);
    if (!fs.existsSync(file)) return fail(`bot-tool reply: ${args['text-file']} does not exist`);
    if (!fs.readFileSync(file, 'utf8').trim()) return fail('bot-tool reply: the answer file is empty');
    const a = ['reply', '--jid', job.chat, '--id', job.promptId, '--text-file', file];
    if (args['keep-open']) a.push('--keep-open');
    const r = cli(a);
    log({ cmd, file: path.basename(file), code: r.code });
    if (r.code === 0) appendJson(path.join(dir, 'replied.json'), { at: new Date().toISOString(), id: r.json && r.json.id, text: r.json && r.json.text, keepOpen: !!args['keep-open'] });
    return pass(r);
  }
  if (cmd === 'react') {
    if (!job.promptId) return fail('bot-tool react: this job has no prompt');
    if (!EMOJIS.has(args.emoji)) return fail(`bot-tool react: --emoji must be one of ${[...EMOJIS].join(' ')}`);
    const r = cli(['react', '--jid', job.chat, '--id', job.promptId, '--emoji', args.emoji]);
    log({ cmd, emoji: args.emoji, code: r.code });
    if (r.code === 0) fs.writeFileSync(path.join(dir, 'reacted.json'), JSON.stringify({ emoji: args.emoji }), { mode: 0o600 });
    return pass(r);
  }
  if (cmd === 'download') {
    if (typeof args.id !== 'string' || !/^[A-Za-z0-9]+$/.test(args.id)) return fail('bot-tool download: needs --id <message id from this chat>');
    const outDir = path.join(dir, 'downloads');
    fs.mkdirSync(outDir, { recursive: true });
    log({ cmd, id: args.id });
    return pass(cli(['download', '--jid', job.chat, '--id', args.id, '--out', path.join(outDir, args.id)]));
  }
  if (cmd === 'recording') return recording(args._[1], { dir, job, fail, log, env });
  if (cmd === 'send-image' || cmd === 'send-video') {
    const exts = cmd === 'send-image' ? ['.png', '.jpg', '.jpeg'] : ['.mp4'];
    if (typeof args.file !== 'string') return fail(`bot-tool ${cmd}: needs --file <${exts.join('|')} file in the job folder>`);
    const file = inside(dir, args.file);
    if (!exts.includes(path.extname(file).toLowerCase())) return fail(`bot-tool ${cmd}: --file must be ${exts.join(' or ')}`);
    if (!fs.existsSync(file)) return fail(`bot-tool ${cmd}: ${args.file} does not exist`);
    const a = ['send', '--jid', job.chat, '--file', file];
    if (cmd === 'send-video') a.push('--video');
    if (typeof args.caption === 'string' && args.caption.trim()) a.push('--caption', args.caption.slice(0, 1000));
    const r = cli(a);
    log({ cmd, file: path.basename(file), code: r.code });
    return pass(r);
  }
  if (cmd === 'propose') {
    if (job.kind === 'routine') return fail('bot-tool propose: not available in a routine');
    if (typeof args.to !== 'string' || !JID.test(args.to)) return fail('bot-tool propose: --to must be a chat id like 14165550123@s.whatsapp.net or 120363...@g.us');
    if (args.to === job.chat) return fail('bot-tool propose: that is this chat; just reply');
    if (typeof args['draft-file'] !== 'string') return fail('bot-tool propose: needs --draft-file <file in the job folder>');
    const file = inside(dir, args['draft-file']);
    const draft = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    if (!draft) return fail('bot-tool propose: the draft file is missing or empty');
    if (draft.length > 3000) return fail('bot-tool propose: the draft is over 3000 characters');
    const summary = typeof args.summary === 'string' ? args.summary.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (!summary) return fail('bot-tool propose: needs --summary "<one line: what this is>"');
    if (fs.existsSync(path.join(dir, 'proposal.json'))) return fail('bot-tool propose: one proposal per job');
    const toName = typeof args['to-name'] === 'string' ? args['to-name'].replace(/\s+/g, ' ').trim().slice(0, 60) : null;
    fs.writeFileSync(path.join(dir, 'proposal.json'), JSON.stringify({ to: args.to, toName, summary, draft }), { mode: 0o600 });
    log({ cmd, to: args.to });
    return { exit: 0, out: { proposed: true, note: 'After this run the principal is shown the draft and asked to approve it. Nothing is sent until they do. Tell the sender it is waiting for approval; do not promise to report back (you will not hear the outcome).' } };
  }
  if (cmd === 'routine') {
    const sub = args._[1];
    if (!job.principal) return fail('bot-tool routine: only in a principal\'s own 1:1 chat');
    const owner = job.principal.number;
    const opsFile = path.join(dir, 'routine-ops.json');
    const ops = fs.existsSync(opsFile) ? JSON.parse(fs.readFileSync(opsFile, 'utf8')) : [];
    const existing = () => {
      const file = runtimePaths(job.root).routines;
      const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
      return all.filter((r) => r.owner === owner);
    };
    if (sub === 'list') {
      return { exit: 0, out: { routines: existing().map((r) => ({ id: r.id, when: describe(r.schedule), next: new Date(r.nextDue).toString(), text: r.text, model: r.tier || 'chosen per run', asIs: !!r.asIs })), pendingThisRun: ops } };
    }
    if (sub === 'remove') {
      if (typeof args.id !== 'string' || !existing().some((r) => r.id === args.id)) return fail('bot-tool routine remove: no routine with that --id for this person (see routine list)');
      ops.push({ op: 'remove', id: args.id, owner });
      fs.writeFileSync(opsFile, JSON.stringify(ops, null, 2), { mode: 0o600 });
      log({ cmd: 'routine remove', id: args.id });
      return { exit: 0, out: { removed: args.id, note: 'Removed when this run ends.' } };
    }
    if (sub === 'add') {
      const parsed = parseSchedule({ at: args.at, daily: args.daily, weekly: args.weekly });
      if (parsed.error) return fail(`bot-tool routine add: ${parsed.error}`);
      if (args.model !== undefined && !TIERS.includes(args.model)) return fail(`bot-tool routine add: --model must be one of ${TIERS.join(', ')}`);
      if (typeof args['text-file'] !== 'string') return fail('bot-tool routine add: needs --text-file <file with the task>');
      const file = inside(dir, args['text-file']);
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
      if (!text || text.length > 1000) return fail('bot-tool routine add: the task must be 1-1000 characters');
      if (existing().length + ops.filter((o) => o.op === 'add').length >= 20) return fail('bot-tool routine add: this person already has 20 routines');
      const id = `r${crypto.randomBytes(3).toString('hex')}`;
      ops.push({
        op: 'add', schedule: parsed.schedule,
        routine: { id, owner, ownerName: job.principal.name, chat: job.chat, notifyTo: owner, schedule: parsed.schedule, text, tier: args.model || null, asIs: !!args['as-is'] },
      });
      fs.writeFileSync(opsFile, JSON.stringify(ops, null, 2), { mode: 0o600 });
      log({ cmd: 'routine add', id });
      return { exit: 0, out: { added: id, when: describe(parsed.schedule), note: 'Saved when this run ends. Tell the person when it will run.' } };
    }
    return fail('bot-tool routine: add, list or remove');
  }
  if (cmd === 'handoff') {
    const tier = args.tier;
    const cur = TIERS.indexOf(job.tier);
    if (!TIERS.includes(tier) || TIERS.indexOf(tier) <= cur) return fail(`bot-tool handoff: --tier must be a stronger model than ${job.tier} (${TIERS.slice(cur + 1).join(' or ') || 'none'})`);
    if ((job.hops || 0) >= (job.maxHandoffs || 0)) return fail('bot-tool handoff: this job has already been handed off as far as it can go; answer it yourself');
    if (fs.existsSync(path.join(dir, 'replied.json'))) return fail('bot-tool handoff: you already replied; finish the job yourself');
    const why = typeof args.why === 'string' ? args.why.slice(0, 500) : '';
    fs.writeFileSync(path.join(dir, 'handoff.json'), JSON.stringify({ tier, why }), { mode: 0o600 });
    log({ cmd, tier });
    return { exit: 0, out: { handedOff: true, tier, note: 'Stop now: the stronger model takes over and answers.' } };
  }
  return fail(`bot-tool: unknown command "${cmd || ''}". Commands: read, reply, react, download, send-image, send-video, recording, propose, routine, handoff`);
}

if (require.main === module) {
  let r;
  try { r = run(process.argv.slice(2)); } catch (e) { r = { exit: 1, err: e.message }; }
  if (r.out) process.stdout.write(`${JSON.stringify(r.out)}\n`);
  if (r.err) process.stderr.write(`${r.err}\n`);
  process.exit(r.exit);
}

module.exports = { run, parseArgs };
