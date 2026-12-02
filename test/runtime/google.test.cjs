'use strict';
/**
 * Google read-only tools (runtime/bin/google-mcp.cjs) and the one-time consent
 * helper (runtime/bin/google-auth.cjs), fully offline: a fake Google on
 * 127.0.0.1 serves the token endpoint and the Gmail/Calendar endpoints used,
 * and the server is spoken to over its stdio as Claude Code would.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const BIN = path.resolve(__dirname, '..', '..', 'runtime', 'bin');
const SERVER = path.join(BIN, 'google-mcp.cjs');
const AUTH = path.join(BIN, 'google-auth.cjs');
const SCOPES = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly';
const REFRESH = '1//TESTREFRESH-secret';
const b64url = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// ---------- the fake Google ----------

function startFake() {
  const st = {
    tokenCalls: 0, expiresIn: 3600, requests: [], forbidden: false, revoked: new Set(),
    codes: new Map(), // code -> { challenge, redirect }
    issued: null,
  };
  const msgs = {
    m1: { id: 'm1', threadId: 't1', labelIds: ['INBOX', 'UNREAD'], snippet: 'Lunch &amp; plans', payload: {
      mimeType: 'multipart/mixed', headers: [{ name: 'From', value: 'Alice <alice@example.com>' }, { name: 'To', value: 'owner@example.com' }, { name: 'Cc', value: 'carol@example.com' }, { name: 'Subject', value: 'SUBJ-lunch' }, { name: 'Date', value: 'Tue, 1 Dec 2026 09:00:00 -0500' }],
      parts: [
        { mimeType: 'multipart/alternative', parts: [
          { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }], body: { size: 40, data: b64url('BODYSECRET plain text — café ✓\nline two') } },
          { mimeType: 'text/html', body: { size: 40, data: b64url('<p>HTML version should not win</p>') } },
        ] },
        { mimeType: 'application/pdf', filename: 'invoice.pdf', headers: [{ name: 'Content-Disposition', value: 'attachment; filename="invoice.pdf"' }], body: { attachmentId: 'ATT1', size: 12345 } },
      ] } },
    m2: { id: 'm2', threadId: 't2', labelIds: ['INBOX'], snippet: 'Newsletter', payload: {
      mimeType: 'text/html', headers: [{ name: 'From', value: 'News <news@example.com>' }, { name: 'To', value: 'owner@example.com' }, { name: 'Subject', value: 'Weekly' }, { name: 'Date', value: 'Mon, 30 Nov 2026 08:00:00 +0000' }],
      body: { size: 200, data: b64url('<html><head><style>p{color:red}</style><title>T</title></head><body><script>evil()</script><h1>Hello</h1><p>Fish &amp; chips &lt;today&gt; &#8211; &#x2713; &amp;lt;kept&amp;gt;</p><ul><li>one</li><li>two</li></ul>line<br>break</body></html>') } } },
    big: { id: 'big', threadId: 't3', labelIds: [], snippet: '', payload: {
      mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'Big' }], body: { size: 25000, data: b64url('x'.repeat(25000)) } } },
  };
  const events = [
    { summary: 'Standup', start: { dateTime: '2026-12-02T09:00:00-05:00' }, end: { dateTime: '2026-12-02T09:15:00-05:00' }, location: 'Zoom', organizer: { email: 'boss@example.com' }, status: 'confirmed', htmlLink: 'https://calendar.google.com/e1', description: 'd'.repeat(3000),
      attendees: Array.from({ length: 25 }, (_, i) => ({ email: `p${i}@example.com`, responseStatus: i ? 'needsAction' : 'accepted', displayName: 'X' })) },
    { summary: 'Holiday', start: { date: '2026-12-02' }, end: { date: '2026-12-03' }, status: 'confirmed', htmlLink: 'https://calendar.google.com/e2' },
  ];

  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      st.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries([...url.searchParams.keys()].map((k) => [k, url.searchParams.getAll(k).length > 1 ? url.searchParams.getAll(k) : url.searchParams.get(k)])) });
      if (url.pathname === '/token') {
        if (req.method !== 'POST') return json(res, 405, {});
        const f = new URLSearchParams(body);
        if (f.get('client_id') !== 'CID' || f.get('client_secret') !== 'CSECRET') return json(res, 401, { error: 'invalid_client', error_description: 'bad client' });
        if (f.get('grant_type') === 'refresh_token') {
          if (f.get('refresh_token') !== REFRESH) return json(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
          st.tokenCalls += 1;
          st.issued = `ya29.TESTACCESS-${st.tokenCalls}`;
          return json(res, 200, { access_token: st.issued, expires_in: st.expiresIn, token_type: 'Bearer', scope: SCOPES });
        }
        if (f.get('grant_type') === 'authorization_code') {
          const c = st.codes.get(f.get('code'));
          if (!c) return json(res, 400, { error: 'invalid_grant', error_description: 'bad code' });
          const want = crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url');
          if (want !== c.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE mismatch' });
          if (f.get('redirect_uri') !== c.redirect) return json(res, 400, { error: 'redirect_uri_mismatch' });
          return json(res, 200, { access_token: 'ya29.TESTACCESS-x', refresh_token: REFRESH, expires_in: 3599, scope: c.scope || SCOPES, token_type: 'Bearer' });
        }
        return json(res, 400, { error: 'unsupported_grant_type' });
      }
      const auth = req.headers.authorization || '';
      const tok = auth.replace(/^Bearer /, '');
      if (!tok.startsWith('ya29.TESTACCESS-') || st.revoked.has(tok)) return json(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });
      if (st.forbidden) return json(res, 403, { error: { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED' } });
      let m;
      if (url.pathname === '/gmail/v1/users/me/messages') return json(res, 200, { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }, { id: 'gone', threadId: 'tx' }], resultSizeEstimate: 3 });
      if ((m = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(url.pathname))) {
        const msg = msgs[m[1]];
        if (!msg) return json(res, 404, { error: { code: 404, message: 'Requested entity was not found.' } });
        if (url.searchParams.get('format') === 'metadata') {
          const want = url.searchParams.getAll('metadataHeaders');
          return json(res, 200, { id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds, snippet: msg.snippet, payload: { headers: msg.payload.headers.filter((h) => want.includes(h.name)) } });
        }
        return json(res, 200, msg);
      }
      if (url.pathname === '/gmail/v1/users/me/profile') return json(res, 200, { emailAddress: 'owner@example.com', messagesTotal: 5 });
      if (url.pathname === '/calendar/v3/users/me/calendarList') {
        const items = [{ id: 'owner@example.com', summary: 'Owner', primary: true, accessRole: 'owner' }, { id: 'en.canadian#holiday@group.v.calendar.google.com', summary: 'Holidays', accessRole: 'reader' }];
        return json(res, 200, { items: items.slice(0, Number(url.searchParams.get('maxResults')) || 250) });
      }
      if ((m = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname))) return json(res, 200, { timeZone: 'America/Toronto', items: events });
      return json(res, 404, { error: { code: 404, message: 'Not Found' } });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ st, base, stop: () => { server.closeAllConnections(); server.close(); } });
  }));
}

function setupFiles({ token = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtest-'));
  const client = path.join(dir, 'client.json');
  const tokenFile = path.join(dir, 'token.json');
  fs.writeFileSync(client, JSON.stringify({ installed: { client_id: 'CID', client_secret: 'CSECRET', redirect_uris: ['http://localhost'] } }));
  if (token) fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: REFRESH, scope: SCOPES, obtained_at: '2026-12-01T00:00:00Z' }), { mode: 0o600 });
  return { dir, client, tokenFile };
}

/** Env that can only reach the fake: every override set explicitly. */
function envFor(fake, files) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    GOOGLE_API_BASE: fake.base, GOOGLE_TOKEN_URL: `${fake.base}/token`, GOOGLE_AUTH_URL: `${fake.base}/auth`,
    GOOGLE_CLIENT_FILE: files.client, GOOGLE_TOKEN_FILE: files.tokenFile,
  };
}

