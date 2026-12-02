#!/usr/bin/env node
'use strict';
/**
 * The browser a bot run gets: an MCP proxy in front of agent-browser's MCP
 * server (`agent-browser mcp`). agent-browser's tools accept launcher
 * arguments (extraArgs: --executable-path, --profile, ...), other sessions,
 * file:// URLs and screenshot paths anywhere on disk, and Claude Code's
 * permission rules can only allow or deny a whole tool, not its arguments.
 * So this proxy, started by Claude Code as the "browser" MCP server:
 *
 *   - lists only the tools in ALLOW, each with only its allowed arguments;
 *   - refuses any other tool, and any call with an argument not on its list;
 *   - lets a URL through only when it is public http(s) (or about:blank): not
 *     localhost, private/link-local addresses or bare LAN names. Pages can
 *     still link or redirect anywhere; this only screens addresses it is given;
 *   - writes screenshots only inside the job folder (BOT_JOB_DIR);
 *   - chrome mode: withholds any result once the tab has gone to this machine
 *     or the local network (see createProxy);
 *   - chrome mode with BOT_PROGRESS_SHOTS: a screenshot of each new page (and
 *     of the same page after an action, every so often) into <job>/shots/,
 *     listed in <job>/progress.jsonl for the runtime to send to the chat.
 *
 * Chrome mode (BOT_BROWSER_CDP_PORT set): the browser is the bot's real,
 * signed-in Chrome. Every call goes out with `--cdp <port> --pin-tab`, so the
 * run works in a tab of its own and never in the owner's tabs; the tab tools
 * (new/list/switch/close) and click's newTab are not offered; and every tab id
 * a result names is recorded in <job>/browser-targets.json, so the runtime
 * can close the run's tabs afterwards.
 *
 * Environment (set by the runtime in the job's mcp.json):
 *   BOT_BROWSER_COMMAND  JSON argv of the real server, e.g. ["agent-browser","mcp"]
 *   BOT_JOB_DIR          the job folder
 *   BOT_BROWSER_CDP_PORT chrome mode: the bot's Chrome debugging port
 *   BOT_PROGRESS_SHOTS   chrome mode: JSON { everyMs, max, minGapMs } for the page screenshots
 *   AGENT_BROWSER_*      passed on to agent-browser (profile dir, session name)
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const COMMON = ['timeoutMs'];
const ALLOW = {
  agent_browser_open: ['url'],
  agent_browser_read: ['url', 'filter', 'outline', 'raw', 'readTimeoutMs'],
  agent_browser_snapshot: ['compact', 'delta', 'depth', 'full', 'includeUrls', 'interactive', 'selector'],
  agent_browser_click: ['selector', 'newTab'],
  agent_browser_fill: ['selector', 'text'],
  agent_browser_type: ['selector', 'text', 'clear', 'delayMs'],
  agent_browser_press: ['key'],
  agent_browser_check: ['selector'],
  agent_browser_uncheck: ['selector'],
  agent_browser_select: ['selector', 'values'],
  agent_browser_scroll: ['amount', 'direction', 'selector'],
  agent_browser_wait_ms: ['ms'],
  agent_browser_wait_for_selector: ['selector', 'waitTimeoutMs'],
  agent_browser_wait_for_text: ['text', 'waitTimeoutMs'],
  agent_browser_wait_for_load: ['state', 'waitTimeoutMs'],
  agent_browser_screenshot: ['path', 'fullPage', 'selector', 'format', 'quality', 'annotate'],
  agent_browser_get_text: ['selector'],
  agent_browser_get_url: [],
  agent_browser_get_title: [],
  agent_browser_close: [],
  agent_browser_back: [],
  agent_browser_forward: [],
  agent_browser_reload: [],
  agent_browser_tab_new: ['url'],
  agent_browser_tab_list: [],
  agent_browser_tab_switch: ['tab'],
  agent_browser_tab_close: ['tab'],
};

// Chrome mode: the run stays on its own tab (tab_list would also show the owner's tab titles).
const CHROME_HIDDEN = new Set(['agent_browser_tab_new', 'agent_browser_tab_list', 'agent_browser_tab_switch', 'agent_browser_tab_close']);
const CHROME_HIDDEN_ARGS = { agent_browser_click: ['newTab'] };

const offered = (name, opts = {}) => Object.prototype.hasOwnProperty.call(ALLOW, name) && !(opts.cdpPort && CHROME_HIDDEN.has(name));
const allowedArgs = (name, opts = {}) => {
  const hide = opts.cdpPort ? CHROME_HIDDEN_ARGS[name] || [] : [];
  return new Set([...(ALLOW[name] || []), ...COMMON].filter((a) => !hide.includes(a)));
};

/** This machine and the local network: routers, NAS boxes, dev servers, cloud metadata. Never for a bot run. */
function isLocalHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
  if (!h.includes('.') && !h.includes(':')) return true; // a bare name resolves on the LAN
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(':')) return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^::ffff:/.test(h);
  return false;
}

