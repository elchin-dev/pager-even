# Pager

AI pager for Telegram, Google Calendar, voice notes, and channel digests on **Even Realities G2** smart glasses.

## Problem

Professionals constantly unlock their phones for incoming Telegram messages, calendar checks, quick voice notes, and news digests. Looking down at a phone breaks focus in meetings and on the move, while standard smartwatches still require tedious scrolling or typing. **Pager** brings glanceable triage, 1-tap AI replies, raw voice replies, calendar conflict protection, and voice-to-brief notes directly to the **Even Realities G2** monochrome 576×288 display.

## Key Flows

1. **Pairing & Telegram Business:**
   - Open Pager on G2 to display a 6-digit pairing code and enter it in the Telegram bot (inside *Glasses & Status*).
   - Connect Telegram Business / Chatbots so incoming personal messages stream to the glasses over SSE (`GET /api/stream`) without duplicating messages in the bot chat.
2. **At-a-Glance Inbox & Fast Reply (Read + Write):**
   - Incoming messages are triaged on the server into a concise headline (`<= 40` chars) and 1–4 context-aware reply drafts (`<= 32` chars, exact match between lens and sent text) plus `Skip`.
   - Tap a draft for a 1-second undo window, or record a **raw voice reply** from the G2 microphone (`PCM → WAV → OGG/Opus` in memory → `sendVoice` in Telegram, no transcription or AI alteration).
3. **Calendar Conflict Protection & Meetings:**
   - Before generating drafts for scheduling messages, the backend checks Google Calendar (`BUSY` / `FREE`) for the next 72 hours, strips conflicting affirmative drafts, and offers the nearest free slot.
   - Confirmed scheduling offers creating a Calendar event with a 3-second double-tap undo window.
   - **Meetings** groups upcoming events into `Today` and `Tomorrow`, with scrollable AI briefs combining the event description, links, attached notes, and recent attendee Telegram chat context.
4. **Voice Notes & Meeting Auto-Linking:**
   - Record a voice note from the glasses menu or send text/voice directly to the Telegram bot.
   - AI cleans filler words/hesitations while preserving facts, numbers, and dates, detects reminders (pushed to glasses via SSE), and matches relevant upcoming meetings. Notes bound to ended meetings are automatically pruned.
5. **Channel Digest with AI Link-Briefing:**
   - Subscribe to public Telegram channels (`t.me/s/<channel>`, no MTProto/user login) via the bot's native channel picker (`request_chat`), link, or forwarded post.
   - Posts are summarized into 1-line headlines; external article links are safely fetched (SSRF-guarded) and summarized into a concise brief for scrollable reading on G2.
6. **Bilingual UI (`RU / EN`) & Live Sync:**
   - Toggle UI language from the glasses menu; changes in Google Calendar, notes, or channels from the Telegram bot sync immediately to the glasses over SSE.

## Architecture

- **`plugin/`** — TypeScript + Vite frontend using `@evenrealities/even_hub_sdk` for Even Realities G2 (`576×288`, `<= 3` containers/page, `<= 63` UTF-8 bytes/list row, `<= 32` bytes/menu item, LVGL-safe characters).
- **`server/`** — Node.js + TypeScript + Hono + grammY + Drizzle ORM (`better-sqlite3`) + Gemini (`gemini-3.5-flash-lite`) + in-memory `ffmpeg` transcoding, deployed via Docker on Railway.

## Getting Started

### Server

```bash
cd server
cp .env.example .env
npm install
npm run db:migrate
npm run dev
```

Register Telegram webhook (requires HTTPS `PUBLIC_BASE_URL`, also auto-synced at startup when configured):

```bash
cd server
npm run bot:set-webhook
```

Verify server checks:

```bash
cd server
npm run typecheck && npm run build && npm test
```

### Plugin & Simulator

```bash
cd plugin
cp .env.example .env
npm install
npm run dev
```

In a second terminal, launch the Even Hub simulator (optionally with macOS microphone):

```bash
cd plugin
npm run simulate
# or with Mac microphone:
npx evenhub-simulator --aid coreaudio:BuiltInMicrophoneDevice http://localhost:5173
```

Build and package `.ehpk` for Even Hub:

```bash
cd plugin
npm run build && npm test
npm run pack
```

## Environment Variables

See `server/.env.example` and `plugin/.env.example` for all required variables (`PORT`, `PUBLIC_BASE_URL`, `DATABASE_PATH`, `CORS_ORIGINS`, `ENCRYPTION_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, Google OAuth credentials, Gemini API key, and `VITE_API_BASE_URL`).

## Security & Privacy

- **Encrypted Secrets:** Google OAuth refresh tokens and user AI keys are encrypted at rest with AES-256-GCM (`ENCRYPTION_KEY`).
- **In-Memory Audio Only:** Voice replies and voice notes are transcoded in memory (`Buffer` via `ffmpeg` `stdin`/`stdout`) — never written to disk, temp files, or the database.
- **Zero Content Logging:** Logs record only IDs, event types, statuses, durations, and error codes — never message texts, transcripts, note contents, meeting titles, or tokens.
- **Explicit Confirmation & Undo:** Sending replies (1s undo), creating/rescheduling Calendar events (3s undo), and deleting notes (3s undo) all require explicit taps with cancel windows.

## Prior Art & Third-Party Libraries

All core application logic (glasses UI state machine, server API, Telegram Business triage, conflict guard, voice transcoding pipeline, calendar brief merger, notes lifecycle, and channel digest scraper) was built during the hackathon using the following open-source libraries and external APIs:

- [`@evenrealities/even_hub_sdk`](https://www.npmjs.com/package/@evenrealities/even_hub_sdk) & `@evenrealities/evenhub-cli` / `evenhub-simulator` — Even Realities G2 UI containers, input events, and audio capture.
- [Hono](https://hono.dev/) — Lightweight HTTP & SSE router.
- [grammY](https://grammy.dev/) — Telegram Bot & Business API framework.
- [Drizzle ORM](https://orm.drizzle.team/) & `better-sqlite3` — Typed SQLite schema and migrations.
- [Google Gemini API](https://ai.google.dev/) & [Google Calendar API](https://developers.google.com/calendar) — Triage, STT, link-briefing, and calendar scheduling.
- [FFmpeg](https://ffmpeg.org/) — In-memory `PCM/WAV ↔ OGG/Opus` audio transcoding.
