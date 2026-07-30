'use strict'

/**
 * End to end test against a real server.
 *
 * Connects the swarm, drops obstructions on the site, runs the full build
 * pipeline (scan -> clear -> chests -> stock -> build -> verify) and then
 * independently re-reads every block to confirm the world matches the file.
 *
 * Usage: node scripts/live-test.js [host] [port]
 */

const fs = require('fs')
const path = require('path')

const configStore = require('../src/config')
const { sameBlock } = require('../src/mc/blocks')
const { App } = require('../src/app')
const { createLogger } = require('../src/logger')

const log = createLogger('live-test')

const HOST = process.argv[2] || '127.0.0.1'
const PORT = Number(process.argv[3] || 25565)
const ORIGIN = { x: 100, y: -59, z: 100 } // superflat: grass surface tops out at y=-60

async function main () {
  const config = configStore.merge(configStore.DEFAULTS, {
    telegram: { token: '', admins: [] },
    minecraft: {
      host: HOST,
      port: PORT,
      version: '1.21.4',
      auth: 'offline',
      botCount: Number(process.env.BOT_COUNT || 3),
      namePrefix: 'Builder'
    },
    build: {
      placement: process.env.MODE || 'hybrid',
      useChests: true,
      clearSite: true,
      clearMethod: 'fill',
      movement: process.env.MOVEMENT || 'teleport',
      fly: true,
      blockDelayMs: 0,
      commandDelayMs: 25
    },
    paths: { schematics: 'test-schematics' }
  })

  const app = new App(config)

  const phases = []
  app.on('phase', (e) => { phases.push(e.phase); log.info(`PHASE ${e.phase}: ${e.message}`) })
  app.on('failed', (err) => log.error(`FAILED ${err.message}`))

  log.info(`connecting ${config.minecraft.botCount} bots to ${HOST}:${PORT}`)
  app.start()

  const want = Number(process.env.BOT_COUNT || 3)
  const ready = await app.swarm.waitForBots(want, 120000)
  if (!ready) {
    log.error(`only ${app.swarm.online.length}/${want} bots came online`)
    return finish(app, 1)
  }
  log.ok(`${app.swarm.online.length} bots online: ${app.swarm.online.map((b) => b.username).join(', ')}`)

  // --- pick the schematic ---------------------------------------------
  const schemName = process.env.SCHEM || 'hut-v3.schem'
  if (!fs.existsSync(path.join(configStore.schematicsDir(config), schemName))) {
    log.error(`missing ${schemName}, run: node scripts/make-test-schem.js`)
    return finish(app, 1)
  }
  const schematic = await app.selectSchematic(schemName)
  log.ok(`selected ${schemName}: ${schematic.width}x${schematic.height}x${schematic.length}, ${schematic.countBlocks()} blocks`)

  const leader = app.swarm.leader

  // --- move in and litter the site so clearing has real work ----------
  log.info(`teleporting bots to ${ORIGIN.x} ${ORIGIN.y} ${ORIGIN.z}`)
  await app.gather({ x: ORIGIN.x, y: ORIGIN.y, z: ORIGIN.z })
  await leader.waitTicks(20)

  log.info('placing obstructions on the site')
  const obstructions = [
    { x: ORIGIN.x + 1, y: ORIGIN.y + 1, z: ORIGIN.z + 1, block: 'minecraft:stone' },
    { x: ORIGIN.x + 2, y: ORIGIN.y + 2, z: ORIGIN.z + 2, block: 'minecraft:oak_log' },
    { x: ORIGIN.x + 3, y: ORIGIN.y + 1, z: ORIGIN.z + 3, block: 'minecraft:cobblestone' },
    { x: ORIGIN.x + 4, y: ORIGIN.y + 3, z: ORIGIN.z + 4, block: 'minecraft:dirt' },
    { x: ORIGIN.x + 2, y: ORIGIN.y + 5, z: ORIGIN.z + 2, block: 'minecraft:sand' },
    // BURIED CHEST: solid blocks directly above the chest row, which is what
    // silently broke deposits on the live server (a chest cannot open under one).
    { x: ORIGIN.x, y: ORIGIN.y + 1, z: ORIGIN.z - 3, block: 'minecraft:stone' },
    { x: ORIGIN.x + 1, y: ORIGIN.y + 1, z: ORIGIN.z - 3, block: 'minecraft:dirt' },
    { x: ORIGIN.x + 2, y: ORIGIN.y + 1, z: ORIGIN.z - 3, block: 'minecraft:stone' }
  ]
  for (const o of obstructions) await leader.setBlock(o, o.block)
  await leader.waitTicks(20)

  const placedObstructions = obstructions.filter((o) => {
    const b = leader.blockAt(o)
    return b && b.name !== 'air'
  })
  log.ok(`${placedObstructions.length}/${obstructions.length} obstructions confirmed in world`)

  // --- run the build ---------------------------------------------------
  log.info('starting build')
  const started = Date.now()

  const report = await new Promise((resolve, reject) => {
    const limitMs = Number(process.env.BUILD_TIMEOUT_MS || 6 * 60 * 1000)
    const timer = setTimeout(() => reject(new Error(`build timed out after ${Math.round(limitMs / 1000)}s`)), limitMs)
    app.once('done', (r) => { clearTimeout(timer); resolve(r) })
    app.once('failed', (e) => { clearTimeout(timer); reject(e) })
    app.build({ origin: ORIGIN }).catch(reject)
  })

  log.ok(`build finished in ${report.elapsed}`)
  log.info(`placed=${report.placed} commanded=${report.commanded} already=${report.already} failed=${report.failed} cleared=${report.cleared} repaired=${report.fixed}`)

  // --- independent verification ---------------------------------------
  log.info('independently re-reading the world')
  await leader.teleport({
    x: ORIGIN.x + schematic.width / 2,
    y: ORIGIN.y + schematic.height + 8,
    z: ORIGIN.z + schematic.length / 2
  })
  await leader.waitTicks(30)

  let checked = 0
  let matched = 0
  const mismatches = []

  for (let y = 0; y < schematic.height; y++) {
    for (let z = 0; z < schematic.length; z++) {
      for (let x = 0; x < schematic.width; x++) {
        const entry = schematic.entryAt(x, y, z)
        if (!entry || entry.method === 'skip') continue
        const pos = { x: ORIGIN.x + x, y: ORIGIN.y + y, z: ORIGIN.z + z }
        const actual = leader.blockAt(pos)
        checked++

        if (sameBlock(actual, entry)) {
          matched++
        } else {
          mismatches.push({
            pos: `${pos.x},${pos.y},${pos.z}`,
            want: entry.state,
            got: actual ? actual.name : 'unreadable'
          })
        }
      }
    }
  }

  // --- SURVIVAL PROOF: gamemode held, items really consumed ------------
  const gamemodes = app.swarm.online.map((b) => `${b.username}=${b.bot.game.gameMode}`)
  console.log('')
  console.log(`gamemodes at end  ${gamemodes.join(' ')}`)
  console.log(`placed by hand    ${report.placed}`)
  console.log(`by command        ${report.commanded}`)
  console.log(`unreachable       ${report.unreachable || 0}`)

  // --- chest check -----------------------------------------------------
  const depot = app.builder.supply.describe()
  let chestsFound = 0
  let chestItems = 0
  for (const chest of app.builder.supply.chests) {
    const b = leader.blockAt(chest.pos)
    if (b && b.name === 'chest') chestsFound++
    for (const [, n] of chest.items) chestItems += n
  }

  // --- report ----------------------------------------------------------
  console.log('')
  console.log('================ LIVE TEST RESULT ================')
  console.log(`server            ${HOST}:${PORT} (1.21.4 fabric)`)
  console.log(`bots online       ${app.swarm.online.length}`)
  console.log(`phases            ${[...new Set(phases)].join(' -> ')}`)
  console.log(`obstructions set  ${placedObstructions.length}`)
  console.log(`blocks cleared    ${report.cleared}`)
  console.log(`chests placed     ${chestsFound}/${depot.chestCount}`)
  console.log(`items stocked     ${chestItems}`)
  console.log(`blocks verified   ${matched}/${checked} match the schematic`)
  console.log(`physics dropped   ${report.physics || 0}  (floating gravity blocks in the file)`)
  console.log(`build time        ${report.elapsed}  (wall ${Math.round((Date.now() - started) / 1000)}s)`)

  if (mismatches.length) {
    console.log(`mismatches        ${mismatches.length}`)
    for (const m of mismatches.slice(0, 12)) {
      console.log(`   ${m.pos}  want ${m.want}  got ${m.got}`)
    }
  }

  const pass = checked > 0 && matched + (report.physics || 0) >= checked && chestsFound > 0
  console.log('')
  console.log(pass ? 'RESULT: PASS' : 'RESULT: FAIL')
  console.log('=================================================')

  return finish(app, pass ? 0 : 1)
}

function finish (app, code) {
  app.stop()
  setTimeout(() => process.exit(code), 1200)
}

main().catch((err) => {
  log.error(err)
  process.exit(1)
})
