'use strict'

const EventEmitter = require('events')

const { Site } = require('./site')
const { Supply } = require('./supply')
const { createBlockIndex, sameBlock } = require('./blocks')
const { buildBoxes, bandBoxes } = require('./boxes')
const { sleep, withTimeout } = require('./bot')
const { createLogger } = require('../logger')

/**
 * Runs the whole job: scan the site, clear it, build and stock the chests, then
 * place every block bottom-up with all bots working in parallel, and finally
 * verify the result against the schematic.
 *
 * Events:
 *   'phase'    ({ phase, message, ...detail })
 *   'progress' ({ phase, done, total, percent })
 *   'done'     (report)
 *   'failed'   (error)
 */
class Builder extends EventEmitter {
  /**
   * @param {object} opts
   * @param {import('./swarm').Swarm} opts.swarm
   * @param {import('../schematic/parse').Schematic} opts.schematic
   * @param {{x:number,y:number,z:number}} opts.origin
   * @param {object} opts.config
   * @param {import('minecraft-data').IndexedData} opts.mcData
   */
  constructor ({ swarm, schematic, origin, config, mcData }) {
    super()
    this.swarm = swarm
    this.schematic = schematic
    this.config = config
    this.mcData = mcData
    this.log = createLogger('builder')

    this.site = new Site({ swarm, schematic, origin, config })
    this.supply = new Supply({ swarm, site: this.site, mcData, config })
    this.blockIndex = createBlockIndex(mcData)

    this.phase = 'idle'
    this.running = false
    this.paused = false
    this.cancelled = false

    this.stats = {
      total: 0,
      placed: 0,
      commanded: 0,
      already: 0,
      failed: 0,
      cleared: 0,
      fixed: 0,
      /** Blocks the schematic leaves floating, which Minecraft physics drops. */
      physics: 0,
      /** Survival only: blocks no bot could reach by hand. */
      unreachable: 0,
      startedAt: null,
      finishedAt: null
    }
  }

  // -- control -----------------------------------------------------------

  pause () { this.paused = true; this._emitPhase(this.phase, 'paused') }
  resume () { this.paused = false; this._emitPhase(this.phase, 'resumed') }
  stop () { this.cancelled = true; this.paused = false }

  /** Await this at every safe point so pause/stop take effect promptly. */
  async _checkpoint () {
    while (this.paused && !this.cancelled) await sleep(200)
    if (this.cancelled) throw new BuildCancelled()
  }

  _emitPhase (phase, message, detail = {}) {
    this.phase = phase
    this.emit('phase', { phase, message, ...detail })
    this.log.info(`[${phase}] ${message}`)
  }

  _emitProgress (done, total) {
    this.emit('progress', {
      phase: this.phase,
      done,
      total,
      percent: total ? Math.floor((done / total) * 100) : 100
    })
  }

  // -- main pipeline -----------------------------------------------------

  async run () {
    if (this.running) throw new Error('a build is already running')
    this.running = true
    this.cancelled = false
    this.stats.startedAt = Date.now()

    try {
      await this._validate()
      await this._prepareBots()
      await this.site.forceLoad()

      const scan = await this._scan()
      if (this.config.build.clearSite) await this._clear(scan)
      if (this.config.build.useChests) await this._depot()

      await this._place()
      await this._verify()

      this.stats.finishedAt = Date.now()
      this._emitPhase('done', 'build complete', this.summary())
      this.emit('done', this.summary())
      return this.summary()
    } catch (err) {
      this.stats.finishedAt = Date.now()
      if (err instanceof BuildCancelled) {
        this._emitPhase('stopped', 'build stopped', this.summary())
        this.emit('done', { ...this.summary(), stopped: true })
        return { ...this.summary(), stopped: true }
      }
      this.log.error(err)
      this._emitPhase('failed', err.message)
      this.emit('failed', err)
      throw err
    } finally {
      this.running = false
      this.swarm.setStatus('idle')
      try { await this.site.releaseForceLoad() } catch { /* best effort */ }
    }
  }

