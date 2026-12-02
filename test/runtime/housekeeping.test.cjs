'use strict';
/**
 * Housekeeping: logs rotated by size (copy then truncate in place, a fixed
 * number of old copies), job folders past jobsKeepDays removed with their
 * chats remembered, so a returning sender is not greeted as new.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHousekeeping, rotate, chatOf } = require('../../runtime/lib/housekeeping.cjs');
const { runtimePaths } = require('../../runtime/lib/config.cjs');
const { createRuntimeKit, drain, SARA } = require('./kit.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');

const SARA_FROM = 'Sara (allowed sender, member) <14165550124@s.whatsapp.net>';
const DAY = 86400000;

test('rotate: copies over the size to .1, shifts older copies, keeps logKeep, truncates the live file in place', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-'));
  try {
    const f = path.join(dir, 'a.log');
    fs.writeFileSync(f, 'x'.repeat(10));
    assert.equal(rotate(f, 100, 2), false, 'under the size: left alone');
    const fd = fs.openSync(f, 'a'); // as launchd holds it
    for (const gen of ['1', '2', '3']) {
      fs.writeFileSync(f, gen.repeat(200));
      assert.equal(rotate(f, 100, 2), true);
    }
    fs.writeSync(fd, 'after');
    fs.closeSync(fd);
    assert.equal(fs.readFileSync(f, 'utf8'), 'after', 'the open handle writes on at the start of the emptied file');
    assert.equal(fs.readFileSync(`${f}.1`, 'utf8'), '3'.repeat(200));
    assert.equal(fs.readFileSync(`${f}.2`, 'utf8'), '2'.repeat(200));
    assert.ok(!fs.existsSync(`${f}.3`), 'only logKeep copies');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('jobs: folders past jobsKeepDays removed, newer kept, their chats remembered in seen-chats.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-'));
  try {
    const paths = runtimePaths(root);
    fs.mkdirSync(paths.jobs, { recursive: true });
    const now = Date.parse('2026-12-02T12:00:00Z');
    const mk = (name, ageDays) => { const d = path.join(paths.jobs, name); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'request.md'), 'x'); const t = (now - ageDays * DAY) / 1000; fs.utimesSync(d, t, t); };
    mk('20261001T000000Z-14165550124_s.whatsapp.net__AAA-haiku', 60);
    mk('20261101T000000Z-group_g.us__BBB-sonnet', 31);
    mk('20261130T000000Z-14165550124_s.whatsapp.net__CCC-haiku', 2);
    assert.equal(chatOf('20261001T000000Z-14165550124_s.whatsapp.net__AAA-haiku'), '14165550124_s.whatsapp.net');
    const logs = [];
    const h = createHousekeeping({ root, paths, settings: { logMaxMB: 10, logKeep: 3, jobsKeepDays: 30 }, log: (m) => logs.push(m), now: () => now });
    assert.deepEqual(h.run(), { rotated: 0, removed: 2 });
    assert.deepEqual(fs.readdirSync(paths.jobs), ['20261130T000000Z-14165550124_s.whatsapp.net__CCC-haiku']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(paths.data, 'seen-chats.json'), 'utf8')), ['14165550124_s.whatsapp.net', 'group_g.us']);
    assert.ok(h.seen('group_g.us'));
    assert.match(logs.join('\n'), /removed 2 job folder\(s\) older than 30 days/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a sender whose old jobs were removed is not greeted as new', async () => {
  const kit = createRuntimeKit({ script: { runs: [{ steps: [{ write: { 'a.txt': 'ok' } }, { tool: ['reply', '--text-file', 'a.txt'] }] }] } });
  try {
    const e = kit.engine();
    fs.mkdirSync(kit.paths.data, { recursive: true });
    const key = String(SARA).replace(/@/g, '_');
    fs.writeFileSync(path.join(kit.paths.data, 'seen-chats.json'), JSON.stringify([key]));
    wake({ root: kit.root, file: kit.request({ id: 'R1', chat: SARA, text: 'hi again', from: SARA_FROM }).file, kind: 'question', now: kit.now() });
    kit.advance(10000);
    await drain(kit, e);
    const d = fs.readdirSync(kit.paths.jobs)[0];
    assert.ok(d.includes(`-${key}__`), `job key uses ${key} (${d})`);
    assert.doesNotMatch(fs.readFileSync(path.join(kit.paths.jobs, d, 'instructions.md'), 'utf8'), /## First message/);
  } finally { kit.cleanup(); }
});
