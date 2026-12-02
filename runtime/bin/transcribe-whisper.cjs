#!/usr/bin/env node
'use strict';
/**
 * A transcribe.command for whisper.cpp. WhatsApp voice notes are Ogg/Opus,
 * which whisper-cli does not read, so: ffmpeg -> 16 kHz mono WAV in a temp
 * folder -> whisper-cli -> the transcript on stdout. No shell involved.
 *
 *   "transcribe": { "command": ["/path/to/node", "/path/to/runtime/bin/transcribe-whisper.cjs",
 *                               "--model", "/path/to/ggml-large-v3-turbo.bin", "{file}"] }
 *
 * Options: --model <ggml .bin> (required), --language <code|auto> (default auto),
 * --whisper <whisper-cli path>, --ffmpeg <ffmpeg path> (default: found on PATH
 * or in /opt/homebrew/bin, /usr/local/bin, since launchd's PATH is short).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function find(name) {
  const dirs = [...String(process.env.PATH || '').split(':'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean);
  for (const d of dirs) { const f = path.join(d, name); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ } }
  return null;
}

function main(argv) {
  const opts = { language: 'auto' };
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    if (['--model', '--language', '--whisper', '--ffmpeg'].includes(argv[i])) opts[argv[i].slice(2)] = argv[++i];
    else files.push(argv[i]);
  }
  const fail = (m) => { process.stderr.write(`transcribe-whisper: ${m}\n`); return 1; };
  if (files.length !== 1) return fail('give exactly one audio file');
  if (!opts.model || !fs.existsSync(opts.model)) return fail(`--model must name a whisper.cpp model file (${opts.model || 'none given'})`);
  if (!/^(auto|[a-z]{2,3})$/.test(opts.language)) return fail('--language must be "auto" or a language code like "en"');
  const ffmpeg = opts.ffmpeg || find('ffmpeg');
  const whisper = opts.whisper || find('whisper-cli');
  if (!ffmpeg) return fail('ffmpeg not found');
  if (!whisper) return fail('whisper-cli not found (brew install whisper.cpp)');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-voice-'));
  try {
    const wav = path.join(tmp, 'audio.wav');
    const c = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', files[0], '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], { encoding: 'utf8', timeout: 60000 });
    if (c.status !== 0) return fail(`ffmpeg could not read the audio: ${(c.stderr || '').trim().slice(-200)}`);
    const w = spawnSync(whisper, ['-m', opts.model, '-l', opts.language, '-nt', '-np', '-f', wav], { encoding: 'utf8', timeout: 600000, maxBuffer: 16 * 1024 * 1024 });
    if (w.status !== 0) return fail(`whisper-cli failed: ${(w.stderr || '').trim().slice(-200)}`);
    const text = String(w.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean).join(' ').trim();
    if (!text) return fail('no speech found');
    process.stdout.write(`${text}\n`);
    return 0;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main };
