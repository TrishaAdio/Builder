'use strict'

/**
 * Focused probe for the chest deposit path: one bot, one chest, one item.
 * Prints the state at every decision point so the failing branch is obvious.
 */

const configStore = require('../src/config')
const { BuilderBot } = require('../src/mc/bot')
const minecraftData = require('minecraft-data')

const HOST = process.argv[2] || '127.0.0.1'
const PORT = Number(process.argv[3] || 25565)
const CHEST = { x: 120, y: -59, z: 120 }

const config = configStore.merge(configStore.DEFAULTS, {
  minecraft: { host: HOST, port: PORT, version: '1.21.4', auth: 'offline', botCount: 1, namePrefix: 'Builder' },
  build: { fly: true, commandDelayMs: 25 }
})

const mcData = minecraftData('1.21.4')
const bot = new BuilderBot({ username: 'Builder1', index: 0, config, mcData })
bot.on('error', (e) => console.log('BOT ERROR', e.message))

const log = (...a) => console.log('  >', ...a)

bot.once('spawn', async () => {
  try {
    console.log('\n=== spawned, gamemode =', bot.bot.game.gameMode)

    await bot.teleport({ x: CHEST.x + 0.5, y: CHEST.y, z: CHEST.z + 2.5 })
    await bot.waitTicks(20)

    // Fresh ground + chest
    await bot.setBlock({ x: CHEST.x, y: CHEST.y - 1, z: CHEST.z }, 'minecraft:stone')
    await bot.setBlock(CHEST, 'minecraft:air')
    await bot.setBlock(CHEST, 'minecraft:chest')
    await bot.waitTicks(20)

    const blk = bot.blockAt(CHEST)
    log('block at chest pos:', blk ? blk.name : 'NULL')
    log('distance to chest:', bot.distanceTo(CHEST).toFixed(2))

    // --- item id resolution ---
    const itemName = 'oak_planks'
    log('_itemId(oak_planks) =', bot._itemId(itemName))
    log('mcData.itemsByName has it:', Boolean(mcData.itemsByName[itemName]))

    // --- give ---
    await bot.give(itemName, 37)
    const got = await bot.waitFor(() => bot.countItem(itemName) >= 37, 4000)
    log('give arrived:', got, 'countItem =', bot.countItem(itemName))
    log('gamemode now:', bot.bot.game.gameMode)
    log('inventory slots used:', bot.bot.inventory.items().length)
    log('inventory:', bot.bot.inventory.items().map((i) => `${i.name}x${i.count}@${i.slot}`).join(', '))

    // --- raw open + deposit, bypassing the wrapper ---
    console.log('\n=== raw openContainer + deposit ===')
    await bot.setGamemode('survival')
    await bot.waitTicks(10)
    log('gamemode:', bot.bot.game.gameMode, 'countItem:', bot.countItem(itemName))

    const block = bot.blockAt(CHEST)
    let chest
    try {
      chest = await bot.bot.openContainer(block)
      log('openContainer OK, containerItems =', chest.containerItems().length)
    } catch (err) {
      log('openContainer THREW:', err.message)
    }

    if (chest) {
      const id = bot._itemId(itemName)
      const before = bot.countItem(itemName)
      log('before deposit:', before, 'depositing id', id)
      try {
        await chest.deposit(id, null, before)
        log('deposit resolved')
      } catch (err) {
        log('deposit THREW:', err.message)
      }
      log('after deposit, carrying:', bot.countItem(itemName))
      log('chest contents:', chest.containerItems().map((i) => `${i.name}x${i.count}`).join(', ') || 'empty')
      chest.close()
    }

    // --- now via the wrapper ---
    console.log('\n=== via bot.depositTo() ===')
    await bot.give('stone', 25)
    await bot.waitFor(() => bot.countItem('stone') >= 25, 4000)
    log('carrying stone:', bot.countItem('stone'))
    const moved = await bot.depositTo(CHEST, 'stone', bot.countItem('stone'))
    log('depositTo returned:', moved)

    console.log('\ndone')
  } catch (err) {
    console.log('PROBE ERROR', err)
  } finally {
    setTimeout(() => { bot.disconnect(); process.exit(0) }, 800)
  }
})

bot.connect()
setTimeout(() => { console.log('probe timeout'); process.exit(1) }, 90000)
