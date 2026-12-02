'use strict';
/**
 * send --video (bot runtime, phase 5): an .mp4 can go as a playable video.
 * Opt-in only: without the flag an .mp4 still goes as a file, as before.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createKit, QR_LINKED } = require('./helpers/harness.cjs');

const GROUP = '120363000000000099@g.us';

function withKit(fn) {
  const kit = createKit({ creds: QR_LINKED });
  try { return fn(kit); } finally { kit.cleanup(); }
}

function clip(kit, name = 'clip.mp4') {
  const file = kit.path(name);
  fs.writeFileSync(file, 'MP4-BYTES');
  return file;
}

test('send --video: an .mp4 goes as a playable video with its caption', () => withKit((kit) => {
  const r = kit.cli(['send', '--jid', GROUP, '--file', clip(kit), '--video', '--caption', 'site walk']);
  assert.equal(r.exit, 0, r.stderr);
  assert.equal(r.result.kind, 'video');
  const [sent] = kit.sends();
  assert.equal(sent.content.mimetype, 'video/mp4');
  assert.equal(sent.content.caption, 'site walk');
  assert.equal(Buffer.from(sent.content.video.data).toString(), 'MP4-BYTES');
  assert.equal(sent.content.document, undefined);
}));

test('send: without --video an .mp4 still goes as a file (unchanged)', () => withKit((kit) => {
  const r = kit.cli(['send', '--jid', GROUP, '--file', clip(kit)]);
  assert.equal(r.exit, 0, r.stderr);
  assert.equal(r.result.kind, 'document');
  assert.equal(kit.sends()[0].content.video, undefined);
}));

test('send --video: refused for anything but an .mp4 file', () => withKit((kit) => {
  for (const args of [['--text', 'hi', '--video'], ['--file', clip(kit, 'still.png'), '--video']]) {
    const r = kit.cli(['send', '--jid', GROUP, ...args]);
    assert.equal(r.exit, 1);
    assert.match(r.stderr, /--video needs an \.mp4 file/);
  }
  assert.equal(kit.sends().length, 0);
}));
