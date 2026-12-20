import { defineModule } from '../core/module.js'
import { state, clamp, isTyping } from '../core/state.js'
import { setFreecamPos, findCamera } from '../core/camera.js'
import { drawItems, addPreWebGLHook } from '../core/render.js'

const MOVE_RE = /^(position|position_look|look|flying)$/
const KEYMAP = {
  KeyW: 'forward', KeyS: 'back', KeyA: 'left', KeyD: 'right',
  Space: 'jump', ShiftLeft: 'sneak', ControlLeft: 'sprint',
}
const CONTROLS = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint']
const SUFFOCATION_MESH_RE = /suffocat|inwall|in_wall|insideblock|inside_block|overlayblock/i

let fcCam = null        // { x, y, z } eye position in Minecraft world coordinates
let fcKeys = {}         // held movement keys
let fcLook = null       // frozen server yaw/pitch
let posOffsetY = 0      // difference between pos.y passed to world.updateCamera and eye Y
let lastPosProto = null // prototype object used by world.updateCamera
let savedNear = null    // original Three.js camera near plane
let savedCullProps = [] // [[obj, key, origVal], ...] restored on disable
let hiddenOverlayMeshes = new Set()
let lastMouseRaycast = 0

const makePosArg = (eyePos) => {
  const y = eyePos.y - posOffsetY
  if (lastPosProto?.clone) {
    const c = lastPosProto.clone()
    c.x = eyePos.x; c.y = y; c.z = eyePos.z
    return c
  }
  if (globalThis.Vec3) return new globalThis.Vec3(eyePos.x, y, eyePos.z)
  return { x: eyePos.x, y, z: eyePos.z }
}

const getCameraHost = () => {
  const g = globalThis
  return [g.world, g.viewer, g.appViewer?.backend, g.appViewer?.worldRenderer]
    .find(o => typeof o?.updateCamera === 'function')
}

// Checks if a 3D camera eye point sits inside (or right on the boundary of) a solid block
const probePos = { x: 0, y: 0, z: 0 }
const isCameraInsideSolidBlock = (eyePos) => {
  const bot = state.bot
  if (!bot || !eyePos) return false
  // Probe a small 0.18m margin around the camera lens so crossing block faces never flickers on boundary frames
  for (let ox = -0.18; ox <= 0.18; ox += 0.36) {
    for (let oy = -0.18; oy <= 0.18; oy += 0.36) {
      for (let oz = -0.18; oz <= 0.18; oz += 0.36) {
        let p
        if (globalThis.Vec3) {
          p = new globalThis.Vec3(Math.floor(eyePos.x + ox), Math.floor(eyePos.y + oy), Math.floor(eyePos.z + oz))
        } else {
          probePos.x = Math.floor(eyePos.x + ox)
          probePos.y = Math.floor(eyePos.y + oy)
          probePos.z = Math.floor(eyePos.z + oz)
          p = probePos
        }
        const b = bot.blockAt(p, false)
        if (b && b.boundingBox === 'block' && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air') {
          return true
        }
      }
    }
  }
  return false
}

// Runs `world.updateCamera` while synchronously presenting gameMode = 'spectator' to the renderer
// so mcraft.fun's cave/section occlusion culler uses Spectator visibility rules instead of opaque-block culling!
const withSpectatorCulling = (fn) => {
  const bot = state.bot
  const game = bot?.game
  if (!game) return fn()
  const origGm = game.gameMode
  const origPlayerGm = bot.player?.gamemode
  try {
    game.gameMode = 'spectator'
    if (bot.player && 'gamemode' in bot.player) bot.player.gamemode = 3
  } catch { /* ignore read-only */ }
  try {
    return fn()
  } finally {
    try {
      game.gameMode = origGm
      if (bot.player && origPlayerGm !== undefined) bot.player.gamemode = origPlayerGm
    } catch { /* ignore */ }
  }
}

