import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'
import { store, save } from '../core/store.js'
import { getBlocksArray } from '../core/tracker.js'
import { getViewPos } from '../core/camera.js'
import { drawLabels } from '../core/render.js'

store.visitedPortals ??= []   // Array of { dim, x, y, z, t }

const COLORS = {
  Red: '#ff5555',
  Gray: '#aaaaaa',
  Purple: '#b266ff',
  Yellow: '#ffcc33',
}

let portalBlockId = null
let pendingArrivalCheck = false
let tickCounter = 0

const getDimension = () =>
  String(state.bot?.game?.dimension ?? 'overworld').replace(/^minecraft:/, '')

const getPortalBlockId = () => {
  if (portalBlockId !== null) return portalBlockId
  const b = getBlocksArray().find(x => x.name === 'nether_portal')
  if (b) portalBlockId = b.id
  return portalBlockId
}

export const isPortalVisited = (dim, x, y, z, radius = 8) => {
  for (let i = 0; i < store.visitedPortals.length; i++) {
    const p = store.visitedPortals[i]
    if (p.dim !== dim) continue
    if (Math.hypot(p.x - x, p.y - y, p.z - z) <= radius) return true
  }
  return false
}

// Used by BlockESP: returns true if a nether_portal block at (x, y, z) should be hidden
export const shouldHidePortalBlock = (x, y, z) => {
  if (!portalTracker.enabled) return false
  return isPortalVisited(getDimension(), x + 0.5, y + 0.5, z + 0.5, portalTracker.s.radius)
}

// Finds the top-center of a portal near (x, y, z) so the "Visited" label sits cleanly above the portal frame
const snapToPortalTopCenter = (bot, x, y, z) => {
  const Vec3 = globalThis.Vec3
  if (!Vec3 || !bot) return { x, y: y + 1.5, z }
  const id = getPortalBlockId()
  let minX = Infinity, maxX = -Infinity
  let maxY = -Infinity
  let minZ = Infinity, maxZ = -Infinity
  let found = false
  const bx = Math.floor(x), by = Math.floor(y), bz = Math.floor(z)
  const v = new Vec3(0, 0, 0)

  for (let dx = -3; dx <= 3; dx++) {
    for (let dy = -3; dy <= 4; dy++) {
      for (let dz = -3; dz <= 3; dz++) {
        v.x = bx + dx; v.y = by + dy; v.z = bz + dz
        const t = bot.world?.getBlockType ? bot.world.getBlockType(v) : bot.blockAt(v, false)?.type
        if (t === id && id !== null) {
          found = true
          if (v.x < minX) minX = v.x
          if (v.x + 1 > maxX) maxX = v.x + 1
          if (v.y + 1 > maxY) maxY = v.y + 1
          if (v.z < minZ) minZ = v.z
          if (v.z + 1 > maxZ) maxZ = v.z + 1
        }
      }
    }
  }

  if (!found) return { x, y: y + 1.5, z }
  return { x: (minX + maxX) / 2, y: maxY, z: (minZ + maxZ) / 2 }
}

const markVisited = (dim, x, y, z) => {
  const r = portalTracker.s?.radius ?? 8
  if (isPortalVisited(dim, x, y, z, r)) return false
  const snapped = snapToPortalTopCenter(state.bot, x, y, z)
  store.visitedPortals.push({
    dim,
    x: Math.round(snapped.x * 10) / 10,
    y: Math.round(snapped.y * 10) / 10,
    z: Math.round(snapped.z * 10) / 10,
    t: Date.now(),
  })
  save()
  portalTracker.refresh()
  return true
}

const checkPlayerInPortal = () => {
  const bot = state.bot
  const pos = bot?.entity?.position
  if (!pos) return false
  const id = getPortalBlockId()
  if (id === null) return false

  const dim = getDimension()
  const bx = Math.floor(pos.x), by = Math.floor(pos.y), bz = Math.floor(pos.z)
  const Vec3 = globalThis.Vec3
  const v = Vec3 ? new Vec3(0, 0, 0) : null

  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = 0; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        let isPortal = false
        if (v && bot.world?.getBlockType) {
          v.x = bx + dx; v.y = by + dy; v.z = bz + dz
          isPortal = bot.world.getBlockType(v) === id
        } else {
          isPortal = bot.blockAt(pos.offset(dx, dy, dz), false)?.name === 'nether_portal'
        }
        if (isPortal) {
          markVisited(dim, bx + dx + 0.5, by + dy + 0.5, bz + dz + 0.5)
          return true
        }
      }
    }
  }
  return false
}

