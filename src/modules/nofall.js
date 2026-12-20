import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'

const MOVE_RE = /^(position|position_look|look|flying)$/
let peakY = 0
let fallDist = 0

export default defineModule({
  id: 'nofall', name: 'NoFall', category: 'Movement', bind: 'KeyN',
  description: 'Ground-spoof fall damage cancel (non-Grim)',
  settings: [
    { key: 'mode', name: 'Mode', type: 'enum', values: ['Smart', 'Always'], default: 'Smart', description: 'Smart: spoof past threshold | Always: spoof all move packets' },
    { key: 'minFall', name: 'Min fall', type: 'number', min: 1, max: 10, step: 0.5, default: 2.5, description: 'Fall distance trigger for Smart mode' },
  ],
  info: (m) => m.s.mode,
  onEnable: () => { peakY = state.bot.entity.position.y; fallDist = 0 },
  botEvents: {
    physicsTick: () => {
      const e = state.bot?.entity
      if (!e?.position) return
      const y = e.position.y
      if (e.onGround || e.isInWater || e.isInLava) peakY = y
      else if (y > peakY) peakY = y
      fallDist = Math.max(0, peakY - y)
    },
  },
  onPacketOut: (m, name, params) => {
    if (!params || !MOVE_RE.test(name)) return
    const spoof = m.s.mode === 'Always' || (fallDist > m.s.minFall && !state.bot?.entity?.onGround)
    if (!spoof) return
    if ('onGround' in params) params.onGround = true
    if ('flags' in params) params.flags = (params.flags | 0) | 1   // 1.21.2+
  },
})