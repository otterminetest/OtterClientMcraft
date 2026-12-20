import { defineModule } from '../core/module.js'
import { state, key } from '../core/state.js'
import {
  createBlockSupply,
  syncSupplyTarget,
  getSupplyCount,
  makeVec3,
  getUnderFeetY,
  isReplaceable,
  isRecentlyPlaced,
  clearRecentlyPlaced,
  hasSolidOrRecentBlock,
  intersectsPlayer,
  getEyePos,
  findPlaceFace,
  findBridgeChain,
  placeAtTarget,
  getScaffoldTargets,
  stabilizeOnPlacedFloor,
} from './scaffold.js'

const MOVE_RE = /^(position|position_look|look|flying)$/

const supply = createBlockSupply()
let silentLook = null
let tickCount = 0

// Collects all replaceable blocks at and below the floor level directly under the player's feet (y <= underY)
// that have a valid clickable face within max normal reach (<= 4.5 blocks from eyes).
const collectUnderFillCandidates = (bot, underY, reach) => {
  const e = bot.entity
  const pos = e.position
  const eye = getEyePos(bot)

  const minY = Math.max(-64, Math.floor(eye.y - reach))
  const minX = Math.floor(eye.x - reach)
  const maxX = Math.ceil(eye.x + reach)
  const minZ = Math.floor(eye.z - reach)
  const maxZ = Math.ceil(eye.z + reach)

  // Priority 1: Exact Scaffold targets right under the player's feet & corners at y = underY
  const scaffoldTargets = getScaffoldTargets(bot, underY, 0.35)
  const prioritySet = new Set()
  const candidates = []

  for (let i = 0; i < scaffoldTargets.length; i++) {
    const t = scaffoldTargets[i]
    const k = key(t.x, t.y, t.z)
    prioritySet.add(k)
    if (hasSolidOrRecentBlock(bot, t.x, t.y, t.z)) continue
    if (intersectsPlayer(e, t.x, t.y, t.z)) continue
    const b = bot.blockAt(makeVec3(t.x, t.y, t.z), false)
    if (!isReplaceable(b)) continue
    if (findPlaceFace(bot, t.x, t.y, t.z, reach)) {
      candidates.push({ x: t.x, y: t.y, z: t.z, score: -100 + i })
    }
  }

  // Priority 2: All blocks around the player at floor level (y = underY) and any spots underground (y < underY)
  for (let y = underY; y >= minY; y--) {
    const depth = underY - y
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        const k = key(x, y, z)
        if (prioritySet.has(k)) continue
        if (hasSolidOrRecentBlock(bot, x, y, z)) continue

        // Must be within normal reach sphere of player's eyes
        const distEye = Math.hypot(x + 0.5 - eye.x, y + 0.5 - eye.y, z + 0.5 - eye.z)
        if (distEye > reach + 0.5) continue
        if (intersectsPlayer(e, x, y, z)) continue

        const b = bot.blockAt(makeVec3(x, y, z), false)
        if (!isReplaceable(b)) continue

        // Must have a solid adjacent face whose click point is <= max normal reach
        if (!findPlaceFace(bot, x, y, z, reach)) continue

        const horizDist = Math.hypot(x + 0.5 - pos.x, z + 0.5 - pos.z)
        const score = horizDist + depth * 0.35
        candidates.push({ x, y, z, score })
      }
    }
  }

  candidates.sort((a, b) => a.score - b.score)
  return candidates
}

const underFill = defineModule({
  id: 'under-fill', name: 'UnderFill', category: 'World', bind: null, persist: false,
  description: 'Fill reachable air underfoot & nearby',
  settings: [
    { key: 'reach', name: 'Max reach', type: 'number', min: 1, max: 4.5, step: 0.1, default: 4.5, description: 'Max eye placement reach (<= 4.5m)' },
    { key: 'blocksPerTick', name: 'Blocks / tick', type: 'number', min: 1, max: 12, step: 1, default: 4, description: 'Placements per tick' },
    { key: 'delay', name: 'Tick delay', type: 'number', min: 0, max: 10, step: 1, default: 0, description: 'Cooldown ticks between bursts' },
    { key: 'rotate', name: 'Rotate', type: 'enum', values: ['Silent', 'Client', 'None'], default: 'Silent', description: 'Silent: packet aim | Client: lock view | None: no aim' },
    { key: 'swing', name: 'Swing arm', type: 'bool', default: true, description: 'Send arm-swing animation' },
  ],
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
      const underY = getUnderFeetY(e.position)
      const placeOpts = {
        maxReach: reach,
        rotate: S.rotate,
        swing: S.swing,
        onSilentLook: (look) => { silentLook = look },
      }

      let placedCount = 0

      // 1. Ensure the block directly under the player's feet is bridged & placed first (just like Scaffold)
      const cx = Math.floor(e.position.x)
      const cz = Math.floor(e.position.z)
      if (!hasSolidOrRecentBlock(bot, cx, underY, cz)) {
        const chain = findBridgeChain(bot, cx, underY, cz, reach)
        if (chain) {
          for (const step of chain) {
            if (placedCount >= S.blocksPerTick) break
            if (placeAtTarget(bot, supply, step.x, step.y, step.z, placeOpts)) {
              placedCount++
            } else {
              break
            }
          }
        }
      }

      // 2. Fill all remaining reachable blocks around the player at y = underY and underground (y < underY)
      while (placedCount < S.blocksPerTick) {
        const candidates = collectUnderFillCandidates(bot, underY, reach)
        if (!candidates.length) break

        let placedInPass = false
        for (const c of candidates) {
          if (placeAtTarget(bot, supply, c.x, c.y, c.z, placeOpts)) {
            placedCount++
            placedInPass = true
            break
          }
        }
        if (!placedInPass) break
      }

      stabilizeOnPlacedFloor(bot, underY)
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

export default underFill
