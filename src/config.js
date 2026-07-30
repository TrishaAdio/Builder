'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const CONFIG_PATH = process.env.MCBB_CONFIG || path.join(ROOT, 'config.json')

const DEFAULTS = {
  telegram: {
    token: '',
    /** Telegram numeric user ids allowed to drive the bots. Empty = first user to /start claims it. */
    admins: [],
    /**
     * Override the Bot API endpoint. Leave empty for Telegram's own servers; set
     * it to use a self hosted local Bot API server.
     */
    apiRoot: ''
  },
  minecraft: {
    host: 'localhost',
    port: 25565,
    version: '1.21.4',
    /** 'offline' for a LAN/cracked server, 'microsoft' for a premium server. */
    auth: 'offline',
    botCount: 3,
    namePrefix: 'Builder',
    /** Used only when auth is 'microsoft': one email per bot. */
    accounts: []
  },
  build: {
    /**
     * 'survival' - real survival building. Bots stay in survival, stand on the
     *              structure, take materials from the chests and consume them.
     *              Never switches to creative, so `fly` is ignored.
     * 'hybrid'   - bot places the real item, then /setblock fixes the blockstate
     * 'command'  - pure /setblock and /fill, fastest and pixel perfect
     */
    placement: 'hybrid',
    /**
     * What a survival build does with a block it cannot physically reach (no
     * solid ground within reach, or nothing to place against).
     * 'command' finishes the build with a command; 'skip' leaves it out and
     * reports the count.
     */
    survivalFallback: 'command',
    /** Scan and clear whatever is in the way before building. */
    clearSite: true,
    /**
     * 'fill' - clear with /fill, fast and reliable
     * 'dig'  - bots physically mine every obstruction, slow but visible
     */
    clearMethod: 'fill',
    /** Extra blocks cleared around the footprint. */
    clearMargin: 1,
    /** Extra air kept above the build so bots can move. */
    headroom: 2,
    /** Build the supply chests and fill them with /give. */
    useChests: true,
    /** Items requested per /give call. */
    givePerStack: 64,
    /**
     * How bots get around.
     * 'teleport' - /tp, instant and deterministic (needs op). Recommended.
     * 'fly'      - creative flight, looks natural but can stall on bad paths
     * 'walk'     - pathfinder, survival only, cannot reach floating blocks
     */
    movement: 'teleport',
    /**
     * Above this many blocks, a 'hybrid' build automatically switches to command
     * placement. Physically placing every block of a 20k build takes hours.
     */
    autoCommandAbove: 5000,
    /**
     * A bot has 36 inventory slots. Once a schematic needs more distinct
     * materials than this, physical placement spends most of its time failing to
     * restock, so a hybrid build switches to commands instead.
     */
    autoCommandAboveMaterials: 30,
    /** Pause between block placements, per bot. Lower is faster, higher is safer. */
    blockDelayMs: 0,
    /**
     * Gap between commands sent by one bot. Vanilla skips its chat spam kick for
     * operators, and these bots must be opped anyway, so this can stay low.
     */
    commandDelayMs: 20,
    /**
     * How far a bot may drift from the block it is placing during command
     * placement before it repositions.
     *
     * /setblock and /fill work at any range, so this is purely cosmetic: keeping
     * it small means constant teleporting, which is what actually caps
     * throughput on wide builds.
     */
    commandTravelDistance: 48,
    /** How close a bot must be to a target before placing. */
    reach: 4,
    /**
     * Reference faces tried per block before giving up on physical placement.
     * Each failed attempt costs placeTimeoutMs, so keep this small.
     */
    placeAttempts: 2,
    /** Give up on one bot.placeBlock() call after this long. */
    placeTimeoutMs: 1200,
    /** Give up on one creative flyTo() after this long, then teleport instead. */
    flyTimeoutMs: 4000,
    /** Hard ceiling for a single block, so one bad spot cannot stall the build. */
    blockTimeoutMs: 9000,
    /** Refuse absurdly large schematics rather than hanging. */
    maxBlocks: 2000000,
    /** Bots fly instead of walking (needs creative/allow-flight). */
    fly: true
  },
  paths: {
    schematics: 'schematics'
  }
}

/** Deep merge plain objects, with `override` winning. */
function merge (base, override) {
  if (!isPlain(base) || !isPlain(override)) return override ?? base
  const out = { ...base }
  for (const [key, value] of Object.entries(override || {})) {
    if (value === undefined) continue
    out[key] = isPlain(value) && isPlain(base[key]) ? merge(base[key], value) : value
  }
  return out
}

function isPlain (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function load () {
  let stored = {}
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    } catch (err) {
      throw new Error(`config.json is not valid JSON: ${err.message}`)
    }
  }
  return merge(DEFAULTS, merge(stored, fromEnv()))
}

/** Environment overrides, handy for docker / systemd deploys. */
function fromEnv () {
  const env = {}
  const set = (obj, key, value) => {
    if (value === undefined || value === '') return
    obj[key] = value
  }

  const telegram = {}
  set(telegram, 'token', process.env.TELEGRAM_BOT_TOKEN)
  if (process.env.TELEGRAM_ADMINS) {
    telegram.admins = process.env.TELEGRAM_ADMINS.split(',')
      .map((s) => Number(s.trim()))
      .filter(Number.isFinite)
  }
  if (Object.keys(telegram).length) env.telegram = telegram

  const minecraft = {}
  set(minecraft, 'host', process.env.MC_HOST)
  if (process.env.MC_PORT) minecraft.port = Number(process.env.MC_PORT)
  set(minecraft, 'version', process.env.MC_VERSION)
  set(minecraft, 'auth', process.env.MC_AUTH)
  if (process.env.MC_BOT_COUNT) minecraft.botCount = Number(process.env.MC_BOT_COUNT)
  set(minecraft, 'namePrefix', process.env.MC_BOT_PREFIX)
  if (Object.keys(minecraft).length) env.minecraft = minecraft

  const build = {}
  set(build, 'placement', process.env.BUILD_PLACEMENT)
  set(build, 'survivalFallback', process.env.BUILD_SURVIVAL_FALLBACK)
  set(build, 'movement', process.env.BUILD_MOVEMENT)
  if (process.env.BUILD_COMMAND_DELAY_MS) build.commandDelayMs = Number(process.env.BUILD_COMMAND_DELAY_MS)
  if (process.env.BUILD_FLY) build.fly = process.env.BUILD_FLY !== '0'
  if (Object.keys(build).length) env.build = build

  return env
}

function save (config) {
  const dir = path.dirname(CONFIG_PATH)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
}

/** Absolute path of the schematic store, created on demand. */
function schematicsDir (config) {
  const dir = path.isAbsolute(config.paths.schematics)
    ? config.paths.schematics
    : path.join(ROOT, config.paths.schematics)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Everything the app needs before it can start. */
function isComplete (config) {
  return Boolean(config.telegram.token && config.minecraft.host)
}

module.exports = { load, save, schematicsDir, isComplete, DEFAULTS, CONFIG_PATH, ROOT, merge }
