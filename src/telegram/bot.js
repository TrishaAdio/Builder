'use strict'

const { Telegraf } = require('telegraf')

const configStore = require('../config')
const { createLogger } = require('../logger')

/** Telegram rejects rapid edits to the same message, so throttle progress. */
const EDIT_INTERVAL_MS = 3000

/**
 * Telegram front end: upload schematics, move the bots, start and watch builds.
 *
 * @param {object} opts
 * @param {import('../app').App} opts.app
 * @param {object} opts.config
 */
function createTelegramBot ({ app, config }) {
  const log = createLogger('telegram')
  const bot = new Telegraf(
    config.telegram.token,
    config.telegram.apiRoot ? { telegram: { apiRoot: config.telegram.apiRoot } } : {}
  )

  /** Chats that receive build progress. */
  const subscribers = new Set()
  let progressMessage = null // { chatId, messageId, lastEdit, lastText }

  // -- access control ----------------------------------------------------

  bot.use(async (ctx, next) => {
    const userId = ctx.from && ctx.from.id
    if (!userId) return

    const admins = config.telegram.admins

    if (!admins.length) {
      // Nobody claimed the bots yet: the first person to talk becomes admin.
      admins.push(userId)
      configStore.save(config)
      log.ok(`admin claimed by ${userId} (${ctx.from.username || 'no username'})`)
      await ctx.reply(`You are now the admin of these bots (id ${userId}).`)
      return next()
    }

    if (!admins.includes(userId)) {
      log.warn(`rejected ${userId} (${ctx.from.username || 'no username'})`)
      return ctx.reply('Not authorised.')
    }
    return next()
  })

  // -- helpers -----------------------------------------------------------

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const code = (s) => `<code>${esc(s)}</code>`

  async function send (ctx, text) {
    return ctx.reply(text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
  }

  function broadcast (text) {
    for (const chatId of subscribers) {
      bot.telegram.sendMessage(chatId, text, { parse_mode: 'HTML' }).catch(() => {
        subscribers.delete(chatId)
      })
    }
  }

  // -- commands ----------------------------------------------------------

  bot.start(async (ctx) => {
    subscribers.add(ctx.chat.id)
    const s = app.status()
    await send(ctx, [
      '<b>Minecraft builder bots</b>',
      `Server ${code(s.server)} on ${code(s.version)}`,
      `Bots online ${code(`${s.online}/${s.configured}`)}`,
      '',
      'Send a <b>.schem</b> file to add it to the library.',
      '',
      '<b>Schematics</b>',
      `${code('/schems')} list  ${code('/use <name>')} select  ${code('/del <name>')} remove`,
      '',
      '<b>Bots</b>',
      `${code('/bots')} status  ${code('/come <player>')} teleport to you  ${code('/tp <x> <y> <z>')} teleport to coords`,
      '',
      '<b>Building</b>',
      `${code('/build')} build at the lead bot  ${code('/build <x> <y> <z>')} build at coords`,
      `${code('/pause')}  ${code('/resume')}  ${code('/stop')}  ${code('/status')}`,
      '',
      `In game: ${code('.build')} ${code('.stop')} ${code('.status')} ${code('.come')}`
    ].join('\n'))
  })

  bot.command('schems', async (ctx) => {
    const list = app.listSchematics()
    if (!list.length) return send(ctx, 'Library is empty. Send a .schem file to add one.')

    const lines = list.slice(0, 30).map((f) => {
      const marker = f.name === app.schematicFile ? ' <b>&lt;- selected</b>' : ''
      return `${code(f.name)} ${formatBytes(f.size)}${marker}`
    })
    return send(ctx, [`<b>Schematics</b> (${list.length})`, ...lines].join('\n'))
  })

  bot.command('use', async (ctx) => {
    const name = argsOf(ctx).join(' ')
    if (!name) return send(ctx, 'Which schematic? Check /schems')
    try {
      const s = await app.selectSchematic(name)
      return send(ctx, describeSchematic(app.schematicFile, s, code))
    } catch (err) {
      return send(ctx, `Error: ${esc(err.message)}`)
    }
  })

  bot.command('del', async (ctx) => {
    const name = argsOf(ctx).join(' ')
    if (!name) return send(ctx, 'Which schematic?')
    try {
      return send(ctx, `Deleted ${code(app.deleteSchematic(name))}`)
    } catch (err) {
      return send(ctx, `Error: ${esc(err.message)}`)
    }
  })

  bot.command('bots', async (ctx) => {
    const s = app.status()
    const lines = s.bots.map((b) => {
      const where = b.position ? `${b.position.x} ${b.position.y} ${b.position.z}` : '-'
      const flag = b.online && !b.op ? ' NOT OPPED' : ''
      return `${b.online ? '+' : '-'} ${code(b.name)} ${b.status} ${where}${flag}`
    })

    const unopped = s.bots.filter((b) => b.online && !b.op).map((b) => b.name)
    if (unopped.length) {
      lines.push('', `Run on the server console: ${code(`op ${unopped.join(' ')}`)}`)
    }
    return send(ctx, [`<b>Bots</b> ${s.online}/${s.configured} online`, ...lines].join('\n'))
  })

  bot.command('come', async (ctx) => {
    const who = argsOf(ctx)[0]
    if (!who) return send(ctx, 'Give me a Minecraft username.')
    try {
      const n = await app.gather(who)
      return send(ctx, `Sent ${n} bot(s) to ${code(who)}`)
    } catch (err) {
      return send(ctx, `Error: ${esc(err.message)}`)
    }
  })

  bot.command('tp', async (ctx) => {
    const coords = argsOf(ctx).map(Number)
    if (coords.length !== 3 || coords.some((n) => !Number.isFinite(n))) {
      return send(ctx, 'Usage: /tp x y z')
    }
    try {
      const [x, y, z] = coords
      const n = await app.gather({ x, y, z })
      return send(ctx, `Sent ${n} bot(s) to ${code(`${x} ${y} ${z}`)}`)
    } catch (err) {
      return send(ctx, `Error: ${esc(err.message)}`)
    }
  })

  bot.command('build', async (ctx) => {
    subscribers.add(ctx.chat.id)
    const coords = argsOf(ctx).map(Number)
    let origin

    if (coords.length === 3 && coords.every(Number.isFinite)) {
      origin = { x: coords[0], y: coords[1], z: coords[2] }
    } else if (argsOf(ctx).length) {
      return send(ctx, 'Usage: /build or /build x y z')
    }

    try {
      const info = await app.build({ origin })
      const b = info.bounds
      progressMessage = null
      return send(ctx, [
        `<b>Building</b> ${code(app.schematicFile)}`,
        `${info.blocks} blocks, ${app.swarm.online.length} bot(s)`,
        `From ${code(`${b.min.x} ${b.min.y} ${b.min.z}`)} to ${code(`${b.max.x} ${b.max.y} ${b.max.z}`)}`
      ].join('\n'))
    } catch (err) {
      return send(ctx, `Error: ${esc(err.message)}`)
    }
  })

  bot.command('pause', async (ctx) => {
    try { app.pause(); return send(ctx, 'Paused.') } catch (err) { return send(ctx, `Error: ${esc(err.message)}`) }
  })

  bot.command('resume', async (ctx) => {
    try { app.resume(); return send(ctx, 'Resumed.') } catch (err) { return send(ctx, `Error: ${esc(err.message)}`) }
  })

  bot.command('stop', async (ctx) => {
    try { app.stopBuild(); return send(ctx, 'Stopping.') } catch (err) { return send(ctx, `Error: ${esc(err.message)}`) }
  })

  bot.command('status', async (ctx) => {
    subscribers.add(ctx.chat.id)
    const s = app.status()
    const lines = [
      `<b>Status</b>`,
      `Server ${code(s.server)} ${code(s.version)}`,
      `Bots ${code(`${s.online}/${s.configured}`)}`,
      `Placement ${code(s.placement)}  chests ${code(s.chests ? 'on' : 'off')}`
    ]

    if (s.schematic) {
      lines.push(`Schematic ${code(s.schematic.file)} ${s.schematic.size.x}x${s.schematic.size.y}x${s.schematic.size.z}, ${s.schematic.blocks} blocks`)
    } else {
      lines.push('Schematic none')
    }

    if (s.build) {
      const b = s.build
      lines.push('', `<b>${esc(b.phase)}</b>`)
      lines.push(`Placed ${b.placed + b.commanded}/${b.total}`)
      if (b.cleared) lines.push(`Cleared ${b.cleared}`)
      if (b.fixed) lines.push(`Repaired ${b.fixed}`)
      if (b.failed) lines.push(`Failed ${b.failed}`)
      lines.push(`Elapsed ${b.elapsed}`)
    }

    return send(ctx, lines.join('\n'))
  })

  bot.command('mode', async (ctx) => {
    const wanted = (argsOf(ctx)[0] || '').toLowerCase()
    const options = ['survival', 'hybrid', 'command']

    if (!options.includes(wanted)) {
      return send(ctx, [
        `Placement mode ${code(config.build.placement)}`,
        `${code('survival')} bots carry materials from the chests and place them by hand`,
        `${code('hybrid')} bots fly in creative and place real blocks`,
        `${code('command')} /fill and /setblock, fastest`
      ].join('\n'))
    }
    if (app.busy) return send(ctx, 'Cannot change mode while building.')

    config.build.placement = wanted
    return send(ctx, `Placement mode ${code(wanted)}`)
  })

  bot.command('say', async (ctx) => {
    const message = argsOf(ctx).join(' ')
    if (!message) return send(ctx, 'Say what?')
    await app.swarm.say(message)
    return send(ctx, 'Sent.')
  })

  // -- schematic upload --------------------------------------------------

  bot.on('document', async (ctx) => {
    subscribers.add(ctx.chat.id)
    const doc = ctx.message.document
    const name = doc.file_name || 'upload.schem'

    if (!/\.(schem|schematic)$/i.test(name)) {
      return send(ctx, 'Send a .schem or .schematic file.')
    }
    if (doc.file_size > 20 * 1024 * 1024) {
      return send(ctx, 'That file is above the 20 MB Telegram download limit.')
    }

    try {
      const link = await ctx.telegram.getFileLink(doc.file_id)
      const response = await fetch(link.href)
      if (!response.ok) throw new Error(`download failed with ${response.status}`)
      const buffer = Buffer.from(await response.arrayBuffer())

      const { file, schematic } = await app.saveSchematic(name, buffer)
      await app.selectSchematic(file)

      return send(ctx, [
        `<b>Added</b> ${code(file)}`,
        describeSchematic(file, schematic, code, { skipTitle: true }),
        '',
        'Selected. Teleport the bots to a clear field, then run /build'
      ].join('\n'))
    } catch (err) {
      log.warn(`upload failed: ${err.message}`)
      return send(ctx, `Could not read that file: ${esc(err.message)}`)
    }
  })

  bot.on('text', async (ctx) => {
    if (ctx.message.text.startsWith('/')) return
    return send(ctx, 'Send a .schem file, or /start for the command list.')
  })

  // -- build event relay -------------------------------------------------

  app.on('phase', (event) => {
    if (['done', 'failed', 'stopped'].includes(event.phase)) return // handled below
    broadcast(`<b>${esc(event.phase)}</b> ${esc(event.message)}`)
  })

  app.on('progress', (event) => {
    const text = `<b>${esc(event.phase)}</b> ${event.percent}%  ${event.done}/${event.total}`
    editProgress(text)
  })

  app.on('done', (report) => {
    progressMessage = null
    const lines = [
      report.stopped ? '<b>Build stopped</b>' : '<b>Build complete</b>',
      `${code(report.schematic || 'schematic')} ${report.size.x}x${report.size.y}x${report.size.z}`,
      `Placed ${report.placed + report.commanded}/${report.total}`
    ]
    if (report.already) lines.push(`Already correct ${report.already}`)
    if (report.cleared) lines.push(`Cleared ${report.cleared}`)
    if (report.fixed) lines.push(`Repaired ${report.fixed}`)
    if (report.failed) lines.push(`Failed ${report.failed}`)
    lines.push(`Time ${report.elapsed}`)
    lines.push(`At ${code(`${report.bounds.min.x} ${report.bounds.min.y} ${report.bounds.min.z}`)}`)
    broadcast(lines.join('\n'))
  })

  app.on('failed', (err) => {
    progressMessage = null
    broadcast(`<b>Build failed</b>\n${esc(err.message)}`)
  })

  /** Keep one live message per build rather than spamming the chat. */
  function editProgress (text) {
    const chatId = [...subscribers][0]
    if (!chatId) return
    const now = Date.now()

    if (!progressMessage) {
      progressMessage = { chatId, messageId: null, lastEdit: now, lastText: text, pending: true }
      bot.telegram.sendMessage(chatId, text, { parse_mode: 'HTML' })
        .then((msg) => {
          if (progressMessage) {
            progressMessage.messageId = msg.message_id
            progressMessage.pending = false
          }
        })
        .catch(() => { progressMessage = null })
      return
    }

    if (progressMessage.pending || !progressMessage.messageId) return
    if (now - progressMessage.lastEdit < EDIT_INTERVAL_MS) return
    if (progressMessage.lastText === text) return

    progressMessage.lastEdit = now
    progressMessage.lastText = text
    bot.telegram.editMessageText(progressMessage.chatId, progressMessage.messageId, undefined, text, {
      parse_mode: 'HTML'
    }).catch(() => { /* message gone or unchanged */ })
  }

  bot.catch((err) => log.error(`telegram error: ${err.message}`))

  return bot
}

function argsOf (ctx) {
  return ctx.message.text.trim().split(/\s+/).slice(1)
}

function describeSchematic (file, schematic, code, { skipTitle = false } = {}) {
  const materials = [...schematic.materials()].slice(0, 8)
  const lines = []
  if (!skipTitle) lines.push(`<b>Selected</b> ${code(file)}`)
  lines.push(`${schematic.width}x${schematic.height}x${schematic.length}, ${schematic.countBlocks()} blocks, ${code(schematic.format)}`)
  if (materials.length) {
    lines.push('<blockquote>' + materials.map(([item, n]) => `${item} x${n}`).join('\n') + '</blockquote>')
  }
  if (schematic.unmapped.length) {
    lines.push(`${schematic.unmapped.length} legacy block id(s) could not be mapped and will be skipped.`)
  }
  return lines.join('\n')
}

function formatBytes (n) {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

module.exports = { createTelegramBot }
