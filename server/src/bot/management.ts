import { and, desc, eq, isNull } from 'drizzle-orm'
import type { Bot, Context } from 'grammy'
import type { User } from 'grammy/types'
import type { LlmProvider } from '../ai/provider.js'
import type { AppDb } from '../db/index.js'
import {
  aiSettings,
  channels,
  devices,
  googleAccounts,
  linkTokens,
  messages,
  notes,
  promises,
  users,
} from '../db/schema.js'
import { generateLinkToken, sha256Hex } from '../lib/crypto.js'
import {
  MAX_CHANNELS_PER_USER,
  fetchPublicChannelPage,
  normalizeChannelUsername,
  syncSingleChannel,
} from '../lib/digest-service.js'
import {
  hasCalendarWriteScope,
  resolveUserTimeZone,
  type GoogleCalendarClient,
} from '../lib/google-calendar.js'
import { publishUserEvent } from '../lib/events.js'
import { logger } from '../lib/logger.js'
import { fetchUserUpcomingMeetings, formatTimeHHMM } from '../lib/meetings-service.js'
import { analyzeNoteText, cleanVoiceNoteTranscript, pruneEndedMeetingNotes } from '../lib/notes-service.js'
import { toOriginalLens } from '../lib/translit.js'
import type { TranscodeMediaToWavFn } from '../voice/transcode.js'
import { invalidateHomeCalendarCache } from '../routes/home.js'
import { getUserSettings, patchUserSettings, type UiLang } from '../routes/settings.js'

export function getBotLang(db: AppDb, userId: number): UiLang {
  return getUserSettings(db, userId).uiLang
}

export function bt(lang: UiLang, ru: string, en: string): string {
  return lang === 'en' ? en : ru
}

const LINK_TOKEN_TTL_MS = 10 * 60 * 1000

// Ephemeral per-Telegram-user prompt state in private bot chat
type PendingBotState =
  | { kind: 'edit_note'; noteId: number; expiresAt: number }
  | { kind: 'add_channel'; expiresAt: number }
  | { kind: 'pair_glasses'; expiresAt: number }

const pendingBotStates = new Map<number, PendingBotState>()
const lastMenuMsgByChat = new Map<number, number>()
const lastAuxMsgByChat = new Map<number, number>()

async function cleanupTrackedMessages(ctx: Context, includeMenu: boolean): Promise<void> {
  const chatId = ctx.chat?.id
  if (!chatId) return
  const auxId = lastAuxMsgByChat.get(chatId)
  if (auxId !== undefined) {
    lastAuxMsgByChat.delete(chatId)
    await ctx.api.deleteMessage(chatId, auxId).catch(() => {})
  }
  if (includeMenu) {
    const menuId = lastMenuMsgByChat.get(chatId)
    if (menuId !== undefined) {
      lastMenuMsgByChat.delete(chatId)
      await ctx.api.deleteMessage(chatId, menuId).catch(() => {})
    }
  }
}

export async function sendCleanMenuView(ctx: Context, view: BotView): Promise<void> {
  await cleanupTrackedMessages(ctx, true)
  const opts =
    view.replyMarkup.inline_keyboard.length > 0 ? { reply_markup: view.replyMarkup } : undefined
  const sent = await ctx.reply(view.text, opts)
  if (ctx.chat?.id && sent?.message_id) {
    lastMenuMsgByChat.set(ctx.chat.id, sent.message_id)
  }
}

function setPendingState(tgUserId: number, state: PendingBotState): void {
  pendingBotStates.set(tgUserId, state)
}

function getPendingState(tgUserId: number): PendingBotState | null {
  const st = pendingBotStates.get(tgUserId)
  if (!st) return null
  if (st.expiresAt <= Date.now()) {
    pendingBotStates.delete(tgUserId)
    return null
  }
  return st
}

function clearPendingState(tgUserId: number): void {
  pendingBotStates.delete(tgUserId)
}

function formatDisplayName(user: User): string {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim()
  return fullName || user.username || String(user.id)
}

