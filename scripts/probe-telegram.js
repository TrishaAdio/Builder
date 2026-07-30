'use strict'

/**
 * Exercises the Telegram layer without a real bot token by pointing Telegraf at
 * a mock Bot API server on localhost.
 *
 * Covers: the admin gate (claim + reject), /start, .schem upload via document,
 * /schems, /use, /status. No Minecraft connection is needed, so the swarm is
 * never started.
 */

const os = require('os')
const path = require('path')
const fs = require('fs')
const http = require('http')

// Point the config store at a scratch file: the admin gate persists config.
process.env.MCBB_CONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcbb-')), 'config.json')

const configStore = require('../src/config')
const { App } = require('../src/app')
const { createTelegramBot } = require('../src/telegram/bot')

const TOKEN = '123456789:AAtest-token-for-the-mock-api-server-xx'
const ADMIN = 1001
const STRANGER = 2002
const CHAT = 5005

const SCHEM = path.join(__dirname, '..', 'test-schematics', 'hut-v3.schem')

const sent = [] // every sendMessage body the bot produced
let updateQueue = []
let nextUpdateId = 1
let nextMessageId = 100

/** Minimal Telegram Bot API stand-in. */
function startMockApi () {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const parts = url.pathname.split('/').filter(Boolean)

    // File downloads: /file/bot<token>/<file_path>
    if (parts[0] === 'file') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(fs.readFileSync(SCHEM))
      return
    }

    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const method = (parts[1] || '').toLowerCase()
      const payload = body ? safeJson(body) : Object.fromEntries(url.searchParams)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(handle(method, payload)))
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function handle (method, payload) {
  switch (method) {
    case 'getme':
      return ok({ id: 42, is_bot: true, username: 'mock_builder_bot', first_name: 'Mock' })

    case 'getupdates': {
      const batch = updateQueue
      updateQueue = []
      return ok(batch)
    }

    case 'sendmessage':
      sent.push(payload)
      return ok({ message_id: nextMessageId++, chat: { id: payload.chat_id }, date: now(), text: payload.text })

    case 'editmessagetext':
      sent.push({ ...payload, edited: true })
      return ok({ message_id: payload.message_id, chat: { id: payload.chat_id }, date: now(), text: payload.text })

    case 'getfile':
      return ok({ file_id: payload.file_id, file_unique_id: 'u1', file_size: 1, file_path: 'documents/hut-v3.schem' })

    default:
      // deleteWebhook, getChat, setMyCommands, logOut, close, ...
      return ok(true)
  }
}

const ok = (result) => ({ ok: true, result })
const now = () => Math.floor(Date.now() / 1000)
const safeJson = (s) => { try { return JSON.parse(s) } catch { return {} } }

function pushText (fromId, text) {
  const message = {
    message_id: nextMessageId++,
    from: { id: fromId, is_bot: false, first_name: 'User', username: `user${fromId}` },
    chat: { id: CHAT, type: 'private' },
    date: now(),
    text
  }

  // Real Telegram tags slash commands with a bot_command entity, and Telegraf's
  // command() matcher relies on it. Without this the message is plain text.
  if (text.startsWith('/')) {
    const command = text.split(/\s/)[0]
    message.entities = [{ type: 'bot_command', offset: 0, length: command.length }]
  }

  updateQueue.push({ update_id: nextUpdateId++, message })
}

function pushDocument (fromId, fileName) {
  updateQueue.push({
    update_id: nextUpdateId++,
    message: {
      message_id: nextMessageId++,
      from: { id: fromId, is_bot: false, first_name: 'User', username: `user${fromId}` },
      chat: { id: CHAT, type: 'private' },
      date: now(),
      document: {
        file_id: 'FILE123',
        file_unique_id: 'U123',
        file_name: fileName,
        file_size: fs.statSync(SCHEM).size
      }
    }
  })
}

/** Wait until `predicate()` holds over the collected replies. */
async function waitFor (predicate, ms = 8000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(100)
  }
  return false
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const lastText = () => (sent.length ? String(sent[sent.length - 1].text || '') : '')
const allText = () => sent.map((s) => String(s.text || '')).join('\n---\n')

