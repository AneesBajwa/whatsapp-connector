'use strict';
/**
 * The sign-in watch: one note when Google refuses the saved sign-in (with the
 * renew command), none for network failures, one when it works again.
 */

const test = require('node:test');
const assert = require('node:assert');
const { createGoogleWatch } = require('../../runtime/lib/google-watch.cjs');

test('google watch: refused once -> one note with the renew command; repeats are quiet; back -> one note; network errors never note', async () => {
  const notes = [];
  let result = new Error('Google refused the token request (400): invalid_grant (Token has been expired or revoked.)');
  const w = createGoogleWatch({
    root: '/bot', clientFile: '/bot/runtime-data/google/client.json', tokenFile: '/bot/runtime-data/google/token.json',
    note: (t) => notes.push(t), check: async () => { if (result) throw result; },
  });
  assert.equal(await w.run(), 'refused');
  assert.equal(await w.run(), 'refused');
  assert.equal(notes.length, 1, 'said once');
  assert.match(notes[0], /stopped working: Google ended the bot's sign-in[\s\S]*in \/bot, run:\nnode runtime\/bin\/google-auth\.cjs --client runtime-data\/google\/client\.json --token runtime-data\/google\/token\.json/);
  assert.doesNotMatch(notes[0], /expired or revoked/, 'Google\'s wording stays in the log');
  result = null;
  assert.equal(await w.run(), 'ok');
  assert.deepEqual(notes.slice(1), ['Mail and calendar are working again.']);
  assert.equal(await w.run(), 'ok');
  result = new Error("could not reach Google's token endpoint (timed out)");
  assert.equal(await w.run(), 'transient');
  for (const code of [500, 503, 429]) {
    result = new Error(`Google refused the token request (${code}): backend error`);
    assert.equal(await w.run(), 'transient', `${code} is Google, not the sign-in`);
  }
  assert.equal(notes.length, 2, 'a network failure is not a refusal');
  assert.equal(w.failing(), false);
});

test('google watch: the default check refreshes a token with the real auth code (a fake token endpoint)', async () => {
  const http = require('http');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
  let status = 400;
  const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(status === 200 ? { access_token: 'x', expires_in: 3600 } : { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.GOOGLE_TOKEN_URL = `http://127.0.0.1:${srv.address().port}/token`;
  try {
    fs.writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ installed: { client_id: 'id', client_secret: 's' } }));
    fs.writeFileSync(path.join(dir, 'token.json'), JSON.stringify({ refresh_token: 'r' }));
    const notes = [];
    const mk = () => createGoogleWatch({ root: dir, clientFile: path.join(dir, 'client.json'), tokenFile: path.join(dir, 'token.json'), note: (t) => notes.push(t) });
    const w = mk();
    assert.equal(await w.run(), 'refused');
    status = 200;
    assert.equal(await w.run(), 'ok');
    assert.equal(notes.length, 2);
  } finally { delete process.env.GOOGLE_TOKEN_URL; srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