// Disables renderer cave/occlusion culling flags while Freecam is active and restores them on disable
const applyRendererNoCullFlags = (enable) => {
  if (!enable) {
    for (let i = savedCullProps.length - 1; i >= 0; i--) {
      const [target, k, val] = savedCullProps[i]
      try { target[k] = val } catch { /* ignore */ }
    }
    savedCullProps = []

    for (const mesh of hiddenOverlayMeshes) {
      try { mesh.visible = true } catch { /* ignore */ }
    }
    hiddenOverlayMeshes.clear()

    const cam = findCamera()
    if (cam && savedNear !== null) {
      cam.near = savedNear
      cam.updateProjectionMatrix?.()
      savedNear = null
    }
    return
  }

  const host = getCameraHost()
  const targets = [
    host,
    host?.displayOptions,
    host?.config,
    host?.options,
    globalThis.appViewer?.backend,
    globalThis.world,
  ].filter(Boolean)

  const cullKeys = ['caveCulling', 'occlusionCulling', 'smartCull', 'cullChunks', 'sectionCulling', 'enableCulling']
  const seen = new Set()
  for (const t of targets) {
    if (seen.has(t)) continue
    seen.add(t)
    for (const k of cullKeys) {
      if (typeof t[k] === 'boolean' && t[k] === true) {
        savedCullProps.push([t, k, true])
        try { t[k] = false } catch { /* ignore */ }
      }
    }
  }

  // Tighten Three.js near clipping plane slightly so nearby cave walls/blocks don't clip out as you phase through
  const cam = findCamera()
  if (cam && typeof cam.near === 'number' && savedNear === null) {
    savedNear = cam.near
    if (cam.near > 0.04) {
      cam.near = 0.04
      cam.updateProjectionMatrix?.()
    }
  }
}

// Pre-WebGL render hook: right before Three.js draws the frame, force loaded chunk section meshes visible
// (preventing mcraft.fun's cave-occlusion culler from toggling sections off when Freecam enters solid blocks;
// Three.js's built-in frustum culler still skips off-screen sections automatically!)
addPreWebGLHook((_scene, cam) => {
  if (!freecam.enabled || !fcCam) return

  const host = getCameraHost()
  const e = state.bot?.entity
  if (host?.__mgOrigUpdateCamera && e) {
    try {
      withSpectatorCulling(() => {
        host.__mgOrigUpdateCamera.call(host, makePosArg(fcCam), e.yaw, e.pitch)
      })
    } catch { /* ignore */ }
  }

  // Force meshed chunk sections visible so opaque-voxel cave culling never flickers chunks in/out
  const secMap = host?.sectionObjects ?? globalThis.world?.sectionObjects
  if (secMap && typeof secMap === 'object') {
    for (const k in secMap) {
      const secObj = secMap[k]
      if (!secObj || secObj.visible) continue
      if (secObj.isMesh || (secObj.children && secObj.children.length > 0)) {
        secObj.visible = true
      }
    }
  }

  // Hide any in-wall suffocation overlay attached to the camera while phasing through blocks
  if (cam?.children?.length) {
    const inBlock = isCameraInsideSolidBlock(fcCam)
    for (let i = 0; i < cam.children.length; i++) {
      const ch = cam.children[i]
      if (!ch || ch === globalThis.holdingBlock?.cameraGroup || ch === globalThis.holdingBlock?.holdingBlock) continue
      if (inBlock && ch.isMesh && (!ch.name || SUFFOCATION_MESH_RE.test(ch.name))) {
        if (ch.visible) {
          ch.visible = false
          hiddenOverlayMeshes.add(ch)
        }
      } else if (!inBlock && hiddenOverlayMeshes.has(ch)) {
        ch.visible = true
        hiddenOverlayMeshes.delete(ch)
      }
    }
  }
})

const ensureCameraHook = () => {
  const host = getCameraHost()
  if (!host || host.__mgCamHooked) return host
  host.__mgCamHooked = true
  const orig = host.updateCamera
  host.__mgOrigUpdateCamera = orig
  host.updateCamera = function (pos, yaw, pitch, ...rest) {
    if (pos && typeof pos.y === 'number') {
      lastPosProto = pos
      const e = state.bot?.entity
      // When Freecam is off, learn whether updateCamera expects feet Y or eye Y
      if (!freecam.enabled && e?.position) {
        const eyeY = e.position.y + (e.eyeHeight ?? 1.62)
        posOffsetY = eyeY - pos.y
      }
    }
    if (freecam.enabled && fcCam) {
      return withSpectatorCulling(() => orig.call(this, makePosArg(fcCam), yaw, pitch, ...rest))
    }
    return orig.call(this, pos, yaw, pitch, ...rest)
  }
  return host
}