async function main () {
  const { server, port } = await startMockApi()
  const apiRoot = `http://127.0.0.1:${port}`
  console.log(`  > mock Bot API on ${apiRoot}`)

  // Schematics live in a scratch dir so the probe cannot disturb the library.
  const schemDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcbb-schem-'))

  const config = configStore.merge(configStore.DEFAULTS, {
    telegram: { token: TOKEN, admins: [], apiRoot },
    minecraft: { host: '127.0.0.1', port: 25565, version: '1.21.4', botCount: 2 },
    paths: { schematics: schemDir }
  })

  // App is built but never started: no Minecraft connection in this probe.
  const app = new App(config)
  const tg = createTelegramBot({ app, config })

  const me = await tg.telegram.getMe()
  console.log(`  > getMe -> @${me.username}`)

  tg.launch().catch((e) => console.log('launch error', e.message))
  await sleep(600)

  const checks = []
  const check = (name, pass, detail = '') => {
    checks.push({ name, pass, detail })
    console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`)
  }

  // --- 1. admin claim -------------------------------------------------
  console.log('\n=== admin gate ===')
  pushText(ADMIN, '/start')
  await waitFor(() => allText().includes('Minecraft builder bots'))
  check('first user claims admin', config.telegram.admins.includes(ADMIN), `admins=${JSON.stringify(config.telegram.admins)}`)
  check('/start lists commands', allText().includes('/build') && allText().includes('/schems'))

  // --- 2. stranger rejected -------------------------------------------
  sent.length = 0
  pushText(STRANGER, '/status')
  await waitFor(() => lastText().length > 0)
  check('stranger rejected', lastText().includes('Not authorised'), lastText().slice(0, 40))

  // --- 3. upload a schematic ------------------------------------------
  console.log('\n=== schematic upload ===')
  sent.length = 0
  pushDocument(ADMIN, 'hut-v3.schem')
  const uploaded = await waitFor(() => allText().includes('Added'), 12000)
  check('document accepted', uploaded, lastText().split('\n')[0])
  check('parsed size reported', allText().includes('5x4x5'), '5x4x5')
  check('block count reported', allText().includes('83 blocks'))
  check('auto-selected', app.schematicFile === 'hut-v3.schem', String(app.schematicFile))
  check('file written to library', fs.existsSync(path.join(schemDir, 'hut-v3.schem')))

  // --- 4. wrong file type rejected ------------------------------------
  sent.length = 0
  pushDocument(ADMIN, 'notes.txt')
  await waitFor(() => lastText().length > 0)
  check('non-schematic rejected', lastText().includes('.schem'), lastText().slice(0, 50))

  // --- 5. /schems ------------------------------------------------------
  console.log('\n=== library + status ===')
  sent.length = 0
  pushText(ADMIN, '/schems')
  await waitFor(() => allText().includes('hut-v3'))
  check('/schems lists the file', allText().includes('hut-v3.schem'))
  check('/schems marks selection', allText().includes('selected'))

  // --- 6. /use ---------------------------------------------------------
  sent.length = 0
  pushText(ADMIN, '/use hut')
  await waitFor(() => allText().includes('Selected'))
  check('/use resolves partial name', app.schematicFile === 'hut-v3.schem')

  // --- 7. /status ------------------------------------------------------
  sent.length = 0
  pushText(ADMIN, '/status')
  await waitFor(() => allText().includes('Status'))
  check('/status shows server', allText().includes('127.0.0.1:25565'))
  check('/status shows schematic', allText().includes('hut-v3.schem'))

  // --- 8. build with no bots online fails cleanly ----------------------
  sent.length = 0
  pushText(ADMIN, '/build')
  await waitFor(() => lastText().length > 0)
  check('build without bots errors cleanly', /no bots are online/i.test(lastText()), lastText().slice(0, 50))

  // --- 9. no italics in any output (house style) -----------------------
  check('no <i> italic tags used', !/<\/?i>/.test(allTextEver))

  // --- summary ---------------------------------------------------------
  const passed = checks.filter((c) => c.pass).length
  console.log('')
  console.log('============ TELEGRAM PROBE ============')
  console.log(`checks passed  ${passed}/${checks.length}`)
  for (const c of checks.filter((c) => !c.pass)) console.log(`  FAILED: ${c.name} ${c.detail}`)
  console.log('')
  console.log(passed === checks.length ? 'RESULT: PASS' : 'RESULT: FAIL')
  console.log('=======================================')

  try { tg.stop('probe done') } catch { /* already stopped */ }
  server.close()
  setTimeout(() => process.exit(passed === checks.length ? 0 : 1), 500)
}

// Accumulate every reply for the style check, since sent[] gets cleared.
let allTextEver = ''
const origPush = sent.push.bind(sent)
sent.push = (v) => { allTextEver += '\n' + String(v.text || ''); return origPush(v) }

main().catch((err) => {
  console.error('PROBE ERROR', err)
  process.exit(1)
})
