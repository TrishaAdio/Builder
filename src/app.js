'use strict'

const EventEmitter = require('events')
const fs = require('fs')
const path = require('path')
const minecraftData = require('minecraft-data')

const configStore = require('./config')
const { Swarm } = require('./mc/swarm')
const { Builder } = require('./mc/builder')
const { parseSchematic } = require('./schematic/parse')
const { computeBounds } = require('./mc/site')
const { createLogger } = require('./logger')

const SCHEMATIC_EXTENSIONS = ['.schem', '.schematic']

/**
 * The control layer: owns the swarm, the schematic library and the running
 * build, and exposes one command surface used by both in-game chat and
 * Telegram.
 *
 * Events: 'phase', 'progress', 'done', 'failed', 'notice'
 */
class App extends EventEmitter {
  constructor (config) {
    super()
    this.config = config
    this.log = createLogger('app')
    this.mcData = minecraftData(config.minecraft.version)

    if (!this.mcData) {
      throw new Error(`minecraft-data has no support for version ${config.minecraft.version}`)
    }

    this.swarm = new Swarm({ config, mcData: this.mcData })
    this.swarm.on('command', (payload) => this._onGameCommand(payload))

    /** @type {import('./schematic/parse').Schematic|null} */
    this.schematic = null
    this.schematicFile = null
    /** @type {Builder|null} */
    this.builder = null
  }

  start () {
    this.swarm.start()
  }

  stop () {
    if (this.builder && this.builder.running) this.builder.stop()
    this.swarm.stop()
  }

  // -- schematic library -------------------------------------------------

  get schematicsDir () {
    return configStore.schematicsDir(this.config)
  }

  listSchematics () {
    return fs.readdirSync(this.schematicsDir)
      .filter((f) => SCHEMATIC_EXTENSIONS.includes(path.extname(f).toLowerCase()))
      .map((f) => {
        const stat = fs.statSync(path.join(this.schematicsDir, f))
        return { name: f, size: stat.size, mtime: stat.mtimeMs }
      })
      .sort((a, b) => b.mtime - a.mtime)
  }

  /** Save an uploaded file and parse it immediately so errors surface at upload. */
  async saveSchematic (filename, buffer) {
    const safe = path.basename(filename).replace(/[^\w.\-]/g, '_')
    if (!SCHEMATIC_EXTENSIONS.includes(path.extname(safe).toLowerCase())) {
      throw new Error('file must be a .schem or .schematic')
    }

    const target = path.join(this.schematicsDir, safe)
    const parsed = await parseSchematic(buffer, { mcData: this.mcData, name: safe })
    fs.writeFileSync(target, buffer)

    this.log.ok(`stored ${safe} (${parsed.width}x${parsed.height}x${parsed.length})`)
    return { file: safe, schematic: parsed }
  }

  /** Load a schematic from the library and make it the active one. */
  async selectSchematic (name) {
    const files = this.listSchematics().map((f) => f.name)
    const match = files.find((f) => f.toLowerCase() === name.toLowerCase()) ||
      files.find((f) => f.toLowerCase().startsWith(name.toLowerCase())) ||
      files.find((f) => f.toLowerCase().includes(name.toLowerCase()))

    if (!match) throw new Error(`no schematic matching "${name}"`)

    const buffer = fs.readFileSync(path.join(this.schematicsDir, match))
    this.schematic = await parseSchematic(buffer, { mcData: this.mcData, name: match })
    this.schematicFile = match
    return this.schematic
  }

  /**
   * Pick up the most recently added schematic at startup.
   *
   * Without this the library can hold files while nothing is active, so a bare
   * `.build` does nothing useful after a restart.
   *
   * @returns {Promise<string|null>} the selected filename
   */
  async restoreSelection () {
    if (this.schematic) return this.schematicFile
    const [newest] = this.listSchematics()
    if (!newest) return null
    try {
      await this.selectSchematic(newest.name)
      this.log.ok(`selected ${newest.name} (most recent of ${this.listSchematics().length} in the library)`)
      return newest.name
    } catch (err) {
      this.log.warn(`could not load ${newest.name}: ${err.message}`)
      return null
    }
  }

  deleteSchematic (name) {
    const files = this.listSchematics().map((f) => f.name)
    const match = files.find((f) => f.toLowerCase() === name.toLowerCase()) ||
      files.find((f) => f.toLowerCase().includes(name.toLowerCase()))
    if (!match) throw new Error(`no schematic matching "${name}"`)
    fs.unlinkSync(path.join(this.schematicsDir, match))
    if (this.schematicFile === match) {
      this.schematic = null
      this.schematicFile = null
    }
    return match
  }

  // -- positioning -------------------------------------------------------

  /** Teleport every bot to a player or to coordinates. */
  async gather (target) {
    const bots = this.swarm.online
    if (!bots.length) throw new Error('no bots are online')

    for (const bot of bots) {
      if (typeof target === 'string') {
        await bot.command(`tp ${bot.username} ${target}`)
      } else {
        await bot.command(`tp ${bot.username} ${target.x} ${target.y} ${target.z}`)
      }
      await bot.waitTicks(4)
    }
    return bots.length
  }

  /** Where a build launched now would land. */
  previewBounds (origin) {
    if (!this.schematic) throw new Error('no schematic selected')
    return computeBounds(this.schematic, origin)
  }

  /** The origin used by `.build` with no arguments: the lead bot's feet. */
  currentOrigin () {
    const bot = this.swarm.leader
    if (!bot || !bot.position) throw new Error('no bots are online')
    return {
      x: Math.floor(bot.position.x),
      y: Math.floor(bot.position.y),
      z: Math.floor(bot.position.z)
    }
  }

