'use strict';
/**
 * job.json is written by the runtime and read by bot-tool, but it sits in the
 * job folder, where the run itself can Write and Edit. So the runtime signs
 * it: job.sig is an HMAC of job.json's exact bytes with a key made per run
 * and handed only to the run's environment (BOT_JOB_KEY). The run cannot read
 * its environment (its only shell command is bot-tool), so it cannot re-sign
 * a changed job.json, and bot-tool refuses one that does not match.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const mac = (key, body) => crypto.createHmac('sha256', String(key)).update(body).digest('hex');
const newKey = () => crypto.randomBytes(32).toString('hex');

function writeJob(dir, job, key) {
  const body = JSON.stringify(job, null, 2);
  for (const [name, data] of [['job.json', body], ['job.sig', mac(key, body)]]) {
    const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, name));
  }
}

/** The job, if job.json is exactly what the runtime signed; else throws. */
function readJob(dir, key) {
  if (!key) throw new Error('bot-tool: no job key (BOT_JOB_KEY is not set by the runtime)');
  const body = fs.readFileSync(path.join(dir, 'job.json'), 'utf8');
  let sig = '';
  try { sig = fs.readFileSync(path.join(dir, 'job.sig'), 'utf8').trim(); } catch { /* missing */ }
  const want = mac(key, body);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) {
    throw new Error('bot-tool: job.json was changed after the runtime wrote it; refusing. Do not edit job.json or job.sig.');
  }
  return JSON.parse(body);
}

module.exports = { writeJob, readJob, newKey };
