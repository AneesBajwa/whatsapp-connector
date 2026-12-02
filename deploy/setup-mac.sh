#!/bin/sh
# One command to set up the bot on a Mac (a Mac mini that stays on), from a
# fresh clone of this folder. Safe to run again: it never overwrites a config
# that exists, and never runs sudo.
#
#   deploy/setup-mac.sh --name "Acme Assistant" --principal +15555550100 --principal-name Mike
#   deploy/setup-mac.sh ... --pair       also link WhatsApp now (scan qr.png from the bot's phone)
#   deploy/setup-mac.sh ... --install    also start both services under launchd
#   deploy/setup-mac.sh --check          only check what is there
#
# Steps: check the tools (node 20+, claude signed in; agent-browser,
# tailscale and whisper-cli optional) -> npm ci -> muse-config.json from
# bot-config.example.json (bot mode, the one principal, delivery to this
# folder's runtime) -> runtime-config.json from runtime-config.example.json ->
# runtime --check -> pairing and launchd when asked -> what is left to do.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
NAME="" PRINCIPAL="" PNAME="" PAIR=0 INSTALL=0 CHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME=$2; shift 2 ;;
    --principal) PRINCIPAL=$2; shift 2 ;;
    --principal-name) PNAME=$2; shift 2 ;;
    --pair) PAIR=1; shift ;;
    --install) INSTALL=1; shift ;;
    --check) CHECK=1; shift ;;
    *) echo "usage: $0 --name \"Assistant name\" --principal +1NUMBER --principal-name NAME [--pair] [--install] | --check" >&2; exit 2 ;;
  esac
done

