import { defineModule } from '../core/module.js'
import { state, isTyping } from '../core/state.js'
import { getFreecamPos } from '../core/camera.js'
import { autopilot } from '../core/commands.js'

const MOVE_RE = /^(position|position_look|look|flying)$/
const TICKS_PER_SEC = 20

let origSimulate = null
let origGetShapes = null

const patchPhysics = () => {
  const bot = state.bot
  if (bot?.physics && typeof bot.physics.simulatePlayer === 'function' && !bot.physics.__mgNoClip) {
    origSimulate = bot.physics.simulatePlayer
    bot.physics.__mgNoClip = origSimulate
    bot.physics.simulatePlayer = function (entityState, world) {
      if (autopilot.active) return entityState
      if (!noclip.enabled) return origSimulate.call(this, entityState, world)
      if (noclip.s.mode === 'Flight') return entityState
      const noCollisionWorld = {
        getBlock: (pos) => {
          const b = world.getBlock(pos)
          if (!b) return b
          return new Proxy(b, {
            get(target, prop) {
              if (prop === 'shapes') return []
              const val = target[prop]
              return typeof val === 'function' ? val.bind(target) : val
            },
          })
        },
      }
      return origSimulate.call(this, entityState, noCollisionWorld)
    }
  }

  if (typeof globalThis.globalGetCollisionShapes === 'function' && !globalThis.__mgOrigShapes) {
    origGetShapes = globalThis.globalGetCollisionShapes
    globalThis.__mgOrigShapes = origGetShapes
    globalThis.globalGetCollisionShapes = function (...args) {
      if (noclip.enabled || autopilot.active) return []
      return origGetShapes.apply(this, args)
    }
  }
}

const unpatchPhysics = () => {
  const bot = state.bot
  if (bot?.physics?.__mgNoClip) {
    bot.physics.simulatePlayer = bot.physics.__mgNoClip
    delete bot.physics.__mgNoClip
  }
  origSimulate = null
}

const noclip = defineModule({
  id: 'noclip', name: 'NoClip', category: 'Movement', bind: null, persist: false,
  description: 'Client-side block phase & flight (b/s)',
  settings: [
    { key: 'mode', name: 'Mode', type: 'enum', values: ['Flight', 'Physics'], default: 'Flight', description: 'Flight: 3D phase | Physics: walk/gravity without collisions' },
    { key: 'speed', name: 'Speed (b/s)', type: 'number', min: 1, max: 100, step: 1, default: 8, description: 'Horizontal phase speed (b/s)' },
    { key: 'verticalSpeed', name: 'Vertical speed (b/s)', type: 'number', min: 1, max: 100, step: 1, default: 7, description: 'Space / Shift vertical speed (b/s)' },
    { key: 'sprintMult', name: 'Sprint multiplier', type: 'number', min: 1, max: 4, step: 0.25, default: 1.75 },
    { key: 'spoofGround', name: 'Spoof onGround', type: 'bool', default: true, description: 'Force onGround: true packets' },
  ],
  info: (m) => m.s.mode === 'Flight' ? `${m.s.speed} b/s` : m.s.mode,
  onAttach: () => { patchPhysics() },
  onDetach: () => { unpatchPhysics() },
  onEnable: () => {
    patchPhysics()
    const e = state.bot?.entity
    if (e?.velocity) e.velocity.set(0, 0, 0)
  },
  onDisable: () => {
    const e = state.bot?.entity
    if (e?.velocity) e.velocity.set(0, 0, 0)
  },
  botEvents: {
    physicsTick: (m) => {
      if (autopilot.active) return
      const bot = state.bot
      const e = bot?.entity
      if (!e?.position) return

      e.isCollidedHorizontally = false
      e.isCollidedVertically = false

      if (m.s.mode !== 'Flight') return

      const S = m.s
      const cs = bot.controlState ?? {}
      const activeInput = !state.guiOpen && !isTyping() && !getFreecamPos()

      const f = activeInput ? ((cs.forward ? 1 : 0) - (cs.back ? 1 : 0)) : 0
      const r = activeInput ? ((cs.right ? 1 : 0) - (cs.left ? 1 : 0)) : 0
      const u = activeInput ? ((cs.jump ? 1 : 0) - (cs.sneak ? 1 : 0)) : 0

      let dx = 0, dy = 0, dz = 0

      if (f || r) {
        const yaw = e.yaw
        const fx = -Math.sin(yaw), fz = -Math.cos(yaw)
        const rx = Math.cos(yaw),  rz = -Math.sin(yaw)
        const n = Math.hypot(f, r) || 1
        const sp = (S.speed / TICKS_PER_SEC) * (cs.sprint ? S.sprintMult : 1)
        dx = (fx * f + rx * r) / n * sp
        dz = (fz * f + rz * r) / n * sp
      }

      if (u) {
        dy = u * (S.verticalSpeed / TICKS_PER_SEC) * (cs.sprint ? S.sprintMult : 1)
      }

      e.velocity.set(0, 0, 0)
      if (dx || dy || dz) {
        const prevPos = typeof e.position.clone === 'function'
          ? e.position.clone()
          : { x: e.position.x, y: e.position.y, z: e.position.z }
        e.position.x += dx
        e.position.y += dy
        e.position.z += dz
        try { bot.emit?.('move', prevPos) } catch { /* ignore */ }
      }
    },
    death: (m) => m.toggle(false),
    respawn: (m) => m.toggle(false),
  },
  onPacketOut: (m, name, params) => {
    if (!m.s.spoofGround || !params || !MOVE_RE.test(name)) return
    if ('onGround' in params) params.onGround = true
    if ('flags' in params) params.flags = (params.flags | 0) | 1
  },
})

export default noclip
