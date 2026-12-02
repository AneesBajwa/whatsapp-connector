'use strict';
/**
 * Housekeeping, at start and then hourly (config.housekeeping):
 *
 *   - logs: logs/*.log (written by launchd or systemd) and runtime-data/runs.log
 *     over logMaxMB are copied to <name>.1 (older copies shift to .2 ... up to
 *     logKeep) and the live file is truncated in place. Truncating rather than
 *     renaming: launchd keeps the file open (append mode), so writes go on into
 *     the same, now empty, file.
 *   - job folders older than jobsKeepDays (by last change; at least 2, longer
 *     than any run or "Try again" poll) are removed. Before that, the chats they belong to are added to
 *     runtime-data/seen-chats.json, so a sender is never greeted as new again.
 *
 * Best effort: a failure is logged and the runtime goes on.
 */

const fs = require('fs');
const path = require('path');

const DAY = 86400000;

function rotate(file, maxBytes, keep) {
  let size;
  try { size = fs.statSync(file).size; } catch { return false; }
  if (size <= maxBytes) return false;
  for (let i = keep - 1; i >= 1; i--) {
    try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch { /* none */ }
  }
  fs.copyFileSync(file, `${file}.1`);
  fs.chmodSync(`${file}.1`, 0o600);
  fs.truncateSync(file, 0);
  try { fs.rmSync(`${file}.${keep + 1}`, { force: true }); } catch { /* none */ }
  return true;
}

/** The chat part of a job folder name: <stamp>-<chatkey>__<rest>-<tier>. */
const chatOf = (dirName) => { const m = /^\d[^-]*-(.+?)__/.exec(dirName); return m ? m[1] : null; };

function readSeen(file) {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}

/**
 * @param {object} o
 * @param {string} o.root      the connector folder
 * @param {object} o.paths     runtimePaths(root)
 * @param {object} o.settings  config.housekeeping { logMaxMB, logKeep, jobsKeepDays }
 */
function createHousekeeping({ root, paths, settings, log = () => {}, now = Date.now }) {
  const seenFile = path.join(paths.data, 'seen-chats.json');

  function logs() {
    const files = [paths.runs];
    try { for (const f of fs.readdirSync(path.join(root, 'logs'))) if (f.endsWith('.log')) files.push(path.join(root, 'logs', f)); } catch { /* no logs folder */ }
    let n = 0;
    for (const f of files) {
      try { if (rotate(f, settings.logMaxMB * 1024 * 1024, settings.logKeep)) n += 1; } catch (e) { log(`housekeeping: could not rotate ${path.basename(f)}: ${e.message}`); }
    }
    return n;
  }

  function jobs() {
    let names;
    try { names = fs.readdirSync(paths.jobs); } catch { return 0; }
    const cutoff = now() - settings.jobsKeepDays * DAY;
    const old = names.filter((d) => {
      const full = path.join(paths.jobs, d);
      try { return fs.statSync(full).mtimeMs < cutoff; } catch { return false; }
    });
    const seen = new Set(readSeen(seenFile));
    const before = seen.size;
    for (const d of old) { const c = chatOf(d); if (c) seen.add(c); }
    if (seen.size !== before) {
      const tmp = `${seenFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...seen].sort()), { mode: 0o600 });
      fs.renameSync(tmp, seenFile);
    }
    let removed = 0;
    for (const d of old) {
      try { fs.rmSync(path.join(paths.jobs, d), { recursive: true, force: true }); removed += 1; } catch (e) { log(`housekeeping: could not remove job ${d}: ${e.message}`); }
    }
    // Each job's state folder (runtime-data/control/<job>) goes with it; one whose job is gone, once as old.
    const ctlRoot = path.join(paths.data, 'control');
    let ctls = [];
    try { ctls = fs.readdirSync(ctlRoot); } catch { /* none */ }
    for (const d of ctls) {
      const full = path.join(ctlRoot, d);
      let stale = old.includes(d);
      if (!stale && !fs.existsSync(path.join(paths.jobs, d))) { try { stale = fs.statSync(full).mtimeMs < cutoff; } catch { /* gone */ } }
      if (stale) { try { fs.rmSync(full, { recursive: true, force: true }); } catch (e) { log(`housekeeping: could not remove ${d} state: ${e.message}`); } }
    }
    return removed;
  }

  return {
    run() {
      let rotated = 0; let removed = 0;
      try { rotated = logs(); } catch (e) { log(`housekeeping: logs: ${e.message}`); }
      try { removed = jobs(); } catch (e) { log(`housekeeping: jobs: ${e.message}`); }
      if (rotated || removed) log(`housekeeping: rotated ${rotated} log(s), removed ${removed} job folder(s) older than ${settings.jobsKeepDays} days`);
      return { rotated, removed };
    },
    /** Has this chat (key prefix) had a job before, even one since removed? */
    seen: (chatKey) => readSeen(seenFile).includes(chatKey),
  };
}

module.exports = { createHousekeeping, rotate, chatOf };
