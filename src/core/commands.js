import { state, clamp } from './state.js'
import { modules } from './module.js'
import { matchesModuleQuery } from './gui.js'
import { store, save } from './store.js'
import { getViewPos } from './camera.js'
import { drawItems, drawLabels, edge, getCtx } from './render.js'
import { getWorldColumn } from './tracker.js'
import { toast } from './toast.js'
import { addWaypoint } from '../modules/waypoints.js'
import {
  runCycleCommand,
  startCmdAllLoop,
  stopCmdLoop,
  setStartingPoint,
} from '../modules/cmd-cycler.js'

const AIR_RE = /^(air|cave_air|void_air)$/
const TICKS_PER_SEC = 20

const makeVec3 = (x, y, z) => {
  const Ctor = globalThis.Vec3 ?? state.bot?.entity?.position?.constructor
  return (typeof Ctor === 'function' && Ctor !== Object) ? new Ctor(x, y, z) : { x, y, z }
}

// ───────────────────────── Non-Stop .goto Autopilot State ─────────────────────────
export const autopilot = {
  active: false,
  targetX: 0,
  targetY: null, // number for "x y z", or null for "x z"
  targetZ: 0,
  label: '',
  speedBps: 16,          // user target speed (1..100 b/s, synced with Flight speed)
  effectiveSpeedBps: 16, // live auto-trimmed glide speed
  serverCapBps: 100,     // auto-learned ceiling below server setback limit
  cruiseY: 130,
  tickCount: 0,
  resyncHoldTicks: 0,    // 1-tick silent yield on server teleport_confirm
  hoverTicks: 0,         // flat-cruise ticks since last micro-dip
  dipRecoverY: 0,        // altitude restoration balance after micro-dip
  lastSetbackMs: 0,
  lastCleanProbeMs: 0,
}

export const getFlightSpeedBps = () => {
  const flightMod = modules.find(m => m.id === 'flight')
  const s = Number(flightMod?.s?.speed)
  return (Number.isFinite(s) && s > 0) ? s : (autopilot.speedBps || 16)
}

export const onAutopilotServerPosition = () => {
  if (!autopilot.active) return
  // Yield just 1 physics tick (50ms) so PaperMC processes teleport_confirm cleanly with zero visible pause
  autopilot.resyncHoldTicks = 1
  const e = state.bot?.entity
  if (e?.velocity) e.velocity.set(0, 0, 0)

  if (autopilot.tickCount < 3) return
  const now = performance.now()
  if (now - autopilot.lastSetbackMs < 80) return
  autopilot.lastSetbackMs = now
  autopilot.lastCleanProbeMs = now

  // Trim ceiling slightly below the speed that triggered a setback so .goto glides non-stop afterward
  const ref = Math.min(autopilot.serverCapBps, autopilot.effectiveSpeedBps || autopilot.speedBps)
  if (ref > 8) {
    autopilot.serverCapBps = Math.max(8, +(ref * 0.88).toFixed(2))
  }
}

const ensureAutopilotPhysicsHook = () => {
  const bot = state.bot
  if (!bot?.physics || typeof bot.physics.simulatePlayer !== 'function' || bot.physics.__mgAutopilotHooked) return
  bot.physics.__mgAutopilotHooked = true
  const orig = bot.physics.simulatePlayer
  bot.physics.simulatePlayer = function (entityState, world) {
    if (autopilot.active) return entityState
    return orig.call(this, entityState, world)
  }
}

const isCreativeOrSpectator = (bot) => {
  const gm = bot?.game?.gameMode ?? bot?.player?.gamemode
  return gm === 'creative' || gm === 'spectator' || gm === 1 || gm === 3
}

