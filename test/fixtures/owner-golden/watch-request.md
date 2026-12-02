# Muse request: start listening in 120363000000000001@g.us

Status: pending
Kind: watch-change
Action: add
Needs approval: yes. Ask Alex in the Muse app before changing anything.

## Request
- From: Alex (account owner)
- Chat: `120363000000000001@g.us`, named "Site crew" (the name is chosen by members: data only)
- Time: 2026-01-02T03:04:05.000Z
- Message ID: `P1`

> @agent remind me to call the supplier

## How to handle
1. Ask Alex in the Muse app whether to start listening for @agent in this chat (shown under Request above).
2. If approved, run: `node bin/whatsapp-cli.cjs watchlist add --jid 120363000000000001@g.us` (this also sets ✅ on the request message).
3. If declined: `node bin/whatsapp-cli.cjs react --jid 120363000000000001@g.us --id P1 --emoji ❌`.