function okUrl(u) {
  if (u === 'about:blank') return true;
  if (typeof u !== 'string' || !/^https?:\/\/[^\s]+$/i.test(u)) return false;
  let url;
  try { url = new URL(u); } catch { return false; }
  return !url.username && !url.password && !isLocalHost(url.hostname);
}

/** null when the call may go through (args may be rewritten), else the reason it may not. */
function checkCall(params, jobDir, counter, opts = {}) {
  const name = params && params.name;
  if (!offered(name, opts)) return `the tool ${name} is not available here`;
  const args = params.arguments || {};
  if (typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  const allowed = allowedArgs(name, opts);
  for (const k of Object.keys(args)) if (!allowed.has(k)) return `the argument "${k}" is not allowed here`;
  if ('url' in args && !okUrl(args.url)) return 'only http(s) web addresses on the public internet can be opened (not this machine or the local network)';
  if (name === 'agent_browser_screenshot') {
    const ext = args.format === 'jpeg' ? 'jpg' : 'png';
    const want = typeof args.path === 'string' && args.path ? args.path : `screenshot-${++counter.n}.${ext}`;
    const p = path.resolve(jobDir, want);
    if (!p.startsWith(jobDir + path.sep)) return 'screenshots can only be saved in your working folder';
    params.arguments = { ...args, path: p };
  }
  // Chrome mode: attach to the bot's Chrome, in the run's own tab. Added after
  // the check, so a model-supplied extraArgs is still refused above.
  if (opts.cdpPort) params.arguments = { ...params.arguments, extraArgs: ['--cdp', String(opts.cdpPort), '--pin-tab'] };
  return null;
}

/** Tab ids named in a tool result (chrome mode records them for the cleanup). */
function targetIds(result) {
  const ids = [];
  const d = result && result.structuredContent && result.structuredContent.response && result.structuredContent.response.data;
  if (d && typeof d.targetId === 'string') ids.push(d.targetId);
  return ids;
}

function recordTargets(jobDir, ids) {
  if (!ids.length) return;
  const file = path.join(process.env.BOT_CONTROL_DIR || jobDir, 'browser-targets.json');
  let known = [];
  try { known = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first */ }
  const all = [...new Set([...known, ...ids])];
  if (all.length !== known.length) fs.writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
}

function filterTools(result, opts = {}) {
  const tools = (result.tools || []).filter((t) => offered(t.name, opts)).map((t) => {
    const keep = allowedArgs(t.name, opts);
    const schema = { ...(t.inputSchema || { type: 'object' }) };
    schema.properties = Object.fromEntries(Object.entries(schema.properties || {}).filter(([k]) => keep.has(k)));
    if (Array.isArray(schema.required)) schema.required = schema.required.filter((k) => keep.has(k));
    schema.additionalProperties = false;
    return { ...t, inputSchema: schema };
  });
  return { ...result, tools };
}

function lineReader(stream, onLine) {
  let buf = '';
  stream.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  });
}

/** The page URL a tool result names (structuredContent.response.data.url), or null. */
function pageUrl(result) {
  const d = result && result.structuredContent && result.structuredContent.response && result.structuredContent.response.data;
  return d && typeof d.url === 'string' ? d.url : null;
}

