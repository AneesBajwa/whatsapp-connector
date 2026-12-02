#!/usr/bin/env node
'use strict';
/**
 * The owner's Gmail and Google Calendar for a bot run, read-only: a small MCP
 * server (stdio, newline-delimited JSON-RPC 2.0) with four tools:
 * search_mail, read_mail, list_events, list_calendars.
 *
 * Safety rules:
 *   - read-only: only GET requests to the Gmail and Calendar read endpoints;
 *     nothing is sent, changed or deleted, and attachments are listed by name
 *     and size but never downloaded;
 *   - the OAuth client and refresh token come from files named by the runtime
 *     (never by the model), and the access token lives only in memory;
 *   - stdout carries protocol messages only; stderr gets short diagnostics
 *     (tool name, HTTP status), never tokens, mail or calendar content.
 *
 * Environment (set by the runtime):
 *   GOOGLE_CLIENT_FILE  the OAuth client JSON for a "Desktop app" ({ installed: { client_id, client_secret } })
 *   GOOGLE_TOKEN_FILE   written by google-auth.cjs ({ refresh_token, scope, obtained_at })
 *   GOOGLE_API_BASE     tests only (default https://www.googleapis.com)
 *   GOOGLE_TOKEN_URL    tests only (default https://oauth2.googleapis.com/token)
 *
 * One-time setup: node runtime/bin/google-auth.cjs --client <client.json> --token <token.json>
 */

const fs = require('fs');

const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/calendar.readonly'];
const SETUP_HINT = 'run node runtime/bin/google-auth.cjs --client <client.json> --token <token.json> on the Mac';
const BODY_MAX = 20000;
const DESCRIPTION_MAX = 2000;
const ATTENDEES_MAX = 20;
const TIMEOUT_MS = 30000;

const apiBase = () => (process.env.GOOGLE_API_BASE || 'https://www.googleapis.com').replace(/\/+$/, '');
const tokenUrl = () => process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const log = (m) => process.stderr.write(`google-mcp: ${m}\n`);

/** An error whose message is safe to show the model (no token, no request body). */
class ToolError extends Error {}

// ---------- credentials ----------

/** { client_id, client_secret } from a Google OAuth client file, or throws a ToolError saying why not. */
function loadClient(file) {
  if (!file) throw new ToolError('GOOGLE_CLIENT_FILE is not set');
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new ToolError('the OAuth client file cannot be read as JSON'); }
  const c = (j && (j.installed || j.web)) || j;
  if (!c || typeof c.client_id !== 'string' || !c.client_id) throw new ToolError('the OAuth client file has no client_id (expected the "Desktop app" JSON from Google Cloud)');
  return { client_id: c.client_id, client_secret: typeof c.client_secret === 'string' ? c.client_secret : '' };
}

/** { refresh_token, scope } from the token file, or throws a ToolError saying why not. */
function loadToken(file) {
  if (!file) throw new ToolError('GOOGLE_TOKEN_FILE is not set');
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new ToolError('the token file is missing or not JSON'); }
  if (!j || typeof j.refresh_token !== 'string' || !j.refresh_token) throw new ToolError('the token file has no refresh_token');
  return { refresh_token: j.refresh_token, scope: typeof j.scope === 'string' ? j.scope : '' };
}

/** Google's error message from a JSON error body, without anything else from the body. */
function googleMessage(body) {
  if (!body || typeof body !== 'object') return '';
  const e = body.error;
  if (e && typeof e === 'object' && typeof e.message === 'string') return e.message;
  if (typeof body.error_description === 'string') return `${typeof e === 'string' ? `${e}: ` : ''}${body.error_description}`;
  if (typeof e === 'string') return e;
  return '';
}

async function readJson(res) {
  try { return await res.json(); } catch { return null; }
}

