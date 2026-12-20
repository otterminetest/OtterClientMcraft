// Copy me, rename, and add an import in ./index.js
import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'
import { drawItems, drawLabels } from '../core/render.js'

export default defineModule({
  id: 'example', name: 'Example', category: 'Misc', bind: null,
  description: 'Example module template',
  settings: [
    { key: 'amount', name: 'Amount', type: 'number', min: 0, max: 10, step: 0.5, default: 2, description: 'Numeric slider example' },
    { key: 'flag', name: 'Flag', type: 'bool', default: true },
    { key: 'mode', name: 'Mode', type: 'enum', values: ['A', 'B'], default: 'A' },
    { key: 'names', name: 'Names', type: 'text', width: 250, default: 'foo, bar' },
    { name: 'Do thing', type: 'button', text: 'Run', action: (m) => console.log('clicked', m.s.amount) },
    { group: 'Colours' },
    { key: 'red', name: 'Red', type: 'bool', default: false, color: '#ff4444' },
  ],
  info: (m) => m.s.mode,                                  // shown in the Active Modules HUD
  onEnable: (m) => { console.log('on', state.bot.username) },
  onDisable: (m) => {},
  onChange: (m, key) => {},
  onFrame: (m, dt) => {},                                 // every frame while enabled
  render: (m, toClip) => {                                // overlay drawing while enabled
    const p = state.bot.entity.position
    const items = [{ x0: p.x - 1, y0: p.y, z0: p.z - 1, x1: p.x + 1, y1: p.y + 2, z1: p.z + 1, color: '#ff4444' }]
    drawItems(toClip, items, { lineWidth: 1, tracers: m.s.flag })
    drawLabels(toClip, items, () => 'me')
  },
  onPacketOut: (m, name, params) => { /* return false to drop */ },
  botEvents: { physicsTick: (m) => {}, death: (m) => m.toggle(false) },
})