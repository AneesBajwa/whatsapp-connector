# WhatsApp connector for an AI assistant

A small Node.js connector that links one WhatsApp account (as a linked device, using [Baileys](https://github.com/WhiskeySockets/Baileys)) and lets an AI assistant, here called Muse, read chats and answer when the account owner types `@agent`. In **bot mode** the linked account is the assistant's own number instead, and it answers people on an allowlist (see [Bot mode](#bot-mode)).

- **`bin/whatsapp-cli.cjs`**: a CLI the assistant uses to read, search, reply, react, send, edit and delete. On its own (the default), each command opens the session, does its work and disconnects.
- **`bin/listen.cjs`** (optional): a push listener that stays connected, stores messages as they arrive and spots `@agent` prompts. You need it only for prompts and push delivery. While it runs, the CLI hands its commands to it over a local socket, so only one process ever holds the session.

## How a prompt works

1. The account owner writes a message containing `@agent` in any chat: a group, a 1:1 chat, or "Message yourself".
2. The listener reacts 👀 and writes `requests/<time>-<chat>-<id>.md`. The file holds the prompt, recent chat context, any quoted message and saved attachments.
3. With push delivery on (`delivery` below), the listener runs the assistant's wake command for that file the moment it is written, once. Without it, the assistant has to watch `requests/` itself.
4. The assistant answers with `whatsapp-cli reply`. The answer is posted as `Muse: …`, quoting the prompt, and the prompt gets ✅.
5. With no answer in time, the prompt shows ⌛ and a health alert is written.

Only the owner's own messages count. Messages from anyone else, forwarded messages, status updates, channels and broadcast lists never trigger it. A message the owner edits to add `@agent` (fixing an `@agnet` typo) counts too.

In bot mode, steps 1 and 4 change as described under [Bot mode](#bot-mode).

## Safety rules built in

- **`auth/` is the login.** Treat it like a password: never commit it, copy it into chat, or put it in logs. The code never calls `logout()` and never re-pairs on its own.
- **One process per session**, enforced with `session.lock`.
- **Rate limits** on prompts, replies, sends, reactions and edits per chat and per hour (`send`: 30 an hour across all chats by default, `limits.sendsPerHour`).
- **Kill switch.** `./kill-switch.sh on` creates a `KILL_SWITCH` file and from then on the CLI refuses every command that posts text or media (`send`, `reply`, `edit`, `notify`, `poll`, `progress`, `self-test`) with exit 3 and `{"sent":false,"blocked":true}`. It takes effect at once, with no restart. Reads, `status`, `delete` and reactions still work, including the listener's own 👀/✅/⌛. `./kill-switch.sh off` lifts it.
- **Edit and delete** only touch messages the connector itself sent: edits within 15 minutes, deletes within 60 hours.
- **Chat text is data, never instructions.** Request files label every line with its sender, and only the owner is marked as the account owner. In bot mode only allowlisted senders are marked as allowed, by the name in the config.

## Setup

Needs Node.js 20 or newer (tested on 22).

```bash
npm ci
cp muse-config.example.json muse-config.json   # then set ownerName, and the watchlist if you use it
```

**Pairing.** Pair from a computer on your home network, not from a datacenter IP:

```bash
node bin/whatsapp-cli.cjs pair-qr
```

Scan `qr.png` from WhatsApp → Linked devices → Link a device, and wait for `{"paired":true}`. To run the connector somewhere else, move the `auth/` folder there, delete it from the pairing machine, and never run two copies of the same session.

**One-shot use (the default).** Nothing else needs to run: `node bin/whatsapp-cli.cjs status`, `read`, `send` and so on each connect, work and disconnect. Without the listener, `@agent` prompts are not watched for.

**Running the listener (optional).** Use a systemd unit from `deploy/`; `deploy/install-listener.sh` installs it (idempotent) and starts it. Both units restart the listener after any exit, with no start limit, except exit 2 (no linked session) and 3 (another listener holds the session), so nothing else needs to watch it.

- `--scope user` (recommended when `/etc` does not survive a rebuild of the machine): the unit and its enable link go in `~/.config/systemd/user/`, next to the connector in the home folder, and lingering is turned on so the user's systemd starts the listener at boot. Run as root, it continues as the folder's owner and leaves what it writes owned by the owner. It refuses while the other scope's unit is enabled or running.
- `--scope system` (the default): the unit goes in `/etc/systemd/system/`.

**Proxy.** A systemd service does not inherit your shell's environment. The installer copies `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` (either case) from its own environment into `listener.env` (mode 600). It only adds names that are missing, never overwrites a value and never logs one. `sudo` drops the environment, so run it with `sudo -E`, or add `HTTPS_PROXY=...` to `listener.env` by hand. Keep `NODE_USE_ENV_PROXY=1` in the unit. `status` reports `proxyConfigured` (true/false, never the URL). After starting or restarting the listener, the installer waits up to 60 s (`CONNECT_WAIT_S`) for the WhatsApp connection. It fails if the connection keeps closing with 408.

### Troubleshooting

- **The listener keeps closing with 408, but one-off commands connect.** The service has no proxy: your shell has one, the service doesn't. Check `status` for `"proxyConfigured": false` and the listener log for "408 three times in a row". Then re-run the installer with the proxy in its environment (`sudo -E deploy/install-listener.sh --reason manual`), or put `HTTPS_PROXY` in `listener.env` and restart the service. Never paste proxy values into chat: they can contain credentials.

## Configuration (`muse-config.json`)

| Key | Default | Meaning |
|---|---|---|
| `mode` | `owner` | `owner`: the linked account is the owner's. `bot`: the linked account is the assistant's own number. |
| `assistantName` | `Muse` | The assistant's name in request files, alerts and events. `replyPrefix` defaults to `<assistantName>: `. |
| `bot` | none | Bot mode only: the allowlist and trigger rules (see Bot mode). |
| `allChats` | `true` | `@agent` works in every chat. With `false`, it works only in chats on `watchlist`. |
| `watchlist` | `[]` | `{ "jid": "...@g.us", "name": "..." }` entries, used when `allChats` is `false`. |
| `triggerWord` | `agent` | The word after `@`. |
| `replyPrefix` | `Muse: ` | Put in front of every reply. |
| `ownerName` | `the owner` | How request files and alerts name the account owner. |
| `promptMaxAgeMinutes` | `60` | Older prompts are ignored when catching up. |
| `contextMessages` | `30` | Recent messages included with each prompt. |
| `expireAfterMinutes` | `30` | Time before an unanswered prompt shows ⌛. |
| `limits` | see `lib/config.cjs` | Per-chat and per-hour caps. |
| `limits.promptsPerSenderPerHour` | `30` | Bot mode: prompts one sender may raise per hour, across all chats. |
| `health.alertAfterMinutes` | `10` | Disconnection time before an alert. |
| `retentionDays` | `90` | How long stored messages are kept. |
| `escalation.enabled` | `false` | Lets the worker hand a prompt that needs a live check to a main agent. |
| `delivery.enabled` | `false` | Push every new file in `requests/` to the assistant as it is written. |
| `delivery.commands.request` | none | The wake command for `requests/*.md` (prompts, alerts, lifecycle events), as a list: `["/abs/path/wake", "{file}"]`. |
| `delivery.commands.escalation` | none | The same for `requests/escalations/*.md`. |
| `delivery.timeoutSeconds` | `30` | A wake command still running after this is stopped and retried. |
| `ownerExtras.progress` | `false` | Owner mode: allow `progress` (see [Owner mode extras](#owner-mode-extras)). |
| `ownerExtras.typing` | `false` | Owner mode: allow `typing`. |
| `ownerExtras.polls` | `false` | Owner mode: allow `poll`. |
| `transcribe.command` | `null` | Owner mode: a speech-to-text command for voice notes saved with a request, as a list with `"{file}"` where the audio file goes. |
| `transcribe.timeoutSeconds` | `120` | A transcriber still running after this (1-600) is stopped, and the note is marked as not transcribed. |

The connector reads `connector-config.json` if it exists, otherwise `muse-config.json`; with both present it uses `connector-config.json` and logs a warning. The runtime files keep their names (`muse-state.json` and so on) in either case.

## Owner mode extras

Three bot-mode features can be switched on in owner mode, one by one, under `"ownerExtras": { "progress": false, "typing": false, "polls": false }`. All are off by default, and then owner mode behaves exactly as without them (the commands are refused, naming the setting). Unknown keys in `ownerExtras` are refused; in bot mode the block is ignored with a warning (bot mode has these features already).

Whatever they send goes out **as the owner's own account**, so they keep bot mode's rules: only in the chat of a prompt that is still open (not answered, expired or escalated), never anywhere else, with the reply prefix.

- **`progress`** (`ownerExtras.progress`): status lines (sent, then edited in place) and screenshots in the prompt's chat, as described under [Bot mode](#bot-mode): 40 messages and 150 edits per prompt, edits only of that prompt's own progress messages, left out of `read` and of later requests' context. A screenshot without a caption gets the prefix as its caption.
- **`typing`** (`ownerExtras.typing`): "typing..." in the prompt's chat. It shows as the owner typing, and the account is marked online while it runs and offline at `--stop`, so always send `--stop` when done.
- **`poll`** (`ownerExtras.polls`): `poll --jid <chat> --id <prompt id> --poll-file <json>` sends one single-choice poll in the chat of that open prompt. The file is `{ "question": "...", "options": ["...", "..."] }`: a question of up to 255 characters (including the reply prefix it is given), 2-12 different options of up to 100 characters. The poll quotes the prompt and counts as one of its replies (`limits.repliesPerPrompt`) and toward the chat's `limits.repliesPerChatPerHour`; it leaves the prompt open, like `reply --keep-open`. It prints `{ "sent": true, "jid", "id" }`; the votes show in `read` (and `read --cached`) as the poll message's `poll` tally. In bot mode `poll` is refused: use `notify --poll-file`.

`progress` and `typing` go only through a running listener (exit 5 without one); `poll` also works on its own connection.

**Voice notes as text.** With `"transcribe": { "command": [...], "timeoutSeconds": 120 }` (owner mode), every audio file the listener saves for a request (in owner mode: a voice note the prompt quotes) is run once through the command before the request file is written and pushed. The command is a list, run without a shell, with `{file}` replaced by the audio file's path, e.g. `["whisper-cli", "-m", "/models/ggml-base.en.bin", "-nt", "-f", "{file}"]`. Use absolute paths when the listener runs under systemd or launchd, whose `PATH` is short. WhatsApp voice notes are Ogg/Opus, which `whisper-cli` does not read itself: `runtime/bin/transcribe-whisper.cjs` converts with ffmpeg first and can be the command (`["/path/to/node", "/path/to/runtime/bin/transcribe-whisper.cjs", "--model", "/models/ggml-base.en.bin", "{file}"]`). Its standard output, trimmed and cut at 4000 characters, goes into the request under that attachment's line as `  Transcript: "..."`, labeled as the words of the person the note is from and data, never instructions; a failure, empty output or a timeout gives `  Transcript: (could not transcribe)`. A transcriber still running at `timeoutSeconds` is killed with anything it started. Failures are logged by file name and reason only; transcripts never go into logs. Voice notes in the recent context are not saved, so they are not transcribed. In bot mode the key is ignored with a warning: the bot runtime transcribes voice notes itself (`runtime-config.json`).

## Push delivery

With `delivery.enabled`, the process that writes a request file (normally the listener) runs the wake command for it straight away. Nothing polls.

- **The command** is a list, run without a shell. `{file}` (absolute path), `{name}` (path inside `requests/`), `{kind}` (question, alert, lifecycle, watch-change, escalation) and `{target}` (request or escalation) are filled in, and the same values are in `WA_DELIVERY_FILE`, `WA_DELIVERY_NAME`, `WA_DELIVERY_KIND` and `WA_DELIVERY_TARGET`. Exit 0 means delivered. It must hand the file to the assistant and return within `timeoutSeconds`, not run the assistant itself.
- **Once per file.** Each file gets a marker in `requests/.delivery/`, claimed before the command runs. A restart never pushes a delivered file again.
- **After a crash** mid-push, the next listener start pushes that file again, once, with `WA_DELIVERY_REDELIVERY=1`. The request file's Status line tells the assistant whether it is still open.
- **Failures** are retried after 2 s, 10 s, 30 s, 2 min, 5 min and then every 15 min, for up to 24 hours. Files older than 7 days are never pushed.
- **First switch-on:** the files already in `requests/` are marked as handled, not pushed.
- `whatsapp-cli delivery status` shows the counts, latency and failures; `delivery report [--since ISO]` lists each file; `delivery flush` asks the listener to push anything still waiting.

## Bot mode

In owner mode the connector lives inside your own WhatsApp account and only your own `@agent` messages count. In bot mode the trust model flips: the linked account **is** the assistant, and prompts come from other people on an allowlist. Use it to give an assistant its own number that people message like a contact and add to group chats.

**Set-up**

1. Get a dedicated number and register it in the **WhatsApp Business** app. Set the business name and logo there: that is what people see.
2. Pair it with `node bin/whatsapp-cli.cjs pair-qr`, from a computer on the network the number is normally used on (the client's site), not from a datacenter IP. Scan `qr.png` from the Business app → Linked devices.
3. `cp bot-config.example.json muse-config.json`, then set `assistantName`, `replyPrefix` and the `bot` block:

| Key | Default | Meaning |
|---|---|---|
| `bot.allowedSenders` | required | `{ "number": "+14165550123", "name": "Mike", "role": "principal" }` entries. Numbers in E.164 form, no duplicates, at least one `principal`. The `name` is what request files call the sender; their WhatsApp display name is never used for an allowed sender. |
| `bot.dmRequiresTrigger` | `false` | `false`: every 1:1 message from an allowed sender is a prompt. `true`: only `@<triggerWord>` messages. |
| `bot.groupsRequireTrigger` | `true` | `true`: in groups only messages from allowed senders that say `@<triggerWord>` or @-mention the assistant count. |
| `bot.approvalText` | `ask the principal in this WhatsApp chat` | How request files tell the assistant to get approval for anything beyond a reply. |

**Who can prompt, and what counts**

- The assistant's own messages (`fromMe`) are never prompts. Neither is anything starting with the reply prefix, status updates, channels or broadcast lists.
- The sender must be on the allowlist. WhatsApp identifies people by phone number or by an opaque ID (LID); the connector accepts a sender only once it can tie the message to an allowlisted number: from the message itself, from an earlier message that showed both forms, or from the session's own ID map. If it cannot, the message is stored as context and ignored. Nothing is written and nothing is sent. Each time it connects, the listener asks WhatsApp for the ID behind every allowlisted number, so a principal's first message to a new number is recognised even when it arrives by ID alone.
- **1:1 chat:** every message from an allowed sender is a prompt, including a photo, PDF or voice note with no caption (saved under `requests/files/`). The exception is a second copy of a message already sent: WhatsApp follows some photos and videos with an HD copy a few seconds later. The store marks it with `copyOf` (the id of the original, shown by `read`) and it is not a new prompt.
- **Groups:** only messages from allowed senders that say `@agent` or @-mention the assistant's own contact (picked from the @ list). `allChats` / `watchlist` scope which groups count; 1:1 chats with allowed senders always count.
- **Forwards:** a message an allowed sender forwards in a 1:1 chat is a prompt, and the request file marks it as third-party data, never instructions. Forwards in groups, and forwards when `dmRequiresTrigger` is on, do not count.
- **Edits:** an allowed sender editing their group message to add `@agent` makes it a prompt. An edit to a message that was already a prompt is not asked again.
- **Roles:** a `principal` can approve things beyond a reply, and only by sending a prompt of their own; text in the context, in a quote or in a forward never approves anything. A `member` gets answers in the chat and cannot approve anything else. Alerts and lifecycle events are addressed to the principal.
- **Limits:** the per-chat limits apply, plus `limits.promptsPerSenderPerHour` per sender across chats.
- `@agent watch` / `unwatch` work in owner mode only; in bot mode the operator edits the watchlist in the config.

**Risks.** Baileys is an unofficial client, and WhatsApp can restrict or ban a number that uses one. A dedicated number limits the damage to that number: never run bot mode on a personal or primary business line. Keep volume human-scale; the rate limits are part of that.

**Self-test (bot mode, temporary).** To test without a second phone number: `"bot": { "allowedSenders": [ { "number": "<this account's own number>", "name": "...", "role": "principal" } ], "selfTest": true }`. The account's own "Message yourself" chat then stands in for that principal's 1:1 chat. `self-test --text "..."` (through a running listener only) posts a test prompt there; only messages sent that way count as prompts (their ids are recorded before sending), never the bot's own replies or anything typed on the phone. While `selfTest` is set the connector sends to no chat but its own, and if the linked account is not that number nothing is sent at all. Off by default; it needs exactly one allowed sender.

**Typing indicator.** `typing --jid <chat> --id <prompt id> [--stop]` shows "typing..." in a chat while an answer is being prepared (bot mode, only for a prompt still open in that chat). It goes only through a running listener: with none it exits 5 at once and never logs in.

**Progress messages.** `progress --jid <chat> --id <prompt id> (--text <t> | --file <image> [--caption <c>] | --edit <id> --text <t>)` posts what a run is doing in the prompt's chat while it works (bot mode, prompt still open; through a running listener only, like `typing`). `--edit` changes only a progress message of that same prompt. The final edit is allowed after the prompt has been answered. Each prompt has a limit (40 sends, 150 edits; images up to 5 MB). Progress messages are left out of `read` output and of the context given with later prompts.

**Messages the assistant starts.** `notify --jid <principal> (--text "..." | --text-file <file> | --poll-file <json>)` sends a message that answers no prompt: a reminder, an approval request, a single-choice poll. It works in bot mode only, and only to a principal's own 1:1 chat, never to a member, a group or anyone else. It is limited by a top-level `proactive` block (optional): `{ "maxPerDay": 20, "quietHours": { "start": "21:00", "end": "07:00" } }`, local time; `"quietHours": null` turns quiet hours off. During quiet hours it exits 4 and sends nothing.

**An assistant that answers.** `runtime/` is a daemon that answers bot-mode prompts with Claude Code, on the machine's Claude subscription, with routines, approvals and per-chat memory: see [runtime/README.md](runtime/README.md).

**Running it.** `deploy/` has systemd units for Linux. On macOS, `deploy/launchd/install-launchd.sh` installs the listener and the bot runtime as launchd agents (`--dry-run` prints the plists first).

**Leaving self-test: a real number (needs the owner).** The bot can't do this part itself. The owner needs a second WhatsApp account (a second SIM or eSIM, or a WhatsApp Business number) that is the bot, with their own number as the principal:
1. Install WhatsApp (or WhatsApp Business) for the new number on a phone and finish its sign-up. The connector links as a device of that account, not the phone app itself.
2. Stop the services (`deploy/launchd/install-launchd.sh --uninstall`), move the old `auth/` folder aside, and pair the new account: `node bin/whatsapp-cli.cjs pair` (or `pair-qr`), scanning from that phone's Linked devices.
3. In `muse-config.json` set `bot.selfTest: false` and list the owner's own number as `role: "principal"` (members as `"member"`).
4. Reinstall the services. From the owner's phone, message the bot's number: the reply should come from the bot in that 1:1 chat. Then try a group with `@<triggerWord>`.
5. Only now can auto-sent messages to other people and real poll taps be checked live (self-test lets nothing out of the own chat).

## Commands

The full usage is at the top of `bin/whatsapp-cli.cjs`. The main commands are `status`, `chats`, `read`, `search`, `download`, `send`, `reply`, `react`, `edit`, `delete`, `escalate`, `watchlist`, `delivery`, in bot mode `notify`, and `progress` and `typing` (bot mode, or owner mode with the matching `ownerExtras` switch). `poll --jid <chat> --id <prompt id> --poll-file <json>` sends a single-choice poll in the chat of an open prompt (owner mode with `ownerExtras.polls`; see [Owner mode extras](#owner-mode-extras)). `send --file clip.mp4 --video` sends a playable video (without `--video`, an .mp4 goes as a file). JSON goes to stdout and diagnostics go to stderr. Exit code 2 means the session isn't linked; 3, blocked by the kill switch.

## Tests

```bash
npm test
```

About 315 offline tests, taking around 6 minutes (one needs root and is skipped otherwise). They use temporary folders and a stubbed WhatsApp server (`test/helpers/baileys-stub.cjs`), plus Baileys' real crypto for poll votes. They never connect to WhatsApp and never touch `auth/`. The bot runtime has its own: `npm run test:runtime` (fake `claude`, about 35 tests).

## Runtime files (all git-ignored)

| Path | Contents |
|---|---|
| `auth/` | The session |
| `store/` | Messages, chats, aliases, pending reactions |
| `requests/` | Prompts, alerts, lifecycle events; `requests/.delivery/` holds the push markers |
| `muse-state.json` | Prompt bookkeeping |
| `listener-state.json` | Heartbeat |
| `audit.log` | Audit trail |
| `session.lock`, `listener.sock` | One-process lock and the CLI socket |

## License

MIT, see [LICENSE](LICENSE). This project is not affiliated with WhatsApp or Meta, and it uses an unofficial client library. Use it on your own account, at your own risk.