function upsertTgUserLocal(db: AppDb, tgUser: User) {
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

function issueGoogleLink(db: AppDb, userId: number, publicBaseUrl: string): string {
  const rawToken = generateLinkToken()
  db.insert(linkTokens)
    .values({
      tokenHash: sha256Hex(rawToken),
      userId,
      purpose: 'google',
      expiresAt: Date.now() + LINK_TOKEN_TTL_MS,
      usedAt: null,
    })
    .run()
  return `${publicBaseUrl}/auth/google/start?t=${encodeURIComponent(rawToken)}`
}

type InlineBtn = { text: string; callback_data: string } | { text: string; url: string }

type BotView = {
  text: string
  replyMarkup: { inline_keyboard: Array<Array<InlineBtn>> }
}

async function editOrReplyView(ctx: Context, view: BotView): Promise<void> {
  await cleanupTrackedMessages(ctx, false)
  const opts =
    view.replyMarkup.inline_keyboard.length > 0 ? { reply_markup: view.replyMarkup } : undefined
  if (ctx.callbackQuery) {
    try {
      await ctx.editMessageText(view.text, opts)
      const msgId = ctx.callbackQuery.message?.message_id
      if (ctx.chat?.id && msgId) {
        lastMenuMsgByChat.set(ctx.chat.id, msgId)
      }
      return
    } catch {
      // fallback to reply if message is unchanged or not editable
    }
  }
  await sendCleanMenuView(ctx, view)
}

export function buildStartView(
  db: AppDb,
  userId: number,
  _botUsername?: string,
  _connectInstructions?: string,
): BotView {
  const user = db.select().from(users).where(eq(users.id, userId)).get()
  const activeDevices = db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.userId, userId), isNull(devices.revokedAt)))
    .all()
  const gAcc = db.select().from(googleAccounts).where(eq(googleAccounts.userId, userId)).get()
  const notesCount = db
    .select({ id: notes.id })
    .from(notes)
    .where(eq(notes.userId, userId))
    .all().length
  const channelsCount = db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.userId, userId))
    .all().length

  const glassesOk = activeDevices.length > 0
  const bizOk = Boolean(user?.businessConnectionId && user.isEnabled)
  const calOk = Boolean(gAcc)
  const lang = getBotLang(db, userId)

  if (!glassesOk) {
    const lines = [
      bt(lang, 'Pager · Главное меню', 'Pager · Main Menu'),
      '',
      bt(lang, 'Очки: не подключены', 'Glasses: not connected'),
      bt(
        lang,
        `Google Calendar: ${calOk ? (gAcc?.email ?? 'подключён') : 'не подключён'}`,
        `Google Calendar: ${calOk ? (gAcc?.email ?? 'connected') : 'not connected'}`,
      ),
      '',
      bt(
        lang,
        'Откройте приложение Pager на очках Even Realities G2 и отправьте 6-значный код прямо сюда в чат.',
        'Open Pager on Even Realities G2 and send the 6-digit pairing code right here in this chat.',
      ),
    ]
    return {
      text: lines.join('\n'),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: bt(lang, `Заметки (${notesCount})`, `Notes (${notesCount})`), callback_data: 'menu:notes' },
            { text: bt(lang, `Каналы (${channelsCount})`, `Channels (${channelsCount})`), callback_data: 'menu:channels' },
          ],
          [
            { text: 'Google Calendar', callback_data: 'menu:calendar' },
            { text: bt(lang, 'Очки и статус', 'Glasses & Status'), callback_data: 'menu:devices' },
          ],
          [
            {
              text: lang === 'en' ? 'Language: EN -> RU' : 'Язык: RU -> EN',
              callback_data: 'menu:lang',
            },
          ],
        ],
      },
    }
  }

  const lines = [
    bt(lang, 'Pager · Главное меню', 'Pager · Main Menu'),
    '',
    bt(
      lang,
      `Очки: ${glassesOk ? `подключены (${activeDevices.length})` : 'не подключены'} · Business: ${bizOk ? 'вкл' : 'выкл'}`,
      `Glasses: ${glassesOk ? `connected (${activeDevices.length})` : 'not connected'} · Business: ${bizOk ? 'on' : 'off'}`,
    ),
    bt(
      lang,
      `Google Calendar: ${calOk ? (gAcc?.email ?? 'подключён') : 'не подключён'}`,
      `Google Calendar: ${calOk ? (gAcc?.email ?? 'connected') : 'not connected'}`,
    ),
    bt(
      lang,
      `Заметки: ${notesCount} · Каналы: ${channelsCount}`,
      `Notes: ${notesCount} · Channels: ${channelsCount}`,
    ),
  ]

  return {
    text: lines.join('\n'),
    replyMarkup: {
      inline_keyboard: [
        [
          { text: bt(lang, `Заметки (${notesCount})`, `Notes (${notesCount})`), callback_data: 'menu:notes' },
          { text: bt(lang, `Каналы (${channelsCount})`, `Channels (${channelsCount})`), callback_data: 'menu:channels' },
        ],
        [
          { text: 'Google Calendar', callback_data: 'menu:calendar' },
          { text: bt(lang, 'Очки и статус', 'Glasses & Status'), callback_data: 'menu:devices' },
        ],
        [
          {
            text: lang === 'en' ? 'Language: EN -> RU' : 'Язык: RU -> EN',
            callback_data: 'menu:lang',
          },
        ],
      ],
    },
  }
}

