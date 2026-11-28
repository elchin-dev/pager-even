import type { AppDb } from '../db/index.js'
import { sentReminders } from '../db/schema.js'
import { hasActiveUserListeners, publishUserEvent, type GlassesReminderEvent } from './events.js'
import { logger } from './logger.js'

export interface ReminderButton {
  text: string
  callbackData: string
}

export interface ReminderDispatchPayload {
  kind: 'meeting' | 'task' | 'promise'
  sourceKey: string
  telegramText: string
  buttons?: ReminderButton[]
  glasses: GlassesReminderEvent
}

export type SendBotReminderFn = (params: {
  tgUserId: number
  text: string
  buttons?: ReminderButton[]
}) => Promise<void>

/**
 * Shared reminder dispatcher for meetings, note tasks, and chat promises.
 * Guarantees at-most-once delivery per (userId, kind, sourceKey) across server restarts,
 * pushing reminders directly to the glasses over SSE (without spamming Telegram bot).
 */
export async function dispatchReminderOnce(params: {
  db: AppDb
  userId: number
  tgUserId: number
  payload: ReminderDispatchPayload
  nowMs?: number
  sendBotReminder?: SendBotReminderFn
}): Promise<boolean> {
  const now = params.nowMs ?? Date.now()
  const insertRes = params.db
    .insert(sentReminders)
    .values({
      userId: params.userId,
      kind: params.payload.kind,
      sourceKey: params.payload.sourceKey,
      sentAt: now,
    })
    .onConflictDoNothing()
    .run()

  if (insertRes.changes === 0) {
    return false
  }

  const deliveredGlasses = hasActiveUserListeners(params.userId)
  if (deliveredGlasses) {
    publishUserEvent(params.userId, {
      type: 'reminder',
      reminder: params.payload.glasses,
    })
  }

  logger.info('reminder_dispatched', {
    userId: params.userId,
    kind: params.payload.kind,
    deliveredBot: false,
    deliveredGlasses,
  })

  return true
}
