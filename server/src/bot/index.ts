import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm'
import { Api, Bot, type BotConfig, type Context } from 'grammy'
import type { BusinessConnection, Update, User } from 'grammy/types'
import { getProviderForUser, type LlmProvider } from '../ai/provider.js'
import { buildMediaFallbackTriage, triageMessage, type MessageMedia } from '../ai/triage.js'
import { getDb, type AppDb } from '../db/index.js'
import { aiSettings, devices, googleAccounts, linkTokens, messages, pairCodes, users } from '../db/schema.js'
import { decryptSecret, generateLinkToken, sha256Hex } from '../lib/crypto.js'
import { publishUserEvent } from '../lib/events.js'
import {
  computeFreeSlots,
  createDefaultGoogleCalendarClient,
  resolveUserTimeZone,
  type CalendarSlot,
  type GoogleCalendarClient,
} from '../lib/google-calendar.js'
import { fetchPublicChannelPage } from '../lib/digest-service.js'
import { logger } from '../lib/logger.js'
import { formatGifText, formatStickerText } from '../lib/media-label.js'
import {
  fetchUserUpcomingMeetings,
  rescheduleMeetingByMinutes,
  sendLateNoticeForMeeting,
} from '../lib/meetings-service.js'
import { findRelevantNotes, getRecentNotesForContext } from '../lib/notes-service.js'
import { evaluateProposedMeeting } from '../lib/schedule-conflict.js'
import { invalidateHomeCalendarCache } from '../routes/home.js'
import { getUserSettings } from '../routes/settings.js'
import { transcodeMediaToWav16k, type TranscodeMediaToWavFn } from '../voice/transcode.js'
import { buildCalendarView, buildStartView, bt, getBotLang, registerBotManagement, sendCleanMenuView } from './management.js'

const MAX_INCOMING_MEDIA_BYTES = 20 * 1024 * 1024
const MAX_INCOMING_MEDIA_DURATION_SEC = 5 * 60

export const ALLOWED_WEBHOOK_UPDATES: ReadonlyArray<Exclude<keyof Update, 'update_id'>> = [
  'message',
  'callback_query',
  'business_connection',
  'business_message',
  'edited_business_message',
  'deleted_business_messages',
  'my_chat_member',
  'chat_join_request',
]

export const BOT_COMMANDS = [
  { command: 'start', description: 'Главное меню и подключение очков' },
  { command: 'notes', description: 'Заметки и привязка к встречам' },
  { command: 'google', description: 'Подключить или отключить Google Calendar' },
  { command: 'channels', description: 'Каналы для дайджеста' },
  { command: 'clear', description: 'Очистить все чаты на очках' },
  { command: 'settings', description: 'Статус и управление' },
  { command: 'unpair', description: 'Отвязать очки' },
]

const MESSAGE_TTL_MS = 48 * 60 * 60 * 1000
const LINK_TOKEN_TTL_MS = 10 * 60 * 1000
const DEFAULT_BOT_USERNAME = 'pager_even_bot'

function resolvePublicBaseUrl(): string {
  const fromEnv = process.env.PUBLIC_BASE_URL?.trim()
  if (fromEnv) return fromEnv.replace(/\/+$/, '')
  const port = process.env.PORT?.trim() || '8787'
  return `http://localhost:${port}`
}

let cachedBotUsername: string | null = null

export async function getBotUsername(): Promise<string> {
  const fromEnv = process.env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '')
  if (fromEnv) return fromEnv
  if (cachedBotUsername) return cachedBotUsername

  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (token) {
    try {
      const me = await new Api(token).getMe()
      if (me.username) {
        cachedBotUsername = me.username
        return cachedBotUsername
      }
    } catch {
      logger.warn('bot_username_lookup_failed')
    }
  }

  return DEFAULT_BOT_USERNAME
}

function buildConnectInstructions(botUsername: string): string {
  return [
    'Чтобы подключить бота к личным чатам:',
    `• Без Premium: Профиль → Изменить → Автоматизация чатов → @${botUsername} (выберите чаты и включите право ответа).`,
    `• Telegram Premium: Settings → Telegram Business → Chatbots → @${botUsername}.`,
  ].join('\n')
}

function formatDisplayName(user: User): string {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim()
  return fullName || user.username || String(user.id)
}

function extractCanReply(conn: BusinessConnection): boolean {
  const legacyCanReply = (conn as { can_reply?: boolean }).can_reply
  return Boolean(conn.rights?.can_reply ?? legacyCanReply)
}