// Calls that change what the page shows without (always) changing its address.
const ACTION_TOOLS = new Set(['agent_browser_click', 'agent_browser_fill', 'agent_browser_type', 'agent_browser_press', 'agent_browser_select',
  'agent_browser_check', 'agent_browser_uncheck', 'agent_browser_scroll', 'agent_browser_back', 'agent_browser_forward', 'agent_browser_reload']);

/**
 * When to screenshot (shots: { everyMs, max, minGapMs }): every page whose
 * address (without #fragment) differs from the last one shot, however soon;
 * the same page again after an action once everyMs (and minGapMs) have
 * passed; never more than max.
 */
function createShotPolicy(shots, clock = Date.now) {
  let count = 0; let lastAt = -Infinity; let lastKey = null;
  return {
    want(tool, url) {
      if (!shots || !/^https?:/i.test(url || '') || tool === 'agent_browser_close' || tool === 'agent_browser_screenshot') return false;
      const t = clock();
      if (count >= shots.max) return false;
      if (url.split('#')[0] !== lastKey) return true;
      return ACTION_TOOLS.has(tool) && t - lastAt >= Math.max(shots.everyMs, shots.minGapMs);
    },
    took(url) { count += 1; lastAt = clock(); lastKey = String(url || '').split('#')[0]; },
    count: () => count,
  };
}

function noteShot(jobDir, file, url) {
  fs.appendFileSync(path.join(process.env.BOT_CONTROL_DIR || jobDir, 'progress.jsonl'), `${JSON.stringify({ type: 'shot', file: path.relative(jobDir, file), url, at: new Date().toISOString() })}\n`, { mode: 0o600 });
}

/** True for a page the bot may not read: one served by this machine or the local network. */
function isLocalPage(u) {
  try { const url = new URL(u); return /^https?:$/.test(url.protocol) && isLocalHost(url.hostname); } catch { return false; }
}

/**
 * The message routing, without the processes: lines from Claude Code
 * (fromClient) and from agent-browser (fromServer).
 *
 * Chrome mode adds a guard: a page can send the signed-in tab to this
 * machine itself (a script or a redirect to http://127.0.0.1:<debug port>/json/list
 * shows the owner's tab titles and addresses; probed on Chrome 158). So after
 * every tool call the proxy asks agent-browser for the tab's URL before the
 * result goes back; when it is on this machine or the local network, the
 * result is withheld, the tab is sent to about:blank, and the run is told why.
 */
