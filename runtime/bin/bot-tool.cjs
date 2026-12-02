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
 *
 * Files named here must be inside the job folder. Output: one JSON line.
 */

const fs = require('fs');
const path = require('path');
const { connectorSync } = require('../lib/connector.cjs');
const { TIERS } = require('../lib/config.cjs');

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
  return fail(`bot-tool: unknown command "${cmd || ''}". Commands: read, reply, react, download, send-image, send-video, handoff`);
}

if (require.main === module) {
  let r;
  try { r = run(process.argv.slice(2)); } catch (e) { r = { exit: 1, err: e.message }; }
  if (r.out) process.stdout.write(`${JSON.stringify(r.out)}\n`);
  if (r.err) process.stderr.write(`${r.err}\n`);
  process.exit(r.exit);
}

module.exports = { run, parseArgs };