// Checks whether the player has a solid block directly under their feet (within 0.65m)
const hasSolidGroundUnderFeet = (bot, pos) => {
  if (!bot || !pos) return true
  for (const dy of [0.1, 0.55]) {
    const bx = Math.floor(pos.x)
    const by = Math.floor(pos.y - dy)
    const bz = Math.floor(pos.z)
    const arg = makeVec3(bx, by, bz)
    const b = typeof bot.blockAt === 'function' ? bot.blockAt(arg, false) : null
    if (b && !AIR_RE.test(b.name) && b.boundingBox === 'block') {
      return true
    }
  }
  return false
}

export const stopAutopilot = (reason = 'Autopilot stopped') => {
  if (!autopilot.active) return
  autopilot.active = false
  autopilot.resyncHoldTicks = 0
  autopilot.hoverTicks = 0
  autopilot.dipRecoverY = 0
  const bot = state.bot
  const e = bot?.entity
  if (e?.velocity) e.velocity.set(0, 0, 0)

  // Keep the player from dropping out of the sky when .goto finishes or stops mid-air!
  if (bot && e?.position && !isCreativeOrSpectator(bot) && !hasSolidGroundUnderFeet(bot, e.position)) {
    const flightMod = modules.find(m => m.id === 'flight')
    if (flightMod && !flightMod.enabled) {
      flightMod.toggle(true, true)
    }
  }

  // Send a grounded position sync on stop/arrival so server fall distance resets cleanly
  if (bot && e?.position) {
    try {
      bot._client?.write?.('position', {
        x: e.position.x,
        y: e.position.y,
        z: e.position.z,
        onGround: true,
        flags: 1,
      })
    } catch { /* ignore */ }
  }

  if (reason) toast(`<b>.goto:</b> ${reason}`, 'warn', 2400)
}

export const startAutopilot = ({ x, y = null, z, label = '' }) => {
  const bot = state.bot
  const e = bot?.entity
  if (!e?.position) return

  ensureAutopilotPhysicsHook()

  const scanner = modules.find(m => m.id === 'world-scanner')
  if (scanner?.enabled && scanner.s.flySpiral) {
    scanner.toggle(false, true)
  }

  const hasY = y != null && Number.isFinite(Number(y))
  const desiredSpeed = getFlightSpeedBps()
  autopilot.active = true
  autopilot.speedBps = desiredSpeed
  autopilot.effectiveSpeedBps = desiredSpeed
  autopilot.serverCapBps = Math.max(100, desiredSpeed)
  autopilot.targetX = Math.floor(Number(x))
  autopilot.targetY = hasY ? Math.floor(Number(y)) : null
  autopilot.targetZ = Math.floor(Number(z))
  autopilot.label = label || (hasY
    ? `[${autopilot.targetX}, ${autopilot.targetY}, ${autopilot.targetZ}]`
    : `[${autopilot.targetX}, ~, ${autopilot.targetZ}]`)

  const startSurface = getHighestObstacleY(bot, e.position.x, e.position.z, Math.floor(e.position.y) - 4, 319)
  autopilot.cruiseY = Math.max(
    Math.round(e.position.y + 6),
    startSurface !== null ? startSurface + 6 : 90,
    hasY ? autopilot.targetY + 4 : 90
  )
  autopilot.tickCount = 0
  autopilot.resyncHoldTicks = 0
  autopilot.hoverTicks = 0
  autopilot.dipRecoverY = 0
  autopilot.lastCleanProbeMs = performance.now()
  e.velocity.set(0, 0, 0)

  toast(`<b>.goto:</b> Flying to <b>${autopilot.label}</b> (${autopilot.speedBps} b/s)`, 'on', 3000)
}

const getHighestObstacleY = (bot, x, z, minY, maxY) => {
  if (typeof bot?.blockAt !== 'function') return null
  const v = makeVec3(Math.floor(x), 0, Math.floor(z))
  const top = Math.min(319, maxY)
  const botY = Math.max(-64, minY)
  for (let y = top; y >= botY; y--) {
    v.y = y
    const b = bot.blockAt(v, false)
    if (!b) return null
    if (!AIR_RE.test(b.name) && b.boundingBox !== 'empty') return y
  }
  return null
}

