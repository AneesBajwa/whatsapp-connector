'use strict';
/**
 * The phrases that depend on who the assistant answers to.
 *
 * Owner mode: the account owner is reached "in the <assistantName> app".
 * Bot mode: there is no app; the people to reach are the principals on the
 * allowlist, and how to get their approval is config.bot.approvalText.
 *
 * With the defaults (owner mode, "Muse") every phrase is the text the
 * connector has always written.
 */
function wording(config) {
  const c = config || {};
  const assistant = c.assistantName || 'Muse';
  if (c.mode === 'bot' && c.bot) {
    const names = c.bot.allowedSenders.filter((s) => s.role === 'principal').map((s) => s.name).join(' or ');
    const who = `the principal (${names})`;
    return {
      bot: true,
      assistant,
      who,
      tell: `Tell ${who}; how is up to you.`,
      tellPlain: `tell ${who}`,
      tellWhy: `tell ${who} why`,
      needsApproval: `still needs approval from ${who}: ${c.bot.approvalText}`,
      askBefore: `Ask ${who} before changing anything.`,
      askWhether: `Ask ${who} whether`,
      confirmReminder: `confirm it first: ${c.bot.approvalText}`,
      relink: 'whoever runs this connector links it again with pair-qr',
    };
  }
  const owner = c.ownerName || 'the owner';
  const app = `in the ${assistant} app`;
  return {
    bot: false,
    assistant,
    who: owner,
    tell: `Tell ${owner} ${app}.`,
    tellPlain: `tell ${owner} ${app}`,
    tellWhy: `tell ${owner} why ${app}`,
    needsApproval: `still needs ${owner}'s approval ${app}`,
    askBefore: `Ask ${owner} ${app} before changing anything.`,
    askWhether: `Ask ${owner} ${app} whether`,
    confirmReminder: `confirm it with the owner ${app}`,
    relink: `${owner} links it from home with pair-qr`,
  };
}

module.exports = { wording };