/** Spawn google-mcp.cjs and talk JSON-RPC to it. */
function startServer(env) {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  const lines = [];
  let stderr = '';
  let buf = '';
  let id = 0;
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      lines.push(line);
      const m = JSON.parse(line); // anything but JSON on stdout fails the test
      if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    const t = setTimeout(() => reject(new Error(`no reply to ${method}`)), 5000);
    waiting.set(n, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  const parse = (r) => JSON.parse(r.content[0].text);
  return { child, rpc, call, parse, lines, notify: (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`), stderr: () => stderr, stop: () => child.kill() };
}

async function withServer(opts, fn) {
  const fake = await startFake();
  const files = setupFiles(opts);
  const s = startServer(envFor(fake, files));
  try { await fn(s, fake, files); } finally {
    s.stop();
    fake.stop();
    fs.rmSync(files.dir, { recursive: true, force: true });
  }
}

const noSecrets = (stderr) => {
  for (const bad of ['TESTACCESS', 'TESTREFRESH', 'BODYSECRET', 'SUBJ-lunch', 'CSECRET', 'Standup']) assert.ok(!stderr.includes(bad), `stderr leaks ${bad}`);
};

// ---------- the server ----------

test('google-mcp: initialize echoes the protocol version; tools/list shows exactly the four read-only tools', async () => {
  await withServer({}, async (s) => {
    const init = await s.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.equal(init.result.serverInfo.name, 'google-readonly');
    s.notify('notifications/initialized', {});
    assert.deepEqual((await s.rpc('ping', {})).result, {});
    const list = await s.rpc('tools/list', {});
    assert.deepEqual(list.result.tools.map((t) => t.name), ['search_mail', 'read_mail', 'list_events', 'list_calendars']);
    for (const t of list.result.tools) assert.equal(t.inputSchema.additionalProperties, false, t.name);
    assert.deepEqual(list.result.tools[0].inputSchema.required, ['query']);
    assert.deepEqual(list.result.tools[1].inputSchema.required, ['id']);
    const unknown = await s.rpc('resources/list', {});
    assert.equal(unknown.error.code, -32601);
    const badTool = await s.rpc('tools/call', { name: 'send_mail', arguments: {} });
    assert.equal(badTool.error.code, -32602);
    assert.equal(s.lines.length, 5, 'the notification got no reply; nothing else on stdout');
  });
});

test('google-mcp: search_mail returns the message summaries (metadata only, skipping a vanished one)', async () => {
  await withServer({}, async (s, fake) => {
    const r = await s.call('search_mail', { query: 'is:unread newer_than:1d', max: 5 });
    assert.equal(r.isError, undefined);
    const out = s.parse(r);
    assert.equal(out.query, 'is:unread newer_than:1d');
    assert.equal(out.count, 2);
    assert.deepEqual(out.messages[0], { id: 'm1', threadId: 't1', from: 'Alice <alice@example.com>', to: 'owner@example.com', subject: 'SUBJ-lunch', date: 'Tue, 1 Dec 2026 09:00:00 -0500', snippet: 'Lunch & plans', labels: ['INBOX', 'UNREAD'] });
    assert.equal(out.messages[1].subject, 'Weekly');
    const list = fake.st.requests.find((q) => q.path === '/gmail/v1/users/me/messages');
    assert.deepEqual(list.query, { q: 'is:unread newer_than:1d', maxResults: '5' });
    const get = fake.st.requests.find((q) => q.path === '/gmail/v1/users/me/messages/m1');
    assert.equal(get.query.format, 'metadata');
    assert.deepEqual(get.query.metadataHeaders, ['From', 'To', 'Subject', 'Date']);
    noSecrets(s.stderr());
  });
});

test('google-mcp: read_mail prefers text/plain in a multipart message and lists attachments without downloading them', async () => {
  await withServer({}, async (s, fake) => {
    const out = s.parse(await s.call('read_mail', { id: 'm1' }));
    assert.equal(out.from, 'Alice <alice@example.com>');
    assert.equal(out.cc, 'carol@example.com');
    assert.equal(out.subject, 'SUBJ-lunch');
    assert.equal(out.bodyType, 'text');
    assert.equal(out.body, 'BODYSECRET plain text — café ✓\nline two');
    assert.equal(out.clipped, false);
    assert.deepEqual(out.attachments, [{ filename: 'invoice.pdf', mimeType: 'application/pdf', size: 12345 }]);
    assert.ok(!fake.st.requests.some((q) => /attachments/.test(q.path)), 'no attachment was fetched');
    assert.equal(fake.st.requests.find((q) => q.path === '/gmail/v1/users/me/messages/m1').query.format, 'full');
    noSecrets(s.stderr());
  });
});

test('google-mcp: read_mail turns an html-only message into text, and clips long bodies', async () => {
  await withServer({}, async (s) => {
    const html = s.parse(await s.call('read_mail', { id: 'm2' }));
    assert.equal(html.bodyType, 'html');
    assert.doesNotMatch(html.body, /evil|color:red|<\/?(p|h1|li|ul|br|body)\b|^T\b/);
    assert.match(html.body, /^Hello\nFish & chips <today> – ✓ &lt;kept&gt;/);
    assert.match(html.body, /• one\n• two/);
    assert.match(html.body, /line\nbreak$/);
    const big = s.parse(await s.call('read_mail', { id: 'big' }));
    assert.equal(big.clipped, true);
    assert.equal(big.body, `${'x'.repeat(20000)}\n[clipped: 5000 more characters]`);
  });
});

test('google-mcp: list_events defaults (now to +1 day, primary, 20, expanded and ordered), all-day events, clipping', async () => {
  await withServer({}, async (s, fake) => {
    const before = Date.now();
    const out = s.parse(await s.call('list_events', {}));
    const q = fake.st.requests.find((r) => r.path.startsWith('/calendar/v3/calendars/')).query;
    assert.equal(fake.st.requests.find((r) => r.path.startsWith('/calendar/v3/calendars/')).path, '/calendar/v3/calendars/primary/events');
    assert.equal(q.singleEvents, 'true');
    assert.equal(q.orderBy, 'startTime');
    assert.equal(q.maxResults, '20');
    assert.equal(q.q, undefined);
    const from = Date.parse(q.timeMin); const to = Date.parse(q.timeMax);
    assert.ok(Math.abs(from - before) < 5000, 'from defaults to now');
    assert.equal(to - from, 24 * 3600 * 1000);
    assert.equal(out.calendar, 'primary');
    assert.equal(out.timeZone, 'America/Toronto');
    const [standup, holiday] = out.events;
    assert.equal(standup.start, '2026-12-02T09:00:00-05:00');
    assert.equal(standup.allDay, false);
    assert.equal(standup.organizer, 'boss@example.com');
    assert.equal(standup.attendees.length, 20);
    assert.deepEqual(standup.attendees[0], { email: 'p0@example.com', responseStatus: 'accepted' });
    assert.equal(standup.moreAttendees, 5);
    assert.match(standup.description, /^d{2000}\n\[clipped: 1000 more characters\]$/);
    assert.equal(standup.htmlLink, 'https://calendar.google.com/e1');
    assert.deepEqual([holiday.start, holiday.end, holiday.allDay], ['2026-12-02', '2026-12-03', true]);

    await s.call('list_events', { from: '2026-12-02T00:00:00-05:00', to: '2026-12-03T00:00:00-05:00', max: 5, query: 'standup', calendar: 'en.canadian#holiday@group.v.calendar.google.com' });
    const r2 = fake.st.requests.filter((r) => r.path.startsWith('/calendar/v3/calendars/')).at(-1);
    assert.equal(r2.path, '/calendar/v3/calendars/en.canadian%23holiday%40group.v.calendar.google.com/events');
    assert.deepEqual([r2.query.timeMin, r2.query.timeMax, r2.query.maxResults, r2.query.q], ['2026-12-02T05:00:00.000Z', '2026-12-03T05:00:00.000Z', '5', 'standup']);

    const cals = s.parse(await s.call('list_calendars', {}));
    assert.deepEqual(cals.calendars[0], { id: 'owner@example.com', summary: 'Owner', primary: true, accessRole: 'owner' });
    assert.equal(cals.calendars[1].primary, false);
    noSecrets(s.stderr());
  });
});

test('google-mcp: the access token is refreshed once and reused, refreshed again after expiry, and after a 401', async () => {
  await withServer({}, async (s, fake) => {
    fake.st.expiresIn = 61; // cached until 60 s before expiry: about 1 s here
    await Promise.all([s.call('list_calendars', {}), s.call('search_mail', { query: 'x' })]);
    await s.call('list_calendars', {});
    assert.equal(fake.st.tokenCalls, 1, 'one refresh for concurrent and repeated calls');
    await new Promise((r) => setTimeout(r, 1200));
    fake.st.expiresIn = 3600;
    await s.call('list_calendars', {});
    assert.equal(fake.st.tokenCalls, 2, 'refreshed after expiry');
    await s.call('list_calendars', {});
    assert.equal(fake.st.tokenCalls, 2, 'the new token is reused');
    fake.st.revoked.add(fake.st.issued); // Google stops accepting the cached token early
    const r = await s.call('list_calendars', {});
    assert.equal(r.isError, undefined);
    assert.equal(fake.st.tokenCalls, 3, 'a 401 drops the cached token and retries once');
    const refreshes = fake.st.requests.filter((q) => q.path === '/token');
    assert.ok(refreshes.every((q) => q.method === 'POST'));
    assert.ok(fake.st.requests.filter((q) => q.path !== '/token').every((q) => q.method === 'GET'), 'only GETs to the APIs');
    noSecrets(s.stderr());
  });
});

test('google-mcp: not set up -> every tool says how to set up, while initialize and tools/list still work', async () => {
  const fake = await startFake();
  const files = setupFiles({ token: false });
  for (const env of [envFor(fake, files), { ...envFor(fake, files), GOOGLE_CLIENT_FILE: '' }]) {
    const s = startServer(env);
    try {
      assert.equal((await s.rpc('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'google-readonly');
      assert.equal((await s.rpc('tools/list', {})).result.tools.length, 4);
      for (const [name, args] of [['search_mail', { query: 'x' }], ['read_mail', { id: 'm1' }], ['list_events', {}], ['list_calendars', {}]]) {
        const r = await s.call(name, args);
        assert.equal(r.isError, true, name);
        assert.match(r.content[0].text, /^Google is not set up: run node runtime\/bin\/google-auth\.cjs /, name);
      }
    } finally { s.stop(); }
  }
  assert.equal(fake.st.requests.length, 0, 'nothing reached Google');
  fs.writeFileSync(files.tokenFile, JSON.stringify({ refresh_token: 'revoked-one' }));
  const s = startServer(envFor(fake, files));
  try {
    const r = await s.call('list_calendars', {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /400.*Token has been expired or revoked.*google-auth\.cjs/);
    assert.doesNotMatch(r.content[0].text, /revoked-one/);
  } finally { s.stop(); fake.stop(); fs.rmSync(files.dir, { recursive: true, force: true }); }
});

test('google-mcp: an API 403 comes back as isError with the status and Google\'s message, no token', async () => {
  await withServer({}, async (s, fake) => {
    fake.st.forbidden = true;
    const r = await s.call('search_mail', { query: 'x' });
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, 'Google API error 403: Request had insufficient authentication scopes.');
    const e = await s.call('list_events', {});
    assert.match(e.content[0].text, /^Google API error 403/);
    assert.doesNotMatch(r.content[0].text + e.content[0].text, /TESTACCESS/);
    assert.match(s.stderr(), /search_mail failed \(403\)/);
    noSecrets(s.stderr());
  });
});

test('google-mcp: bad input is refused before anything reaches Google', async () => {
  await withServer({}, async (s, fake) => {
    const cases = [
      ['search_mail', { query: 'x', max: 21 }, /max must be a whole number from 1 to 20/],
      ['search_mail', { query: 'x', max: 0 }, /max must be/],
      ['search_mail', { query: 'x', max: 2.5 }, /max must be/],
      ['search_mail', {}, /query is required/],
      ['search_mail', { query: 'x', labelIds: ['TRASH'] }, /unknown argument "labelIds"/],
      ['read_mail', {}, /id is required/],
      ['read_mail', { id: 'm1/attachments/ATT1' }, /id must be a Gmail message id/],
      ['read_mail', { id: 42 }, /id must be a non-empty string/],
      ['list_events', { max: 51 }, /max must be a whole number from 1 to 50/],
      ['list_events', { from: 'tomorrow' }, /from must be an ISO date-time/],
      ['list_events', { from: '2026-12-03T00:00:00Z', to: '2026-12-02T00:00:00Z' }, /to must be after from/],
      ['list_calendars', { x: 1 }, /unknown argument "x"/],
    ];
    for (const [name, args, re] of cases) {
      const r = await s.call(name, args);
      assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(r.content[0].text, re, `${name} ${JSON.stringify(args)}`);
    }
    assert.equal(fake.st.requests.length, 0);
  });
});

// ---------- the consent helper ----------

function runAuth(args, env) {
  const child = spawn(process.execPath, [AUTH, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, out: () => out, err: () => err, exited };
}

async function waitFor(fn, ms = 5000) {
  const until = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > until) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); }
}

test('google-auth: loopback consent with PKCE and state; a wrong state is refused; the token file is 0600', async () => {
  const fake = await startFake();
  const files = setupFiles({ token: false });
  const tokenFile = path.join(files.dir, 'nested', 'google', 'token.json');
  const a = runAuth(['--client', files.client, '--token', tokenFile, '--no-open'], envFor(fake, files));
  try {
    const link = await waitFor(() => (a.out().match(/^(http:\/\/127\.0\.0\.1:\d+\/auth\?\S+)$/m) || [])[1]);
    const u = new URL(link);
    const p = u.searchParams;
    assert.equal(p.get('client_id'), 'CID');
    assert.equal(p.get('scope'), SCOPES);
    assert.equal(p.get('response_type'), 'code');
    assert.equal(p.get('access_type'), 'offline');
    assert.equal(p.get('prompt'), 'consent');
    assert.equal(p.get('code_challenge_method'), 'S256');
    assert.match(p.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.match(p.get('state'), /^[0-9a-f]{32,}$/);
    const redirect = p.get('redirect_uri');
    assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+$/);
    fake.st.codes.set('CODE1', { challenge: p.get('code_challenge'), redirect });

    const wrong = await fetch(`${redirect}/?state=nope&code=CODE1&scope=${encodeURIComponent(SCOPES)}`);
    assert.equal(wrong.status, 400);
    assert.match(await wrong.text(), /Refused/);
    assert.equal((await fetch(`${redirect}/favicon.ico`)).status, 404);
    assert.equal(fs.existsSync(tokenFile), false);
    assert.equal(fake.st.requests.filter((r) => r.path === '/token').length, 0, 'no exchange for a wrong state');

    const ok = await fetch(`${redirect}/?state=${p.get('state')}&code=CODE1&scope=${encodeURIComponent(SCOPES)}`);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Done, you can close this tab/);
    assert.equal(await a.exited, 0, a.err());
    const saved = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
    assert.equal(saved.refresh_token, REFRESH);
    assert.equal(saved.scope, SCOPES);
    assert.ok(!Number.isNaN(Date.parse(saved.obtained_at)));
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(tokenFile)).mode & 0o777, 0o700);
    assert.ok(!(a.out() + a.err()).includes('TESTREFRESH'), 'the token is never printed');
    assert.ok(!(a.out() + a.err()).includes('TESTACCESS'));

    // --check against the fake, with the token just written
    const c = runAuth(['--client', files.client, '--token', tokenFile, '--check'], envFor(fake, files));
    assert.equal(await c.exited, 0, c.err());
    assert.deepEqual(JSON.parse(c.out().trim()), { ok: true, email: 'owner@example.com', calendars: 1 });
    assert.equal(fake.st.requests.find((r) => r.path === '/calendar/v3/users/me/calendarList').query.maxResults, '1');
  } finally { a.child.kill(); fake.stop(); fs.rmSync(files.dir, { recursive: true, force: true }); }
});

test('google-auth: an existing token file is replaced with mode 0600; --check fails clearly on a bad token', async () => {
  const fake = await startFake();
  const files = setupFiles({ token: false });
  fs.writeFileSync(files.tokenFile, '{}', { mode: 0o644 });
  fs.chmodSync(files.tokenFile, 0o644);
  const a = runAuth(['--client', files.client, '--token', files.tokenFile, '--no-open'], envFor(fake, files));
  try {
    const link = await waitFor(() => (a.out().match(/^(http:\/\/127\.0\.0\.1:\d+\/auth\?\S+)$/m) || [])[1]);
    const p = new URL(link).searchParams;
    fake.st.codes.set('CODE2', { challenge: p.get('code_challenge'), redirect: p.get('redirect_uri'), scope: 'https://www.googleapis.com/auth/gmail.readonly' });
    assert.equal((await fetch(`${p.get('redirect_uri')}/?state=${p.get('state')}&code=CODE2&scope=${encodeURIComponent('https://www.googleapis.com/auth/gmail.readonly')}`)).status, 200);
    assert.equal(await a.exited, 0);
    assert.equal(fs.statSync(files.tokenFile).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(files.tokenFile, 'utf8')).scope, 'https://www.googleapis.com/auth/gmail.readonly');
    assert.match(a.err(), /lacks https:\/\/www\.googleapis\.com\/auth\/calendar\.readonly/);

    fs.writeFileSync(files.tokenFile, JSON.stringify({ refresh_token: 'nope' }));
    const c = runAuth(['--client', files.client, '--token', files.tokenFile, '--check'], envFor(fake, files));
    assert.notEqual(await c.exited, 0);
    const line = JSON.parse(c.out().trim());
    assert.equal(line.ok, false);
    assert.match(line.error, /Token has been expired or revoked/);
  } finally { a.child.kill(); fake.stop(); fs.rmSync(files.dir, { recursive: true, force: true }); }
});