/** POST to the token endpoint; returns the parsed JSON or throws a ToolError with Google's message. */
async function postToken(form) {
  let res;
  try {
    res = await fetch(tokenUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new ToolError(`could not reach Google's token endpoint (${e && e.name === 'TimeoutError' ? 'timed out' : 'network error'})`);
  }
  const body = await readJson(res);
  if (!res.ok || !body || typeof body.access_token !== 'string') {
    const msg = googleMessage(body) || 'no access token in the reply';
    throw new ToolError(`Google refused the token request (${res.status}): ${msg}${res.status === 400 || res.status === 401 ? `. If the access was revoked or expired, ${SETUP_HINT} again` : ''}`);
  }
  return body;
}

/** An access-token source: refreshes with the refresh token, caches until ~60 s before expiry, one refresh at a time. */
function createAuth({ clientFile, tokenFile, now = Date.now }) {
  let cached = null; // { token, until }
  let inflight = null;
  async function refresh() {
    let client; let saved;
    try {
      client = loadClient(clientFile);
      saved = loadToken(tokenFile);
    } catch (e) {
      throw new ToolError(`Google is not set up: ${SETUP_HINT} (${e.message})`);
    }
    const body = await postToken({ grant_type: 'refresh_token', refresh_token: saved.refresh_token, client_id: client.client_id, client_secret: client.client_secret });
    const life = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
    cached = { token: body.access_token, until: now() + (life - 60) * 1000 };
    return cached.token;
  }
  return {
    async token() {
      if (cached && now() < cached.until) return cached.token;
      if (!inflight) inflight = refresh().finally(() => { inflight = null; });
      return inflight;
    },
    drop() { cached = null; },
  };
}

// ---------- the one way out: GET ----------

/**
 * GET a read endpoint (path under the API base, already encoded) with query
 * params. A 401 on a cached token drops it and tries once more with a fresh one.
 */
async function apiGet(auth, path, params = {}) {
  const url = new URL(apiBase() + path);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(one));
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await auth.token();
    let res;
    try {
      res = await fetch(url, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new ToolError(`could not reach Google (${e && e.name === 'TimeoutError' ? 'timed out' : 'network error'})`);
    }
    if (res.status === 401 && attempt === 0) { auth.drop(); continue; }
    const body = await readJson(res);
    if (!res.ok) {
      const err = new ToolError(`Google API error ${res.status}: ${googleMessage(body) || res.statusText || 'request failed'}`);
      err.status = res.status;
      throw err;
    }
    return body || {};
  }
  throw new ToolError('Google API error 401: the access token was refused twice');
}

// ---------- input checks ----------

function checkArgs(args, allowed) {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new ToolError('arguments must be an object');
  for (const k of Object.keys(args)) if (!allowed.includes(k)) throw new ToolError(`unknown argument "${k}" (allowed: ${allowed.join(', ') || 'none'})`);
  return args;
}

function intArg(args, name, min, max, def) {
  if (args[name] === undefined) return def;
  const v = args[name];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new ToolError(`${name} must be a whole number from ${min} to ${max}`);
  return v;
}

function strArg(args, name, { required = false, max = 2000 } = {}) {
  const v = args[name];
  if (v === undefined) { if (required) throw new ToolError(`${name} is required`); return undefined; }
  if (typeof v !== 'string' || (required && !v.trim())) throw new ToolError(`${name} must be a${required ? ' non-empty' : ''} string`);
  if (v.length > max) throw new ToolError(`${name} is too long (max ${max} characters)`);
  return v;
}

function timeArg(args, name) {
  const v = strArg(args, name, { max: 64 });
  if (v === undefined) return undefined;
  const ms = /^\d{4}-\d{2}-\d{2}/.test(v) ? Date.parse(v) : NaN;
  if (Number.isNaN(ms)) throw new ToolError(`${name} must be an ISO date-time, e.g. 2026-12-02T09:00:00-05:00`);
  return ms;
}

// ---------- mail text ----------

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·', zwnj: '', zwj: '' };

