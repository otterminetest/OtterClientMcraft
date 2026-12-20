import { defineModule } from '../core/module.js'
import { state, hash } from '../core/state.js'
import { makeTracker, getBlocksArray } from '../core/tracker.js'
import { getViewPos } from '../core/camera.js'
import { drawItems } from '../core/render.js'
import { shouldHidePortalBlock } from './portal-tracker.js'

const DYES = { white: '#e9ecec', orange: '#f07613', magenta: '#bd44b3', light_blue: '#3aafd9', yellow: '#f8c627', lime: '#70b919', pink: '#ed8dac', gray: '#3e4447', light_gray: '#8e8e86', cyan: '#158991', purple: '#792aac', blue: '#35399d', brown: '#724728', green: '#546d1b', red: '#a12722', black: '#141519' }
const PALETTE = [
  [/nether_portal/, '#b266ff'],
  [/diamond/, '#4aedd9'], [/emerald/, '#17dd62'], [/lapis/, '#1f4fb3'], [/redstone/, '#ff2a2a'], [/gold/, '#fcee4b'],
  [/copper/, '#c76a4b'], [/iron/, '#d8af93'], [/coal/, '#2a2a2a'], [/quartz/, '#e6ddd3'], [/ancient_debris|netherite/, '#654740'],
  [/amethyst/, '#a06ad6'], [/spawner|vault|sculk/, '#0f3b47'], [/tnt/, '#d13a3a'],
  [/water|bubble/, '#3f76e4'], [/lava|magma/, '#d45a12'], [/fire|campfire|torch|lantern|glowstone|shroomlight/, '#ffb53c'],
  [/obsidian|crying/, '#2a1a3f'], [/bedrock/, '#555555'], [/end_stone|end_rod|end_portal/, '#e0e39d'], [/purpur|chorus|end_/, '#a67fa6'],
  [/netherrack|nether_brick|nether_wart|crimson/, '#7b2a2a'], [/warped/, '#167e86'], [/soul/, '#5a4538'], [/basalt|blackstone|deepslate|tuff/, '#44444a'],
  [/sand/, '#dbcf9e'], [/granite/, '#9a6a58'], [/diorite|calcite|dripstone_block/, '#c6c5c6'], [/andesite|stone|gravel|cobble/, '#8a8a8a'],
  [/snow|ice|frost/, '#dff4ff'], [/glass|crystal/, '#c8f0f0'], [/prismarine|conduit|sponge/, '#5faa9d'],
  [/grass|moss|leaves|fern|vine|lily|azalea|flower|sapling|bush|kelp|seagrass|cactus|bamboo|sugar_cane|melon|stem/, '#5aa638'],
  [/pumpkin|carved|jack/, '#c77616'], [/hay|wheat|bee|honey/, '#f1b530'],
  [/dirt|podzol|mud|rooted|farmland|clay|terracotta|brick/, '#8c5a3c'], [/mycelium|mushroom|nylium/, '#6f5a7a'],
  [/log|wood|planks|hyphae|door|fence|stairs|slab|trapdoor|bookshelf|barrel|chest|crafting|lectern|loom|sign|ladder|scaffold|composter|oak|spruce|birch|jungle|acacia|mangrove|cherry/, '#9f7a4e'],
  [/wool|carpet|bed/, '#e9ecec'],
]

export const blockColor = (name) => {
  const dye = name.match(/^(white|orange|magenta|light_blue|yellow|lime|pink|gray|light_gray|cyan|purple|blue|brown|green|red|black)_/)
  if (dye) return DYES[dye[1]]
  for (const [re, c] of PALETTE) if (re.test(name)) return c
  return `hsl(${hash(name) % 360},60%,60%)`
}

const resolveBlockIds = (text) => {
  const ids = new Map()
  const blocks = getBlocksArray()
  if (!blocks.length) return ids
  const byName = new Map(blocks.map(b => [b.name, b]))
  const add = (b) => { if (b) ids.set(b.id, { color: blockColor(b.name), isPortal: b.name === 'nether_portal' }) }
  for (let tok of String(text).split(',')) {
    tok = tok.trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_')
    if (!tok) continue
    if (tok === 'ores') { for (const b of blocks) if (/_ore$|^ancient_debris$/.test(b.name)) add(b); continue }
    if (tok.includes('*')) { const re = new RegExp('^' + tok.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'); for (const b of blocks) if (re.test(b.name)) add(b); continue }
    add(byName.get(tok))
  }
  return ids
}

const blockEsp = defineModule({
  id: 'block-esp', name: 'BlockESP', category: 'Render',
  description: 'Color-matched target block outlines',
  settings: [
    { key: 'blocks', name: 'Blocks', type: 'text', width: 300, default: 'diamond_ore, deepslate_diamond_ore, ancient_debris, nether_portal', description: 'Block IDs, "ores" macro, or "*" wildcards (e.g. *_ore)' },
    { name: 'Add looked-at block', type: 'button', text: 'Add', description: 'Append crosshair target block', action: (m) => {
      const b = state.bot?.mouse?.cursorBlock ?? state.bot?.blockAtCursor?.(6)
      if (!b || b.name === 'air') return
      const list = m.s.blocks.split(',').map(s => s.trim()).filter(Boolean)
      if (!list.includes(b.name)) list.push(b.name)
      m.s.blocks = list.join(', ')
    } },
    { key: 'range', name: 'Range (X/Z)', type: 'number', min: 8, max: 160, step: 4, default: 64, description: 'Horizontal scan radius (full Y height)' },
    { key: 'max', name: 'Max blocks', type: 'number', min: 50, max: 5000, step: 50, default: 1500, description: 'Render cap (nearest first)' },
    { key: 'lineWidth', name: 'Line width', type: 'number', min: 0.5, max: 4, step: 0.5, default: 1 },
    { key: 'alpha', name: 'Opacity', type: 'number', min: 0.1, max: 1, step: 0.05, default: 0.85 },
    { key: 'fill', name: 'Fill', type: 'bool', default: false },
    { key: 'fillAlpha', name: 'Fill opacity', type: 'number', min: 0.05, max: 0.6, step: 0.05, default: 0.12 },
    { key: 'tracers', name: 'Tracers', type: 'bool', default: false },
  ],
  info: () => tracker.tracked.size,
  onChange: (m, k) => { if (!state.bot) return; if (k === 'blocks') tracker.rebuild(); else tracker.rescan() },
  onEnable: () => tracker.start(),
  onDisable: () => tracker.stop(),
  render: (m, toClip) => {
    const S = m.s
    const me = getViewPos()
    const items = []
    for (const b of tracker.tracked.values()) {
      if (b.v.isPortal && shouldHidePortalBlock(b.x, b.y, b.z)) continue
      if (Math.hypot(b.x + 0.5 - me.x, b.z + 0.5 - me.z) > S.range) continue
      items.push({ x0: b.x, y0: b.y, z0: b.z, x1: b.x + 1, y1: b.y + 1, z1: b.z + 1, color: b.v.color })
    }
    drawItems(toClip, items, { lineWidth: S.lineWidth, alpha: S.alpha, fill: S.fill, fillAlpha: S.fillAlpha, tracers: S.tracers })
  },
})

const tracker = makeTracker(blockEsp, {
  range: () => blockEsp.s.range,
  max: () => blockEsp.s.max,
  build: (t) => { t.ids = resolveBlockIds(blockEsp.s.blocks) },
})

export default blockEsp