'use strict'

/**
 * Maps a schematic blockstate onto the item a bot must hold to place it, and
 * classifies how the block should be materialised.
 *
 * method:
 *   'skip'    - nothing to do (air)
 *   'command' - no obtainable item, or a block physical placement can never
 *               reproduce; must be written with /setblock
 *   'place'   - has an item: the bot walks there, places it for real, and the
 *               blockstate is corrected afterwards if placement guessed wrong
 */

/**
 * Nothing to place. `__reserved__` is a placeholder some exporters (Axiom and
 * friends) write into empty cells instead of minecraft:air, and treating it as a
 * real block means trying to place one per empty cell in the bounding box.
 */
const AIR = new Set(['air', 'cave_air', 'void_air', '__reserved__', 'structure_void'])

/** Blocks with no item form, or whose item form is named differently. */
const ITEM_OVERRIDES = {
  wall_torch: 'torch',
  soul_wall_torch: 'soul_torch',
  redstone_wall_torch: 'redstone_torch',
  redstone_wire: 'redstone',
  tripwire: 'string',
  cocoa: 'cocoa_beans',
  carrots: 'carrot',
  potatoes: 'potato',
  beetroots: 'beetroot_seeds',
  melon_stem: 'melon_seeds',
  pumpkin_stem: 'pumpkin_seeds',
  attached_melon_stem: 'melon_seeds',
  attached_pumpkin_stem: 'pumpkin_seeds',
  torchflower_crop: 'torchflower_seeds',
  pitcher_crop: 'pitcher_pod',
  sweet_berry_bush: 'sweet_berries',
  kelp_plant: 'kelp',
  tall_seagrass: 'seagrass',
  cave_vines: 'glow_berries',
  cave_vines_plant: 'glow_berries',
  weeping_vines_plant: 'weeping_vines',
  twisting_vines_plant: 'twisting_vines',
  big_dripleaf_stem: 'big_dripleaf',
  bamboo_sapling: 'bamboo',
  frosted_ice: 'ice',
  powder_snow: 'powder_snow_bucket',
  water_cauldron: 'cauldron',
  lava_cauldron: 'cauldron',
  powder_snow_cauldron: 'cauldron',
  candle_cake: 'cake',
  tube_coral_wall_fan: 'tube_coral_fan',
  brain_coral_wall_fan: 'brain_coral_fan',
  bubble_coral_wall_fan: 'bubble_coral_fan',
  fire_coral_wall_fan: 'fire_coral_fan',
  horn_coral_wall_fan: 'horn_coral_fan',
  dead_tube_coral_wall_fan: 'dead_tube_coral_fan',
  dead_brain_coral_wall_fan: 'dead_brain_coral_fan',
  dead_bubble_coral_wall_fan: 'dead_bubble_coral_fan',
  dead_fire_coral_wall_fan: 'dead_fire_coral_fan',
  dead_horn_coral_wall_fan: 'dead_horn_coral_fan'
}

/** Blocks that can only ever be produced by a command. */
const COMMAND_ONLY = new Set([
  'water', 'lava', 'bubble_column', 'fire', 'soul_fire', 'nether_portal',
  'end_portal', 'end_gateway', 'piston_head', 'moving_piston', 'barrier',
  'light', 'structure_void', 'end_portal_frame'
])

/**
 * Suffix rewrites applied when no exact override/item match exists.
 * Order matters: longest suffix first.
 */
const SUFFIX_RULES = [
  ['_wall_hanging_sign', '_hanging_sign'],
  ['_wall_sign', '_sign'],
  ['_wall_banner', '_banner'],
  ['_wall_skull', '_skull'],
  ['_wall_head', '_head']
]

/**
 * @param {import('minecraft-data').IndexedData} mcData
 */
function createItemResolver (mcData) {
  const cache = new Map()

  /**
   * @param {string} name block name without namespace
   * @returns {{item: string|null, method: 'skip'|'place'|'command', note?: string}}
   */
  function resolve (name) {
    if (cache.has(name)) return cache.get(name)
    const result = compute(name)
    cache.set(name, result)
    return result
  }

  function compute (name) {
    if (AIR.has(name)) return { item: null, method: 'skip' }

    if (COMMAND_ONLY.has(name)) {
      return { item: null, method: 'command', note: 'no placeable item' }
    }

    // Potted plants: supply the pot, let the fix-up pass set the exact plant.
    if (name.startsWith('potted_')) {
      return itemOrCommand(name, 'flower_pot')
    }

    const override = ITEM_OVERRIDES[name]
    if (override) return itemOrCommand(name, override)

    if (mcData.itemsByName[name]) {
      return { item: name, method: 'place' }
    }

    for (const [suffix, replacement] of SUFFIX_RULES) {
      if (name.endsWith(suffix)) {
        const candidate = name.slice(0, -suffix.length) + replacement
        if (mcData.itemsByName[candidate]) {
          return { item: candidate, method: 'place' }
        }
      }
    }

    // candle cakes: white_candle_cake -> cake
    if (name.endsWith('_candle_cake')) return itemOrCommand(name, 'cake')

    return { item: null, method: 'command', note: 'no item maps to this block' }
  }

  function itemOrCommand (blockName, itemName) {
    if (mcData.itemsByName[itemName]) return { item: itemName, method: 'place' }
    return { item: null, method: 'command', note: `item ${itemName} unknown` }
  }

  return { resolve }
}

module.exports = { createItemResolver, AIR, COMMAND_ONLY }
