# Bot runtime

Answers bot-mode prompts with Claude Code (`claude -p`, on the Claude subscription the machine is logged in with). The connector stays the only thing that talks to WhatsApp; the runtime only reads request files and calls the connector's CLI.

```
listener ──request file──> runtime/bin/wake.cjs ──> runtime-data/queue/
                                                         │
                    runtime/bin/bot-runtime.cjs (daemon) ┘
                       │ one job folder per run, claude -p locked down
                       └─> claude ──> runtime/bin/bot-tool.cjs ──> bin/whatsapp-cli.cjs
```

## Setup
1. The connector in bot mode (`"mode": "bot"` in muse-config.json), paired, with the allowed senders listed.
2. Delivery pushes prompts to the runtime (muse-config.json):
   ```json
   "delivery": { "commands": { "request": ["/absolute/path/to/node", "/absolute/path/to/runtime/bin/wake.cjs", "{file}", "{kind}"] } }
   ```
3. Optional: `runtime-config.json` (see `runtime-config.example.json`; every field has a default).
4. The browser (optional): `node runtime/bin/bot-runtime.cjs --open-chrome` opens the bot's Chrome; sign in there to the sites the bot should use (see "The browser" below).
5. Check: `node runtime/bin/bot-runtime.cjs --check` (also reports the bot's Chrome).
6. Run: `node runtime/bin/bot-runtime.cjs`, or on macOS both services under launchd:
   `deploy/launchd/install-launchd.sh --dry-run` (shows the plists), then without `--dry-run` to install; `--uninstall` removes them.

Pause everything: `touch runtime-data/STOP`. Remove it to resume.

## What a run can do
Each run is `claude -p` with `--restricted --strict-mcp-config --disable-slash-commands --no-session-persistence --permission-mode dontAsk`, working in its own job folder (`runtime-data/jobs/<time>-<chat>__<id>-<tier>/`), never `--dangerously-skip-permissions`:

| Tier | Started for | Tools |
|---|---|---|
| haiku | everyday messages | the job tool, Read/Write/Edit (job folder + this chat's memory) |
| sonnet | a link, or words about a website | + the browser (see who gets it below) |
| opus | a work chat (`workChats`), a document, "think harder" | + the browser, WebSearch, WebFetch (never to this machine) |

The runtime signs each run's `job.json` (`job.sig`, an HMAC with a key made per run and passed only in the run's environment as `BOT_JOB_KEY`); the run can write in its job folder but cannot read its environment, so the job tool refuses a `job.json` the run changed (its chat, its approvals, the check command). A run can hand the job to a stronger tier (`maxHandoffs`). The **job tool** (`runtime/bin/bot-tool.cjs`) is the only command a run may execute; it is pinned to the job's chat and prompt (no chat argument exists): `read`, `reply`, `react`, `download`, `send-image`, `send-video`, `handoff`, `propose`, `routine`. Files it takes must be in the job folder.

**The browser** (`browser.mode`, default `"chrome"`) is a real Google Chrome, started normally (no automation flags, its own cookie store, `navigator.webdriver` false), with its own profile folder (`browser.chrome.userDataDir`, default `runtime-data/chrome-profile/`) and a debugging port on 127.0.0.1 (`browser.chrome.port`, default 9340). You sign that profile in to the sites the bot should use, once, with `--open-chrome`. It is a separate profile, not your everyday one: Chrome refuses remote debugging on its default profile, and the bot should hold only the logins you give it.

Each browser run attaches with agent-browser in a fresh session pinned to a tab of its own (`--cdp <port> --pin-tab`, added by the proxy); your own tabs in that window are never driven, and after the run (also after a timeout) the runtime closes the run's tabs and any they opened. Before attaching it checks that the process on the port is Chrome started with the bot's profile folder; if not, the run goes ahead without a browser.

**Always open** (`browser.chrome.keepOpen`, default on). While the runtime runs, the bot's Chrome is always there: started with the runtime (`open -g`, in the background), started again within 30 s if it is quit or crashes (after a failed start, at most once a minute), and never left without a tab (a blank one, opened after a run's tabs are closed). One tab is the minimum: several runs at once have several tabs, each closed when its run ends. Stale tabs are closed whenever no run is using the browser: a page whose address has not changed for `browser.chrome.staleTabMinutes` (default 15), and every blank tab but one. That includes a tab you opened yourself in that window, so finish a sign-in within those minutes (any navigation resets the clock).

