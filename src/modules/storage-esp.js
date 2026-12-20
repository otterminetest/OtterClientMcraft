import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'
import { makeTracker, getBlocksArray } from '../core/tracker.js'
import { getViewPos } from '../core/camera.js'
import { drawItems, drawLabels } from '../core/render.js'

const BLOCKS = [
  { id: 'chest',     label: 'Chest',         color: '#ffcc33', def: true,  match: n => n === 'chest' || n === 'trapped_chest' || (n.endsWith('_chest') && n !== 'ender_chest') },
  { id: 'ender',     label: 'Ender Chest',   color: '#b266ff', def: true,  match: n => n === 'ender_chest' },
  { id: 'barrel',    label: 'Barrel',        color: '#d9a066', def: true,  match: n => n === 'barrel' },
  { id: 'shulker',   label: 'Shulker Box',   color: '#ff66cc', def: true,  match: n => n.endsWith('shulker_box') },
  { id: 'furnace',   label: 'Furnace',       color: '#bbbbbb', def: false, match: n => ['furnace', 'blast_furnace', 'smoker'].includes(n) },
  { id: 'hopper',    label: 'Hopper',        color: '#66ccff', def: false, match: n => n === 'hopper' },
  { id: 'dispenser', label: 'Dispenser',     color: '#66ffcc', def: false, match: n => n === 'dispenser' || n === 'dropper' },
  { id: 'brewing',   label: 'Brewing Stand', color: '#ff9966', def: false, match: n => n === 'brewing_stand' },
  { id: 'pot',       label: 'Pot/Bookshelf', color: '#99ff99', def: false, match: n => n === 'decorated_pot' || n === 'chiseled_bookshelf' },
  { id: 'spawner',   label: 'Spawner/Vault', color: '#ff4444', def: false, match: n => ['spawner', 'trial_spawner', 'vault'].includes(n) },
]
const ENTS = [
  { id: 'cart', label: 'Chest Cart', color: '#ffcc33', def: true, match: n => n === 'chest_minecart' || n === 'hopper_minecart' },
  { id: 'boat', label: 'Chest Boat', color: '#d9a066', def: true, match: n => /chest_boat|chest_raft/.test(n) },
]

const esp = defineModule({
  id: 'storage-esp', name: 'StorageESP', category: 'Render', default: true, bind: 'KeyJ',
  description: 'Container & storage ESP through walls',
  settings: [
    { key: 'range', name: 'Range (X/Z)', type: 'number', min: 8, max: 160, step: 4, default: 64, description: 'Horizontal scan radius (full Y height)' },
    { key: 'lineWidth', name: 'Line width', type: 'number', min: 0.5, max: 4, step: 0.5, default: 1.5 },
    { key: 'labels', name: 'Labels', type: 'bool', default: true },
    { key: 'distance', name: 'Distance', type: 'bool', default: true },
    { key: 'tracers', name: 'Tracers', type: 'bool', default: false, description: 'Crosshair tracer lines' },
    { key: 'fill', name: 'Fill', type: 'bool', default: false },
    { key: 'fillAlpha', name: 'Fill opacity', type: 'number', min: 0.05, max: 0.6, step: 0.05, default: 0.15 },
    { group: 'Blocks' },
    ...BLOCKS.map(b => ({ key: b.id, name: b.label, type: 'bool', default: b.def, color: b.color })),
    { group: 'Entities' },
    ...ENTS.map(b => ({ key: b.id, name: b.label, type: 'bool', default: b.def, color: b.color })),
  ],
  info: () => tracker.tracked.size,
  onChange: () => { if (state.bot) tracker.rebuild() },
  onEnable: () => tracker.start(),
  onDisable: () => tracker.stop(),
  render: (m, toClip) => {
    const S = m.s
    const bot = state.bot
    const me = getViewPos()
    const items = []
    for (const b of tracker.tracked.values()) {
      const dx = b.x + 0.5 - me.x, dy = b.y + 0.5 - me.y, dz = b.z + 0.5 - me.z
      if (Math.hypot(dx, dz) > S.range) continue
      items.push({ x0: b.x, y0: b.y, z0: b.z, x1: b.x + 1, y1: b.y + 1, z1: b.z + 1, color: b.v.color, label: b.v.label, dist: Math.hypot(dx, dy, dz) })
    }
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e?.name || !e.position || e === bot.entity) continue
      const type = ENTS.find(t => S[t.id] && t.match(e.name))
      if (!type) continue
      const dx = e.position.x - me.x, dy = e.position.y - me.y, dz = e.position.z - me.z
      if (Math.hypot(dx, dz) > S.range) continue
      const hw = (e.width ?? 1) / 2, h = e.height ?? 0.8
      items.push({ x0: e.position.x - hw, y0: e.position.y, z0: e.position.z - hw, x1: e.position.x + hw, y1: e.position.y + h, z1: e.position.z + hw, color: type.color, label: type.label, dist: Math.hypot(dx, dy, dz) })
    }
    drawItems(toClip, items, { lineWidth: S.lineWidth, fill: S.fill, fillAlpha: S.fillAlpha, tracers: S.tracers })
    if (S.labels) drawLabels(toClip, items, it => S.distance ? `${it.label} ${Math.round(it.dist)}m` : it.label)
  },
})

const tracker = makeTracker(esp, {
  range: () => esp.s.range,
  max: () => 2000,
  build: (t) => {
    t.ids = new Map()
    for (const b of getBlocksArray()) {
      const type = BLOCKS.find(x => esp.s[x.id] && x.match(b.name))
      if (type) t.ids.set(b.id, type)
    }
  },
})

export default esp