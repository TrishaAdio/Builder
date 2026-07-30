'use strict'

const configStore = require('./config')
const { runSetup } = require('./setup')
const { App } = require('./app')
const { createTelegramBot } = require('./telegram/bot')
const { createLogger, setDebug, paint, COLORS } = require('./logger')

const log = createLogger('main')

async function main () {
  const argv = process.argv.slice(2)
  if (argv.includes('--debug')) setDebug(true)

  const reconfigure = argv.includes('--reconfigure') || argv.includes('-r')
  /** Lets the Minecraft side be exercised without a Telegram token. */
  const noTelegram = argv.includes('--no-telegram') || process.env.MCBB_NO_TELEGRAM === '1'

  let config = configStore.load()

  // --- startup prompts -------------------------------------------------
  const needsSetup = reconfigure || (!noTelegram && !configStore.isComplete(config))
  if (needsSetup) {
    if (!process.stdin.isTTY) {
      log.error('Configuration is incomplete and there is no terminal to ask on.')
      log.error(`Set TELEGRAM_BOT_TOKEN and MC_HOST, or edit ${configStore.CONFIG_PATH}`)
      process.exit(1)
    }
    config = await runSetup(config, { force: reconfigure })
  }

  // --- start the bots ---------------------------------------------------
  const app = new App(config)

  log.info(`server ${config.minecraft.host}:${config.minecraft.port} (${config.minecraft.version})`)
  log.info(`${config.minecraft.botCount} bot(s), placement=${config.build.placement}, chests=${config.build.useChests ? 'on' : 'off'}`)

  app.start()

  // Make the newest library schematic active so a bare `.build` works after a
  // restart, without needing a fresh upload.
  const restored = await app.restoreSelection()
  if (restored) {
    log.ok(`active schematic: ${restored} (${app.schematic.width}x${app.schematic.height}x${app.schematic.length}, ${app.schematic.countBlocks()} blocks)`)
  } else {
    log.info('no schematic in the library yet, send a .schem file to the Telegram bot')
  }

  // --- telegram ---------------------------------------------------------
  let telegram = null
  if (noTelegram) {
    log.warn('running without Telegram (--no-telegram)')
  } else {
    telegram = createTelegramBot({ app, config })
    try {
      const me = await telegram.telegram.getMe()
      log.ok(`telegram connected as @${me.username}`)
    } catch (err) {
      log.error(`telegram rejected the token: ${err.message}`)
      log.error('run `npm run reconfigure` to enter a new one')
      app.stop()
      process.exit(1)
    }

    telegram.launch().catch((err) => log.error(`telegram polling stopped: ${err.message}`))

    if (!config.telegram.admins.length) {
      log.warn('no admin set: the first person to send /start will claim these bots')
    }
  }

  banner(config, telegram)

  // --- shutdown ---------------------------------------------------------
  let shuttingDown = false
  const shutdown = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    log.info(`${signal} received, disconnecting`)
    if (telegram) {
      try { telegram.stop(signal) } catch { /* already stopped */ }
    }
    app.stop()
    setTimeout(() => process.exit(0), 1500)
  }

  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))

  process.on('unhandledRejection', (err) => {
    log.warn(`unhandled rejection: ${(err && err.message) || err}`)
  })

  return app
}

function banner (config, telegram) {
  const names = config.minecraft.auth === 'microsoft'
    ? config.minecraft.accounts
    : Array.from({ length: config.minecraft.botCount }, (_, i) => `${config.minecraft.namePrefix}${i + 1}`)

  console.log('')
  console.log(paint('  ready', COLORS.green))
  if (telegram) console.log('  Open Telegram and send /start to your bot.')
  console.log(`  Bots: ${names.join(', ')}`)
  console.log('  They need operator rights for /give and /setblock:')
  console.log(paint(`    op ${names.join(' ')}`, COLORS.cyan))
  console.log('')
  console.log('  In game: ' + paint('.build', COLORS.cyan) + '  .stop  .pause  .resume  .status  .come  .use <name>')
  console.log('')
}

if (require.main === module) {
  main().catch((err) => {
    log.error(err)
    process.exit(1)
  })
}

module.exports = { main }
