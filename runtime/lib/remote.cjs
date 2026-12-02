'use strict';
/**
 * Remote Control hand-off (remoteControl.enabled): a principal asks in their
 * own chat to work on one of the owner's repos; the runtime starts
 * `claude remote-control --spawn session` in that repo and sends the
 * claude.ai/code link, which opens the session in the Claude app. From there
 * it is a real Claude Code session with its own permission prompts.
 *
 * Only repos the owner listed (remoteControl.repos, name -> folder), each
 * trusted once by running `claude` there (without a terminal an untrusted
 * folder exits: probed, 2.1.332). Never bypassPermissions. The runtime tracks
 * each process, stops it after maxHours, and stops them all when it stops.
 */

const fs = require('fs');
const { spawn } = require('child_process');

const LINK = /https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+/;
const strip = (s) => String(s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');

function createRemote({ settings, log = () => {}, now = Date.now }) {
  const sessions = new Map(); // repo name -> { child, url, startedAt }

  function stop(name) {
    const s = sessions.get(name);
    if (!s) return false;
    sessions.delete(name);
    try { s.child.kill('SIGTERM'); } catch { /* gone */ }
    log(`remote control: stopped ${name}`);
    return true;
  }

  /** Start (or reuse) the session for repo `name`. Resolves { ok, url, reused } or { ok: false, why }. */
  function start(name) {
    const dir = settings.repos[name];
    if (!dir) return Promise.resolve({ ok: false, why: `"${name}" is not one of the repos the owner listed` });
    const have = sessions.get(name);
    if (have && have.child.exitCode === null && have.url) return Promise.resolve({ ok: true, url: have.url, reused: true });
    if (!fs.existsSync(dir)) return Promise.resolve({ ok: false, why: `the folder for "${name}" does not exist` });
    if ([...sessions.values()].filter((s) => s.child.exitCode === null).length >= settings.maxSessions) {
      return Promise.resolve({ ok: false, why: `already ${settings.maxSessions} sessions open` });
    }
    const [cmd, ...pre] = settings.command;
    const args = [...pre, 'remote-control', '--name', `whatsapp-${name}`, '--spawn', 'session', '--permission-mode', settings.permissionMode];
    return new Promise((resolve) => {
      let out = '';
      let done = false;
      const child = spawn(cmd, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
      const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } finish({ ok: false, why: 'Remote Control did not give a link within 30 s' }); }, settings.startTimeoutSeconds * 1000);
      const onData = (d) => {
        out = (out + strip(d)).slice(-8000);
        const m = LINK.exec(out);
        if (m && !done) {
          sessions.set(name, { child, url: m[0], startedAt: now() });
          log(`remote control: ${name} up (pid ${child.pid})`);
          finish({ ok: true, url: m[0], reused: false });
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (e) => finish({ ok: false, why: `could not start Remote Control: ${e.message}` }));
      child.on('exit', (code) => {
        const s = sessions.get(name);
        if (s && s.child === child) sessions.delete(name);
        const why = /Workspace not trusted/.test(out) ? `the folder for "${name}" is not trusted yet: the owner runs \`claude\` there once and accepts`
          : (strip(out).trim().split('\n').pop() || `exit ${code}`).slice(0, 200);
        finish({ ok: false, why });
      });
    });
  }

  /** Stop sessions older than maxHours. */
  function sweep() {
    for (const [name, s] of sessions) if (now() - s.startedAt >= settings.maxHours * 3600000) stop(name);
  }

  return { start, stop, sweep, stopAll: () => { for (const n of [...sessions.keys()]) stop(n); }, list: () => [...sessions].map(([n, s]) => ({ name: n, url: s.url, pid: s.child.pid })) };
}

module.exports = { createRemote, LINK };
