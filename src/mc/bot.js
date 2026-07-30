'use strict'

const EventEmitter = require('events')
const mineflayer = require('mineflayer')
const { Vec3 } = require('vec3')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')

const { createLogger } = require('../logger')

/** Face vectors tried when looking for something to place a block against. */
const FACES = [
  new Vec3(0, -1, 0), // place on top of the block below (most common)
  new Vec3(0, 1, 0),
  new Vec3(-1, 0, 0),
  new Vec3(1, 0, 0),
  new Vec3(0, 0, -1),
  new Vec3(0, 0, 1)
]

/**
 * One Minecraft bot plus the building primitives the rest of the app needs.
 * Emits: 'spawn', 'end', 'error', 'command' ({ command, args, source, raw }).
 */
class BuilderBot extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.username
   * @param {number} opts.index
   * @param {object} opts.config full app config
   * @param {import('minecraft-data').IndexedData} opts.mcData
   */
  constructor ({ username, index, config, mcData }) {
    super()
    this.username = username
    this.index = index
    this.config = config
    this.mcData = mcData
    this.log = createLogger(username)

    /** @type {import('mineflayer').Bot|null} */
    this.bot = null
    this.spawned = false
    this.status = 'offline'
    this.stopping = false
    this.reconnectDelay = 5000

    this._commandQueue = Promise.resolve()
    this._lastCommandAt = 0
    this._creativeFlight = false
  }

  // -- lifecycle ---------------------------------------------------------

  connect () {
    if (this.bot) return
    const mc = this.config.minecraft

    const options = {
      host: mc.host,
      port: mc.port,
      version: mc.version,
      username: this.username,
      auth: mc.auth === 'microsoft' ? 'microsoft' : 'offline',
      hideErrors: true
    }
    if (mc.auth === 'microsoft') {
      options.username = mc.accounts[this.index] || this.username
      options.profilesFolder = require('path').join(require('../config').ROOT, '.minecraft-auth')
    }

    this.log.info(`connecting to ${mc.host}:${mc.port} (${mc.version})`)
    this.bot = mineflayer.createBot(options)
    this.bot.loadPlugin(pathfinder)
    this._wire()
  }

  _wire () {
    const bot = this.bot

    bot.once('spawn', () => {
      this.spawned = true
      this.status = 'idle'
      this.reconnectDelay = 5000

      const movements = new Movements(bot)
      movements.canDig = false // never chew through the build to reach a spot
      movements.allow1by1towers = true
      movements.allowSprinting = true
      bot.pathfinder.setMovements(movements)

      this.log.ok(`spawned at ${fmtVec(bot.entity.position)}`)
      this.emit('spawn')
    })

    bot.on('messagestr', (message, position, sender) => {
      this._maybeCommand(message, sender)
    })

    bot.on('kicked', (reason) => {
      this.log.warn('kicked:', typeof reason === 'string' ? reason : JSON.stringify(reason))
    })

    bot.on('error', (err) => {
      this.log.error(err.message || err)
      this.emit('error', err)
    })

    bot.on('end', (reason) => {
      this.spawned = false
      this.status = 'offline'
      this.bot = null
      this.emit('end', reason)
      if (this.stopping) return
      this.log.warn(`disconnected (${reason}), retrying in ${Math.round(this.reconnectDelay / 1000)}s`)
      setTimeout(() => {
        if (!this.stopping) this.connect()
      }, this.reconnectDelay)
      this.reconnectDelay = Math.min(this.reconnectDelay * 1.5, 60000)
    })
  }

  /** Detect `.command args` in chat and re-emit it. */
  _maybeCommand (message, sender) {
    // Typical vanilla chat renders as "<Player> .build"
    const match = /^(?:<([^>]+)>\s*|\[[^\]]+\]\s*)?(\.[a-z][\w-]*)((?:\s+\S+)*)\s*$/i.exec(message.trim())
    if (!match) return

    const speaker = match[1] || sender || null
    if (speaker && speaker === this.username) return // ignore our own echo

    const command = match[2].slice(1).toLowerCase()
    const args = (match[3] || '').trim().split(/\s+/).filter(Boolean)
    this.emit('command', { command, args, source: speaker, raw: message })
  }

  disconnect (reason = 'shutting down') {
    this.stopping = true
    if (this.bot) {
      try { this.bot.quit(reason) } catch { /* already gone */ }
    }
    this.bot = null
    this.spawned = false
    this.status = 'offline'
  }

  // -- commands ----------------------------------------------------------

  /**
   * Send a server command, serialised and rate limited per bot.
   * @param {string} command without the leading slash
   */
  command (command) {
    const delay = this.config.build.commandDelayMs
    const run = async () => {
      if (!this.bot || !this.spawned) throw new Error(`${this.username} is not connected`)
      const wait = Math.max(0, this._lastCommandAt + delay - Date.now())
      if (wait) await sleep(wait)
      this._lastCommandAt = Date.now()
      this.bot.chat(`/${command}`)
    }
    this._commandQueue = this._commandQueue.then(run, run)
    return this._commandQueue
  }

  /** Say something in public chat. */
  say (message) {
    if (!this.bot || !this.spawned) return Promise.resolve()
    const run = async () => {
      const wait = Math.max(0, this._lastCommandAt + this.config.build.commandDelayMs - Date.now())
      if (wait) await sleep(wait)
      this._lastCommandAt = Date.now()
      this.bot.chat(message.slice(0, 250))
    }
    this._commandQueue = this._commandQueue.then(run, run)
    return this._commandQueue
  }

  /**
   * Give this bot items.
   *
   * Vanilla drops whatever does not fit onto the ground, so the amount is capped
   * to the free inventory space unless the caller opts out.
   */
  give (item, count, { allowOverflow = false } = {}) {
    let amount = count
    if (!allowOverflow) {
      const stack = this._stackSize(item)
      const room = this.freeSlots() * stack + this._spaceInPartialStacks(item)
      amount = Math.max(0, Math.min(count, room))
      if (amount === 0) return Promise.resolve()
      if (amount < count) {
        this.log.debug(`capped give ${item} from ${count} to ${amount} (no inventory room)`)
      }
    }
    return this.command(`give ${this.username} ${withNamespace(item)} ${amount}`)
  }

  _stackSize (item) {
    const data = this.mcData.itemsByName[stripNamespace(item)]
    return (data && data.stackSize) || 64
  }

  /** Room left in stacks of `item` the bot already holds. */
  _spaceInPartialStacks (item) {
    const id = this._itemId(item)
    if (id === null || !this.bot) return 0
    const stack = this._stackSize(item)
    return this.bot.inventory.items()
      .filter((it) => it.type === id && it.count < stack)
      .reduce((sum, it) => sum + (stack - it.count), 0)
  }

  /** Empty the bot's inventory with /clear. */
  async clearInventory () {
    await this.command(`clear ${this.username}`)
    await this.waitFor(() => this.freeSlots() >= 36, 2000)
    return this.freeSlots()
  }

  /** Remove dropped item entities around a point, e.g. after a /give overflow. */
  async killDroppedItems (pos, radius = 12) {
    await this.command(
      `kill @e[type=item,x=${Math.floor(pos.x)},y=${Math.floor(pos.y)},z=${Math.floor(pos.z)},distance=..${radius}]`
    )
  }

  setBlock (pos, stateString) {
    return this.command(`setblock ${pos.x} ${pos.y} ${pos.z} ${stateString} replace`)
  }

  gamemode (mode) {
    return this.command(`gamemode ${mode} ${this.username}`)
  }

  teleport (pos) {
    return this.command(`tp ${this.username} ${pos.x} ${pos.y} ${pos.z}`)
  }

  /** Load chunks around a point so blockAt() returns real data. */
  async forceLoad (pos) {
    await this.command(`forceload add ${pos.x} ${pos.z}`)
  }

  // -- movement ----------------------------------------------------------

  /**
   * Whether this build may use creative flight.
   *
   * A survival build must never be switched to creative: that is what stops the
   * materials being consumed for real.
   */
  canFly () {
    return Boolean(this.config.build.fly) && this.config.build.placement !== 'survival'
  }

  /**
   * Find somewhere the bot can physically stand to place a block at `target`.
   *
   * Survival bots cannot hover, so they need solid ground within reach: a block
   * underfoot, and two free cells for the body. Positions closest to the target
   * are preferred, and the target's own cell is never chosen.
   *
   * @returns {Vec3|null}
   */
  findStandingSpot (target, reach = this.config.build.reach) {
    if (!this.bot) return null
    const t = new Vec3(target.x, target.y, target.z)
    const r = Math.max(1, Math.floor(reach))
    const candidates = []

    // Standing level with the target is best, then below it, then above.
    for (const dy of [0, -1, 1, -2, 2]) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
          if (dx === 0 && dz === 0 && dy === 0) continue
          const feet = t.offset(dx, dy, dz)
          if (feet.distanceTo(t) > reach + 1) continue
          candidates.push(feet)
        }
      }
    }

    candidates.sort((a, b) => a.distanceTo(t) - b.distanceTo(t))
    for (const feet of candidates) {
      if (this.canStandAt(feet)) return feet
    }
    return null
  }

  /** Is there solid ground and room for the body at `feet`? */
  canStandAt (feet) {
    if (!this.bot) return false
    const below = this.bot.blockAt(feet.offset(0, -1, 0))
    const at = this.bot.blockAt(feet)
    const head = this.bot.blockAt(feet.offset(0, 1, 0))
    if (!below || below.boundingBox !== 'block') return false
    if (!at || !head) return false
    return at.boundingBox === 'empty' && head.boundingBox === 'empty'
  }

  /** Put the bot in creative and start flying, if configured to fly. */
  async enableFlight () {
    if (!this.canFly()) return false
    if (this._creativeFlight && this.bot.game.gameMode === 'creative') return true

    await this.setGamemode('creative')
    try {
      this.bot.creative.startFlying()
      this._creativeFlight = true
      return true
    } catch (err) {
      this.log.warn(`could not start flying: ${err.message}`)
      return false
    }
  }

  /**
   * Check whether the server grants this bot operator rights.
   *
   * Everything this project does relies on /give, /setblock, /fill and /tp, all
   * of which need permission level 2. An unopped bot is told
   * "Unknown or incomplete command" because the command is hidden from it, so a
   * harmless read-only command is enough to detect the situation.
   *
   * @returns {Promise<boolean>}
   */
  async checkOp (timeout = 3000) {
    if (!this.bot || !this.spawned) return false

    let opped = null
    const onMessage = (message) => {
      if (/unknown or incomplete command/i.test(message)) opped = false
      else if (/following entity data|has the following/i.test(message)) opped = true
    }

    this.bot.on('messagestr', onMessage)
    try {
      await this.command(`data get entity ${this.username} Pos`)
      await this.waitFor(() => opped !== null, timeout)
    } finally {
      this.bot.removeListener('messagestr', onMessage)
    }

    // No reply at all: assume opped rather than blocking the user, since some
    // servers suppress command feedback entirely (gamerule sendCommandFeedback).
    this.isOp = opped !== false
    return this.isOp
  }

  /** Change gamemode and wait until the client agrees. */
  async setGamemode (mode) {
    if (!this.bot) return false
    if (this.bot.game.gameMode === mode) return true
    await this.gamemode(mode)
    const ok = await this.waitFor(() => this.bot && this.bot.game.gameMode === mode, 3000)
    if (mode !== 'creative') this._creativeFlight = false
    return ok
  }

  /**
   * Run `fn` with the bot in survival mode, then restore the previous mode.
   *
   * Container transfers (chest deposit/withdraw) go through normal window
   * clicks, which the server handles differently in creative mode, so anything
   * touching a chest has to drop back to survival first.
   */
  async inSurvival (fn) {
    const previous = this.bot ? this.bot.game.gameMode : 'survival'
    if (previous === 'survival') return fn()

    await this.setGamemode('survival')
    try {
      return await fn()
    } finally {
      if (previous === 'creative') {
        await this.setGamemode('creative')
        try { this.bot.creative.startFlying(); this._creativeFlight = true } catch { /* not fatal */ }
      } else if (previous) {
        await this.setGamemode(previous)
      }
    }
  }

  /**
   * Get within `range` blocks of `target`.
   * Flies when flight is enabled, otherwise walks with the pathfinder.
   * Never throws: returns whether it actually made it.
   */
  async travelTo (target, range = 3) {
    if (!this.bot || !this.spawned) return false
    const dest = new Vec3(target.x, target.y, target.z)

    if (this.distanceTo(dest) <= range) return true

    const movement = this.config.build.movement || 'teleport'

    if (movement === 'walk') {
      try {
        await this.bot.pathfinder.goto(new goals.GoalNear(dest.x, dest.y, dest.z, range))
        return true
      } catch (err) {
        this.log.debug(`walk to ${fmtVec(dest)} failed: ${err.message}`)
        return this.distanceTo(dest) <= range
      }
    }

    if (movement === 'fly' && this.canFly()) {
      if (await this.enableFlight()) {
        // Hover slightly above so the bot does not sit inside the block it is
        // about to place. creative.flyTo() never resolves when it cannot
        // converge, so it must always be raced against a timeout.
        try {
          await withTimeout(
            this.bot.creative.flyTo(dest.offset(0.5, 1.6, 0.5)),
            this.config.build.flyTimeoutMs,
            'flyTo'
          )
          if (this.distanceTo(dest) <= Math.max(range, 5)) return true
        } catch (err) {
          this.log.debug(`flyTo ${fmtVec(dest)}: ${err.message}`)
        }
      }
      // Fall through to teleporting.
    }

    if (this.canFly()) {
      // Teleport: instant, deterministic, and immune to the convergence failures
      // that make flight stall. This is the default for a reason.
      await this.hop(dest)
      return this.distanceTo(dest) <= Math.max(range, 5)
    }

    // Survival: there is no hovering, so stand on something near the target.
    const spot = this.findStandingSpot(dest, Math.max(range, this.config.build.reach))
    if (!spot) {
      this.log.debug(`nowhere to stand near ${fmtVec(dest)}`)
      return false
    }

    await this.teleport({ x: round2(spot.x + 0.5), y: spot.y, z: round2(spot.z + 0.5) })
    await this.waitTicks(4)
    return this.distanceTo(dest) <= this.config.build.reach + 1
  }

  /**
   * Teleport to a hover position just above `dest` and keep flying.
   *
   * @param {object} dest
   * @param {object} [opts]
   * @param {boolean} [opts.settle] wait for the move to land. Needed before
   *   reading or placing blocks; skip it when the teleport is only cosmetic.
   */
  async hop (dest, { settle = true } = {}) {
    await this.teleport({
      x: round2(dest.x + 0.5),
      y: round2(dest.y + 1.6),
      z: round2(dest.z + 0.5)
    })
    if (!settle) return
    await this.waitTicks(3)
    // A teleport can drop the flying flag, which would make the bot fall.
    if (this.canFly() && this.bot && this.bot.game.gameMode === 'creative') {
      try { this.bot.creative.startFlying() } catch { /* not fatal */ }
    }
  }

  distanceTo (pos) {
    if (!this.bot || !this.bot.entity) return Infinity
    return this.bot.entity.position.distanceTo(new Vec3(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5))
  }

  get position () {
    return this.bot && this.bot.entity ? this.bot.entity.position : null
  }

  waitTicks (n) {
    if (!this.bot) return sleep(n * 50)
    return this.bot.waitForTicks(n)
  }

  // -- inventory ---------------------------------------------------------

  /**
   * Free slots in the main inventory (36 slots, hotbar included).
   * A bot cannot carry more distinct materials than it has slots, which matters
   * for schematics with large palettes.
   */
  freeSlots () {
    if (!this.bot) return 0
    return Math.max(0, 36 - this.bot.inventory.items().length)
  }

  /** How many of `itemName` the bot is carrying. */
  countItem (itemName) {
    if (!this.bot) return 0
    const id = this._itemId(itemName)
    if (id === null) return 0
    return this.bot.inventory.items()
      .filter((it) => it.type === id)
      .reduce((sum, it) => sum + it.count, 0)
  }

  _itemId (itemName) {
    const bare = stripNamespace(itemName)
    const item = this.mcData.itemsByName[bare]
    return item ? item.id : null
  }

  /** Hold `itemName`, fetching it with /give if the bot has none. */
  async equipItem (itemName) {
    const id = this._itemId(itemName)
    if (id === null) return false

    if (this.countItem(itemName) === 0) {
      await this.give(itemName, this.config.build.givePerStack)
      const arrived = await this.waitFor(() => this.countItem(itemName) > 0, 3000)
      if (!arrived) return false
    }

    const held = this.bot.heldItem
    if (held && held.type === id) return true

    try {
      await this.bot.equip(id, 'hand')
      return true
    } catch (err) {
      this.log.debug(`equip ${itemName} failed: ${err.message}`)
      return false
    }
  }

  // -- world edits -------------------------------------------------------

  blockAt (pos) {
    if (!this.bot) return null
    return this.bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)))
  }

  /**
   * Break the block at `pos`. Uses /setblock air when digging is not viable,
   * which is both faster and immune to unbreakable blocks.
   * @returns {Promise<boolean>}
   */
  async breakBlockAt (pos, { preferCommand = false } = {}) {
    const block = this.blockAt(pos)
    if (!block || block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') return true

    if (preferCommand || !block.diggable || this.config.build.placement === 'command') {
      await this.setBlock(pos, 'minecraft:air')
      return this.waitFor(() => isAir(this.blockAt(pos)), 1500)
    }

    if (this.distanceTo(pos) > this.config.build.reach) {
      await this.travelTo(pos, this.config.build.reach - 1)
    }

    try {
      await this.bot.dig(block, 'ignore')
      return true
    } catch (err) {
      this.log.debug(`dig ${fmtVec(pos)} failed: ${err.message}, using setblock`)
      await this.setBlock(pos, 'minecraft:air')
      return this.waitFor(() => isAir(this.blockAt(pos)), 1500)
    }
  }

  /**
   * Materialise one schematic block.
   *
   * @param {{x:number,y:number,z:number}} pos absolute world position
   * @param {import('../schematic/parse').PaletteEntry} entry
   * @returns {Promise<'placed'|'command'|'already'|'failed'>}
   */
  async buildBlockAt (pos, entry, { preferCommand = false } = {}) {
    const mode = this.config.build.placement
    const target = this.blockAt(pos)

    if (target && entry.stateId !== undefined && target.stateId === entry.stateId) {
      return 'already'
    }

    if (preferCommand || mode === 'command' || entry.method === 'command' || !entry.item) {
      const ok = await this._commandPlace(pos, entry)
      return ok ? 'command' : 'failed'
    }

    // Something is already there and it is wrong: clear it first.
    if (target && !isAir(target) && !isReplaceable(target)) {
      await this.breakBlockAt(pos, { preferCommand: true })
    }

    const placed = await this._physicalPlace(pos, entry)

    if (placed) {
      const now = this.blockAt(pos)
      const exact = now && entry.stateId !== undefined && now.stateId === entry.stateId
      if (exact) return 'placed'

      if (mode === 'hybrid') {
        // Right block, wrong rotation/shape: correct it without a second item.
        const ok = await this._commandPlace(pos, entry)
        return ok ? 'placed' : 'failed'
      }
      return 'placed'
    }

    if (mode === 'hybrid') {
      const ok = await this._commandPlace(pos, entry)
      return ok ? 'command' : 'failed'
    }
    return 'failed'
  }

  async _commandPlace (pos, entry) {
    await this.setBlock(pos, entry.state)
    return this.waitFor(() => {
      const b = this.blockAt(pos)
      return Boolean(b && b.name === entry.name)
    }, 1500)
  }

  /**
   * Try to place the block for real, against a neighbouring solid face.
   *
   * Only faces that actually have something to build against are attempted, and
   * each attempt is time boxed: mineflayer's placeBlock waits several seconds
   * for a block update before throwing, so trying every face blindly costs tens
   * of seconds per block.
   */
  async _physicalPlace (pos, entry) {
    if (!(await this.equipItem(entry.item))) return false

    const at = new Vec3(pos.x, pos.y, pos.z)

    // Collect only viable reference blocks, closest-to-useful first.
    const candidates = []
    for (const face of FACES) {
      const ref = this.bot.blockAt(at.plus(face))
      if (!ref || isAir(ref) || ref.boundingBox !== 'block') continue
      candidates.push({ face, ref })
    }
    if (!candidates.length) return false

    if (this.distanceTo(pos) > this.config.build.reach) {
      const arrived = await this.travelTo(pos, Math.max(1, this.config.build.reach - 1))
      if (!arrived) return false
    }

    const attempts = candidates.slice(0, Math.max(1, this.config.build.placeAttempts))
    for (const { face, ref } of attempts) {
      try {
        await withTimeout(this.bot.lookAt(at.offset(0.5, 0.5, 0.5), true), 1500, 'lookAt')
        // faceVector points from the reference block toward the new block
        await withTimeout(
          this.bot.placeBlock(ref, face.scaled(-1)),
          this.config.build.placeTimeoutMs,
          'placeBlock'
        )
        const now = this.blockAt(pos)
        if (now && now.name === entry.name) return true
      } catch (err) {
        this.log.debug(`place ${entry.name} at ${fmtVec(pos)} via ${fmtVec(face)}: ${err.message}`)
      }
    }
    return false
  }

  // -- containers --------------------------------------------------------

  /**
   * Move items from the bot's inventory into a chest.
   * @returns {Promise<number>} how many were actually stored
   */
  async depositTo (chestPos, itemName, count) {
    const id = this._itemId(itemName)
    if (id === null) return 0

    // Window transfers only behave in survival mode.
    return this.inSurvival(async () => {
      const chest = await this._openChest(chestPos)
      if (!chest) return 0

      const before = this.countItem(itemName)
      const wanted = Math.min(count, before)
      if (wanted <= 0) {
        chest.close()
        return 0
      }

      const chestBefore = countInContainer(chest, id)

      try {
        await withTimeout(chest.deposit(id, null, wanted), 8000, 'deposit')
      } catch (err) {
        this.log.warn(`deposit ${wanted} ${itemName} failed: ${err.message}`)
      }

      // The inventory and container windows update a tick or two after the
      // transfer resolves, so wait for the change before measuring it.
      await this.waitFor(
        () => countInContainer(chest, id) > chestBefore || this.countItem(itemName) < before,
        1500
      )

      // The container is authoritative; the inventory delta is only a fallback.
      let moved = countInContainer(chest, id) - chestBefore
      if (moved <= 0) moved = before - this.countItem(itemName)

      chest.close()
      await this.waitTicks(2)
      return Math.max(0, moved)
    })
  }

  /**
   * Pull items out of a chest into the bot's inventory.
   * @returns {Promise<number>} how many were actually taken
   */
  async withdrawFrom (chestPos, itemName, count) {
    const id = this._itemId(itemName)
    if (id === null) return 0

    return this.inSurvival(async () => {
      const chest = await this._openChest(chestPos)
      if (!chest) return 0

      const available = chest.containerItems()
        .filter((it) => it.type === id)
        .reduce((sum, it) => sum + it.count, 0)

      const before = this.countItem(itemName)
      if (available > 0) {
        try {
          await withTimeout(chest.withdraw(id, null, Math.min(count, available)), 8000, 'withdraw')
        } catch (err) {
          this.log.warn(`withdraw ${itemName} failed: ${err.message}`)
        }
        // Same deal as deposit: let the window updates land before measuring.
        await this.waitFor(() => this.countItem(itemName) > before, 1500)
      }
      chest.close()
      await this.waitTicks(2)
      return Math.max(0, this.countItem(itemName) - before)
    })
  }

  async _openChest (chestPos) {
    const pos = new Vec3(chestPos.x, chestPos.y, chestPos.z)

    if (this.distanceTo(pos) > 3) {
      await this.travelTo(pos, 2)
    }

    // The block update for a freshly placed chest may still be in flight.
    let block = this.bot.blockAt(pos)
    if (!block || !block.name.includes('chest')) {
      await this.waitFor(() => {
        const b = this.bot.blockAt(pos)
        return Boolean(b && b.name.includes('chest'))
      }, 2000)
      block = this.bot.blockAt(pos)
    }

    if (!block || !block.name.includes('chest')) {
      this.log.warn(`no chest at ${fmtVec(pos)} (found ${block ? block.name : 'unloaded chunk'})`)
      return null
    }

    // Standing too far away makes the server reject the open.
    if (this.distanceTo(pos) > 4) {
      await this.teleport({ x: pos.x + 0.5, y: pos.y, z: pos.z + 1.5 })
      await this.waitTicks(6)
    }

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await withTimeout(this.bot.openContainer(block), 6000, 'openContainer')
      } catch (err) {
        this.log.warn(`open chest at ${fmtVec(pos)} attempt ${attempt}: ${err.message}`)
        await this.waitTicks(10)
      }
    }
    return null
  }

  // -- helpers -----------------------------------------------------------

  /** Poll `predicate` until it is true or `timeout` elapses. */
  async waitFor (predicate, timeout = 2000, interval = 50) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        if (predicate()) return true
      } catch { /* keep polling */ }
      await sleep(interval)
    }
    try {
      return Boolean(predicate())
    } catch {
      return false
    }
  }
}

