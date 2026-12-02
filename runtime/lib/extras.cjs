'use strict';
/**
 * What the engine calls out to beyond a plain run: transcription (phase 6),
 * the browser's environment (phase 5), and the timers and loops of phase 3.
 * Each piece is filled in by its own phase; until then these are no-ops.
 */

function createExtras() {
  return { hooks: {}, tick() {} };
}

module.exports = { createExtras };
