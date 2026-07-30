'use strict'

const readline = require('readline')
const minecraftData = require('minecraft-data')

const config = require('./config')
const { paint, COLORS } = require('./logger')

const SUPPORTED = minecraftData.supportedVersions.pc.filter((v) => v.startsWith('1.21'))

/**
 * Interactive first-run setup. Asks for the Telegram bot token and the server
 * details, then writes config.json.
 *
 * @param {object} current existing config (used for defaults)
 * @param {object} [opts]
 * @param {boolean} [opts.force] re-ask everything even if already configured
 * @returns {Promise<object>} the saved config
 */
async function runSetup (current, { force = false } = {}) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true
  })

  const ask = makeAsk(rl)

  try {
    banner()

    const next = config.merge(current, {})

    // --- Telegram ------------------------------------------------------
    section('Telegram')
    if (force || !next.telegram.token) {
      console.log('  Create a bot with @BotFather, then paste the token it gives you.')
      next.telegram.token = await ask.hidden('  Bot token', next.telegram.token, {
        required: true,
        validate: (v) => /^\d{6,}:[\w-]{30,}$/.test(v.trim()) || 'that does not look like a BotFather token'
      })
    } else {
      console.log(`  Token already set (${maskToken(next.telegram.token)}). Use --reconfigure to change it.`)
    }

    if (force || !next.telegram.admins.length) {
      console.log('  Your numeric Telegram id locks the bots to you. @userinfobot will tell you yours.')
      console.log('  Leave blank to let the first person who sends /start claim control.')
      const raw = await ask.text('  Admin id(s), comma separated', next.telegram.admins.join(',') || '')
      next.telegram.admins = raw
        .split(',')
        .map((s) => Number(s.trim()))
        .filter(Number.isFinite)
    }

    // --- Minecraft server ----------------------------------------------
    section('Minecraft server')
    next.minecraft.host = await ask.text('  Server host or IP', next.minecraft.host, { required: true })
    next.minecraft.port = await ask.number('  Server port', next.minecraft.port, { min: 1, max: 65535 })
    next.minecraft.version = await ask.choice('  Version', next.minecraft.version, SUPPORTED)
    next.minecraft.auth = await ask.choice(
      '  Auth (offline for a cracked/LAN server, microsoft for premium)',
      next.minecraft.auth,
      ['offline', 'microsoft']
    )

    // --- Bots -----------------------------------------------------------
    section('Builder bots')
    next.minecraft.botCount = await ask.number('  How many bots', next.minecraft.botCount, { min: 1, max: 12 })

    if (next.minecraft.auth === 'microsoft') {
      console.log(`  Enter ${next.minecraft.botCount} Microsoft account email(s). Each one signs in via device code on first run.`)
      const accounts = []
      for (let i = 0; i < next.minecraft.botCount; i++) {
        const previous = next.minecraft.accounts[i] || ''
        accounts.push(await ask.text(`  Account ${i + 1} email`, previous, { required: true }))
      }
      next.minecraft.accounts = accounts
    } else {
      next.minecraft.namePrefix = await ask.text('  Bot name prefix', next.minecraft.namePrefix, {
        required: true,
        validate: (v) => /^\w{1,10}$/.test(v.trim()) || 'letters, digits and underscore only, max 10 chars'
      })
      const names = Array.from({ length: next.minecraft.botCount }, (_, i) => `${next.minecraft.namePrefix}${i + 1}`)
      console.log(`  Bots will join as: ${paint(names.join(', '), COLORS.green)}`)
    }

    // --- Build behaviour -------------------------------------------------
    section('Building')
    next.build.placement = await ask.choice(
      '  Placement mode',
      next.build.placement,
      ['hybrid', 'survival', 'command'],
      {
        hybrid: 'bots place real blocks, a /setblock pass fixes any wrong rotation',
        survival: 'physical placement only, rotations may be approximate',
        command: 'pure /setblock, fastest and exact, bots just travel'
      }
    )
    next.build.useChests = await ask.yesNo('  Build supply chests and stock them with /give', next.build.useChests)
    next.build.clearSite = await ask.yesNo('  Clear whatever is in the way before building', next.build.clearSite)

    config.save(next)

    console.log('')
    console.log(paint(`  Saved ${config.CONFIG_PATH}`, COLORS.green))
    console.log('')
    warnAboutOp(next)

    return next
  } finally {
    rl.close()
  }
}

