'use strict'

const { Vec3 } = require('vec3')

const { isAir, isReplaceable, sleep } = require('./bot')
const { createLogger } = require('../logger')

/** Vanilla refuses /fill for volumes above this. */
const FILL_LIMIT = 32768
/** /forceload accepts at most this many chunks per command. */
const FORCELOAD_CHUNK_LIMIT = 256

/**
 * The physical build site: where the schematic lands, what is currently in the
 * way, and how to get rid of it.
 */
class Site {
  /**
   * @param {object} opts
   * @param {import('./swarm').Swarm} opts.swarm
   * @param {import('../schematic/parse').Schematic} opts.schematic
   * @param {{x:number,y:number,z:number}} opts.origin lowest-corner block position
   * @param {object} opts.config
   */
  constructor ({ swarm, schematic, origin, config }) {
    this.swarm = swarm
    this.schematic = schematic
    this.config = config
    this.log = createLogger('site')

    this.origin = { x: Math.floor(origin.x), y: Math.floor(origin.y), z: Math.floor(origin.z) }
    this.bounds = computeBounds(schematic, this.origin)
    this._forceLoaded = []
  }

  /** Absolute world position of schematic cell (x,y,z). */
  worldPos (x, y, z) {
    return { x: this.origin.x + x, y: this.origin.y + y, z: this.origin.z + z }
  }

  /** The box that must be free of obstructions, including margin and headroom. */
  clearanceBox () {
    const m = Math.max(0, this.config.build.clearMargin)
    const head = Math.max(0, this.config.build.headroom)
    return {
      min: { x: this.bounds.min.x - m, y: this.bounds.min.y, z: this.bounds.min.z - m },
      max: { x: this.bounds.max.x + m, y: this.bounds.max.y + head, z: this.bounds.max.z + m }
    }
  }

  // -- chunk loading -----------------------------------------------------

  /**
   * Keep the site's chunks loaded server-side. Bots still only receive chunks
   * within view distance, so scanning also moves a bot around.
   */
  async forceLoad () {
    const bot = this.swarm.leader
    if (!bot) return

    const box = this.clearanceBox()
    const c1 = { x: box.min.x >> 4, z: box.min.z >> 4 }
    const c2 = { x: box.max.x >> 4, z: box.max.z >> 4 }

    // Split into <=256-chunk rectangles.
    const side = Math.floor(Math.sqrt(FORCELOAD_CHUNK_LIMIT)) // 16 chunks
    for (let cx = c1.x; cx <= c2.x; cx += side) {
      for (let cz = c1.z; cz <= c2.z; cz += side) {
        const ex = Math.min(cx + side - 1, c2.x)
        const ez = Math.min(cz + side - 1, c2.z)
        await bot.command(`forceload add ${cx << 4} ${cz << 4} ${(ex << 4) + 15} ${(ez << 4) + 15}`)
        this._forceLoaded.push({ cx, cz, ex, ez })
      }
    }
    this.log.debug(`forceloaded ${this._forceLoaded.length} region(s)`)
  }

  async releaseForceLoad () {
    const bot = this.swarm.leader
    if (!bot) return
    for (const r of this._forceLoaded) {
      await bot.command(`forceload remove ${r.cx << 4} ${r.cz << 4} ${(r.ex << 4) + 15} ${(r.ez << 4) + 15}`)
    }
    this._forceLoaded = []
  }

  /**
   * Make sure a bot can actually read blocks around `pos`, teleporting it there
   * if the chunk has not been sent yet.
   */
  async ensureLoaded (bot, pos) {
    if (bot.blockAt(pos)) return true
    await bot.teleport({ x: pos.x + 0.5, y: Math.max(pos.y + 2, this.bounds.max.y + 4), z: pos.z + 0.5 })
    return bot.waitFor(() => Boolean(bot.blockAt(pos)), 8000, 100)
  }

  // -- scanning ----------------------------------------------------------

