import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'
import { getViewPos } from '../core/camera.js'
import { drawItems, drawLabels } from '../core/render.js'

const COLORS = { White: '#ffffff', Red: '#ff3c3c', Green: '#3ddc84', Cyan: '#38d6ff', Yellow: '#ffe13c', Purple: '#b26cff' }
let count = 0

export default defineModule({
  id: 'player-esp', name: 'PlayerESP', category: 'Render',
  description: 'Player boxes, tracers & nametags through walls',
  settings: [
    { key: 'mode', name: 'Mode', type: 'enum', values: ['Box', '2D'], default: 'Box' },
    { key: 'color', name: 'Color', type: 'enum', values: Object.keys(COLORS), default: 'White' },
    { key: 'range', name: 'Range (X/Z)', type: 'number', min: 8, max: 256, step: 8, default: 128, description: 'Horizontal render radius (m)' },
    { key: 'lineWidth', name: 'Line width', type: 'number', min: 0.5, max: 4, step: 0.5, default: 1 },
    { key: 'names', name: 'Names', type: 'bool', default: true },
    { key: 'distance', name: 'Distance', type: 'bool', default: true },
    { key: 'fill', name: 'Fill', type: 'bool', default: false },
    { key: 'fillAlpha', name: 'Fill opacity', type: 'number', min: 0.05, max: 0.6, step: 0.05, default: 0.1 },
    { key: 'tracers', name: 'Tracers', type: 'bool', default: false },
  ],
  info: () => count,
  render: (m, toClip) => {
    const S = m.s
    const bot = state.bot
    const me = getViewPos()
    const color = COLORS[S.color] ?? '#ffffff'
    const items = []
    for (const e of Object.values(bot.entities ?? {})) {
      if (e?.type !== 'player' || e === bot.entity || !e.position || !e.username) continue
      const dx = e.position.x - me.x, dy = e.position.y - me.y, dz = e.position.z - me.z
      if (Math.hypot(dx, dz) > S.range) continue
      const hw = (e.width ?? 0.6) / 2, h = e.height ?? 1.8
      items.push({ x0: e.position.x - hw, y0: e.position.y, z0: e.position.z - hw, x1: e.position.x + hw, y1: e.position.y + h, z1: e.position.z + hw, color, name: e.username, dist: Math.hypot(dx, dy, dz) })
    }
    count = items.length
    drawItems(toClip, items, { mode: S.mode, lineWidth: S.lineWidth, fill: S.fill, fillAlpha: S.fillAlpha, tracers: S.tracers })
    if (S.names) drawLabels(toClip, items, it => S.distance ? `${it.name} ${Math.round(it.dist)}m` : it.name, 11)
  },
})