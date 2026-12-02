'use strict';
/**
 * The runtime against the real connector CLI and listener (on the Baileys
 * stub), with only claude faked: the job tool's calls and the outputs the
 * runtime relies on (reply id and text, read messages) must match the real CLI.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createKit, waitUntil, cliAsync, QR_LINKED } = require('../helpers/harness.cjs');
const { loadConfig } = require('../../lib/config.cjs');
const { loadRuntimeConfig, runtimePaths } = require('../../runtime/lib/config.cjs');
const { createEngine } = require('../../runtime/lib/engine.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');

const MIKE_PN = '14165550123@s.whatsapp.net';
const CONFIG = {
  mode: 'bot', assistantName: 'Acme Assistant', replyPrefix: 'Acme: ', ownerName: 'Anees',
  bot: { allowedSenders: [{ number: '+14165550123', name: 'Mike', role: 'principal' }] },
};
const dm = (from, id, text) => ({
  key: { remoteJid: from, id, fromMe: false }, pushName: 'Mike', messageTimestamp: Math.floor(Date.now() / 1000),
  message: { conversation: text },
});

test('real connector: a prompt is read, answered in its chat with the quote, and marked ✅; the runtime sees the reply', async () => {
  const kit = createKit({ creds: QR_LINKED, config: CONFIG });
  const listener = kit.startListener({ sim: {} });
  const saved = { ...process.env };
  try {
    await waitUntil(async () => kit.exists('listener.sock') && (await cliAsync(kit, ['status'])).result?.connected === true,
      { what: 'listener to connect', timeout: 10000 });
    kit.queue([dm(MIKE_PN, 'D1', 'when is the concrete pour?')]);
    const requestFile = () => (kit.exists('requests') ? fs.readdirSync(kit.path('requests')).find((f) => f.endsWith('-D1.md')) : null);
    await waitUntil(() => requestFile(), { what: 'request file' });

    const toolLog = kit.path('tool.log');
    const script = kit.path('script.json');
    fs.writeFileSync(script, JSON.stringify({ runs: [{ steps: [
      { tool: ['read', '--days', '1'] },
      { write: { 'answer.txt': 'The pour is at 7am Thursday.' } },
      { tool: ['reply', '--text-file', 'answer.txt'] },
    ] }] }));
    Object.assign(process.env, {
      WA_SIM: '{}', WA_SIM_LOG: kit.path('sim.log'), WA_SIM_QUEUE: kit.path('sim-queue'),
      FAKE_CLAUDE_SCRIPT: script, FAKE_TOOL_LOG: toolLog, FAKE_CLAUDE_LOG: kit.path('claude.log'),
    });
    fs.writeFileSync(kit.path('runtime-config.json'), JSON.stringify({
      claude: { command: [process.execPath, path.join(__dirname, 'fake-claude.cjs')] },
      connector: { command: [process.execPath, kit.path('bin/whatsapp-cli.cjs')] },
      mergeWindowSeconds: 0,
    }));
    const connectorConfig = loadConfig(kit.dir);
    const engine = createEngine({ root: kit.dir, config: loadRuntimeConfig(kit.dir, connectorConfig), connectorConfig });
    assert.equal(wake({ root: kit.dir, file: kit.path(`requests/${requestFile()}`), kind: 'question' }).queued, true);
    engine.tick();
    await engine.idle();

    const [results] = fs.readFileSync(toolLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const read = JSON.parse(results[0].stdout);
    assert.equal(results[0].code, 0, results[0].stderr);
    assert.ok(read.messages.some((m) => m.id === 'D1'), 'read returns the chat\'s messages');
    assert.equal(results[1].code, 0, results[1].stderr);

    const reply = kit.sends().find((s) => s.content.text !== undefined);
    assert.equal(reply.jid, MIKE_PN);
    assert.equal(reply.quoted.id, 'D1');
    assert.match(reply.content.text, /The pour is at 7am Thursday\./);
    assert.ok(kit.sends().some((s) => s.content.react && s.content.react.text === '✅'));
    assert.match(fs.readFileSync(kit.path(`requests/${requestFile()}`), 'utf8'), /^Status: answered/m);

    const runs = fs.readFileSync(runtimePaths(kit.dir).runs, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(runs.at(-1).outcome, 'answered');
    const jobDir = path.join(runtimePaths(kit.dir).jobs, fs.readdirSync(runtimePaths(kit.dir).jobs)[0]);
    const [replied] = JSON.parse(fs.readFileSync(path.join(jobDir, 'replied.json'), 'utf8'));
    assert.ok(replied.id, 'the real reply output carries the sent message id');
    assert.match(replied.text, /The pour is at 7am Thursday\./, 'and its text');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await listener.stop();
    kit.cleanup();
  }
});
