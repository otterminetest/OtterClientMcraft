import { defineModule } from '../core/module.js'
import { state, isTyping } from '../core/state.js'
import { drawItems } from '../core/render.js'

const MOVE_RE = /^(position|position_look|look|flying)$/

let lastAttackTime = 0
let currentTarget = null
let silentLook = null   // { yaw, pitch } in Notchian degrees for Silent rotation mode

// Compute Mineflayer yaw/pitch (radians) and Notchian yaw/pitch (degrees) from eye to target center
const getAimAngles = (bot, target) => {
  const e = bot.entity
  const eyeY = e.position.y + (e.eyeHeight ?? 1.62)
  const targetY = target.position.y + ((target.height ?? 1.8) * 0.65)

  const dx = target.position.x - e.position.x
  const dy = targetY - eyeY
  const dz = target.position.z - e.position.z
  const distXZ = Math.hypot(dx, dz) || 1e-5

  // Mineflayer radians
  const mfYaw = Math.atan2(-dx, -dz)
  const mfPitch = Math.atan2(dy, distXZ)

  // Notchian packet degrees
  const notchYaw = Math.atan2(-dx, dz) * 180 / Math.PI
  const notchPitch = -Math.atan2(dy, distXZ) * 180 / Math.PI

  return { mfYaw, mfPitch, notchYaw, notchPitch }
}

// Angular difference between player's current look and target
const getAngleDiff = (bot, target) => {
  const { mfYaw, mfPitch } = getAimAngles(bot, target)
  let dyaw = Math.abs(mfYaw - bot.entity.yaw) % (Math.PI * 2)
  if (dyaw > Math.PI) dyaw = Math.PI * 2 - dyaw
  const dpitch = Math.abs(mfPitch - bot.entity.pitch)
  return Math.hypot(dyaw, dpitch)
}

const getIgnoredSet = (text) => {
  const set = new Set()
  for (const part of String(text).split(',')) {
    const name = part.trim().toLowerCase()
    if (name) set.add(name)
  }
  return set
}

const findTargets = (m, bot) => {
  const S = m.s
  const me = bot.entity
  if (!me?.position) return []

  const ignored = getIgnoredSet(S.ignore)
  const candidates = []

  for (const e of Object.values(bot.entities ?? {})) {
    if (!e || e === me || e.type !== 'player' || !e.position || !e.username) continue
    if (typeof e.health === 'number' && e.health <= 0) continue
    if (ignored.has(e.username.toLowerCase())) continue

    // Measure distance from our eye to the closest point on the target's vertical hitbox
    const eyeY = me.position.y + (me.eyeHeight ?? 1.62)
    const clampedY = Math.min(Math.max(eyeY, e.position.y), e.position.y + (e.height ?? 1.8))
    const dist = Math.hypot(e.position.x - me.position.x, clampedY - eyeY, e.position.z - me.position.z)
    if (dist > S.range) continue

    if (!S.throughWalls && typeof bot.canSeeEntity === 'function') {
      try { if (!bot.canSeeEntity(e)) continue } catch { /* ignore */ }
    }

    candidates.push({ entity: e, dist })
  }

  if (S.priority === 'Closest') {
    candidates.sort((a, b) => a.dist - b.dist)
  } else if (S.priority === 'Lowest Health') {
    candidates.sort((a, b) => (a.entity.health ?? 20) - (b.entity.health ?? 20) || a.dist - b.dist)
  } else if (S.priority === 'Crosshair') {
    candidates.sort((a, b) => getAngleDiff(bot, a.entity) - getAngleDiff(bot, b.entity))
  }

  return candidates.map(c => c.entity)
}