  /** Resolve every palette entry to a stateId and reject impossible builds. */
  async _validate () {
    this._emitPhase('validate', 'checking schematic against the server version')

    const problems = this.blockIndex.validatePalette(this.schematic)
    this.stats.total = this.schematic.countBlocks()

    if (this.stats.total === 0) throw new Error('schematic contains no blocks')
    if (this.stats.total > this.config.build.maxBlocks) {
      throw new Error(
        `schematic has ${this.stats.total} blocks, above the ${this.config.build.maxBlocks} limit (raise build.maxBlocks to override)`
      )
    }

    if (problems.length) {
      this.log.warn(`${problems.length} palette issue(s):`)
      for (const p of problems.slice(0, 10)) this.log.warn(`  ${p.state}: ${p.issue}`)
    }
    this.paletteProblems = problems

    this._emitPhase('validate', `${this.stats.total} blocks to place`, {
      blocks: this.stats.total,
      problems: problems.length
    })
  }

  async _prepareBots () {
    const bots = this.swarm.online
    if (!bots.length) throw new Error('no bots are online')

    this.swarm.setStatus('preparing')

    // Fail fast and clearly: without operator rights nothing downstream works.
    const unopped = []
    for (const bot of bots) {
      if (!(await bot.checkOp())) unopped.push(bot.username)
    }
    if (unopped.length) {
      throw new Error(
        `${unopped.join(', ')} ${unopped.length === 1 ? 'is' : 'are'} not opped. ` +
        `Run this on the server console: op ${bots.map((b) => b.username).join(' ')}`
      )
    }

    const survival = this.config.build.placement === 'survival'
    for (const bot of bots) {
      if (survival) {
        // Stay in survival for the whole build so materials are really consumed.
        await bot.setGamemode('survival')
      } else if (bot.canFly()) {
        await bot.enableFlight()
      } else {
        await bot.setGamemode('survival')
      }
    }

    if (survival) {
      this._emitPhase('prepare', `survival build: ${bots.length} bot(s) will carry materials from the chests and place them by hand`)
    }
  }

