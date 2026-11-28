import assert from 'node:assert/strict'
import test from 'node:test'
import { eq } from 'drizzle-orm'
import type { UserFromGetMe } from 'grammy/types'
import type { LlmProvider } from '../src/ai/provider.js'
import { buildTriageUserPrompt } from '../src/ai/triage.js'
import { createApp } from '../src/app.js'
import { createBot } from '../src/bot/index.js'
import {
  buildCalendarView,
  buildChannelsView,
  buildNoteDetailView,
  buildNotesListView,
  buildSettingsView,
  buildStartView,
} from '../src/bot/management.js'
import { patchUserSettings } from '../src/routes/settings.js'
import { createDb } from '../src/db/index.js'
import { runMigrations } from '../src/db/migrate.js'
import { channels, devices, googleAccounts, messages, notes, users } from '../src/db/schema.js'
import { encryptSecret, generateDeviceToken, sha256Hex } from '../src/lib/crypto.js'
import {
  extractExternalUrlsFromPost,
  isSafePublicHttpUrl,
  parseTelegramPublicChannelHtml,
  summarizeChannelPostWithLink,
  syncSingleChannel,
} from '../src/lib/digest-service.js'
import { subscribeUserEvents, type UserEvent } from '../src/lib/events.js'
import type { CalendarEventItem, GoogleCalendarClient } from '../src/lib/google-calendar.js'
import {
  analyzeNoteText,
  cleanVoiceNoteTranscript,
  findRelevantNotes,
  pruneEndedMeetingNotes,
  runTaskAndPromiseReminderTick,
} from '../src/lib/notes-service.js'
import { generateMeetingBriefSummary } from '../src/lib/meetings-service.js'
import { evaluateProposedMeeting, localizeProposedMeeting } from '../src/lib/schedule-conflict.js'
import { parseProposedMeetingTime } from '../src/lib/time-parser.js'
import { createMeetingsRouter } from '../src/routes/meetings.js'
import { createMsgRouter } from '../src/routes/msg.js'
import { createNotesRouter, createPromisesRouter } from '../src/routes/notes.js'
import { Hono } from 'hono'
import { createBearerAuthMiddleware, type AuthEnv } from '../src/middleware/auth.js'

const TEST_BOT_INFO: UserFromGetMe = {
  id: 999002,
  is_bot: true,
  first_name: 'PagerBot',
  username: 'pager_even_test_bot',
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: true,
  has_main_web_app: false,
}

function makeFakeWav(): Buffer {
  const buf = Buffer.alloc(128)
  buf.write('RIFF', 0, 'ascii')
  return buf
}

