import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'
import { getBlocksArray, readSectionBlockTypeId, stateIdToTypeId, colMinY, getWorldColumn } from '../core/tracker.js'
import { getViewPos } from '../core/camera.js'
import { drawItems } from '../core/render.js'

const COLORS = {
  Cyan: '#38d6ff',
  Orange: '#ff9933',
  Green: '#3ddc84',
  Purple: '#b26cff',
  Red: '#ff4444',
  Yellow: '#ffe13c',
}

const PASSABLE_NAMES = new Set([
  'air', 'cave_air', 'void_air',
  'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch', 'redstone_torch', 'redstone_wall_torch',
  'lantern', 'soul_lantern', 'rail', 'powered_rail', 'detector_rail', 'activator_rail',
  'redstone_wire', 'repeater', 'comparator', 'lever', 'stone_button', 'oak_button', 'polished_blackstone_button',
  'ladder', 'vine', 'glow_lichen', 'scaffolding', 'cobweb', 'tripwire', 'tripwire_hook',
  'oak_sign', 'wall_sign', 'oak_wall_sign', 'hanging_sign', 'pressure_plate', 'stone_pressure_plate',
])

const FOLIAGE_RE = /leaves|log|wood|grass_block|tall_grass|fern|flower|sapling|bamboo|sugar_cane|lily_pad|azalea|mangrove_roots|snow|ice|water|lava|kelp|seagrass/

const KIND_SOLID = 0
const KIND_AIR = 1
const KIND_FOLIAGE = 2
const KIND_UNLOADED = 3

let typeKindLut = null
let lastBlockLen = 0

let chunkQueue = []
let scannedChunks = new Set()
let chunkNodes = new Map()
let mergedBoxes = []
let dirtyMerge = false
let lastMergeTime = 0
let lastQueueRefresh = 0
let blockUpdateDebounce = null

const nKey = (x, y, z) => `${x},${y},${z}`
const cKey = (cx, cz) => `${cx},${cz}`

const ensureLuts = () => {
  const blocks = getBlocksArray()
  if (!blocks.length) return false
  if (typeKindLut && blocks.length === lastBlockLen) return true
  lastBlockLen = blocks.length

  let maxType = 0
  for (const b of blocks) if (b.id > maxType) maxType = b.id
  typeKindLut = new Uint8Array(maxType + 1)

  for (const b of blocks) {
    const n = b.name
    typeKindLut[b.id] = (PASSABLE_NAMES.has(n) || b.boundingBox === 'empty') ? KIND_AIR
      : FOLIAGE_RE.test(n) ? KIND_FOLIAGE
      : KIND_SOLID
  }
  return true
}

const makeNeighborhoodGetter = (bot, centerCx, centerCz) => {
  const world = bot.world
  const grid = new Array(9)
  let allNeighborsLoaded = true

  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const col = getWorldColumn(world, centerCx + dx, centerCz + dz)
      grid[(dx + 1) * 3 + (dz + 1)] = col
      if (!col && (dx === 0 || dz === 0)) allNeighborsLoaded = false
    }
  }

  const centerCol = grid[4]
  if (!centerCol) return { getKind: null, centerCol: null, allNeighborsLoaded: false }

  const minY = colMinY(centerCol)
  const tLut = typeKindLut

  const getKind = (x, y, z) => {
    const cx = x >> 4, cz = z >> 4
    const idx = (cx - centerCx + 1) * 3 + (cz - centerCz + 1)
    const col = grid[idx]
    if (!col) return KIND_UNLOADED
    const sIdx = (y - minY) >> 4
    const sec = col.sections?.[sIdx]
    if (!sec || sec.isEmpty?.()) return KIND_AIR
    const typeId = readSectionBlockTypeId(col, sec, x & 15, y & 15, z & 15, y)
    return tLut[typeId] ?? KIND_SOLID
  }
  return { getKind, centerCol, minY, allNeighborsLoaded }
}

const sectionHasAir = (sec) => {
  if (!sec || sec.isEmpty?.()) return false
  const palette = sec.palette ?? sec.data?.palette
  if (Array.isArray(palette) && palette.length > 0) {
    for (let i = 0; i < palette.length; i++) {
      const tId = stateIdToTypeId(palette[i])
      if (typeKindLut[tId] === KIND_AIR) return true
    }
    return false
  }
  if (typeof sec.data?.value === 'number') {
    return typeKindLut[stateIdToTypeId(sec.data.value)] === KIND_AIR
  }
  return true
}