  // -- builds ------------------------------------------------------------

  get busy () {
    return Boolean(this.builder && this.builder.running)
  }

  /**
   * Start a build.
   * @param {object} [opts]
   * @param {{x:number,y:number,z:number}} [opts.origin] defaults to the lead bot's feet
   */
  async build ({ origin } = {}) {
    if (this.busy) throw new Error('a build is already running')
    if (!this.schematic) throw new Error('no schematic selected')
    if (!this.swarm.online.length) throw new Error('no bots are online')

    const at = origin || this.currentOrigin()

    this.builder = new Builder({
      swarm: this.swarm,
      schematic: this.schematic,
      origin: at,
      config: this.config,
      mcData: this.mcData
    })

    this.builder.on('phase', (e) => this.emit('phase', e))
    this.builder.on('progress', (e) => this.emit('progress', e))
    this.builder.on('done', (e) => this.emit('done', e))
    this.builder.on('failed', (e) => this.emit('failed', e))

    // Run detached: callers get the started state, progress arrives via events.
    this.builder.run().catch((err) => this.log.error(`build failed: ${err.message}`))

    return { origin: at, bounds: this.builder.site.bounds, blocks: this.schematic.countBlocks() }
  }

  pause () {
    if (!this.busy) throw new Error('nothing is building')
    this.builder.pause()
  }

  resume () {
    if (!this.busy) throw new Error('nothing is building')
    this.builder.resume()
  }

  stopBuild () {
    if (!this.busy) throw new Error('nothing is building')
    this.builder.stop()
  }

  status () {
    return {
      bots: this.swarm.status(),
      online: this.swarm.online.length,
      configured: this.config.minecraft.botCount,
      server: `${this.config.minecraft.host}:${this.config.minecraft.port}`,
      version: this.config.minecraft.version,
      schematic: this.schematic
        ? {
            file: this.schematicFile,
            size: this.schematic.size,
            blocks: this.schematic.countBlocks(),
            format: this.schematic.format
          }
        : null,
      build: this.busy
        ? { phase: this.builder.phase, ...this.builder.summary() }
        : (this.builder ? { phase: this.builder.phase, ...this.builder.summary() } : null),
      placement: this.config.build.placement,
      chests: this.config.build.useChests
    }
  }

  // -- in-game commands --------------------------------------------------

  /** Handle `.build`, `.stop` and friends typed in Minecraft chat. */
  async _onGameCommand ({ command, args, source }) {
    const reply = (msg) => this.swarm.say(msg)

    try {
      switch (command) {
        case 'build': {
          if (args[0]) await this.selectSchematic(args[0])
          if (!this.schematic) await this.restoreSelection()
          if (!this.schematic) {
            const available = this.listSchematics().map((f) => f.name)
            return reply(
              available.length
                ? `No schematic selected. Try .use ${available[0]}`
                : 'No schematics uploaded yet. Send a .schem file to the Telegram bot.'
            )
          }

          const origin = this.currentOrigin()
          const info = await this.build({ origin })
          return reply(
            `Building ${this.schematicFile} (${this.schematic.width}x${this.schematic.height}x${this.schematic.length}, ${info.blocks} blocks) at ${origin.x} ${origin.y} ${origin.z}`
          )
        }

        case 'stop':
          this.stopBuild()
          return reply('Stopping.')

        case 'pause':
          this.pause()
          return reply('Paused.')

        case 'resume':
          this.resume()
          return reply('Resumed.')

        case 'status': {
          const s = this.status()
          if (!s.build || !this.busy) {
            return reply(`Idle. ${s.online}/${s.configured} bots online. Schematic: ${s.schematic ? s.schematic.file : 'none'}`)
          }
          const b = s.build
          return reply(`${b.phase}: ${b.placed + b.commanded}/${b.total} blocks, ${b.failed} failed, ${b.elapsed}`)
        }

        case 'come': {
          const who = args[0] || source
          if (!who) return reply('Who should I come to?')
          await this.gather(who)
          return reply(`Coming to ${who}.`)
        }

        case 'schems': {
          const list = this.listSchematics()
          if (!list.length) return reply('No schematics uploaded yet.')
          return reply(`Schematics: ${list.slice(0, 8).map((f) => f.name).join(', ')}`)
        }

        case 'use': {
          if (!args[0]) return reply('Which schematic?')
          const s = await this.selectSchematic(args[0])
          return reply(`Selected ${this.schematicFile} (${s.width}x${s.height}x${s.length}, ${s.countBlocks()} blocks)`)
        }

        case 'mode': {
          const wanted = (args[0] || '').toLowerCase()
          const options = ['survival', 'hybrid', 'command']
          if (!options.includes(wanted)) {
            return reply(`Mode is ${this.config.build.placement}. Options: ${options.join(', ')}`)
          }
          if (this.busy) return reply('Cannot change mode while building.')
          this.config.build.placement = wanted
          this.log.info(`placement mode set to ${wanted}`)
          return reply(`Placement mode: ${wanted}`)
        }

        case 'where': {
          const o = this.currentOrigin()
          return reply(`Lead bot at ${o.x} ${o.y} ${o.z}`)
        }

        default:
          return undefined
      }
    } catch (err) {
      this.log.warn(`.${command} failed: ${err.message}`)
      return reply(`Error: ${err.message}`)
    }
  }
}

module.exports = { App }
