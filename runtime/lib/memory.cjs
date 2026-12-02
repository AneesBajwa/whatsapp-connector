'use strict';
/**
 * Per-chat memory that every model tier reads, so a job can change tier (or
 * a new run start) without losing the thread:
 *
 *   runtime-data/memory/<chat>/notes.md   facts worth keeping (the model edits it)
 *   runtime-data/memory/<chat>/prefs.md   how the person likes things done (the model edits it)
 *   runtime-data/memory/<chat>/log/YYYY-MM-DD.md   one line per job, written by the runtime
 */

const fs = require('fs');
const path = require('path');

const chatDirName = (chat) => String(chat).replace(/[^A-Za-z0-9._-]/g, '_');

function ensureChat(memoryRoot, chat) {
  const dir = path.join(memoryRoot, chatDirName(chat));
  fs.mkdirSync(path.join(dir, 'log'), { recursive: true, mode: 0o700 });
  const seed = (name, title) => {
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) fs.writeFileSync(f, `# ${title}\n\n`, { mode: 0o600 });
  };
  seed('notes.md', 'Notes (facts worth keeping)');
  seed('prefs.md', 'Preferences (how this person likes things done)');
  return dir;
}

const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

function logJob(memoryRoot, chat, { at, from, prompt, reply, tier }) {
  const dir = ensureChat(memoryRoot, chat);
  const d = new Date(at);
  const file = path.join(dir, 'log', `${d.toISOString().slice(0, 10)}.md`);
  const who = oneLine(String(from || 'someone').replace(/\s*<[^>]*>\s*$/, '').replace(/\s*\((allowed sender|this assistant)[^)]*\)\s*$/, ''), 60);
  fs.appendFileSync(file, `- ${d.toISOString().slice(11, 16)}Z ${who}: "${oneLine(prompt, 300)}" -> ${oneLine(reply, 500)} [${tier}]\n`, { mode: 0o600 });
  return file;
}

module.exports = { ensureChat, logJob, chatDirName };
