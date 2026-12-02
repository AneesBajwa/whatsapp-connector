#!/usr/bin/env node
'use strict';
/**
 * Stands in for the agent-browser CLI in recording tests. Logs each call
 * (argv + session) to $FAKE_AB_LOG. `record start <file>` remembers the file;
 * `record stop` writes a 2-second test video there with ffmpeg.
 */
const fs = require('fs');
const { spawnSync } = require('child_process');
const argv = process.argv.slice(2);
const log = process.env.FAKE_AB_LOG;
if (log) fs.appendFileSync(log, `${JSON.stringify({ argv, session: process.env.AGENT_BROWSER_SESSION })}\n`);
const state = `${log}.rec`;
const i = argv.indexOf('record');
if (i >= 0 && argv[i + 1] === 'start') { fs.writeFileSync(state, argv[i + 2]); process.stdout.write('✓ Recording started\n'); process.exit(0); }
if (i >= 0 && argv[i + 1] === 'stop') {
  if (!fs.existsSync(state)) { process.stderr.write('✗ No recording in progress\n'); process.exit(1); }
  const out = fs.readFileSync(state, 'utf8');
  fs.unlinkSync(state);
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=1600x1000:rate=10', '-c:v', 'libvpx', '-b:v', '200k', out]);
  process.exit(r.status === 0 ? 0 : 1);
}
process.exit(0);
