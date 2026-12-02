'use strict';
/**
 * What the daemon runs beside the engine: approvals, routines and follow-ups
 * (phase 3, lib/proactive.cjs). Its hooks go to the engine; its tick runs
 * with the engine's.
 */

const { runtimePaths } = require('./config.cjs');
const { createQueue } = require('./queue.cjs');
const { connector } = require('./connector.cjs');
const { execFile } = require('child_process');
const { createProactive } = require('./proactive.cjs');

/** A notification on this Mac (for what cannot go out over WhatsApp). Never under node --test. */
function macNotify(title, text) {
  if (process.platform !== 'darwin' || process.env.NODE_TEST_CONTEXT) return;
  const q = (s) => `"${String(s).replace(/["\\]/g, '')}"`;
  execFile('osascript', ['-e', `display notification ${q(text)} with title ${q(title)}`], () => {});
}

function createExtras({ root, config, connectorConfig, log = () => {}, now = Date.now, localNotify = macNotify }) {
  const cli = (args) => connector(config.connector.command, args, { cwd: root });
  const proactive = createProactive({ root, config, connectorConfig, now, log, cli, queue: createQueue(runtimePaths(root).queue), localNotify });
  return { hooks: proactive.hooks, tick: () => proactive.tick(), ownerNote: proactive.ownerNote, localNotify };
}

module.exports = { createExtras };
