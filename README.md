# CursorCoach

Voice-driven AI guide cursor — points and teaches, never clicks.

A small floating mascot sits next to your mouse. **Hold Right Alt**, ask any
question about what's on your screen, release. The mascot walks to the
relevant UI element and explains what to do — out loud, one step at a time.

It's a **guide**, not a doer. CursorCoach will never click, type, or submit
anything for you. The point is to *teach* you the workflow.

> Currently Windows-only. Mac/Linux builds coming if there's interest.

## Install

1. Download the latest installer from
   [**Releases**](https://github.com/sangrish03/cursor-coach/releases) →
   `CursorCoach-Setup-x.y.z.exe`.
2. Run it. (Windows SmartScreen will warn about an unidentified developer —
   click "More info" → "Run anyway". The app isn't code-signed yet.)
3. Open the installed app. A Settings window opens on first launch.
4. Paste the license key you received by email.
5. Click **Save & validate**. Done.

A small purple cursor companion appears next to your mouse whenever you
activate it.

## Use

| Key                        | What it does                          |
| -------------------------- | ------------------------------------- |
| **Hold Right Alt**         | Talk. Release to send.                |
| `Ctrl + Shift + R`         | Reset the conversation                |
| `Ctrl + Shift + L`         | Re-open Settings                      |
| `Ctrl + Shift + Q`         | Quit                                  |
| `F9`                       | Demo mode (no API call, just animation) |

Talk normally. Examples:

- *"How do I export this as PDF?"*
- *"What color should this poster be?"*
- *"Help me set up a pivot table here"*
- *"What should I reply to this DM?"*

Coach responds with one step at a time — say "ready" or "done" when you
finish, and it'll look at the new screenshot to figure out what's next.

## Requirements

- Windows 10 / 11 (64-bit)
- Internet connection (the AI brain runs in the cloud — your audio stays local)
- Microphone

That's it. No Python, no extra installs — speech-to-text runs as embedded
WebAssembly inside the app.

## How it works

```
You hold Right Alt → mic captures audio → Whisper transcribes it locally
→ a screenshot of your screen + transcript is sent to a Cloudflare Worker
→ Worker validates your license, calls Gemini (Google's vision model)
→ Gemini reads the screen + writes the spoken response
→ Edge TTS turns the text into audio (Microsoft's neural voice)
→ Bear mascot walks to the relevant UI element while it talks
```

Privacy:
- **Audio never leaves your machine** — Whisper runs locally.
- Screenshots are sent to the API only when you talk to it.
- The screenshot is forwarded to Google's Vertex AI for that one query, then discarded.
- No conversation history is logged — it lives only in your computer's RAM.

## Plans

| Plan       | Price        | Daily turns | Burst    |
| ---------- | ------------ | ----------- | -------- |
| Basic      | ₹500 / mo    | 80          | 8 / min  |
| Yearly     | ₹4000 / yr   | 80          | 8 / min  |
| Founder/Comp | (invite)   | 80          | 8 / min  |

A "turn" = one full talk → response cycle. 80/day is generous (typical use ≈ 10–20).

Pre-order or get a license: [contact me](mailto:sangrish03@gmail.com).

## Source

This repo contains the Electron app source. The Cloudflare Worker that
holds the API key + enforces rate limits is separate (private). License
keys are UUIDv4 issued by the Worker.