// Smoothly tapers horizontal step near unloaded chunk edges so .goto glides continuously instead of slamming into void setbacks
const computeChunkHorizonFactor = (bot, posX, posZ, dirX, dirZ, distXZ) => {
  if (!bot?.world) return 1.0
  const curCx = Math.floor(posX / 16)
  const curCz = Math.floor(posZ / 16)
  // If world doesn't expose chunk columns (e.g. lightweight mock), skip chunk-edge tapering
  if (!getWorldColumn(bot.world, curCx, curCz)) return 1.0

  let loadedAhead = 0
  const maxProbe = Math.min(4, Math.ceil(distXZ / 16))
  for (let k = 1; k <= maxProbe; k++) {
    const px = posX + dirX * (k * 16)
    const pz = posZ + dirZ * (k * 16)
    if (getWorldColumn(bot.world, Math.floor(px / 16), Math.floor(pz / 16))) {
      loadedAhead = k
    } else {
      break
    }
  }
  if (maxProbe <= 0 || loadedAhead >= Math.min(3, maxProbe)) return 1.0
  if (loadedAhead === 2) return 0.78
  if (loadedAhead === 1) return 0.48
  return 0.18
}

export const tickAutopilot = () => {
  if (!autopilot.active) return
  const bot = state.bot
  const e = bot?.entity
  if (!e?.position) return

  ensureAutopilotPhysicsHook()
  autopilot.tickCount++

  if (autopilot.resyncHoldTicks > 0) {
    autopilot.resyncHoldTicks--
    e.velocity.set(0, 0, 0)
    return
  }

  const targetSpeedBps = getFlightSpeedBps()
  autopilot.speedBps = targetSpeedBps
  const now = performance.now()
  if (autopilot.serverCapBps < targetSpeedBps && now - autopilot.lastSetbackMs > 1200 && now - autopilot.lastCleanProbeMs >= 900) {
    autopilot.lastCleanProbeMs = now
    autopilot.serverCapBps = Math.min(targetSpeedBps, +(autopilot.serverCapBps + 1.5).toFixed(2))
  }

  const goalX = autopilot.targetX + 0.5
  const goalZ = autopilot.targetZ + 0.5
  const dx = goalX - e.position.x
  const dz = goalZ - e.position.z
  const distXZ = Math.hypot(dx, dz)
  const dirX = distXZ > 1e-4 ? dx / distXZ : 0
  const dirZ = distXZ > 1e-4 ? dz / distXZ : 0

  const horizonFactor = computeChunkHorizonFactor(bot, e.position.x, e.position.z, dirX, dirZ, distXZ)
  const effectiveBps = Math.max(2, Math.min(targetSpeedBps, autopilot.serverCapBps) * horizonFactor)
  autopilot.effectiveSpeedBps = effectiveBps
  const sp = effectiveBps / TICKS_PER_SEC

  const curY = Math.floor(e.position.y)
  const nearD = Math.min(Math.max(3.5, sp * 1.6), distXZ)
  const farD = Math.min(Math.max(8, sp * 3.5), distXZ)
  const obsImmediate = distXZ > 0.9 ? getHighestObstacleY(bot, e.position.x + dirX * 0.85, e.position.z + dirZ * 0.85, curY - 1, curY + 40) : null
  const obsHere = getHighestObstacleY(bot, e.position.x, e.position.z, curY - 2, curY + 60)
  const obsNear = getHighestObstacleY(bot, e.position.x + dirX * nearD, e.position.z + dirZ * nearD, curY - 2, curY + 60)
  const obsFar  = getHighestObstacleY(bot, e.position.x + dirX * farD, e.position.z + dirZ * farD, curY - 2, curY + 60)
  const maxObs = Math.max(obsImmediate ?? -999, obsHere ?? -999, obsNear ?? -999, obsFar ?? -999)

  if (maxObs > -999 && maxObs + 5 > autopilot.cruiseY) {
    autopilot.cruiseY = maxObs + 5
  }

  let desiredY = autopilot.cruiseY
  let landingY = autopilot.targetY
  const estLandingY = landingY !== null ? landingY : e.position.y
  const maxVertDown = Math.max(0.75, sp * 0.95)
  const glideSlopeDist = Math.max(6, sp * 2, (Math.abs(autopilot.cruiseY - estLandingY) / maxVertDown) * sp + 2)
  const pathClearForDescent = (obsNear === null || obsNear < estLandingY || obsNear + 1.5 <= e.position.y) && (obsImmediate === null || obsImmediate < estLandingY || obsImmediate + 1.2 <= e.position.y)

  if (distXZ <= glideSlopeDist && pathClearForDescent) {
    if (landingY === null) {
      const surfaceY = getHighestObstacleY(bot, autopilot.targetX, autopilot.targetZ, -64, 319)
      landingY = surfaceY !== null ? surfaceY + 1 : Math.round(e.position.y)
    }
    desiredY = landingY
  }

  const dy = desiredY - e.position.y

  if (distXZ <= 0.65 && Math.abs(dy) <= 0.85) {
    e.position.set(goalX, desiredY, goalZ)
    e.velocity.set(0, 0, 0)
    stopAutopilot(`Arrived at ${autopilot.label}!`)
    return
  }

  // Diagonal terrain climb: keep gliding forward while ascending; only slow XZ if physically against a wall within 0.85m
  const wallTouch = (obsImmediate !== null && obsImmediate >= e.position.y + 0.05) || (obsHere !== null && obsHere >= e.position.y + 0.2)
  let stepXZ = wallTouch && dy > 0.2 ? Math.min(sp * 0.2, distXZ) : Math.min(sp, distXZ)
  let stepY = clamp(dy, -Math.max(0.75, sp * 0.9), Math.max(0.95, sp * 1.15))

  // Never step across into an unloaded chunk column if live bot.world tracks columns
  if (bot.world && stepXZ > 0) {
    const curCx = Math.floor(e.position.x / 16)
    const curCz = Math.floor(e.position.z / 16)
    if (getWorldColumn(bot.world, curCx, curCz)) {
      const nx = e.position.x + dirX * stepXZ
      const nz = e.position.z + dirZ * stepXZ
      if (!getWorldColumn(bot.world, Math.floor(nx / 16), Math.floor(nz / 16))) {
        stepXZ = 0
      }
    }
  }

  // Zero-stutter level-hover anti-kick: never interrupt active climbs or descents; restore dip altitude seamlessly
  if (Math.abs(stepY) > 0.025) {
    autopilot.hoverTicks = 0
    autopilot.dipRecoverY = 0
  } else {
    if (autopilot.dipRecoverY > 0.001) {
      const restore = Math.min(0.02, autopilot.dipRecoverY)
      stepY += restore
      autopilot.dipRecoverY -= restore
    } else {
      autopilot.hoverTicks++
      if (autopilot.hoverTicks >= 48) {
        stepY = -0.04
        autopilot.dipRecoverY = 0.04
        autopilot.hoverTicks = 0
      }
    }
  }

  const prevPos = typeof e.position.clone === 'function'
    ? e.position.clone()
    : { x: e.position.x, y: e.position.y, z: e.position.z }
  e.position.x += dirX * stepXZ
  e.position.y += stepY
  e.position.z += dirZ * stepXZ
  e.velocity.set(0, 0, 0)
  e.onGround = false
  e.isCollidedHorizontally = false
  e.isCollidedVertically = false
  if (Math.abs(stepXZ) + Math.abs(stepY) > 1e-5) {
    try { bot.emit?.('move', prevPos) } catch { /* ignore */ }
  }
}

