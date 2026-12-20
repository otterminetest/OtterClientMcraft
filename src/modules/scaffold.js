import { defineModule } from '../core/module.js'
import { state, key, isTyping } from '../core/state.js'
import { getRegistry } from '../core/tracker.js'

const MOVE_RE = /^(position|position_look|look|flying)$/

export const REPLACEABLE_RE = /^(air|cave_air|void_air|water|flowing_water|lava|flowing_lava|grass|short_grass|tall_grass|fern|large_fern|dead_bush|snow|vine|glow_lichen|fire|soul_fire|bubble_column|light|structure_void)$/

const INTERACTIVE_RE = /(chest|furnace|smoker|blast_furnace|barrel|shulker_box|crafting_table|anvil|enchanting_table|brewing_stand|beacon|hopper|dispenser|dropper|lever|button|door|trapdoor|fence_gate|note_block|jukebox|bell|repeater|comparator|lectern|loom|cartography_table|stonecutter|smithing_table|grindstone)$/

export const FACE_DIRS = [
  { dx: 0, dy: -1, dz: 0 }, // Top face of block below
  { dx: 0, dy: 0, dz: -1 }, // South face of north block
  { dx: 0, dy: 0, dz: 1 },  // North face of south block
  { dx: -1, dy: 0, dz: 0 }, // East face of west block
  { dx: 1, dy: 0, dz: 0 },  // West face of east block
  { dx: 0, dy: 1, dz: 0 },  // Bottom face of block above
]

const recentlyPlaced = new Map() // Map<"x,y,z", timestamp>
const RECENT_TTL_MS = 320

export const makeVec3 = (x, y, z) => {
  if (globalThis.Vec3) return new globalThis.Vec3(x, y, z)
  const Ctor = state.bot?.entity?.position?.constructor
  if (Ctor) return new Ctor(x, y, z)
  return {
    x, y, z,
    offset(dx, dy, dz) { return makeVec3(this.x + dx, this.y + dy, this.z + dz) },
  }
}

export const isCreative = (bot = state.bot) => {
  if (!bot) return false
  const gm = bot.game?.gameMode ?? bot.player?.gamemode
  return gm === 'creative' || gm === 1
}

export const isReplaceable = (b) => Boolean(b && REPLACEABLE_RE.test(b.name))

export const isSolidRefBlock = (b) =>
  Boolean(b && !isReplaceable(b) && b.boundingBox !== 'empty')

export const isPlaceableBlockItem = (item) => {
  if (!item?.name) return false
  const name = String(item.name).replace(/^minecraft:/, '')
  if (REPLACEABLE_RE.test(name)) return false
  const reg = getRegistry()
  const blockDef = reg?.blocksByName?.[name]
  if (!blockDef) return false
  return blockDef.boundingBox === 'block'
}

// When standing on block y = 63, pos.y is 64.0 -> returns 63 (the block directly under your feet)
export const getUnderFeetY = (pos) => Math.floor(pos.y + 0.2) - 1

export const intersectsPlayer = (entity, bx, by, bz) => {
  if (!entity?.position) return false
  const p = entity.position
  const hw = (entity.width ?? 0.6) / 2 - 0.01
  const h = (entity.height ?? 1.8) - 0.01
  const px0 = p.x - hw, px1 = p.x + hw
  // Allow 0.2 tolerance at the bottom of the feet so a 1-tick edge dip never blocks placing under feet
  const py0 = p.y + 0.2, py1 = p.y + h
  const pz0 = p.z - hw, pz1 = p.z + hw
  return (bx + 1 > px0 && bx < px1 && by + 1 > py0 && by < py1 && bz + 1 > pz0 && bz < pz1)
}

export const isRecentlyPlaced = (x, y, z) => {
  const k = key(x, y, z)
  const t = recentlyPlaced.get(k)
  if (!t) return false
  if (performance.now() - t > RECENT_TTL_MS) {
    recentlyPlaced.delete(k)
    return false
  }
  return true
}

export const clearRecentlyPlaced = (x, y, z) => {
  recentlyPlaced.delete(key(x, y, z))
}