  async _scan () {
    await this._checkpoint()
    this.swarm.setStatus('scanning')
    this._emitPhase('scan', 'scanning the site')

    const report = await this.site.scan((done, total) => this._emitProgress(done, total))
    await this._checkpoint()

    const top = [...report.counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
    this._emitPhase('scan', `${report.obstructions.length} block(s) in the way`, {
      obstructions: report.obstructions.length,
      unreadable: report.unreadable,
      top
    })
    return report
  }

  async _clear (scan) {
    await this._checkpoint()
    if (!scan.obstructions.length) {
      this._emitPhase('clear', 'nothing to clear')
      return
    }

    this.swarm.setStatus('clearing')
    this._emitPhase('clear', `clearing ${scan.obstructions.length} block(s) by ${this.config.build.clearMethod}`)

    this.stats.cleared = await this.site.clear({
      obstructions: scan.obstructions,
      onProgress: (done, total) => this._emitProgress(done, total)
    })
    await this._checkpoint()
    this._emitPhase('clear', `site cleared (${this.stats.cleared} blocks)`)
  }

  async _depot () {
    await this._checkpoint()
    this.swarm.setStatus('supplying')

    const { materials, chestCount } = this.supply.plan()
    this._emitPhase('chests', `${chestCount} chest(s) for ${materials.length} material(s)`, {
      chestCount,
      materials: materials.slice(0, 10)
    })

    await this.supply.placeChests((done, total) => this._emitProgress(done, total))
    await this._checkpoint()

    this._emitPhase('stock', 'filling chests with /give')
    const result = await this.supply.stock(materials, (state) => {
      this._emitProgress(state.done, state.total)
    })
    await this._checkpoint()

    this._emitPhase('stock', `stored ${result.stored} item(s)`, this.supply.describe())
  }

  /**
   * Which placement strategy this build will really use.
   *
   * Physically placing every block means one travel plus one placement per
   * block, which is fine for a hut and hopeless for a 20k block schematic, so
   * large hybrid builds fall back to commands.
   */
  _effectiveMode () {
    const configured = this.config.build.placement
    if (configured !== 'hybrid') return configured

    const limit = this.config.build.autoCommandAbove
    if (limit > 0 && this.stats.total > limit) {
      this._modeReason = `${this.stats.total} blocks is above the ${limit} block hybrid limit`
      return 'command'
    }

    // A bot has 36 inventory slots. When the palette needs more materials than
    // that, physical placement spends most of its time failing to restock.
    const materials = this.supply.materialCount()
    const maxMaterials = this.config.build.autoCommandAboveMaterials
    if (maxMaterials > 0 && materials > maxMaterials) {
      this._modeReason = `${materials} materials exceeds what a bot can carry (${maxMaterials})`
      return 'command'
    }

    return configured
  }

  /** Place every block, one Y layer at a time, all bots in parallel. */
  async _place () {
    await this._checkpoint()
    this.swarm.setStatus('building')

    const mode = this._effectiveMode()
    if (mode !== this.config.build.placement) {
      this._emitPhase('build', `using command placement: ${this._modeReason}`)
    }

    this._buildStartedAt = Date.now()

    // Command placement writes cells directly, so it is free to merge identical
    // regions in all three axes rather than working strictly layer by layer.
    if (mode === 'command') {
      return this._placeByBoxes()
    }

    const layers = this._layers()
    this.layerCount = layers.length
    this.currentLayer = 0

    this._emitPhase('build', `placing ${this.stats.total} block(s) across ${layers.length} layer(s) with ${this.swarm.online.length} bot(s)`)

    // Report throughput while working: a silent build is indistinguishable from
    // a hung one.
    const ticker = setInterval(() => this._reportRate(), 5000)

    try {
      for (let y = 0; y < layers.length; y++) {
        const jobs = layers[y]
        if (!jobs.length) continue

        await this._checkpoint()
        const bots = this.swarm.online
        if (!bots.length) throw new Error('all bots went offline mid-build')

        this.currentLayer = y + 1

        if (mode === 'command') {
          // Should not happen: command mode is handled by _placeByBoxes.
          const runs = buildRuns(jobs)
          const shares = stripe(runs, bots.length)
          await Promise.all(bots.map((bot, i) => this._fillWorker(bot, shares[i] || [])))
        } else {
          const shares = stripe(jobs, bots.length)
          await Promise.all(bots.map((bot, i) => this._blockWorker(bot, shares[i] || [], mode)))
        }

        this._emitProgress(this._settled(), this.stats.total)
        this.log.info(`layer ${y + 1}/${layers.length} done, ${this._settled()}/${this.stats.total} blocks`)
      }
    } finally {
      clearInterval(ticker)
    }

    this._emitPhase('build', `placed ${this.stats.placed + this.stats.commanded} block(s)`, this.summary())
  }

  /**
   * Command placement: merge the whole schematic into 3D cuboids and /fill them,
   * working in ascending Y bands so support lands before what rests on it.
   */
  async _placeByBoxes () {
    const boxes = buildBoxes(this.schematic, this.site.origin)
    const bands = bandBoxes(boxes, 8)

    this.layerCount = bands.length
    this.currentLayer = 0
    this._unit = 'band'

    this._emitPhase(
      'build',
      `placing ${this.stats.total} block(s) as ${boxes.length} fill(s) across ${bands.length} band(s) with ${this.swarm.online.length} bot(s)`
    )

    const ticker = setInterval(() => this._reportRate(), 5000)

    try {
      for (let b = 0; b < bands.length; b++) {
        await this._checkpoint()
        const bots = this.swarm.online
        if (!bots.length) throw new Error('all bots went offline mid-build')

        this.currentLayer = b + 1
        const shares = stripe(bands[b], bots.length)
        await Promise.all(bots.map((bot, i) => this._boxWorker(bot, shares[i] || [])))

        this._emitProgress(this._settled(), this.stats.total)
        this.log.info(`band ${b + 1}/${bands.length} done, ${this._settled()}/${this.stats.total} blocks`)
      }
    } finally {
      clearInterval(ticker)
    }

    this._emitPhase('build', `placed ${this.stats.placed + this.stats.commanded} block(s)`, this.summary())
  }

  /** Fill one cuboid per command. */
  async _boxWorker (bot, boxes) {
    for (const box of boxes) {
      await this._checkpoint()

      // Cosmetic only: commands work at any range.
      if (bot.distanceTo(box.min) > this.config.build.commandTravelDistance) {
        await bot.hop(box.min, { settle: false })
      }

      try {
        if (box.count === 1) {
          await bot.setBlock(box.min, box.entry.state)
        } else {
          await bot.command(
            `fill ${box.min.x} ${box.min.y} ${box.min.z} ${box.max.x} ${box.max.y} ${box.max.z} ${box.entry.state} replace`
          )
        }
        this.stats.commanded += box.count
      } catch (err) {
        this.log.debug(`fill box at ${box.min.x},${box.min.y},${box.min.z}: ${err.message}`)
        this.stats.failed += box.count
      }
    }
  }

  /** Command placement: one /fill per run of identical blocks. */
  async _fillWorker (bot, runs) {
    for (const run of runs) {
      await this._checkpoint()

      // Travel with the work for the look of it, but rarely: commands do not
      // need the bot nearby, and a teleport per run is the real throughput cap.
      const mid = { x: Math.floor((run.startX + run.endX) / 2), y: run.y, z: run.z }
      if (bot.distanceTo(mid) > this.config.build.commandTravelDistance) {
        await bot.hop(mid, { settle: false })
      }

      try {
        if (run.count === 1) {
          await bot.setBlock({ x: run.startX, y: run.y, z: run.z }, run.entry.state)
        } else {
          await bot.command(
            `fill ${run.startX} ${run.y} ${run.z} ${run.endX} ${run.y} ${run.z} ${run.entry.state} replace`
          )
        }
        this.stats.commanded += run.count
      } catch (err) {
        this.log.debug(`fill run at ${run.startX},${run.y},${run.z}: ${err.message}`)
        this.stats.failed += run.count
      }
    }
  }

  /** Physical placement: one block at a time, travelling only when out of reach. */
  async _blockWorker (bot, jobs, mode) {
    // Fetch every material this share needs up front, on the ground, instead of
    // dropping out of flight mid-air each time a new item is required.
    if (this.config.build.useChests) {
      await this._prefetch(bot, jobs)
    }

    for (const job of jobs) {
      await this._checkpoint()
      await this._placeOne(bot, job)
      if (this.config.build.blockDelayMs) await sleep(this.config.build.blockDelayMs)
    }
  }

  /** Pull one batch of each distinct material in `jobs` into the bot's inventory. */
  async _prefetch (bot, jobs) {
    const items = new Set()
    for (const job of jobs) {
      if (job.entry.item) items.add(job.entry.item)
    }

    // Never try to carry more distinct materials than there are slots, and keep
    // a few spare so withdrawals do not start failing mid-layer.
    let budget = Math.max(0, bot.freeSlots() - 4)

    for (const item of items) {
      if (bot.countItem(item) > 0) continue
      if (budget <= 0) break
      try {
        const got = await withTimeout(
          this.supply.ensureCarrying(bot, item, 64),
          this.config.build.blockTimeoutMs,
          `prefetch ${item}`
        )
        if (got) budget--
      } catch (err) {
        this.log.debug(`prefetch ${item} for ${bot.username}: ${err.message}`)
      }
    }
  }

  _reportRate () {
    const done = this._settled()
    const seconds = Math.max(1, (Date.now() - this._buildStartedAt) / 1000)
    const rate = done / seconds
    const remaining = Math.max(0, this.stats.total - done)
    const eta = rate > 0.01 ? humanTime((remaining / rate) * 1000) : 'unknown'

    this.log.info(
      `${this._unit || 'layer'} ${this.currentLayer}/${this.layerCount} | ${done}/${this.stats.total} blocks | ` +
      `${rate.toFixed(1)}/s | eta ${eta}`
    )
    this._emitProgress(done, this.stats.total)
  }

  async _placeOne (bot, job) {
    const { pos, entry } = job

    // If the bot cannot actually hold the material (full inventory, dry depot),
    // place it with a command instead of retrying the chest on every block.
    let carried = true
    if (this.config.build.useChests && entry.item) {
      try {
        carried = await withTimeout(
          this.supply.ensureCarrying(bot, entry.item, 1),
          this.config.build.blockTimeoutMs,
          `restock ${entry.item}`
        )
      } catch (err) {
        this.log.debug(`restock ${entry.item} for ${bot.username}: ${err.message}`)
        carried = false
      }
    }

    let result
    try {
      // Hard ceiling per block: one awkward spot must never stall the build.
      result = await withTimeout(
        bot.buildBlockAt(pos, entry, { preferCommand: !carried }),
        this.config.build.blockTimeoutMs,
        `block ${entry.name} at ${pos.x},${pos.y},${pos.z}`
      )
    } catch (err) {
      this.log.debug(`place ${entry.name} at ${pos.x},${pos.y},${pos.z}: ${err.message}`)
      result = 'failed'
    }

    // A survival build may legitimately be unable to reach a spot by hand.
    if (result === 'failed' && this.config.build.placement === 'survival') {
      this.stats.unreachable++
      if (this.config.build.survivalFallback === 'command') {
        try {
          const fixed = await withTimeout(
            bot.buildBlockAt(pos, entry, { preferCommand: true }),
            this.config.build.blockTimeoutMs,
            `fallback ${entry.name}`
          )
          result = fixed === 'failed' ? 'failed' : 'command'
        } catch {
          result = 'failed'
        }
      }
    }

    if (result === 'placed') this.stats.placed++
    else if (result === 'command') this.stats.commanded++
    else if (result === 'already') this.stats.already++
    else this.stats.failed++
  }

  _settled () {
    return this.stats.placed + this.stats.commanded + this.stats.already + this.stats.failed
  }

  /**
   * Group every non-air block into bottom-up Y layers, row-major inside each
   * layer so a just-placed neighbour is usually available to build against.
   * @returns {Array<Array<{pos:object, entry:object}>>}
   */
  _layers () {
    const layers = Array.from({ length: this.schematic.height }, () => [])
    this.schematic.forEachBlock((entry, x, y, z) => {
      layers[y].push({ pos: this.site.worldPos(x, y, z), entry })
    })
    return layers
  }

  /**
   * Final pass: compare the world against the schematic and repair anything
   * that did not land, so the result always matches the file.
   */
  async _verify () {
    await this._checkpoint()
    this.swarm.setStatus('verifying')
    this._emitPhase('verify', 'checking the build against the schematic')

    const bot = this.swarm.leader
    if (!bot) return

    const wrong = []
    const jobs = this._layers().flat()

    for (const job of jobs) {
      const actual = bot.blockAt(job.pos)
      if (!actual) continue // chunk not loaded from here, skip rather than guess
      if (sameBlock(actual, job.entry)) continue

      // Sand and friends with nothing beneath them fall the instant they exist.
      // The schematic itself is unbuildable there, so do not keep re-placing it.
      if (this._fallsWithoutSupport(job)) {
        this.stats.physics++
        this.log.debug(`${job.entry.name} at ${job.pos.x},${job.pos.y},${job.pos.z} has no support and fell`)
        continue
      }

      wrong.push(job)
      this.log.debug(
        `mismatch at ${job.pos.x},${job.pos.y},${job.pos.z}: want ${job.entry.state}, found ${actual.name}`
      )
    }

    if (!wrong.length) {
      this._emitPhase('verify', 'build matches the schematic')
      return
    }

    this._emitPhase('verify', `repairing ${wrong.length} block(s)`)
    let done = 0
    for (const job of wrong) {
      await this._checkpoint()
      await bot.setBlock(job.pos, job.entry.state)
      this.stats.fixed++
      if (++done % 50 === 0) this._emitProgress(done, wrong.length)
    }

    this._emitPhase('verify', `repaired ${this.stats.fixed} block(s)`)
  }

  /**
   * True when this job is a gravity affected block that the schematic leaves
   * floating, so Minecraft physics will always drop it.
   */
  _fallsWithoutSupport (job) {
    if (!GRAVITY_BLOCKS.has(job.entry.name) && !job.entry.name.endsWith('_concrete_powder')) {
      return false
    }
    const lx = job.pos.x - this.site.origin.x
    const ly = job.pos.y - this.site.origin.y
    const lz = job.pos.z - this.site.origin.z
    if (ly <= 0) return false

    const below = this.schematic.entryAt(lx, ly - 1, lz)
    return !below || below.method === 'skip'
  }

  summary () {
    const ms = (this.stats.finishedAt || Date.now()) - (this.stats.startedAt || Date.now())
    return {
      ...this.stats,
      elapsedMs: ms,
      elapsed: humanTime(ms),
      origin: this.site.origin,
      bounds: this.site.bounds,
      schematic: this.schematic.name,
      size: this.schematic.size,
      bots: this.swarm.online.length
    }
  }
}

/** Blocks that fall when unsupported. `*_concrete_powder` is matched by suffix. */
const GRAVITY_BLOCKS = new Set([
  'sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel',
  'anvil', 'chipped_anvil', 'damaged_anvil', 'dragon_egg', 'scaffolding'
])

class BuildCancelled extends Error {
  constructor () {
    super('build cancelled')
    this.name = 'BuildCancelled'
  }
}

/**
 * Collapse a layer's jobs into runs of identical blocks along +X.
 *
 * Jobs arrive in the schematic's own order (z outer, x inner within a layer), so
 * a run is simply a stretch where the blockstate matches and x keeps
 * incrementing. One /fill replaces the whole run, which is the difference
 * between 20k commands and a few thousand.
 *
 * @param {Array<{pos:{x:number,y:number,z:number}, entry:object}>} jobs
 * @returns {Array<{entry:object, y:number, z:number, startX:number, endX:number, count:number}>}
 */
function buildRuns (jobs) {
  const runs = []
  let current = null

  for (const job of jobs) {
    const { x, y, z } = job.pos
    const sameBlock = current &&
      current.entry.stateId !== undefined &&
      job.entry.stateId === current.entry.stateId &&
      current.y === y &&
      current.z === z &&
      current.endX + 1 === x

    if (sameBlock) {
      current.endX = x
      current.count++
      continue
    }

    if (current) runs.push(current)
    current = { entry: job.entry, y, z, startX: x, endX: x, count: 1 }
  }

  if (current) runs.push(current)
  return runs
}

/** Split a list into `n` contiguous stripes. */
function stripe (items, n) {
  if (n <= 1) return [items]
  const out = []
  const per = Math.ceil(items.length / n)
  for (let i = 0; i < n; i++) out.push(items.slice(i * per, (i + 1) * per))
  return out
}

function humanTime (ms) {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

module.exports = { Builder, BuildCancelled, stripe, buildRuns, humanTime }