/** HTML entities to text; &amp; last so "&amp;lt;" stays "&lt;". */
function decodeEntities(s) {
  return s
    .replace(/&#(\d+);?/g, (m, d) => { const n = Number(d); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; })
    .replace(/&#x([0-9a-f]+);?/gi, (m, h) => { const n = parseInt(h, 16); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; })
    .replace(/&([a-z]+);/gi, (m, name) => (Object.prototype.hasOwnProperty.call(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : m))
    .replace(/&amp;/gi, '&');
}

/** Readable text from an HTML body: drop head/style/script, line breaks for blocks, strip tags, then decode entities. */
function htmlToText(html) {
  const s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|tr|h[1-6]|table|blockquote|ul|ol|section|article)\s*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<[^>]*>/g, '');
  return tidy(decodeEntities(s));
}

function tidy(s) {
  return s.replace(/\r\n?/g, '\n').replace(/[ \t ]+\n/g, '\n').replace(/[ \t ]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function header(headers, name) {
  const h = (headers || []).find((x) => x && typeof x.name === 'string' && x.name.toLowerCase() === name.toLowerCase());
  return h ? String(h.value || '') : '';
}

/** base64url part data to text, honouring the part's charset when Node knows it. */
function decodePart(part) {
  const data = part && part.body && part.body.data;
  if (typeof data !== 'string' || !data) return '';
  const buf = Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const m = /charset\s*=\s*"?([^";\s]+)/i.exec(header(part.headers, 'Content-Type'));
  let dec;
  try { dec = new TextDecoder(m ? m[1] : 'utf-8'); } catch { dec = new TextDecoder('utf-8'); }
  return dec.decode(buf);
}

function isAttachment(part) {
  return Boolean(part.filename) || /^\s*attachment/i.test(header(part.headers, 'Content-Disposition'));
}

/** Walk a message payload: text/plain and text/html bodies (not attachments), and the attachments by name and size. */
function walkPayload(payload) {
  const plain = []; const html = []; const attachments = [];
  let missing = false;
  (function walk(part, depth) {
    if (!part || depth > 20) return;
    const type = String(part.mimeType || '').toLowerCase();
    if (Array.isArray(part.parts) && part.parts.length) { for (const p of part.parts) walk(p, depth + 1); return; }
    if (isAttachment(part)) {
      attachments.push({ filename: part.filename || '(no name)', mimeType: part.mimeType || '', size: (part.body && part.body.size) || 0 });
      return;
    }
    if (type !== 'text/plain' && type !== 'text/html') return;
    if (part.body && part.body.attachmentId && !part.body.data) { missing = true; return; } // big text stored apart: not fetched
    (type === 'text/plain' ? plain : html).push(decodePart(part));
  })(payload, 0);
  return { plain, html, attachments, missing };
}

function clip(text, max) {
  if (text.length <= max) return { text, clipped: false };
  return { text: `${text.slice(0, max)}\n[clipped: ${text.length - max} more characters]`, clipped: true };
}

// ---------- tools ----------

const TOOLS = [
  {
    name: 'search_mail',
    description: 'Search the owner\'s Gmail (read-only). Uses Gmail search syntax, e.g. "is:unread newer_than:1d", "from:alice subject:invoice". Returns id, threadId, from, to, subject, date, snippet and labels of each message; use read_mail with an id for the full text.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Gmail search query (same syntax as the Gmail search box).' },
        max: { type: 'integer', minimum: 1, maximum: 20, default: 10, description: 'How many messages to return (1-20, default 10).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_mail',
    description: 'Read one Gmail message by id (from search_mail): from, to, cc, subject, date and the plain-text body (clipped to 20000 characters). Attachments are listed by name and size only.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The message id from search_mail.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_events',
    description: 'List events on the owner\'s Google Calendar (read-only) between from and to, in start order, recurring events expanded. Defaults: from now, to one day after from, the primary calendar, 20 events.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'ISO date-time to start from (default now), e.g. 2026-12-02T00:00:00-05:00.' },
        to: { type: 'string', description: 'ISO date-time to end at (default from + 1 day).' },
        max: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'How many events to return (1-50, default 20).' },
        query: { type: 'string', description: 'Free-text filter on the events (optional).' },
        calendar: { type: 'string', default: 'primary', description: 'Calendar id from list_calendars (default "primary").' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_calendars',
    description: 'List the owner\'s Google calendars (read-only): id, summary, whether it is the primary one, and the access role.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const MESSAGE_ID = /^[A-Za-z0-9_-]{1,200}$/;

async function searchMail(auth, raw) {
  const args = checkArgs(raw, ['query', 'max']);
  const query = strArg(args, 'query', { required: true, max: 2000 });
  const max = intArg(args, 'max', 1, 20, 10);
  const list = await apiGet(auth, '/gmail/v1/users/me/messages', { q: query, maxResults: max });
  const refs = (Array.isArray(list.messages) ? list.messages : []).filter((m) => m && MESSAGE_ID.test(String(m.id))).slice(0, max);
  const got = await Promise.all(refs.map(async (ref) => {
    try {
      return await apiGet(auth, `/gmail/v1/users/me/messages/${ref.id}`, { format: 'metadata', metadataHeaders: ['From', 'To', 'Subject', 'Date'] });
    } catch (e) {
      if (e.status === 404) return null; // gone since the search
      throw e;
    }
  }));
  const messages = got.filter(Boolean).map((m) => {
    const h = (m.payload && m.payload.headers) || [];
    return {
      id: m.id, threadId: m.threadId,
      from: header(h, 'From'), to: header(h, 'To'), subject: header(h, 'Subject'), date: header(h, 'Date'),
      snippet: decodeEntities(String(m.snippet || '')),
      labels: Array.isArray(m.labelIds) ? m.labelIds : [],
    };
  });
  return { query, count: messages.length, resultSizeEstimate: list.resultSizeEstimate, messages };
}

async function readMail(auth, raw) {
  const args = checkArgs(raw, ['id']);
  const id = strArg(args, 'id', { required: true, max: 200 });
  if (!MESSAGE_ID.test(id)) throw new ToolError('id must be a Gmail message id (letters, digits, - and _)');
  const m = await apiGet(auth, `/gmail/v1/users/me/messages/${id}`, { format: 'full' });
  const p = m.payload || {};
  const h = p.headers || [];
  const { plain, html, attachments, missing } = walkPayload(p);
  let text = ''; let bodyType = 'none';
  if (plain.some((t) => t.trim())) { text = tidy(plain.join('\n\n')); bodyType = 'text'; } else if (html.some((t) => t.trim())) { text = htmlToText(html.join('\n')); bodyType = 'html'; }
  const body = clip(text, BODY_MAX);
  const out = {
    id: m.id, threadId: m.threadId,
    from: header(h, 'From'), to: header(h, 'To'), cc: header(h, 'Cc'), subject: header(h, 'Subject'), date: header(h, 'Date'),
    labels: Array.isArray(m.labelIds) ? m.labelIds : [],
    bodyType, body: body.text, clipped: body.clipped,
    attachments,
  };
  if (missing && bodyType === 'none') out.note = 'the body is stored as a separate part and was not downloaded';
  return out;
}

function when(t) {
  if (!t || typeof t !== 'object') return null;
  return t.dateTime || t.date || null;
}

async function listEvents(auth, raw) {
  const args = checkArgs(raw, ['from', 'to', 'max', 'query', 'calendar']);
  const from = timeArg(args, 'from') ?? Date.now();
  const to = timeArg(args, 'to') ?? from + 24 * 3600 * 1000;
  if (to <= from) throw new ToolError('to must be after from');
  const max = intArg(args, 'max', 1, 50, 20);
  const query = strArg(args, 'query', { max: 500 });
  const calendar = strArg(args, 'calendar', { max: 500 }) || 'primary';
  const r = await apiGet(auth, `/calendar/v3/calendars/${encodeURIComponent(calendar)}/events`, {
    timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(),
    singleEvents: 'true', orderBy: 'startTime', maxResults: max, q: query,
  });
  const events = (Array.isArray(r.items) ? r.items : []).slice(0, max).map((e) => {
    const all = Array.isArray(e.attendees) ? e.attendees : [];
    const ev = {
      summary: e.summary || '(no title)',
      start: when(e.start), end: when(e.end),
      allDay: Boolean(e.start && e.start.date && !e.start.dateTime),
      location: e.location || '',
      organizer: e.organizer ? (e.organizer.email || e.organizer.displayName || '') : '',
      attendees: all.slice(0, ATTENDEES_MAX).map((a) => ({ email: a.email || '', responseStatus: a.responseStatus || '' })),
      description: clip(String(e.description || ''), DESCRIPTION_MAX).text,
      status: e.status || '',
      htmlLink: e.htmlLink || '',
    };
    if (all.length > ATTENDEES_MAX) ev.moreAttendees = all.length - ATTENDEES_MAX;
    return ev;
  });
  return { calendar, from: new Date(from).toISOString(), to: new Date(to).toISOString(), timeZone: r.timeZone || '', count: events.length, events };
}

async function listCalendars(auth, raw) {
  checkArgs(raw, []);
  const r = await apiGet(auth, '/calendar/v3/users/me/calendarList', { maxResults: 250 });
  const calendars = (Array.isArray(r.items) ? r.items : []).map((c) => ({ id: c.id, summary: c.summaryOverride || c.summary || '', primary: Boolean(c.primary), accessRole: c.accessRole || '' }));
  return { count: calendars.length, calendars };
}

const HANDLERS = { search_mail: searchMail, read_mail: readMail, list_events: listEvents, list_calendars: listCalendars };

const text = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] });
const toolError = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

