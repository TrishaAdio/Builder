'use strict'

const EventEmitter = require('events')

const { BuilderBot } = require('./bot')
const { createLogger } = require('../logger')

/**
 * Owns every BuilderBot, and turns the N copies of each in-game chat message
 * into a single command event.
 *
 * Emits: 'command' ({ command, args, source, raw }), 'spawn' (bot), 'end' (bot).
 */
class Swarm extends EventEmitter {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {import('minecraft-data').IndexedData} opts.mcData
   */
  constructor ({ config, mcData }) {
    super()
    this.config = config
    this.mcData = mcData
    this.log = createLogger('swarm')

    /** @type {BuilderBot[]} */
    this.bots = []
    this._recentCommands = new Map()
  }

  /** Build the bot objects and start connecting them, staggered. */
  start () {
    const mc = this.config.minecraft
    for (let i = 0; i < mc.botCount; i++) {
      const username = mc.auth === 'microsoft'
        ? (mc.accounts[i] || `${mc.namePrefix}${i + 1}`)
        : `${mc.namePrefix}${i + 1}`

      const bot = new BuilderBot({ username, index: i, config: this.config, mcData: this.mcData })

      bot.on('command', (payload) => this._onCommand(payload))
      bot.on('spawn', () => {
        this.emit('spawn', bot)
        // Report missing operator rights straight away rather than at build time.
        bot.checkOp().then((opped) => {
          if (!opped) {
            bot.log.warn(`not opped: run "op ${bot.username}" on the server console`)
          }
        }).catch(() => { /* connection went away */ })
      })
      bot.on('end', (reason) => this.emit('end', bot, reason))
      // A BuilderBot is an EventEmitter: without a listener here, a connection
      // error would be rethrown and take the whole process down.
      bot.on('error', (err) => this.emit('botError', bot, err))

      this.bots.push(bot)
    }

    // Stagger logins; servers dislike a burst of simultaneous joins.
    this.bots.forEach((bot, i) => {
      setTimeout(() => bot.connect(), i * 2500)
    })
  }

  /**
   * Every bot hears the same message, so only the first copy within a short
   * window becomes a command.
   */
  _onCommand (payload) {
    const key = `${payload.source || '?'}|${payload.raw}`
    const now = Date.now()
    const last = this._recentCommands.get(key)
    if (last && now - last < 1500) return

    this._recentCommands.set(key, now)
    if (this._recentCommands.size > 200) {
      for (const [k, t] of this._recentCommands) {
        if (now - t > 10000) this._recentCommands.delete(k)
      }
    }

    this.log.info(`command .${payload.command} ${payload.args.join(' ')} from ${payload.source || 'server'}`)
    this.emit('command', payload)
  }

  /** @returns {BuilderBot[]} bots that are connected and in the world. */
  get online () {
    return this.bots.filter((b) => b.spawned)
  }

  /** The bot used for one-off commands. */
  get leader () {
    return this.online[0] || null
  }

  /** Wait until at least `count` bots are in the world. */
  async waitForBots (count = 1, timeout = 60000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (this.online.length >= count) return true
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return this.online.length >= count
  }

  /** Broadcast to in-game chat, once. */
  say (message) {
    const bot = this.leader
    if (!bot) {
      this.log.warn(`no bot online to say: ${message}`)
      return Promise.resolve()
    }
    // Log replies too: otherwise an in-game answer nobody noticed looks like the
    // command was silently ignored.
    this.log.info(`reply: ${message}`)
    return bot.say(message)
  }

  status () {
    return this.bots.map((b) => ({
      name: b.username,
      online: b.spawned,
      op: b.isOp !== false,
      status: b.status,
      position: b.position
        ? {
            x: Math.floor(b.position.x),
            y: Math.floor(b.position.y),
            z: Math.floor(b.position.z)
          }
        : null
    }))
  }

  setStatus (status) {
    for (const bot of this.bots) {
      if (bot.spawned) bot.status = status
    }
  }

  stop (reason = 'shutting down') {
    for (const bot of this.bots) bot.disconnect(reason)
  }
}

module.exports = { Swarm }
