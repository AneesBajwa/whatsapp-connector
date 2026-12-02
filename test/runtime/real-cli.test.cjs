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
    const [replied] = JSON.parse(fs.readFileSync(path.join(runtimePaths(kit.dir).data, 'control', path.basename(jobDir), 'replied.json'), 'utf8'));
    assert.ok(replied.id, 'the real reply output carries the sent message id');
    assert.match(replied.text, /The pour is at 7am Thursday\./, 'and its text');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await listener.stop();
    kit.cleanup();
  }
});

test('real connector: merged messages, a proposal shown with notify (text + poll), and a typed "1" that sends exactly the draft', async () => {
  const SUPPLIER = '14165559999@s.whatsapp.net';
  const kit = createKit({ creds: QR_LINKED, config: { ...CONFIG, proactive: { quietHours: null } } });
  const listener = kit.startListener({ sim: {} });
  const saved = { ...process.env };
  const { createProactive } = require('../../runtime/lib/proactive.cjs');
  const { createQueue } = require('../../runtime/lib/queue.cjs');
  const { connector } = require('../../runtime/lib/connector.cjs');
  try {
    await waitUntil(async () => kit.exists('listener.sock') && (await cliAsync(kit, ['status'])).result?.connected === true,
      { what: 'listener to connect', timeout: 10000 });
    const requestFile = (id) => (kit.exists('requests') ? fs.readdirSync(kit.path('requests')).find((f) => f.endsWith(`-${id}.md`)) : null);
    kit.queue([dm(MIKE_PN, 'M1', 'about the concrete order'), dm(MIKE_PN, 'M2', 'ask supplier co for 40 bags thursday 7am')]);
    await waitUntil(() => requestFile('M1') && requestFile('M2'), { what: 'request files' });

    const script = kit.path('script.json');
    fs.writeFileSync(script, JSON.stringify({ runs: [{ steps: [
      { write: { 'draft.txt': 'Hi, please deliver 40 bags of concrete Thursday 7am. Thanks, Acme', 'a.txt': 'Waiting for your OK on the supplier message.' } },
      { tool: ['propose', '--to', SUPPLIER, '--to-name', 'Supplier Co', '--draft-file', 'draft.txt', '--summary', 'Concrete order'] },
      { tool: ['reply', '--text-file', 'a.txt'] },
    ] }] }));
    Object.assign(process.env, {
      WA_SIM: '{}', WA_SIM_LOG: kit.path('sim.log'), WA_SIM_QUEUE: kit.path('sim-queue'),
      FAKE_CLAUDE_SCRIPT: script, FAKE_TOOL_LOG: kit.path('tool.log'), FAKE_CLAUDE_LOG: kit.path('claude.log'),
    });
    fs.writeFileSync(kit.path('runtime-config.json'), JSON.stringify({
      claude: { command: [process.execPath, path.join(__dirname, 'fake-claude.cjs')] },
      connector: { command: [process.execPath, kit.path('bin/whatsapp-cli.cjs')] },
      mergeWindowSeconds: 0,
    }));
    const connectorConfig = loadConfig(kit.dir);
    const config = loadRuntimeConfig(kit.dir, connectorConfig);
    const p = createProactive({
      root: kit.dir, config, connectorConfig, cli: (a) => connector(config.connector.command, a, { cwd: kit.dir }), queue: createQueue(runtimePaths(kit.dir).queue),
    });
    const engine = createEngine({ root: kit.dir, config, connectorConfig, hooks: p.hooks });
    for (const id of ['M1', 'M2']) wake({ root: kit.dir, file: kit.path(`requests/${requestFile(id)}`), kind: 'question' });
    engine.tick();
    await engine.idle();

    // M2 got the reply; M1, merged into it, was marked ✅ and its request file says answered.
    const texts = () => kit.sends().filter((s) => s.content.text !== undefined);
    assert.equal(texts()[0].quoted.id, 'M2');
    assert.ok(kit.sends().some((s) => s.content.react && s.content.react.text === '✅' && s.content.react.key.id === 'M1'));
    assert.match(fs.readFileSync(kit.path(`requests/${requestFile('M1')}`), 'utf8'), /^Status: answered/m);
    // The draft went to Mike with notify (prefix, no quote), then the poll.
    const shown = texts().find((s) => /asked me to send this to Supplier Co/.test(s.content.text));
    assert.equal(shown.jid, MIKE_PN);
    assert.equal(shown.quoted, undefined);
    assert.match(shown.content.text, /^Acme: Mike asked me to send this to Supplier Co/);
    const poll = kit.sends().find((s) => s.content.poll);
    assert.deepEqual(poll.content.poll.values, ['Send it', 'Edit it first', 'Skip for now']);
    assert.equal(kit.sends().filter((s) => s.jid === SUPPLIER).length, 0, 'nothing to the supplier yet');

    kit.queue([dm(MIKE_PN, 'M3', '1')]);
    await waitUntil(() => requestFile('M3'), { what: 'answer request file' });
    wake({ root: kit.dir, file: kit.path(`requests/${requestFile('M3')}`), kind: 'question' });
    engine.tick();
    await engine.idle();
    const out = kit.sends().filter((s) => s.jid === SUPPLIER);
    assert.equal(out.length, 1);
    assert.equal(out[0].content.text, 'Hi, please deliver 40 bags of concrete Thursday 7am. Thanks, Acme', 'exactly the approved text');
    const confirm = texts().at(-1);
    assert.equal(confirm.quoted.id, 'M3');
    assert.match(confirm.content.text, /Sent to Supplier Co\./);
    assert.equal(fs.readFileSync(kit.path('claude.log'), 'utf8').trim().split('\n').length, 1, 'the "1" needed no model run');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await listener.stop();
    kit.cleanup();
  }
});