/** Run one tool; every failure becomes an isError result (never a crash, never a token). */
async function callTool(auth, name, args) {
  try {
    return text(await HANDLERS[name](auth, args));
  } catch (e) {
    if (e instanceof ToolError) {
      log(`${name} failed${e.status ? ` (${e.status})` : ''}`);
      return toolError(e.message);
    }
    log(`${name} failed (internal error)`);
    return toolError('internal error in the Google tools');
  }
}

// ---------- JSON-RPC over stdio ----------

/** The message handling, without the process: handle(msg) resolves to the reply, or null for none. */
function createServer({ auth }) {
  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null;
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    if (!hasId) return null; // notifications (notifications/initialized, cancelled, ...) get no reply
    switch (msg.method) {
      case 'initialize': {
        const v = msg.params && typeof msg.params.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18';
        return reply({ protocolVersion: v, capabilities: { tools: {} }, serverInfo: { name: 'google-readonly', version: '1.0.0' } });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        const name = msg.params && msg.params.name;
        if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(HANDLERS, name)) return fail(-32602, `unknown tool: ${String(name).slice(0, 100)}`);
        return reply(await callTool(auth, name, msg.params.arguments));
      }
      default: return fail(-32601, `method not found: ${String(msg.method).slice(0, 100)}`);
    }
  }
  return { handle };
}

function main() {
  const auth = createAuth({ clientFile: process.env.GOOGLE_CLIENT_FILE, tokenFile: process.env.GOOGLE_TOKEN_FILE });
  const server = createServer({ auth });
  const send = (m) => { if (m) process.stdout.write(`${JSON.stringify(m)}\n`); };
  let pending = 0; let ended = false;
  const done = () => { if (ended && pending === 0) process.exit(0); };
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue; }
      if (Array.isArray(msg)) { send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batches are not supported' } }); continue; }
      pending += 1;
      server.handle(msg).then(send, () => send(msg && msg.id !== undefined ? { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'internal error' } } : null))
        .finally(() => { pending -= 1; done(); });
    }
  });
  process.stdin.on('end', () => { ended = true; done(); });
}

if (require.main === module) main();

module.exports = { SCOPES, loadClient, loadToken, postToken, createAuth, apiGet, googleMessage, ToolError, htmlToText, decodeEntities, walkPayload, createServer, TOOLS, apiBase, tokenUrl };
