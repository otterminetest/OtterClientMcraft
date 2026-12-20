import { getBlocksArray, getStateToTypeLut, stateIdToTypeId } from '../../core/tracker.js'
import { blockColor } from '../block-esp.js'

// ───────────────────────── Universal Dimension Normalization & Key Helpers ─────────────────────────
export const normalizeDimension = (raw) => {
  if (raw === 0 || raw === '0') return 'overworld'
  if (raw === -1 || raw === '-1') return 'the_nether'
  if (raw === 1 || raw === '1') return 'the_end'

  const s = String(raw ?? 'overworld').trim()
  if (!s) return 'overworld'

  if (s.startsWith('minecraft:')) {
    const sub = s.slice(10)
    if (sub === 'overworld_caves') return 'overworld'
    return sub || 'overworld'
  }
  return s
}

export const getDimensionFamily = (dim) => {
  const d = String(dim || 'overworld').toLowerCase()
  if (d === 'the_nether' || /(^|[_:/-])(nether|hell|inferno)($|[_:/-])/.test(d)) return 'nether'
  if (d === 'the_end' || /(^|[_:/-])end($|[_:/-])/.test(d)) return 'end'
  if (d === 'overworld') return 'overworld'
  return 'custom'
}

export const formatDimensionName = (dim) => {
  const d = normalizeDimension(dim)
  if (d === 'overworld') return 'Overworld'
  if (d === 'the_nether') return 'The Nether'
  if (d === 'the_end') return 'The End'
  return d
    .replace(/^[^:]+:/, (ns) => ns.slice(0, -1) + ': ')
    .split(/[_/-]+/)
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join(' ')
}

export const makeChunkKey = (dim, cx, cz) => `${dim}:${cx},${cz}`

export const parseChunkKey = (ck) => {
  const str = String(ck)
  const idx = str.lastIndexOf(':')
  if (idx < 0) return { d: 'overworld', cx: 0, cz: 0 }
  const d = str.slice(0, idx)
  const comma = str.indexOf(',', idx + 1)
  if (comma < 0) return { d, cx: 0, cz: 0 }
  return {
    d,
    cx: Number(str.slice(idx + 1, comma)),
    cz: Number(str.slice(comma + 1)),
  }
}

export const makeBlockKey = (dim, x, y, z) => `${dim}:${x},${y},${z}`

// ───────────────────────── Per-Dimension Block Classification Rules ─────────────────────────
export const AIR_RE = /^(air|cave_air|void_air)$/

export const STORAGE_RULES = [
  { label: 'Chest',         color: '#ffcc33', match: n => n === 'chest' },
  { label: 'Trapped Chest', color: '#ff7733', match: n => n === 'trapped_chest' },
  { label: 'Copper Chest',  color: '#d97a4b', match: n => n.endsWith('_chest') && !['chest', 'trapped_chest', 'ender_chest'].includes(n) },
  { label: 'Ender Chest',   color: '#2dd4bf', match: n => n === 'ender_chest' },
  { label: 'Shulker Box',   color: '#ff66cc', match: n => n.endsWith('shulker_box') },
  { label: 'Barrel',        color: '#d9a066', match: n => n === 'barrel' },
  { label: 'Hopper',        color: '#66ccff', match: n => n === 'hopper' },
  { label: 'Furnace',       color: '#bbbbbb', match: n => n === 'furnace' || n === 'blast_furnace' || n === 'smoker' },
  { label: 'Dispenser',     color: '#66ffcc', match: n => n === 'dispenser' || n === 'dropper' || n === 'crafter' },
  { label: 'Brewing Stand', color: '#ff9966', match: n => n === 'brewing_stand' },
  { label: 'Spawner/Vault', color: '#ff4444', match: n => n === 'spawner' || n === 'trial_spawner' || n === 'vault' },
]

const BED_RE = /_bed$/
const PORTAL_RE = /^(nether_portal|end_portal|end_portal_frame|end_gateway)$/