// Run a function while temporarily placing bot.entity.position at the Freecam coordinates.
// This makes mineflayer's raycaster (blockAtCursor / entityAtCursor / mouse.update) cast from the camera!
const withCameraEntityPos = (fn) => {
  const bot = state.bot
  const e = bot?.entity
  if (!freecam.enabled || !fcCam || !e?.position) return fn()
  const rx = e.position.x, ry = e.position.y, rz = e.position.z
  const eye = e.eyeHeight ?? 1.62
  e.position.set(fcCam.x, fcCam.y - eye, fcCam.z)
  try {
    return fn()
  } finally {
    e.position.set(rx, ry, rz)
  }
}

const ensureInteractionHooks = () => {
  const bot = state.bot
  if (!bot || bot.__mgInteractHooked) return
  bot.__mgInteractHooked = true

  if (typeof bot.blockAtCursor === 'function') {
    const orig = bot.blockAtCursor.bind(bot)
    bot.blockAtCursor = (maxDist = 5, ...rest) =>
      withCameraEntityPos(() => orig(freecam.enabled ? Math.max(maxDist, freecam.s.reach) : maxDist, ...rest))
  }

  if (typeof bot.entityAtCursor === 'function') {
    const orig = bot.entityAtCursor.bind(bot)
    bot.entityAtCursor = (maxDist = 3.5, ...rest) =>
      withCameraEntityPos(() => orig(freecam.enabled ? Math.max(maxDist, freecam.s.reach) : maxDist, ...rest))
  }

  if (bot.mouse && typeof bot.mouse.update === 'function') {
    const orig = bot.mouse.update.bind(bot.mouse)
    bot.mouse.update = (...args) => {
      // Do not teleport bot.entity.position inside solid blocks during passive mouse hover updates
      // (prevents distance-0 block highlight & in-wall entity state flicker while underground!)
      if (freecam.enabled && fcCam && isCameraInsideSolidBlock(fcCam)) return
      return withCameraEntityPos(() => orig(...args))
    }
  }
}

const pushCameraToRenderer = () => {
  const host = ensureCameraHook()
  const e = state.bot?.entity
  if (!host?.__mgOrigUpdateCamera || !fcCam || !e) return
  try {
    withSpectatorCulling(() => {
      host.__mgOrigUpdateCamera.call(host, makePosArg(fcCam), e.yaw, e.pitch)
    })
    const now = performance.now()
    if (now - lastMouseRaycast >= 50 && !isCameraInsideSolidBlock(fcCam)) {
      lastMouseRaycast = now
      state.bot?.mouse?.update?.()
    }
  } catch { /* ignore */ }
}

const clearBodyControls = () => {
  const bot = state.bot
  if (!bot) return
  if (bot.controlState) for (const k of CONTROLS) bot.controlState[k] = false
  bot.clearControlStates?.()
}

const onKey = (e) => {
  if (!freecam.enabled) return
  const c = KEYMAP[e.code]
  if (!c) return
  if (state.guiOpen || isTyping()) { fcKeys[c] = false; return }
  fcKeys[c] = e.type === 'keydown'
  clearBodyControls()
}
window.addEventListener('keydown', onKey, true)
window.addEventListener('keyup', onKey, true)
window.addEventListener('blur', () => { fcKeys = {} })

window.addEventListener('wheel', (e) => {
  if (!state.bot || !freecam.enabled || !freecam.s.scroll || state.guiOpen || isTyping()) return
  freecam.s.speed = +clamp(freecam.s.speed * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 1, 100).toFixed(1)
  e.stopPropagation(); e.preventDefault()
}, { capture: true, passive: false })

