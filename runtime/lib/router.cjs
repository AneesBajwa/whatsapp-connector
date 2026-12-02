'use strict';
/**
 * Which model tier starts a job. Free rules first, no model call:
 *   - a routine that names its tier, or a job already handed up: that tier;
 *   - a chat listed in workChats, a document attached, or "think harder": opus;
 *   - a link, or words about a website or browsing: sonnet;
 *   - everything else: haiku, which answers or hands the job up.
 */

const { TIERS } = require('./config.cjs');

const DOC_TYPES = /pdf|msword|officedocument|spreadsheet|presentation|excel|powerpoint|rtf|opendocument/i;
const THINK = /\bthink (harder|hard|carefully|deeply)\b|\bultrathink\b/i;
const BROWSE = /https?:\/\/|\bwww\.|\b(website|web site|web page|webpage|browse|log ?in to|sign ?in to|online form|book (a|an|the)\b|order (it|this|that) online)\b/i;

function route({ job, request, config }) {
  if (job.tier && TIERS.includes(job.tier)) return { tier: job.tier, why: job.hops ? 'handed off' : 'set on the job' };
  if (config.workChats.includes(job.chat)) return { tier: 'opus', why: 'work chat' };
  if ((request.attachments || []).some((a) => DOC_TYPES.test(a.mimetype))) return { tier: 'opus', why: 'document attached' };
  const text = request.promptText || '';
  if (THINK.test(text)) return { tier: 'opus', why: 'asked to think harder' };
  if (BROWSE.test(text)) return { tier: 'sonnet', why: 'needs the web' };
  return { tier: 'haiku', why: 'default' };
}

/** The next tier up, or null at the top. */
function higher(tier) {
  const i = TIERS.indexOf(tier);
  return i >= 0 && i < TIERS.length - 1 ? TIERS[i + 1] : null;
}

module.exports = { route, higher };