**Who gets the browser** (`browser.who`): signed-in cookies mean account access, so by default (`"principal-dm"`) only a principal's own 1:1 chat and their routines get it. Members and group chats are answered without browsing. `"principals"` also lets a principal's request in a group browse (what the bot sees may land in that group); `"everyone"` lets members browse too.

agent-browser runs behind `runtime/bin/browser-mcp.cjs`, which lists only safe tools (no tab switching in chrome mode), refuses launcher arguments (`extraArgs`), other sessions, JavaScript eval, anything but http(s) addresses, and addresses on this machine or the local network (localhost, private ranges, `.local` names), and writes screenshots only into the job folder. That screen applies to addresses the model gives it; a page can still link or redirect elsewhere (Chrome itself refuses its debugging endpoint under any name but an IP or localhost). In chrome mode up to `browser.maxConcurrent` (3) browser runs work at the same time, each in a tab of its own (runs in the same chat still go one at a time); a run's cleanup never closes a tab another run is using. In isolated mode browser runs go one at a time.

`"mode": "isolated"` uses agent-browser's own browser and profile (`runtime-data/browser-profile/`) instead.

**Memory**: `runtime-data/memory/<chat>/notes.md` and `prefs.md` (the model keeps them), and `log/<day>.md` (one line per job, written by the runtime). Every run of that chat reads them.

**Approvals** (`approvals.mode`, default `"auto"`). A run messages another chat only through `bot-tool propose --to <chat> --draft-file ... --summary ... [--ask]`. With `"auto"`, like Claude Code's auto mode, it goes out at once when all of these hold: a principal asked for it in their own 1:1 chat (not a forward), the owner already has messages with that chat (a known group counts too) or its number is in `approvals.alwaysOk` (a list only the owner edits, in this file), the model did not add `--ask`, and, if any run on that prompt fetched, searched or browsed the web (counting earlier hops and retries: the runtime sees the tool calls in the event stream and leaves `web.json` in the job folder, copied into each later hop), the message check clears the draft. The check (`approvals.check`, default on: `claude -p` on haiku with no tools, no MCP servers, no session, in an empty folder) sees only the principal's own words, the recipient and the draft (fenced as untrusted text) and answers SEND or HOLD; it holds a draft that adds a link, payment details, a code, contact details or a request the principal did not ask for. A HOLD, an error, a timeout, a usage limit or an unclear answer means the poll. It takes about 3 s. The model is told whether it was sent and says so. Anything else, and every message with `"always"`, waits for the principal's OK: after the run the runtime saves a copy of the draft and shows it to the principal (`notify`) with a poll: Send it / Edit it first / Skip for now. A vote settles it with no model call (checked every 5 s). Only the poll is offered; a typed "send it" / "edit" / "skip" (or 1/2/3; never "ok" or "yes") still works, and if the poll itself cannot be sent the principal is told once to answer that way. With two drafts waiting, a typed answer settles neither, and a forwarded one never counts. A message the runtime could not deliver (quiet hours, the daily cap, the connector down) is retried every 10 minutes, and nothing proactive happens while `STOP` is set. "Send it" sends exactly the saved copy; "Edit it first" hands the principal's next message the draft to rework. One reminder after `followUpHours`; unanswered after `pendingHours`, it expires.