// Keeps client physics supported on top of blocks we just placed while waiting for the server's blockUpdate packet
export const stabilizeOnPlacedFloor = (bot, floorY) => {
  const e = bot?.entity
  if (!e?.position || !e.velocity || bot.controlState?.sneak) return
  const py = e.position.y
  // Only stabilize if player feet are right around the top surface (floorY + 1)
  if (py < floorY + 0.78 || py > floorY + 1.05 || e.velocity.y > 0) return

  const hw = 0.29
  const corners = [
    [e.position.x, e.position.z],
    [e.position.x - hw, e.position.z - hw],
    [e.position.x + hw, e.position.z - hw],
    [e.position.x - hw, e.position.z + hw],
    [e.position.x + hw, e.position.z + hw],
  ]

  for (const [cx, cz] of corners) {
    const bx = Math.floor(cx), bz = Math.floor(cz)
    if (isRecentlyPlaced(bx, floorY, bz)) {
      if (e.position.y < floorY + 1) e.position.y = floorY + 1
      if (e.velocity.y < 0) e.velocity.y = 0
      e.onGround = true
      return
    }
  }
}

// ───────────────────────── Inventory Block Supply & Auto-Refill ─────────────────────────
export const createBlockSupply = () => ({
  targetBlockName: null,
  lastQuickBarSlot: null,
  lastSwapTime: 0,
})

export const countInventoryBlocks = (bot, blockName) => {
  if (!bot?.inventory || !blockName) return 0
  let total = 0
  const slots = bot.inventory.slots
  if (Array.isArray(slots)) {
    for (let i = 9; i <= 45; i++) {
      const it = slots[i]
      if (it && it.name === blockName && it.count > 0) {
        total += it.count
      }
    }
    return total
  }
  for (const it of bot.inventory.items?.() ?? []) {
    if (it && it.name === blockName && it.count > 0) total += it.count
  }
  return total
}

export const syncSupplyTarget = (bot, supply) => {
  if (!bot?.inventory) return null
  const qb = bot.quickBarSlot ?? 0
  const held = bot.inventory.slots?.[36 + qb] ?? bot.heldItem

  if (held && isPlaceableBlockItem(held) && held.count > 0) {
    supply.targetBlockName = held.name
  }
  supply.lastQuickBarSlot = qb
  return supply.targetBlockName
}

export const getSupplyCount = (bot, supply) => {
  if (!bot) return 0
  const name = syncSupplyTarget(bot, supply)
  return name ? countInventoryBlocks(bot, name) : 0
}

export const ensureHeldBlock = (bot, supply) => {
  if (!bot?.inventory || bot.currentWindow) return false
  const targetName = syncSupplyTarget(bot, supply)
  if (!targetName) return false

  const qb = bot.quickBarSlot ?? 0
  const slots = bot.inventory.slots ?? []
  const activeSlot = 36 + qb
  const held = slots[activeSlot] ?? bot.heldItem

  if (held && held.name === targetName && held.count > 0) {
    return true
  }

  // 1. Check other hotbar slots (36..44) for the same block type
  for (let s = 36; s <= 44; s++) {
    const it = slots[s]
    if (it && it.name === targetName && it.count > 0) {
      const nextQb = s - 36
      supply.lastQuickBarSlot = nextQb
      bot.setQuickBarSlot(nextQb)
      return true
    }
  }

  // 2. Check main inventory slots (9..35) and offhand (45) for the same block type
  let invSlot = -1
  for (let s = 9; s <= 35; s++) {
    const it = slots[s]
    if (it && it.name === targetName && it.count > 0) {
      invSlot = s
      break
    }
  }
  if (invSlot === -1 && slots[45]?.name === targetName && slots[45]?.count > 0) {
    invSlot = 45
  }
  if (invSlot === -1) return false

  const now = performance.now()
  if (now - supply.lastSwapTime < 75) return false
  supply.lastSwapTime = now

  const hadDest = Boolean(slots[activeSlot])
  try {
    const p1 = bot.clickWindow(invSlot, 0, 0, () => {})
    if (p1?.catch) p1.catch(() => {})
    const p2 = bot.clickWindow(activeSlot, 0, 0, () => {})
    if (p2?.catch) p2.catch(() => {})
    if (hadDest || bot.inventory.selectedItem) {
      const p3 = bot.clickWindow(invSlot, 0, 0, () => {})
      if (p3?.catch) p3.catch(() => {})
    }
  } catch { /* ignore */ }

  const afterHeld = bot.inventory.slots?.[activeSlot] ?? bot.heldItem
  return Boolean(afterHeld && afterHeld.name === targetName && afterHeld.count > 0)
}

// ───────────────────────── Face Search & Block Placement ─────────────────────────
export const getEyePos = (bot) => {
  const e = bot.entity
  return {
    x: e.position.x,
    y: e.position.y + (e.eyeHeight ?? 1.62),
    z: e.position.z,
  }
}

export const hasSolidOrRecentBlock = (bot, x, y, z) => {
  if (isRecentlyPlaced(x, y, z)) return true
  const b = bot.blockAt(makeVec3(x, y, z), false)
  return isSolidRefBlock(b)
}

