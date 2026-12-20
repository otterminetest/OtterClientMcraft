import { defineModule } from '../core/module.js'
import { state, isTyping } from '../core/state.js'
import { getFreecamPos } from '../core/camera.js'
import { autopilot } from '../core/commands.js'

const MOVE_RE = /^(position|position_look|look|flying)$/
const TICKS_PER_SEC = 20

let origGravity = null
let hoverTicks = 0
let dipRecoverTicks = 0
let resyncYieldTicks = 0

const isCreative = () => {
  const bot = state.bot
  if (!bot) return false
  const gm = bot.game?.gameMode ?? bot.player?.gamemode
  return gm === 'creative' || gm === 1
}

const restoreGravity = () => {
  const bot = state.bot
  if (bot?.physics && origGravity !== null) {
    bot.physics.gravity = origGravity
  }
  origGravity = null
}

const flight = defineModule({
  id: 'flight', name: 'Flight', category: 'Movement', bind: 'KeyG', persist: false,
  description: '3D survival flight (b/s)',
  settings: [
    { key: 'speed', name: 'Speed (b/s)', type: 'number', min: 1, max: 100, step: 1, default: 16, description: 'Horizontal speed (b/s)' },
    { key: 'verticalSpeed', name: 'Vertical speed (b/s)', type: 'number', min: 1, max: 100, step: 1, default: 12, description: 'Space / Shift vertical speed (b/s)' },
    { key: 'sprintMult', name: 'Sprint multiplier', type: 'number', min: 1, max: 4, step: 0.25, default: 1.75 },
    { key: 'antiKick', name: 'Anti-kick', type: 'bool', default: true, description: 'Zero-drift level-hover dip against 80-tick fly kick' },
    { key: 'antiKickInterval', name: 'Anti-kick interval', type: 'number', min: 15, max: 70, step: 5, default: 45, description: 'Hover ticks between dips' },
    { key: 'antiKickDistance', name: 'Anti-kick distance', type: 'number', min: 0.04, max: 0.2, step: 0.01, default: 0.05, description: 'Dip offset (> 0.03125 for vanilla)' },
    { key: 'spoofGround', name: 'Spoof onGround', type: 'bool', default: false, description: 'Force onGround: true packets mid-air' },
  ],
  info: (m) => `${m.s.speed} b/s`,
  onEnable: (m) => {
    const bot = state.bot
    if (!bot?.entity) return
    if (isCreative()) {
      console.warn('[clickgui] Flight: already in Creative mode — not starting.')
      globalThis.showNotification?.({ message: 'Flight: Already in Creative mode', type: 'warning' })
      setTimeout(() => m.toggle(false), 0)
      return
    }
    hoverTicks = 0
    dipRecoverTicks = 0
    resyncYieldTicks = 0
    if (bot.physics && origGravity === null) {
      origGravity = bot.physics.gravity
      bot.physics.gravity = 0
    }
    bot.entity.velocity.set(0, 0, 0)
  },
  onDisable: () => {
    restoreGravity()
    hoverTicks = 0
    dipRecoverTicks = 0
    resyncYieldTicks = 0
    const e = state.bot?.entity
    if (e?.velocity) {
      e.velocity.x = 0
      e.velocity.y = 0
      e.velocity.z = 0
    }
  },
  onDetach: () => {
    origGravity = null
    resyncYieldTicks = 0
  },
  onServerPosition: () => {
    // Yield 1 single physics tick (50ms) so server teleport_confirm completes without rubberband loops
    resyncYieldTicks = 1
  },
  botEvents: {
    physicsTick: (m) => {
      if (autopilot.active) return
      const bot = state.bot
      const e = bot?.entity
      if (!e?.position) return

      if (isCreative()) {
        m.toggle(false)
        return
      }

      if (bot.physics && bot.physics.gravity !== 0) {
        if (origGravity === null) origGravity = bot.physics.gravity
        bot.physics.gravity = 0
      }

      if (resyncYieldTicks > 0) {
        resyncYieldTicks--
        e.velocity.set(0, 0, 0)
        return
      }

      const S = m.s
      const cs = bot.controlState ?? {}
      const activeInput = !state.guiOpen && !isTyping() && !getFreecamPos()

      const f = activeInput ? ((cs.forward ? 1 : 0) - (cs.back ? 1 : 0)) : 0
      const r = activeInput ? ((cs.right ? 1 : 0) - (cs.left ? 1 : 0)) : 0
      const u = activeInput ? ((cs.jump ? 1 : 0) - (cs.sneak ? 1 : 0)) : 0

      let vx = 0, vy = 0, vz = 0

      if (f || r) {
        const yaw = e.yaw
        const fx = -Math.sin(yaw), fz = -Math.cos(yaw)
        const rx = Math.cos(yaw),  rz = -Math.sin(yaw)
        const n = Math.hypot(f, r) || 1
        const sp = (S.speed / TICKS_PER_SEC) * (cs.sprint ? S.sprintMult : 1)
        vx = (fx * f + rx * r) / n * sp
        vz = (fz * f + rz * r) / n * sp
      }

      if (u) {
        vy = u * (S.verticalSpeed / TICKS_PER_SEC) * (cs.sprint ? S.sprintMult : 1)
      }

      // Smooth zero-drift anti-kick: NEVER interrupt active climbing/descending or horizontal velocity!
      if (S.antiKick && !e.onGround) {
        if (u !== 0) {
          hoverTicks = 0
          dipRecoverTicks = 0
        } else if (dipRecoverTicks > 0) {
          vy = S.antiKickDistance * 0.5
          dipRecoverTicks--
        } else {
          hoverTicks++
          if (hoverTicks >= S.antiKickInterval) {
            vy = -S.antiKickDistance
            hoverTicks = 0
            dipRecoverTicks = 2
          }
        }
      } else {
        hoverTicks = 0
        dipRecoverTicks = 0
      }

      e.velocity.set(vx, vy, vz)
    },
    death: (m) => m.toggle(false),
    respawn: (m) => m.toggle(false),
  },
  onPacketOut: (m, name, params) => {
    if (!m.s.spoofGround || state.inServerPositionEcho || resyncYieldTicks > 0 || !params || !MOVE_RE.test(name)) return
    if ('onGround' in params) params.onGround = true
    if ('flags' in params) params.flags = (params.flags | 0) | 1
  },
})

export default flight