const killaura = defineModule({
  id: 'killaura', name: 'KillAura', category: 'Combat', bind: 'KeyR', persist: false,
  description: 'Auto-attack players in reach',
  settings: [
    { key: 'range', name: 'Range', type: 'number', min: 1, max: 6, step: 0.1, default: 3.8, description: 'Max attack reach (m)' },
    { key: 'cps', name: 'CPS', type: 'number', min: 1, max: 20, step: 0.5, default: 8, description: 'Clicks/sec (1.9+ sword: ~1.6 CPS)' },
    { key: 'priority', name: 'Priority', type: 'enum', values: ['Closest', 'Lowest Health', 'Crosshair'], default: 'Closest' },
    { key: 'rotate', name: 'Rotate', type: 'enum', values: ['Silent', 'Client', 'None'], default: 'Silent', description: 'Silent: packet aim | Client: lock view | None: no aim' },
    { key: 'throughWalls', name: 'Through walls', type: 'bool', default: false, description: 'Ignore line-of-sight obstructions' },
    { key: 'multiAura', name: 'Multi-target', type: 'bool', default: false, description: 'Hit all targets in range' },
    { key: 'swing', name: 'Swing arm', type: 'bool', default: true, description: 'Send arm-swing animation' },
    { key: 'pauseInGui', name: 'Pause in GUI', type: 'bool', default: true, description: 'Suspend while inventory or ClickGUI is open' },
    { key: 'highlight', name: 'Highlight target', type: 'bool', default: true, description: 'ESP box on active target' },
    { key: 'ignore', name: 'Ignore players', type: 'text', width: 220, default: '', description: 'Whitelisted usernames (comma-separated)' },
  ],
  info: (m) => currentTarget?.username ?? `${m.s.range}m`,
  onEnable: () => {
    lastAttackTime = 0
    currentTarget = null
    silentLook = null
  },
  onDisable: () => {
    currentTarget = null
    silentLook = null
  },
  botEvents: {
    physicsTick: (m) => {
      const bot = state.bot
      if (!bot?.entity?.position) return

      const S = m.s
      if (S.pauseInGui && (state.guiOpen || isTyping() || bot.currentWindow)) {
        currentTarget = null
        silentLook = null
        return
      }

      const targets = findTargets(m, bot)
      if (!targets.length) {
        currentTarget = null
        silentLook = null
        return
      }

      const primary = targets[0]
      currentTarget = primary

      const aim = getAimAngles(bot, primary)
      if (S.rotate === 'Client') {
        bot.entity.yaw = aim.mfYaw
        bot.entity.pitch = aim.mfPitch
        silentLook = null
      } else if (S.rotate === 'Silent') {
        silentLook = { yaw: aim.notchYaw, pitch: aim.notchPitch }
      } else {
        silentLook = null
      }

      const now = performance.now()
      const intervalMs = 1000 / Math.max(0.5, S.cps)
      if (now - lastAttackTime < intervalMs) return
      lastAttackTime = now

      const list = S.multiAura ? targets : [primary]
      for (const t of list) {
        try {
          if (S.rotate === 'Silent') {
            const a = getAimAngles(bot, t)
            bot._client?.write?.('look', {
              yaw: a.notchYaw,
              pitch: a.notchPitch,
              onGround: !!bot.entity.onGround,
              flags: bot.entity.onGround ? 1 : 0,
            })
          }
          bot.attack(t, S.swing)
        } catch { /* ignore */ }
      }
    },
    death: (m) => m.toggle(false),
    respawn: () => { currentTarget = null; silentLook = null },
  },
  render: (m, toClip) => {
    if (!m.s.highlight || !currentTarget?.position) return
    const p = currentTarget.position
    const hw = (currentTarget.width ?? 0.6) / 2
    const h = currentTarget.height ?? 1.8
    drawItems(toClip, [{
      x0: p.x - hw, y0: p.y, z0: p.z - hw,
      x1: p.x + hw, y1: p.y + h, z1: p.z + hw,
      color: '#ff3c3c',
    }], { lineWidth: 1.5, fill: true, fillAlpha: 0.18 })
  },
  onPacketOut: (m, name, params) => {
    if (!params || !silentLook || m.s.rotate !== 'Silent' || !MOVE_RE.test(name)) return
    if ('yaw' in params) {
      params.yaw = silentLook.yaw
      params.pitch = silentLook.pitch
    }
  },
})

export default killaura