'use strict'

const zlib = require('zlib')
const nbt = require('prismarine-nbt')

const { decodeVarintArray, toUint8 } = require('./varint')
const { parseBlockState, formatBlockState } = require('./blockstate')
const { createItemResolver } = require('./items')
const { resolveLegacy } = require('./legacy')

/**
 * A parsed schematic, normalised across formats.
 *
 * Blocks are kept as a palette + flat Int32Array of palette indices, indexed
 * `x + z * width + y * width * length` (the Sponge ordering, which MCEdit also
 * happens to use). This keeps large schematics cheap in memory.
 */
class Schematic {
  constructor (fields) {
    /** @type {string} */ this.format = fields.format
    /** @type {number|null} */ this.dataVersion = fields.dataVersion ?? null
    /** @type {number} */ this.width = fields.width
    /** @type {number} */ this.height = fields.height
    /** @type {number} */ this.length = fields.length
    /** @type {[number,number,number]} */ this.offset = fields.offset || [0, 0, 0]
    /** @type {PaletteEntry[]} */ this.palette = fields.palette
    /** @type {Int32Array} */ this.data = fields.data
    /** @type {object[]} */ this.blockEntities = fields.blockEntities || []
    /** @type {string|null} */ this.name = fields.name || null
    /** @type {string[]} */ this.unmapped = fields.unmapped || []
  }

  get volume () {
    return this.width * this.height * this.length
  }

  get size () {
    return { x: this.width, y: this.height, z: this.length }
  }

  indexAt (x, y, z) {
    return x + z * this.width + y * this.width * this.length
  }

  /** @returns {PaletteEntry} */
  entryAt (x, y, z) {
    return this.palette[this.data[this.indexAt(x, y, z)]]
  }

  /**
   * Walk every non-air block in bottom-up layer order.
   * @param {(entry: PaletteEntry, x: number, y: number, z: number) => void} cb
   */
  forEachBlock (cb) {
    const { width, height, length } = this
    for (let y = 0; y < height; y++) {
      for (let z = 0; z < length; z++) {
        for (let x = 0; x < width; x++) {
          const entry = this.palette[this.data[this.indexAt(x, y, z)]]
          if (!entry || entry.method === 'skip') continue
          cb(entry, x, y, z)
        }
      }
    }
  }

  /** Total non-air blocks. */
  countBlocks () {
    let n = 0
    this.forEachBlock(() => { n++ })
    return n
  }

  /**
   * Item tally for the whole build.
   * @returns {Map<string, number>} item name -> how many are needed
   */
  materials () {
    const tally = new Map()
    this.forEachBlock((entry) => {
      if (!entry.item) return
      tally.set(entry.item, (tally.get(entry.item) || 0) + 1)
    })
    return new Map([...tally.entries()].sort((a, b) => b[1] - a[1]))
  }

  /** Distinct blockstates used, most common first. */
  summary () {
    const counts = new Map()
    this.forEachBlock((entry) => {
      counts.set(entry.state, (counts.get(entry.state) || 0) + 1)
    })
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }
}

/**
 * @typedef {object} PaletteEntry
 * @property {string} name        block name, no namespace
 * @property {Record<string,string>} props
 * @property {string} state       canonical `minecraft:name[k=v]` for /setblock
 * @property {string|null} item   item to hold, if any
 * @property {'skip'|'place'|'command'} method
 * @property {string} [note]
 */

/**
 * Parse a .schem / .schematic buffer.
 * @param {Buffer} buffer
 * @param {object} opts
 * @param {import('minecraft-data').IndexedData} opts.mcData
 * @param {string} [opts.name] display name (usually the filename)
 * @returns {Promise<Schematic>}
 */
async function parseSchematic (buffer, { mcData, name } = {}) {
  if (!mcData) throw new Error('parseSchematic requires mcData')
  if (!Buffer.isBuffer(buffer)) throw new Error('parseSchematic requires a Buffer')

  const root = await readNbt(buffer)
  const resolver = createItemResolver(mcData)

  // Sponge v3 nests everything under a `Schematic` compound.
  if (root && typeof root.Schematic === 'object' && root.Schematic !== null) {
    return parseSponge(root.Schematic, { resolver, name, assumedVersion: 3 })
  }
  if (root && (root.Palette || root.BlockData || root.Blocks !== undefined)) {
    // v1/v2 keep the fields at the root. MCEdit also uses `Blocks`, but as a
    // byte array of numeric ids rather than a compound.
    if (root.BlockData || root.Palette || isCompound(root.Blocks)) {
      return parseSponge(root, { resolver, name, assumedVersion: root.Version || 2 })
    }
    return parseMcEdit(root, { resolver, name })
  }

  throw new Error('unrecognised schematic: expected a Sponge .schem or MCEdit .schematic')
}

function isCompound (value) {
  return value && typeof value === 'object' && !Array.isArray(value)
}

/** Read NBT, tolerating gzip, zlib and raw. */
async function readNbt (buffer) {
  let buf = buffer
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = zlib.gunzipSync(buf)
  } else if (buf[0] === 0x78) {
    buf = zlib.inflateSync(buf)
  }
  const { parsed } = await nbt.parse(buf)
  return nbt.simplify(parsed)
}

