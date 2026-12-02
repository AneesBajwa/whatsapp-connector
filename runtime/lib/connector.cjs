'use strict';
/**
 * Runs the connector CLI (bin/whatsapp-cli.cjs, or the command in
 * runtime-config.json) and returns its exit code, its last JSON line and its
 * stderr. No shell: arguments are passed as-is.
 */

const { spawn, spawnSync } = require('child_process');

function lastJson(out) {
  const lines = String(out || '').trim().split('\n').reverse();
  for (const l of lines) { try { return JSON.parse(l); } catch { /* not JSON */ } }
  return null;
}

function connectorSync(command, args, { cwd, env, timeoutMs = 120000 } = {}) {
  const r = spawnSync(command[0], [...command.slice(1), ...args], { cwd, env: env || process.env, encoding: 'utf8', timeout: timeoutMs });
  return { code: r.status === null ? 1 : r.status, json: lastJson(r.stdout), stdout: r.stdout || '', stderr: (r.stderr || '') + (r.error ? String(r.error.message) : '') };
}

function connector(command, args, { cwd, env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    let stdout = ''; let stderr = '';
    let child;
    try {
      child = spawn(command[0], [...command.slice(1), ...args], { cwd, env: env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { resolve({ code: 1, json: null, stdout: '', stderr: e.message }); return; }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { stderr += e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? 1 : code, json: lastJson(stdout), stdout, stderr });
    });
  });
}

module.exports = { connector, connectorSync, lastJson };
