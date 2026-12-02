#!/usr/bin/env node
'use strict';
/**
 * One-time Google consent for google-mcp.cjs, run by the owner on the Mac:
 *
 *   node runtime/bin/google-auth.cjs --client <client.json> --token <token.json> [--no-open]
 *   node runtime/bin/google-auth.cjs --client <client.json> --token <token.json> --check
 *
 * The first form runs the installed-app loopback flow (PKCE S256 and a random
 * state) for read-only Gmail and Calendar access, listening on 127.0.0.1 on a
 * random port, and writes { refresh_token, scope, obtained_at } to the token
 * file with mode 0600. The second refreshes the token, reads the Gmail
 * profile and one calendar, and prints { ok, email, calendars }.
 *
 * Safety rules: read-only scopes only; tokens are written to the token file
 * and never printed or logged.
 *
 * Tests only: GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL, GOOGLE_API_BASE point it at a fake Google.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { SCOPES, loadClient, postToken, createAuth, apiGet, ToolError } = require('./google-mcp.cjs');

const TIMEOUT_MS = 5 * 60 * 1000;
const authUrl = () => process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function usage(msg) {
  if (msg) process.stderr.write(`${msg}\n`);
  process.stderr.write('usage: node runtime/bin/google-auth.cjs --client <client.json> --token <token.json> [--no-open | --check]\n');
  process.exit(2);
}

function parseArgs(argv) {
  const o = { open: true, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--client' || a === '--token') { if (!argv[i + 1]) usage(`${a} needs a file`); o[a.slice(2)] = argv[(i += 1)]; } else if (a === '--no-open') o.open = false;
    else if (a === '--check') o.check = true;
    else usage(`unknown argument: ${a}`);
  }
  if (!o.client || !o.token) usage('both --client and --token are required');
  return o;
}

/** Write the token file: parent folder 0700, file 0600 (also when it already existed). */
function writeToken(file, data) {
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

const page = (title, msg) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:sans-serif;margin:3em"><p>${msg}</p></body>`;

async function consent(o) {
  let client;
  try { client = loadClient(o.client); } catch (e) { process.stderr.write(`Cannot use the client file: ${e.message}\n`); process.exit(1); }
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = crypto.randomBytes(24).toString('hex');
  let finished = false;
  let timer = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/' || finished) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }
    const p = url.searchParams;
    if (p.get('state') !== state) {
      process.stderr.write('Ignored a request with a wrong or missing state (not from this sign-in). Still waiting.\n');
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Refused', 'Refused: this request does not belong to the sign-in in progress.'));
      return;
    }
    finished = true;
    const end = (code, title, msg) => {
      res.writeHead(code === 0 ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
      res.end(page(title, msg), () => {
        clearTimeout(timer);
        server.close();
        server.closeAllConnections();
        process.exitCode = code;
      });
    };
    if (p.get('error')) {
      process.stderr.write(`Google sign-in did not finish: ${p.get('error')}${p.get('error_description') ? ` (${p.get('error_description')})` : ''}\n`);
      end(1, 'Not done', 'Sign-in did not finish. See the terminal.');
      return;
    }
    const code = p.get('code');
    if (!code) { process.stderr.write('The redirect carried no code.\n'); end(1, 'Not done', 'No code in the redirect. See the terminal.'); return; }
    try {
      const body = await postToken({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, client_id: client.client_id, client_secret: client.client_secret });
      if (typeof body.refresh_token !== 'string' || !body.refresh_token) {
        throw new ToolError('Google returned no refresh token. Remove the app at https://myaccount.google.com/permissions and run this again');
      }
      const scope = typeof body.scope === 'string' ? body.scope : '';
      const granted = scope.split(/\s+/).filter(Boolean);
      for (const s of SCOPES) if (!granted.includes(s)) process.stderr.write(`Warning: the granted access lacks ${s}; that part of the tools will fail. Run this again and tick every box.\n`);
      writeToken(o.token, { refresh_token: body.refresh_token, scope, obtained_at: new Date().toISOString() });
      process.stdout.write(`Saved the token to ${o.token}\n`);
      end(0, 'Done', 'Done, you can close this tab.');
    } catch (e) {
      process.stderr.write(`Could not finish: ${e instanceof ToolError ? e.message : 'unexpected error'}\n`);
      end(1, 'Not done', 'Could not finish. See the terminal.');
    }
  });

  let redirectUri = '';
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  redirectUri = `http://127.0.0.1:${server.address().port}`;
  const u = new URL(authUrl());
  const q = { client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256', state };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  process.stdout.write(`Open this link to allow read-only access to Gmail and Calendar:\n${u.toString()}\n`);
  if (o.open) {
    try { spawn('open', [u.toString()], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* the link is printed */ }
  }
  timer = setTimeout(() => {
    process.stderr.write('Timed out after 5 minutes waiting for the browser. Run this again.\n');
    server.close();
    server.closeAllConnections();
    process.exit(1);
  }, TIMEOUT_MS);
}

async function check(o) {
  const auth = createAuth({ clientFile: o.client, tokenFile: o.token });
  try {
    const profile = await apiGet(auth, '/gmail/v1/users/me/profile');
    const cals = await apiGet(auth, '/calendar/v3/users/me/calendarList', { maxResults: 1 });
    process.stdout.write(`${JSON.stringify({ ok: true, email: profile.emailAddress || '', calendars: Array.isArray(cals.items) ? cals.items.length : 0 })}\n`);
  } catch (e) {
    const error = e instanceof ToolError ? e.message : 'unexpected error';
    process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    process.stderr.write(`Check failed: ${error}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  const o = parseArgs(process.argv.slice(2));
  (o.check ? check(o) : consent(o)).catch(() => { process.stderr.write('unexpected error\n'); process.exitCode = 1; });
}

module.exports = { writeToken };