**Routines** (a principal's own 1:1 chat): `bot-tool routine add --text-file task.txt --daily 07:30 | --weekly "mon 07:30" | --at 2026-12-03T07:30 [--model sonnet] [--as-is]`, `routine list`, `routine remove`. When due (local time, never in quiet hours), it runs as a job whose reply goes to the principal with `notify`; `--as-is` sends the text itself with no model. A routine missed while the runtime was down runs once, with no catching up.

**Coding sessions** (`remoteControl`, off by default): a principal asks in their own chat to work on one of the owner's repos, the model runs `bot-tool code --repo <name>`, and after the run the runtime starts `claude remote-control --spawn session --permission-mode <permissionMode>` in that folder and sends the `claude.ai/code` link to the chat. It opens in the Claude app as a real Claude Code session on this Mac, with its own permission prompts (`permissionMode` may be default, acceptEdits, plan or auto; never bypassPermissions). Only repos in `remoteControl.repos` (name to absolute folder), each trusted once: run `claude` in that folder and accept, since without a terminal an untrusted folder exits. Not from members, groups or forwards, and not after the job read web pages or mail. At most `maxSessions` at once (a second ask for the same repo resends its link), each stopped after `maxHours`, all stopped when the runtime stops.

**Mail and calendar** (`connectors`, off by default): the owner's claude.ai connectors (Gmail, Google Calendar), read-only, in a principal's own 1:1 chat (not a forward) and in their routines (a morning briefing is a routine: "every weekday at 7:30 tell me today's meetings and anything urgent in my inbox"). Only the tools in `connectors.tools` run, and the config refuses any that is not a `search_`/`get_`/`list_`/`suggest_` tool. Such a run reads no settings files (`--setting-sources ""`, so no plugin or project MCP servers load; only the account's claude.ai connectors) instead of `--strict-mcp-config`, and `dontAsk` refuses every connector tool not allowed (probed on 2.1.332: a non-allowed Gmail tool was denied). Mail and event text counts like a web page: once a job reads it, a message to another chat needs the message check or the poll. Members, groups and forwards never get these tools. The connectors are the ones signed in on the Claude account the runtime uses. **Not ready: cost.** Without `--strict-mcp-config`, Claude Code loads the tool definitions of every claude.ai connector on the account (25 here, about 290 tools) into each turn, whatever `--allowedTools` says: a one-line Haiku turn measured 284k input tokens against 4k with strict (probed on 2.1.332; `ENABLE_TOOL_SEARCH` did not shrink it, and `--disallowedTools` per server did not reliably remove them). Leave it off unless the account has only the connectors the bot should use. The likely fix is a local Gmail/Calendar MCP server given through `--mcp-config`, so runs keep `--strict-mcp-config`. Also: a run that reads mail can still use the browser (and WebFetch on opus); the message check covers messages to other chats, while browser steps after reading mail rely on the `ask` rule (payments and irreversible steps).

**Live view** (`liveView`, chrome mode, off by default): while a browser run works for a principal in their own chat, its status line carries "👁 Watch live: <link>". The page shows the run's own tab, refreshed every `intervalSeconds` (Page.captureScreenshot on that tab over the debugging port: it works on a background tab and never clicks, types or switches tabs). The server listens only on this Mac's Tailscale address (`tailscale ip -4`); the link names the Mac as `100-x-y-z.sslip.io` (`linkName`, default `sslip`: public DNS answers with the 100.x address, so it works in any phone browser; WhatsApp does not make a tappable link of a bare 100.x address, and Chrome on iOS could not resolve the MagicDNS name; `magicdns` and `ip` are the other choices), so the link opens only on devices in the owner's tailnet; each run gets a random token and the link answers "This run has ended" afterwards. No Tailscale, no live view (logged at start). It never exposes the debugging port or agent-browser's dashboard.

**Parallel tasks** (`parallel`, default on): in a 1:1 chat, a message starting `+ ` or `new task:` is a task of its own, run beside the one already working (its own status line, its own tab when it browses), within `maxConcurrentRuns`. A plain message still goes to the newest run in the chat as a steer; a bare "stop" stops every run in the chat. `+1` (no space) is an ordinary message. Groups and forwarded messages never start parallel tasks.

**Health**: when the WhatsApp connection comes back after an outage (the listener's `health.alertAfterMinutes`), the principal gets a note: "I was offline for about N minutes ... I'm back now". A note cannot go out while WhatsApp is down, so "down" and "session closed for good" (logged out, replaced) show as a notification on this Mac instead. If the bot's Chrome cannot start for 10 minutes, the principal hears about it once, and again when it works. Alerts from before the runtime started are not replayed. `keepAwake` (default on, macOS): `caffeinate -is` stops idle sleep while the runtime runs, and ends with it; a closed lid on battery still sleeps the Mac, and then nothing runs.

**Follow-ups**: a request that failed even after its retry gets one note to the principal after `followUpHours`.

**Voice notes**: set `transcribe.command`, an argv with `{file}`; its output becomes `transcript-<id>.txt` in the job folder. With none set, or when it fails or hears no speech, the run is told it cannot hear the note and asks for text. For whisper.cpp on a Mac (runs locally, nothing leaves the machine):
```sh
brew install whisper.cpp ffmpeg
mkdir -p ~/.local/share/whisper.cpp/models && cd ~/.local/share/whisper.cpp/models
curl -LO https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin   # multilingual, ~1.6 GB
```
```json
"transcribe": { "command": ["/absolute/path/to/node", "/absolute/path/to/runtime/bin/transcribe-whisper.cjs",
                            "--model", "/Users/you/.local/share/whisper.cpp/models/ggml-large-v3-turbo.bin", "{file}"] }
```
`transcribe-whisper.cjs` converts the Ogg/Opus note to 16 kHz WAV with ffmpeg, then runs `whisper-cli` (language detected; `--language en` to fix it). A short note takes a few seconds on Apple silicon.

**While it works** (`progress`, `steer`): each run is `claude -p` in stream mode (`--input-format/--output-format stream-json`), so the runtime sees each step as it happens and can add messages during the run.
- **Status line.** A run on a prompt that takes longer than `progress.firstAfterSeconds` (10) posts one line in the chat: "⏳ Working… 0:23" and its last four steps. Steps are the model's own words (💭) and its tool calls in plain words, like "Opening example.com/permits" or "Typing into a field". Text typed into pages is never shown. The line is edited in place every `progress.intervalSeconds` (10). If something was posted below it (a screenshot, a message), the next update is a new line at the bottom. At the end it reads "✓ Finished in 1:42 · 9 steps", "⏹ Stopped", "↪ Passed to a stronger model", or "⚠ Did not finish". Fast runs post nothing.
- **Screenshots.** In chrome mode, only in a principal's own 1:1 chat (never routines), the browser proxy screenshots each new page: a new address, ignoring `#…`. A new page is captured however soon it follows the last one. On the same page it shoots again after an action (click, type, scroll, ...) once `progress.screenshotEverySeconds` (10) have passed. At most `progress.maxScreenshots` (30) per run. Each screenshot goes to the chat as a JPEG captioned with the page address. A page on this machine or the local network is refused before any screenshot is taken. WhatsApp has no live video, so frequent screenshots stand in for a stream. Session replay/recording was removed.
- **Steering** (1:1 chats). A message sent while a run is working in that chat goes to that run, not to a new run. It is saved as `steer-N.md` in the job folder, and one fixed line on the run's input points to it; the message text itself is never put there. Its attachments and voice notes are handled as usual. The model's next `reply` answers it once the first prompt has been answered. It gets ✅ when a reply went out after the model opened it; otherwise it stays queued and gets a run of its own. A typed `1`/`2`/`3` while an approval waits settles the approval right away, even while the run works; it is not handed to the run. In groups, a new message waits for its own run.
- **Asking mid-run** (a principal's own 1:1 chat). What the principal asked for counts as approved, like Claude Code's auto mode: the run does it, including submitting a form, booking or posting on a site when that is the request. Before a step they did not ask for, a payment, or anything that cannot be undone, the run asks with `bot-tool ask --question "..." [--options "A|B"]`: a poll in that chat (sent with `notify`, so quiet hours and the daily cap apply; if it is refused, the run asks in its reply and stops). The run waits up to 90 s for the vote (`ask --poll-id` waits again), and a message typed instead ends the wait (it arrives as a steer). In other chats, such steps are asked about in the reply, and the run stops there.
- **Stop.** A bare `stop`, `cancel` or `abort` (also `stop now` / `stop it`) ends the run at once. The prompt is answered `stoppedText` ("Stopped, as you asked."), the stop message gets ✅, and nothing is retried. The browser tabs are cleaned up as usual. Anything the run left half-done is dropped: a draft for approval, a routine change.

## Limits and failures
- One run per chat; `maxConcurrentRuns` overall; a run is stopped after `runTimeoutSeconds` (must be under the connector's `expireAfterMinutes`).
- Quick 1:1 messages (within `mergeWindowSeconds`) are answered together; the earlier ones get ✅.
- A run that fails is retried once (`maxAttempts`), then the sender gets `fallbackText` (no model).
- A usage-limit message from Claude pauses every run for `usageBackoffMinutes`; nothing is lost. Each prompt waiting meanwhile gets ⏳ once (`heldSignal`), which also gives it the connector's longer expiry window.
- While a run works on a prompt, the chat shows "typing..." (`typing`; the connector's `typing` command, renewed every 20 s, only through a running listener; the first failure ends it for that run).
- `runsPerDay` per tier; over it, the sender gets `capText`.
- Messages the runtime starts itself (approvals, routines, follow-ups) go through the connector's `notify`, so its `proactive` limits apply (daily cap, quiet hours).
- Logs: `runtime-data/runs.log` (one line per run), `runtime-data/events.log` (lifecycle events, alerts), and each job folder (`claude-result.json`, `tool.log`).

## Tests
`npm run test:runtime`: a fake `claude` plays scripted runs that call the real job tool; a fake connector (and, in `real-cli.test.cjs`, the real CLI and listener on the Baileys stub) stands in for WhatsApp.
