'use strict'

/**
 * Minimal legacy (pre-1.13, "MCEdit .schematic") numeric id -> modern block
 * name table, covering the blocks that actually show up in builds.
 *
 * A value is either:
 *   - a string: the block name, metadata ignored
 *   - an array: indexed by metadata (holes fall back to index 0)
 *   - a function: (meta) => blockstate string
 *
 * Anything absent is reported to the user as unmapped rather than guessed at.
 */

const WOOD = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak']
const COLORS = [
  'white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray',
  'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'
]

const STAIR_FACING = ['east', 'west', 'south', 'north']

/** Legacy stairs: low 2 bits = facing, bit 0x4 = upside down. */
function stairs (name) {
  return (meta) => {
    const facing = STAIR_FACING[meta & 0x3]
    const half = (meta & 0x4) ? 'top' : 'bottom'
    return `${name}[facing=${facing},half=${half},shape=straight,waterlogged=false]`
  }
}

/** Legacy slabs: bit 0x8 = top half. */
function slab (name) {
  return (meta) => {
    const type = (meta & 0x8) ? 'top' : 'bottom'
    return `${name}[type=${type},waterlogged=false]`
  }
}

/** Legacy logs: low 2 bits = variant, bits 0xC = axis. */
function log (names) {
  return (meta) => {
    const name = names[meta & 0x3] || names[0]
    const axisBits = (meta & 0xc) >> 2
    const axis = axisBits === 0 ? 'y' : axisBits === 1 ? 'x' : axisBits === 2 ? 'z' : 'y'
    if (axisBits === 3) return `${name}` // all-bark variant, closest is the plain log
    return `${name}[axis=${axis}]`
  }
}

