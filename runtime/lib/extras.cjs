'use strict';
/**
 * What the daemon runs beside the engine: approvals, routines and follow-ups
 * (phase 3, lib/proactive.cjs). Its hooks go to the engine; its tick runs
 * with the engine's.
 */

const { runtimePaths } = require('./config.cjs');
const { createQueue } = require('./queue.cjs');
const { connector } = require('./connector.cjs');
const { createProactive } = require('./proactive.cjs');

function createExtras({ root, config, connectorConfig, log = () => {}, now = Date.now }) {
  const cli = (args) => connector(config.connector.command, args, { cwd: root });
  const proactive = createProactive({ root, config, connectorConfig, now, log, cli, queue: createQueue(runtimePaths(root).queue) });
  return { hooks: proactive.hooks, tick: () => proactive.tick() };
}

module.exports = { createExtras };
