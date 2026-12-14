'use strict';
/**
 * Commands that run against an open session. The one-shot CLI and the
 * listener both call runCommand(), so a command returns the same JSON and
 * exit code whichever process runs it.
 *
 * Each command returns { exit, out: [json objects for stdout], err: [lines for stderr] }.
 */

const fs = require('fs');
const path = require('path');
const { hasMedia } = require('./message-store.cjs');
const { sendAndStore, resolveRecipient, sendReaction, reactionKey, isSingleEmoji, downloadMedia } = require('./actions.cjs');
const { replyToPrompt, escalatePrompt, pollPrompt, noteReaction, changeWatchlist, hasPrefix, withPrefix } = require('./prompts.cjs');
const { selfTestState, tagKey } = require('./selftest.cjs');
const { saveWatchlist, ownerExtra, JID_PATTERN } = require('./config.cjs');
const { NO_AUDIT } = require('./audit.cjs');
const { backfill } = require('./backfill.cjs');
const { mediaInfo } = require('./media.cjs');
const { prepareNotify, readPoll } = require('./notify.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// WhatsApp's own limits: edits within 15 minutes of sending, delete for
// everyone within about 2.5 days. Later attempts are refused here rather
// than sent and silently ignored by the phones.
const EDIT_WINDOW_S = 15 * 60;
const DELETE_WINDOW_S = 60 * 3600;
const EDITABLE_TYPES = new Set(['conversation', 'extendedTextMessage']);

function readOptions(args, defaults = { days: 30, limit: 2000 }) {
  const days = Number.isFinite(args.days) && args.days > 0 ? args.days : defaults.days;
  const limit = Number.isFinite(args.limit) && args.limit > 0 ? Math.floor(args.limit) : defaults.limit;
  return { days, limit };
}

/**
 * A stored message as `read` and `search` print it: no raw payload or
 * internal fields. `reactions` is always present (empty when there are
 * none), so a caller can tell "no reactions" from an older connector that
 * never reported them.
 */
function presentMessage(store, m, extras = {}) {
  const { timestampUnix, raw, senderAltJid, pollUpdates, sentByConnector, reactions, ...rest } = m;
  const out = {
    ...rest,
    senderName: rest.senderName || store.contactName(rest.senderJid) || store.contactName(senderAltJid) || null,
    reactions: store.reactionList(m),
    ...extras,
  };
  const poll = store.pollTally(m);
  if (poll) out.poll = poll;
  if (sentByConnector) out.sentByConnector = true;
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

function buildReadResult(store, jid, { days, limit, notDrained = false, present = (m) => presentMessage(store, m), hide = null }) {
  const cutoffUnix = Math.floor(Date.now() / 1000) - days * 86400;
  const all = hide ? store.chatMessages(jid).filter((m) => !hide(m)) : store.chatMessages(jid);
  const inRange = all.filter((m) => m.timestampUnix >= cutoffUnix);
  // Partial when full coverage cannot be confirmed: offline delivery not
  // finished, nothing stored, or the oldest stored message is newer than the cutoff.
  const partial = notDrained || all.length === 0 || all[0].timestampUnix > cutoffUnix;
  const truncated = inRange.length > limit;
  const window = truncated ? inRange.slice(inRange.length - limit) : inRange;
  const messages = window.map(present);
  return {
    jid,
    days,
    messages,
    count: messages.length,
    totalInRange: inRange.length,
    truncated,
    oldestTimestamp: messages.length ? messages[0].timestamp : null,
    partial,
  };
}

/**
 * Resolve the filename for a downloaded message. An explicit --out wins.
 * Otherwise the message's own filename is sanitized to its basename (a
 * sender-controlled filename must never carry path separators), else a
 * generated <jid>_<id>.<ext> name is used. Auto-derived names never
 * overwrite: a counter is appended while the name exists.
 */
function resolveDownloadFileName({ jid, id, mediaFileName, ext, out, exists = fs.existsSync }) {
  if (out) return out;
  let name = mediaFileName
    ? path.basename(mediaFileName)
    : `${jid.replace(/[^A-Za-z0-9]/g, '_')}_${id}.${ext}`;
  if (!name || name === '.' || name === '..') {
    name = `${jid.replace(/[^A-Za-z0-9]/g, '_')}_${id}.${ext}`;
  }
  if (exists(name)) {
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const suffix = dot > 0 ? name.slice(dot) : '';
    let n = 1;
    while (exists(`${base}-${n}${suffix}`)) n++;
    name = `${base}-${n}${suffix}`;
  }
  return name;
}

const fold = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Messages containing every word of the query (any case, any accents), newest first. */
function searchStore(store, { query, jid = null, days, limit }) {
  const terms = fold(query).split(/\s+/).filter(Boolean);
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const hits = [];
  const lists = jid ? [store.chatMessages(jid)] : store.chatJids().map((j) => store.messages(j));
  for (const list of lists) {
    for (const m of list) {
      if (m.timestampUnix >= cutoff && terms.every((t) => fold(m.text).includes(t))) hits.push(m);
    }
  }
  hits.sort((a, b) => b.timestampUnix - a.timestampUnix);
  const results = hits.slice(0, limit).map((m) => ({ ...presentMessage(store, m), chatName: store.chatName(m.chatJid) }));
  return { query, jid, days, results, count: results.length, totalMatches: hits.length, truncated: hits.length > limit };
}

/**
 * Argument problems that need no session: checked by the CLI before it
 * connects, and again by runCommand. Returns an error line or null.
 */
function validateArgs(command, args) {
  if (command === 'pair' && !String(args.phone || '').replace(/\D/g, '')) return 'pair requires --phone <number with country code, digits only>, or use pair-qr';
  if (command === 'react') {
    if (!args.jid || !args.id) return 'react requires --jid <jid> --id <message-id> --emoji <emoji>';
    if (!isSingleEmoji(args.emoji)) return 'react: --emoji must be a single emoji';
  }
  if (command === 'escalate') {
    if (!args.jid || !args.id) return 'escalate requires --jid <jid> --id <prompt-message-id> (--text "what to check" | --text-file <path>)';
    if (!args.text || !String(args.text).trim()) return 'escalate requires --text "what to check" or --text-file <path>';
  }
  if (command === 'reply') {
    if (!args.jid || !args.id) return 'reply requires --jid <jid> --id <prompt-message-id> --text "..."';
    if (!args.text || !String(args.text).trim()) return 'reply requires --text "..."';
  }
  if (command === 'edit') {
    if (!args.jid || !args.id) return 'edit requires --jid <jid> --id <message-id> (--text "..." | --text-file <path>)';
    if (!args.text || !String(args.text).trim()) return 'edit requires --text "..." or --text-file <path>';
  }
  if (command === 'delete' && (!args.jid || !args.id)) return 'delete requires --jid <jid> --id <message-id>';
  if (command === 'poll' && (!args.jid || !args.id || !args.pollFile)) return 'poll requires --jid <chat> --id <prompt message id> --poll-file <json {"question", "options"}>';
  if (command === 'search' && !(args.query && String(args.query).trim())) return 'search requires --query "words" or --query-file <path> [--jid <jid>] [--days 90] [--limit 50]';
  if (command === 'delivery') {
    const sub = args._[1] || 'status';
    if (!['status', 'report', 'flush'].includes(sub)) return 'delivery requires status, report [--since <ISO time>] [--limit N], or flush';
    if (args.since && !Number.isFinite(Date.parse(args.since)) && !Number.isFinite(Number(args.since))) return 'delivery report: --since must be an ISO time';
  }
  if (command === 'watchlist') {
    const sub = args._[1];
    if (!['list', 'add', 'remove'].includes(sub)) return 'watchlist requires list, add --jid <jid> [--name "..."], or remove --jid <jid>';
    if (sub !== 'list' && !(args.jid && JID_PATTERN.test(args.jid))) return `watchlist ${sub} requires a valid --jid`;
  }
  return null;
}

const TYPING_STATUSES = new Set(['received', 'pending', 'in_progress']);
// Bot mode `progress`: per prompt, at most this many new messages (status lines
// and screenshots) and edits; they do not count toward sendsPerHour / editsPerHour.
const PROGRESS_MAX_SENDS = 40;
const PROGRESS_MAX_EDITS = 150;
const PROGRESS_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const progressKey = (id) => `progress:${id}`;

/**
 * Bot mode, or owner mode with ownerExtras.<key> on. In owner mode these send
 * as the owner's own account, so each is off unless switched on.
 */
function extraRefusal(command, config, key) {
  if (config && (config.mode === 'bot' || ownerExtra(config, key))) return null;
  return `${command}: only available in bot mode, or in owner mode with "ownerExtras": { "${key}": true } in muse-config.json`;
}

async function runCommand(rt, command, args, {
  cwd = process.cwd(), book = null, config = null, root = rt.paths.root, audit = NO_AUDIT, onWatchlistChange = null,
} = {}) {
  const res = { exit: 0, out: [], err: [] };
  const done = (obj, exit = 0) => { if (obj) res.out.push(obj); res.exit = exit; return res; };
  const fail = (line, exit = 1) => { res.err.push(line); res.exit = exit; return res; };
  const { store, diag } = rt;

  if (command === 'status') {
    return done({
      connected: rt.connectionState === 'open', proxyConfigured: rt.proxyConfigured, me: rt.me(), diag,
      // How prompts are accepted. In bot mode, how many senders may prompt (not who).
      ...(config ? {
        mode: config.mode,
        assistantName: config.assistantName,
        ...(config.mode === 'bot' && config.bot ? { allowedSenders: config.bot.allowedSenders.length } : {}),
      } : {}),
    });
  }

  if (command === 'sync') {
    return done({ synced: rt.offlineDrained, newMessages: diag.newMessages, diag });
  }

  if (command === 'chats') {
    let groups = null;
    for (let attempt = 1; attempt <= 2 && !groups; attempt++) {
      try {
        groups = await rt.sock.groupFetchAllParticipating();
        delete diag.groupFetchError;
      } catch (e) {
        diag.groupFetchError = e && e.message ? e.message : String(e);
        if (attempt < 2) await sleep(2000);
      }
    }
    if (groups) {
      store.upsertGroups(groups);
      diag.groupsFromServer = Object.keys(groups).length;
    }
    store.flush();
    const chats = store.chatList();
    return done({ chats, count: chats.length, diag });
  }

  if (command === 'read') {
    if (!args.jid) return fail('read requires --jid <jid>');
    const { days, limit } = readOptions(args);
    // This read's own outcome goes into this response only: the listener's
    // diag is shared with everything else running at the same time.
    let outcome = {};
    if (!args.noBackfill) {
      const waitOk = Number.isFinite(args.backfillWait) && args.backfillWait >= 0;
      outcome = await backfill(rt, args.jid, {
        cutoffUnix: Math.floor(Date.now() / 1000) - days * 86400,
        ...(waitOk ? { pageWaitMs: args.backfillWait * 1000 } : {}),
      });
    }
    store.flush();
    const readDiag = {
      ...diag,
      storeMessages: store.chatMessages(args.jid).length,
      pendingItems: store.pendingCount(),
      ...(store.alias(args.jid) ? { aliasJid: store.alias(args.jid) } : {}),
      ...(outcome.impossible ? { backfillImpossible: outcome.impossible } : {}),
      ...(outcome.bootstrap ? { backfillBootstrap: outcome.bootstrap } : {}),
      ...(outcome.error ? { backfillError: outcome.error } : {}),
      ...(outcome.aliasLookupError ? { aliasLookupError: outcome.aliasLookupError } : {}),
    };
    // Bot mode: the runtime's progress messages (status lines, page screenshots) are not conversation.
    const hide = book ? (m) => book.marked(progressKey(m.id)) : null;
    return done({ ...buildReadResult(store, args.jid, { days, limit, notDrained: !rt.offlineDrained, hide }), diag: readDiag });
  }

  if (command === 'download') {
    const { jid, id } = args;
    if (!jid || !id) return fail('download requires --jid <jid> --id <message-id>');
    const find = () => { const f = store.findInChat(jid, id); return f ? f.entry : null; };
    let entry = find();
    if (!entry || !entry.raw) {
      await backfill(rt, jid, { targetId: id, maxPages: 40 });
      entry = find();
    }
    if (!entry || !entry.raw || !hasMedia(entry.raw.message)) {
      return fail(`download: message ${id} not found in ${jid} or has no media`);
    }
    const buffer = await downloadMedia(rt, entry.raw);
    const { mimetype, ext, fileName: mediaFileName } = mediaInfo(entry.raw.message);
    const name = resolveDownloadFileName({
      jid, id, mediaFileName, ext,
      out: args.out,
      exists: (n) => fs.existsSync(path.resolve(cwd, n)),
    });
    const file = path.resolve(cwd, name);
    fs.writeFileSync(file, buffer);
    return done({ downloaded: true, jid, id, file: name, bytes: buffer.length, mimetype });
  }

  // Hourly caps on anything sent outside the prompt flow (per connector, all chats).
  const capped = (kind, limit) => {
    if (!book || !Number.isFinite(limit)) return null;
    if (book.count(kind, '*') >= limit) return `${command}: hourly limit reached (${limit}); try again later`;
    return null;
  };
  const counted = (kind) => { if (book) { book.hit(kind, '*'); book.save(); } };

  if (command === 'send') {
    const over = capped('send', config && config.limits.sendsPerHour);
    if (over) return fail(over);
    if (!args.jid) return fail('send requires --jid <jid>');
    if (!args.text && !args.file) return fail('send requires --text "..." or --file <path>');
    if (args.video && (!args.file || path.extname(args.file).toLowerCase() !== '.mp4')) return fail('send: --video needs an .mp4 file (--file clip.mp4)');
    // Bare digits mean an individual chat (with country code); group JIDs and LIDs pass through as-is.
    const recipient = await resolveRecipient(rt, args.jid);
    if (recipient.error) return fail(recipient.error);
    const { jid } = recipient;
    // Waits for WhatsApp's ack: a refused 1:1 message must never be reported as sent.
    const deliver = async (kind, content, file) => {
      let result;
      try {
        result = await sendAndStore(rt, jid, content, { confirm: true });
      } catch (e) {
        if (e.code === 'SEND_REJECTED' || e.code === 'SEND_UNCONFIRMED') return fail(`send: ${e.message}`);
        throw e;
      }
      counted('send');
      return done({ sent: true, kind, jid, ...(file ? { file } : {}), id: result && result.key ? result.key.id : null });
    };
    if (args.file) {
      const file = path.resolve(cwd, args.file);
      if (!fs.existsSync(file)) return fail(`send: file not found: ${args.file}`);
      const buffer = fs.readFileSync(file);
      if (buffer.length > 100 * 1024 * 1024) {
        return fail(`send: file too large (${buffer.length} bytes); refusing files over 100 MB`);
      }
      const ext = path.extname(file).toLowerCase();
      const mimetype = ext === '.pdf' ? 'application/pdf'
        : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
          : ext === '.png' ? 'image/png'
            : 'application/octet-stream';
      const base = path.basename(file);
      if (args.video) {
        return deliver('video', { video: buffer, mimetype: 'video/mp4', caption: args.caption || undefined, fileName: base }, base);
      }
      if (mimetype === 'image/jpeg' || mimetype === 'image/png') {
        return deliver('image', { image: buffer, caption: args.caption || undefined, fileName: base }, base);
      }
      return deliver('document', { document: buffer, mimetype, fileName: base, caption: args.caption || undefined }, base);
    }
    return deliver('text', { text: args.text });
  }

  if (command === 'notify') {
    const n = prepareNotify({
      config, store, root, now: new Date(),
      args: { ...args, pollFile: args.pollFile ? path.resolve(cwd, args.pollFile) : undefined },
      text: args.text && String(args.text).trim() ? withPrefix(args.text, config ? config.replyPrefix : '') : null,
    });
    if (n.error) return fail(n.error, n.quiet ? 4 : 1);
    let result;
    try {
      result = await sendAndStore(rt, n.jid, n.content, { confirm: true });
    } catch (e) {
      if (e.code === 'SEND_REJECTED' || e.code === 'SEND_UNCONFIRMED') return fail(`notify: ${e.message}`);
      throw e;
    }
    n.log.add(Date.now());
    audit.record('notify', { chat: n.jid, kind: n.kind });
    return done({ sent: true, kind: n.kind, jid: n.jid, id: result && result.key ? result.key.id : null, ...(n.kind === 'text' ? { text: n.content.text } : { poll: n.content.poll.values }) });
  }

  if (command === 'self-test') {
    // Bot self-test (lib/selftest.cjs): a test prompt in this account's own
    // chat, tagged by id before it is sent so the prompt engine accepts it.
    if (!config || config.mode !== 'bot' || !config.bot || !config.bot.selfTest) return fail('self-test: only available with "bot": { "selfTest": true }');
    const st = selfTestState(config, rt);
    if (!st.on) return fail(`self-test: off: ${st.why}`);
    if (!book) return fail('self-test: no state book');
    const text = args.text && String(args.text).trim();
    if (!text) return fail('self-test requires --text "..." or --text-file <path>');
    if (text.length > 4000) return fail('self-test: the text is longer than 4000 characters');
    if (book.count('selftest', '*') >= 120) return fail('self-test: hourly limit reached (120)');
    const result = await sendAndStore(rt, st.pn, { text }, { confirm: true, onId: (id) => { book.mark(tagKey(id)); book.save(); } });
    book.hit('selftest', '*');
    book.save();
    audit.record('self-test', { chat: st.pn });
    return done({ sent: true, jid: st.pn, id: result && result.key ? result.key.id : null });
  }

  if (command === 'progress') {
    // Bot mode: what the runtime is doing on a prompt, in that prompt's chat
    // only: a status line (sent, then edited in place) or a page screenshot.
    // New messages only while the prompt is open; edits of this prompt's own
    // progress messages also after (the closing "Finished" line).
    // Owner mode (ownerExtras.progress): the same, as the owner's account, with the reply prefix.
    const refusal = extraRefusal('progress', config, 'progress');
    if (refusal) return fail(refusal);
    if (!args.jid || !args.id) return fail('progress requires --jid <chat> --id <prompt message id> (--text "..." [--edit <message id>] | --file <png|jpg> [--caption "..."])');
    const alt = store.alias(args.jid);
    const key = book && (book.prompt(`${args.jid}/${args.id}`) ? `${args.jid}/${args.id}` : alt && book.prompt(`${alt}/${args.id}`) ? `${alt}/${args.id}` : null);
    const record = key ? book.prompt(key) : null;
    if (!record || (!args.edit && !TYPING_STATUSES.has(record.status))) return fail(`progress: no open prompt ${args.id} in ${args.jid}`);
    const jid = record.chatJid || args.jid;
    const p = record.progress || { ids: [], sends: 0, edits: 0 };
    const prefix = config.replyPrefix || '';
    const keep = () => { book.setPrompt(key, { ...book.prompt(key), progress: p }); book.save(); };
    if (args.edit) {
      if (!p.ids.includes(args.edit)) return fail(`progress: ${args.edit} is not a progress message of prompt ${args.id}`);
      if (p.edits >= PROGRESS_MAX_EDITS) return fail(`progress: limit of ${PROGRESS_MAX_EDITS} edits per prompt reached`);
      const text = args.text && String(args.text).trim();
      if (!text) return fail('progress --edit needs --text "..."');
      const found = store.findInChat(jid, args.edit);
      if (!found || found.entry.deleted || !EDITABLE_TYPES.has(found.entry.type)) return fail(`progress: ${args.edit} cannot be edited`);
      if (Math.floor(Date.now() / 1000) - (found.entry.timestampUnix || 0) > EDIT_WINDOW_S) return fail(`progress: ${args.edit} is too old to edit`);
      const raw = found.entry.raw && found.entry.raw.key ? found.entry.raw.key : {};
      const finalText = withPrefix(text.slice(0, 1500), prefix);
      await sendAndStore(rt, found.jid, { text: finalText, edit: { remoteJid: raw.remoteJid || found.jid, id: args.edit, fromMe: true } });
      store.applyEdit(found.jid, args.edit, { conversation: finalText });
      store.flush();
      p.edits += 1;
      keep();
      return done({ edited: true, jid: found.jid, id: args.edit });
    }
    if (p.sends >= PROGRESS_MAX_SENDS) return fail(`progress: limit of ${PROGRESS_MAX_SENDS} messages per prompt reached`);
    let content;
    if (args.file) {
      const file = path.resolve(cwd, args.file);
      const ext = path.extname(file).toLowerCase();
      if (!['.png', '.jpg', '.jpeg'].includes(ext)) return fail('progress: --file must be a .png or .jpg image');
      if (!fs.existsSync(file)) return fail(`progress: file not found: ${args.file}`);
      const buffer = fs.readFileSync(file);
      if (buffer.length > PROGRESS_IMAGE_MAX_BYTES) return fail('progress: the image is over 5 MB');
      // Owner mode: an image without a caption still carries the prefix, so it never reads as the owner's own.
      const caption = args.caption && String(args.caption).trim() ? withPrefix(String(args.caption).trim().slice(0, 300), prefix)
        : config.mode !== 'bot' && prefix.trim() ? prefix.trim() : undefined;
      content = { image: buffer, caption, fileName: path.basename(file) };
    } else {
      const text = args.text && String(args.text).trim();
      if (!text) return fail('progress needs --text "..." or --file <image>');
      content = { text: withPrefix(text.slice(0, 1500), prefix) };
    }
    let id = null;
    // The id is recorded before the send, so the echo is hidden from context the moment it is stored.
    const result = await sendAndStore(rt, jid, content, { confirm: true, onId: (mid) => { id = mid; book.mark(progressKey(mid)); } });
    id = (result && result.key && result.key.id) || id;
    if (id) book.mark(progressKey(id));
    p.ids.push(id);
    p.sends += 1;
    keep();
    return done({ sent: true, jid, id, kind: args.file ? 'image' : 'text' });
  }

  if (command === 'typing') {
    // Bot mode: "typing..." while the runtime works on a prompt. Only in a chat
    // with an open prompt (never a chat the assistant was not asked in).
    // Owner mode (ownerExtras.typing): "typing..." shows as the owner.
    const refusal = extraRefusal('typing', config, 'typing');
    if (refusal) return fail(refusal);
    if (!args.jid || !args.id) return fail('typing requires --jid <chat> --id <prompt message id>');
    const alt = store.alias(args.jid);
    const record = book && (book.prompt(`${args.jid}/${args.id}`) || (alt ? book.prompt(`${alt}/${args.id}`) : null));
    // Stopping only needs the prompt to exist: it usually runs just after the reply closed it.
    if (!record || (!args.stop && !TYPING_STATUSES.has(record.status))) return fail(`typing: no open prompt ${args.id} in ${args.jid}`);
    if (!rt.sock || typeof rt.sock.sendPresenceUpdate !== 'function') return fail('typing: this connection cannot send a typing indicator');
    const jid = record.chatJid || args.jid;
    // The socket connects without marking the account online, and WhatsApp
    // shows "typing..." only for an online account: the bot's number goes
    // online when it starts typing, and offline again when it stops (as at connect).
    if (!args.stop) await rt.sock.sendPresenceUpdate('available');
    await rt.sock.sendPresenceUpdate(args.stop ? 'paused' : 'composing', jid);
    if (args.stop) await rt.sock.sendPresenceUpdate('unavailable');
    return done({ typing: !args.stop, jid });
  }

  if (command === 'poll') {
    // Owner mode (ownerExtras.polls): one single-choice poll in the chat of an
    // open prompt, counted as one of its replies. Bot mode has notify instead.
    if (config && config.mode === 'bot') return fail('poll: not available in bot mode; use notify --poll-file (to a principal) instead');
    const refusal = extraRefusal('poll', config, 'polls');
    if (refusal) return fail(refusal);
    const problem = validateArgs(command, args);
    if (problem) return fail(problem);
    if (!book) return fail('poll: prompt state is not available');
    const r = readPoll(path.resolve(cwd, args.pollFile), 'poll');
    if (r.error) return fail(r.error);
    const out = await pollPrompt({ rt, book, config, jid: args.jid, id: args.id, poll: r.poll, audit });
    res.out.push(...out.out);
    res.err.push(...out.err);
    res.exit = out.exit;
    return res;
  }

  if (command === 'edit' || command === 'delete') {
    const problem = validateArgs(command, args);
    if (problem) return fail(problem);
    const over = capped('edit', config && config.limits.editsPerHour);
    if (over) return fail(over);
    const found = store.findInChat(args.jid, args.id);
    if (!found) return fail(`${command}: message ${args.id} is not in the store for ${args.jid}`);
    const entry = found.entry;
    // Only what the connector itself sent: never the owner's own messages
    // typed on the phone, and never anyone else's.
    if (!entry.sentByConnector) return fail(`${command}: message ${args.id} was not sent by the connector; only its own messages can be ${command === 'edit' ? 'edited' : 'deleted'}`);
    if (entry.deleted) return fail(`${command}: message ${args.id} is already deleted`);
    const ageS = Math.floor(Date.now() / 1000) - (entry.timestampUnix || 0);
    const raw = entry.raw && entry.raw.key ? entry.raw.key : {};
    const key = { remoteJid: raw.remoteJid || found.jid, id: args.id, fromMe: true };
    if (command === 'edit') {
      if (!EDITABLE_TYPES.has(entry.type)) return fail(`edit: only text messages can be edited (this one is ${entry.type || 'unknown'})`);
      if (ageS > EDIT_WINDOW_S) return fail(`edit: WhatsApp only allows edits within ${EDIT_WINDOW_S / 60} minutes of sending; this message is ${Math.round(ageS / 60)} minutes old`);
      // Keep the reply prefix on an edited reply.
      const prefix = config && config.replyPrefix;
      const text = String(args.text).trim();
      const finalText = prefix && hasPrefix(entry.text, prefix) ? withPrefix(text, prefix) : text;
      await sendAndStore(rt, found.jid, { text: finalText, edit: key });
      counted('edit');
      store.applyEdit(found.jid, args.id, { conversation: finalText });
      store.flush();
      audit.record('edit', { chat: found.jid, id: args.id });
      return done({ edited: true, jid: found.jid, id: args.id, text: finalText });
    }
    if (ageS > DELETE_WINDOW_S) return fail(`delete: WhatsApp only allows deleting for everyone within ${DELETE_WINDOW_S / 3600} hours of sending; this message is ${Math.round(ageS / 3600)} hours old`);
    await sendAndStore(rt, found.jid, { delete: key });
    counted('edit');
    store.markDeleted(found.jid, args.id);
    store.flush();
    audit.record('delete', { chat: found.jid, id: args.id });
    return done({ deleted: true, jid: found.jid, id: args.id });
  }

  if (command === 'react' || command === 'reply' || command === 'escalate' || command === 'watchlist') {
    const problem = validateArgs(command, args);
    if (problem) return fail(problem);
  }

  if (command === 'react') {
    const over = capped('react', config && config.limits.reactionsPerHour);
    if (over) return fail(over);
    const key = reactionKey(store, args.jid, args.id, args.participant);
    if (!key) {
      return fail(`react: message ${args.id} is not in the store; pass --participant <sender jid> to react to it`);
    }
    await sendReaction(rt, args.jid, key, args.emoji);
    counted('react');
    if (book) noteReaction({ book, root, jid: args.jid, id: args.id, emoji: args.emoji, audit, store: config && config.mode === 'bot' ? store : null });
    return done({ reacted: true, jid: args.jid, id: args.id, emoji: args.emoji });
  }

  if (command === 'reply') {
    if (!book || !config) return fail('reply: prompt state is not available');
    const r = await replyToPrompt({ rt, book, config, root, jid: args.jid, id: args.id, text: args.text, keepOpen: !!args.keepOpen, afterEscalation: !!args.afterEscalation, audit });
    res.out.push(...r.out);
    res.err.push(...r.err);
    res.exit = r.exit;
    return res;
  }

  if (command === 'escalate') {
    if (!book || !config) return fail('escalate: prompt state is not available');
    const r = await escalatePrompt({ rt, book, config, root, jid: args.jid, id: args.id, need: args.text, audit });
    res.out.push(...r.out);
    res.err.push(...r.err);
    res.exit = r.exit;
    return res;
  }

  if (command === 'watchlist') {
    if (!book || !config) return fail('watchlist: config is not available');
    if (args._[1] === 'list') return done({ allChats: !!config.allChats, watchlist: config.watchlist, triggerWord: config.triggerWord });
    const r = await changeWatchlist({
      rt, book, config, root, action: args._[1], jid: args.jid, name: args.name, audit, saveWatchlist,
    });
    if (r.exit === 0 && onWatchlistChange) onWatchlistChange(config.watchlist);
    res.out.push(...r.out);
    res.err.push(...r.err);
    res.exit = r.exit;
    return res;
  }

  return fail(`unknown command: ${command}`);
}

module.exports = {
  runCommand, validateArgs, searchStore, buildReadResult, presentMessage, readOptions, backfill, resolveDownloadFileName, mediaInfo,
};
