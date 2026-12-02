'use strict';
/**
 * Jobs on disk: runtime-data/queue/<key>.json, one per prompt (chat + message
 * id). Created exclusively, so a redelivered request file never queues twice.
 * The daemon is the only writer after that.
 */

const fs = require('fs');
const path = require('path');

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); }

function writeAtomic(file, body) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function createQueue(dir) {
  const fileOf = (key) => path.join(dir, `${key}.json`);

  /** False when the job already exists. */
  function add(job) {
    ensureDir(dir);
    try {
      fs.writeFileSync(fileOf(job.key), JSON.stringify(job, null, 2), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  }

  function list() {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try { out.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* half-written: next tick */ }
    }
    return out.sort((a, b) => a.receivedAt - b.receivedAt || (a.key < b.key ? -1 : 1));
  }

  const save = (job) => { ensureDir(dir); writeAtomic(fileOf(job.key), JSON.stringify(job, null, 2)); };
  const remove = (key) => { try { fs.unlinkSync(fileOf(key)); } catch { /* gone */ } };

  return { add, list, save, remove };
}

module.exports = { createQueue, writeAtomic, ensureDir };