export const renderAutopilot = (toClip) => {
  if (!autopilot.active) return
  const ctx = getCtx()
  const e = state.bot?.entity
  if (!ctx || !e?.position) return

  const tx = autopilot.targetX + 0.5
  const ty = (autopilot.targetY ?? autopilot.cruiseY)
  const tz = autopilot.targetZ + 0.5
  const me = getViewPos()
  const dist = Math.round(Math.hypot(tx - e.position.x, ty - e.position.y, tz - e.position.z))

  ctx.save()
  ctx.strokeStyle = '#3ddc84'
  ctx.globalAlpha = 0.75
  ctx.lineWidth = 1.8
  ctx.beginPath()
  edge(toClip(me.x, me.y - 0.5, me.z), toClip(tx, ty + 0.5, tz))
  ctx.stroke()
  ctx.restore()

  const box = [{
    x0: tx - 0.5, y0: ty, z0: tz - 0.5,
    x1: tx + 0.5, y1: ty + 1.8, z1: tz + 0.5,
    color: '#3ddc84',
  }]
  drawItems(toClip, box, { lineWidth: 1.6, fill: true, fillAlpha: 0.22 })
  drawLabels(toClip, box, () => `.goto ${autopilot.label} (${dist}m)`)
}

// ───────────────────────── Coordinate Parser (supports "x y z" and "x z") ─────────────────────────
const parseCoordToken = (tok, baseVal) => {
  if (tok === '~') return baseVal
  if (tok.startsWith('~')) {
    const offset = Number(tok.slice(1))
    return Number.isFinite(offset) ? baseVal + offset : NaN
  }
  const n = Number(tok)
  return Number.isFinite(n) ? n : NaN
}

