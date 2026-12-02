'use strict';
/**
 * Reads the request files the connector writes (lib/prompts.cjs renderRequest).
 * Only the header fields the runtime routes on; the model reads the file itself.
 */

const fs = require('fs');
const path = require('path');

const field = (body, re) => { const m = re.exec(body); return m ? m[1].trim() : null; };

function parseRequest(body) {
  const promptSection = (/^## Prompt\n([\s\S]*?)(?=^## )/m.exec(body) || [])[1] || '';
  const promptText = promptSection.split('\n').filter((l) => /^>( |$)/.test(l)).map((l) => l.replace(/^> ?/, '')).join('\n');
  // Only the connector's own section: above "Recent context" (chat text), and
  // only files saved for this prompt (requests/files/<prompt id>/<name>).
  const head = body.split(/^## Recent context$/m)[0];
  const id = field(body, /^- Message ID: `([^`]+)`/m);
  const own = `files/${String(id || '').replace(/[^A-Za-z0-9]/g, '')}/`;
  const lines = head.split('\n');
  const start = lines.indexOf('## Attachments');
  const listed = [];
  for (let i = start + 1; start >= 0 && i < lines.length && lines[i].startsWith('- '); i++) listed.push(lines[i]);
  const attachments = [];
  for (const line of listed) {
    const m = /^- (files\/\S+) \(([^,)]+)/.exec(line);
    if (!m || !id || !m[1].startsWith(own)) continue;
    const rest = m[1].slice(own.length);
    if (!rest || rest.includes('/') || rest.startsWith('.')) continue;
    attachments.push({ file: m[1], mimetype: m[2].trim() });
  }
  return {
    status: field(body, /^Status: (.*)$/m),
    kind: field(body, /^Kind: (.*)$/m),
    intent: field(body, /^Intent: (.*)$/m),
    chat: field(body, /^- Chat: `([^`]+)`/m),
    id: field(body, /^- Message ID: `([^`]+)`/m),
    from: field(body, /^- From: (.*)$/m),
    forwarded: /^- Forwarded: yes/m.test(body),
    promptText,
    attachments,
  };
}

function readRequest(file) {
  return parseRequest(fs.readFileSync(file, 'utf8'));
}

/** The request's current Status line, or null when the file is gone. */
function requestStatus(file) {
  try { return readRequest(file).status; } catch { return null; }
}

const isGroup = (jid) => /@g\.us$/.test(jid || '');

/** A file-name-safe key for a chat + message. */
function jobKey(chat, id) {
  return `${chat}__${id}`.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Absolute path of an attachment listed in a request under <root>/requests. */
function attachmentPath(root, rel) {
  const base = path.join(root, 'requests');
  const p = path.resolve(base, rel);
  return p.startsWith(base + path.sep) ? p : null;
}

module.exports = { parseRequest, readRequest, requestStatus, isGroup, jobKey, attachmentPath };
