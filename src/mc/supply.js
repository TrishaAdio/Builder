'use strict'

const { sleep } = require('./bot')
const { createLogger } = require('../logger')

const CHEST_SLOTS = 27
/** Leave a few free slots so /give never overflows onto the floor. */
const CARRY_SLOTS = 27

/**
 * Builds and stocks the material depot: a bank of chests next to the site,
 * filled with /give, that the bots draw from while building.
 */
class Supply {
  /**
   * @param {object} opts
   * @param {import('./swarm').Swarm} opts.swarm
   * @param {import('./site').Site} opts.site
   * @param {import('minecraft-data').IndexedData} opts.mcData
   * @param {object} opts.config
   */
  constructor ({ swarm, site, mcData, config }) {
    this.swarm = swarm
    this.site = site
    this.mcData = mcData
    this.config = config
    this.log = createLogger('supply')

    /** @type {Array<{pos:{x:number,y:number,z:number}, items:Map<string,number>, slotsUsed:number}>} */
    this.chests = []
    /** @type {Map<string, Array<number>>} item name -> indexes into this.chests */
    this.index = new Map()
    /** @type {Map<string, number>} */
    this.required = new Map()
    /** `bot|item` pairs already proven unobtainable, so we stop retrying them. */
    this._unavailable = new Set()
  }

  /** Distinct materials this schematic needs. */
  materialCount () {
    return this.site.schematic.materials().size
  }

  stackSize (itemName) {
    const item = this.mcData.itemsByName[itemName]
    return (item && item.stackSize) || 64
  }

  /**
   * Work out the shopping list and where the chests go.
   * @returns {{materials: Array<{item:string,count:number,stacks:number}>, chestCount: number}}
   */
  plan () {
    this.required = this.site.schematic.materials()

    const materials = [...this.required.entries()].map(([item, count]) => ({
      item,
      count,
      stacks: Math.ceil(count / this.stackSize(item))
    }))

    // Every material starts on a fresh slot boundary, so sum whole slots.
    const slotsNeeded = materials.reduce((sum, m) => sum + m.stacks, 0)
    const chestCount = Math.max(1, Math.ceil(slotsNeeded / CHEST_SLOTS))

    this.chests = this._layout(chestCount).map((pos) => ({
      pos,
      items: new Map(),
      slotsUsed: 0
    }))

    return { materials, chestCount: this.chests.length }
  }

  /**
   * Chest positions: rows running along X, just outside the cleared area on the
   * low-Z side, so site clearing never touches them.
   */
  _layout (count) {
    const { bounds } = this.site
    const margin = Math.max(0, this.config.build.clearMargin)
    const width = Math.max(1, bounds.size.x)

    const positions = []
    let row = 0
    while (positions.length < count) {
      const z = bounds.min.z - margin - 2 - row
      for (let i = 0; i < width && positions.length < count; i++) {
        positions.push({ x: bounds.min.x + i, y: bounds.min.y, z })
      }
      row++
      if (row > 64) break // absurd build, stop growing the depot
    }
    return positions
  }

  /**
   * Place the chests in the world. The bot physically places them unless we are
   * in pure command mode.
   * @param {(done:number,total:number)=>void} [onProgress]
   */
  async placeChests (onProgress) {
    const bot = this.swarm.leader
    if (!bot) throw new Error('no bot online to place chests')

    const total = this.chests.length
    this.log.info(`placing ${total} chest(s)`)

    if (this.config.build.placement !== 'command') {
      await bot.give('chest', Math.min(total, 64))
      await bot.waitTicks(5)
    }

    for (let i = 0; i < total; i++) {
      const { pos } = this.chests[i]

      // Clear the spot and give the chest something to stand on.
      await bot.setBlock(pos, 'minecraft:air')
      await bot.setBlock({ x: pos.x, y: pos.y - 1, z: pos.z }, 'minecraft:stone')
      // A chest cannot be opened with a solid block directly above it, so keep
      // the space above clear. Terrain sitting on a chest silently breaks every
      // deposit into it.
      await bot.setBlock({ x: pos.x, y: pos.y + 1, z: pos.z }, 'minecraft:air')

      let placed = false
      if (this.config.build.placement !== 'command') {
        await bot.travelTo(pos, 3)
        placed = await bot._physicalPlace(pos, {
          name: 'chest',
          item: 'chest',
          state: 'minecraft:chest',
          method: 'place'
        })
      }
      if (!placed) {
        await bot.setBlock(pos, 'minecraft:chest')
        await bot.waitFor(() => {
          const b = bot.blockAt(pos)
          return Boolean(b && b.name === 'chest')
        }, 1500)
      }

      if (onProgress) onProgress(i + 1, total)
    }
  }

  /**
   * Fill the chest bank: /give a batch to a bot, walk it to the chest, deposit,
   * repeat until the whole shopping list is stored.
   *
   * @param {Array<{item:string,count:number,stacks:number}>} materials
   * @param {(state:{item:string,stored:number,count:number,done:number,total:number})=>void} [onProgress]
   */
  async stock (materials, onProgress) {
    const bot = this.swarm.leader
    if (!bot) throw new Error('no bot online to stock chests')

    // Hold survival mode across the whole phase rather than flipping per chest:
    // container transfers need it, and switching costs a round trip each time.
    return bot.inSurvival(() => this._stockLoop(bot, materials, onProgress))
  }