function upsertTgUser(db: AppDb, tgUser: User) {
  const tgName = formatDisplayName(tgUser)
  db.insert(users)
    .values({
      tgUserId: tgUser.id,
      tgName,
      tz: resolveUserTimeZone(),
      createdAt: Date.now(),
    })
    .onConflictDoUpdate({
      target: users.tgUserId,
      set: { tgName },
    })
    .run()

  return db.select().from(users).where(eq(users.tgUserId, tgUser.id)).get()!
}

function upsertBusinessConnection(db: AppDb, conn: BusinessConnection) {
  const tgName = formatDisplayName(conn.user)
  const canReply = extractCanReply(conn)
  const rightsJson = conn.rights ? JSON.stringify(conn.rights) : null
  const now = Date.now()

  db.insert(users)
    .values({
      tgUserId: conn.user.id,
      tgName,
      businessConnectionId: conn.id,
      canReply,
      isEnabled: conn.is_enabled,
      businessRightsJson: rightsJson,
      tz: resolveUserTimeZone(),
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: users.tgUserId,
      set: {
        tgName,
        businessConnectionId: conn.id,
        canReply,
        isEnabled: conn.is_enabled,
        businessRightsJson: rightsJson,
      },
    })
    .run()

  return db.select().from(users).where(eq(users.tgUserId, conn.user.id)).get()
}

async function claimPairCode(
  db: AppDb,
  ctx: Context,
  code: string,
  botUsername: string,
): Promise<void> {
  const from = ctx.from
  if (!from) return

  const user = upsertTgUser(db, from)
  const now = Date.now()

  const existing = db.select().from(pairCodes).where(eq(pairCodes.code, code)).get()

  if (
    !existing ||
    existing.usedAt !== null ||
    existing.userId !== null ||
    existing.expiresAt <= now
  ) {
    logger.warn('pair_code_rejected', {
      updateId: ctx.update.update_id,
      userId: user.id,
      tgUserId: from.id,
    })
    await ctx.reply('Код недействителен или истёк. Запросите новый код на очках.')
    return
  }

  const updateRes = db
    .update(pairCodes)
    .set({ userId: user.id })
    .where(
      and(
        eq(pairCodes.code, code),
        isNull(pairCodes.userId),
        isNull(pairCodes.usedAt),
        gt(pairCodes.expiresAt, now),
      ),
    )
    .run()

  if (updateRes.changes !== 1) {
    await ctx.reply('Код недействителен или уже использован. Запросите новый код на очках.')
    return
  }

  logger.info('pair_code_claimed', {
    updateId: ctx.update.update_id,
    pairId: existing.pairId,
    userId: user.id,
    tgUserId: from.id,
  })

  const startView = buildStartView(db, user.id)
  const hasBusinessConnection = Boolean(user.businessConnectionId && user.isEnabled)
  if (hasBusinessConnection) {
    await ctx.reply('Glasses connected ✓', { reply_markup: startView.replyMarkup })
    return
  }

  await ctx.reply(`Glasses connected ✓\n\n${buildConnectInstructions(botUsername)}`, {
    reply_markup: startView.replyMarkup,
  })
}