export const findPlaceFace = (bot, tx, ty, tz, maxReach = 4.5) => {
  const eye = getEyePos(bot)
  let best = null
  let bestScore = Infinity

  for (let i = 0; i < FACE_DIRS.length; i++) {
    const { dx, dy, dz } = FACE_DIRS[i]
    const rx = tx + dx, ry = ty + dy, rz = tz + dz
    const refBlock = bot.blockAt(makeVec3(rx, ry, rz), false)
    if (!refBlock) continue

    const realSolid = isSolidRefBlock(refBlock)
    const recentSolid = !realSolid && isRecentlyPlaced(rx, ry, rz)
    if (!realSolid && !recentSolid) continue

    // Hit point on the shared face between (rx, ry, rz) and (tx, ty, tz)
    const hx = tx + 0.5 + dx * 0.5
    const hy = ty + 0.5 + dy * 0.5
    const hz = tz + 0.5 + dz * 0.5
    const dist = Math.hypot(hx - eye.x, hy - eye.y, hz - eye.z)
    if (dist > maxReach) continue

    const interactivePenalty = (realSolid && INTERACTIVE_RE.test(refBlock.name)) ? 10 : 0
    const recentPenalty = recentSolid ? 1.5 : 0
    const score = dist + interactivePenalty + recentPenalty + i * 0.05

    if (score < bestScore) {
      bestScore = score
      best = {
        refBlock,
        faceVec: makeVec3(-dx, -dy, -dz),
        hx, hy, hz,
        dist,
        needsSneak: interactivePenalty > 0,
      }
    }
  }

  return best
}

export const placeAtTarget = (bot, supply, tx, ty, tz, opts = {}) => {
  const maxReach = Math.min(4.5, opts.maxReach ?? 4.5)
  const targetBlock = bot.blockAt(makeVec3(tx, ty, tz), false)
  if (!isReplaceable(targetBlock)) return false
  if (isRecentlyPlaced(tx, ty, tz)) return false
  if (intersectsPlayer(bot.entity, tx, ty, tz)) return false

  const placement = findPlaceFace(bot, tx, ty, tz, maxReach)
  if (!placement) return false
  if (!ensureHeldBlock(bot, supply)) return false

  const eye = getEyePos(bot)
  const aimDx = placement.hx - eye.x
  const aimDy = placement.hy - eye.y
  const aimDz = placement.hz - eye.z
  const distXZ = Math.hypot(aimDx, aimDz) || 1e-5

  const mfYaw = Math.atan2(-aimDx, -aimDz)
  const mfPitch = Math.atan2(aimDy, distXZ)
  const notchYaw = Math.atan2(-aimDx, aimDz) * 180 / Math.PI
  const notchPitch = -Math.atan2(aimDy, distXZ) * 180 / Math.PI

  if (opts.rotate === 'Client') {
    bot.entity.yaw = mfYaw
    bot.entity.pitch = mfPitch
  } else if (opts.rotate === 'Silent') {
    opts.onSilentLook?.({ yaw: notchYaw, pitch: notchPitch, until: performance.now() + 250 })
    try {
      bot._client?.write?.('look', {
        yaw: notchYaw,
        pitch: notchPitch,
        onGround: Boolean(bot.entity.onGround),
        flags: bot.entity.onGround ? 1 : 0,
      })
    } catch { /* ignore */ }
  }

  const wasSneaking = Boolean(bot.controlState?.sneak)
  if (placement.needsSneak && !wasSneaking) {
    try { bot.setControlState?.('sneak', true) } catch { /* ignore */ }
  }

  try {
    if (typeof bot._genericPlace === 'function') {
      const p = bot._genericPlace(placement.refBlock, placement.faceVec, {
        swingArm: opts.swing ? 'right' : undefined,
        forceLook: 'ignore',
      })
      if (p?.catch) p.catch(() => {})
    } else if (typeof bot._placeBlockWithOptions === 'function') {
      const p = bot._placeBlockWithOptions(placement.refBlock, placement.faceVec, {
        swingArm: opts.swing ? 'right' : undefined,
        forceLook: 'ignore',
      })
      if (p?.catch) p.catch(() => {})
    } else if (typeof bot.placeBlock === 'function') {
      const p = bot.placeBlock(placement.refBlock, placement.faceVec)
      if (p?.catch) p.catch(() => {})
    }
  } catch { /* ignore */ } finally {
    if (placement.needsSneak && !wasSneaking) {
      try { bot.setControlState?.('sneak', false) } catch { /* ignore */ }
    }
  }

  recentlyPlaced.set(key(tx, ty, tz), performance.now())

  if (!isCreative(bot)) {
    const qb = bot.quickBarSlot ?? 0
    const activeSlot = 36 + qb
    const cur = bot.inventory?.slots?.[activeSlot]
    if (cur && cur.name === supply.targetBlockName && cur.count > 0) {
      cur.count -= 1
      if (cur.count <= 0) {
        bot.inventory.slots[activeSlot] = null
        ensureHeldBlock(bot, supply)
      }
    }
  }

  return true
}

