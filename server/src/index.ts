import { serve } from '@hono/node-server'
import { Api } from 'grammy'
import { createApp } from './app.js'
import { ALLOWED_WEBHOOK_UPDATES, BOT_COMMANDS } from './bot/index.js'
import { getDb } from './db/index.js'
import { runMigrations } from './db/migrate.js'
import { loadEnv } from './lib/env.js'
import { logger } from './lib/logger.js'
import { startMeetingReminderScheduler } from './lib/meetings-service.js'
import { checkFfmpegAvailable } from './voice/transcode.js'

loadEnv()
runMigrations()
void checkFfmpegAvailable()
startMeetingReminderScheduler({ db: getDb() })

const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim()
if (botToken) {
  const api = new Api(botToken)
  void api.setMyCommands(BOT_COMMANDS).catch(() => {})
  void api.setChatMenuButton({ menu_button: { type: 'commands' } }).catch(() => {})
  const publicBaseUrl = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '')
  const secretToken = process.env.TELEGRAM_WEBHOOK_SECRET?.trim()
  if (publicBaseUrl?.startsWith('https://') && secretToken) {
    void api
      .setWebhook(`${publicBaseUrl}/tg/webhook`, {
        secret_token: secretToken,
        allowed_updates: ALLOWED_WEBHOOK_UPDATES,
      })
      .then(() => {
        logger.info('telegram_webhook_synced', {
          allowedUpdates: ALLOWED_WEBHOOK_UPDATES.join(','),
        })
      })
      .catch((err) => {
        logger.warn('telegram_webhook_sync_failed', {
          errorName: err instanceof Error ? err.name : 'unknown',
        })
      })
  }
}

const app = createApp()
const port = Number(process.env.PORT ?? 8787)

serve(
  {
    fetch: app.fetch,
    port,
  },
  (info) => {
    logger.info('server_listening', { port: info.port })
  },
)

export { app }
