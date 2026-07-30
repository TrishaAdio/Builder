'use strict'

/**
 * Blockstate strings look like:
 *   minecraft:stone
 *   minecraft:oak_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]
 */

/**
 * @param {string} str raw palette key
 * @returns {{name: string, props: Record<string,string>}} name without namespace
 */
function parseBlockState (str) {
  const raw = String(str).trim()
  const bracket = raw.indexOf('[')

  let idPart = raw
  const props = {}

  if (bracket !== -1) {
    idPart = raw.slice(0, bracket)
    const close = raw.lastIndexOf(']')
    const body = raw.slice(bracket + 1, close === -1 ? undefined : close)
    if (body.length) {
      for (const pair of body.split(',')) {
        const eq = pair.indexOf('=')
        if (eq === -1) continue
        const key = pair.slice(0, eq).trim()
        const value = pair.slice(eq + 1).trim()
        if (key) props[key] = value
      }
    }
  }

  const colon = idPart.indexOf(':')
  const name = (colon === -1 ? idPart : idPart.slice(colon + 1)).trim()

  return { name, props }
}

/**
 * Rebuild a canonical `namespace:name[k=v,...]` string, suitable for /setblock.
 * Properties are sorted so the output is stable.
 */
function formatBlockState (name, props, { namespace = 'minecraft' } = {}) {
  const bare = name.includes(':') ? name : `${namespace}:${name}`
  const keys = Object.keys(props || {}).sort()
  if (!keys.length) return bare
  const body = keys.map((k) => `${k}=${props[k]}`).join(',')
  return `${bare}[${body}]`
}

/** True when the two prop maps are identical. */
function propsEqual (a, b) {
  const ka = Object.keys(a || {})
  const kb = Object.keys(b || {})
  if (ka.length !== kb.length) return false
  for (const k of ka) if (String(a[k]) !== String(b[k])) return false
  return true
}

module.exports = { parseBlockState, formatBlockState, propsEqual }
