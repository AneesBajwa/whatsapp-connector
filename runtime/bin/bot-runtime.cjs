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


const TICK_MS = 1000;
const KEEP_MS = 30000;
const CHROME_NOTE_MS = 10 * 60000;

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
      : { enabled: true, mode: config.browser.mode, who: config.browser.who};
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
    process.stdout.write(`The bot's Chrome is open (profile ${config.browser.chrome.userDataDir}, port ${config.browser.chrome.port}). Sign in to the sites it should use, in that window. While the runtime runs it keeps this Chrome open with one tab, and closes tabs left unchanged for ${config.browser.chrome.staleTabMinutes} minutes.\n`);
    return;
  }
  const paths = runtimePaths(root);
  ensureDir(paths.queue);
  const extras = createExtras({ root, config, connectorConfig, log });
  let liveView = null;
  if (chrome && config.liveView.enabled) {
    const { createLiveView } = require('../lib/liveview.cjs');
    liveView = createLiveView({ settings: { ...config.liveView, who: connectorConfig.assistantName }, chromePort: config.browser.chrome.port, log });
    const r = await liveView.start();
    log(r.ok ? `live view: ${r.url} (tailnet only)` : `live view off: ${r.why}`);
  }
  let remote = null;
  if (config.remoteControl.enabled) {
    const { createRemote } = require('../lib/remote.cjs');
    remote = createRemote({ settings: config.remoteControl, log });
    log(`remote control: repos ${Object.keys(config.remoteControl.repos).join(', ') || '(none listed)'}`);
  }
  const engine = createEngine({ root, config, connectorConfig, log, hooks: extras.hooks, chrome, liveView, remote });
  let keepTimer = null;
  if (chrome) {
    chrome.sweepSessions().then((s) => { if (s.length) log(`chrome: ended ${s.length} leftover session(s)`); }).catch((e) => log(`chrome sweep: ${e.message}`));
    if (config.browser.chrome.keepOpen) {
      // The browser is always there: started now, restarted if it is quit or crashes, one tab kept open, stale tabs closed.
      let keeping = false;
      let lastWhy = null;
      let downSince = null;
      let noted = false;
      const keep = async () => {
        if (keeping) return;
        keeping = true;
        try {
          const r = await chrome.keep({ busy: engine.browserBusy(), staleMs: config.browser.chrome.staleTabMinutes * 60000 });
          if (!r.ok && r.why !== lastWhy) log(`chrome keeper: ${r.why}`);
          lastWhy = r.ok ? null : r.why;
          // Down for 10 minutes: the principal hears about it once (and once more when it is back).
          if (!r.ok) {
            if (!downSince) downSince = Date.now();
            if (!noted && Date.now() - downSince >= CHROME_NOTE_MS) {
              noted = true;
              extras.ownerNote(`The bot's browser has not been able to start for 10 minutes (${r.why}). Browsing tasks will say so until it is back.`);
            }
          } else {
            if (noted) extras.ownerNote('The bot\'s browser is working again.');
            downSince = null;
            noted = false;
          }
          if (r.closed.length) log(`chrome keeper: closed ${r.closed.length} stale tab(s)`);
        } catch (e) { log(`chrome keeper: ${e.message}`); } finally { keeping = false; }
      };
      keep();
      keepTimer = setInterval(keep, KEEP_MS);
    }
  }
  // Keep the Mac from idle-sleeping while the runtime runs (caffeinate ends with this process).
  // A closed lid on battery still sleeps the Mac.
  if (config.keepAwake && process.platform === 'darwin') {
    try {
      const { spawn } = require('child_process');
      spawn('caffeinate', ['-is', '-w', String(process.pid)], { stdio: 'ignore', detached: true }).unref();
      log('keep-awake: caffeinate -is while the runtime runs');
    } catch (e) { log(`keep-awake: ${e.message}`); }
  }
  let houseTimer = null;
  if (config.housekeeping.enabled) {
    const { createHousekeeping } = require('../lib/housekeeping.cjs');
    const house = createHousekeeping({ root, paths, settings: config.housekeeping, log });
    house.run();
    houseTimer = setInterval(() => house.run(), 3600000);
  }
  let googleTimer = null;
  if (config.google.enabled) {
    const { createGoogleWatch } = require('../lib/google-watch.cjs');
    const watch = createGoogleWatch({ root, clientFile: config.google.clientFile || paths.googleClient, tokenFile: config.google.tokenFile || paths.googleToken, note: (t) => extras.ownerNote(t), log });
    watch.run();
    googleTimer = setInterval(() => watch.run(), 3600000);
  }
  log(`started (pid ${process.pid}); assistant "${connectorConfig.assistantName}"; up to ${config.maxConcurrentRuns} runs at once`);

  let stopping = false;
  const tick = () => {
    if (stopping) return;
    try { engine.tick(); } catch (e) { log(`tick failed: ${e.message}`); }
    try { extras.tick(); } catch (e) { log(`timers failed: ${e.message}`); }
    if (remote) remote.sweep();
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
    if (keepTimer) clearInterval(keepTimer);
    if (houseTimer) clearInterval(houseTimer);
    if (googleTimer) clearInterval(googleTimer);
    if (liveView) liveView.stop();
    if (remote) remote.stopAll();
    if (watcher) watcher.close();
    // End the runs now (launchd does not wait long): each stays queued and starts over on the next start.
    engine.stopAll();
    const grace = setTimeout(() => process.exit(0), 20000);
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
