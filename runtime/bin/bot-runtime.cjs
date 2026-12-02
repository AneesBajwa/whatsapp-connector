#!/usr/bin/env node
'use strict';
/**
 * The bot runtime daemon: answers bot-mode prompts with Claude Code.
 *
 *   node runtime/bin/bot-runtime.cjs            run until stopped (launchd keeps it up)
 *   node runtime/bin/bot-runtime.cjs --check    load and check the configs, then exit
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

const TICK_MS = 1000;

function main() {
  const root = process.env.BOT_ROOT || path.resolve(__dirname, '..', '..');
  const log = (m) => process.stdout.write(`[bot-runtime ${new Date().toISOString()}] ${m}\n`);
  const connectorConfig = loadConfig(root, { log });
  const config = loadRuntimeConfig(root, connectorConfig);
  if (process.argv.includes('--check')) {
    process.stdout.write(`${JSON.stringify({ ok: true, mode: connectorConfig.mode, assistantName: connectorConfig.assistantName, models: config.claude.models, maxConcurrentRuns: config.maxConcurrentRuns })}\n`);
    return;
  }
  const paths = runtimePaths(root);
  ensureDir(paths.queue);
  const extras = createExtras({ root, config, connectorConfig, log });
  const engine = createEngine({ root, config, connectorConfig, log, hooks: extras.hooks });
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
  try { main(); } catch (e) {
    process.stderr.write(`bot-runtime: ${e.message}\n`);
    process.exit(1);
  }
}