// Finds a 1-to-3 block bridge chain from any reachable solid block to (tx, ty, tz)
export const findBridgeChain = (bot, tx, ty, tz, maxReach = 4.5) => {
  if (findPlaceFace(bot, tx, ty, tz, maxReach)) return [{ x: tx, y: ty, z: tz }]

  const eye = getEyePos(bot)
  const queue = [{ x: tx, y: ty, z: tz, path: [{ x: tx, y: ty, z: tz }] }]
  const visited = new Set([key(tx, ty, tz)])

  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur.path.length > 3) continue

    const neighbors = []
    for (const { dx, dy, dz } of FACE_DIRS) {
      const nx = cur.x + dx, ny = cur.y + dy, nz = cur.z + dz
      const nk = key(nx, ny, nz)
      if (visited.has(nk)) continue
      visited.add(nk)

      if (Math.hypot(nx + 0.5 - eye.x, ny + 0.5 - eye.y, nz + 0.5 - eye.z) > maxReach + 0.5) continue
      if (intersectsPlayer(bot.entity, nx, ny, nz)) continue
      if (isRecentlyPlaced(nx, ny, nz)) continue
      const nb = bot.blockAt(makeVec3(nx, ny, nz), false)
      if (!isReplaceable(nb)) continue

      const nextPath = [{ x: nx, y: ny, z: nz }, ...cur.path]
      if (findPlaceFace(bot, nx, ny, nz, maxReach)) {
        return nextPath
      }
      neighbors.push({ x: nx, y: ny, z: nz, path: nextPath })
    }

    queue.push(...neighbors)
  }

  return null
}

// ───────────────────────── MODULE: Scaffold ─────────────────────────
const supply = createBlockSupply()
let silentLook = null
let lockedY = null

export const getScaffoldTargets = (bot, ty, extend = 0.35) => {
  const e = bot.entity
  const pos = e.position

  const list = []
  const seen = new Set()
  const push = (x, y, z) => {
    const k = key(x, y, z)
    if (seen.has(k)) return
    seen.add(k)
    list.push({ x, y, z })
  }

  const cx = Math.floor(pos.x)
  const cz = Math.floor(pos.z)

  // 1. Directly beneath player center
  push(cx, ty, cz)

  // 2. Movement direction look-ahead
  const cs = bot.controlState ?? {}
  const activeInput = !state.guiOpen && !isTyping()
  const f = activeInput ? ((cs.forward ? 1 : 0) - (cs.back ? 1 : 0)) : 0
  const r = activeInput ? ((cs.right ? 1 : 0) - (cs.left ? 1 : 0)) : 0

  if ((f || r) && extend > 0) {
    const yaw = e.yaw
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw)
    const rx = Math.cos(yaw),  rz = -Math.sin(yaw)
    const n = Math.hypot(f, r) || 1
    const dirX = (fx * f + rx * r) / n
    const dirZ = (fz * f + rz * r) / n
    push(Math.floor(pos.x + dirX * extend), ty, Math.floor(pos.z + dirZ * extend))
  }

  // 3. Player hitbox corners (prevents slipping off edges or diagonal gaps)
  const edgeOff = 0.29
  const corners = [
    [pos.x - edgeOff, pos.z - edgeOff],
    [pos.x + edgeOff, pos.z - edgeOff],
    [pos.x - edgeOff, pos.z + edgeOff],
    [pos.x + edgeOff, pos.z + edgeOff],
  ]
  corners.sort((a, b) =>
    Math.hypot(a[0] - (cx + 0.5), a[1] - (cz + 0.5)) -
    Math.hypot(b[0] - (cx + 0.5), b[1] - (cz + 0.5))
  )
  for (const [qx, qz] of corners) {
    push(Math.floor(qx), ty, Math.floor(qz))
  }

  return list
}

const applySafeWalk = (bot, ty) => {
  const e = bot.entity
  if (!e?.onGround || !e.velocity) return
  const nx = e.position.x + e.velocity.x
  const nz = e.position.z + e.velocity.z

  const bx = Math.floor(nx), cz = Math.floor(e.position.z)
  if (!hasSolidOrRecentBlock(bot, bx, ty, cz)) {
    e.velocity.x = 0
  }

  const cx = Math.floor(e.position.x), bz = Math.floor(nz)
  if (!hasSolidOrRecentBlock(bot, cx, ty, bz)) {
    e.velocity.z = 0
  }
}