const UNIVERSAL_UTILITY_RE = /_button$|_pressure_plate$|_sign$|_wall_sign$|_hanging_sign$|_wall_hanging_sign$|_banner$|_wall_banner$|^(beacon|conduit|respawn_anchor|lodestone|enchanting_table|anvil|chipped_anvil|damaged_anvil|crafting_table|smithing_table|cartography_table|fletching_table|loom|lectern|grindstone|stonecutter|composter|jukebox|note_block|sponge|wet_sponge|tnt|piston|sticky_piston|piston_head|observer|repeater|comparator|redstone_wire|redstone_torch|redstone_wall_torch|redstone_lamp|redstone_block|target|daylight_detector|lever|tripwire_hook|tripwire|powered_rail|detector_rail|activator_rail|scaffolding|lightning_rod|chiseled_bookshelf|decorated_pot|dragon_egg|heavy_core)$/

const UNIVERSAL_BUILD_RE = /_concrete$|_concrete_powder$|_glazed_terracotta$|_carpet$|^glass$|^glass_pane$|^tinted_glass$|^bookshelf$|^sea_lantern$|^jack_o_lantern$|_froglight$|^bricks$|^brick_stairs$|^brick_slab$|^brick_wall$|^iron_block$|^diamond_block$|^emerald_block$|^netherite_block$|^lapis_block$|^coal_block$/

const OVERWORLD_UTILITY_RE = /^(cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|bell|rail|ladder|end_rod)$/
const OVERWORLD_BUILD_RE = /_stained_glass$|_stained_glass_pane$|_planks$|_door$|_trapdoor$|_fence$|_fence_gate$|_wool$|^(cobblestone|mossy_cobblestone|stone_bricks|mossy_stone_bricks|smooth_stone|smooth_quartz|quartz_block|quartz_bricks|quartz_pillar|purpur_block|purpur_pillar|end_stone_bricks|nether_bricks|red_nether_bricks|prismarine_bricks|dark_prismarine|torch|wall_torch|lantern|iron_bars|gold_block|farmland)$|^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|bamboo|pale_oak|crimson|warped|cobblestone|mossy_cobblestone|stone_brick|mossy_stone_brick|smooth_stone|quartz|smooth_quartz|purpur|nether_brick|red_nether_brick|prismarine_brick|dark_prismarine)_(stairs|slab|wall)$/

const NETHER_NATURAL_EXCLUDE_RE = /^nether_brick|^red_nether_brick|blackstone|basalt|^soul_torch$|^soul_wall_torch$|^soul_lantern$|^chain$|^gold_block$|^bell$|^iron_bars$|^stone_bricks$|^cracked_stone_bricks$|^chiseled_stone_bricks$|^mossy_stone_bricks$|^stone_brick_|^crimson_nylium$|^warped_nylium$/
const NETHER_UTILITY_RE = /^(cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|rail|ladder|end_rod)$/
const NETHER_BUILD_RE = /_stained_glass$|_stained_glass_pane$|_wool$|^(packed_ice|blue_ice|ice|cobblestone|mossy_cobblestone|cobbled_deepslate|dirt|grass_block|farmland|smooth_stone|smooth_quartz|quartz_bricks|purpur_block|purpur_pillar|end_stone_bricks|prismarine|prismarine_bricks|dark_prismarine|torch|wall_torch|lantern)$|^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|bamboo|pale_oak)_(planks|stairs|slab|fence|fence_gate|door|trapdoor|log|wood)$|^(cobblestone|cobbled_deepslate|smooth_stone|smooth_quartz|purpur|end_stone_brick|prismarine|prismarine_brick|dark_prismarine)_(stairs|slab|wall)$/

const END_NATURAL_EXCLUDE_RE = /^purpur_|^end_stone|^end_rod$|^magenta_stained_glass|^magenta_wall_banner$|^magenta_banner$|^iron_bars$|^obsidian$|^bedrock$/
const END_UTILITY_RE = /^(cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|bell|rail|ladder)$/
const END_BUILD_RE = /_leaves$|_planks$|_door$|_trapdoor$|_fence$|_fence_gate$|_wool$|_stained_glass$|_stained_glass_pane$|_stairs$|_slab$|_wall$|^(cobblestone|mossy_cobblestone|cobbled_deepslate|netherrack|dirt|grass_block|farmland|stone|smooth_stone|stone_bricks|mossy_stone_bricks|packed_ice|blue_ice|quartz_block|quartz_bricks|smooth_quartz|nether_bricks|prismarine_bricks|dark_prismarine|torch|wall_torch|soul_torch|soul_wall_torch|lantern|soul_lantern|gold_block)$/