const checkArrivalPortal = () => {
  const bot = state.bot
  const pos = bot?.entity?.position
  if (!pos) return false
  const id = getPortalBlockId()
  if (id === null) return false

  const Vec3 = globalThis.Vec3
  if (!Vec3) return false
  const bx = Math.floor(pos.x), by = Math.floor(pos.y), bz = Math.floor(pos.z)
  const v = new Vec3(0, 0, 0)

  for (let r = 0; r <= 5; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        for (let dy = -2; dy <= 3; dy++) {
          v.x = bx + dx; v.y = by + dy; v.z = bz + dz
          const t = bot.world?.getBlockType ? bot.world.getBlockType(v) : bot.blockAt(v, false)?.type
          if (t === id) {
            markVisited(getDimension(), v.x + 0.5, v.y + 0.5, v.z + 0.5)
            return true
          }
        }
      }
    }
  }
  return false
}

const portalTracker = defineModule({
  id: 'portal-tracker', name: 'PortalTracker', category: 'Render', default: true, bind: null,
  description: 'Tag visited Nether portals & mute in BlockESP',
  settings: [
    { key: 'range', name: 'Range (X/Z)', type: 'number', min: 8, max: 160, step: 4, default: 64, description: 'Horizontal label display radius (m)' },
    { key: 'showText', name: 'Visited text', type: 'bool', default: true, description: 'Render "Visited" tag above used portals' },
    { key: 'distance', name: 'Show distance', type: 'bool', default: false, description: 'Show meter distance on tag' },
    { key: 'color', name: 'Text color', type: 'enum', values: Object.keys(COLORS), default: 'Red' },
    { key: 'radius', name: 'Portal radius', type: 'number', min: 4, max: 24, step: 1, default: 8, description: 'BlockESP suppression radius around portal' },
    { name: 'Mark nearest visited', type: 'button', text: 'Mark nearest', description: 'Tag closest portal within 12m', action: () => {
      checkArrivalPortal()
    } },
    { name: 'Unmark nearest portal', type: 'button', text: 'Unmark nearest', description: 'Clear visited tag within 16m', action: (m) => {
      const pos = state.bot?.entity?.position
      if (!pos) return
      const dim = getDimension()
      store.visitedPortals = store.visitedPortals.filter(p => !(p.dim === dim && Math.hypot(p.x - pos.x, p.y - pos.y, p.z - pos.z) <= Math.max(16, m.s.radius)))
      save()
      m.refresh()
    } },
    { name: 'Clear visited history', type: 'button', text: 'Clear all', description: 'Wipe all saved visited portals', action: (m) => {
      store.visitedPortals = []
      save()
      m.refresh()
    } },
  ],
  info: () => store.visitedPortals.length,
  botEvents: {
    physicsTick: () => {
      // Only check every 5 ticks (4 times a second) for zero overhead
      if (++tickCounter % 5 !== 0) return
      checkPlayerInPortal()
      if (pendingArrivalCheck && checkArrivalPortal()) {
        pendingArrivalCheck = false
      }
    },
    respawn: () => {
      pendingArrivalCheck = true
      setTimeout(() => {
        if (!checkPlayerInPortal()) checkArrivalPortal()
      }, 600)
      setTimeout(() => { pendingArrivalCheck = false }, 4000)
    },
  },
  render: (m, toClip) => {
    const S = m.s
    if (!S.showText || !store.visitedPortals.length) return
    const me = getViewPos()
    const dim = getDimension()
    const color = COLORS[S.color] ?? '#ff5555'
    const items = []

    for (let i = 0; i < store.visitedPortals.length; i++) {
      const p = store.visitedPortals[i]
      if (p.dim !== dim) continue
      const dx = p.x - me.x, dy = p.y - me.y, dz = p.z - me.z
      if (Math.hypot(dx, dz) > S.range) continue
      items.push({
        x0: p.x - 0.5, y0: p.y - 1, z0: p.z - 0.5,
        x1: p.x + 0.5, y1: p.y,     z1: p.z + 0.5,
        color,
        dist: Math.hypot(dx, dy, dz),
      })
    }

    if (!items.length) return
    drawLabels(toClip, items, it => S.distance ? `Visited ${Math.round(it.dist)}m` : 'Visited')
  },
})

export default portalTracker