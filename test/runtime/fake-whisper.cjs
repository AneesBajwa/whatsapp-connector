#!/usr/bin/env node
'use strict';
// Stands in for whisper-cli: checks it was given a 16 kHz mono 16-bit WAV, logs
// its arguments to $FAKE_WHISPER_LOG, and prints a two-line transcript.
const fs = require('fs');
const argv = process.argv.slice(2);
const wav = fs.readFileSync(argv[argv.indexOf('-f') + 1]);
const ok = wav.toString('ascii', 0, 4) === 'RIFF' && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 16000 && wav.readUInt16LE(34) === 16;
if (process.env.FAKE_WHISPER_LOG) fs.writeFileSync(process.env.FAKE_WHISPER_LOG, JSON.stringify({ argv, ok }));
if (!ok) { process.stderr.write('not a 16 kHz mono wav\n'); process.exit(2); }
process.stdout.write(process.env.FAKE_WHISPER_SILENT ? '\n' : '\n Can you order 40 bags\n of concrete?\n');