/** Sponge v1/v2/v3. */
function parseSponge (doc, { resolver, name, assumedVersion }) {
  const version = num(doc.Version) || assumedVersion
  const width = u16(doc.Width)
  const height = u16(doc.Height)
  const length = u16(doc.Length)

  if (!width || !height || !length) {
    throw new Error(`schematic has an empty dimension (${width}x${height}x${length})`)
  }

  // v3 moves blocks into a `Blocks` container; v1/v2 keep them at the root.
  const container = isCompound(doc.Blocks) ? doc.Blocks : doc
  const rawPalette = container.Palette || container.BlockPalette || doc.Palette
  const rawData = container.Data || container.BlockData || doc.BlockData

  if (!rawPalette) throw new Error('schematic is missing its block palette')
  if (!rawData) throw new Error('schematic is missing its block data')

  const volume = width * height * length
  const data = decodeVarintArray(rawData, volume)

  // The palette maps blockstate -> index, so invert it into an ordered array.
  const maxIndex = Math.max(...Object.values(rawPalette).map((v) => num(v)))
  const palette = new Array(maxIndex + 1)
  for (const [stateString, indexRaw] of Object.entries(rawPalette)) {
    palette[num(indexRaw)] = buildEntry(stateString, resolver)
  }
  // Guard against sparse palettes (spec discourages, but they exist).
  for (let i = 0; i < palette.length; i++) {
    if (!palette[i]) palette[i] = buildEntry('minecraft:air', resolver)
  }

  const metadata = doc.Metadata || {}

  return new Schematic({
    format: `sponge${version}`,
    dataVersion: num(doc.DataVersion),
    width,
    height,
    length,
    offset: readOffset(doc, metadata),
    palette,
    data,
    blockEntities: container.BlockEntities || doc.BlockEntities || doc.TileEntities || [],
    name: metadata.Name || name || null,
    unmapped: []
  })
}

function readOffset (doc, metadata) {
  if (Array.isArray(doc.Offset) && doc.Offset.length === 3) {
    return [num(doc.Offset[0]), num(doc.Offset[1]), num(doc.Offset[2])]
  }
  if (metadata && metadata.WEOffsetX !== undefined) {
    return [num(metadata.WEOffsetX), num(metadata.WEOffsetY), num(metadata.WEOffsetZ)]
  }
  return [0, 0, 0]
}

/** Legacy MCEdit .schematic (numeric ids + metadata nibbles). */
function parseMcEdit (doc, { resolver, name }) {
  const width = u16(doc.Width)
  const height = u16(doc.Height)
  const length = u16(doc.Length)
  const volume = width * height * length

  const ids = toUint8(doc.Blocks)
  const metas = doc.Data ? toUint8(doc.Data) : new Uint8Array(volume)
  const add = doc.AddBlocks ? toUint8(doc.AddBlocks) : (doc.Add ? toUint8(doc.Add) : null)

  if (ids.length < volume) {
    throw new Error(`MCEdit block array too short: ${ids.length} < ${volume}`)
  }

  const data = new Int32Array(volume)
  const palette = []
  const paletteIndex = new Map()
  const unmapped = new Set()

  const internEntry = (stateString) => {
    let idx = paletteIndex.get(stateString)
    if (idx === undefined) {
      idx = palette.length
      palette.push(buildEntry(stateString, resolver))
      paletteIndex.set(stateString, idx)
    }
    return idx
  }

  const airIndex = internEntry('minecraft:air')

  for (let i = 0; i < volume; i++) {
    let id = ids[i]
    if (add) {
      // AddBlocks packs a high nibble per block, two blocks per byte.
      const nibble = (i & 1) === 0 ? (add[i >> 1] >> 4) & 0xf : add[i >> 1] & 0xf
      id |= nibble << 8
    }
    if (id === 0) { data[i] = airIndex; continue }

    const meta = (metas[i] ?? 0) & 0xf
    const stateString = resolveLegacy(id, meta)
    if (!stateString) {
      unmapped.add(`${id}:${meta}`)
      data[i] = airIndex
      continue
    }
    data[i] = internEntry(stateString)
  }

  return new Schematic({
    format: 'mcedit',
    dataVersion: null,
    width,
    height,
    length,
    offset: [num(doc.WEOffsetX), num(doc.WEOffsetY), num(doc.WEOffsetZ)],
    palette,
    data,
    blockEntities: doc.TileEntities || [],
    name: name || null,
    unmapped: [...unmapped]
  })
}

function buildEntry (stateString, resolver) {
  const { name, props } = parseBlockState(stateString)
  const { item, method, note } = resolver.resolve(name)
  return {
    name,
    props,
    state: formatBlockState(name, props),
    item,
    method,
    note
  }
}

function num (value) {
  if (value === undefined || value === null) return 0
  if (typeof value === 'bigint') return Number(value)
  if (Array.isArray(value) && value.length === 2) {
    // prismarine-nbt simplifies longs to [high, low]
    return value[0] * 4294967296 + (value[1] >>> 0)
  }
  return Number(value) || 0
}

/** NBT shorts are signed; Sponge dimensions are unsigned. */
function u16 (value) {
  return num(value) & 0xffff
}

module.exports = { parseSchematic, Schematic }
