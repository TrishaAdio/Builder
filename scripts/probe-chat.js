'use strict'

/**
 * Verifies the in-game command path: a real player joins, types `.build` in
 * chat, and the swarm must start exactly one build (not one per bot).
 *
 * Also dumps the raw chat strings the bots receive, so the command regex can be
 * checked against what the server actually renders.
 */

const mineflayer = require('mineflayer')
const minecraftData = require('minecraft-data')

const configStore = require('../src/config')
const { App } = require('../src/app')

const HOST = process.argv[2] || '127.0.0.1'
const PORT = Number(process.argv[3] || 25565)
const ORIGIN = { x: 200, y: -59, z: 200 }

const config = configStore.merge(configStore.DEFAULTS, {
  minecraft: { host: HOST, port: PORT, version: '1.21.4', auth: 'offline', botCount: 2, namePrefix: 'Builder' },
  build: {
    placement: 'command', // fastest path: this probe is about command routing
    useChests: false,
    clearSite: true,
    fly: true,
    blockDelayMs: 0,
    commandDelayMs: 20
  },
  paths: { schematics: 'test-schematics' }
})

const log = (...a) => console.log('  >', ...a)

async function main () {
  const app = new App(config)

  // Record every command the router accepts, and every build that starts.
  const routed = []
  const buildStarts = []
  app.swarm.on('command', (p) => routed.push(p))
  app.on('phase', (e) => {
    if (e.phase === 'validate' && /blocks to place/.test(e.message)) buildStarts.push(e)
  })

  app.start()
  const ready = await app.swarm.waitForBots(2, 90000)
  if (!ready) throw new Error(`only ${app.swarm.online.length}/2 bots online`)
  log(`bots online: ${app.swarm.online.map((b) => b.username).join(', ')}`)

  // Capture the raw chat lines the first bot sees.
  const rawSeen = []
  app.swarm.bots[0].bot.on('messagestr', (m) => rawSeen.push(m))

  await app.selectSchematic('hut-v3.schem')
  log('selected hut-v3.schem')

  // Put the bots where the build should land.
  await app.gather(ORIGIN)
  await app.swarm.leader.waitTicks(20)
  log(`bots gathered at ${ORIGIN.x} ${ORIGIN.y} ${ORIGIN.z}`)

  // --- a real player joins and types the command ----------------------
  log('connecting TestPlayer')
  const player = mineflayer.createBot({
    host: HOST,
    port: PORT,
    version: '1.21.4',
    username: 'TestPlayer',
    auth: 'offline',
    hideErrors: true
  })
  player.on('error', (e) => log('player error: ' + e.message))
  await new Promise((resolve, reject) => {
    player.once('spawn', resolve)
    player.once('error', reject)
    setTimeout(() => reject(new Error('player never spawned')), 30000)
  })
  log('TestPlayer spawned')
  await player.waitForTicks(20)

  // --- .status first: cheap, proves routing without side effects -------
  console.log('\n=== player types ".status" ===')
  player.chat('.status')
  await sleep(3000)
  log('raw chat seen by bot:', JSON.stringify(rawSeen.filter((m) => m.includes('.status'))))
  log('commands routed:', routed.map((r) => `.${r.command}`).join(', ') || 'NONE')

  // --- .build ----------------------------------------------------------
  console.log('\n=== player types ".build" ===')
  const before = routed.length
  player.chat('.build')

  const done = await Promise.race([
    new Promise((resolve) => app.once('done', () => resolve('done'))),
    sleep(180000).then(() => 'timeout')
  ])

  const buildCommands = routed.slice(before).filter((r) => r.command === 'build')

  console.log('')
  console.log('============ CHAT COMMAND PROBE ============')
  console.log(`raw ".build" chat line   ${JSON.stringify(rawSeen.find((m) => m.includes('.build')) || 'NOT SEEN')}`)
  console.log(`.build routed            ${buildCommands.length} time(s)  (expect exactly 1)`)
  console.log(`  source parsed as       ${buildCommands[0] ? buildCommands[0].source : '-'}`)
  console.log(`builds started           ${buildStarts.length}  (expect exactly 1)`)
  console.log(`build outcome            ${done}`)

  // Independent check: is the hut actually in the world?
  const leader = app.swarm.leader
  await leader.teleport({ x: ORIGIN.x + 2, y: ORIGIN.y + 12, z: ORIGIN.z + 2 })
  await leader.waitTicks(30)

  let matched = 0
  let checked = 0
  const s = app.schematic
  for (let y = 0; y < s.height; y++) {
    for (let z = 0; z < s.length; z++) {
      for (let x = 0; x < s.width; x++) {
        const entry = s.entryAt(x, y, z)
        if (!entry || entry.method === 'skip') continue
        checked++
        const b = leader.blockAt({ x: ORIGIN.x + x, y: ORIGIN.y + y, z: ORIGIN.z + z })
        if (b && b.stateId === entry.stateId) matched++
      }
    }
  }
  console.log(`blocks in world          ${matched}/${checked}`)

  const pass = buildCommands.length === 1 && buildStarts.length === 1 && done === 'done' && matched === checked
  console.log('')
  console.log(pass ? 'RESULT: PASS' : 'RESULT: FAIL')
  console.log('===========================================')

  player.quit()
  app.stop()
  setTimeout(() => process.exit(pass ? 0 : 1), 1200)
}

function sleep (ms) { return new Promise((r) => setTimeout(r, ms)) }

main().catch((err) => {
  console.error('PROBE ERROR', err)
  process.exit(1)
})