export const KIND_NONE = 0
export const KIND_STORAGE = 1
export const KIND_BED = 2
export const KIND_PORTAL = 3
export const KIND_PLAYER_UTILITY = 4
export const KIND_PLAYER_BUILD = 5
export const KIND_NETHER_ROOF_ONLY = 6

const familyCache = new Map()
let cachedBlockCount = 0
let cachedLutRef = null

const classifyPlayerBlockForFamily = (name, family) => {
  if (family === 'nether') {
    if (name === 'obsidian' || name === 'crying_obsidian') return 'nether_roof'
    if (NETHER_NATURAL_EXCLUDE_RE.test(name)) return null
    if (UNIVERSAL_UTILITY_RE.test(name) || NETHER_UTILITY_RE.test(name)) return 'utility'
    if (UNIVERSAL_BUILD_RE.test(name) || NETHER_BUILD_RE.test(name)) return 'build'
    return null
  }

  if (family === 'end') {
    if (END_NATURAL_EXCLUDE_RE.test(name)) return null
    if (UNIVERSAL_UTILITY_RE.test(name) || END_UTILITY_RE.test(name)) return 'utility'
    if (UNIVERSAL_BUILD_RE.test(name) || END_BUILD_RE.test(name)) return 'build'
    return null
  }

  if (UNIVERSAL_UTILITY_RE.test(name) || OVERWORLD_UTILITY_RE.test(name)) return 'utility'
  if (UNIVERSAL_BUILD_RE.test(name) || OVERWORLD_BUILD_RE.test(name)) return 'build'
  return null
}

export const getDimensionScannerProfile = (dim) => {
  const blocks = getBlocksArray()
  if (!blocks.length) return null
  const stateToType = getStateToTypeLut()

  // Invalidate cached profiles whenever registry block count OR stateToTypeLut instance updates
  if (blocks.length !== cachedBlockCount || stateToType !== cachedLutRef) {
    familyCache.clear()
    cachedBlockCount = blocks.length
    cachedLutRef = stateToType
  }

  const family = getDimensionFamily(dim)
  if (familyCache.has(family)) return familyCache.get(family)

  let maxTypeId = 0
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].id > maxTypeId) maxTypeId = blocks[i].id
  }

  const typeKindLut = new Uint8Array(maxTypeId + 1)
  const metaById = new Array(maxTypeId + 1)

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    const n = b.name
    if (!n || AIR_RE.test(n)) continue

    const st = STORAGE_RULES.find(r => r.match(n))
    if (st) {
      typeKindLut[b.id] = KIND_STORAGE
      metaById[b.id] = {
        type: n,
        label: st.label,
        color: st.color === '#ff66cc' ? blockColor(n) : st.color,
      }
      continue
    }

    if (BED_RE.test(n)) {
      typeKindLut[b.id] = KIND_BED
      metaById[b.id] = { type: n, color: blockColor(n) }
      continue
    }

    if (PORTAL_RE.test(n)) {
      typeKindLut[b.id] = KIND_PORTAL
      metaById[b.id] = { type: n, color: '#b266ff' }
      continue
    }

    const pCat = classifyPlayerBlockForFamily(n, family)
    if (pCat === 'nether_roof') {
      typeKindLut[b.id] = KIND_NETHER_ROOF_ONLY
      metaById[b.id] = { type: n, cat: 'build', color: blockColor(n) }
    } else if (pCat === 'utility') {
      typeKindLut[b.id] = KIND_PLAYER_UTILITY
      metaById[b.id] = { type: n, cat: 'utility', color: blockColor(n) }
    } else if (pCat === 'build') {
      typeKindLut[b.id] = KIND_PLAYER_BUILD
      metaById[b.id] = { type: n, cat: 'build', color: blockColor(n) }
    }
  }

  let stateKindLut = null
  if (stateToType) {
    stateKindLut = new Uint8Array(stateToType.length)
    for (let s = 1; s < stateToType.length; s++) {
      const tid = stateToType[s]
      if (tid <= maxTypeId) stateKindLut[s] = typeKindLut[tid]
    }
  }

  const profile = {
    family,
    isCustomFamily: family === 'custom',
    typeKindLut,
    stateKindLut,
    stateToType,
    metaById,
    resolveStateTypeId: (sid) => stateIdToTypeId(sid),
  }

  familyCache.set(family, profile)
  return profile
}
