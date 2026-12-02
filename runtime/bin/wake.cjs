#!/usr/bin/env node
'use strict';
/**
 * The connector's delivery command for request files (delivery.commands.request):
 *
 *   "request": ["<node>", "<root>/runtime/bin/wake.cjs", "{file}", "{kind}"]
 *
 * It only hands the file over and exits: a prompt becomes a job in
 * runtime-data/queue/ (once, however often it is delivered); lifecycle
 * events, alerts and watch requests are logged with no model call. The
 * daemon (runtime/bin/bot-runtime.cjs) does the rest.
 */

const fs = require('fs');
const path = require('path');
const { runtimePaths } = require('../lib/config.cjs');
const { createQueue, ensureDir } = require('../lib/queue.cjs');
const { readRequest, jobKey } = require('../lib/request.cjs');

function wake({ root, file, kind, now = Date.now() }) {
  const paths = runtimePaths(root);
  ensureDir(paths.data);
  const name = path.basename(file || '');
  if (!file || !fs.existsSync(file)) return { ok: false, error: `wake: no such file: ${file}` };
  if (kind !== 'question') {
    fs.appendFileSync(paths.events, `${JSON.stringify({ at: new Date(now).toISOString(), kind, file: name })}\n`, { mode: 0o600 });
    return { ok: true, queued: false, logged: kind };
  }
  const r = readRequest(file);
  if (!r.chat || !r.id) return { ok: false, error: `wake: ${name} has no chat or message id` };
  const job = {
    key: jobKey(r.chat, r.id), chat: r.chat, promptId: r.id, requestFile: path.resolve(file),
    receivedAt: now, tier: null, hops: 0, attempts: 0, kind: 'prompt',
  };
  const queued = createQueue(paths.queue).add(job);
  return { ok: true, queued, key: job.key };
}

if (require.main === module) {
  const [file, kind] = process.argv.slice(2);
  const root = process.env.BOT_ROOT || path.resolve(__dirname, '..', '..');
  const result = wake({ root, file, kind: kind || process.env.WA_DELIVERY_KIND || 'question' });
  if (!result.ok) { process.stderr.write(`${result.error}\n`); process.exit(1); }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

module.exports = { wake };