function banner () {
  console.log('')
  console.log(paint('  mc-builder-bots', COLORS.cyan) + paint('  first run setup', COLORS.dim))
  console.log(paint('  ' + '-'.repeat(46), COLORS.dim))
}

function section (title) {
  console.log('')
  console.log(paint(`  ${title}`, COLORS.yellow))
}

function warnAboutOp (cfg) {
  const names = cfg.minecraft.auth === 'microsoft'
    ? '<your bot accounts>'
    : Array.from({ length: cfg.minecraft.botCount }, (_, i) => `${cfg.minecraft.namePrefix}${i + 1}`).join(' ')
  console.log('  The bots need operator rights for /give and /setblock. On your server console run:')
  console.log(paint(`    op ${names}`, COLORS.cyan))
  console.log('')
}

function maskToken (token) {
  if (!token) return 'unset'
  const [id] = token.split(':')
  return `${id}:${'*'.repeat(8)}`
}

/** Prompt helpers built on one readline interface. */
function makeAsk (rl) {
  const question = (query) => new Promise((resolve) => rl.question(query, resolve))

  async function text (label, def, { required = false, validate } = {}) {
    while (true) {
      const suffix = def ? paint(` [${def}]`, COLORS.dim) : ''
      const answer = (await question(`${label}${suffix}: `)).trim()
      const value = answer || (def ?? '')

      if (required && !value) {
        console.log(paint('    required', COLORS.red))
        continue
      }
      if (validate && value) {
        const verdict = validate(value)
        if (verdict !== true) {
          console.log(paint(`    ${verdict}`, COLORS.red))
          continue
        }
      }
      return typeof value === 'string' ? value.trim() : value
    }
  }

  async function hidden (label, def, opts = {}) {
    while (true) {
      const suffix = def ? paint(' [keep current]', COLORS.dim) : ''
      process.stdout.write(`${label}${suffix}: `)

      const answer = await readHidden(rl)
      process.stdout.write('\n')

      const value = (answer || def || '').trim()
      if (opts.required && !value) {
        console.log(paint('    required', COLORS.red))
        continue
      }
      if (opts.validate && value) {
        const verdict = opts.validate(value)
        if (verdict !== true) {
          console.log(paint(`    ${verdict}`, COLORS.red))
          continue
        }
      }
      return value
    }
  }

  async function number (label, def, { min = -Infinity, max = Infinity } = {}) {
    return Number(await text(label, String(def), {
      required: true,
      validate: (v) => {
        const n = Number(v)
        if (!Number.isFinite(n)) return 'enter a number'
        if (n < min || n > max) return `must be between ${min} and ${max}`
        return true
      }
    }))
  }

  async function choice (label, def, options, descriptions) {
    if (descriptions) {
      for (const [key, description] of Object.entries(descriptions)) {
        console.log(paint(`    ${key.padEnd(9)} ${description}`, COLORS.dim))
      }
    }
    const hint = options.length <= 6 ? ` (${options.join(' / ')})` : ''
    return text(`${label}${hint}`, def, {
      required: true,
      validate: (v) => options.includes(v) || `pick one of: ${options.join(', ')}`
    })
  }

  async function yesNo (label, def) {
    const answer = await text(`${label}? (y/n)`, def ? 'y' : 'n', {
      required: true,
      validate: (v) => /^[yn]/i.test(v) || 'answer y or n'
    })
    return /^y/i.test(answer)
  }

  return { text, hidden, number, choice, yesNo }
}

/** Read a line without echoing it, so tokens never hit the scrollback. */
function readHidden (rl) {
  return new Promise((resolve) => {
    const input = rl.input
    const wasRaw = input.isRaw
    let value = ''

    if (input.isTTY && input.setRawMode) input.setRawMode(true)
    input.resume()

    const onData = (chunk) => {
      const str = chunk.toString('utf8')
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          cleanup()
          return resolve(value)
        }
        if (ch === '\u0003') { // ctrl-c
          cleanup()
          process.exit(130)
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1)
          continue
        }
        if (ch >= ' ') value += ch
      }
    }

    const cleanup = () => {
      input.removeListener('data', onData)
      if (input.isTTY && input.setRawMode) input.setRawMode(Boolean(wasRaw))
    }

    input.on('data', onData)
  })
}

module.exports = { runSetup, SUPPORTED }
