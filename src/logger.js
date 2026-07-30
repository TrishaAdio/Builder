'use strict'

const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m'
}

const LEVEL_COLOR = {
  info: COLORS.cyan,
  ok: COLORS.green,
  warn: COLORS.yellow,
  error: COLORS.red,
  debug: COLORS.dim
}

const useColor = process.stdout.isTTY && !process.env.NO_COLOR
let debugEnabled = process.env.DEBUG === '1' || process.argv.includes('--debug')

function paint (text, color) {
  if (!useColor || !color) return text
  return `${color}${text}${COLORS.reset}`
}

function stamp () {
  return new Date().toISOString().slice(11, 19)
}

function emit (level, scope, args) {
  if (level === 'debug' && !debugEnabled) return
  const tag = paint(level.toUpperCase().padEnd(5), LEVEL_COLOR[level])
  const where = scope ? paint(`[${scope}]`, COLORS.magenta) + ' ' : ''
  const stream = level === 'error' ? process.stderr : process.stdout
  stream.write(`${paint(stamp(), COLORS.dim)} ${tag} ${where}${args.map(fmt).join(' ')}\n`)
}

function fmt (value) {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack || value.message
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * @param {string} [scope] short label, e.g. a bot name
 */
function createLogger (scope) {
  return {
    info: (...a) => emit('info', scope, a),
    ok: (...a) => emit('ok', scope, a),
    warn: (...a) => emit('warn', scope, a),
    error: (...a) => emit('error', scope, a),
    debug: (...a) => emit('debug', scope, a),
    child: (sub) => createLogger(scope ? `${scope}:${sub}` : sub)
  }
}

function setDebug (on) { debugEnabled = Boolean(on) }

module.exports = { createLogger, setDebug, COLORS, paint }
