'use strict';
/**
 * Voice notes. Each audio attachment copied into the job folder is run through
 * transcribe.command (runtime-config.json), an argv list with "{file}" where
 * the audio file goes, e.g.
 *
 *   ["whisper-cli", "-m", "/models/ggml-base.en.bin", "-nt", "-f", "{file}"]
 *
 * Its standard output is the transcript, saved next to the audio as
 * transcript-<message id>.txt. No command configured, or a failure: the run
 * is told plainly that it could not hear that note. No shell is involved.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { readRequest } = require('./request.cjs');

const isAudio = (mimetype) => /^audio\//i.test(String(mimetype || ''));

function runCommand(argv, file, timeoutMs) {
  return new Promise((resolve) => {
    let out = ''; let err = '';
    let child;
    try {
      child = spawn(argv[0], argv.slice(1).map((a) => a.split('{file}').join(file)), { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { resolve({ ok: false, error: e.message }); return; }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { err += e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = out.trim();
      resolve(code === 0 && text ? { ok: true, text } : { ok: false, error: (err || `exit ${code}`).trim().slice(-300) });
    });
  });
}

/**
 * Transcribe the voice notes of a job. Returns { transcripts: [file names],
 * unheard: [message ids] }.
 */
async function transcribeJob({ dir, requests, config, log = () => {} }) {
  const transcripts = [];
  const unheard = [];
  for (const job of requests) {
    for (const a of readRequest(job.requestFile).attachments) {
      if (!isAudio(a.mimetype)) continue;
      const audio = path.join(dir, a.file);
      if (!fs.existsSync(audio)) { unheard.push(job.promptId); continue; }
      if (!config.transcribe.command) { unheard.push(job.promptId); continue; }
      const r = await runCommand(config.transcribe.command, audio, config.transcribe.timeoutSeconds * 1000);
      if (!r.ok) {
        log(`could not transcribe ${a.file}: ${r.error}`);
        unheard.push(job.promptId);
        continue;
      }
      const name = `transcript-${job.promptId}.txt`;
      fs.writeFileSync(path.join(dir, name), `${r.text}\n`, { mode: 0o600 });
      transcripts.push(name);
    }
  }
  return { transcripts, unheard };
}

module.exports = { transcribeJob, isAudio };