  /**
   * Walk the clearance box and record everything that is in the way.
   *
   * A block is an obstruction when it is solid and either sits where the
   * schematic wants air, or differs from what the schematic wants there.
   *
   * @param {(done:number,total:number)=>void} [onProgress]
   * @returns {Promise<{
   *   obstructions: Array<{x:number,y:number,z:number,name:string}>,
   *   counts: Map<string,number>,
   *   scanned: number,
   *   unreadable: number,
   *   groundY: number|null
   * }>}
   */
  async scan (onProgress) {
    const bot = this.swarm.leader
    if (!bot) throw new Error('no bot online to scan with')

    const box = this.clearanceBox()
    const obstructions = []
    const counts = new Map()
    let scanned = 0
    let unreadable = 0
    const heights = []

    const total = volumeOf(box)
    this.log.info(`scanning ${describeBox(box)} (${total} blocks)`)

    // Sweep in 24x24 columns so one teleport covers each tile.
    const TILE = 24
    for (let tx = box.min.x; tx <= box.max.x; tx += TILE) {
      for (let tz = box.min.z; tz <= box.max.z; tz += TILE) {
        const exX = Math.min(tx + TILE - 1, box.max.x)
        const exZ = Math.min(tz + TILE - 1, box.max.z)

        const centre = {
          x: Math.floor((tx + exX) / 2),
          y: this.bounds.min.y,
          z: Math.floor((tz + exZ) / 2)
        }
        await this.ensureLoaded(bot, centre)

        for (let x = tx; x <= exX; x++) {
          for (let z = tz; z <= exZ; z++) {
            let topSolid = null
            for (let y = box.min.y; y <= box.max.y; y++) {
              scanned++
              const world = bot.blockAt({ x, y, z })
              if (!world) { unreadable++; continue }
              if (isAir(world)) continue
              if (world.name === 'bedrock') continue

              if (topSolid === null) topSolid = y

              const wanted = this._wantedAt(x, y, z)
              const conflicts = wanted === null
                ? !isReplaceable(world) // outside the schematic: only solids matter
                : wanted.stateId !== world.stateId

              if (conflicts) {
                obstructions.push({ x, y, z, name: world.name })
                counts.set(world.name, (counts.get(world.name) || 0) + 1)
              }
            }
            if (topSolid !== null) heights.push(topSolid)
          }
        }
        if (onProgress) onProgress(scanned, total)
      }
    }

    const groundY = heights.length
      ? heights.slice().sort((a, b) => a - b)[Math.floor(heights.length / 2)]
      : null

    this.log.info(`scan done: ${obstructions.length} obstruction(s), ${unreadable} unreadable`)
    return { obstructions, counts, scanned, unreadable, groundY }
  }

  /**
   * What the schematic wants at an absolute position, or null when the position
   * is outside the schematic footprint.
   */
  _wantedAt (x, y, z) {
    const lx = x - this.origin.x
    const ly = y - this.origin.y
    const lz = z - this.origin.z
    const s = this.schematic
    if (lx < 0 || ly < 0 || lz < 0 || lx >= s.width || ly >= s.height || lz >= s.length) return null
    return s.entryAt(lx, ly, lz)
  }

  // -- clearing ----------------------------------------------------------

  /**
   * Remove everything in the way.
   *
   * 'fill' issues /fill air over the clearance box in legal-sized chunks, which
   * is one command per 32k blocks. 'dig' makes the bots physically mine the
   * obstructions found by scan().
   *
   * @param {object} opts
   * @param {Array} [opts.obstructions] required for the 'dig' method
   * @param {(done:number,total:number)=>void} [opts.onProgress]
   * @returns {Promise<number>} blocks cleared
   */
  async clear ({ obstructions, onProgress } = {}) {
    const method = this.config.build.clearMethod === 'dig' ? 'dig' : 'fill'
    return method === 'dig'
      ? this._clearByDigging(obstructions || [], onProgress)
      : this._clearByFilling(onProgress)
  }