test('Prompt 4 & 5: voice notes, relevant-note filtering for replies, task reminders, and promise reminders', async () => {
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64')
  const { sqlite, db } = createDb(':memory:')
  runMigrations(db)

  try {
    // 2026-11-26 14:52 Asia/Tashkent = 2026-11-26T09:52:00.000Z
    const nowMs = Date.parse('2026-11-26T09:52:00.000Z')

    db.insert(users)
      .values({
        id: 1,
        tgUserId: 1001,
        tgName: 'Owner',
        businessConnectionId: 'bc_p45',
        canReply: true,
        isEnabled: true,
        tz: 'Asia/Tashkent',
        createdAt: nowMs,
      })
      .run()

    const token = generateDeviceToken()
    db.insert(devices)
      .values({ userId: 1, tokenHash: sha256Hex(token), createdAt: nowMs, revokedAt: null })
      .run()

    db.insert(googleAccounts)
      .values({
        userId: 1,
        email: 'owner@example.com',
        refreshTokenEnc: encryptSecret('rt'),
        scope: 'https://www.googleapis.com/auth/calendar.events',
        updatedAt: nowMs,
      })
      .run()

    const mockCal: GoogleCalendarClient = {
      async listBusyIntervals() {
        return []
      },
      async listUpcomingEvents() {
        return [
          {
            id: 'ev_standup',
            summary: 'Standup',
            startMs: nowMs + 8 * 60_000, // 15:00
            endMs: nowMs + 38 * 60_000,
            allDay: false,
          },
        ]
      },
      async createEvent() {
        return { eventId: 'ev_new' }
      },
    }

    let nextStt = 'через 2 минуты напомни выпить воды на Standup'
    const mockProvider: LlmProvider = {
      id: 'gemini',
      model: 'mock',
      async transcribeAudio() {
        return { transcript: nextStt, lang: 'ru' }
      },
      async completeJson(opts) {
        return opts.schema.parse({
          task: 'Скинуть Азизу КП',
          question: 'Напомнить скинуть КП?',
        })
      },
    }

    const app = new Hono<AuthEnv>()
    app.use('/api/*', createBearerAuthMiddleware(db))
    app.route(
      '/api/notes',
      createNotesRouter({
        db,
        calendarClient: mockCal,
        getProvider: () => mockProvider,
        nowProvider: () => nowMs,
      }),
    )
    app.route('/api/promises', createPromisesRouter({ db, nowProvider: () => nowMs }))
    app.route(
      '/api/msg',
      createMsgRouter({
        db,
        sendTelegramMessage: async () => ({ messageId: 555 }),
        getProvider: () => mockProvider,
        nowProvider: () => nowMs,
      }),
    )

    // 1) Transcribe voice note -> detects Standup 15:00 + 2-minute task reminder
    const trRes = await app.request('/api/notes/transcribe', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/wav' },
      body: makeFakeWav(),
    })
    assert.equal(trRes.status, 200)
    const trJson = (await trRes.json()) as {
      transcript: string
      matchedMeeting: { eventId: string; label: string } | null
      taskReminder: { remindAt: number; label: string } | null
    }
    assert.equal(trJson.matchedMeeting?.eventId, 'ev_standup')
    assert.equal(trJson.matchedMeeting?.label, 'Standup 15:00')
    assert.equal(trJson.taskReminder?.remindAt, nowMs + 2 * 60_000)

    // Save task note + price note + unrelated note
    await app.request('/api/notes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Выпить воды',
        remindAt: trJson.taskReminder?.remindAt,
      }),
    })
    await app.request('/api/notes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'прайс: лендинг 300 долларов, сайт 800' }),
    })
    await app.request('/api/notes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'купить корм коту в субботу' }),
    })

    // Relevant note filter picks ONLY price note when client asks price
    const matchedNotes = findRelevantNotes(db, 1, 'Сколько стоит сделать сайт под ключ?')
    assert.equal(matchedNotes.length, 1)
    assert.match(matchedNotes[0]!.text, /сайт 800/)

    // Meeting brief always includes verbatim note text (not vague AI meta-summary)
    db.insert(notes)
      .values({
        userId: 1,
        text: 'PMP курс: повторить 49 процессов и Agile манифест',
        meetingEventId: null,
        meetingTitle: null,
        remindAt: null,
        taskCompletedAt: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .run()
    const briefText = await generateMeetingBriefSummary({
      db,
      userId: 1,
      event: {
        id: 'ev_pmp_1',
        summary: 'Изучение подготовки на PMP курса',
        description: 'Урок по модулю 3',
        startMs: nowMs + 3600_000,
        endMs: nowMs + 7200_000,
        allDay: false,
      },
      matchedChats: [],
      provider: {
        id: 'gemini',
        model: 'mock',
        async completeJson(opts) {
          assert.match(opts.user, /повторить 49 процессов/)
          return opts.schema.parse({
            summary: 'Модуль 3: повторить 49 процессов и Agile-манифест.',
          })
        },
      },
      nowMs,
    })
    assert.match(briefText, /Модуль 3/)
    assert.match(briefText, /49 процессов/)

    // AI meeting relevance analysis: note without literal meeting title words still matches via AI
    const semanticMatch = await analyzeNoteText({
      db,
      userId: 1,
      text: 'Не забыть спросить про бюджет на рекламу и показать слайды',
      calendarClient: mockCal,
      provider: {
        id: 'gemini',
        model: 'mock',
        async completeJson(opts) {
          return opts.schema.parse({ matchedIndex: 0 })
        },
      },
      nowMs,
    })
    assert.equal(semanticMatch.matchedMeeting?.eventId, 'ev_standup')

    const unrelatedMatch = await analyzeNoteText({
      db,
      userId: 1,
      text: 'Купить молоко и хлеб вечером',
      calendarClient: mockCal,
      provider: {
        id: 'gemini',
        model: 'mock',
        async completeJson(opts) {
          return opts.schema.parse({ matchedIndex: null })
        },
      },
      nowMs,
    })
    assert.equal(unrelatedMatch.matchedMeeting, null)

    // 2) Outgoing reply WITH promise -> returns promiseSuggestion ("Да, сегодня в 19:00", "Напомнить скинуть КП?")
    db.insert(messages)
      .values({
        id: 50,
        userId: 1,
        chatId: 9001,
        tgMessageId: 10,
        fromName: 'Азиз Каримов',
        businessConnectionId: 'bc_p45',
        text: 'Пришли КП по проекту',
        receivedAt: nowMs - 30_000,
        status: 'new',
        aiJson: JSON.stringify({
          priority: 'urgent',
          intent: 'reply',
          gist: 'Пришли КП',
          lang: 'ru',
          drafts: [
            { text: 'Не успею, скину вечером', lens: 'Не успею, скину вечером', slot: null },
            { text: 'Да, хорошо', lens: 'Да, хорошо', slot: null },
          ],
        }),
        expiresAt: nowMs + 86_400_000,
      })
      .run()

    const sendRes = await app.request('/api/msg/50/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftIndex: 0 }),
    })
    assert.equal(sendRes.status, 200)
    const sendJson = (await sendRes.json()) as {
      promiseSuggestion?: {
        promptQuestion: string
        taskText: string
        promisedAtTime: string
        defaultOption: { label: string; remindAt: number }
      }
    }
    assert.ok(sendJson.promiseSuggestion)
    assert.equal(sendJson.promiseSuggestion.promptQuestion, 'Напомнить скинуть КП?')
    assert.equal(sendJson.promiseSuggestion.taskText, 'Скинуть Азизу КП')
    assert.equal(sendJson.promiseSuggestion.promisedAtTime, '14:52')
    assert.equal(sendJson.promiseSuggestion.defaultOption.label, 'Да, сегодня в 19:00')

    // Save promise reminder and run reminder tick at 19:01
    await app.request('/api/promises', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messageId: 50,
        chatId: 9001,
        contactName: 'Азиз',
        replyText: 'Не успею, скину вечером',
        taskText: 'Скинуть Азизу КП',
        promisedAtTime: '14:52',
        remindAt: sendJson.promiseSuggestion.defaultOption.remindAt,
      }),
    })

    const sseEvents: UserEvent[] = []
    const unsub = subscribeUserEvents(1, (ev) => sseEvents.push(ev))
    const botMessages: string[] = []

    const fired = await runTaskAndPromiseReminderTick({
      db,
      nowMs: Date.parse('2026-11-26T14:01:00.000Z'), // 19:01 Tashkent
      sendBotReminder: async ({ text }) => {
        botMessages.push(text)
      },
    })
    assert.equal(fired, 2) // 1 due task ("Выпить воды") + 1 due promise ("Скинуть Азизу КП")
    assert.equal(botMessages.length, 0) // Reminders go only to glasses, not Telegram bot
    assert.equal(sseEvents.length, 2)
    unsub()
  } finally {
    sqlite.close()
  }
})

