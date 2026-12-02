'use strict';
/** Phase 6: voice notes are transcribed by a configurable command before the run. */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createRuntimeKit, drain } = require('./kit.cjs');
const { wake } = require('../../runtime/bin/wake.cjs');
const { loadRuntimeConfig } = require('../../runtime/lib/config.cjs');

const FAKE = path.join(__dirname, 'fake-transcriber.cjs');
const REPLY = { runs: [{ steps: [{ write: { 'a.txt': 'On it.' } }, { tool: ['reply', '--text-file', 'a.txt'] }] }] };
const VOICE = { name: 'V1.ogg', mimetype: 'audio/ogg; codecs=opus', body: 'OGGDATA' };

async function runVoice(runtime, env = {}) {
  const kit = createRuntimeKit({ runtime, script: REPLY });
  Object.assign(process.env, env);
  try {
    const req = kit.request({ id: 'V1', text: '[media: audioMessage]', attachments: [VOICE] });
    wake({ root: kit.root, file: req.file, kind: 'question', now: kit.now() });
    kit.advance(10000);
    await drain(kit, kit.engine());
    const call = kit.claudeCalls()[0];
    const argv = call.argv;
    return {
      kit, jobDir: call.jobDir,
      instructions: fs.readFileSync(argv[argv.indexOf('--append-system-prompt-file') + 1], 'utf8'),
    };
  } finally {
    delete process.env.FAKE_TRANSCRIBE_FAIL;
  }
}

test('voice: a voice note is transcribed into the job folder and the run is told to read it', async () => {
  const { kit, jobDir, instructions } = await runVoice({ transcribe: { command: [process.execPath, FAKE, '{file}'] } });
  try {
    assert.equal(fs.readFileSync(path.join(jobDir, 'transcript-V1.txt'), 'utf8'), 'Can you order 40 bags of concrete for Thursday (7 bytes)\n');
    assert.match(instructions, /Voice notes were transcribed for you: `transcript-V1\.txt`/);
    assert.doesNotMatch(instructions, /cannot hear/);
    assert.equal(kit.runs().at(-1).outcome, 'answered');
  } finally { kit.cleanup(); }
});

test('voice: with no transcriber, or when it fails, the run is told it cannot hear the note', async () => {
  for (const [runtime, env] of [[{}, {}], [{ transcribe: { command: [process.execPath, FAKE, '{file}'] } }, { FAKE_TRANSCRIBE_FAIL: '1' }]]) {
    const { kit, jobDir, instructions } = await runVoice(runtime, env);
    try {
      assert.equal(fs.existsSync(path.join(jobDir, 'transcript-V1.txt')), false);
      assert.match(instructions, /You cannot hear voice notes, and one in this job could not be transcribed/);
      assert.ok(fs.existsSync(path.join(jobDir, 'files', 'V1', 'V1.ogg')), 'the audio itself is still in the job folder');
    } finally { kit.cleanup(); }
  }
});

test('voice: transcribe.command must say where the file goes', () => {
  const kit = createRuntimeKit();
  try {
    fs.writeFileSync(kit.p('runtime-config.json'), JSON.stringify({ transcribe: { command: ['whisper-cli', '-f'] } }));
    assert.throws(() => loadRuntimeConfig(kit.root, { mode: 'bot', expireAfterMinutes: 30 }), /\{file\}/);
  } finally { kit.cleanup(); }
});

// ---------------------------------------------------------------- runtime/bin/transcribe-whisper.cjs

const { spawnSync } = require('child_process');
const WRAPPER = path.join(__dirname, '..', '..', 'runtime', 'bin', 'transcribe-whisper.cjs');
const FAKE_WHISPER = path.join(__dirname, 'fake-whisper.cjs');
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('transcribe-whisper: Opus voice note -> 16 kHz mono WAV -> whisper-cli; the transcript on one line', { skip: !hasFfmpeg && 'needs ffmpeg' }, () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bot-whisper-'));
  try {
    const ogg = path.join(dir, 'note.ogg');
    assert.equal(spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', ogg]).status, 0);
    const model = path.join(dir, 'model.bin');
    fs.writeFileSync(model, 'x');
    const log = path.join(dir, 'w.json');
    const fakeCli = path.join(dir, 'whisper-cli');
    fs.writeFileSync(fakeCli, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_WHISPER}" "$@"\n`, { mode: 0o755 });
    const run = (args, env = {}) => spawnSync(process.execPath, [WRAPPER, '--whisper', fakeCli, ...args], { encoding: 'utf8', env: { ...process.env, FAKE_WHISPER_LOG: log, ...env } });

    const r = run(['--model', model, ogg]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'Can you order 40 bags of concrete?\n');
    const { argv, ok } = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.equal(ok, true);
    assert.deepEqual(argv.slice(0, 6), ['-m', model, '-l', 'auto', '-nt', '-np']);

    assert.match(run(['--model', path.join(dir, 'missing.bin'), ogg]).stderr, /--model must name a whisper.cpp model file/);
    assert.match(run(['--model', model, '--language', 'fr;rm', ogg]).stderr, /--language must be/);
    assert.match(run(['--model', model, path.join(dir, 'nope.ogg')]).stderr, /ffmpeg could not read the audio/);
    const silent = run(['--model', model, ogg], { FAKE_WHISPER_SILENT: '1' });
    assert.equal(silent.status, 1, 'no speech is a failure, so the run is told it could not hear the note');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
