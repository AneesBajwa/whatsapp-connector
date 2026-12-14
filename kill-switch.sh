#!/usr/bin/env bash
# Messaging kill switch for the WhatsApp connector.
#   kill-switch.sh on [who]  block every command that posts text or media
#                            (send, reply, edit, notify, poll, progress, self-test)
#   kill-switch.sh off       allow them again
#   kill-switch.sh status    show the current state (the default)
# The switch is the file KILL_SWITCH in this folder (present = on). The check
# is in bin/whatsapp-cli.cjs, before the listener is asked, so it applies at
# once to every caller with no restart. Reads, status, delete and reactions
# still work (the listener's own 👀/✅/⌛ included), and the listener keeps
# running.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FLAG="$DIR/KILL_SWITCH"
case "${1:-status}" in
  on)
    ( umask 077; printf 'Set by %s at %s: WhatsApp sends blocked.\n' "${2:-owner}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$FLAG" )
    echo "Kill switch ON: no WhatsApp messages will go out."
    ;;
  off)
    rm -f "$FLAG"
    echo "Kill switch OFF: sending allowed."
    ;;
  status)
    if [ -e "$FLAG" ]; then echo "Kill switch is ON:"; cat "$FLAG"; else echo "Kill switch is OFF: sending allowed."; fi
    ;;
  *)
    echo "Usage: kill-switch.sh on [who]|off|status" >&2
    exit 1
    ;;
esac