export function createBot(
  token: string,
  options?: {
    db?: AppDb
    botConfig?: BotConfig<Context>
    getProvider?: (userId: number) => LlmProvider | null
    calendarClient?: GoogleCalendarClient
    downloadTelegramFile?: (fileId: string) => Promise<Buffer>
    transcodeMediaToWav?: TranscodeMediaToWavFn
    fetchChannel?: typeof fetchPublicChannelPage
    sendOwnerAlert?: (tgUserId: number, text: string) => Promise<void>
    nowProvider?: () => number
  },
): Bot {
  const db = options?.db ?? getDb()
  const resolveProvider =
    options?.getProvider ?? ((userId: number) => getProviderForUser(userId, { db }))
  const calendarClient = options?.calendarClient ?? createDefaultGoogleCalendarClient()
  const transcodeMedia = options?.transcodeMediaToWav ?? transcodeMediaToWav16k
  const nowFn = options?.nowProvider ?? (() => Date.now())
  const bot = new Bot(token, options?.botConfig)
  const notifyOwner =
    options?.sendOwnerAlert ??
    (async (tgUserId: number, text: string) => {
      await bot.api.sendMessage(tgUserId, text)
    })

  const downloadFile =
    options?.downloadTelegramFile ??
    (async (fileId: string): Promise<Buffer> => {
      const file = await bot.api.getFile(fileId)
      if (!file.file_path) {
        throw new Error('telegram_file_path_missing')
      }
      const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (!res.ok || !res.body) {
        throw new Error(`telegram_file_download_http_${res.status}`)
      }
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > MAX_INCOMING_MEDIA_BYTES) {
            await reader.cancel()
            throw new Error('telegram_file_too_large')
          }
          chunks.push(value)
        }
      }
      return Buffer.concat(chunks)
    })

  async function resolveBotUsername(ctx: Context): Promise<string> {
    if (ctx.me?.username) {
      cachedBotUsername = ctx.me.username
      return ctx.me.username
    }
    return getBotUsername()
  }

  bot.command('start', async (ctx) => {
    const botUsername = await resolveBotUsername(ctx)
    const payload = ctx.match.trim()

    if (payload.length > 0) {
      if (/^\d{6}$/.test(payload)) {
        await claimPairCode(db, ctx, payload, botUsername)
        return
      }
      await ctx.reply('Неверный формат кода. Отправьте 6 цифр с экрана очков.')
      return
    }

    if (ctx.from) {
      const user = upsertTgUser(db, ctx.from)
      logger.info('bot_start_command', {
        updateId: ctx.update.update_id,
        userId: user.id,
        tgUserId: ctx.from.id,
      })
      const view = buildStartView(db, user.id, botUsername)
      await sendCleanMenuView(ctx, view)
      return
    }

    await ctx.reply(
      [
        'Привет! Это Pager — AI-пейджер для Telegram на очках Even Realities G2.',
        '',
        buildConnectInstructions(botUsername),
      ].join('\n'),
    )
  })

  bot.command('unpair', async (ctx) => {
    const from = ctx.from
    if (!from) return

    const user = db.select().from(users).where(eq(users.tgUserId, from.id)).get()
    if (!user) {
      await ctx.reply('Устройства не найдены.')
      return
    }

    const now = Date.now()
    const revokeRes = db
      .update(devices)
      .set({ revokedAt: now })
      .where(and(eq(devices.userId, user.id), isNull(devices.revokedAt)))
      .run()

    db.delete(googleAccounts).where(eq(googleAccounts.userId, user.id)).run()
    db.delete(aiSettings).where(eq(aiSettings.userId, user.id)).run()
    invalidateHomeCalendarCache(user.id)
    publishUserEvent(user.id, { type: 'sync', scope: 'all' })

    logger.info('devices_unpaired', {
      updateId: ctx.update.update_id,
      userId: user.id,
      tgUserId: from.id,
      revokedCount: revokeRes.changes,
    })

    const lang = getBotLang(db, user.id)
    await ctx.reply(bt(lang, 'Все устройства отвязаны ✓', 'All devices unpaired ✓'))
  })

  bot.command('google', async (ctx) => {
    const from = ctx.from
    if (!from) return

    const user = upsertTgUser(db, from)
    const lang = getBotLang(db, user.id)
    const gAcc = db.select().from(googleAccounts).where(eq(googleAccounts.userId, user.id)).get()
    if (gAcc) {
      await sendCleanMenuView(ctx, buildCalendarView(db, user.id))
      return
    }

    const rawToken = generateLinkToken()
    const now = Date.now()

    db.insert(linkTokens)
      .values({
        tokenHash: sha256Hex(rawToken),
        userId: user.id,
        purpose: 'google',
        expiresAt: now + LINK_TOKEN_TTL_MS,
        usedAt: null,
      })
      .run()

    const url = `${resolvePublicBaseUrl()}/auth/google/start?t=${encodeURIComponent(rawToken)}`
    logger.info('google_link_issued', {
      updateId: ctx.update.update_id,
      userId: user.id,
    })

    await ctx.reply(
      bt(
        lang,
        `Откройте ссылку в обычном браузере, чтобы подключить Google Calendar (действует 10 минут):\n${url}`,
        `Open this link in your browser to connect Google Calendar (valid for 10 minutes):\n${url}`,
      ),
      { link_preview_options: { is_disabled: true } },
    )
  })

  async function runEnrichedTriage(params: {
    ownerId: number
    ownerTgUserId: number
    fromDisplayName: string
    text: string
    recentMessages: Array<{ fromName: string; text: string; receivedAt: number }>
    tz: string
    nowMs: number
    provider: LlmProvider | null
  }) {
    const matchedNotes = findRelevantNotes(
      db,
      params.ownerId,
      `${params.fromDisplayName} ${params.text}`,
      5,
    )
    const relevantNotes =
      matchedNotes.length > 0 ? matchedNotes : getRecentNotesForContext(db, params.ownerId, 5)

    // 1) Check Google Calendar BEFORE calling LLM so AI gets exact busy/free facts
    let calendarConnected = false
    let upcomingEvents: Awaited<ReturnType<typeof fetchUserUpcomingMeetings>>['events'] = []
    try {
      const fetched = await fetchUserUpcomingMeetings({
        db,
        userId: params.ownerId,
        calendarClient,
        nowMs: params.nowMs,
        horizonHours: 72,
      })
      calendarConnected = fetched.connected
      upcomingEvents = fetched.events
    } catch {
      logger.warn('triage_calendar_fetch_failed', { userId: params.ownerId })
    }

    const ownerCfg = getUserSettings(db, params.ownerId)
    const proposed = evaluateProposedMeeting({
      fromName: params.fromDisplayName,
      text: params.text,
      events: calendarConnected ? upcomingEvents : [],
      nowMs: params.nowMs,
      tz: params.tz,
      lang: ownerCfg.uiLang,
    })

    const calendarContextLines: string[] = []
    if (calendarConnected) {
      if (proposed && !proposed.isFree && proposed.conflict) {
        calendarContextLines.push(
          `BUSY at requested time (${proposed.displayWhen}): conflict "${proposed.conflict.title}" ${proposed.conflict.start}-${proposed.conflict.end}.`,
        )
        if (proposed.altSlots.length > 0) {
          calendarContextLines.push(
            `Nearest free slots: ${proposed.altSlots.map((s) => s.displayWhen).join(', ')}.`,
          )
        }
        calendarContextLines.push(
          'STRICT RULE: Do NOT say the user is free or agree to the requested time.',
        )
      } else if (proposed && proposed.isFree) {
        calendarContextLines.push(`FREE at requested time (${proposed.displayWhen}).`)
      }
      if (upcomingEvents.length > 0) {
        const busySummary = upcomingEvents
          .filter((e) => !e.allDay)
          .slice(0, 8)
          .map(
            (e) =>
              `- ${e.summary}: ${new Date(e.startMs).toLocaleString('en-GB', { timeZone: params.tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}–${new Date(e.endMs).toLocaleTimeString('en-GB', { timeZone: params.tz, hour: '2-digit', minute: '2-digit' })}`,
          )
          .join('\n')
        if (busySummary) {
          calendarContextLines.push(`Busy events (next 72h):\n${busySummary}`)
        }
      }
    }

    const { result: triage, usedFallback, providerId } = await triageMessage(
      {
        fromName: params.fromDisplayName,
        text: params.text,
        recentMessages: params.recentMessages,
        tz: params.tz,
        nowMs: params.nowMs,
        calendarContext: calendarContextLines.length > 0 ? calendarContextLines.join('\n') : undefined,
        relevantNotes,
      },
      params.provider,
    )

    let storedPayload: Record<string, unknown> = { ...triage }

    if (proposed) {
      storedPayload = {
        ...storedPayload,
        proposedMeeting: proposed,
      }

      if (!proposed.isFree && proposed.conflict) {
        // 2) Hard-filter any affirmative / "free" AI drafts so a conflict NEVER shows "Да, свободен"
        const isAffirmativeOrFreeDraft = (text: string): boolean => {
          const lower = text.toLowerCase()
          if (/(свобод|конечно|договорил|подходит|подойдет|подойдёт|хорошо|ладно|буду\b|смогу\b)/iu.test(lower)) {
            return !/(не\s+свобод|не\s+смогу|не\s+подойд|занят)/iu.test(lower)
          }
          if (/^\s*(да|ок|окей|давай|yes|sure|ok|okay)(?![\p{L}\p{N}])/iu.test(lower)) {
            return true
          }
          return false
        }

        const freeDraft = proposed.conflict.freeReplyDraft
        const safeAiDrafts = triage.drafts.filter(
          (d) =>
            !isAffirmativeOrFreeDraft(d.lens) &&
            (!freeDraft || d.lens.toLowerCase() !== freeDraft.toLowerCase()),
        )

        const fallbackDecline = /[а-яё]/i.test(params.text)
          ? { text: 'В это время занят', lens: 'В это время занят', slot: null }
          : { text: 'Busy at that time', lens: 'Busy at that time', slot: null }

        const updatedDrafts = [
          ...(freeDraft ? [{ text: freeDraft, lens: freeDraft, slot: null }] : []),
          ...safeAiDrafts,
          ...(safeAiDrafts.length === 0 ? [fallbackDecline] : []),
        ].slice(0, 4)

        storedPayload = {
          ...storedPayload,
          priority: 'urgent',
          intent: 'schedule',
          drafts: updatedDrafts,
          conflict: proposed.conflict,
        }

        const userCfg = getUserSettings(db, params.ownerId)
        if (userCfg.conflictAlerts) {
          try {
            await notifyOwner(
              params.ownerTgUserId,
              `⚠ Ты занят. ${params.fromDisplayName} предлагает встречу ${proposed.shortWhen} — у тебя ${proposed.conflict.title} ${proposed.conflict.start}–${proposed.conflict.end}`,
            )
          } catch {
            logger.warn('conflict_owner_alert_failed', { userId: params.ownerId })
          }
        }
      }
    }

    return { triage, storedPayload, usedFallback, providerId }
  }

  bot.on('message:text', async (ctx, next) => {
    if (ctx.chat.type !== 'private') {
      await next()
      return
    }
    const text = ctx.message.text.trim()
    if (!/^\d{6}$/.test(text)) {
      await next()
      return
    }

    const botUsername = await resolveBotUsername(ctx)
    await claimPairCode(db, ctx, text, botUsername)
  })

  registerBotManagement({
    bot,
    db,
    calendarClient,
    resolveProvider,
    downloadFile,
    transcodeMedia,
    resolvePublicBaseUrl,
    fetchChannel: options?.fetchChannel,
  })

  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data
    const from = ctx.from
    if (!from || (!data.startsWith('mt:late:') && !data.startsWith('mt:shift:'))) {
      await ctx.answerCallbackQuery()
      return
    }

    const user = db.select().from(users).where(eq(users.tgUserId, from.id)).get()
    if (!user) {
      await ctx.answerCallbackQuery({ text: 'Пользователь не найден' })
      return
    }

    const isLate = data.startsWith('mt:late:')
    const eventIdPrefix = isLate ? data.slice('mt:late:'.length) : data.slice('mt:shift:'.length)

    try {
      const { events, tz } = await fetchUserUpcomingMeetings({
        db,
        userId: user.id,
        calendarClient,
        nowMs: Date.now(),
        horizonHours: 48,
      })
      const ev = events.find((item) => item.id === eventIdPrefix || item.id.startsWith(eventIdPrefix))
      if (!ev) {
        await ctx.answerCallbackQuery({ text: 'Встреча не найдена' })
        return
      }

      if (isLate) {
        const res = await sendLateNoticeForMeeting({
          db,
          userId: user.id,
          event: ev,
        })
        if (res.sentCount === 0) {
          await ctx.answerCallbackQuery({ text: 'Участник не найден в чатах Telegram' })
          return
        }
        await ctx.answerCallbackQuery({ text: 'Отправлено: Опаздываю на 5 мин' })
        await ctx.reply('Отправил участнику: «Опаздываю на 5 мин».')
      } else {
        const res = await rescheduleMeetingByMinutes({
          db,
          userId: user.id,
          event: ev,
          shiftMinutes: 30,
          calendarClient,
          tz,
        })
        if (!res.ok) {
          const msg =
            res.error === 'calendar_readonly'
              ? 'Нет прав на запись календаря. Переподключите: /google'
              : 'Календарь не подключён. Выполните /google'
          await ctx.answerCallbackQuery({ text: 'Нужно переподключить /google' })
          await ctx.reply(msg)
          return
        }
        await ctx.answerCallbackQuery({ text: `Перенесено на ${res.newRange}` })
        await ctx.reply(`Встреча перенесена на +30 мин (${res.newRange}).`)
      }
    } catch {
      await ctx.answerCallbackQuery({ text: 'Ошибка выполнения' })
    }
  })

  bot.on('business_connection', (ctx) => {
    const conn = ctx.businessConnection
    const user = upsertBusinessConnection(db, conn)

    logger.info('business_connection_updated', {
      updateId: ctx.update.update_id,
      userId: user?.id ?? null,
      tgUserId: conn.user.id,
      connectionId: conn.id,
      canReply: extractCanReply(conn),
      isEnabled: conn.is_enabled,
    })
  })

  bot.on('deleted_business_messages', async (ctx) => {
    const deleted = ctx.deletedBusinessMessages
    if (!deleted || deleted.message_ids.length === 0) return

    const owner = db
      .select()
      .from(users)
      .where(eq(users.businessConnectionId, deleted.business_connection_id))
      .get()
    if (!owner) return

    const result = db
      .delete(messages)
      .where(
        and(
          eq(messages.userId, owner.id),
          eq(messages.chatId, deleted.chat.id),
          inArray(messages.tgMessageId, deleted.message_ids),
        ),
      )
      .run()

    if (result.changes > 0) {
      publishUserEvent(owner.id, { type: 'sync', scope: 'all' })
      logger.info('business_messages_deleted', {
        updateId: ctx.update.update_id,
        userId: owner.id,
        chatId: deleted.chat.id,
        deletedCount: result.changes,
      })
    }
  })

  bot.on('business_message', async (ctx) => {
    const msg = ctx.businessMessage
    const connectionId = msg.business_connection_id
    if (!connectionId) {
      logger.warn('business_message_missing_connection_id', {
        updateId: ctx.update.update_id,
        tgMessageId: msg.message_id,
      })
      return
    }

    let owner = db
      .select()
      .from(users)
      .where(eq(users.businessConnectionId, connectionId))
      .get()

    if (!owner) {
      try {
        const remoteConn = await ctx.api.getBusinessConnection(connectionId)
        owner = upsertBusinessConnection(db, remoteConn)
      } catch {
        logger.error('business_connection_lookup_failed', {
          updateId: ctx.update.update_id,
          connectionId,
        })
        return
      }
    }

    if (!owner) {
      logger.warn('business_message_owner_not_found', {
        updateId: ctx.update.update_id,
        connectionId,
      })
      return
    }

    if (!msg.from || msg.from.id === owner.tgUserId) {
      logger.info('business_message_skipped_from_owner', {
        updateId: ctx.update.update_id,
        userId: owner.id,
        chatId: msg.chat.id,
        tgMessageId: msg.message_id,
      })
      return
    }

    const now = nowFn()
    const receivedAt = msg.date ? msg.date * 1000 : now
    const expiresAt = now + MESSAGE_TTL_MS
    const fromDisplayName = formatDisplayName(msg.from)

    const rawMedia: {
      kind: MessageMedia['kind']
      fileId: string
      duration: number
      fileSize: number
    } | null = msg.voice
      ? {
          kind: 'voice',
          fileId: msg.voice.file_id,
          duration: msg.voice.duration ?? 0,
          fileSize: msg.voice.file_size ?? 0,
        }
      : msg.video_note
        ? {
            kind: 'video_note',
            fileId: msg.video_note.file_id,
            duration: msg.video_note.duration ?? 0,
            fileSize: msg.video_note.file_size ?? 0,
          }
        : msg.audio
          ? {
              kind: 'audio',
              fileId: msg.audio.file_id,
              duration: msg.audio.duration ?? 0,
              fileSize: msg.audio.file_size ?? 0,
            }
          : null

    if (rawMedia) {
      const isTooLong =
        rawMedia.fileSize > MAX_INCOMING_MEDIA_BYTES ||
        rawMedia.duration > MAX_INCOMING_MEDIA_DURATION_SEC

      const initialMedia: MessageMedia = isTooLong
        ? { kind: rawMedia.kind, duration: rawMedia.duration, tooLong: true }
        : { kind: rawMedia.kind, duration: rawMedia.duration }

      const insertResult = db
        .insert(messages)
        .values({
          userId: owner.id,
          chatId: msg.chat.id,
          tgMessageId: msg.message_id,
          fromTgUserId: msg.from.id,
          fromName: fromDisplayName,
          businessConnectionId: connectionId,
          text: '',
          mediaJson: JSON.stringify(initialMedia),
          receivedAt,
          status: 'new',
          expiresAt,
        })
        .onConflictDoNothing()
        .run()

      const isDuplicate = insertResult.changes === 0

      logger.info('business_media_received', {
        updateId: ctx.update.update_id,
        userId: owner.id,
        chatId: msg.chat.id,
        tgMessageId: msg.message_id,
        kind: rawMedia.kind,
        duration: rawMedia.duration,
        status: isDuplicate ? 'duplicate' : isTooLong ? 'too_long' : 'queued',
      })

      if (isDuplicate) {
        return
      }

      const insertedId = Number(insertResult.lastInsertRowid)
      const ownerId = owner.id
      const ownerTz = resolveUserTimeZone(owner.tz)
      const chatId = msg.chat.id
      const updateId = ctx.update.update_id

      if (isTooLong) {
        const fallbackTriage = buildMediaFallbackTriage(initialMedia)
        db.update(messages)
          .set({
            aiJson: JSON.stringify(fallbackTriage),
            mediaJson: JSON.stringify(initialMedia),
          })
          .where(eq(messages.id, insertedId))
          .run()

        publishUserEvent(ownerId, {
          type: 'inbox',
          messageId: insertedId,
          chatId,
        })
        return
      }

      void (async () => {
        try {
          const mediaBytes = await downloadFile(rawMedia.fileId)
          if (mediaBytes.byteLength > MAX_INCOMING_MEDIA_BYTES) {
            throw new Error('telegram_file_too_large')
          }

          const wavBuffer = await transcodeMedia(mediaBytes)
          const provider = resolveProvider(ownerId)
          if (!provider?.transcribeAudio) {
            throw new Error('transcribe_provider_unavailable')
          }

          const { transcript } = await provider.transcribeAudio(wavBuffer, 'audio/wav')
          const cleanedTranscript = transcript.trim()
          if (!cleanedTranscript) {
            throw new Error('empty_transcript')
          }

          const transcribedMedia: MessageMedia = {
            kind: rawMedia.kind,
            duration: rawMedia.duration,
            transcribed: true,
          }

          const recentRows = db
            .select({
              fromName: messages.fromName,
              text: messages.text,
              receivedAt: messages.receivedAt,
            })
            .from(messages)
            .where(and(eq(messages.userId, ownerId), eq(messages.chatId, chatId)))
            .orderBy(desc(messages.receivedAt), desc(messages.id))
            .limit(5)
            .all()
            .reverse()

          const { triage, storedPayload, usedFallback, providerId } = await runEnrichedTriage({
            ownerId,
            ownerTgUserId: owner.tgUserId,
            fromDisplayName,
            text: cleanedTranscript,
            recentMessages: recentRows.filter((_, idx) => idx < recentRows.length - 1),
            tz: ownerTz,
            nowMs: nowFn(),
            provider,
          })

          db.update(messages)
            .set({
              text: cleanedTranscript,
              mediaJson: JSON.stringify(transcribedMedia),
              aiJson: JSON.stringify(storedPayload),
            })
            .where(eq(messages.id, insertedId))
            .run()

          logger.info('business_media_transcribed', {
            updateId,
            userId: ownerId,
            messageId: insertedId,
            kind: rawMedia.kind,
            duration: rawMedia.duration,
            status: 'transcribed',
            priority: triage.priority,
            provider: providerId,
            usedFallback,
          })

          publishUserEvent(ownerId, {
            type: 'inbox',
            messageId: insertedId,
            chatId,
          })
        } catch (err) {
          const isOversize =
            err instanceof Error && err.message === 'telegram_file_too_large'
          const failedMedia: MessageMedia = isOversize
            ? { kind: rawMedia.kind, duration: rawMedia.duration, tooLong: true }
            : { kind: rawMedia.kind, duration: rawMedia.duration, transcribed: false }
          const fallbackTriage = buildMediaFallbackTriage(failedMedia)

          db.update(messages)
            .set({
              text: '',
              mediaJson: JSON.stringify(failedMedia),
              aiJson: JSON.stringify(fallbackTriage),
            })
            .where(eq(messages.id, insertedId))
            .run()

          logger.warn('business_media_transcribe_failed', {
            updateId,
            userId: ownerId,
            messageId: insertedId,
            kind: rawMedia.kind,
            duration: rawMedia.duration,
            status: isOversize ? 'too_long' : 'failed',
          })

          publishUserEvent(ownerId, {
            type: 'inbox',
            messageId: insertedId,
            chatId,
          })
        }
      })()

      return
    }

    const ownerLang = (msg.sticker || msg.animation)
      ? getUserSettings(db, owner.id).uiLang
      : 'ru'
    let messageText = msg.sticker
      ? formatStickerText(msg.sticker, ownerLang)
      : msg.animation
        ? formatGifText(msg.animation, msg.caption)
        : (msg.text ?? msg.caption ?? '')

    const provider = resolveProvider(owner.id)
    if ((msg.sticker || msg.animation) && provider?.describeImage) {
      const visualTarget: { fileId: string; mime: string; kind: 'sticker' | 'gif' } | null =
        msg.sticker
          ? !msg.sticker.is_animated && !msg.sticker.is_video
            ? { fileId: msg.sticker.file_id, mime: 'image/webp', kind: 'sticker' }
            : msg.sticker.thumbnail?.file_id
              ? { fileId: msg.sticker.thumbnail.file_id, mime: 'image/jpeg', kind: 'sticker' }
              : null
          : msg.animation?.thumbnail?.file_id
            ? { fileId: msg.animation.thumbnail.file_id, mime: 'image/jpeg', kind: 'gif' }
            : msg.animation && (msg.animation.file_size ?? 0) <= 4 * 1024 * 1024
              ? { fileId: msg.animation.file_id, mime: 'video/mp4', kind: 'gif' }
              : null

      if (visualTarget) {
        try {
          const imgBuf = await downloadFile(visualTarget.fileId)
          const desc = await provider.describeImage(
            imgBuf,
            visualTarget.mime,
            visualTarget.kind,
            ownerLang,
          )
          if (desc) {
            if (msg.sticker) {
              const word = ownerLang === 'en' ? 'Sticker' : 'Стикер'
              const emoji = msg.sticker.emoji?.trim()
              messageText = emoji ? `[${word} ${emoji}: ${desc}]` : `[${word}: ${desc}]`
            } else {
              const cleanCaption = msg.caption?.trim()
              messageText = cleanCaption
                ? `[GIF: ${desc}] ${cleanCaption}`
                : `[GIF: ${desc}]`
            }
          }
        } catch {
          // Keep deterministic sticker/GIF fallback label if download or vision fails
        }
      }
    }

    const insertResult = db
      .insert(messages)
      .values({
        userId: owner.id,
        chatId: msg.chat.id,
        tgMessageId: msg.message_id,
        fromTgUserId: msg.from.id,
        fromName: fromDisplayName,
        businessConnectionId: connectionId,
        text: messageText,
        receivedAt,
        status: 'new',
        expiresAt,
      })
      .onConflictDoNothing()
      .run()

    const isDuplicate = insertResult.changes === 0

    logger.info('business_message_stored', {
      updateId: ctx.update.update_id,
      userId: owner.id,
      chatId: msg.chat.id,
      tgMessageId: msg.message_id,
      status: isDuplicate ? 'duplicate' : 'new',
    })

    if (!isDuplicate) {
      const insertedId = Number(insertResult.lastInsertRowid)
      const recentRows = db
        .select({
          fromName: messages.fromName,
          text: messages.text,
          receivedAt: messages.receivedAt,
        })
        .from(messages)
        .where(and(eq(messages.userId, owner.id), eq(messages.chatId, msg.chat.id)))
        .orderBy(desc(messages.receivedAt), desc(messages.id))
        .limit(5)
        .all()
        .reverse()

      const userTz = resolveUserTimeZone(owner.tz)

      const { triage, storedPayload, usedFallback, providerId } = await runEnrichedTriage({
        ownerId: owner.id,
        ownerTgUserId: owner.tgUserId,
        fromDisplayName,
        text: messageText,
        recentMessages: recentRows.slice(0, -1),
        tz: userTz,
        nowMs: now,
        provider,
      })

      db.update(messages)
        .set({ aiJson: JSON.stringify(storedPayload) })
        .where(eq(messages.id, insertedId))
        .run()

      logger.info('business_message_triaged', {
        updateId: ctx.update.update_id,
        userId: owner.id,
        messageId: insertedId,
        priority: triage.priority,
        intent: triage.intent,
        provider: providerId,
        usedFallback,
      })

      publishUserEvent(owner.id, {
        type: 'inbox',
        messageId: insertedId,
        chatId: msg.chat.id,
      })
    }

    if (!isDuplicate && msg.text?.trim().toLowerCase() === 'ping') {
      try {
        const sent = await ctx.api.sendMessage(msg.chat.id, 'pong', {
          business_connection_id: connectionId,
        })
        logger.info('business_ping_replied', {
          updateId: ctx.update.update_id,
          userId: owner.id,
          chatId: msg.chat.id,
          replyTgMessageId: sent.message_id,
        })
      } catch {
        logger.error('business_ping_reply_failed', {
          updateId: ctx.update.update_id,
          userId: owner.id,
          chatId: msg.chat.id,
          canReply: owner.canReply,
        })
      }
    }
  })

  bot.catch((err) => {
    logger.error('bot_handler_error', {
      updateId: err.ctx.update.update_id,
      errorName: err.error instanceof Error ? err.error.name : 'unknown',
    })
  })

  return bot
}
