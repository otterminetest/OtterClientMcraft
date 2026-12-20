import { defineModule } from '../core/module.js'
import { state, key } from '../core/state.js'
import {
  createBlockSupply,
  syncSupplyTarget,
  getSupplyCount,
  makeVec3,
  getUnderFeetY,
  isReplaceable,
  isSolidRefBlock,
  isRecentlyPlaced,
  clearRecentlyPlaced,
  getEyePos,
  placeAtTarget,
} from './scaffold.js'

const MOVE_RE = /^(position|position_look|look|flying)$/

const supply = createBlockSupply()
let silentLook = null
let tickCount = 0

// Exact player bounding-box check so we never try to place a block inside the player's feet/legs
const intersectsPlayerStrict = (entity, bx, by, bz) => {
  if (!entity?.position) return false
  const p = entity.position
  const hw = (entity.width ?? 0.6) / 2 - 0.005
  const h = (entity.height ?? 1.8) - 0.005
  const px0 = p.x - hw, px1 = p.x + hw
  const py0 = p.y + 0.005, py1 = p.y + h
  const pz0 = p.z - hw, pz1 = p.z + hw
  return (bx + 1 > px0 && bx < px1 && by + 1 > py0 && by < py1 && bz + 1 > pz0 && bz < pz1)
}

// Finds the top-most solid block visible when looking straight down at column (x, z)
const findTopMostBlockInColumn = (bot, x, z, scanMode, eyeY, reach) => {
  const minY = Math.max(-64, Math.floor(eyeY - reach) - 1)
  const maxReachY = Math.min(319, Math.ceil(eyeY + reach))

  if (scanMode === 'From Sky') {
    for (let y = 319; y >= minY; y--) {
      if (isRecentlyPlaced(x, y, z)) {
        return { y, name: supply.targetBlockName }
      }
      const b = bot.blockAt(makeVec3(x, y, z), false)
      if (!b) return null
      if (isSolidRefBlock(b)) return { y, name: b.name }
    }
    return null
  }

  if (scanMode === 'Below Feet') {
    const startY = getUnderFeetY(bot.entity.position)
    for (let y = startY; y >= minY; y--) {
      if (isRecentlyPlaced(x, y, z)) {
        return { y, name: supply.targetBlockName }
      }
      const b = bot.blockAt(makeVec3(x, y, z), false)
      if (!b) return null
      if (isSolidRefBlock(b)) return { y, name: b.name }
    }
    return null
  }

  // Default: 'Around Player' — starts at eye level; if (x, startY, z) is inside raised terrain,
  // walks up to the top surface of that terrain; otherwise walks straight down to the first solid block.
  let y = Math.floor(eyeY)
  const startBlock = bot.blockAt(makeVec3(x, y, z), false)
  if (!startBlock) return null

  if (isSolidRefBlock(startBlock) || isRecentlyPlaced(x, y, z)) {
    while (y <= maxReachY) {
      const aboveY = y + 1
      if (isRecentlyPlaced(x, aboveY, z)) {
        y = aboveY
        continue
      }
      const aboveBlock = bot.blockAt(makeVec3(x, aboveY, z), false)
      if (!aboveBlock) return null
      if (isSolidRefBlock(aboveBlock)) {
        y = aboveY
        continue
      }
      const curName = isRecentlyPlaced(x, y, z)
        ? supply.targetBlockName
        : bot.blockAt(makeVec3(x, y, z), false)?.name
      return curName ? { y, name: curName } : null
    }
    return null
  }

  for (; y >= minY; y--) {
    if (isRecentlyPlaced(x, y, z)) {
      return { y, name: supply.targetBlockName }
    }
    const b = bot.blockAt(makeVec3(x, y, z), false)
    if (!b) return null
    if (isSolidRefBlock(b)) return { y, name: b.name }
  }

  return null
}