const scanChunkFast = (bot, cx, cz, S) => {
  if (!ensureLuts()) return false
  const { getKind, centerCol, minY: colBaseY, allNeighborsLoaded } = makeNeighborhoodGetter(bot, cx, cz)
  if (!getKind || !centerCol) return false

  const minY = Math.max(S.minY, colBaseY)
  const maxY = S.maxY
  const minH = S.minHeight
  const maxH = S.maxHeight
  const maxW = S.maxWidth

  const baseX = cx * 16
  const baseZ = cz * 16
  const nodes = new Map()
  const sections = centerCol.sections

  const minSec = Math.max(0, (minY - colBaseY) >> 4)
  const maxSec = sections ? Math.min(sections.length - 1, (maxY - colBaseY) >> 4) : 15

  for (let sIdx = minSec; sIdx <= maxSec; sIdx++) {
    if (sections && !sectionHasAir(sections[sIdx])) continue

    const secStartY = Math.max(minY, colBaseY + sIdx * 16)
    const secEndY = Math.min(maxY, colBaseY + sIdx * 16 + 15)

    for (let lx = 0; lx < 16; lx++) {
      const x = baseX + lx
      for (let lz = 0; lz < 16; lz++) {
        const z = baseZ + lz
        let y = secStartY

        while (y <= secEndY) {
          if (getKind(x, y, z) !== KIND_AIR) { y++; continue }

          if (getKind(x, y - 1, z) !== KIND_SOLID) {
            y++
            while (y <= secEndY && getKind(x, y, z) === KIND_AIR) y++
            continue
          }

          let h = 1
          while (h <= maxH + 1 && (y + h) <= maxY + 2 && getKind(x, y + h, z) === KIND_AIR) h++

          if (h < minH || h > maxH || getKind(x, y + h, z) !== KIND_SOLID) {
            y += h + 1
            continue
          }

          let negX = 0, posX = 0, negXSolid = false, posXSolid = false
          for (let s = 1; s <= maxW + 1; s++) {
            const k0 = getKind(x - s, y, z)
            const k1 = h > 1 ? getKind(x - s, y + h - 1, z) : KIND_AIR
            if (k0 === KIND_AIR && k1 === KIND_AIR) negX++
            else { negXSolid = (k0 === KIND_SOLID || k1 === KIND_SOLID); break }
          }
          if (negXSolid && (1 + negX) <= maxW) {
            for (let s = 1; s <= maxW + 1 - negX; s++) {
              const k0 = getKind(x + s, y, z)
              const k1 = h > 1 ? getKind(x + s, y + h - 1, z) : KIND_AIR
              if (k0 === KIND_AIR && k1 === KIND_AIR) posX++
              else { posXSolid = (k0 === KIND_SOLID || k1 === KIND_SOLID); break }
            }
          }
          const validZDir = negXSolid && posXSolid && (1 + negX + posX) <= maxW

          let negZ = 0, posZ = 0, negZSolid = false, posZSolid = false
          for (let s = 1; s <= maxW + 1; s++) {
            const k0 = getKind(x, y, z - s)
            const k1 = h > 1 ? getKind(x, y + h - 1, z - s) : KIND_AIR
            if (k0 === KIND_AIR && k1 === KIND_AIR) negZ++
            else { negZSolid = (k0 === KIND_SOLID || k1 === KIND_SOLID); break }
          }
          if (negZSolid && (1 + negZ) <= maxW) {
            for (let s = 1; s <= maxW + 1 - negZ; s++) {
              const k0 = getKind(x, y, z + s)
              const k1 = h > 1 ? getKind(x, y + h - 1, z + s) : KIND_AIR
              if (k0 === KIND_AIR && k1 === KIND_AIR) posZ++
              else { posZSolid = (k0 === KIND_SOLID || k1 === KIND_SOLID); break }
            }
          }
          const validXDir = negZSolid && posZSolid && (1 + negZ + posZ) <= maxW

          if (validZDir || validXDir) {
            nodes.set(nKey(x, y, z), { x, y, z, h, validZDir, validXDir })
          }

          y += h + 1
        }
      }
    }
  }

  const ck = cKey(cx, cz)
  if (allNeighborsLoaded) scannedChunks.add(ck)

  const prevSize = chunkNodes.get(ck)?.size ?? 0
  if (nodes.size > 0) chunkNodes.set(ck, nodes)
  else chunkNodes.delete(ck)

  if (nodes.size > 0 || prevSize > 0) dirtyMerge = true
  return true
}