ok() { printf '  ok    %s\n' "$1"; }
warn() { printf '  note  %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1" >&2; exit 1; }

echo "Tools"
[ "$(uname)" = Darwin ] || fail "this script is for macOS (Linux: see deploy/install-listener.sh)"
NODE=""
if command -v volta >/dev/null 2>&1; then NODE=$(volta which node 2>/dev/null || true); fi
[ -n "$NODE" ] || NODE=$(command -v node 2>/dev/null || true)
[ -n "$NODE" ] || fail "node not found: install Node.js 20 or newer (https://nodejs.org or brew install node)"
MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
[ "$MAJOR" -ge 20 ] || fail "node $("$NODE" -v) is too old: 20 or newer"
ok "node $("$NODE" -v) ($NODE)"
if command -v claude >/dev/null 2>&1; then
  ok "claude $(claude --version 2>/dev/null | head -1)"
  if claude auth status >/dev/null 2>&1; then ok "claude is signed in"; else warn "claude may not be signed in: run \`claude\` once and log in with the account the bot uses"; fi
else
  fail "claude (Claude Code) not found: curl -fsSL https://claude.ai/install.sh | bash, then run \`claude\` once to sign in"
fi
if command -v agent-browser >/dev/null 2>&1; then ok "agent-browser (the bot's browser)"; else warn "agent-browser not found: no browser for the bot (npm i -g agent-browser && agent-browser install)"; fi
if command -v tailscale >/dev/null 2>&1 && tailscale status >/dev/null 2>&1; then ok "tailscale is up (live view and CAPTCHA hand-over can work)"; else warn "tailscale not up: no live view or CAPTCHA hand-over (optional)"; fi
if command -v whisper-cli >/dev/null 2>&1; then ok "whisper-cli (voice notes)"; else warn "whisper-cli not found: voice notes are not transcribed (optional: brew install whisper-cpp)"; fi

echo "Packages"
if [ -L node_modules ]; then
  # npm ci empties the folder a link points to: never touch a shared one.
  warn "node_modules is a link to $(readlink node_modules): left as it is (run npm ci in that folder if needed)"
elif [ ! -d node_modules ] || [ package-lock.json -nt node_modules ]; then
  [ "$CHECK" = 1 ] && warn "packages not installed (npm ci)" || { npm ci --no-audit --no-fund >/dev/null && ok "npm ci"; }
else ok "node_modules up to date"; fi

echo "Configuration"
if [ -f muse-config.json ]; then ok "muse-config.json exists (left as it is)"
elif [ "$CHECK" = 1 ]; then warn "no muse-config.json"
else
  [ -n "$NAME" ] && [ -n "$PRINCIPAL" ] && [ -n "$PNAME" ] || fail "no muse-config.json yet: give --name, --principal and --principal-name"
  NAME="$NAME" PRINCIPAL="$PRINCIPAL" PNAME="$PNAME" NODEBIN="$NODE" ROOTDIR="$ROOT" "$NODE" -e '
    const fs = require("fs");
    const e = process.env;
    if (!/^\+[1-9]\d{6,14}$/.test(e.PRINCIPAL)) { console.error("  FAIL  --principal must be a full number with country code, like +15555550100"); process.exit(1); }
    const c = JSON.parse(fs.readFileSync("bot-config.example.json", "utf8"));
    c.assistantName = e.NAME;
    c.replyPrefix = "";
    c.ownerName = e.PNAME;
    c.bot.allowedSenders = [{ number: e.PRINCIPAL, name: e.PNAME, role: "principal" }];
    c.delivery = { enabled: true, commands: { request: [e.NODEBIN, `${e.ROOTDIR}/runtime/bin/wake.cjs`, "{file}", "{kind}"] } };
    fs.writeFileSync("muse-config.json", JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  '
  ok "muse-config.json written (bot mode; principal $PNAME; add more people under bot.allowedSenders)"
fi
if [ -f runtime-config.json ]; then ok "runtime-config.json exists (left as it is)"
elif [ "$CHECK" = 1 ]; then warn "no runtime-config.json (defaults apply)"
else
  cp runtime-config.example.json runtime-config.json && chmod 600 runtime-config.json
  if command -v whisper-cli >/dev/null 2>&1; then warn "voice notes: set transcribe.command in runtime-config.json to your whisper-cli and model, e.g. [\"whisper-cli\",\"-m\",\"/path/ggml-base.en.bin\",\"-nt\",\"-f\",\"{file}\"]"; fi
  ok "runtime-config.json written from the example"
fi
mkdir -p logs && chmod 700 logs
if [ -f muse-config.json ]; then
  "$NODE" runtime/bin/bot-runtime.cjs --check >/dev/null && ok "runtime --check passed" || fail "runtime --check failed (see above)"
fi

echo "WhatsApp"
if [ -d auth ] && [ -n "$(ls -A auth 2>/dev/null)" ]; then ok "linked (auth/ exists)"
elif [ "$PAIR" = 1 ]; then
  echo "  Scan qr.png from the bot's phone: WhatsApp > Linked devices > Link a device"
  ( sleep 4; [ -f qr.png ] && open qr.png ) &
  "$NODE" bin/whatsapp-cli.cjs pair-qr
else warn "not linked yet: run again with --pair (from a home network, not a datacenter)"; fi

if [ "$INSTALL" = 1 ]; then
  echo "Services"
  [ -d auth ] || fail "link WhatsApp first (--pair)"
  sh deploy/launchd/install-launchd.sh
fi

echo "Left to do (by hand)"
echo "  - Keep the Mac awake and back after a power cut (needs your password):"
echo "      sudo pmset -a sleep 0 disksleep 0 autorestart 1 womp 1"
echo "    and turn on automatic login (System Settings > Users & Groups), so launchd starts the bot after a reboot."
echo "  - The bot's browser: node runtime/bin/bot-runtime.cjs --open-chrome, then sign in to the sites it should use."
echo "  - Mail and calendar (optional): runtime/README.md, \"Mail and calendar\"."
[ "$INSTALL" = 1 ] || echo "  - Start: $0 --install  (logs in $ROOT/logs/; stop with deploy/launchd/install-launchd.sh --uninstall)"