  async _stockLoop (bot, materials, onProgress) {
    const totalItems = materials.reduce((sum, m) => sum + m.count, 0)
    let doneItems = 0

    // Start from an empty inventory: leftovers from a previous build would eat
    // the slots that /give needs.
    await bot.clearInventory()

    for (const material of materials) {
      const stack = this.stackSize(material.item)
      let remaining = material.count
      let stored = 0
      let guard = 0

      while (remaining > 0 && guard++ < 500) {
        const chestIdx = this._chestWithRoom()
        if (chestIdx === -1) {
          this.log.warn(`chest bank is full, ${remaining} x ${material.item} left unstored`)
          break
        }
        const chest = this.chests[chestIdx]
        const chestFree = CHEST_SLOTS - chest.slotsUsed

        // Critical: /give drops the overflow on the ground when the bot has no
        // room, so a trip can never be bigger than the bot's own free slots.
        let botFree = bot.freeSlots()
        if (botFree === 0) {
          await bot.clearInventory()
          botFree = bot.freeSlots()
          if (botFree === 0) {
            this.log.warn(`${bot.username} inventory will not clear, stopping stock of ${material.item}`)
            break
          }
        }

        const slotsThisTrip = Math.min(chestFree, botFree, CARRY_SLOTS, Math.ceil(remaining / stack))
        const amount = Math.min(remaining, slotsThisTrip * stack)
        if (amount <= 0) break

        await bot.give(material.item, amount)
        const got = await bot.waitFor(() => bot.countItem(material.item) >= amount, 4000)
        const carrying = bot.countItem(material.item)
        if (!got && carrying === 0) {
          this.log.warn(`/give ${material.item} produced nothing, skipping`)
          break
        }

        const moved = await bot.depositTo(chest.pos, material.item, carrying)
        if (moved <= 0) {
          // This chest is unusable (blocked, or the open was refused). Retire it
          // and carry on with another rather than abandoning the material.
          chest.blocked = true
          this.log.warn(
            `chest ${chestIdx} at ${chest.pos.x},${chest.pos.y},${chest.pos.z} would not accept ${material.item}, trying another`
          )
          continue
        }

        chest.items.set(material.item, (chest.items.get(material.item) || 0) + moved)
        chest.slotsUsed += Math.ceil(moved / stack)
        this._register(material.item, chestIdx)

        remaining -= moved
        stored += moved
        doneItems += moved

        if (onProgress) {
          onProgress({ item: material.item, stored, count: material.count, done: doneItems, total: totalItems })
        }
        await sleep(20)
      }

      // Push any remainder into whatever chest still has room, then make sure the
      // bot is empty again before the next material.
      let leftover = bot.countItem(material.item)
      while (leftover > 0) {
        const idx = this._chestWithRoom()
        if (idx === -1) break
        const moved = await bot.depositTo(this.chests[idx].pos, material.item, leftover)
        if (moved <= 0) break
        const chest = this.chests[idx]
        chest.items.set(material.item, (chest.items.get(material.item) || 0) + moved)
        chest.slotsUsed += Math.ceil(moved / this.stackSize(material.item))
        this._register(material.item, idx)
        leftover = bot.countItem(material.item)
      }
      if (leftover > 0) await bot.clearInventory()
    }

    // Sweep up anything that did hit the floor, so the depot is not surrounded by
    // dropped items.
    if (this.chests.length) await bot.killDroppedItems(this.chests[0].pos, 16)

    return { stored: doneItems, total: totalItems }
  }

  _chestWithRoom () {
    return this.chests.findIndex((c) => !c.blocked && c.slotsUsed < CHEST_SLOTS)
  }

  _register (item, chestIdx) {
    const list = this.index.get(item) || []
    if (!list.includes(chestIdx)) list.push(chestIdx)
    this.index.set(item, list)
  }

  /**
   * Make sure `bot` is carrying at least `want` of `item`, restocking from the
   * chest bank and falling back to /give.
   * @returns {Promise<boolean>}
   */
  async ensureCarrying (bot, item, want) {
    if (bot.countItem(item) >= want) return true

    const key = `${bot.username}|${item}`

    // Only genuinely unobtainable items are cached (nothing left anywhere). A
    // full inventory is temporary, especially in survival where placing blocks
    // frees slots again, so it must never be cached.
    if (this._unavailable.has(key)) return false

    if (bot.freeSlots() === 0) {
      this.log.debug(`${bot.username} inventory full, cannot pick up ${item} yet`)
      return false
    }

    for (const chestIdx of this.index.get(item) || []) {
      const chest = this.chests[chestIdx]
      if ((chest.items.get(item) || 0) <= 0) continue

      const need = want - bot.countItem(item)
      const took = await bot.withdrawFrom(chest.pos, item, Math.min(need, CARRY_SLOTS * this.stackSize(item)))
      if (took > 0) {
        chest.items.set(item, Math.max(0, (chest.items.get(item) || 0) - took))
        if (bot.countItem(item) >= want) return true
      }
    }

    // Depot is dry (or chests are disabled): fall back to the command. Request a
    // whole stack rather than exactly what is needed, so this runs once per
    // material instead of once per block.
    const stack = this.stackSize(item)
    const batch = Math.min(Math.max(want, stack), stack * 8)
    await bot.give(item, batch)
    const got = await bot.waitFor(() => bot.countItem(item) >= Math.min(want, batch), 3000)
    if (!got) this._unavailable.add(key)
    return got
  }

  /** Human readable depot summary. */
  describe () {
    const stored = new Map()
    for (const chest of this.chests) {
      for (const [item, count] of chest.items) {
        stored.set(item, (stored.get(item) || 0) + count)
      }
    }
    return {
      chestCount: this.chests.length,
      first: this.chests[0] ? this.chests[0].pos : null,
      last: this.chests[this.chests.length - 1] ? this.chests[this.chests.length - 1].pos : null,
      stored: [...stored.entries()].sort((a, b) => b[1] - a[1])
    }
  }
}

module.exports = { Supply, CHEST_SLOTS }