const rebuildTunnelBoxes = (S) => {
  dirtyMerge = false
  lastMergeTime = performance.now()

  const all = new Map()
  for (const map of chunkNodes.values()) {
    for (const [k, node] of map.entries()) all.set(k, node)
  }
  if (!all.size) { mergedBoxes = []; return }

  const minLen = S.minLength
  const allowStairs = S.staircases
  const confirmed = new Map()

  const findStep = (x, y, z, h, axis) => {
    const same = all.get(nKey(x, y, z))
    if (same && Math.abs(same.h - h) <= 1 && (axis === 'z' ? same.validZDir : same.validXDir)) return same
    if (!allowStairs) return null
    for (const dy of [-1, 1]) {
      const step = all.get(nKey(x, y + dy, z))
      if (step && Math.abs(step.h - h) <= 1 && (axis === 'z' ? step.validZDir : step.validXDir)) return step
    }
    return null
  }

  for (const node of all.values()) {
    let pass = false
    if (node.validZDir) {
      const chain = [node]
      let cur = node
      for (let i = 1; i < minLen + 2; i++) {
        const nxt = findStep(cur.x, cur.y, cur.z + 1, node.h, 'z')
        if (!nxt) break
        chain.push(nxt); cur = nxt
      }
      cur = node
      for (let i = 1; i < minLen + 2; i++) {
        const prv = findStep(cur.x, cur.y, cur.z - 1, node.h, 'z')
        if (!prv) break
        chain.push(prv); cur = prv
      }
      if (chain.length >= minLen) {
        pass = true
        for (const c of chain) confirmed.set(nKey(c.x, c.y, c.z), c)
      }
    }
    if (!pass && node.validXDir) {
      const chain = [node]
      let cur = node
      for (let i = 1; i < minLen + 2; i++) {
        const nxt = findStep(cur.x + 1, cur.y, cur.z, node.h, 'x')
        if (!nxt) break
        chain.push(nxt); cur = nxt
      }
      cur = node
      for (let i = 1; i < minLen + 2; i++) {
        const prv = findStep(cur.x - 1, cur.y, cur.z, node.h, 'x')
        if (!prv) break
        chain.push(prv); cur = prv
      }
      if (chain.length >= minLen) {
        for (const c of chain) confirmed.set(nKey(c.x, c.y, c.z), c)
      }
    }
  }

  if (!confirmed.size) { mergedBoxes = []; return }

  const used = new Set()
  const boxes = []

  for (const [k, start] of confirmed.entries()) {
    if (used.has(k)) continue
    used.add(k)

    const y = start.y
    const h = start.h
    let x0 = start.x, x1 = start.x
    let z0 = start.z, z1 = start.z

    while (true) {
      const nk = nKey(x1 + 1, y, z0)
      const n = confirmed.get(nk)
      if (!n || used.has(nk) || n.h !== h) break
      used.add(nk); x1++
    }
    while (true) {
      const nk = nKey(x0 - 1, y, z0)
      const n = confirmed.get(nk)
      if (!n || used.has(nk) || n.h !== h) break
      used.add(nk); x0--
    }
    while (true) {
      let ok = true
      for (let x = x0; x <= x1; x++) {
        const nk = nKey(x, y, z1 + 1)
        const n = confirmed.get(nk)
        if (!n || used.has(nk) || n.h !== h) { ok = false; break }
      }
      if (!ok) break
      for (let x = x0; x <= x1; x++) used.add(nKey(x, y, z1 + 1))
      z1++
    }
    while (true) {
      let ok = true
      for (let x = x0; x <= x1; x++) {
        const nk = nKey(x, y, z0 - 1)
        const n = confirmed.get(nk)
        if (!n || used.has(nk) || n.h !== h) { ok = false; break }
      }
      if (!ok) break
      for (let x = x0; x <= x1; x++) used.add(nKey(x, y, z0 - 1))
      z0--
    }

    boxes.push({
      x0, y0: y, z0,
      x1: x1 + 1, y1: y + h, z1: z1 + 1,
      cx: (x0 + x1 + 1) / 2,
      cy: y + h / 2,
      cz: (z0 + z1 + 1) / 2,
    })
  }

  mergedBoxes = boxes
}

const refreshChunkQueue = (S) => {
  lastQueueRefresh = performance.now()
  const world = state.bot?.world
  if (!world) return
  const me = getViewPos()
  const rChunks = Math.ceil(S.range / 16)
  const myCx = Math.floor(me.x / 16)
  const myCz = Math.floor(me.z / 16)

  const list = []
  for (let dx = -rChunks; dx <= rChunks; dx++) {
    for (let dz = -rChunks; dz <= rChunks; dz++) {
      const dist = Math.hypot(dx * 16, dz * 16)
      if (dist > S.range + 16) continue
      const cx = myCx + dx, cz = myCz + dz
      const ck = cKey(cx, cz)
      if (scannedChunks.has(ck)) continue
      if (!getWorldColumn(world, cx, cz)) continue
      list.push({ cx, cz, dist })
    }
  }
  list.sort((a, b) => a.dist - b.dist)
  chunkQueue = list

  for (const ck of [...scannedChunks, ...chunkNodes.keys()]) {
    const [cx, cz] = ck.split(',').map(Number)
    if (Math.hypot((cx - myCx) * 16, (cz - myCz) * 16) > S.range + 64) {
      scannedChunks.delete(ck)
      if (chunkNodes.delete(ck)) dirtyMerge = true
    }
  }
}