function isAir (block) {
  return !block || block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air'
}

/** How many of `itemId` are sitting in an open container's own slots. */
function countInContainer (chest, itemId) {
  try {
    return chest.containerItems()
      .filter((it) => it.type === itemId)
      .reduce((sum, it) => sum + it.count, 0)
  } catch {
    return 0
  }
}

/** Blocks the game lets you build straight through. */
function isReplaceable (block) {
  if (!block) return true
  return ['water', 'lava', 'short_grass', 'grass', 'tall_grass', 'fern', 'large_fern',
    'snow', 'seagrass', 'light', 'structure_void'].includes(block.name)
}

function withNamespace (name) {
  return name.includes(':') ? name : `minecraft:${name}`
}

function stripNamespace (name) {
  const i = name.indexOf(':')
  return i === -1 ? name : name.slice(i + 1)
}

function fmtVec (v) {
  return `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`
}

function round2 (n) {
  return Math.round(n * 100) / 100
}

function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Race a promise against a timer.
 *
 * Several mineflayer calls (notably creative.flyTo) simply never settle when
 * they cannot do what was asked, so anything that can block the build loop is
 * wrapped in this.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label used in the timeout message
 * @returns {Promise<T>}
 */
function withTimeout (promise, ms, label = 'operation') {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

module.exports = { BuilderBot, isAir, isReplaceable, sleep, withTimeout, fmtVec }
