'use strict';
/**
 * Phase 2 (runtime) and phase 4 (memory). A fake claude plays each run and
 * calls the real job tool; a fake connector stands in for whatsapp-cli.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { writeJob, newKey } = require('../../runtime/lib/jobseal.cjs');
const { createRuntimeKit, drain, MIKE, SARA, GROUP } = require('./kit.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');
const { loadRuntimeConfig } = require('../../runtime/lib/config.cjs');
const botTool = require('../../runtime/bin/bot-tool.cjs');
const { TOOL, BROWSER_PROXY } = require('../../runtime/lib/runner.cjs');

const REPLY = (text = 'Pour is at 7am.') => ({ steps: [{ write: { 'answer.txt': text } }, { tool: ['reply', '--text-file', 'answer.txt'] }] });

async function withKit(opts, fn) {
  const kit = createRuntimeKit(opts);
  try { await fn(kit); } finally { kit.cleanup(); }
}

function enqueue(kit, req) {
  const r = wake({ root: kit.root, file: req.file, kind: 'question', now: kit.now() });
  assert.equal(r.ok, true);
  return r;
}

const flag = (argv, name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
function listAfter(argv, name) {
  const i = argv.indexOf(name);
  const out = [];
  for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j++) out.push(argv[j]);
  return out;
}

// ---------------------------------------------------------------- config and wake

test('runtime config: bot mode is required, and a run must end before the prompt expires', () => withKit({}, async (kit) => {
  assert.throws(() => loadRuntimeConfig(kit.root, { mode: 'owner', expireAfterMinutes: 30 }), /bot mode/);
  fs.writeFileSync(kit.p('runtime-config.json'), JSON.stringify({ runTimeoutSeconds: 1800 }));
  assert.throws(() => loadRuntimeConfig(kit.root, { mode: 'bot', expireAfterMinutes: 30 }), /runTimeoutSeconds/);
  fs.writeFileSync(kit.p('runtime-config.json'), JSON.stringify({ claude: { command: 'claude' } }));
  assert.throws(() => loadRuntimeConfig(kit.root, { mode: 'bot', expireAfterMinutes: 30 }), /claude.command/);
}));

test('wake: a prompt is queued once however often it is delivered; events are logged with no job', () => withKit({}, async (kit) => {
  const req = kit.request({ id: 'W1' });
  assert.equal(enqueue(kit, req).queued, true);
  assert.equal(enqueue(kit, req).queued, false);
  assert.equal(kit.queued().length, 1);
  const event = kit.p('requests', 'lifecycle.md');
  fs.writeFileSync(event, '# event');
  assert.deepEqual(wake({ root: kit.root, file: event, kind: 'lifecycle' }).logged, 'lifecycle');
  assert.equal(kit.queued().length, 1);
  assert.match(fs.readFileSync(kit.paths.events, 'utf8'), /"kind":"lifecycle"/);
}));

// ---------------------------------------------------------------- the locked-down run

test('run: claude starts locked down, in the job folder, with only the job tool and the file tools', () => withKit({ script: { runs: [REPLY()] } }, async (kit) => {
  enqueue(kit, kit.request({ id: 'L1', text: 'when is the pour?' }));
  kit.advance(10000);
  await drain(kit, kit.engine());
  const [call] = kit.claudeCalls();
  const a = call.argv;
  for (const f of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(a.includes(f), f);
  assert.ok(!a.some((x) => /dangerously/.test(x)), 'never skips permissions');
  assert.equal(flag(a, '--permission-mode'), 'dontAsk');
  assert.equal(flag(a, '--model'), 'haiku');
  assert.deepEqual(listAfter(a, '--tools'), ['Bash', 'Read', 'Write', 'Edit']);
  assert.deepEqual(listAfter(a, '--allowedTools'), [`Bash(node ${TOOL}:*)`, 'Read', 'Write', 'Edit']);
  assert.equal(a.includes('--mcp-config'), false, 'haiku gets no browser');
  assert.equal(call.cwd, fs.realpathSync(call.jobDir));
  assert.ok(fs.existsSync(path.join(call.jobDir, 'request.md')));
  const instructions = fs.readFileSync(flag(a, '--append-system-prompt-file'), 'utf8');
  assert.match(instructions, /You are Acme Assistant/);
  assert.match(instructions, new RegExp(`node ${TOOL.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} reply`));
}));

test('run: the reply goes to the prompt\'s own chat, the queue empties, and the day is logged in memory', () => withKit({ script: { runs: [REPLY('Pour is at 7am.')] } }, async (kit) => {
  enqueue(kit, kit.request({ id: 'A1', text: 'when is the pour?' }));
  kit.advance(10000);
  await drain(kit, kit.engine());
  const reply = kit.connectorCalls().find((c) => c.cmd === 'reply');
  assert.equal(reply.args.jid, MIKE);
  assert.equal(reply.args.id, 'A1');
  assert.equal(reply.text, 'Pour is at 7am.');
  assert.deepEqual(kit.queued(), []);
  assert.equal(kit.runs().at(-1).outcome, 'answered');
  const memDir = path.join(kit.paths.memory, MIKE.replace(/[^A-Za-z0-9._-]/g, '_'));
  assert.ok(fs.existsSync(path.join(memDir, 'notes.md')));
  const day = fs.readFileSync(path.join(memDir, 'log', '2026-12-02.md'), 'utf8');
  assert.match(day, /Mike: "when is the pour\?" -> Bot: Pour is at 7am\. \[haiku\]/);
  const a = kit.claudeCalls()[0].argv;
  assert.equal(flag(a, '--add-dir'), memDir, 'every tier can read and edit the chat memory');
}));

test('job tool: it acts only on its own job; files must be in the job folder', () => withKit({}, async (kit) => {
  const dir = kit.p('job');
  fs.mkdirSync(dir);
  const key = newKey();
  writeJob(dir, { chat: MIKE, promptId: 'J1', connectorCommand: [process.execPath, path.join(__dirname, 'fake-connector.cjs')], root: kit.root, tier: 'haiku', hops: 0, maxHandoffs: 2 }, key);
  const env = { ...process.env, BOT_JOB_DIR: dir, BOT_JOB_KEY: key };
  assert.match(botTool.run(['reply', '--text-file', '../muse-config.json'], env).err, /outside the job folder/);
  assert.match(botTool.run(['react', '--emoji', '💣'], env).err, /--emoji must be one of/);
  assert.match(botTool.run(['handoff', '--tier', 'haiku'], env).err, /stronger model/);
  assert.match(botTool.run(['send', '--jid', SARA], env).err, /unknown command/);
  assert.throws(() => botTool.run(['read'], { ...process.env, BOT_JOB_DIR: '' }), /no job/);
  // job.json is signed by the runtime: a run that edits it (to change its chat, or anything else) is refused.
  const signed = fs.readFileSync(path.join(dir, 'job.json'), 'utf8');
  fs.writeFileSync(path.join(dir, 'job.json'), signed.replace(MIKE, SARA));
  assert.match(botTool.run(['read'], env).err, /job\.json was changed after the runtime wrote it/);
  assert.throws(() => botTool.run(['read'], { ...env, BOT_JOB_KEY: '' }), /no job key/);
  fs.writeFileSync(path.join(dir, 'job.json'), signed);
  assert.equal(botTool.run(['read', '--jid', SARA], env).exit, 0);
  const read = kit.connectorCalls().find((c) => c.cmd === 'read');
  assert.equal(read.args.jid, MIKE, '--jid is ignored: read is pinned to the job\'s chat');
}));

// ---------------------------------------------------------------- routing and hand-off

test('routing: a document goes to opus, a link to sonnet (with the browser), "think harder" to opus, a work chat to opus', () => withKit({ runtime: { workChats: [GROUP] }, script: { runs: [REPLY()] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ chat: MIKE, id: 'R1', text: 'check this quote', attachments: [{ name: 'q.pdf', mimetype: 'application/pdf' }] }));
  enqueue(kit, kit.request({ chat: SARA, id: 'R2', text: 'can you look at https://example.com/rates', from: 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>' }));
  enqueue(kit, kit.request({ chat: '14165550125@s.whatsapp.net', id: 'R3', text: 'think harder about the schedule' }));
  enqueue(kit, kit.request({ chat: GROUP, id: 'R4', text: '@agent hi' }));
  kit.advance(10000);
  await drain(kit, e);
  const byPrompt = Object.fromEntries(kit.claudeCalls().map((c) => [JSON.parse(fs.readFileSync(path.join(c.jobDir, 'job.json'), 'utf8')).promptId, c]));
  assert.equal(flag(byPrompt.R1.argv, '--model'), 'opus');
  assert.ok(fs.existsSync(path.join(byPrompt.R1.jobDir, 'files', 'R1', 'q.pdf')), 'the attachment is copied into the job folder');
  assert.equal(flag(byPrompt.R2.argv, '--model'), 'sonnet');
  const mcp = JSON.parse(fs.readFileSync(flag(byPrompt.R2.argv, '--mcp-config'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.browser.args, [BROWSER_PROXY], 'the browser runs behind the proxy');
  assert.deepEqual(JSON.parse(mcp.mcpServers.browser.env.BOT_BROWSER_COMMAND), ['agent-browser', 'mcp']);
  const allowed = listAfter(byPrompt.R2.argv, '--allowedTools');
  assert.ok(allowed.includes('mcp__browser__agent_browser_open'));
  assert.ok(!allowed.includes('mcp__browser'), 'browser tools are listed one by one, never the whole server');
  assert.ok(!allowed.includes('mcp__browser__agent_browser_eval'));
  assert.equal(flag(byPrompt.R3.argv, '--model'), 'opus');
  assert.ok(listAfter(byPrompt.R3.argv, '--tools').includes('WebSearch'));
  assert.equal(flag(byPrompt.R4.argv, '--model'), 'opus');
}));

test('hand-off: haiku passes the job up, sonnet answers; no hand-off beyond the cap', () => withKit({
  runtime: { maxHandoffs: 1 },
  script: { runs: [{ steps: [{ tool: ['handoff', '--tier', 'sonnet', '--why', 'needs a website'] }] }, { steps: [{ tool: ['handoff', '--tier', 'opus'] }, { write: { 'a.txt': 'Done.' } }, { tool: ['reply', '--text-file', 'a.txt'] }] }] },
}, async (kit) => {
  enqueue(kit, kit.request({ id: 'H1', text: 'what are the rates' }));
  kit.advance(10000);
  await drain(kit, kit.engine());
  const calls = kit.claudeCalls();
  assert.deepEqual(calls.map((c) => flag(c.argv, '--model')), ['haiku', 'sonnet']);
  assert.deepEqual(kit.runs().map((r) => r.outcome), ['handed-off', 'answered']);
  const second = kit.toolResults()[1];
  assert.match(second[0].stderr, /handed off as far as it can go/);
  assert.equal(kit.connectorCalls().filter((c) => c.cmd === 'reply').length, 1);
  assert.doesNotMatch(fs.readFileSync(flag(calls[1].argv, '--append-system-prompt-file'), 'utf8'), /handoff --tier/, 'no hand-off offered at the cap');
}));

// ---------------------------------------------------------------- merging, order, limits

test('merge: quick 1:1 messages wait for quiet and run once; the earlier ones get ✅ after the answer', () => withKit({ script: { runs: [REPLY('Both done.')] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ id: 'Q1', text: 'can you check the pour' }));
  kit.advance(2000);
  enqueue(kit, kit.request({ id: 'Q2', text: 'and the rebar delivery' }));
  kit.advance(5000);
  assert.deepEqual(e.tick(), [], 'still inside the merge window');
  kit.advance(4000);
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 1);
  const { jobDir } = kit.claudeCalls()[0];
  assert.match(fs.readFileSync(path.join(jobDir, 'request.md'), 'utf8'), /Message ID: `Q2`/);
  assert.match(fs.readFileSync(path.join(jobDir, 'earlier-1.md'), 'utf8'), /Message ID: `Q1`/);
  const calls = kit.connectorCalls();
  assert.deepEqual(calls.map((c) => `${c.cmd}:${c.args.id}`), ['reply:Q2', 'react:Q1']);
  assert.equal(calls[1].args.emoji, '✅');
}));

test('order: one run per chat, at most maxConcurrentRuns, groups never merged, finished prompts dropped', () => withKit({ runtime: { maxConcurrentRuns: 1 }, script: { runs: [REPLY()] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ chat: GROUP, id: 'G1', text: '@agent one' }));
  enqueue(kit, kit.request({ chat: GROUP, id: 'G2', text: '@agent two' }));
  enqueue(kit, kit.request({ chat: SARA, id: 'S1', text: 'hi', status: 'expired' }));
  kit.advance(10000);
  assert.equal(e.tick().length, 1, 'one run at a time');
  assert.equal(e.tick().length, 0);
  await e.idle();
  await drain(kit, e);
  assert.deepEqual(kit.connectorCalls().filter((c) => c.cmd === 'reply').map((c) => c.args.id), ['G1', 'G2']);
  assert.ok(kit.runs().some((r) => r.outcome === 'dropped' && r.status === 'expired'));
}));

test('failure: retried once, then a fixed reply with no model, and the job is noted as unfinished', () => withKit({ script: { runs: [{ exit: 1, stderr: 'boom' }] } }, async (kit) => {
  const unfinished = [];
  const e = kit.engine({ onUnfinished: (x) => unfinished.push(x.job.promptId) });
  enqueue(kit, kit.request({ id: 'F1' }));
  kit.advance(10000);
  await drain(kit, e);
  assert.deepEqual(kit.runs().map((r) => r.outcome), ['retry']);
  kit.advance(31000);
  await drain(kit, e);
  assert.deepEqual(kit.runs().map((r) => r.outcome), ['retry', 'failed']);
  const reply = kit.connectorCalls().find((c) => c.cmd === 'reply');
  assert.match(reply.text, /couldn't finish that/);
  assert.deepEqual(unfinished, ['F1']);
  assert.deepEqual(kit.queued(), []);
}));

test('usage limit: every run pauses, the job is kept, nobody gets a fallback reply', () => withKit({ script: { runs: [{ exit: 1, stderr: 'Claude AI usage limit reached|1796200000' }, REPLY('Back.')] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ id: 'U1' }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.runs().at(-1).outcome, 'usage-limit');
  assert.equal(e.held(), 'usage-limit');
  assert.equal(kit.queued().length, 1);
  assert.equal(kit.connectorCalls().length, 0);
  kit.advance(31 * 60000);
  await drain(kit, e);
  assert.equal(kit.runs().at(-1).outcome, 'answered');
}));

test('caps and the kill switch: over the day\'s cap a fixed reply, no model; STOP holds everything', () => withKit({ runtime: { runsPerDay: { haiku: 1, sonnet: 1, opus: 1 } }, script: { runs: [REPLY()] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ chat: MIKE, id: 'C1' }));
  enqueue(kit, kit.request({ chat: SARA, id: 'C2' }));
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 1);
  const capped = kit.connectorCalls().find((c) => c.cmd === 'reply' && /today's limit/.test(c.text));
  assert.ok(capped, 'the second prompt got the cap reply');
  fs.writeFileSync(kit.paths.stop, '');
  enqueue(kit, kit.request({ chat: GROUP, id: 'C3', text: '@agent hi' }));
  assert.equal(e.held(), 'stopped');
  assert.deepEqual(e.tick(), []);
}));

test('timeout: a run that does not finish in time is stopped and retried', () => withKit({ runtime: { runTimeoutSeconds: 1, maxAttempts: 1 }, script: { runs: [{ sleepMs: 4000 }] } }, async (kit) => {
  enqueue(kit, kit.request({ id: 'T1' }));
  kit.advance(10000);
  await drain(kit, kit.engine());
  const r = kit.runs().at(-1);
  assert.equal(r.timedOut, true);
  assert.equal(r.outcome, 'failed');
}));

// ---------------------------------------------------------------- phase 5: browser and pictures

test('browser: sonnet and opus get the browser with its own profile, and browser runs go one at a time', () => withKit({ runtime: { maxConcurrentRuns: 2 }, script: { runs: [{ sleepMs: 300, ...REPLY() }] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ chat: MIKE, id: 'B1', text: 'check https://example.com/a' }));
  enqueue(kit, kit.request({ chat: SARA, id: 'B2', text: 'check https://example.com/b', from: 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>' }));
  enqueue(kit, kit.request({ chat: GROUP, id: 'B3', text: '@agent thanks' }));
  kit.advance(10000);
  assert.equal(e.tick().length, 2, 'one browser run and the haiku run start together');
  assert.equal(e.tick().length, 0, 'the second browser run waits');
  await e.idle();
  await drain(kit, e);
  const calls = kit.claudeCalls();
  assert.equal(calls.length, 3);
  const sonnet = calls.find((c) => flag(c.argv, '--model') === 'sonnet');
  const mcp = JSON.parse(fs.readFileSync(flag(sonnet.argv, '--mcp-config'), 'utf8')).mcpServers.browser;
  assert.equal(mcp.env.AGENT_BROWSER_PROFILE, kit.paths.browserProfile);
  const instructions = fs.readFileSync(flag(sonnet.argv, '--append-system-prompt-file'), 'utf8');
  assert.match(instructions, new RegExp(`node ${TOOL.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} send-image --file shot\\.png`));
  assert.doesNotMatch(instructions, /\{\{/);
}));

test('job tool: pictures and videos go only to the job\'s chat, and only from the job folder', () => withKit({}, async (kit) => {
  const dir = kit.p('job');
  fs.mkdirSync(dir);
  const key = newKey();
  writeJob(dir, { chat: MIKE, promptId: 'J1', connectorCommand: [process.execPath, path.join(__dirname, 'fake-connector.cjs')], root: kit.root, tier: 'sonnet' }, key);
  fs.writeFileSync(path.join(dir, 'shot.png'), 'PNG');
  fs.writeFileSync(path.join(dir, 'walk.mp4'), 'MP4');
  const env = { ...process.env, BOT_JOB_DIR: dir, BOT_JOB_KEY: key };
  assert.equal(botTool.run(['send-image', '--file', 'shot.png', '--caption', 'Form filled', '--jid', SARA], env).exit, 0);
  assert.equal(botTool.run(['send-video', '--file', 'walk.mp4'], env).exit, 0);
  assert.match(botTool.run(['send-image', '--file', 'walk.mp4'], env).err, /must be \.png/);
  assert.match(botTool.run(['send-image', '--file', '/etc/hosts.png'], env).err, /outside the job folder/);
  const sends = kit.connectorCalls().filter((c) => c.cmd === 'send');
  assert.deepEqual(sends.map((s) => [s.args.jid, path.basename(s.args.file), !!s.args.video, s.args.caption || null]),
    [[MIKE, 'shot.png', false, 'Form filled'], [MIKE, 'walk.mp4', true, null]]);
}));

// ---------------------------------------------------------------- fixes after review

test('retry: a merged batch that fails is retried together, never split into two answers', () => withKit({ script: { runs: [{ exit: 1 }, REPLY('Both done.')] } }, async (kit) => {
  const e = kit.engine();
  enqueue(kit, kit.request({ id: 'M1', text: 'first' }));
  kit.advance(1000);
  enqueue(kit, kit.request({ id: 'M2', text: 'second' }));
  kit.advance(10000);
  await drain(kit, e);
  assert.deepEqual(kit.runs().map((r) => r.outcome), ['retry']);
  kit.advance(10000);
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 1, 'the sibling does not run alone while the batch waits to retry');
  kit.advance(25000);
  await drain(kit, e);
  assert.equal(kit.claudeCalls().length, 2);
  assert.ok(fs.existsSync(path.join(kit.claudeCalls()[1].jobDir, 'earlier-1.md')));
  assert.deepEqual(kit.connectorCalls().map((c) => `${c.cmd}:${c.args.id}`), ['reply:M2', 'react:M1']);
}));

test('react: only ✅ closes a prompt; a 👍 alone leaves it unanswered', () => withKit({ runtime: { maxAttempts: 1 }, script: { runs: [{ steps: [{ tool: ['react', '--emoji', '👍'] }] }] } }, async (kit) => {
  enqueue(kit, kit.request({ id: 'K1', text: 'ok' }));
  kit.advance(10000);
  await drain(kit, kit.engine());
  assert.equal(kit.runs().at(-1).outcome, 'failed');
  assert.ok(kit.connectorCalls().some((c) => c.cmd === 'reply' && /couldn't finish/.test(c.text)));
}));

test('a run that throws counts as an attempt: no hot loop, the fallback reply comes', () => withKit({ runtime: { maxAttempts: 1 }, script: { runs: [REPLY()] } }, async (kit) => {
  const e = kit.engine();
  const req = kit.request({ id: 'X1' });
  enqueue(kit, req);
  fs.chmodSync(kit.p('requests', 'files'), 0o700);
  kit.advance(10000);
  // A request file that cannot be copied into the job folder makes the run throw.
  const realCopy = fs.copyFileSync;
  fs.copyFileSync = () => { throw new Error('disk full'); };
  try { await drain(kit, e); } finally { fs.copyFileSync = realCopy; }
  assert.equal(kit.claudeCalls().length, 0);
  assert.equal(kit.runs().at(-1).outcome, 'failed');
  assert.equal(kit.runs().at(-1).error, 'disk full');
  assert.deepEqual(kit.queued(), []);
}));

test('attachments: only files saved for this prompt, listed above the chat context, are taken', () => {
  const { parseRequest } = require('../../runtime/lib/request.cjs');
  const body = [
    'Status: pending', '## Prompt', '- Chat: `c@s.whatsapp.net`', '- Message ID: `P1`', '', '> hi', '',
    '## Attachments', '- files/P1/a.jpg (image/jpeg, 5 bytes, from Mike)', '- files/OTHER/b.pdf (application/pdf, 5 bytes, from Mike)',
    '- files/P1/../../muse-config.json (text/plain, 5 bytes, from Mike)', '',
    '## Recent context', '## Attachments', '- files/P1/c.pdf (application/pdf, 5 bytes, from Mike)', '',
  ].join('\n');
  assert.deepEqual(parseRequest(body).attachments, [{ file: 'files/P1/a.jpg', mimetype: 'image/jpeg' }]);
});
