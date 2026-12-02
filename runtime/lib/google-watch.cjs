'use strict';
/**
 * Mail and calendar sign-in watch (google.enabled): once at start and then
 * hourly, the runtime asks Google for a fresh access token with the saved
 * refresh token. When Google refuses it (expired, revoked: an app left in
 * "Testing" loses it after 7 days), the principal hears once, with the command
 * that renews it; once more when it works again. A network failure is not a
 * refusal, nor is a server error (5xx, 429): logged only. No token or mail content is ever logged or sent.
 */

const path = require('path');
const { createAuth } = require('../bin/google-mcp.cjs');

// Only these mean the sign-in is gone: Google answered 400/401 (invalid_grant: expired or revoked), or there is
// no client or token file. Anything else (no network, a 5xx, 429) is Google or the network, not the sign-in.
const REFUSED = /refused the token request \((400|401)\)|invalid_grant|Google is not set up/i;

/**
 * @param {object} o
 * @param {string} o.root        the connector folder (for the renew command)
 * @param {string} o.clientFile
 * @param {string} o.tokenFile
 * @param {function} o.note      text -> void (the principal's own chat)
 * @param {function} [o.check]   () => Promise (rejects with Error when refused); default: a token refresh
 */
function createGoogleWatch({ root, clientFile, tokenFile, note, log = () => {}, check = null }) {
  const probe = check || (() => createAuth({ clientFile, tokenFile }).token());
  let failing = false;
  let busy = false;
  const rel = (f) => (f.startsWith(root + path.sep) ? path.relative(root, f) : f);
  const renew = `node runtime/bin/google-auth.cjs --client ${rel(clientFile)} --token ${rel(tokenFile)}`;

  async function run() {
    if (busy) return null;
    busy = true;
    try {
      await probe();
      if (failing) {
        failing = false;
        log('google: sign-in works again');
        note('Mail and calendar are working again.');
      }
      return 'ok';
    } catch (e) {
      const why = String((e && e.message) || e).slice(0, 200);
      if (!REFUSED.test(why)) { log(`google: check skipped (${why})`); return 'transient'; }
      if (!failing) {
        failing = true;
        log(`google: sign-in refused (${why})`);
        note(`Mail and calendar have stopped working: Google ended the bot's sign-in. To renew it, on the bot's Mac, in ${root}, run:\n${renew}\nand approve in the browser.`);
      }
      return 'refused';
    } finally { busy = false; }
  }

  return { run, failing: () => failing };
}

module.exports = { createGoogleWatch };
