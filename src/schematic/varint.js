'use strict'

/**
 * Sponge schematics store the block index array as a ByteArray of LEB128
 * varints (one varint per block, in x + z*Width + y*Width*Length order).
 */

/**
 * Decode a packed varint byte array into an Int32Array of `expected` entries.
 * @param {Uint8Array|Buffer|number[]} bytes raw (possibly signed) bytes
 * @param {number} expected number of entries we should end up with
 * @returns {Int32Array}
 */
function decodeVarintArray (bytes, expected) {
  const buf = toUint8(bytes)
  const out = new Int32Array(expected)
  let i = 0 // byte cursor
  let n = 0 // entry cursor

  while (i < buf.length && n < expected) {
    let value = 0
    let shift = 0
    let byte

    do {
      if (i >= buf.length) {
        throw new Error(`varint array truncated at entry ${n}/${expected}`)
      }
      byte = buf[i++]
      value |= (byte & 0x7f) << shift
      shift += 7
      if (shift > 35) throw new Error(`varint too long at entry ${n}`)
    } while ((byte & 0x80) !== 0)

    out[n++] = value
  }

  if (n !== expected) {
    throw new Error(`varint array holds ${n} entries, expected ${expected}`)
  }
  return out
}

/** Normalise Buffer / signed number[] / Uint8Array into a Uint8Array. */
function toUint8 (bytes) {
  if (bytes instanceof Uint8Array) return bytes
  if (Array.isArray(bytes)) {
    const out = new Uint8Array(bytes.length)
    for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] & 0xff
    return out
  }
  if (bytes && typeof bytes === 'object' && Array.isArray(bytes.value)) {
    return toUint8(bytes.value)
  }
  throw new Error('unsupported byte array representation')
}

/**
 * Encode integers into a packed LEB128 varint byte array.
 * @param {Iterable<number>} values
 * @returns {number[]} signed bytes, ready for an NBT ByteArray
 */
function encodeVarintArray (values) {
  const out = []
  for (const value of values) {
    let v = value >>> 0
    while (true) {
      if ((v & ~0x7f) === 0) {
        out.push(v << 24 >> 24)
        break
      }
      out.push((((v & 0x7f) | 0x80) << 24) >> 24)
      v >>>= 7
    }
  }
  return out
}

module.exports = { decodeVarintArray, encodeVarintArray, toUint8 }
