#!/usr/bin/env node
'use strict';
/**
 * Stands in for bin/whatsapp-cli.cjs in runtime tests. Records each call to
 * $FAKE_CONNECTOR_LOG and answers like the connector: a reply or a ✅ marks the
 * request file answered (as the connector does). $FAKE_CONNECTOR_FAIL=<command>
 * makes that command fail. $FAKE_CONNECTOR_VOTE=<option> makes `read` return every poll sent
 * so far with one vote on that option.
 */

const fs = require('fs');
const path = require('path');

const [cmd, ...rest] = process.argv.slice(2);
const args = {};
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) { const n = rest[i + 1]; if (n === undefined || n.startsWith('--')) args[rest[i].slice(2)] = true; else { args[rest[i].slice(2)] = n; i++; } }
const logFile = process.env.FAKE_CONNECTOR_LOG;
const entry = { cmd, args };
if (args['text-file'] && fs.existsSync(args['text-file'])) entry.text = fs.readFileSync(args['text-file'], 'utf8');
if (args['poll-file'] && fs.existsSync(args['poll-file'])) entry.poll = JSON.parse(fs.readFileSync(args['poll-file'], 'utf8'));
if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);

if (process.env.FAKE_CONNECTOR_FAIL === cmd) { process.stderr.write(`${cmd}: failed (fake)\n`); process.exit(1); }
if (cmd === 'notify' && process.env.FAKE_CONNECTOR_NOTIFY_DELAY_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_CONNECTOR_NOTIFY_DELAY_MS));
if (cmd === 'notify' && process.env.FAKE_CONNECTOR_QUIET === '1') { process.stderr.write('notify: quiet hours (21:00-07:00); try again after 07:00\n'); process.exit(4); }
const callNo = logFile && fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length : 0;

function markAnswered(id, status = 'answered') {
  const dir = path.join(process.env.BOT_ROOT || process.cwd(), 'requests');
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (!f.endsWith('.md')) continue;
    const body = fs.readFileSync(p, 'utf8');
    if (body.includes(`- Message ID: \`${id}\``)) fs.writeFileSync(p, body.replace(/^Status: .*$/m, `Status: ${status}`));
  }
}

const out = (o) => { process.stdout.write(`${JSON.stringify(o)}\n`); process.exit(0); };
if (cmd === 'reply') { markAnswered(args.id); out({ replied: true, jid: args.jid, promptId: args.id, id: `R${Date.now()}`, text: `Bot: ${entry.text || ''}`, reaction: '✅' }); }
if (cmd === 'react') { if (args.emoji === '✅') markAnswered(args.id); if (args.emoji === '⏳') markAnswered(args.id, 'in_progress'); out({ reacted: true, jid: args.jid, id: args.id, emoji: args.emoji }); }
if (cmd === 'read' && process.env.FAKE_CONNECTOR_VOTE !== undefined) {
  // Every poll sent so far (notify --poll-file), with one vote on the option named in FAKE_CONNECTOR_VOTE ('' = none).
  const sent = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l, i) => ({ ...JSON.parse(l), n: i + 1 }));
  const vote = process.env.FAKE_CONNECTOR_VOTE;
  const messages = sent.filter((e) => e.cmd === 'notify' && e.poll).map((e) => ({ id: `N${e.n}`, poll: { question: e.poll.question, options: e.poll.options.map((name) => ({ name, votes: name === vote ? 1 : 0 })) } }));
  out({ jid: args.jid, messages, count: messages.length });
}
if (cmd === 'read') {
  const f = process.env.FAKE_CONNECTOR_READ;
  out(f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { jid: args.jid, messages: [], count: 0 });
}
if (cmd === 'download') out({ saved: true, file: args.out });
if (cmd === 'progress') out(args.edit ? { edited: true, jid: args.jid, id: args.edit } : { sent: true, jid: args.jid, id: `G${callNo}`, kind: args.file ? 'image' : 'text' });
if (cmd === 'send') out({ sent: true, jid: args.jid, id: `S${Date.now()}` });
if (cmd === 'notify') out({ sent: true, jid: args.jid, id: `N${callNo}`, kind: args['poll-file'] ? 'poll' : 'text', ...(entry.text ? { text: `Acme: ${entry.text}` } : {}) });
out({ ok: true });