export function buildCalendarView(
  db: AppDb,
  userId: number,
  banner?: string,
): BotView {
  const gAcc = db.select().from(googleAccounts).where(eq(googleAccounts.userId, userId)).get()
  const lang = getBotLang(db, userId)
  const lines: string[] = []
  if (banner) {
    lines.push(banner, '')
  }
  lines.push('Google Calendar', '')
  if (gAcc) {
    lines.push(
      bt(
        lang,
        `Статус: подключён (${gAcc.email ?? 'аккаунт'})`,
        `Status: connected (${gAcc.email ?? 'account'})`,
      ),
    )
    if (!hasCalendarWriteScope(gAcc.scope)) {
      lines.push(
        bt(
          lang,
          'Доступ: только чтение — нажмите «Переподключить» для записи.',
          'Access: read-only — tap Reconnect to enable event creation.',
        ),
      )
    } else {
      lines.push(
        bt(
          lang,
          'Доступ: чтение и создание/перенос встреч.',
          'Access: read & write (create/reschedule meetings).',
        ),
      )
    }
  } else {
    lines.push(bt(lang, 'Статус: не подключён', 'Status: not connected'))
    lines.push(
      bt(
        lang,
        'Без календаря раздел «Встречи» и привязка заметок ко встречам на очках недоступны.',
        'Without Calendar, Meetings and meeting-linked notes on glasses are unavailable.',
      ),
    )
  }

  const keyboard: Array<Array<{ text: string; callback_data: string }>> = gAcc
    ? [
        [
          { text: bt(lang, 'Отключить календарь', 'Disconnect Calendar'), callback_data: 'st:google:disconnect' },
          { text: bt(lang, 'Переподключить', 'Reconnect'), callback_data: 'st:google:connect' },
        ],
        [{ text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' }],
      ]
    : [
        [{ text: bt(lang, 'Подключить Google Calendar', 'Connect Google Calendar'), callback_data: 'st:google:connect' }],
        [{ text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' }],
      ]

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } }
}

export function buildSettingsView(
  db: AppDb,
  userId: number,
  options?: { confirmUnpair?: boolean; confirmClearChats?: boolean; banner?: string },
): BotView {
  const user = db.select().from(users).where(eq(users.id, userId)).get()
  const activeDevices = db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.userId, userId), isNull(devices.revokedAt)))
    .all()
  const chatIds = db
    .select({ chatId: messages.chatId })
    .from(messages)
    .where(eq(messages.userId, userId))
    .all()
  const uniqueChats = new Set(chatIds.map((r) => r.chatId)).size
  const gAcc = db.select().from(googleAccounts).where(eq(googleAccounts.userId, userId)).get()
  const lang = getBotLang(db, userId)

  const glassesLine =
    activeDevices.length > 0
      ? bt(lang, `Очки: подключены (${activeDevices.length})`, `Glasses: connected (${activeDevices.length})`)
      : bt(lang, 'Очки: не подключены', 'Glasses: not connected')
  const bizLine =
    user?.businessConnectionId && user.isEnabled
      ? bt(lang, `Telegram Business: включён (${uniqueChats} чатов)`, `Telegram Business: enabled (${uniqueChats} chats)`)
      : bt(lang, 'Telegram Business: не подключён', 'Telegram Business: not connected')
  const calLine = gAcc
    ? bt(lang, `Google Calendar: ${gAcc.email ?? 'подключён'}`, `Google Calendar: ${gAcc.email ?? 'connected'}`)
    : bt(lang, 'Google Calendar: не подключён', 'Google Calendar: not connected')

  const lines: string[] = []
  if (options?.banner) {
    lines.push(options.banner, '')
  }
  lines.push(bt(lang, 'Очки и подключение', 'Glasses & Status'), '', glassesLine, bizLine, calLine)
  if (activeDevices.length === 0) {
    lines.push(
      '',
      bt(
        lang,
        'Чтобы подключить очки: откройте Pager на очках и отправьте 6-значный код в этот чат.',
        'To connect glasses: open Pager on G2 and send the 6-digit code to this chat.',
      ),
    )
  }
  if (!user?.businessConnectionId || !user.isEnabled) {
    lines.push(
      bt(
        lang,
        'Telegram Business: Профиль → Изменить → Автоматизация чатов / Chatbots → подключите бота.',
        'Telegram Business: Settings → Telegram Business → Chatbots → connect this bot.',
      ),
    )
  }
  if (options?.confirmUnpair) {
    lines.push('', bt(lang, 'Отвязать все очки и сбросить подключение?', 'Unpair all glasses and reset connection?'))
  }
  if (options?.confirmClearChats) {
    lines.push('', bt(lang, 'Удалить все сохранённые чаты и сообщения с очков?', 'Delete all saved chats and messages from glasses?'))
  }

  const keyboard: Array<Array<{ text: string; callback_data: string }>> = options?.confirmUnpair
    ? [
        [
          { text: bt(lang, 'Да, отвязать очки', 'Yes, unpair'), callback_data: 'st:glasses:unpair' },
          { text: bt(lang, 'Отмена', 'Cancel'), callback_data: 'menu:devices' },
        ],
        [{ text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' }],
      ]
    : options?.confirmClearChats
      ? [
          [
            { text: bt(lang, 'Да, очистить чаты', 'Yes, clear chats'), callback_data: 'st:chats:clear' },
            { text: bt(lang, 'Отмена', 'Cancel'), callback_data: 'menu:devices' },
          ],
          [{ text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' }],
        ]
      : [
          [
            activeDevices.length > 0
              ? { text: bt(lang, 'Отвязать очки', 'Unpair Glasses'), callback_data: 'st:glasses:unpair_ask' }
              : { text: bt(lang, 'Подключить очки', 'Connect Glasses'), callback_data: 'st:glasses:pair' },
            { text: bt(lang, 'Обновить статус', 'Refresh'), callback_data: 'menu:devices' },
          ],
          ...(uniqueChats > 0
            ? [[{ text: bt(lang, 'Очистить чаты', 'Clear Chats'), callback_data: 'st:chats:clear_ask' }]]
            : []),
          [
            {
              text: lang === 'en' ? 'Language: EN -> RU' : 'Язык: RU -> EN',
              callback_data: 'menu:lang:devices',
            },
            { text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' },
          ],
        ]

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } }
}

export function buildNotesListView(db: AppDb, userId: number): BotView {
  const userRow = db.select({ tz: users.tz }).from(users).where(eq(users.id, userId)).get()
  const tz = resolveUserTimeZone(userRow?.tz)
  const lang = getBotLang(db, userId)
  const rows = db
    .select()
    .from(notes)
    .where(eq(notes.userId, userId))
    .orderBy(desc(notes.updatedAt), desc(notes.id))
    .limit(10)
    .all()

  if (rows.length === 0) {
    return {
      text: bt(
        lang,
        'Мои заметки\n\nЗаметок пока нет.\nНажмите «+ Новая заметка» или просто отправьте текст/голосовое сообщение боту.',
        'My Notes\n\nNo notes yet.\nTap "+ New Note" or send any text or voice message to this chat.',
      ),
      replyMarkup: {
        inline_keyboard: [
          [{ text: bt(lang, '+ Новая заметка', '+ New Note'), callback_data: 'nt:new' }],
          [{ text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' }],
        ],
      },
    }
  }

  const lines = [bt(lang, 'Мои заметки (выберите номер для действий):', 'My Notes (tap a number for actions):'), '']
  const numberButtons: Array<{ text: string; callback_data: string }> = []

  // Keep total message comfortably inside Telegram's 4096-char limit while showing full text
  let charBudget = 3400
  rows.forEach((n, idx) => {
    const num = idx + 1
    const meetTag = n.meetingTitle ? ` [${n.meetingTitle}]` : ''
    const remTag =
      n.remindAt && !n.taskCompletedAt
        ? bt(lang, ` (напомн. ${formatTimeHHMM(n.remindAt, tz)})`, ` (remind ${formatTimeHHMM(n.remindAt, tz)})`)
        : ''
    const cleanBody = n.text.replace(/\s+/g, ' ').trim()
    const allowed = Math.max(80, Math.min(cleanBody.length, charBudget))
    const displayed =
      cleanBody.length <= allowed ? cleanBody : `${cleanBody.slice(0, allowed - 1).trimEnd()}…`
    const entry = `${num}. ${displayed}${meetTag}${remTag}`
    charBudget = Math.max(80, charBudget - entry.length - 2)
    lines.push(entry)

    numberButtons.push({ text: String(num), callback_data: `nt:view:${n.id}` })
  })

  const keyboard: Array<Array<{ text: string; callback_data: string }>> = []
  for (let i = 0; i < numberButtons.length; i += 5) {
    keyboard.push(numberButtons.slice(i, i + 5))
  }

  keyboard.push([
    { text: bt(lang, '+ Новая заметка', '+ New Note'), callback_data: 'nt:new' },
    { text: bt(lang, 'Обновить', 'Refresh'), callback_data: 'menu:notes' },
  ])
  keyboard.push([{ text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' }])

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } }
}

export function buildNoteDetailView(
  db: AppDb,
  userId: number,
  noteId: number,
  options?: { confirmDelete?: boolean; banner?: string },
): BotView | null {
  const n = db
    .select()
    .from(notes)
    .where(and(eq(notes.id, noteId), eq(notes.userId, userId)))
    .get()
  if (!n) return null

  const userRow = db.select({ tz: users.tz }).from(users).where(eq(users.id, userId)).get()
  const tz = resolveUserTimeZone(userRow?.tz)
  const lang = getBotLang(db, userId)
  const hasCalendar = Boolean(
    db.select({ userId: googleAccounts.userId }).from(googleAccounts).where(eq(googleAccounts.userId, userId)).get(),
  )

  const lines: string[] = []
  if (options?.banner) {
    lines.push(options.banner, '')
  }
  lines.push(bt(lang, 'Заметка', 'Note'), '', n.text.slice(0, 3500), '')
  lines.push(
    bt(
      lang,
      `Встреча: ${n.meetingTitle ? n.meetingTitle : 'не привязана'}`,
      `Meeting: ${n.meetingTitle ? n.meetingTitle : 'not linked'}`,
    ),
  )
  if (n.remindAt && !n.taskCompletedAt) {
    lines.push(bt(lang, `Напоминание: ${formatTimeHHMM(n.remindAt, tz)}`, `Reminder: ${formatTimeHHMM(n.remindAt, tz)}`))
  }
  if (options?.confirmDelete) {
    lines.push('', bt(lang, 'Точно удалить эту заметку?', 'Delete this note?'))
  }

  if (options?.confirmDelete) {
    return {
      text: lines.join('\n'),
      replyMarkup: {
        inline_keyboard: [
          [
            { text: bt(lang, 'Да, удалить', 'Yes, delete'), callback_data: `nt:del:${n.id}` },
            { text: bt(lang, 'Отмена', 'Cancel'), callback_data: `nt:view:${n.id}` },
          ],
        ],
      },
    }
  }

  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [
    [
      { text: bt(lang, 'Изменить текст', 'Edit text'), callback_data: `nt:edit:${n.id}` },
      ...(hasCalendar
        ? [
            {
              text: n.meetingEventId
                ? bt(lang, 'Сменить встречу', 'Change meeting')
                : bt(lang, 'Привязать к встрече', 'Link to meeting'),
              callback_data: `nt:pickm:${n.id}`,
            },
          ]
        : []),
    ],
  ]

  const secondRow: Array<{ text: string; callback_data: string }> = []
  if (n.meetingEventId) {
    secondRow.push({ text: bt(lang, 'Отвязать от встречи', 'Unlink meeting'), callback_data: `nt:unm:${n.id}` })
  }
  secondRow.push({ text: bt(lang, 'Удалить', 'Delete'), callback_data: `nt:delask:${n.id}` })
  keyboard.push(secondRow)

  keyboard.push([
    { text: bt(lang, '« К заметкам', '« Notes'), callback_data: 'menu:notes' },
    { text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' },
  ])

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } }
}

export function buildChannelsView(db: AppDb, userId: number): BotView {
  const lang = getBotLang(db, userId)
  const rows = db
    .select()
    .from(channels)
    .where(eq(channels.userId, userId))
    .orderBy(desc(channels.createdAt), desc(channels.id))
    .all()

  const lines = [
    bt(
      lang,
      `Дайджест каналов (${rows.length}/${MAX_CHANNELS_PER_USER}):`,
      `Channel Digest (${rows.length}/${MAX_CHANNELS_PER_USER}):`,
    ),
    '',
  ]
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = []

  if (rows.length === 0) {
    lines.push(
      bt(lang, 'Подписок пока нет.', 'No channel subscriptions yet.'),
      bt(
        lang,
        'Нажмите «+ Добавить канал», пришлите ссылку t.me/<канал> или перешлите пост из публичного канала.',
        'Tap "+ Add Channel", send a t.me/<channel> link, or forward a post from a public channel.',
      ),
    )
  } else {
    rows.forEach((ch, idx) => {
      lines.push(`${idx + 1}. ${ch.title} (@${ch.username})`)
      keyboard.push([
        {
          text: bt(lang, `Убрать: ${toOriginalLens(ch.title, 20)}`, `Remove: ${toOriginalLens(ch.title, 20)}`),
          callback_data: `ch:del:${ch.id}`,
        },
      ])
    })
  }

  keyboard.push([
    { text: bt(lang, '+ Добавить канал', '+ Add Channel'), callback_data: 'ch:add' },
    { text: bt(lang, '« Главное меню', '« Main Menu'), callback_data: 'menu:home' },
  ])
  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } }
}

export function registerBotManagement(params: {
  bot: Bot
  db: AppDb
  calendarClient: GoogleCalendarClient
  resolveProvider: (userId: number) => LlmProvider | null
  downloadFile: (fileId: string) => Promise<Buffer>
  transcodeMedia: TranscodeMediaToWavFn
  resolvePublicBaseUrl: () => string
  fetchChannel?: typeof fetchPublicChannelPage
}): void {
  const { bot, db, calendarClient, resolveProvider, downloadFile, transcodeMedia } = params

  async function trySubscribeChannel(ctx: Context, userId: number, rawUsername: string): Promise<void> {
    const username = normalizeChannelUsername(rawUsername)
    if (!username) {
      await ctx.reply('Не удалось распознать канал. Пришлите ссылку t.me/<канал> или перешлите пост из публичного канала.')
      return
    }

    const existingAll = db
      .select()
      .from(channels)
      .where(eq(channels.userId, userId))
      .all()

    if (existingAll.some((c) => c.username === username)) {
      const view = buildChannelsView(db, userId)
      await ctx.reply(`Канал @${username} уже добавлен.\n\n${view.text}`, {
        reply_markup: view.replyMarkup,
      })
      return
    }

    if (existingAll.length >= MAX_CHANNELS_PER_USER) {
      await ctx.reply(`Достигнут лимит: не более ${MAX_CHANNELS_PER_USER} каналов на пользователя.`)
      return
    }

    const fetchFn = params.fetchChannel ?? fetchPublicChannelPage
    const page = await fetchFn(username)
    if (!page.isPublic) {
      await ctx.reply(
        `У канала @${username} нет публичной страницы https://t.me/s/${username}. Дайджест работает только с публичными каналами.`,
      )
      return
    }

    const now = Date.now()
    const ins = db
      .insert(channels)
      .values({
        userId,
        username,
        title: page.title || username,
        lastCheckedAt: null,
        lastPostId: null,
        createdAt: now,
      })
      .run()

    const channelRow = db
      .select()
      .from(channels)
      .where(eq(channels.id, Number(ins.lastInsertRowid)))
      .get()!

    const synced = await syncSingleChannel({
      db,
      channelRow,
      fetchChannel: () => Promise.resolve(page),
      provider: resolveProvider(userId),
      nowMs: now,
      force: true,
    })

    logger.info('channel_subscribed', {
      userId,
      channelId: channelRow.id,
      initialPosts: synced.addedPosts,
    })
    publishUserEvent(userId, { type: 'sync', scope: 'digest' })

    const view = buildChannelsView(db, userId)
    await ctx.reply(
      `Канал «${page.title}» (@${username}) добавлен. Загружено постов: ${synced.addedPosts}.\n\n${view.text}`,
      { reply_markup: view.replyMarkup },
    )
  }

  async function saveIncomingBotNote(ctx: Context, userId: number, noteText: string): Promise<void> {
    const cleaned = noteText.trim()
    if (!cleaned) return

    const pending = ctx.from ? getPendingState(ctx.from.id) : null
    if (pending?.kind === 'edit_note' && ctx.from) {
      clearPendingState(ctx.from.id)
      const existing = db
        .select()
        .from(notes)
        .where(and(eq(notes.id, pending.noteId), eq(notes.userId, userId)))
        .get()
      if (existing) {
        const provider = resolveProvider(userId)
        const analysis = await analyzeNoteText({
          db,
          userId,
          text: cleaned,
          calendarClient,
          provider,
        })
        db.update(notes)
          .set({
            text: cleaned,
            remindAt: analysis.taskReminder?.remindAt ?? existing.remindAt,
            updatedAt: Date.now(),
          })
          .where(eq(notes.id, existing.id))
          .run()
        publishUserEvent(userId, { type: 'sync', scope: 'notes' })
        const detail = buildNoteDetailView(db, userId, existing.id, {
          banner: 'Заметка обновлена ✓',
        })
        if (detail) {
          await ctx.reply(detail.text, { reply_markup: detail.replyMarkup })
        }
        return
      }
    }

    const provider = resolveProvider(userId)
    const analysis = await analyzeNoteText({
      db,
      userId,
      text: cleaned,
      calendarClient,
      provider,
    })
    const now = Date.now()
    const ins = db
      .insert(notes)
      .values({
        userId,
        text: cleaned,
        meetingEventId: null,
        meetingTitle: null,
        remindAt: analysis.taskReminder?.remindAt ?? null,
        taskCompletedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    publishUserEvent(userId, { type: 'sync', scope: 'notes' })
    const noteId = Number(ins.lastInsertRowid)
    const remInfo = analysis.taskReminder ? `\nНапоминание: ${analysis.taskReminder.label}` : ''
    const hasCalendar = Boolean(
      db.select({ userId: googleAccounts.userId }).from(googleAccounts).where(eq(googleAccounts.userId, userId)).get(),
    )

    if (analysis.matchedMeeting) {
      const m = analysis.matchedMeeting
      await ctx.reply(
        `Заметка сохранена.${remInfo}\n\nПохоже, она относится ко встрече «${m.label}». Добавить к этой встрече?`,
        {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: `Добавить к «${m.label}»`,
                  callback_data: `nt:bind:${noteId}:${m.eventId.slice(0, 40)}`,
                },
              ],
              [
                { text: 'Выбрать другую', callback_data: `nt:pickm:${noteId}` },
                { text: 'Открыть заметку', callback_data: `nt:view:${noteId}` },
              ],
              [
                { text: 'Без встречи', callback_data: `nt:unm:${noteId}` },
                { text: 'Удалить', callback_data: `nt:del:${noteId}` },
              ],
            ],
          },
        },
      )
      return
    }

    await ctx.reply(`Заметка сохранена.${remInfo}`, {
      reply_markup: {
        inline_keyboard: [
          [
            ...(hasCalendar ? [{ text: 'Привязать к встрече', callback_data: `nt:pickm:${noteId}` }] : []),
            { text: 'Открыть заметку', callback_data: `nt:view:${noteId}` },
          ],
          [
            { text: 'Мои заметки', callback_data: 'menu:notes' },
            { text: 'Удалить', callback_data: `nt:del:${noteId}` },
          ],
        ],
      },
    })
  }

  bot.command('settings', async (ctx) => {
    if (!ctx.from) return
    const user = upsertTgUserLocal(db, ctx.from)
    await sendCleanMenuView(ctx, buildSettingsView(db, user.id))
  })

  bot.command('clear', async (ctx) => {
    if (!ctx.from) return
    const user = upsertTgUserLocal(db, ctx.from)
    await sendCleanMenuView(ctx, buildSettingsView(db, user.id, { confirmClearChats: true }))
  })

  bot.command('notes', async (ctx) => {
    if (!ctx.from) return
    const user = upsertTgUserLocal(db, ctx.from)
    await pruneEndedMeetingNotes({ db, userId: user.id, calendarClient }).catch(() => 0)
    await sendCleanMenuView(ctx, buildNotesListView(db, user.id))
  })

  bot.command('channels', async (ctx) => {
    if (!ctx.from) return
    const user = upsertTgUserLocal(db, ctx.from)
    const arg = ctx.match.trim()
    if (arg) {
      await trySubscribeChannel(ctx, user.id, arg)
      return
    }
    await sendCleanMenuView(ctx, buildChannelsView(db, user.id))
  })

  // Voice or audio sent directly to the bot in private chat -> transcribe & save as note
  bot.on(['message:voice', 'message:audio'], async (ctx) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return
    const user = upsertTgUserLocal(db, ctx.from)
    const media = ctx.message.voice ?? ctx.message.audio
    if (!media) return

    if ((media.duration ?? 0) > 300 || (media.file_size ?? 0) > 20 * 1024 * 1024) {
      await ctx.reply('Голосовое слишком длинное (лимит 5 мин / 20 МБ).')
      return
    }

    const provider = resolveProvider(user.id)
    if (!provider?.transcribeAudio) {
      await ctx.reply('Расшифровка голоса сейчас недоступна.')
      return
    }

    try {
      const rawBuf = await downloadFile(media.file_id)
      const wavBuf = await transcodeMedia(rawBuf)
      const { transcript } = await provider.transcribeAudio(wavBuf, 'audio/wav')
      const rawTranscript = transcript.trim()
      if (!rawTranscript) {
        await ctx.reply('Не удалось разобрать речь в голосовом сообщении.')
        return
      }
      const cleanedTranscript = await cleanVoiceNoteTranscript(rawTranscript, provider)
      logger.info('bot_voice_note_transcribed', {
        userId: user.id,
        duration: media.duration ?? 0,
        textLen: cleanedTranscript.length,
      })
      await saveIncomingBotNote(ctx, user.id, cleanedTranscript)
    } catch {
      await ctx.reply('Ошибка при расшифровке голосовой заметки.')
    }
  })

  // Native Telegram channel picker response (KeyboardButtonRequestChat)
  bot.on('message:chat_shared', async (ctx) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return
    const shared = ctx.message.chat_shared
    if (!shared) return

    clearPendingState(ctx.from.id)
    const user = upsertTgUserLocal(db, ctx.from)

    let username = shared.username?.trim() ?? ''
    if (!username) {
      try {
        const chatInfo = await ctx.api.getChat(shared.chat_id)
        if ('username' in chatInfo && typeof chatInfo.username === 'string') {
          username = chatInfo.username.trim()
        }
      } catch {
        // ignore getChat failure
      }
    }

    if (!username) {
      await ctx.reply(
        'У выбранного канала нет публичного @username — дайджест работает только с публичными каналами.',
        { reply_markup: { remove_keyboard: true } },
      )
      return
    }

    await ctx.reply(`Подключаю @${username}…`, {
      reply_markup: { remove_keyboard: true },
    })
    await trySubscribeChannel(ctx, user.id, username)
  })

  // Forwarded post from channel or text message in private bot chat
  bot.on('message', async (ctx, next) => {
    if (ctx.chat.type !== 'private' || !ctx.from) {
      await next()
      return
    }

    // Ignore commands or 6-digit pairing codes (handled by core bot handlers)
    const rawText = ctx.message.text?.trim() ?? ''
    if (rawText.startsWith('/') || /^\d{6}$/.test(rawText)) {
      await next()
      return
    }
    if (ctx.message.voice || ctx.message.audio) {
      return
    }

    const user = upsertTgUserLocal(db, ctx.from)

    // 1) Forwarded from a channel -> subscribe channel
    const fwdOrigin = (ctx.message as { forward_origin?: { type?: string; chat?: { username?: string } } }).forward_origin
    const legacyFwdChat = (ctx.message as { forward_from_chat?: { type?: string; username?: string } }).forward_from_chat
    const forwardedUsername =
      (fwdOrigin?.type === 'channel' ? fwdOrigin.chat?.username : undefined) ??
      (legacyFwdChat?.type === 'channel' ? legacyFwdChat.username : undefined)

    if (forwardedUsername) {
      clearPendingState(ctx.from.id)
      await trySubscribeChannel(ctx, user.id, forwardedUsername)
      return
    }

    if ((fwdOrigin?.type === 'channel' || legacyFwdChat?.type === 'channel') && !forwardedUsername) {
      await ctx.reply('У этого канала нет публичного @username и публичной страницы t.me/s/…')
      return
    }

    // 2) Pending add_channel state OR standalone t.me/<channel> link
    const pending = getPendingState(ctx.from.id)
    const looksLikeChannelLink = /^(?:https?:\/\/)?(?:www\.)?t\.me\/(?:s\/)?[a-zA-Z0-9_]{4,32}\/?$/i.test(
      rawText,
    )
    if (pending?.kind === 'add_channel' || looksLikeChannelLink) {
      clearPendingState(ctx.from.id)
      await trySubscribeChannel(ctx, user.id, rawText)
      return
    }

    // 3) Otherwise save text as a note!
    if (rawText.length > 0) {
      await saveIncomingBotNote(ctx, user.id, rawText)
      return
    }

    await next()
  })

  // Callback buttons for /settings, /notes, /channels, and task/promise reminders
  bot.on('callback_query:data', async (ctx, next) => {
    const data = ctx.callbackQuery.data
    const from = ctx.from
    if (!from) {
      await next()
      return
    }

    if (
      !data.startsWith('menu:') &&
      !data.startsWith('st:') &&
      !data.startsWith('nt:') &&
      !data.startsWith('ch:') &&
      !data.startsWith('tk:') &&
      !data.startsWith('pr:')
    ) {
      await next()
      return
    }

    const user = upsertTgUserLocal(db, from)
    const lang = getBotLang(db, user.id)

    // Menu navigation callbacks
    if (data === 'menu:home') {
      clearPendingState(from.id)
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, buildStartView(db, user.id))
      return
    }
    if (data === 'menu:lang' || data === 'menu:lang:devices') {
      const nextLang: UiLang = lang === 'en' ? 'ru' : 'en'
      patchUserSettings(db, user.id, { uiLang: nextLang })
      publishUserEvent(user.id, { type: 'sync', scope: 'all' })
      await ctx.answerCallbackQuery({
        text: nextLang === 'en' ? 'Language: English ✓' : 'Язык: Русский ✓',
      })
      const nextView =
        data === 'menu:lang:devices' ? buildSettingsView(db, user.id) : buildStartView(db, user.id)
      await editOrReplyView(ctx, nextView)
      return
    }
    if (data === 'menu:notes') {
      clearPendingState(from.id)
      await ctx.answerCallbackQuery()
      await pruneEndedMeetingNotes({ db, userId: user.id, calendarClient }).catch(() => 0)
      await editOrReplyView(ctx, buildNotesListView(db, user.id))
      return
    }
    if (data === 'menu:calendar') {
      clearPendingState(from.id)
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, buildCalendarView(db, user.id))
      return
    }
    if (data === 'menu:channels') {
      clearPendingState(from.id)
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, buildChannelsView(db, user.id))
      return
    }
    if (data === 'menu:devices' || data === 'menu:settings') {
      clearPendingState(from.id)
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, buildSettingsView(db, user.id))
      return
    }

    // Settings / Calendar / Devices callbacks
    if (data === 'st:google:connect') {
      const url = issueGoogleLink(db, user.id, params.resolvePublicBaseUrl())
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, {
        text: bt(
          lang,
          'Подключение Google Calendar\n\nНажмите кнопку ниже, чтобы разрешить доступ к календарю в браузере (ссылка действует 10 минут). После завершения вернитесь сюда.',
          'Connect Google Calendar\n\nTap the button below to grant calendar access in your browser (link valid for 10 minutes), then return here.',
        ),
        replyMarkup: {
          inline_keyboard: [
            [{ text: bt(lang, 'Открыть Google Calendar', 'Open Google Calendar'), url }],
            [{ text: bt(lang, '« Назад к календарю', '« Back to Calendar'), callback_data: 'menu:calendar' }],
          ],
        },
      })
      return
    }

    if (data === 'st:google:disconnect') {
      db.delete(googleAccounts).where(eq(googleAccounts.userId, user.id)).run()
      invalidateHomeCalendarCache(user.id)
      publishUserEvent(user.id, { type: 'sync', scope: 'calendar' })
      const msg = bt(lang, 'Google Calendar отключён ✓', 'Google Calendar disconnected ✓')
      await ctx.answerCallbackQuery({ text: msg })
      await editOrReplyView(ctx, buildCalendarView(db, user.id, msg))
      return
    }

    if (data === 'st:glasses:pair') {
      setPendingState(from.id, { kind: 'pair_glasses', expiresAt: Date.now() + 10 * 60_000 })
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, {
        text: bt(
          lang,
          'Подключение очков\n\nОткройте приложение Pager на очках Even Realities G2 и отправьте сюда 6-значный код с экрана:',
          'Connect Glasses\n\nOpen Pager on your Even Realities G2 glasses and send the 6-digit pairing code to this chat:',
        ),
        replyMarkup: {
          inline_keyboard: [[{ text: bt(lang, '« Назад к статусу', '« Back to Status'), callback_data: 'menu:devices' }]],
        },
      })
      return
    }

    if (data === 'st:chats:clear_ask') {
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, buildSettingsView(db, user.id, { confirmClearChats: true }))
      return
    }

    if (data === 'st:chats:clear') {
      db.delete(messages).where(eq(messages.userId, user.id)).run()
      publishUserEvent(user.id, { type: 'sync', scope: 'all' })
      const msg = bt(lang, 'Все чаты очищены ✓', 'All chats cleared ✓')
      await ctx.answerCallbackQuery({ text: msg })
      await editOrReplyView(ctx, buildSettingsView(db, user.id, { banner: msg }))
      return
    }

    if (data === 'st:glasses:unpair_ask') {
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, buildSettingsView(db, user.id, { confirmUnpair: true }))
      return
    }

    if (data === 'st:glasses:unpair') {
      db.update(devices)
        .set({ revokedAt: Date.now() })
        .where(and(eq(devices.userId, user.id), isNull(devices.revokedAt)))
        .run()
      db.delete(googleAccounts).where(eq(googleAccounts.userId, user.id)).run()
      db.delete(aiSettings).where(eq(aiSettings.userId, user.id)).run()
      invalidateHomeCalendarCache(user.id)
      publishUserEvent(user.id, { type: 'sync', scope: 'all' })
      const msg = bt(lang, 'Очки отвязаны ✓', 'Glasses unpaired ✓')
      await ctx.answerCallbackQuery({ text: msg })
      await editOrReplyView(ctx, buildSettingsView(db, user.id, { banner: msg }))
      return
    }

    // Notes callbacks
    if (data.startsWith('nt:')) {
      const parts = data.split(':')
      const action = parts[1]
      const noteId = Number(parts[2])

      if (action === 'new') {
        clearPendingState(from.id)
        await ctx.answerCallbackQuery()
        await editOrReplyView(ctx, {
          text: bt(
            lang,
            'Новая заметка\n\nОтправьте в чат текст или голосовое сообщение — я очищу речь от лишних слов, поставлю напоминание и проверю привязку ко встрече.',
            'New Note\n\nSend a text or voice message to this chat — AI will clean up filler words, detect reminders, and check meeting links.',
          ),
          replyMarkup: {
            inline_keyboard: [[{ text: bt(lang, '« К заметкам', '« Notes'), callback_data: 'menu:notes' }]],
          },
        })
        return
      }

      if (action === 'view' && noteId) {
        await ctx.answerCallbackQuery()
        const detail = buildNoteDetailView(db, user.id, noteId)
        if (!detail) {
          await editOrReplyView(ctx, buildNotesListView(db, user.id))
          return
        }
        await editOrReplyView(ctx, detail)
        return
      }

      if (action === 'delask' && noteId) {
        await ctx.answerCallbackQuery()
        const detail = buildNoteDetailView(db, user.id, noteId, { confirmDelete: true })
        if (!detail) {
          await editOrReplyView(ctx, buildNotesListView(db, user.id))
          return
        }
        await editOrReplyView(ctx, detail)
        return
      }

      if (action === 'del' && noteId) {
        db.delete(notes)
          .where(and(eq(notes.id, noteId), eq(notes.userId, user.id)))
          .run()
        publishUserEvent(user.id, { type: 'sync', scope: 'notes' })
        await ctx.answerCallbackQuery({ text: bt(lang, 'Заметка удалена ✓', 'Note deleted ✓') })
        await editOrReplyView(ctx, buildNotesListView(db, user.id))
        return
      }

      if (action === 'unm' && noteId) {
        db.update(notes)
          .set({ meetingEventId: null, meetingTitle: null, updatedAt: Date.now() })
          .where(and(eq(notes.id, noteId), eq(notes.userId, user.id)))
          .run()
        publishUserEvent(user.id, { type: 'sync', scope: 'notes' })
        await ctx.answerCallbackQuery({ text: bt(lang, 'Сохранено без встречи', 'Saved without meeting') })
        const detail = buildNoteDetailView(db, user.id, noteId, {
          banner: bt(lang, 'Привязка к встрече убрана ✓', 'Meeting link removed ✓'),
        })
        if (detail) {
          await editOrReplyView(ctx, detail)
        }
        return
      }

      if (action === 'edit' && noteId) {
        setPendingState(from.id, {
          kind: 'edit_note',
          noteId,
          expiresAt: Date.now() + 5 * 60_000,
        })
        await ctx.answerCallbackQuery()
        await editOrReplyView(ctx, {
          text: bt(
            lang,
            'Редактирование заметки\n\nОтправьте в чат новый текст или голосовое сообщение:',
            'Edit Note\n\nSend a new text or voice message to this chat:',
          ),
          replyMarkup: {
            inline_keyboard: [[{ text: bt(lang, '« Отмена', '« Cancel'), callback_data: `nt:view:${noteId}` }]],
          },
        })
        return
      }

      if (action === 'pickm' && noteId) {
        await ctx.answerCallbackQuery()
        try {
          const { connected, events, tz } = await fetchUserUpcomingMeetings({
            db,
            userId: user.id,
            calendarClient,
            nowMs: Date.now(),
            horizonHours: 72,
          })
          if (!connected) {
            await editOrReplyView(ctx, {
              text: bt(
                lang,
                'Google Calendar не подключён.\nПодключите его в разделе календаря.',
                'Google Calendar is not connected.\nConnect it in the Calendar section.',
              ),
              replyMarkup: {
                inline_keyboard: [
                  [{ text: bt(lang, 'Перейти к календарю', 'Go to Calendar'), callback_data: 'menu:calendar' }],
                  [{ text: bt(lang, '« Назад к заметке', '« Back to Note'), callback_data: `nt:view:${noteId}` }],
                ],
              },
            })
            return
          }
          if (events.length === 0) {
            await editOrReplyView(ctx, {
              text: bt(lang, 'Ближайших встреч в календаре не найдено.', 'No upcoming meetings found.'),
              replyMarkup: {
                inline_keyboard: [[{ text: bt(lang, '« Назад к заметке', '« Back to Note'), callback_data: `nt:view:${noteId}` }]],
              },
            })
            return
          }
          const kb = events.slice(0, 6).map((ev) => [
            {
              text: `${toOriginalLens(ev.summary, 20)} · ${formatTimeHHMM(ev.startMs, tz)}`,
              callback_data: `nt:bind:${noteId}:${ev.id.slice(0, 40)}`,
            },
          ])
          kb.push([
            { text: bt(lang, 'Без встречи', 'No meeting'), callback_data: `nt:unm:${noteId}` },
            { text: bt(lang, '« Назад к заметке', '« Back to Note'), callback_data: `nt:view:${noteId}` },
          ])
          await editOrReplyView(ctx, {
            text: bt(lang, 'Выберите встречу для привязки заметки:', 'Choose a meeting for this note:'),
            replyMarkup: { inline_keyboard: kb },
          })
        } catch {
          await ctx.reply(bt(lang, 'Не удалось загрузить встречи из Google Calendar.', 'Failed to load meetings from Google Calendar.'))
        }
        return
      }

      if (action === 'bind' && noteId) {
        const evPrefix = parts.slice(3).join(':')
        try {
          const { events, tz } = await fetchUserUpcomingMeetings({
            db,
            userId: user.id,
            calendarClient,
            nowMs: Date.now(),
            horizonHours: 72,
          })
          const ev = events.find((e) => e.id === evPrefix || e.id.startsWith(evPrefix))
          if (ev) {
            const label = `${toOriginalLens(ev.summary, 18)} ${formatTimeHHMM(ev.startMs, tz)}`
            db.update(notes)
              .set({
                meetingEventId: ev.id,
                meetingTitle: label,
                updatedAt: Date.now(),
              })
              .where(and(eq(notes.id, noteId), eq(notes.userId, user.id)))
              .run()
            publishUserEvent(user.id, { type: 'sync', scope: 'notes' })
            await ctx.answerCallbackQuery({ text: bt(lang, `Привязано: ${label}`, `Linked: ${label}`) })
            const detail = buildNoteDetailView(db, user.id, noteId, {
              banner: bt(lang, `Привязано к «${label}» ✓`, `Linked to "${label}" ✓`),
            })
            if (detail) {
              await editOrReplyView(ctx, detail)
            }
            return
          }
        } catch {
          // ignore
        }
        await ctx.answerCallbackQuery({ text: bt(lang, 'Встреча не найдена', 'Meeting not found') })
        return
      }
    }

    // Channels callbacks
    if (data === 'ch:add') {
      setPendingState(from.id, { kind: 'add_channel', expiresAt: Date.now() + 5 * 60_000 })
      await ctx.answerCallbackQuery()
      await editOrReplyView(ctx, {
        text: bt(
          lang,
          'Добавление канала\n\nНажмите кнопку «Выбрать канал» под полем ввода (откроется список ваших каналов), либо отправьте ссылку t.me/<канал> / перешлите пост из канала.',
          'Add Channel\n\nTap "Select Channel" below the input bar to pick from your channels, or send a t.me/<channel> link / forward a channel post.',
        ),
        replyMarkup: {
          inline_keyboard: [[{ text: bt(lang, '« Назад к каналам', '« Back to Channels'), callback_data: 'menu:channels' }]],
        },
      })
      const aux = await ctx.reply(
        bt(
          lang,
          'Нажмите «Выбрать канал», чтобы выбрать публичный канал из списка:',
          'Tap "Select Channel" to choose a public channel:',
        ),
        {
          reply_markup: {
            resize_keyboard: true,
            one_time_keyboard: true,
            keyboard: [
              [
                {
                  text: bt(lang, 'Выбрать канал', 'Select Channel'),
                  request_chat: {
                    request_id: 101,
                    chat_is_channel: true,
                    chat_has_username: true,
                    request_title: true,
                    request_username: true,
                  },
                },
              ],
            ],
          },
        },
      )
      if (ctx.chat?.id && aux?.message_id) {
        lastAuxMsgByChat.set(ctx.chat.id, aux.message_id)
      }
      return
    }

    if (data.startsWith('ch:del:')) {
      const chId = Number(data.slice('ch:del:'.length))
      db.delete(channels)
        .where(and(eq(channels.id, chId), eq(channels.userId, user.id)))
        .run()
      publishUserEvent(user.id, { type: 'sync', scope: 'digest' })
      await ctx.answerCallbackQuery({ text: 'Канал удалён ✓' })
      await editOrReplyView(ctx, buildChannelsView(db, user.id))
      return
    }

    // Task reminder callbacks
    if (data.startsWith('tk:done:')) {
      const noteId = Number(data.slice('tk:done:'.length))
      db.update(notes)
        .set({ taskCompletedAt: Date.now(), updatedAt: Date.now() })
        .where(and(eq(notes.id, noteId), eq(notes.userId, user.id)))
        .run()
      await ctx.answerCallbackQuery({ text: 'Отмечено как готово' })
      return
    }
    if (data.startsWith('tk:snooze:')) {
      const noteId = Number(data.slice('tk:snooze:'.length))
      db.update(notes)
        .set({ remindAt: Date.now() + 3600_000, taskCompletedAt: null, updatedAt: Date.now() })
        .where(and(eq(notes.id, noteId), eq(notes.userId, user.id)))
        .run()
      await ctx.answerCallbackQuery({ text: 'Отложено на +1 час' })
      return
    }

    // Promise reminder callbacks
    if (data.startsWith('pr:done:')) {
      const pid = Number(data.slice('pr:done:'.length))
      db.update(promises)
        .set({ completedAt: Date.now() })
        .where(and(eq(promises.id, pid), eq(promises.userId, user.id)))
        .run()
      await ctx.answerCallbackQuery({ text: 'Отмечено как готово' })
      return
    }
    if (data.startsWith('pr:snooze:')) {
      const pid = Number(data.slice('pr:snooze:'.length))
      db.update(promises)
        .set({ remindAt: Date.now() + 3600_000, completedAt: null })
        .where(and(eq(promises.id, pid), eq(promises.userId, user.id)))
        .run()
      await ctx.answerCallbackQuery({ text: 'Отложено на +1 час' })
      return
    }

    await next()
  })
}