const LEGACY_IDS = {
  0: 'air',
  1: ['stone', 'granite', 'polished_granite', 'diorite', 'polished_diorite', 'andesite', 'polished_andesite'],
  2: 'grass_block',
  3: ['dirt', 'coarse_dirt', 'podzol'],
  4: 'cobblestone',
  5: WOOD.map((w) => `${w}_planks`),
  6: WOOD.map((w) => `${w}_sapling`),
  7: 'bedrock',
  8: 'water',
  9: 'water',
  10: 'lava',
  11: 'lava',
  12: ['sand', 'red_sand'],
  13: 'gravel',
  14: 'gold_ore',
  15: 'iron_ore',
  16: 'coal_ore',
  17: log(['oak_log', 'spruce_log', 'birch_log', 'jungle_log']),
  18: ['oak_leaves', 'spruce_leaves', 'birch_leaves', 'jungle_leaves'],
  19: ['sponge', 'wet_sponge'],
  20: 'glass',
  21: 'lapis_ore',
  22: 'lapis_block',
  23: 'dispenser',
  24: ['sandstone', 'chiseled_sandstone', 'cut_sandstone'],
  25: 'note_block',
  27: 'powered_rail',
  28: 'detector_rail',
  29: 'sticky_piston',
  30: 'cobweb',
  31: ['short_grass', 'short_grass', 'fern'],
  32: 'dead_bush',
  33: 'piston',
  35: COLORS.map((c) => `${c}_wool`),
  37: 'dandelion',
  38: ['poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip', 'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy'],
  39: 'brown_mushroom',
  40: 'red_mushroom',
  41: 'gold_block',
  42: 'iron_block',
  43: ['smooth_stone_slab', 'sandstone_slab', 'oak_slab', 'cobblestone_slab', 'brick_slab', 'stone_brick_slab', 'nether_brick_slab', 'quartz_slab'],
  44: slab('smooth_stone_slab'),
  45: 'bricks',
  46: 'tnt',
  47: 'bookshelf',
  48: 'mossy_cobblestone',
  49: 'obsidian',
  50: 'torch',
  53: stairs('oak_stairs'),
  54: 'chest',
  56: 'diamond_ore',
  57: 'diamond_block',
  58: 'crafting_table',
  60: 'farmland',
  61: 'furnace',
  62: 'furnace',
  65: 'ladder',
  66: 'rail',
  67: stairs('cobblestone_stairs'),
  73: 'redstone_ore',
  74: 'redstone_ore',
  78: 'snow',
  79: 'ice',
  80: 'snow_block',
  81: 'cactus',
  82: 'clay',
  84: 'jukebox',
  85: 'oak_fence',
  86: 'carved_pumpkin',
  87: 'netherrack',
  88: 'soul_sand',
  89: 'glowstone',
  91: 'jack_o_lantern',
  95: COLORS.map((c) => `${c}_stained_glass`),
  98: ['stone_bricks', 'mossy_stone_bricks', 'cracked_stone_bricks', 'chiseled_stone_bricks'],
  101: 'iron_bars',
  102: 'glass_pane',
  103: 'melon',
  108: stairs('brick_stairs'),
  109: stairs('stone_brick_stairs'),
  110: 'mycelium',
  112: 'nether_bricks',
  113: 'nether_brick_fence',
  114: stairs('nether_brick_stairs'),
  121: 'end_stone',
  123: 'redstone_lamp',
  124: 'redstone_lamp',
  125: WOOD.map((w) => `${w}_planks`),
  126: WOOD.map((w) => slab(`${w}_slab`)(0)),
  128: stairs('sandstone_stairs'),
  129: 'emerald_ore',
  133: 'emerald_block',
  134: stairs('spruce_stairs'),
  135: stairs('birch_stairs'),
  136: stairs('jungle_stairs'),
  137: 'command_block',
  138: 'beacon',
  139: ['cobblestone_wall', 'mossy_cobblestone_wall'],
  152: 'redstone_block',
  153: 'nether_quartz_ore',
  155: ['quartz_block', 'chiseled_quartz_block', 'quartz_pillar'],
  156: stairs('quartz_stairs'),
  159: COLORS.map((c) => `${c}_terracotta`),
  160: COLORS.map((c) => `${c}_stained_glass_pane`),
  161: ['acacia_leaves', 'dark_oak_leaves'],
  162: log(['acacia_log', 'dark_oak_log']),
  163: stairs('acacia_stairs'),
  164: stairs('dark_oak_stairs'),
  165: 'slime_block',
  168: ['prismarine', 'prismarine_bricks', 'dark_prismarine'],
  169: 'sea_lantern',
  170: 'hay_block',
  172: 'terracotta',
  173: 'coal_block',
  174: 'packed_ice',
  179: ['red_sandstone', 'chiseled_red_sandstone', 'cut_red_sandstone'],
  180: stairs('red_sandstone_stairs'),
  181: slab('red_sandstone_slab'),
  182: slab('red_sandstone_slab'),
  188: 'spruce_fence',
  189: 'birch_fence',
  190: 'jungle_fence',
  191: 'dark_oak_fence',
  192: 'acacia_fence',
  201: 'purpur_block',
  202: 'purpur_pillar',
  203: stairs('purpur_stairs'),
  204: slab('purpur_slab'),
  205: slab('purpur_slab'),
  206: 'end_stone_bricks',
  208: 'dirt_path',
  212: 'frosted_ice',
  213: 'magma_block',
  214: 'nether_wart_block',
  215: 'red_nether_bricks',
  216: 'bone_block',
  219: 'white_shulker_box',
  235: 'white_glazed_terracotta',
  251: COLORS.map((c) => `${c}_concrete`),
  252: COLORS.map((c) => `${c}_concrete_powder`)
}

/**
 * Resolve a legacy id/meta pair to a modern blockstate string.
 * @returns {string|null} null when unmapped
 */
function resolveLegacy (id, meta = 0) {
  const entry = LEGACY_IDS[id]
  if (entry === undefined) return null
  if (typeof entry === 'function') return entry(meta)
  if (Array.isArray(entry)) return entry[meta] || entry[0] || null
  return entry
}

module.exports = { resolveLegacy, LEGACY_IDS }
