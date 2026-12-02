#!/usr/bin/env node
'use strict';
/**
 * Stands in for the Claude Code CLI in runtime tests. Records how it was
 * started (argv, cwd, BOT_JOB_DIR) to $FAKE_CLAUDE_LOG, then plays one run
 * from $FAKE_CLAUDE_SCRIPT: { "runs": [ { steps, exit, stderr, result, sleepMs } ] }.
 * Run n uses runs[n] (the last one repeats). Steps:
 *   { "write": { "answer.txt": "text" } }      write files in the working folder
 *   { "tool": ["reply", "--text-file", "answer.txt"] }   run the job tool, as the model would
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TOOL = path.resolve(__dirname, '..', '..', 'runtime', 'bin', 'bot-tool.cjs');
const logFile = process.env.FAKE_CLAUDE_LOG;
const prior = logFile && fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length : 0;
const script = process.env.FAKE_CLAUDE_SCRIPT && fs.existsSync(process.env.FAKE_CLAUDE_SCRIPT)
  ? JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_SCRIPT, 'utf8')) : { runs: [{}] };
const run = script.runs[Math.min(prior, script.runs.length - 1)] || {};

if (logFile) {
  fs.appendFileSync(logFile, `${JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), jobDir: process.env.BOT_JOB_DIR || null })}\n`);
}

// Stream mode (--input-format stream-json): the prompt and any later message
// arrive on stdin; steps are also emitted as stream-json events. Extra steps:
//   { "say": "text" } / { "think": "text" }   the model's words
//   { "browse": "https://..." }               a browser tool call (event only)
//   { "fetch": "https://..." }                a WebFetch tool call (event only)
//   { "toolUse": "<name>" }                   any tool call by name (event only)
//   { "sleepMs": n }                          take time
//   { "waitInput": true }                     wait for the next stdin message
//   { "read": "steer-1.md" }                  a Read tool call (event only)
// After the result, each message still arriving before stdin closes runs
// run.afterSteps and ends with another result. Stdin lines go to $FAKE_STDIN_LOG.
if (process.argv.includes('--input-format')) {
  const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  const inbox = []; const waiters = []; let ended = false; let buf = '';
  const flush = () => { while (waiters.length && (inbox.length || ended)) waiters.shift()(inbox.length ? inbox.shift() : null); };
  const next = () => new Promise((res) => { waiters.push(res); flush(); });
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!l.trim()) continue;
      if (process.env.FAKE_STDIN_LOG) fs.appendFileSync(process.env.FAKE_STDIN_LOG, `${l}\n`);
      inbox.push(JSON.parse(l));
    }
    flush();
  });
  process.stdin.on('end', () => { ended = true; flush(); });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];
  const doSteps = async (steps) => {
    for (const step of steps || []) {
      if (step.say) emit({ type: 'assistant', message: { content: [{ type: 'text', text: step.say }] } });
      if (step.think) emit({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: step.think }] } });
      if (step.read) emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: path.join(process.cwd(), step.read) } }] } });
      if (step.browse) emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__browser__agent_browser_open', input: { url: step.browse } }] } });
      if (step.toolUse) emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: step.toolUse, input: {} }] } });
      if (step.fetch) emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebFetch', input: { url: step.fetch, prompt: 'read it' } }] } });
      if (step.write) for (const [name, body] of Object.entries(step.write)) fs.writeFileSync(path.join(process.cwd(), name), body);
      if (step.tool) {
        emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `node ${TOOL} ${step.tool.join(' ')}` } }] } });
        const r = spawnSync(process.execPath, [TOOL, ...step.tool], { encoding: 'utf8', env: process.env });
        results.push({ args: step.tool, code: r.status, stdout: r.stdout, stderr: r.stderr });
      }
      if (step.sleepMs) await sleep(step.sleepMs);
      if (step.waitInput) await next();
    }
  };
  const result = () => emit({ type: 'result', is_error: !!run.isError, result: run.result || 'done', total_cost_usd: 0.001, num_turns: 1 });
  (async () => {
    await next(); // the prompt
    emit({ type: 'system', subtype: 'init' });
    await doSteps(run.steps);
    if (run.stderr) process.stderr.write(run.stderr);
    result();
    for (;;) {
      const m = await next();
      if (!m) break;
      await doSteps(run.afterSteps);
      result();
    }
    if (process.env.FAKE_TOOL_LOG) fs.appendFileSync(process.env.FAKE_TOOL_LOG, `${JSON.stringify(results)}\n`);
    process.exit(run.exit || 0);
  })();
  return;
}

const toolResults = [];
for (const step of run.steps || []) {
  if (step.write) for (const [name, body] of Object.entries(step.write)) fs.writeFileSync(path.join(process.cwd(), name), body);
  if (step.tool) {
    const r = spawnSync(process.execPath, [TOOL, ...step.tool], { encoding: 'utf8', env: process.env });
    toolResults.push({ args: step.tool, code: r.status, stdout: r.stdout, stderr: r.stderr });
  }
}
if (process.env.FAKE_TOOL_LOG) fs.appendFileSync(process.env.FAKE_TOOL_LOG, `${JSON.stringify(toolResults)}\n`);

const finish = () => {
  if (run.stderr) process.stderr.write(run.stderr);
  process.stdout.write(`${JSON.stringify({ type: 'result', is_error: !!run.isError, result: run.result || 'done', total_cost_usd: 0.001, num_turns: 1 })}\n`);
  process.exit(run.exit || 0);
};
if (run.sleepMs) setTimeout(finish, run.sleepMs); else finish();
