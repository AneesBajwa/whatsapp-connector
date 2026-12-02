#!/usr/bin/env node
'use strict';
/**
 * The bot runtime daemon: answers bot-mode prompts with Claude Code.
 *
 *   node runtime/bin/bot-runtime.cjs            run until stopped (launchd keeps it up)
 *   node runtime/bin/bot-runtime.cjs --check    load and check the configs (and the bot's Chrome), then exit
 *   node runtime/bin/bot-runtime.cjs --open-chrome   start the bot's Chrome so the owner can sign in to sites
 *
 * Needs the connector in bot mode, with delivery pushing request files to
 * runtime/bin/wake.cjs. Settings: runtime-config.json (all optional).
 * Pause everything: touch runtime-data/STOP (remove it to resume).
 */

const fs = require('fs');
const path = require('path');
const { loadConfig } = require('../../lib/config.cjs');
const { loadRuntimeConfig, runtimePaths } = require('../lib/config.cjs');
const { createEngine } = require('../lib/engine.cjs');
const { ensureDir } = require('../lib/queue.cjs');
const { createExtras } = require('../lib/extras.cjs');
const { createChrome } = require('../lib/chrome.cjs');
const { execFileSync } = require('child_process');

const has = (cmd) => { try { execFileSync('/usr/bin/which', [cmd], { stdio: 'ignore' }); return true; } catch { return false; } };

const TICK_MS = 1000;

async function main() {
  const root = process.env.BOT_ROOT || path.resolve(__dirname, '..', '..');
  const log = (m) => process.stdout.write(`[bot-runtime ${new Date().toISOString()}] ${m}\n`);
  const connectorConfig = loadConfig(root, { log });
  const config = loadRuntimeConfig(root, connectorConfig);
  const chrome = config.browser.enabled && config.browser.mode === 'chrome'
    ? createChrome({ port: config.browser.chrome.port, userDataDir: config.browser.chrome.userDataDir, launch: config.browser.chrome.launch, browserCommand: config.browser.command, log })
    : null;
  if (process.argv.includes('--check')) {
    const browser = !config.browser.enabled ? { enabled: false }
      : { enabled: true, mode: config.browser.mode, who: config.browser.who, recording: has('ffmpeg') ? 'available' : 'needs ffmpeg' };
    if (chrome) {
      const st = await chrome.status(); // never starts anything
      Object.assign(browser, { port: config.browser.chrome.port, profile: config.browser.chrome.userDataDir, running: st.up, ours: st.ours, version: st.browser || null, problem: st.up ? st.why : null });
    }
    process.stdout.write(`${JSON.stringify({ ok: true, mode: connectorConfig.mode, assistantName: connectorConfig.assistantName, models: config.claude.models, maxConcurrentRuns: config.maxConcurrentRuns, browser })}\n`);
    return;
  }
  if (process.argv.includes('--open-chrome')) {
    if (!chrome) throw new Error('the browser is not in chrome mode (runtime-config.json "browser.mode")');
    const r = await chrome.ensure();
    if (!r.ok) throw new Error(r.why);
    process.stdout.write(`The bot's Chrome is open (profile ${config.browser.chrome.userDataDir}, port ${config.browser.chrome.port}). Sign in to the sites it should use, in that window. Keep it open or quit it: the runtime starts it again when needed.\n`);
    return;
  }
  const paths = runtimePaths(root);
  ensureDir(paths.queue);
  const extras = createExtras({ root, config, connectorConfig, log });
  const engine = createEngine({ root, config, connectorConfig, log, hooks: extras.hooks, chrome });
  if (chrome) {
    chrome.sweepSessions().then((s) => { if (s.length) log(`chrome: ended ${s.length} leftover session(s)`); }).catch((e) => log(`chrome sweep: ${e.message}`));
  }
  log(`started (pid ${process.pid}); assistant "${connectorConfig.assistantName}"; up to ${config.maxConcurrentRuns} runs at once`);

  let stopping = false;
  const tick = () => {
    if (stopping) return;
    try { engine.tick(); } catch (e) { log(`tick failed: ${e.message}`); }
    try { extras.tick(); } catch (e) { log(`timers failed: ${e.message}`); }
  };
  const timer = setInterval(tick, TICK_MS);
  let watcher = null;
  try { watcher = fs.watch(paths.queue, () => setImmediate(tick)); } catch { /* the interval covers it */ }
  tick();

  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    log(`stopping (${sig}); waiting for ${engine.running()} run(s)`);
    clearInterval(timer);
    if (watcher) watcher.close();
    const grace = setTimeout(() => process.exit(0), 60000);
    await engine.idle();
    clearTimeout(grace);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`bot-runtime: ${e.message}\n`);
    process.exit(1);
  });
}