test('Prompt 6 & 7: deterministic busy conflict alert + free slot first draft + voice brief meeting creation', async () => {
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 6).toString('base64')
  const { sqlite, db } = createDb(':memory:')
  runMigrations(db)

  try {
    // 2026-11-26 14:00 Asia/Tashkent = 2026-11-26T09:00:00.000Z
    const nowMs = Date.parse('2026-11-26T09:00:00.000Z')

    db.insert(users)
      .values({
        id: 1,
        tgUserId: 1001,
        tgName: 'Owner',
        businessConnectionId: 'bc_p67',
        canReply: true,
        isEnabled: true,
        tz: 'Asia/Tashkent',
        createdAt: nowMs,
      })
      .run()

    const token = generateDeviceToken()
    db.insert(devices)
      .values({ userId: 1, tokenHash: sha256Hex(token), createdAt: nowMs, revokedAt: null })
      .run()

    db.insert(googleAccounts)
      .values({
        userId: 1,
        email: 'owner@example.com',
        refreshTokenEnc: encryptSecret('rt'),
        scope: 'https://www.googleapis.com/auth/calendar.events',
        updatedAt: nowMs,
      })
      .run()

    // Tomorrow 15:00-16:00 Tashkent = 2026-11-27T10:00:00Z..11:00:00Z
    const tomorrowStandup: CalendarEventItem = {
      id: 'ev_tom_standup',
      summary: 'Standup',
      startMs: Date.parse('2026-11-27T10:00:00.000Z'),
      endMs: Date.parse('2026-11-27T11:00:00.000Z'),
      allDay: false,
    }

    const createdEvents: Array<{ summary: string; description?: string; startIso: string }> = []
    const mockCal: GoogleCalendarClient = {
      async listBusyIntervals() {
        return []
      },
      async listUpcomingEvents() {
        return [tomorrowStandup]
      },
      async createEvent(p) {
        createdEvents.push({ summary: p.summary, description: p.description, startIso: p.startIso })
        return { eventId: 'ev_created_brief' }
      },
    }

    const mockProvider: LlmProvider = {
      id: 'gemini',
      model: 'mock',
      async transcribeAudio() {
        return { transcript: 'Показать демо и обсудить сроки', lang: 'ru' }
      },
      async completeJson(opts) {
        // Handles both triage and brief context
        try {
          return opts.schema.parse({
            priority: 'needs_reply',
            intent: 'schedule',
            gist: 'Созвон завтра 15:30',
            lang: 'ru',
            drafts: [{ text: 'Да, давай в 15:30', lens: 'Да, давай в 15:30', slot: null }],
          })
        } catch {
          return opts.schema.parse({ context: 'Дильноза ждёт оценку по редизайну' })
        }
      },
    }

    const ownerAlerts: string[] = []
    const bot = createBot('123456:TEST', {
      db,
      botConfig: { botInfo: TEST_BOT_INFO },
      getProvider: () => mockProvider,
      calendarClient: mockCal,
      sendOwnerAlert: async (_tgId, text) => {
        ownerAlerts.push(text)
      },
      nowProvider: () => nowMs,
    })

    const webhookSecret = 'sec_67'
    const app = createApp({
      db,
      calendarClient: mockCal,
      tg: { bot, webhookSecret },
    })
    app.route(
      '/api/meetings-test',
      createMeetingsRouter({
        db,
        calendarClient: mockCal,
        getProvider: () => mockProvider,
        nowProvider: () => nowMs,
      }),
    )

    // Dilnoza proposes tomorrow 15:30 -> overlaps Standup 15:00-16:00!
    const whRes = await app.request('/tg/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': webhookSecret,
      },
      body: JSON.stringify({
        update_id: 701,
        business_message: {
          message_id: 88,
          date: Math.floor(nowMs / 1000),
          business_connection_id: 'bc_p67',
          chat: { id: 7701, type: 'private', first_name: 'Дильноза' },
          from: { id: 7701, is_bot: false, first_name: 'Дильноза' },
          text: 'Привет! Созвон завтра в 15:30 по редизайну?',
        },
      }),
    })
    assert.equal(whRes.status, 200)

    // Bot alerted owner about conflict
    assert.equal(ownerAlerts.length, 1)
    assert.match(ownerAlerts[0]!, /Ты занят\. Дильноза предлагает встречу завтра 15:30 — у тебя Standup 15:00–16:00/)

    // Inbox marks hasConflict = true
    const inbRes = await app.request('/api/inbox', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const inb = (await inbRes.json()) as { items: Array<{ id: number; hasConflict: boolean }> }
    assert.equal(inb.items[0]?.hasConflict, true)
    const msgId = inb.items[0]!.id

    // Card shows conflictLine "У тебя Standup 15-16", 1st draft offers free slot 16:00, and proposedMeeting is attached
    const cardRes = await app.request(`/api/msg/${msgId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const card = (await cardRes.json()) as {
      conflictLine?: string
      drafts: Array<{ lens: string }>
      proposedMeeting?: { title: string; isFree: boolean }
    }
    assert.equal(card.conflictLine, 'У тебя Standup 15-16')
    assert.equal(card.drafts[0]?.lens, 'Занят, давай в 16:00?')
    // Crucial: affirmative AI draft "Да, давай в 15:30" MUST be stripped when busy!
    assert.equal(
      card.drafts.some((d) => /да,\s*давай|свобод/iu.test(d.lens)),
      false,
    )
    assert.equal(card.proposedMeeting?.isFree, false)

    // Regression: "15 00" (space) with 14:45-15:45 overlap also strips any "свободен" draft
    const overlapLunch = parseProposedMeetingTime(
      'Ты свободен завтра в 15 00?',
      nowMs,
      'Asia/Tashkent',
    )
    assert.ok(overlapLunch)
    assert.equal(overlapLunch.displayWhen, 'Завтра 15:00-15:30')

    // Voice brief + create meeting saves description into Google Calendar
    const briefApp = new Hono<AuthEnv>()
    briefApp.use('/api/*', createBearerAuthMiddleware(db))
    briefApp.route(
      '/api/meetings',
      createMeetingsRouter({
        db,
        calendarClient: mockCal,
        getProvider: () => mockProvider,
        nowProvider: () => nowMs,
      }),
    )

    const bvRes = await briefApp.request('/api/meetings/brief-voice?chatId=7701', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'audio/wav' },
      body: makeFakeWav(),
    })
    assert.equal(bvRes.status, 200)
    const bv = (await bvRes.json()) as {
      userSaid: string
      aiAdded: string
      combinedDescription: string
    }
    assert.equal(bv.userSaid, 'Показать демо и обсудить сроки')
    assert.equal(bv.aiAdded, 'Дильноза ждёт оценку по редизайну')

    const crRes = await briefApp.request('/api/meetings/create', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Созвон: Дильноза',
        startIso: '2026-11-27T11:00:00.000Z',
        endIso: '2026-11-27T11:30:00.000Z',
        description: bv.combinedDescription,
      }),
    })
    assert.equal(crRes.status, 201)
    assert.equal(createdEvents.length, 1)
    assert.match(createdEvents[0]!.description ?? '', /Показать демо/)
    assert.match(createdEvents[0]!.description ?? '', /Дильноза ждёт оценку/)

    // Lunch time ("во время обеда") resolves to 13:00-14:00
    const lunch = parseProposedMeetingTime(
      'Я свободен ли во время обеда?',
      Date.parse('2026-11-26T05:00:00.000Z'), // 10:00 Tashkent
      'Asia/Tashkent',
    )
    assert.ok(lunch)
    assert.equal(lunch.displayWhen, 'Сегодня 13:00-14:00')
  } finally {
    sqlite.close()
  }
})

test('Prompt 8 & 9: public t.me/s/<channel> digest scraper, 30m rate limit, Home button activation, and Bot views', async () => {
  const { sqlite, db } = createDb(':memory:')
  runMigrations(db)

  try {
    const nowMs = Date.parse('2026-11-26T10:00:00.000Z')
    db.insert(users)
      .values({
        id: 1,
        tgUserId: 1001,
        tgName: 'Owner',
        businessConnectionId: 'bc_p89',
        canReply: true,
        isEnabled: true,
        tz: 'Asia/Tashkent',
        createdAt: nowMs,
      })
      .run()

    const token = generateDeviceToken()
    db.insert(devices)
      .values({ userId: 1, tokenHash: sha256Hex(token), createdAt: nowMs, revokedAt: null })
      .run()

    // Private channel HTML without tgme_channel_info -> isPublic = false
    const priv = parseTelegramPublicChannelHtml('<html><body>Private</body></html>', 'secretchan')
    assert.equal(priv.isPublic, false)

    // Public channel HTML -> parses title & posts
    const sampleHtml = `
      <div class="tgme_channel_info">
        <div class="tgme_channel_info_header_title"><span>Крипто Daily</span></div>
      </div>
      <div class="tgme_widget_message_wrap">
        <div class="tgme_widget_message" data-post="cryptodaily/101">
          <div class="tgme_widget_message_text">Биткоин обновил максимум выше 98000 долларов на фоне притока в ETF.</div>
          <time datetime="2026-11-26T09:20:00+00:00"></time>
        </div>
      </div>
    `
    const parsed = parseTelegramPublicChannelHtml(sampleHtml, 'cryptodaily')
    assert.equal(parsed.isPublic, true)
    assert.equal(parsed.title, 'Крипто Daily')
    assert.equal(parsed.posts.length, 1)
    assert.equal(parsed.posts[0]?.postId, 101)

    const ins = db
      .insert(channels)
      .values({
        userId: 1,
        username: 'cryptodaily',
        title: 'Крипто Daily',
        lastCheckedAt: null,
        lastPostId: null,
        createdAt: nowMs,
      })
      .run()
    const chRow = db.select().from(channels).where(eq(channels.id, Number(ins.lastInsertRowid))).get()!

    const sync1 = await syncSingleChannel({
      db,
      channelRow: chRow,
      fetchChannel: async () => parsed,
      provider: null,
      nowMs,
    })
    assert.equal(sync1.addedPosts, 1)

    // Immediate re-check within 30 min -> rate-limited
    const updatedChRow = db.select().from(channels).where(eq(channels.id, chRow.id)).get()!
    const sync2 = await syncSingleChannel({
      db,
      channelRow: updatedChRow,
      fetchChannel: async () => parsed,
      provider: null,
      nowMs: nowMs + 5 * 60_000,
    })
    assert.equal(sync2.skippedRateLimit, true)

    // Home now enables Digest button with count = 1, and GET /api/digest returns the post
    let fakeNow = nowMs
    const app = createApp({ db, nowProvider: () => fakeNow })
    const homeRes = await app.request('/api/home', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const homeJson = (await homeRes.json()) as { digest: { enabled: boolean; count: number } }
    assert.equal(homeJson.digest.enabled, true)
    assert.equal(homeJson.digest.count, 1)

    const digListRes = await app.request('/api/digest', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const digList = (await digListRes.json()) as {
      items: Array<{ id: number; channel: string; gist: string; time: string }>
    }
    assert.equal(digList.items.length, 1)
    assert.equal(digList.items[0]?.channel, 'Крипто Daily')
    assert.equal(digList.items[0]?.time, '14:20')

    // Next local day (2026-11-27 00:05 Tashkent): yesterday's digest posts are cleared/hidden
    fakeNow = Date.parse('2026-11-26T19:05:00.000Z')
    const homeNextDay = (await (
      await app.request('/api/home', { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { digest: { enabled: boolean; count: number } }
    assert.equal(homeNextDay.digest.count, 0)
    const digNextDay = (await (
      await app.request('/api/digest', { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { items: unknown[] }
    assert.equal(digNextDay.items.length, 0)

    // CORS preflight allows DELETE for note deletion from simulator/webview
    const preflight = await app.request('/api/notes/1', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'DELETE',
      },
    })
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /DELETE/)

    // Sticker/GIF descriptions follow user uiLang setting ('en' vs 'ru')
    await app.request('/api/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ uiLang: 'en' }),
    })
    const describedLangs: string[] = []
    const stickerBot = createBot('123456:TEST', {
      db,
      botConfig: { botInfo: TEST_BOT_INFO },
      getProvider: () => ({
        id: 'gemini',
        model: 'mock',
        async completeJson(opts) {
          return opts.schema.parse({
            priority: 'fyi',
            intent: 'info',
            gist: 'Sticker: waving bear',
            lang: 'en',
            drafts: [{ text: '👋', lens: '👋', slot: null }],
          })
        },
        async describeImage(_buf, _mime, _kind, lang) {
          describedLangs.push(lang ?? 'unset')
          return 'waving bear'
        },
      }),
      downloadTelegramFile: async () => Buffer.from([1, 2, 3]),
      nowProvider: () => nowMs,
    })
    const stickerApp = createApp({ db, tg: { bot: stickerBot, webhookSecret: 'sec_sticker' } })
    await stickerApp.request('/tg/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': 'sec_sticker',
      },
      body: JSON.stringify({
        update_id: 950,
        business_message: {
          message_id: 95,
          date: Math.floor(nowMs / 1000),
          business_connection_id: 'bc_p89',
          chat: { id: 8801, type: 'private', first_name: 'Bob' },
          from: { id: 8801, is_bot: false, first_name: 'Bob' },
          sticker: {
            file_id: 'st_1',
            file_unique_id: 'stu_1',
            type: 'regular',
            width: 512,
            height: 512,
            is_animated: false,
            is_video: false,
            emoji: '🐻',
          },
        },
      }),
    })
    assert.deepEqual(describedLangs, ['en'])
    const storedSticker = db
      .select({ text: messages.text })
      .from(messages)
      .where(eq(messages.chatId, 8801))
      .get()
    assert.equal(storedSticker?.text, '[Sticker 🐻: waving bear]')

    // Bot management views (/settings, /notes, /channels) include inline buttons
    db.insert(notes)
      .values({
        userId: 1,
        text: 'Тестовая заметка',
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .run()

    const settingsView = buildSettingsView(db, 1)
    assert.match(settingsView.text, /Glasses: connected/)
    assert.ok(settingsView.replyMarkup.inline_keyboard.length >= 2)

    const notesView = buildNotesListView(db, 1)
    assert.match(notesView.text, /1\. Тестовая заметка/)
    assert.equal(notesView.replyMarkup.inline_keyboard[0]?.[0]?.callback_data, 'nt:view:1')

    const noteDetail = buildNoteDetailView(db, 1, 1)!
    assert.match(noteDetail.text, /Тестовая заметка/)
    assert.ok(
      noteDetail.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'nt:edit:1'),
    )
    assert.ok(
      noteDetail.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'nt:delask:1'),
    )

    const calView = buildCalendarView(db, 1)
    assert.match(calView.text, /Google Calendar/)
    assert.ok(
      calView.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'st:google:connect'),
    )

    const channelsView = buildChannelsView(db, 1)
    assert.match(channelsView.text, /Крипто Daily/)
    assert.ok(channelsView.replyMarkup.inline_keyboard.length >= 2)
  } finally {
    sqlite.close()
  }
})

test('Digest link extraction, SSRF guard, and AI link-briefing', async () => {
  assert.equal(isSafePublicHttpUrl('https://habr.com/ru/articles/12345/'), true)
  assert.equal(isSafePublicHttpUrl('https://t.me/somechannel/42'), false)
  assert.equal(isSafePublicHttpUrl('http://127.0.0.1:8080/secret'), false)
  assert.equal(isSafePublicHttpUrl('http://192.168.1.1/admin'), false)
  assert.equal(isSafePublicHttpUrl('https://example.com/photo.png'), false)

  const urls = extractExternalUrlsFromPost(
    'Читайте <a href="https://example.com/news/1?utm=1&amp;ref=tg">подробнее</a> и https://t.me/chan/2',
    'Читайте подробнее и https://t.me/chan/2',
  )
  assert.deepEqual(urls, ['https://example.com/news/1?utm=1&ref=tg'])

  const mockProvider: LlmProvider = {
    id: 'gemini',
    model: 'mock',
    async completeJson(opts) {
      return opts.schema.parse({
        gist: 'Вышел релиз Node 24 с ускорением',
        linkBrief: 'В новой версии ускорили движок V8 и обновили встроенный fetch.',
      })
    },
  }

  const enriched = await summarizeChannelPostWithLink({
    postText: 'Вышел важный релиз, подробности по ссылке',
    links: ['https://example.com/node24'],
    provider: mockProvider,
    fetchLinked: async () => 'Node 24 release notes: V8 engine got faster and built-in fetch was updated with better streaming support.',
    uiLang: 'ru',
  })
  assert.equal(enriched.gist, 'Вышел релиз Node 24 с ускорением')
  assert.match(enriched.fullText, /По ссылке: В новой версии ускорили движок V8/)

  const fallback = await summarizeChannelPostWithLink({
    postText: 'Короткий пост без доступной статьи https://example.com/404',
    provider: mockProvider,
    fetchLinked: async () => null,
    uiLang: 'ru',
  })
  assert.equal(fallback.fullText, 'Короткий пост без доступной статьи https://example.com/404')
})

test('Voice note transcript cleanup and multi-note meeting brief preserve links and all notes', async () => {
  const { db, sqlite } = createDb(':memory:')
  try {
    runMigrations(db)
    const nowMs = Date.parse('2026-11-28T10:00:00.000Z')
    db.insert(users)
      .values({ tgUserId: 901, tz: 'Asia/Tashkent', createdAt: nowMs })
      .run()

    const polished = await cleanVoiceNoteTranscript(
      'Ну, э-э, запиши заметку: к встрече подготовить отчёт по PMBOK 8, короче, к 17:30.',
      {
        id: 'gemini',
        model: 'mock',
        async completeJson(opts) {
          return opts.schema.parse({
            text: 'Подготовить отчёт по PMBOK 8 к встрече в 17:30.',
          })
        },
      },
    )
    assert.equal(polished, 'Подготовить отчёт по PMBOK 8 к встрече в 17:30.')

    db.insert(notes)
      .values([
        {
          userId: 1,
          text: 'Первый пункт: проверить бюджет проекта',
          meetingEventId: 'ev_multi_1',
          meetingTitle: 'Синк',
          createdAt: nowMs,
          updatedAt: nowMs,
        },
        {
          userId: 1,
          text: 'Второй пункт: согласовать дедлайн на 5 декабря',
          meetingEventId: 'ev_multi_1',
          meetingTitle: 'Синк',
          createdAt: nowMs + 1000,
          updatedAt: nowMs + 1000,
        },
      ])
      .run()

    // Even when AI omits the link, generateMeetingBriefSummary preserves URLs from existing description
    const briefWithLink = await generateMeetingBriefSummary({
      db,
      userId: 1,
      event: {
        id: 'ev_multi_1',
        summary: 'Синк по проекту',
        description: 'Повестка и ссылка: https://meet.google.com/abc-defg-hij',
        startMs: nowMs + 3600_000,
        endMs: nowMs + 7200_000,
        attendees: [],
      },
      matchedChats: [],
      provider: {
        id: 'gemini',
        model: 'mock',
        async completeJson(opts) {
          return opts.schema.parse({
            summary: 'Повестка. Заметки: 1) Проверить бюджет; 2) Согласовать дедлайн на 5 декабря.',
          })
        },
      },
      nowMs,
    })
    assert.match(briefWithLink, /Проверить бюджет/)
    assert.match(briefWithLink, /Согласовать дедлайн на 5 декабря/)
    assert.match(briefWithLink, /https:\/\/meet\.google\.com\/abc-defg-hij/)

    // Fallback (no provider) also includes ALL attached notes + existing description
    const briefFallback = await generateMeetingBriefSummary({
      db,
      userId: 1,
      event: {
        id: 'ev_multi_1',
        summary: 'Синк по проекту',
        description: 'https://meet.google.com/abc-defg-hij',
        startMs: nowMs + 3600_000,
        endMs: nowMs + 7200_000,
        attendees: [],
      },
      matchedChats: [],
      provider: null,
      nowMs,
    })
    assert.match(briefFallback, /Первый пункт/)
    assert.match(briefFallback, /Второй пункт/)
    assert.match(briefFallback, /https:\/\/meet\.google\.com\/abc-defg-hij/)

    // /start view shows glasses/calendar status + section-only navigation buttons
    const startView = buildStartView(db, 1, 'test_pager_bot', 'Instructions')
    assert.match(startView.text, /Google Calendar: не подключён/)
    assert.ok(
      startView.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'menu:notes'),
    )
    assert.ok(
      startView.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'menu:calendar'),
    )
    assert.ok(
      startView.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'menu:devices'),
    )
    assert.ok(
      startView.replyMarkup.inline_keyboard.flat().some((b) => b.callback_data === 'menu:lang'),
    )

    // Switching uiLang to 'en' switches bot views to English
    patchUserSettings(db, 1, { uiLang: 'en' })
    const startViewEn = buildStartView(db, 1, 'test_pager_bot', 'Instructions')
    assert.match(startViewEn.text, /Pager · Main Menu/)
    assert.match(startViewEn.text, /Glasses:/)
    const calViewEn = buildCalendarView(db, 1)
    assert.match(calViewEn.text, /Status: not connected/)
    patchUserSettings(db, 1, { uiLang: 'ru' })

    // pruneEndedMeetingNotes removes meeting-linked notes after meeting ends, preserving active/unlinked notes
    db.insert(googleAccounts)
      .values({
        userId: 1,
        email: 'user@example.com',
        refreshTokenEnc: encryptSecret('mock_rt'),
        scope: 'https://www.googleapis.com/auth/calendar',
        updatedAt: nowMs,
      })
      .run()
    db.insert(notes)
      .values([
        {
          userId: 1,
          text: 'Заметка к завершившейся встрече',
          meetingEventId: 'ev_ended_1',
          meetingTitle: 'Ретро 09:00',
          createdAt: nowMs,
          updatedAt: nowMs,
        },
        {
          userId: 1,
          text: 'Обычная заметка без встречи',
          meetingEventId: null,
          meetingTitle: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      ])
      .run()

    const pruned = await pruneEndedMeetingNotes({
      db,
      userId: 1,
      nowMs,
      calendarClient: {
        async listUpcomingEvents() {
          return [
            {
              id: 'ev_ended_1',
              summary: 'Ретро',
              startMs: nowMs - 3600_000,
              endMs: nowMs - 1800_000,
              allDay: false,
            },
            {
              id: 'ev_multi_1',
              summary: 'Синк',
              startMs: nowMs + 3600_000,
              endMs: nowMs + 7200_000,
              allDay: false,
            },
          ]
        },
      },
    })
    assert.equal(pruned, 1)
    const remainingNotes = db.select().from(notes).where(eq(notes.userId, 1)).all()
    assert.ok(!remainingNotes.some((n) => n.meetingEventId === 'ev_ended_1'))
    assert.ok(remainingNotes.some((n) => n.meetingEventId === 'ev_multi_1'))
    assert.ok(remainingNotes.some((n) => n.text === 'Обычная заметка без встречи'))
  } finally {
    sqlite.close()
  }
})

test('Meeting localization (EN) and no duplicate suggestCreateMeeting after meeting creation', async () => {
  const { sqlite, db } = createDb(':memory:')
  runMigrations(db)

  try {
    const nowMs = Date.now()
    const lunchEn = parseProposedMeetingTime(
      'Can we meet tomorrow at 15:00?',
      Date.parse('2026-11-28T05:00:00.000Z'),
      'Asia/Tashkent',
      'en',
    )
    assert.ok(lunchEn)
    assert.equal(lunchEn.displayWhen, 'Tomorrow 15:00-15:30')
    assert.equal(lunchEn.shortWhen, 'tomorrow 15:00')

    const evalRu = evaluateProposedMeeting({
      fromName: 'Alex',
      text: 'Давай встретимся завтра в 15:00?',
      events: [],
      nowMs: Date.parse('2026-11-28T05:00:00.000Z'),
      tz: 'Asia/Tashkent',
      lang: 'ru',
    })
    assert.ok(evalRu)
    assert.equal(evalRu.displayWhen, 'Завтра 15:00-15:30')

    const localized = localizeProposedMeeting(evalRu, {
      nowMs: Date.parse('2026-11-28T05:00:00.000Z'),
      tz: 'Asia/Tashkent',
      lang: 'en',
    })
    assert.equal(localized.title, 'Meeting: Alex')
    assert.equal(localized.displayWhen, 'Tomorrow 15:00-15:30')
    assert.equal(localized.shortWhen, 'tomorrow 15:00')

    // Setup user, device, and message with proposedMeeting
    db.insert(users)
      .values({
        id: 1,
        tgUserId: 1001,
        tgName: 'Owner',
        businessConnectionId: 'bc_dup',
        canReply: true,
        isEnabled: true,
        tz: 'Asia/Tashkent',
        createdAt: nowMs,
      })
      .run()
    const token = generateDeviceToken()
    db.insert(devices)
      .values({ userId: 1, tokenHash: sha256Hex(token), createdAt: nowMs, revokedAt: null })
      .run()
    db.insert(googleAccounts)
      .values({
        userId: 1,
        email: 'owner@example.com',
        refreshTokenEnc: encryptSecret('rt'),
        scope: 'https://www.googleapis.com/auth/calendar.events',
        updatedAt: nowMs,
      })
      .run()

    const pmFuture = evaluateProposedMeeting({
      fromName: 'Alex',
      text: 'Meet tomorrow at 15:00?',
      events: [],
      nowMs,
      tz: 'Asia/Tashkent',
      lang: 'en',
    })
    assert.ok(pmFuture)

    const msgInserted = db
      .insert(messages)
      .values({
        userId: 1,
        chatId: 5001,
        tgMessageId: 901,
        fromTgUserId: 5001,
        fromName: 'Alex',
        businessConnectionId: 'bc_dup',
        isFromOwner: false,
        text: 'Meet tomorrow at 15:00?',
        aiJson: JSON.stringify({
          priority: 'needs_reply',
          intent: 'meeting',
          gist: 'Meet tomorrow 15:00',
          drafts: [{ lens: 'Yes, sure', text: 'Yes, sure' }],
          proposedMeeting: pmFuture,
        }),
        receivedAt: nowMs,
        status: 'new',
        expiresAt: nowMs + 48 * 3600_000,
      })
      .returning()
      .get()

    const calendarEvents: Array<{ id: string; summary: string; startMs: number; endMs: number; allDay: boolean }> = []
    const app = createApp({
      db,
      nowProvider: () => nowMs,
      sendTelegramMessage: async () => ({ messageId: 902 }),
      calendarClient: {
        async listUpcomingEvents() {
          return calendarEvents
        },
        async createEvent(p) {
          calendarEvents.push({
            id: 'ev_new_1',
            summary: p.summary,
            startMs: Date.parse(p.startIso),
            endMs: Date.parse(p.endIso),
            allDay: false,
          })
          return { eventId: 'ev_new_1' }
        },
      },
    })

    // 1) First reply -> suggestCreateMeeting: true
    const send1 = await app.request(`/api/msg/${msgInserted.id}/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Yes, sure' }),
    })
    assert.equal(send1.status, 200)
    const send1Body = (await send1.json()) as { suggestCreateMeeting?: boolean }
    assert.equal(send1Body.suggestCreateMeeting, true)

    // 2) Create meeting -> clears proposedMeeting from message
    const createRes = await app.request('/api/meetings/create', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: pmFuture.title,
        startIso: pmFuture.startIso,
        endIso: pmFuture.endIso,
      }),
    })
    assert.equal(createRes.status, 201)

    // 3) Second reply -> suggestCreateMeeting must NOT be true
    const send2 = await app.request(`/api/msg/${msgInserted.id}/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Yes, sure' }),
    })
    assert.equal(send2.status, 200)
    const send2Body = (await send2.json()) as { suggestCreateMeeting?: boolean }
    assert.ok(!send2Body.suggestCreateMeeting)
  } finally {
    sqlite.close()
  }
})

test('deleted_business_messages removes message from DB and st:chats:clear clears all user chats', async () => {
  const { sqlite, db } = createDb(':memory:')
  runMigrations(db)

  try {
    const nowMs = Date.now()
    db.insert(users)
      .values({
        id: 1,
        tgUserId: 1001,
        tgName: 'Owner',
        businessConnectionId: 'bc_del_1',
        canReply: true,
        isEnabled: true,
        tz: 'Asia/Tashkent',
        createdAt: nowMs,
      })
      .run()

    db.insert(messages)
      .values([
        {
          userId: 1,
          chatId: 7001,
          tgMessageId: 101,
          fromTgUserId: 7001,
          fromName: 'Bob',
          businessConnectionId: 'bc_del_1',
          isFromOwner: false,
          text: 'Hello 1',
          receivedAt: nowMs,
          status: 'new',
          expiresAt: nowMs + 48 * 3600_000,
        },
        {
          userId: 1,
          chatId: 7002,
          tgMessageId: 102,
          fromTgUserId: 7002,
          fromName: 'Alice',
          businessConnectionId: 'bc_del_1',
          isFromOwner: false,
          text: 'Hello 2',
          receivedAt: nowMs,
          status: 'new',
          expiresAt: nowMs + 48 * 3600_000,
        },
      ])
      .run()

    const bot = createBot('123456:TEST', { db, botConfig: { botInfo: TEST_BOT_INFO } })
    bot.api.config.use(async () => ({ ok: true, result: true }) as never)
    const events: UserEvent[] = []
    const unsub = subscribeUserEvents(1, (ev) => events.push(ev))

    try {
      await bot.handleUpdate({
        update_id: 9901,
        deleted_business_messages: {
          business_connection_id: 'bc_del_1',
          chat: { id: 7001, type: 'private', first_name: 'Bob' },
          message_ids: [101],
        },
      })

      const afterDelete = db.select().from(messages).where(eq(messages.userId, 1)).all()
      assert.equal(afterDelete.length, 1)
      assert.equal(afterDelete[0]!.chatId, 7002)
      assert.ok(events.some((e) => e.type === 'sync'))

      // Clear all chats via callback
      await bot.handleUpdate({
        update_id: 9902,
        callback_query: {
          id: 'cb_clear_1',
          from: { id: 1001, is_bot: false, first_name: 'Owner' },
          chat_instance: 'ci_1',
          data: 'st:chats:clear',
          message: {
            message_id: 50,
            date: Math.floor(nowMs / 1000),
            chat: { id: 1001, type: 'private', first_name: 'Owner' },
            text: 'Settings',
          },
        },
      })

      const afterClear = db.select().from(messages).where(eq(messages.userId, 1)).all()
      assert.equal(afterClear.length, 0)
    } finally {
      unsub()
    }
  } finally {
    sqlite.close()
  }
})

test('findRelevantNotes matches food/preference notes for dinner questions', () => {
  const { sqlite, db } = createDb(':memory:')
  runMigrations(db)

  try {
    const nowMs = Date.now()
    db.insert(users)
      .values({
        id: 1,
        tgUserId: 1001,
        tgName: 'Owner',
        businessConnectionId: 'bc_food_1',
        canReply: true,
        isEnabled: true,
        tz: 'Asia/Tashkent',
        createdAt: nowMs,
      })
      .run()

    db.insert(notes)
      .values([
        {
          userId: 1,
          text: 'Я люблю куриный суп',
          createdAt: nowMs,
          updatedAt: nowMs,
        },
        {
          userId: 1,
          text: 'Гульнора — это моя мама',
          createdAt: nowMs,
          updatedAt: nowMs,
        },
        {
          userId: 1,
          text: 'Оплатить интернет в пятницу',
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      ])
      .run()

    const matched = findRelevantNotes(
      db,
      1,
      'Гульнора Что приготовить на ужин, котлеты или что-то другое?',
      5,
    )
    assert.equal(matched.length, 2)
    assert.ok(matched.some((n) => /куриный суп/i.test(n.text)))
    assert.ok(matched.some((n) => /моя мама/i.test(n.text)))

    const prompt = buildTriageUserPrompt({
      fromName: 'Мама',
      text: 'Что приготовить на ужин?',
      recentMessages: [],
      tz: 'Asia/Tashkent',
      relevantNotes: matched,
    })
    assert.match(prompt, /Tone of voice:.*Мама/)
    assert.match(prompt, /куриный суп/i)
  } finally {
    sqlite.close()
  }
})