const resetAll = () => {
  chunkNodes.clear()
  scannedChunks.clear()
  chunkQueue = []
  mergedBoxes = []
  dirtyMerge = false
}

const tunnelEsp = defineModule({
  id: 'tunnel-esp', name: 'TunnelESP', category: 'Render', bind: null,
  description: 'Highlight player-dug tunnels, highways & stairs',
  settings: [
    { key: 'range', name: 'Range (X/Z)', type: 'number', min: 16, max: 128, step: 8, default: 64 },
    { key: 'minLength', name: 'Min length', type: 'number', min: 3, max: 15, step: 1, default: 5 },
    { key: 'minHeight', name: 'Min height', type: 'number', min: 1, max: 3, step: 1, default: 1 },
    { key: 'maxHeight', name: 'Max height', type: 'number', min: 2, max: 5, step: 1, default: 3 },
    { key: 'maxWidth', name: 'Max width', type: 'number', min: 1, max: 5, step: 1, default: 3 },
    { key: 'staircases', name: 'Staircases', type: 'bool', default: true },
    { key: 'minY', name: 'Min Y', type: 'number', min: -64, max: 128, step: 8, default: -64 },
    { key: 'maxY', name: 'Max Y', type: 'number', min: 0, max: 256, step: 8, default: 120 },
    { key: 'budget', name: 'Scan budget (ms)', type: 'number', min: 1, max: 8, step: 0.5, default: 3 },
    { key: 'color', name: 'Color', type: 'enum', values: Object.keys(COLORS), default: 'Cyan' },
    { key: 'lineWidth', name: 'Line width', type: 'number', min: 0.5, max: 4, step: 0.5, default: 1.5 },
    { key: 'fill', name: 'Fill', type: 'bool', default: true },
    { key: 'fillAlpha', name: 'Fill opacity', type: 'number', min: 0.05, max: 0.5, step: 0.05, default: 0.14 },
    { key: 'tracers', name: 'Tracers', type: 'bool', default: false },
    { name: 'Rescan all chunks', type: 'button', text: 'Rescan', action: (m) => { resetAll(); refreshChunkQueue(m.s) } },
  ],
  info: () => mergedBoxes.length,
  onChange: (m, k) => {
    if (['color', 'lineWidth', 'fill', 'fillAlpha', 'tracers', 'budget'].includes(k)) return
    resetAll()
    if (state.bot && m.enabled) refreshChunkQueue(m.s)
  },
  onEnable: (m) => { resetAll(); refreshChunkQueue(m.s) },
  onDisable: () => { resetAll() },
  botEvents: {
    blockUpdate: (m, oldB, newB) => {
      const pos = newB?.position ?? oldB?.position
      if (!pos) return
      const cx = pos.x >> 4, cz = pos.z >> 4
      clearTimeout(blockUpdateDebounce)
      blockUpdateDebounce = setTimeout(() => { scannedChunks.delete(cKey(cx, cz)) }, 250)
    },
    respawn: (m) => {
      resetAll()
      setTimeout(() => { if (m.enabled) refreshChunkQueue(m.s) }, 600)
    },
  },
  onFrame: (m) => {
    const bot = state.bot
    if (!bot?.entity?.position) return
    const S = m.s
    const now = performance.now()
    if (now - lastQueueRefresh > 600) refreshChunkQueue(S)
    if (chunkQueue.length) {
      const deadline = performance.now() + S.budget
      while (chunkQueue.length && performance.now() < deadline) {
        const next = chunkQueue.shift()
        scanChunkFast(bot, next.cx, next.cz, S)
      }
    }
    if (dirtyMerge && (!chunkQueue.length || now - lastMergeTime > 180)) {
      rebuildTunnelBoxes(S)
    }
  },
  render: (m, toClip) => {
    if (!mergedBoxes.length) return
    const S = m.s
    const me = getViewPos()
    const color = COLORS[S.color] ?? '#38d6ff'
    const items = []
    for (const b of mergedBoxes) {
      if (Math.hypot(b.cx - me.x, b.cz - me.z) > S.range) continue
      items.push({ x0: b.x0, y0: b.y0, z0: b.z0, x1: b.x1, y1: b.y1, z1: b.z1, color })
    }
    drawItems(toClip, items, { lineWidth: S.lineWidth, alpha: 0.85, fill: S.fill, fillAlpha: S.fillAlpha, tracers: S.tracers })
  },
})

export default tunnelEsp
