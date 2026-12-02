'use strict';
/**
 * One Claude Code run for one job, locked down:
 *
 *   --restricted           user/project settings, hooks and plugins ignored; no
 *                          code-running tools unless named; file tools confined
 *                          to the job folder (+ --add-dir)
 *   --strict-mcp-config    only the MCP servers given here (the browser, from sonnet up)
 *   --disable-slash-commands  no skills
 *   --permission-mode dontAsk  anything not allowed below is refused, never asked
 *   --allowedTools         the job tool (bot-tool) and the file tools; nothing else runs
 *
 * Never --dangerously-skip-permissions. The working directory is the job
 * folder; the job tool finds the job from BOT_JOB_DIR.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const TOOL = path.resolve(__dirname, '..', 'bin', 'bot-tool.cjs');
const BROWSER_PROXY = path.resolve(__dirname, '..', 'bin', 'browser-mcp.cjs');
const { ALLOW: BROWSER_TOOLS, CHROME_HIDDEN } = require('../bin/browser-mcp.cjs');
// WebFetch must never reach this machine (the bot's Chrome debugging port lists its signed-in tabs).
const LOOPBACK_FETCH = ['WebFetch(domain:127.0.0.1)', 'WebFetch(domain:localhost)', 'WebFetch(domain:[::1])', 'WebFetch(domain:0.0.0.0)'];
const USAGE_LIMIT = /usage limit|limit reached|rate[ -]?limit|too many requests|\b429\b/i;

/** The exact prefix the model must use to run the job tool. */
const toolCommand = () => `node ${TOOL}`;

function tierTools(tier, { browser, chrome = false }) {
  const tools = ['Bash', 'Read', 'Write', 'Edit'];
  const allowed = [`Bash(${toolCommand()}:*)`, 'Read', 'Write', 'Edit'];
  if (tier === 'opus') { tools.push('WebSearch', 'WebFetch'); allowed.push('WebSearch', 'WebFetch'); }
  if (browser && tier !== 'haiku') allowed.push(...Object.keys(BROWSER_TOOLS).filter((t) => !(chrome && CHROME_HIDDEN.has(t))).map((t) => `mcp__browser__${t}`));
  return { tools, allowed };
}

/** argv for one run (without the command itself). */
function claudeArgs({ tier, model, prompt, instructionsFile, addDirs = [], mcpConfigFile = null, chrome = false }) {
  const { tools, allowed } = tierTools(tier, { browser: !!mcpConfigFile, chrome });
  const args = [
    '-p', prompt,
    '--model', model,
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--permission-mode', 'dontAsk',
    '--output-format', 'json',
    '--append-system-prompt-file', instructionsFile,
    '--tools', ...tools,
    '--allowedTools', ...allowed,
  ];
  if (tools.includes('WebFetch')) args.push('--disallowedTools', ...LOOPBACK_FETCH);
  for (const d of addDirs) args.push('--add-dir', d);
  if (mcpConfigFile) args.push('--mcp-config', mcpConfigFile);
  return args;
}

/**
 * Spawn the run. Resolves { code, timedOut, result (parsed JSON or null),
 * stdout, stderr, usageLimited, ms }.
 */
function runClaude({ command, args, cwd, env, timeoutMs }) {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = ''; let stderr = ''; let timedOut = false;
    let child;
    try {
      child = spawn(command[0], [...command.slice(1), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      resolve({ code: 1, timedOut: false, result: null, stdout: '', stderr: e.message, usageLimited: false, ms: 0 });
      return;
    }
    const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
    const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 5000).unref(); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { stderr += e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      let result = null;
      try { result = JSON.parse(stdout.trim().split('\n').pop()); } catch { /* not JSON */ }
      const text = `${result && result.is_error ? result.result || '' : ''}\n${stderr}\n${result ? '' : stdout}`;
      resolve({
        code: code === null ? 1 : code, timedOut, result, stdout, stderr,
        usageLimited: !timedOut && (code !== 0 || (result && result.is_error)) && USAGE_LIMIT.test(text),
        ms: Date.now() - started,
      });
    });
  });
}

/**
 * MCP config for the browser (sonnet and opus), written into the job folder:
 * the real server (browser.command) runs behind runtime/bin/browser-mcp.cjs,
 * which allows only safe tools and arguments.
 */
function writeBrowserMcp(jobDir, browser, env = {}) {
  const file = path.join(jobDir, 'mcp.json');
  const server = {
    command: process.execPath,
    args: [BROWSER_PROXY],
    env: { ...env, BOT_JOB_DIR: jobDir, BOT_BROWSER_COMMAND: JSON.stringify(browser.command) },
  };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { browser: server } }, null, 2), { mode: 0o600 });
  return file;
}

module.exports = { claudeArgs, runClaude, tierTools, writeBrowserMcp, toolCommand, TOOL, BROWSER_PROXY, USAGE_LIMIT, LOOPBACK_FETCH };
