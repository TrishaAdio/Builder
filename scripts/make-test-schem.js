'use strict'

/**
 * Generates small schematics in every format the parser claims to support, so
 * the parser can be exercised without needing a real WorldEdit export.
 *
 * Usage: node scripts/make-test-schem.js [outDir]
 */

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const nbt = require('prismarine-nbt')

const { encodeVarintArray } = require('../src/schematic/varint')

const { comp, short, int, byteArray, intArray, string, list, float, double } = nbt

const W = 5
const H = 4
const L = 5

/** A 5x4x5 hut: stone floor, oak plank walls, stairs roof ring, a torch. */
function buildCells () {
  const palette = [
    'minecraft:air',
    'minecraft:stone',
    'minecraft:oak_planks',
    'minecraft:oak_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]',
    'minecraft:torch',
    'minecraft:glass'
  ]
  const cells = new Int32Array(W * H * L) // defaults to air (index 0)
  const idx = (x, y, z) => x + z * W + y * W * L

  for (let z = 0; z < L; z++) {
    for (let x = 0; x < W; x++) cells[idx(x, 0, z)] = 1 // floor
  }
  for (let y = 1; y <= 2; y++) {
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        const edge = x === 0 || z === 0 || x === W - 1 || z === L - 1
        if (!edge) continue
        // a window in the middle of each wall on the upper course
        const middle = (x === 2 && (z === 0 || z === L - 1)) || (z === 2 && (x === 0 || x === W - 1))
        cells[idx(x, y, z)] = y === 2 && middle ? 5 : 2
      }
    }
  }
  for (let z = 0; z < L; z++) {
    for (let x = 0; x < W; x++) {
      const edge = x === 0 || z === 0 || x === W - 1 || z === L - 1
      cells[idx(x, 3, z)] = edge ? 3 : 2 // stair ring + plank cap
    }
  }
  cells[idx(2, 2, 2)] = 4 // torch inside

  return { palette, cells }
}

function spongeV3 ({ palette, cells }) {
  const paletteTag = {}
  palette.forEach((state, i) => { paletteTag[state] = int(i) })

  return comp({
    Schematic: comp({
      Version: int(3),
      DataVersion: int(4189), // 1.21.4
      Width: short(W),
      Height: short(H),
      Length: short(L),
      Offset: intArray([0, 0, 0]),
      Metadata: comp({
        Name: string('test-hut-v3'),
        Author: string('mc-builder-bots')
      }),
      Blocks: comp({
        Palette: comp(paletteTag),
        Data: byteArray(encodeVarintArray(cells)),
        BlockEntities: list(comp([]))
      })
    })
  })
}

function spongeV2 ({ palette, cells }) {
  const paletteTag = {}
  palette.forEach((state, i) => { paletteTag[state] = int(i) })

  return comp({
    Version: int(2),
    DataVersion: int(4189),
    Width: short(W),
    Height: short(H),
    Length: short(L),
    Offset: intArray([0, 0, 0]),
    PaletteMax: int(palette.length),
    Palette: comp(paletteTag),
    BlockData: byteArray(encodeVarintArray(cells)),
    Metadata: comp({ Name: string('test-hut-v2') })
  })
}

/** MCEdit uses legacy numeric ids: 1=stone, 5=planks, 53=oak stairs, 50=torch, 20=glass. */
function mcEdit ({ cells }) {
  const legacyId = [0, 1, 5, 53, 50, 20]
  const legacyMeta = [0, 0, 0, 3 /* facing=north */, 0, 0]

  const ids = []
  const metas = []
  for (let i = 0; i < cells.length; i++) {
    ids.push(legacyId[cells[i]] << 24 >> 24)
    metas.push(legacyMeta[cells[i]])
  }

  return comp({
    Width: short(W),
    Height: short(H),
    Length: short(L),
    Materials: string('Alpha'),
    Blocks: byteArray(ids),
    Data: byteArray(metas),
    Entities: list(comp([])),
    TileEntities: list(comp([]))
  })
}

function main () {
  const outDir = process.argv[2] || path.join(__dirname, '..', 'test-schematics')
  fs.mkdirSync(outDir, { recursive: true })

  const cells = buildCells()
  const files = [
    ['hut-v3.schem', spongeV3(cells)],
    ['hut-v2.schem', spongeV2(cells)],
    ['hut-legacy.schematic', mcEdit(cells)]
  ]

  for (const [filename, root] of files) {
    const raw = nbt.writeUncompressed(root)
    const gzipped = zlib.gzipSync(raw)
    const target = path.join(outDir, filename)
    fs.writeFileSync(target, gzipped)
    console.log(`wrote ${target} (${gzipped.length} bytes)`)
  }
}

if (require.main === module) main()

module.exports = { buildCells, W, H, L }