function createProxy({ jobDir, opts = {}, toClient, toServer, clock = Date.now }) {
  const listIds = new Set();
  const callIds = new Map(); // id -> { name, path } of a call the server is working on
  const held = new Map(); // internal get_url id -> the held server response
  const shooting = new Map(); // internal screenshot id -> { orig, url, file }
  const counter = { n: 0 };
  const policy = opts.cdpPort && opts.shots ? createShotPolicy(opts.shots, clock) : null;
  let shotN = 0;
  let internal = 0;
  const extra = () => ['--cdp', String(opts.cdpPort), '--pin-tab'];

  function fromClient(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (Array.isArray(msg)) { toClient({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batches are not supported' } }); return; }
    if (msg.method === 'tools/list') listIds.add(msg.id);
    if (msg.method === 'tools/call') {
      // The job has read the owner's mail or calendar (the runtime's flag): no more browsing in it.
      const ctl = process.env.BOT_CONTROL_DIR;
      const why = ctl && fs.existsSync(path.join(ctl, 'mail.json'))
        ? 'this task has read the owner\'s mail or calendar, so the browser is off for the rest of it. Answer with what you have, and say that a new message can use the browser'
        : checkCall(msg.params, jobDir, counter, opts);
      if (why) {
        toClient({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `Refused: ${why}.` }], isError: true } });
        return;
      }
      callIds.set(msg.id, { name: msg.params.name, path: msg.params.arguments && msg.params.arguments.path });
    }
    toServer(msg);
  }

  /** Pass a held result on, after a screenshot of the page when the policy wants one. */
  function release(orig, url) {
    if (policy && url && policy.want(orig.tool, url)) {
      const file = path.join(jobDir, 'shots', `shot-${++shotN}.jpg`);
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* the call reports it */ }
      const id = `__bot_shot_${++internal}`;
      shooting.set(id, { orig, url, file });
      toServer({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'agent_browser_screenshot', arguments: { path: file, format: 'jpeg', quality: 60, extraArgs: extra() } } });
      return;
    }
    // The model's own screenshot of a page counts as one (and goes to the chat too).
    if (policy && url && orig.tool === 'agent_browser_screenshot' && orig.shotPath && !orig.msg.result.isError && fs.existsSync(orig.shotPath)) {
      policy.took(url);
      try { noteShot(jobDir, orig.shotPath, url); } catch { /* best effort */ }
    }
    toClient(orig.msg);
  }

  function fromServer(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (typeof msg.id === 'string' && msg.id.startsWith('__bot_blank_')) return; // our own about:blank
    if (typeof msg.id === 'string' && shooting.has(msg.id)) {
      const s = shooting.get(msg.id);
      shooting.delete(msg.id);
      if (msg.result && !msg.result.isError && fs.existsSync(s.file)) {
        policy.took(s.url);
        try { noteShot(jobDir, s.file, s.url); } catch { /* best effort */ }
      }
      toClient(s.orig.msg);
      return;
    }
    if (typeof msg.id === 'string' && held.has(msg.id)) {
      const h = held.get(msg.id);
      const orig = h.msg;
      held.delete(msg.id);
      const url = pageUrl(msg.result) || pageUrl(orig.result);
      if (url && isLocalPage(url)) {
        toServer({ jsonrpc: '2.0', id: `__bot_blank_${++internal}`, method: 'tools/call', params: { name: 'agent_browser_open', arguments: { url: 'about:blank', extraArgs: extra() } } });
        let host = url;
        try { host = new URL(url).host; } catch { /* keep */ }
        toClient({ jsonrpc: '2.0', id: orig.id, result: { content: [{ type: 'text', text: `Refused: the page went to ${host}, an address on this machine or the local network, which you may not read. The tab was cleared; do not go back there.` }], isError: true } });
        return;
      }
      release(h, url);
      return;
    }
    if (listIds.has(msg.id) && msg.result) {
      listIds.delete(msg.id);
      msg.result = filterTools(msg.result, opts);
      toClient(msg);
      return;
    }
    if (callIds.has(msg.id)) {
      const call = callIds.get(msg.id);
      callIds.delete(msg.id);
      if (opts.cdpPort && msg.result) {
        try { recordTargets(jobDir, targetIds(msg.result)); } catch { /* best effort */ }
        const id = `__bot_url_${++internal}`;
        held.set(id, { msg, tool: call.name, shotPath: call.path });
        toServer({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'agent_browser_get_url', arguments: { extraArgs: extra() } } });
        return;
      }
    }
    toClient(msg);
  }

  return { fromClient, fromServer };
}

function main() {
  const jobDir = fs.realpathSync(process.env.BOT_JOB_DIR || '');
  const command = JSON.parse(process.env.BOT_BROWSER_COMMAND || '["agent-browser","mcp"]');
  let shots = null;
  try { shots = process.env.BOT_PROGRESS_SHOTS ? JSON.parse(process.env.BOT_PROGRESS_SHOTS) : null; } catch { /* no shots */ }
  const opts = { cdpPort: process.env.BOT_BROWSER_CDP_PORT ? Number(process.env.BOT_BROWSER_CDP_PORT) : null, shots };
  const env = { ...process.env };
  delete env.BOT_BROWSER_COMMAND;
  delete env.BOT_BROWSER_CDP_PORT;
  delete env.BOT_PROGRESS_SHOTS;
  const server = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'inherit'], env });
  const proxy = createProxy({
    jobDir, opts,
    toClient: (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`),
    toServer: (msg) => server.stdin.write(`${JSON.stringify(msg)}\n`),
  });
  lineReader(process.stdin, proxy.fromClient);
  lineReader(server.stdout, proxy.fromServer);
  process.stdin.on('end', () => server.stdin.end());
  server.on('exit', (code) => process.exit(code === null ? 1 : code));
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.kill(sig));
}

if (require.main === module) main();

module.exports = { checkCall, filterTools, isLocalHost, okUrl, targetIds, pageUrl, isLocalPage, createProxy, createShotPolicy, ALLOW, CHROME_HIDDEN };
