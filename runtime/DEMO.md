# Demo video: shot list

About 4 minutes, recorded on the phone (iOS: Control Centre → Screen Recording, with the mic on for voice-over). Each scene uses a real chat with the bot. On the self-test install (`~/www/wa-bot-e2e`), prompts can only come from the Mac (`node bin/whatsapp-cli.cjs self-test --text "..."`): someone at the Mac sends each line when you say so. On a real bot number, type them on the phone.

Before you start: the runtime is up (`launchctl list | grep whatsapp-connector`), Gmail/Calendar is signed in (`node runtime/bin/google-auth.cjs ... --check`), Do Not Disturb is on, and the chat is scrolled to the bottom.

| # | Scene (time) | Send | What the viewer sees |
|---|---|---|---|
| 1 | Hello (0:15) | `help` | The instant "Things I can do" list. No model is used, so it is free and immediate. |
| 2 | Everyday question (0:20) | `What's a good dinner I can make with chicken, rice and spinach in 30 minutes?` | A short, phone-length answer ending "Want the details?" |
| 3 | Calendar (0:25) | `What's on my calendar tomorrow?` | "⏳ Working…" with "Checking your calendar", then tomorrow's events. Read-only; says so if asked to change anything. |
| 4 | Web task with live view (0:60) | `Compare the weekend opening hours of the three largest Toronto Public Library branches, checking each branch's own page.` | A status line edited in place, page screenshots as it browses, and a 👁 Watch live link. Open the link and show the page moving; come back for the answer. |
| 5 | Status and Stop (0:30) | A slow task, e.g. `Find the price of a 1 kg bag of basmati rice at five Toronto grocery chains`, then `status` | The task list and a "Stop one of these?" poll. Vote Stop 1, then "Stopped, as you asked." |
| 6 | CAPTCHA hand-over (0:50) | `Open https://www.google.com/recaptcha/api2/demo, fill the form with test data and submit it. If there's an "I'm not a robot" check, hand it to me.` | "🖐 I need you for a moment" with a link. Open it, tick the box (solve the puzzle if shown) and tap Done. The bot submits; "Verification Success". Say on camera: only for CAPTCHAs, never logins or codes. |
| 7 | Asks before acting (0:30) | `Text Sara that I'm running 10 minutes late` (Sara must be an allowed sender on that number) | A draft, then an OK poll before anything is sent. On the self-test install this scene can't be shown (it sends only to its own chat); leave it for the real number. |
| 8 | Speaks first (0:20) | `Every weekday at 7:30 tell me my meetings for the day` | It confirms the routine. Cut to the next morning's message, or set a time two minutes ahead for the recording. |

Optional: **Try again**. It needs a request that fails, which can't be staged on a live number; leave it out of the video.

Voice-over points: it runs on a Mac at home on the owner's own Claude subscription; mail and calendar are read-only; it asks before messaging anyone; a person steps in only for CAPTCHAs.

After recording: trim the waits, and blur phone numbers and any calendar or mail details you don't want shown.