const freecam = defineModule({
  id: 'freecam', name: 'Freecam', category: 'Render', bind: 'KeyB', persist: false,
  description: 'Detached noclip camera, stationary body',
  settings: [
    { key: 'speed', name: 'Speed (b/s)', type: 'number', min: 1, max: 100, step: 0.5, default: 10, description: 'Camera flight speed (b/s)' },
    { key: 'sprintMult', name: 'Sprint multiplier', type: 'number', min: 1, max: 5, step: 0.5, default: 2 },
    { key: 'reach', name: 'Camera reach', type: 'number', min: 4, max: 20, step: 0.5, default: 6, description: 'Camera raycast distance (server checks body reach)' },
    { key: 'rotate', name: 'Rotate to target', type: 'bool', default: true, description: 'Silent-aim body toward clicked block' },
    { key: 'scroll', name: 'Scroll speed', type: 'bool', default: true, description: 'Scroll wheel speed control' },
    { key: 'showBody', name: 'Show body', type: 'bool', default: true, description: 'Highlight parked player body' },
  ],
  info: (m) => `${m.s.speed} b/s`,
  onAttach: () => {
    ensureCameraHook()
    ensureInteractionHooks()
  },
  onEnable: () => {
    const bot = state.bot
    const e = bot?.entity
    if (!e?.position) return
    ensureCameraHook()
    ensureInteractionHooks()
    applyRendererNoCullFlags(true)
    const eye = e.eyeHeight ?? 1.62
    fcCam = { x: e.position.x, y: e.position.y + eye, z: e.position.z }
    setFreecamPos(fcCam)
    fcLook = { yaw: (Math.PI - e.yaw) * 180 / Math.PI, pitch: -e.pitch * 180 / Math.PI }
    fcKeys = {}
    clearBodyControls()
    pushCameraToRenderer()
  },
  onDisable: () => {
    fcCam = null
    fcLook = null
    fcKeys = {}
    setFreecamPos(null)
    applyRendererNoCullFlags(false)
    clearBodyControls()
    const host = getCameraHost()
    const e = state.bot?.entity
    if (host && e?.position) {
      try {
        const y = e.position.y + (e.eyeHeight ?? 1.62) - posOffsetY
        const p = e.position.clone ? e.position.clone() : { x: e.position.x, y, z: e.position.z }
        p.y = y
        host.updateCamera(p, e.yaw, e.pitch)
        state.bot?.mouse?.update?.()
      } catch { /* ignore */ }
    }
  },
  onDetach: () => {
    applyRendererNoCullFlags(false)
  },
  botEvents: {
    physicsTick: () => {
      clearBodyControls()
      const e = state.bot?.entity
      if (e?.velocity) { e.velocity.x = 0; e.velocity.z = 0 }
    },
    death: (m) => m.toggle(false),
    respawn: (m) => m.toggle(false),
  },
  onFrame: (m, dt) => {
    const bot = state.bot
    const e = bot?.entity
    if (!fcCam || !e) return
    clearBodyControls()
    if (!state.guiOpen && !isTyping()) {
      const f = (fcKeys.forward ? 1 : 0) - (fcKeys.back ? 1 : 0)
      const r = (fcKeys.right ? 1 : 0) - (fcKeys.left ? 1 : 0)
      const u = (fcKeys.jump ? 1 : 0) - (fcKeys.sneak ? 1 : 0)
      if (f || r || u) {
        const yaw = e.yaw
        const fx = -Math.sin(yaw), fz = -Math.cos(yaw)
        const rx = Math.cos(yaw),  rz = -Math.sin(yaw)
        const n = Math.hypot(f, r) || 1
        const sp = m.s.speed * (fcKeys.sprint ? m.s.sprintMult : 1) * dt
        fcCam.x += (fx * f + rx * r) / n * sp
        fcCam.z += (fz * f + rz * r) / n * sp
        fcCam.y += u * sp
      }
    }
    pushCameraToRenderer()
  },
  render: (m, toClip) => {
    if (!m.s.showBody || !fcCam) return
    const p = state.bot.entity.position
    drawItems(toClip, [{ x0: p.x - 0.3, y0: p.y, z0: p.z - 0.3, x1: p.x + 0.3, y1: p.y + 1.8, z1: p.z + 0.3, color: '#ffffff' }], { lineWidth: 1, alpha: 0.7 })
  },
  onPacketOut: (m, name, params) => {
    if (!params) return
    if (m.s.rotate && (name === 'block_dig' || name === 'block_place' || name === 'use_item_on') && params.location) {
      const e = state.bot?.entity
      if (e?.position) {
        const dx = (params.location.x + 0.5) - e.position.x
        const dy = (params.location.y + 0.5) - (e.position.y + (e.eyeHeight ?? 1.62))
        const dz = (params.location.z + 0.5) - e.position.z
        const distXZ = Math.hypot(dx, dz) || 1e-5
        const notchYaw = Math.atan2(-dx, dz) * 180 / Math.PI
        const notchPitch = -Math.atan2(dy, distXZ) * 180 / Math.PI
        fcLook = { yaw: notchYaw, pitch: notchPitch }
      }
    }
    if (MOVE_RE.test(name) && fcLook && 'yaw' in params) {
      params.yaw = fcLook.yaw
      params.pitch = fcLook.pitch
    }
    if (name === 'entity_action' && [0, 1, 3, 4].includes(params.actionId)) return false
  },
})

export default freecam