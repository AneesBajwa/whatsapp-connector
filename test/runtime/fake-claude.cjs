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
