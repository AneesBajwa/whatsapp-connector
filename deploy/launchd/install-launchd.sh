#!/bin/sh
# macOS: run the WhatsApp listener and the bot runtime as launchd agents
# (logged-in user, start at login, restarted if they stop).
#
#   deploy/launchd/install-launchd.sh --dry-run     print both plists, change nothing
#   deploy/launchd/install-launchd.sh               install and start both
#   deploy/launchd/install-launchd.sh --uninstall   stop and remove both
#
# Paths are absolute (launchd has no shell PATH): node is resolved through
# Volta when present, and PATH lists where node, claude and agent-browser live.
# Logs: <connector>/logs/listener.log and logs/bot-runtime.log (the runtime
# rotates both by size, see runtime-config.json "housekeeping").
# ExitTimeOut 30: on stop the runtime ends its runs and waits up to 20 s for
# them to be put back in the queue before it exits; launchd's default is 20 s.
set -eu

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
AGENTS="$HOME/Library/LaunchAgents"
LABEL_LISTENER=com.whatsapp-connector.listener
LABEL_RUNTIME=com.whatsapp-connector.bot-runtime
MODE=${1:-install}

resolve() {
  p=$(command -v "$1" 2>/dev/null || true)
  [ -n "$p" ] || return 0
  d=$(cd "$(dirname "$p")" && pwd -P)
  echo "$d/$(basename "$p")"
}
NODE=""
if command -v volta >/dev/null 2>&1; then NODE=$(cd "$ROOT" && volta which node 2>/dev/null || true); fi
[ -n "$NODE" ] || NODE=$(resolve node)
[ -n "$NODE" ] || { echo "install-launchd: node not found" >&2; exit 1; }
dirs="$(dirname "$NODE")"
for tool in claude agent-browser; do p=$(resolve "$tool"); [ -n "$p" ] && dirs="$dirs:$(dirname "$p")"; done
PATH_VALUE="$dirs:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# Exits 2 (no linked session) and 3 (another listener holds it) must not be
# restarted (as RestartPreventExitStatus in the systemd units): launchd has no
# such list, so they are turned into a clean exit, which KeepAlive leaves alone.
program() { # script
  if [ "$1" = bin/listen.cjs ]; then
    echo "<string>/bin/sh</string><string>-c</string><string>\"\$0\" \"\$1\" &amp; p=\$!; trap 'kill -TERM \$p 2>/dev/null' TERM INT; wait \$p; c=\$?; while kill -0 \$p 2>/dev/null; do wait \$p; c=\$?; done; if [ \$c -eq 2 ] || [ \$c -eq 3 ]; then exit 0; fi; exit \$c</string><string>$NODE</string><string>$ROOT/$1</string>"
  else
    echo "<string>$NODE</string><string>$ROOT/$1</string>"
  fi
}

plist() { # label script logname
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key>
  <array>$(program "$2")</array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$PATH_VALUE</string><key>NODE_USE_ENV_PROXY</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>$ROOT/logs/$3.log</string>
  <key>StandardErrorPath</key><string>$ROOT/logs/$3.log</string>
</dict>
</plist>
EOF
}

case "$MODE" in
  --dry-run)
    plist "$LABEL_LISTENER" bin/listen.cjs listener; echo; plist "$LABEL_RUNTIME" runtime/bin/bot-runtime.cjs bot-runtime ;;
  --uninstall)
    for l in "$LABEL_RUNTIME" "$LABEL_LISTENER"; do
      launchctl bootout "gui/$(id -u)/$l" 2>/dev/null || true
      rm -f "$AGENTS/$l.plist"
    done
    echo "removed $LABEL_LISTENER and $LABEL_RUNTIME" ;;
  install)
    "$NODE" "$ROOT/runtime/bin/bot-runtime.cjs" --check >/dev/null
    mkdir -p "$AGENTS" "$ROOT/logs"
    plist "$LABEL_LISTENER" bin/listen.cjs listener > "$AGENTS/$LABEL_LISTENER.plist"
    plist "$LABEL_RUNTIME" runtime/bin/bot-runtime.cjs bot-runtime > "$AGENTS/$LABEL_RUNTIME.plist"
    for l in "$LABEL_LISTENER" "$LABEL_RUNTIME"; do
      launchctl bootout "gui/$(id -u)/$l" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$AGENTS/$l.plist"
    done
    echo "started $LABEL_LISTENER and $LABEL_RUNTIME; logs in $ROOT/logs/" ;;
  *) echo "usage: $0 [--dry-run | --uninstall]" >&2; exit 2 ;;
esac
