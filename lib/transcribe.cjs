'use strict';
/**
 * Voice notes as text (owner mode, muse-config.json "transcribe"). Each audio
 * attachment saved for a request is run once through transcribe.command, an
 * argv list with "{file}" where the audio file goes, e.g.
 *
 *   ["whisper-cli", "-m", "/models/ggml-base.en.bin", "-nt", "-f", "{file}"]
 *
 * No shell is involved. Its standard output, trimmed and capped, is the
 * transcript. A command still running after timeoutSeconds is killed (with
 * anything it started) and the note counts as not transcribed, so a stuck
 * transcriber holds up the request by at most that long.
 *
 * Modelled on runtime/lib/transcribe.cjs (the bot runtime's), which is not
 * shared: the connector is copied and run without runtime/.
 */

const path = require('path');
const { spawn } = require('child_process');

const TRANSCRIPT_MAX_CHARS = 4000;
// More output than any transcript needs is not kept.
const STDOUT_MAX_BYTES = 256 * 1024;

const isAudio = (mimetype) => /^audio\//i.test(String(mimetype || ''));

/**
 * Run the command on one file. Resolves { ok: true, text } or
 * { ok: false, reason } where reason never carries the command's output
 * (it may hold what was said): 'timeout', 'exit <code>', 'signal <name>',
 * 'empty', or the spawn error's code.
 */
function transcribeFile(command, file, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    try {
      child = spawn(command[0], command.slice(1).map((a) => a.split('{file}').join(file)), {
        stdio: ['ignore', 'pipe', 'ignore'],
        // Its own process group, so a timeout also stops whatever it started.
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      finish({ ok: false, reason: (e && e.code) || 'spawn failed' });
      return;
    }
    const chunks = [];
    let bytes = 0;
    child.stdout.on('data', (d) => {
      if (bytes >= STDOUT_MAX_BYTES) return;
      chunks.push(d);
      bytes += d.length;
    });
    child.on('error', (e) => finish({ ok: false, reason: (e && e.code) || 'spawn failed' }));
    child.on('close', (code, signal) => {
      if (code !== 0) { finish({ ok: false, reason: signal ? `signal ${signal}` : `exit ${code}` }); return; }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) { finish({ ok: false, reason: 'empty' }); return; }
      finish({ ok: true, text: text.length > TRANSCRIPT_MAX_CHARS ? `${text.slice(0, TRANSCRIPT_MAX_CHARS)}…` : text });
    });
    timer = setTimeout(() => {
      // Resolved now, not on 'close': a grandchild holding the pipe open must not hold up the request.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      child.stdout.destroy();
      finish({ ok: false, reason: 'timeout' });
    }, timeoutMs);
  });
}

/**
 * Add a `transcript` to every saved audio attachment: the text, or null when
 * it could not be transcribed. Others are left as they are. Logs failures by
 * file name and reason only, never the transcript.
 */
async function transcribeAttachments(attachments, { transcribe, requestsDir, log = () => {} }) {
  if (!transcribe || !Array.isArray(transcribe.command) || !transcribe.command.length) return attachments;
  for (const a of attachments) {
    if (!a.file || !isAudio(a.mimetype)) continue;
    const r = await transcribeFile(transcribe.command, path.join(requestsDir, a.file), transcribe.timeoutSeconds * 1000);
    a.transcript = r.ok ? r.text : null;
    if (!r.ok) log(`warning: could not transcribe ${a.file} (${r.reason})`);
  }
  return attachments;
}

module.exports = { transcribeFile, transcribeAttachments, isAudio, TRANSCRIPT_MAX_CHARS };