const scaffold = defineModule({
  id: 'scaffold', name: 'Scaffold', category: 'World', bind: 'KeyX', persist: false,
  description: 'Auto-bridge underfoot with full-inventory stack refill',
  settings: [
    { key: 'reach', name: 'Reach', type: 'number', min: 1, max: 4.5, step: 0.1, default: 4.5, description: 'Max placement reach (<= 4.5m)' },
    { key: 'extend', name: 'Extend ahead', type: 'number', min: 0, max: 1.5, step: 0.05, default: 0.35, description: 'Forward lead distance (m)' },
    { key: 'rotate', name: 'Rotate', type: 'enum', values: ['Silent', 'Client', 'None'], default: 'Silent', description: 'Silent: packet aim | Client: lock view | None: no aim' },
    { key: 'tower', name: 'Tower', type: 'bool', default: true, description: 'Fast vertical pillar on Space' },
    { key: 'towerSpeed', name: 'Tower speed', type: 'number', min: 0.25, max: 0.6, step: 0.02, default: 0.42, description: 'Upward tower velocity' },
    { key: 'safeWalk', name: 'SafeWalk', type: 'bool', default: true, description: 'Edge-clamp movement before placement' },
    { key: 'keepY', name: 'Keep Y', type: 'bool', default: false, description: 'Lock bridge Y level during sprint-jumps' },
    { key: 'swing', name: 'Swing arm', type: 'bool', default: true, description: 'Send arm-swing animation' },
  ],
  info: () => getSupplyCount(state.bot, supply),
  onEnable: () => {
    silentLook = null
    const bot = state.bot
    if (bot?.entity?.position) {
      lockedY = getUnderFeetY(bot.entity.position)
      syncSupplyTarget(bot, supply)
    }
  },
  onDisable: () => {
    silentLook = null
    lockedY = null
  },
  botEvents: {
    blockUpdate: (_m, _oldB, newB) => {
      if (newB?.position && !isReplaceable(newB)) {
        clearRecentlyPlaced(newB.position.x, newB.position.y, newB.position.z)
      }
    },
    physicsTick: (m) => {
      const bot = state.bot
      const e = bot?.entity
      if (!e?.position || bot.currentWindow) return

      syncSupplyTarget(bot, supply)
      if (!supply.targetBlockName) return

      const S = m.s
      const baseFeetY = getUnderFeetY(e.position)
      if (S.keepY) {
        if (lockedY === null || e.onGround || baseFeetY < lockedY) lockedY = baseFeetY
      } else {
        lockedY = null
      }
      const ty = (S.keepY && lockedY !== null && !bot.controlState?.jump) ? lockedY : baseFeetY

      const targets = getScaffoldTargets(bot, ty, S.extend)
      const placeOpts = {
        maxReach: S.reach,
        rotate: S.rotate,
        swing: S.swing,
        onSilentLook: (look) => { silentLook = look },
      }

      let placedAny = false
      for (const t of targets) {
        if (hasSolidOrRecentBlock(bot, t.x, t.y, t.z)) continue

        const chain = findBridgeChain(bot, t.x, t.y, t.z, S.reach)
        if (!chain) continue

        for (const step of chain) {
          if (placeAtTarget(bot, supply, step.x, step.y, step.z, placeOpts)) {
            placedAny = true
          } else {
            break
          }
        }
        if (placedAny) break
      }

      stabilizeOnPlacedFloor(bot, ty)

      if (S.tower && bot.controlState?.jump && !state.guiOpen && !isTyping()) {
        const cs = bot.controlState
        const movingHoriz = cs.forward || cs.back || cs.left || cs.right
        if (!movingHoriz && (placedAny || isRecentlyPlaced(targets[0].x, targets[0].y, targets[0].z))) {
          e.velocity.y = S.towerSpeed
          e.velocity.x *= 0.3
          e.velocity.z *= 0.3
        }
      }

      if (S.safeWalk) {
        applySafeWalk(bot, ty)
      }
    },
    death: (m) => m.toggle(false),
    respawn: () => { silentLook = null; lockedY = null },
  },
  onPacketOut: (m, name, params) => {
    if (!params || !silentLook || m.s.rotate !== 'Silent' || !MOVE_RE.test(name)) return
    if (performance.now() > silentLook.until) {
      silentLook = null
      return
    }
    if ('yaw' in params) {
      params.yaw = silentLook.yaw
      params.pitch = silentLook.pitch
    }
  },
})

export default scaffold