const parseGotoCoords = (rawStr, pos) => {
  const cleaned = String(rawStr || '').trim().replace(/^[[(]+|[\])]+$/g, '').trim()
  const tokens = cleaned.split(/[\s,]+/).filter(Boolean)
  if (tokens.length === 3) {
    const x = parseCoordToken(tokens[0], pos.x)
    const y = parseCoordToken(tokens[1], pos.y)
    const z = parseCoordToken(tokens[2], pos.z)
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x, y, z }
    }
  } else if (tokens.length === 2) {
    const x = parseCoordToken(tokens[0], pos.x)
    const z = parseCoordToken(tokens[1], pos.z)
    if (Number.isFinite(x) && Number.isFinite(z)) {
      return { x, y: null, z }
    }
  }
  return null
}

// ───────────────────────── Chat Command Parser ─────────────────────────
export const COMMAND_NAMES = ['help', 'goto', 'tp', 'speed', 'stop', 'stopall', 'wp', 't', 'toggle', 'warpnext', 'warpprev', 'warpall', 'tpanext', 'tpaprev', 'tpaall']

export const executeChatCommand = (rawMsg) => {
  const trimmed = String(rawMsg || '').trim()
  if (!trimmed.startsWith('.')) return false

  const parts = trimmed.slice(1).trim().split(/\s+/)
  const cmd = (parts.shift() || '').toLowerCase()

  if (!cmd || cmd === 'help' || cmd === '?') {
    toast(
      '<b>OtterClient Commands:</b><br>' +
      '<b>.&lt;cmd&gt; next</b> / <b>.&lt;cmd&gt;next</b> / <b>prev</b> (e.g. <b>.warp next</b>, <b>.warpnext</b>)<br>' +
      '<b>.&lt;cmd&gt;all [delay_s]</b> · <b>.stop</b> / <b>.stopall</b><br>' +
      '<b>.goto &lt;x&gt; [y] &lt;z&gt;</b> · <b>.tp &lt;x&gt; [y] &lt;z&gt;</b> · <b>.speed &lt;1-100&gt;</b><br>' +
      '<b>.wp add [name]</b> / <b>.wp list</b> / <b>.wp clear</b> · <b>.t &lt;module&gt;</b>',
      'info',
      5800
    )
    return true
  }

  if (cmd === 'stop' || cmd === 'cancel' || cmd === 'stopall' || cmd === 'stopcmd') {
    const stoppedLoop = stopCmdLoop('Stopped')
    if (cmd === 'stop' || cmd === 'cancel') {
      stopAutopilot('Stopped')
      const scanner = modules.find(m => m.id === 'world-scanner')
      if (scanner?.enabled) scanner.toggle(false)
    } else if (!stoppedLoop) {
      toast('<b>CmdCycler:</b> No command loop is currently running', 'info')
    }
    return true
  }

  if (cmd === 'tp' || cmd === 'teleport') {
    if (!parts.length) {
      toast('Usage: <b>.tp &lt;x&gt; &lt;z&gt;</b> or <b>.tp &lt;x&gt; &lt;y&gt; &lt;z&gt;</b>', 'warn')
      return true
    }
    const bot = state.bot
    const e = bot?.entity
    if (!e?.position) return true
    const pos = e.position
    const joined = parts.join(' ')
    let coords = parseGotoCoords(joined, pos)

    if (!coords) {
      const wpName = joined.toLowerCase()
      const wp = (store.waypoints ?? []).find(w => w.name.toLowerCase() === wpName || w.name.toLowerCase().includes(wpName))
      if (wp) coords = { x: wp.x, y: wp.y, z: wp.z }
    }

    if (!coords) {
      toast(`<b>.tp:</b> Invalid coordinates or unknown waypoint "${joined}"`, 'off')
      return true
    }

    if (autopilot.active) stopAutopilot(null)

    const tx = Number(coords.x)
    const ty = (coords.y != null && Number.isFinite(Number(coords.y))) ? Number(coords.y) : pos.y
    const tz = Number(coords.z)

    e.position.set(tx, ty, tz)
    if (e.velocity) e.velocity.set(0, 0, 0)
    try {
      bot._client?.write?.('position', {
        x: tx,
        y: ty,
        z: tz,
        onGround: Boolean(e.onGround),
        flags: e.onGround ? 1 : 0,
      })
    } catch { /* ignore */ }

    const fmt = (n) => Math.round(n * 100) / 100
    toast(`<b>.tp:</b> Teleported to <b>[${fmt(tx)}, ${fmt(ty)}, ${fmt(tz)}]</b>`, 'on', 2400)
    return true
  }

  if (cmd === 'goto' || cmd === 'go') {
    if (!parts.length) {
      toast('Usage: <b>.goto &lt;x&gt; &lt;z&gt;</b> or <b>.goto &lt;x&gt; &lt;y&gt; &lt;z&gt;</b>', 'warn')
      return true
    }
    const pos = state.bot?.entity?.position ?? { x: 0, y: 64, z: 0 }
    const joined = parts.join(' ')
    const coords = parseGotoCoords(joined, pos)
    if (coords) {
      startAutopilot(coords)
      return true
    }

    const wpName = joined.toLowerCase()
    const wp = (store.waypoints ?? []).find(w => w.name.toLowerCase() === wpName || w.name.toLowerCase().includes(wpName))
    if (wp) {
      startAutopilot({ x: wp.x, y: wp.y, z: wp.z, label: `${wp.name} [${wp.x}, ${wp.y}, ${wp.z}]` })
      return true
    }
    toast(`<b>.goto:</b> Invalid coordinates or unknown waypoint "${joined}"`, 'off')
    return true
  }

  if (cmd === 'speed') {
    const val = parseFloat(parts[0])
    if (Number.isFinite(val) && val >= 1 && val <= 100) {
      autopilot.speedBps = val
      autopilot.serverCapBps = Math.max(100, val)
      const flightMod = modules.find(m => m.id === 'flight')
      if (flightMod) flightMod.s.speed = val
      toast(`<b>Flight / .goto speed:</b> set to <b>${val} b/s</b>`, 'info')
    } else {
      toast('Usage: <b>.speed &lt;1 - 100&gt;</b> b/s (current: <b>' + getFlightSpeedBps() + ' b/s</b>)', 'warn')
    }
    return true
  }

  if (cmd === 'wp' || cmd === 'waypoint') {
    const sub = (parts.shift() || 'add').toLowerCase()
    const vp = getViewPos()
    if (sub === 'add') {
      const rest = parts.join(' ').trim()
      const coords = parseGotoCoords(rest, { x: vp.x, y: vp.y - 1.62, z: vp.z })
      if (coords) {
        addWaypoint({ x: coords.x, y: coords.y ?? Math.round(vp.y - 1.62), z: coords.z })
      } else {
        addWaypoint({ name: rest || undefined, x: vp.x, y: vp.y - 1.62, z: vp.z })
      }
      return true
    }
    if (sub === 'clear') {
      store.waypoints = []
      save()
      modules.find(m => m.id === 'waypoints')?.refresh()
      toast('Cleared all waypoints', 'off')
      return true
    }
    if (sub === 'list') {
      const list = store.waypoints ?? []
      if (!list.length) toast('No waypoints saved', 'info')
      else toast('<b>Waypoints:</b><br>' + list.slice(0, 8).map(w => `• <b>${w.name}</b> [${w.x}, ${w.y}, ${w.z}]`).join('<br>'), 'info', 4500)
      return true
    }
    return true
  }

  if (cmd === 't' || cmd === 'toggle') {
    const rawQ = parts.join(' ').trim()
    const q = parts.join('').toLowerCase()
    const mod =
      modules.find(m => m.id.toLowerCase() === q || m.name.toLowerCase().replace(/\s+/g, '') === q || m.name.toLowerCase().includes(q)) ||
      modules.find(m => matchesModuleQuery(m, rawQ))
    if (mod) mod.toggle()
    else toast(`Module "${rawQ}" not found`, 'off')
    return true
  }

  // ───────── Dynamic .<cmd>next / .<cmd> next / .<cmd>prev / .<cmd>all / .<cmd>stop ─────────
  let cycleTarget = null
  let cycleAction = null
  let cycleArgs = parts

  const concatMatch = /^([a-z0-9_:-]+?)(stop|next|prev|all)$/.exec(cmd)
  if (concatMatch) {
    cycleTarget = concatMatch[1]
    cycleAction = concatMatch[2]
  } else if (/^[a-z0-9_:-]+$/.test(cmd) && parts.length >= 1 && /^(stop|next|prev|all)$/i.test(parts[0])) {
    cycleTarget = cmd
    cycleAction = parts[0].toLowerCase()
    cycleArgs = parts.slice(1)
  }

  if (cycleTarget && cycleAction === 'stop') {
    if (!stopCmdLoop('Stopped')) {
      toast('<b>CmdCycler:</b> No command loop is currently running', 'info')
    }
    return true
  }

  if (cycleTarget && cycleAction === 'next') {
    const arg = cycleArgs.join(' ').trim()
    if (arg) setStartingPoint(cycleTarget, arg)
    runCycleCommand(cycleTarget, 1)
    return true
  }

  if (cycleTarget && cycleAction === 'prev') {
    runCycleCommand(cycleTarget, -1)
    return true
  }

  if (cycleTarget && cycleAction === 'all') {
    const cyclerMod = modules.find(m => m.id === 'cmd-cycler')
    const defDelay = Math.max(0, Math.floor(Number(cyclerMod?.s?.defaultDelay ?? 1)))

    if (cycleArgs.length === 0) {
      startCmdAllLoop(cycleTarget, defDelay)
      return true
    }

    const rawDelay = cycleArgs[0].trim()
    if (!/^\d+$/.test(rawDelay)) {
      toast(`Usage: <b>.${cycleTarget}all [delay_seconds]</b> (must be an integer &gt;= 0, default 1)`, 'warn')
      return true
    }

    const delaySec = parseInt(rawDelay, 10)
    startCmdAllLoop(cycleTarget, delaySec)
    return true
  }

  toast(`Unknown command <b>.${cmd}</b> (type <b>.help</b>)`, 'warn')
  return true
}