const collectTopFillCandidates = (m, bot, reach) => {
  const e = bot.entity
  const pos = e.position
  const eye = getEyePos(bot)
  const targetName = supply.targetBlockName
  if (!targetName) return []

  const minX = Math.floor(eye.x - reach)
  const maxX = Math.ceil(eye.x + reach)
  const minZ = Math.floor(eye.z - reach)
  const maxZ = Math.ceil(eye.z + reach)

  const candidates = []

  for (let x = minX; x <= maxX; x++) {
    for (let z = minZ; z <= maxZ; z++) {
      // Horizontal pre-check against reach sphere
      if (Math.hypot(x + 0.5 - eye.x, z + 0.5 - eye.z) > reach + 0.5) continue

      const top = findTopMostBlockInColumn(bot, x, z, m.s.scanMode, eye.y, reach)
      if (!top) continue

      // If the top-most block looking down is already the same type as the held block, skip this column
      if (top.name === targetName) continue

      // Target placement position is directly on top of the top-most block
      const placeY = top.y + 1
      if (isRecentlyPlaced(x, placeY, z)) continue
      if (intersectsPlayerStrict(e, x, placeY, z)) continue

      const aboveBlock = bot.blockAt(makeVec3(x, placeY, z), false)
      if (!isReplaceable(aboveBlock)) continue

      // Distance from player's eyes to the top-face click point (x + 0.5, top.y + 1.0, z + 0.5)
      const faceDist = Math.hypot(x + 0.5 - eye.x, placeY - eye.y, z + 0.5 - eye.z)
      if (faceDist > reach) continue

      const horizDist = Math.hypot(x + 0.5 - pos.x, z + 0.5 - pos.z)
      candidates.push({ x, y: placeY, z, score: horizDist })
    }
  }

  candidates.sort((a, b) => a.score - b.score)
  return candidates
}

const topFill = defineModule({
  id: 'top-fill', name: 'TopFill', category: 'World', bind: null, persist: false,
  description: 'Cap highest reachable surface columns with held block',
  settings: [
    { key: 'scanMode', name: 'Top scan', type: 'enum', values: ['Around Player', 'From Sky', 'Below Feet'], default: 'Around Player', description: 'Around Player: local top | From Sky: sky-exposed | Below Feet: <= foot Y' },
    { key: 'reach', name: 'Max reach', type: 'number', min: 1, max: 4.5, step: 0.1, default: 4.5, description: 'Max eye placement reach (<= 4.5m)' },
    { key: 'blocksPerTick', name: 'Blocks / tick', type: 'number', min: 1, max: 12, step: 1, default: 4, description: 'Placements per tick' },
    { key: 'delay', name: 'Tick delay', type: 'number', min: 0, max: 10, step: 1, default: 0, description: 'Cooldown ticks between bursts' },
    { key: 'rotate', name: 'Rotate', type: 'enum', values: ['Silent', 'Client', 'None'], default: 'Silent', description: 'Silent: packet aim | Client: lock view | None: no aim' },
    { key: 'swing', name: 'Swing arm', type: 'bool', default: true, description: 'Send arm-swing animation' },
  ],
  // Sidebar ActiveModules shows ONLY the remaining count of the active block type
  info: () => getSupplyCount(state.bot, supply),
  onEnable: () => {
    silentLook = null
    tickCount = 0
    if (state.bot) syncSupplyTarget(state.bot, supply)
  },
  onDisable: () => {
    silentLook = null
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
      tickCount++
      if (S.delay > 0 && (tickCount % (S.delay + 1) !== 0)) return

      const reach = Math.min(4.5, S.reach)
      const candidates = collectTopFillCandidates(m, bot, reach)
      if (!candidates.length) return

      const placeOpts = {
        maxReach: reach,
        rotate: S.rotate,
        swing: S.swing,
        onSilentLook: (look) => { silentLook = look },
      }

      let placedCount = 0
      const usedColumns = new Set()

      for (const c of candidates) {
        if (placedCount >= S.blocksPerTick) break
        const colKey = key(c.x, 0, c.z)
        if (usedColumns.has(colKey)) continue

        if (placeAtTarget(bot, supply, c.x, c.y, c.z, placeOpts)) {
          usedColumns.add(colKey)
          placedCount++
        }
      }
    },
    death: (m) => m.toggle(false),
    respawn: () => { silentLook = null },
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

export default topFill
