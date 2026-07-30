'use strict'

/**
 * Greedy 3D decomposition of a schematic into cuboids of identical blockstate.
 *
 * Command placement does not care where the bot stands or what order cells are
 * written in, so the fastest way to materialise a build is the smallest number
 * of /fill commands. Merging along X only (one row at a time) leaves a lot on
 * the table: growing each region across X, then Z, then Y cuts the command count
 * by roughly a third again on real builds.
 *
 * Boxes are produced in ascending Y so support arrives before the blocks that
 * rest on it.
 */

/** Vanilla refuses /fill for volumes above this. */
const FILL_LIMIT = 32768

/**
 * @param {import('../schematic/parse').Schematic} schematic
 * @param {{x:number,y:number,z:number}} origin world position of cell 0,0,0
 * @param {number} [limit] max blocks per box
 * @returns {Array<{entry:object, min:object, max:object, count:number}>}
 */
function buildBoxes (schematic, origin, limit = FILL_LIMIT) {
  const W = schematic.width
  const H = schematic.height
  const L = schematic.length
  const data = schematic.data
  const palette = schematic.palette

  const index = (x, y, z) => x + z * W + y * W * L
  const claimed = new Uint8Array(W * H * L)

  /** Palette entry at a cell, or null when there is nothing to place. */
  const entryAt = (x, y, z) => {
    const entry = palette[data[index(x, y, z)]]
    if (!entry || entry.method === 'skip') return null
    return entry
  }

  const boxes = []

  for (let y = 0; y < H; y++) {
    for (let z = 0; z < L; z++) {
      for (let x = 0; x < W; x++) {
        const start = index(x, y, z)
        if (claimed[start]) continue

        const entry = entryAt(x, y, z)
        if (!entry) continue

        const matches = (cx, cy, cz) => {
          if (claimed[index(cx, cy, cz)]) return false
          const other = entryAt(cx, cy, cz)
          return other === entry ||
            (other !== null && other.stateId !== undefined && other.stateId === entry.stateId)
        }

        // Grow along X.
        let x2 = x
        while (x2 + 1 < W && matches(x2 + 1, y, z)) x2++
        const spanX = x2 - x + 1

        // Grow along Z, one full row at a time.
        let z2 = z
        while (z2 + 1 < L && spanX * (z2 + 2 - z) <= limit) {
          let ok = true
          for (let cx = x; cx <= x2 && ok; cx++) {
            if (!matches(cx, y, z2 + 1)) ok = false
          }
          if (!ok) break
          z2++
        }
        const spanZ = z2 - z + 1

        // Grow along Y, one full X-Z slab at a time.
        let y2 = y
        while (y2 + 1 < H && spanX * spanZ * (y2 + 2 - y) <= limit) {
          let ok = true
          for (let cz = z; cz <= z2 && ok; cz++) {
            for (let cx = x; cx <= x2 && ok; cx++) {
              if (!matches(cx, y2 + 1, cz)) ok = false
            }
          }
          if (!ok) break
          y2++
        }

        for (let cy = y; cy <= y2; cy++) {
          for (let cz = z; cz <= z2; cz++) {
            for (let cx = x; cx <= x2; cx++) claimed[index(cx, cy, cz)] = 1
          }
        }

        boxes.push({
          entry,
          min: { x: origin.x + x, y: origin.y + y, z: origin.z + z },
          max: { x: origin.x + x2, y: origin.y + y2, z: origin.z + z2 },
          count: spanX * spanZ * (y2 - y + 1),
          localMinY: y
        })
      }
    }
  }

  return boxes
}

/**
 * Group boxes into sequential bands by their lowest Y, so bots can work a band
 * in parallel while the build still rises roughly bottom-up.
 *
 * @param {Array} boxes
 * @param {number} bandHeight
 */
function bandBoxes (boxes, bandHeight = 8) {
  const bands = new Map()
  for (const box of boxes) {
    const band = Math.floor(box.localMinY / bandHeight)
    if (!bands.has(band)) bands.set(band, [])
    bands.get(band).push(box)
  }
  return [...bands.keys()].sort((a, b) => a - b).map((k) => bands.get(k))
}

module.exports = { buildBoxes, bandBoxes, FILL_LIMIT }