  async _clearByFilling (onProgress) {
    const bot = this.swarm.leader
    if (!bot) throw new Error('no bot online to clear with')

    const box = this.clearanceBox()
    const slabs = splitBox(box, FILL_LIMIT)
    this.log.info(`clearing ${describeBox(box)} with ${slabs.length} fill command(s)`)

    let done = 0
    for (const slab of slabs) {
      await bot.command(
        `fill ${slab.min.x} ${slab.min.y} ${slab.min.z} ${slab.max.x} ${slab.max.y} ${slab.max.z} minecraft:air replace`
      )
      done += volumeOf(slab)
      if (onProgress) onProgress(done, volumeOf(box))
      await sleep(30)
    }

    // Water and lava flow back in from the sides, so cap the shell afterwards.
    await sleep(200)
    return done
  }

  async _clearByDigging (obstructions, onProgress) {
    const bots = this.swarm.online
    if (!bots.length) throw new Error('no bots online to clear with')

    // Mine top-down so nothing collapses onto a bot.
    const queue = obstructions.slice().sort((a, b) => b.y - a.y)
    const total = queue.length
    let done = 0

    const shares = splitEvenly(queue, bots.length)
    await Promise.all(bots.map(async (bot, i) => {
      for (const target of shares[i]) {
        await bot.breakBlockAt(target)
        done++
        if (onProgress && done % 25 === 0) onProgress(done, total)
        await sleep(this.config.build.blockDelayMs)
      }
    }))

    if (onProgress) onProgress(done, total)
    return done
  }
}

/** Absolute bounds of the schematic once placed at `origin`. */
function computeBounds (schematic, origin) {
  return {
    min: { x: origin.x, y: origin.y, z: origin.z },
    max: {
      x: origin.x + schematic.width - 1,
      y: origin.y + schematic.height - 1,
      z: origin.z + schematic.length - 1
    },
    size: { x: schematic.width, y: schematic.height, z: schematic.length }
  }
}

function volumeOf (box) {
  return (box.max.x - box.min.x + 1) * (box.max.y - box.min.y + 1) * (box.max.z - box.min.z + 1)
}

function describeBox (box) {
  return `${box.min.x},${box.min.y},${box.min.z} to ${box.max.x},${box.max.y},${box.max.z}`
}

/**
 * Cut a box into pieces of at most `limit` blocks, slicing on Y then Z then X.
 * @returns {Array<{min:object,max:object}>}
 */
function splitBox (box, limit) {
  const out = []
  const spanX = box.max.x - box.min.x + 1
  const spanZ = box.max.z - box.min.z + 1

  // How many Y layers fit in one command?
  const perLayer = spanX * spanZ
  if (perLayer <= limit) {
    const layersPerSlab = Math.max(1, Math.floor(limit / perLayer))
    for (let y = box.min.y; y <= box.max.y; y += layersPerSlab) {
      out.push({
        min: { x: box.min.x, y, z: box.min.z },
        max: { x: box.max.x, y: Math.min(y + layersPerSlab - 1, box.max.y), z: box.max.z }
      })
    }
    return out
  }

  // A single layer is already too big: split it into strips as well.
  const rowsPerStrip = Math.max(1, Math.floor(limit / spanX))
  for (let y = box.min.y; y <= box.max.y; y++) {
    for (let z = box.min.z; z <= box.max.z; z += rowsPerStrip) {
      out.push({
        min: { x: box.min.x, y, z },
        max: { x: box.max.x, y, z: Math.min(z + rowsPerStrip - 1, box.max.z) }
      })
    }
  }
  return out
}

/** Deal `items` into `n` roughly equal buckets. */
function splitEvenly (items, n) {
  const buckets = Array.from({ length: n }, () => [])
  items.forEach((item, i) => buckets[i % n].push(item))
  return buckets
}

module.exports = { Site, computeBounds, splitBox, splitEvenly, volumeOf, describeBox, Vec3 }
