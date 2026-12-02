#!/usr/bin/env node
'use strict';
// Stands in for a speech-to-text command: prints a transcript for the file it is given.
// FAKE_TRANSCRIBE_FAIL=1 makes it fail.
const fs = require('fs');
const file = process.argv[2];
if (process.env.FAKE_TRANSCRIBE_FAIL === '1' || !fs.existsSync(file)) { process.stderr.write('cannot decode\n'); process.exit(1); }
process.stdout.write(`Can you order 40 bags of concrete for Thursday (${fs.statSync(file).size} bytes)\n`);
