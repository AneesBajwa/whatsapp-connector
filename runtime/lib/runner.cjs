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

function tierTools(tier, { browser, chrome = false, webFetch = true }) {
  const tools = ['Bash', 'Read', 'Write', 'Edit'];
  const allowed = [`Bash(${toolCommand()}:*)`, 'Read', 'Write', 'Edit'];
  if (tier === 'opus') { tools.push('WebSearch'); allowed.push('WebSearch'); }
  // Not in a run that can read mail: a fetched URL could carry an email's text to any site (the browser is
  // turned off after mail is read; WebFetch cannot be, so it is left out).
  if (tier === 'opus' && webFetch) { tools.push('WebFetch'); allowed.push('WebFetch'); }
  if (browser && tier !== 'haiku') allowed.push(...Object.keys(BROWSER_TOOLS).filter((t) => !(chrome && CHROME_HIDDEN.has(t))).map((t) => `mcp__browser__${t}`));
  return { tools, allowed };
}

/**
 * argv for one run (without the command itself). stream: the prompt goes in on
 * stdin as a stream-json user message (runClaude writes it), so more messages
 * can follow while the run works, and every step comes out as it happens.
 */
function claudeArgs({ tier, model, prompt, instructionsFile, addDirs = [], mcpConfigFile = null, browser = !!mcpConfigFile, chrome = false, stream = false, connectors = null, extraAllowed = [], webFetch = true }) {
  const { tools, allowed } = tierTools(tier, { browser, chrome, webFetch });
  const args = [
    ...(stream ? ['-p'] : ['-p', prompt]),
    '--model', model,
    '--restricted',
    // With the owner's connectors: no settings files at all (so no plugin or project MCP servers), which leaves
    // only the claude.ai connectors; dontAsk refuses every tool not in --allowedTools (probed, 2.1.332).
    ...(connectors && connectors.length ? ['--setting-sources', ''] : ['--strict-mcp-config']),
    '--disable-slash-commands',
    '--no-session-persistence',
    '--permission-mode', 'dontAsk',
    ...(stream ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json']),
    '--append-system-prompt-file', instructionsFile,
    '--tools', ...tools,
    '--allowedTools', ...allowed, ...(connectors || []), ...extraAllowed,
  ];
  if (tools.includes('WebFetch')) args.push('--disallowedTools', ...LOOPBACK_FETCH);
  for (const d of addDirs) args.push('--add-dir', d);
  if (mcpConfigFile) args.push('--mcp-config', mcpConfigFile);
  return args;
}

/** One stream-json user message. */
const userLine = (text) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;

/**
 * Spawn the run. Resolves { code, timedOut, result (parsed JSON or null),
 * stdout, stderr, usageLimited, ms, stopped }.
 *
 * stream (the args from claudeArgs({ stream: true })): `prompt` is written to
 * stdin; each output event goes to onEvent as it arrives; `control` gets
 * send(text) (another user message while the run works; false once stdin is
 * closed) and stop() (end the run now). stdin is closed at the first result:
 * a message already sent is still answered (in one more turn). stdout is not
 * kept in stream mode (it carries page text), and a usage limit is read from
 * stderr and the result only.
 */
function runClaude({ command, args, cwd, env, timeoutMs, stream = false, prompt = '', onEvent = () => {}, control = null }) {
  if (stream) return runStream({ command, args, cwd, env, timeoutMs, prompt, onEvent, control });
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
    if (control) control.stop = () => { kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 5000).unref(); };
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

function runStream({ command, args, cwd, env, timeoutMs, prompt, onEvent, control }) {
  const started = Date.now();
  return new Promise((resolve) => {
    let stderr = ''; let timedOut = false; let stopped = false; let open = true; let result = null; let buf = '';
    let child;
    try {
      child = spawn(command[0], [...command.slice(1), ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      resolve({ code: 1, timedOut: false, result: null, stdout: '', stderr: e.message, usageLimited: false, ms: 0, stopped: false });
      return;
    }
    const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
    const close = () => { if (open) { open = false; try { child.stdin.end(); } catch { /* gone */ } } };
    const write = (text) => {
      if (!open) return false;
      try { child.stdin.write(userLine(text)); return true; } catch { return false; }
    };
    child.stdin.on('error', () => { open = false; });
    if (control) {
      control.send = write;
      control.stop = () => { stopped = true; close(); kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 5000).unref(); };
    }
    write(prompt);
    const timer = setTimeout(() => { timedOut = true; close(); kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 5000).unref(); }, timeoutMs);
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev && ev.type === 'result') { result = ev; close(); }
        try { onEvent(ev); } catch { /* a progress problem never stops the run */ }
      }
    });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-20000); });
    child.on('error', (e) => { stderr += e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (control) { control.send = () => false; control.stop = () => {}; }
      const text = `${result && result.is_error ? result.result || '' : ''}\n${stderr}`;
      resolve({
        code: code === null ? 1 : code, timedOut, result, stdout: '', stderr, stopped,
        usageLimited: !timedOut && !stopped && (code !== 0 || (result && result.is_error)) && USAGE_LIMIT.test(text),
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
const GOOGLE_MCP = path.resolve(__dirname, '..', 'bin', 'google-mcp.cjs');
// The local read-only Gmail/Calendar server's tools (runtime/bin/google-mcp.cjs), as Claude Code names them.
const GOOGLE_TOOLS = ['search_mail', 'read_mail', 'list_events', 'list_calendars'].map((t) => `mcp__google__${t}`);

/** Add the local Gmail/Calendar server to the job's mcp.json (made if there is none). Returns the file. */
function addGoogleMcp(jobDir, { clientFile, tokenFile }) {
  const file = path.join(jobDir, 'mcp.json');
  let cfg = { mcpServers: {} };
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
  cfg.mcpServers.google = { command: process.execPath, args: [GOOGLE_MCP], env: { GOOGLE_CLIENT_FILE: clientFile, GOOGLE_TOKEN_FILE: tokenFile } };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  return file;
}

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

module.exports = { claudeArgs, runClaude, tierTools, writeBrowserMcp, addGoogleMcp, GOOGLE_TOOLS, GOOGLE_MCP, toolCommand, TOOL, BROWSER_PROXY, USAGE_LIMIT, LOOPBACK_FETCH };
