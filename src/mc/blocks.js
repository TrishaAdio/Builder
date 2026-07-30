'use strict'

/**
 * Resolves a schematic blockstate (name + property map) to a concrete stateId
 * for the server's Minecraft version.
 *
 * Minecraft packs block properties into a single state id: iterating the
 * property list in declaration order, the last property varies fastest:
 *
 *   offset = 0
 *   for each property: offset = offset * numValues + valueIndex
 *   stateId = block.minStateId + offset
 *
 * Booleans are ordered [true, false], which is why `waterlogged=true` sits at
 * index 0. Verified against oak_stairs in 1.21.4 (minStateId 2929, default
 * 2940 = facing=north,half=bottom,shape=straight,waterlogged=false -> +11).
 */

/**
 * @param {import('minecraft-data').IndexedData} mcData
 */
function createBlockIndex (mcData) {
  const cache = new Map()

  /**
   * @param {string} name block name, no namespace
   * @param {Record<string,string>} props
   * @returns {{
   *   ok: boolean,
   *   stateId: number|null,
   *   blockId: number|null,
   *   unknownBlock?: boolean,
   *   unknownProps?: string[],
   *   badValues?: string[]
   * }}
   */
  function stateIdFor (name, props) {
    const key = `${name}|${serialiseProps(props)}`
    const hit = cache.get(key)
    if (hit) return hit
    const result = compute(name, props)
    cache.set(key, result)
    return result
  }

  function compute (name, props) {
    const block = mcData.blocksByName[name]
    if (!block) {
      return { ok: false, stateId: null, blockId: null, unknownBlock: true }
    }

    const states = block.states || []
    const base = block.minStateId ?? block.defaultState ?? null

    if (!states.length || base === null) {
      return { ok: true, stateId: block.defaultState ?? base, blockId: block.id }
    }

    const unknownProps = []
    const badValues = []
    let offset = 0

    for (const state of states) {
      const numValues = state.num_values ?? valuesOf(state).length
      const raw = props ? props[state.name] : undefined
      let index = 0

      if (raw === undefined) {
        // Property absent from the schematic: use the block's default.
        index = defaultIndexFor(block, states, state)
      } else {
        index = indexOfValue(state, String(raw))
        if (index === -1) {
          badValues.push(`${state.name}=${raw}`)
          index = defaultIndexFor(block, states, state)
        }
      }

      offset = offset * numValues + index
    }

    // Properties the schematic supplied that this version does not have.
    for (const key of Object.keys(props || {})) {
      if (!states.some((s) => s.name === key)) unknownProps.push(key)
    }

    const stateId = base + offset
    const inRange = block.maxStateId === undefined || stateId <= block.maxStateId

    return {
      ok: inRange && !badValues.length,
      stateId: inRange ? stateId : block.defaultState,
      blockId: block.id,
      unknownProps: unknownProps.length ? unknownProps : undefined,
      badValues: badValues.length ? badValues : undefined
    }
  }

  /** Decode the block's defaultState back into per-property indices. */
  function defaultIndexFor (block, states, target) {
    const base = block.minStateId
    const def = block.defaultState
    if (base === undefined || def === undefined) return 0

    let remainder = def - base
    // Walk the properties right-to-left, peeling off each radix.
    for (let i = states.length - 1; i >= 0; i--) {
      const state = states[i]
      const numValues = state.num_values ?? valuesOf(state).length
      const index = remainder % numValues
      remainder = Math.floor(remainder / numValues)
      if (state.name === target.name) return index
    }
    return 0
  }

  function valuesOf (state) {
    if (state.type === 'bool') return ['true', 'false']
    if (state.values) return state.values.map(String)
    if (state.type === 'int') {
      return Array.from({ length: state.num_values }, (_, i) => String(i))
    }
    return []
  }

  function indexOfValue (state, value) {
    return valuesOf(state).indexOf(value)
  }

  /**
   * Check a whole schematic palette against this version.
   * @param {{palette: Array<{name:string,props:object,state:string}>}} schematic
   */
  function validatePalette (schematic) {
    const problems = []
    for (const entry of schematic.palette) {
      if (!entry || entry.method === 'skip') continue
      const res = stateIdFor(entry.name, entry.props)
      entry.stateId = res.stateId
      if (res.unknownBlock) {
        // The schematic came from a newer Minecraft than the server. Skip these
        // outright: attempting them would issue one doomed command per block.
        entry.method = 'skip'
        entry.unsupported = true
        problems.push({ state: entry.state, issue: 'unknown block on this version, skipped' })
      } else if (res.badValues) {
        problems.push({ state: entry.state, issue: `unsupported value ${res.badValues.join(', ')}` })
      } else if (res.unknownProps) {
        problems.push({ state: entry.state, issue: `ignored property ${res.unknownProps.join(', ')}` })
      }
    }
    return problems
  }

  return { stateIdFor, validatePalette }
}

/**
 * Properties the server derives from context rather than storing as given.
 *
 * Fence and wall connections, leaf distance, redstone power and stair/rail shape
 * are all recalculated on block update, so a schematic's value for them cannot be
 * forced and must not count as a mismatch.
 */
const DERIVED_PROPS = new Set([
  'north', 'south', 'east', 'west', 'up', 'down',
  'distance', 'power', 'powered', 'lit', 'shape',
  'attached', 'disarmed', 'triggered', 'signal_fire', 'bottom'
])

/**
 * Does the world block match what the schematic asked for, ignoring properties
 * the server owns?
 *
 * @param {import('prismarine-block').Block|null} actual
 * @param {{name:string, props:object, stateId?:number}} entry
 */
function sameBlock (actual, entry) {
  if (!actual) return false
  if (actual.name !== entry.name) return false
  if (entry.stateId !== undefined && actual.stateId === entry.stateId) return true

  const want = entry.props || {}
  let got = {}
  try {
    got = typeof actual.getProperties === 'function' ? actual.getProperties() : {}
  } catch {
    return false
  }

  for (const [key, value] of Object.entries(want)) {
    if (DERIVED_PROPS.has(key)) continue
    if (String(got[key]) !== String(value)) return false
  }
  return true
}

function serialiseProps (props) {
  const keys = Object.keys(props || {}).sort()
  return keys.map((k) => `${k}=${props[k]}`).join(',')
}

module.exports = { createBlockIndex, sameBlock, DERIVED_PROPS }
