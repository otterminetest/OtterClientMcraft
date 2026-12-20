import { state, key } from './state.js'
import { RESCAN_MS } from './config.js'
import { getViewPos } from './camera.js'

export const trackers = []

export const getRegistry = () => {
  const g = globalThis
  return state.bot?.registry ?? g.loadedData ?? g.mcData
}

export const getBlocksArray = () => {
  const reg = getRegistry()
  return reg?.blocksArray ?? Object.values(reg?.blocksByName ?? {})
}

// Fast stateId -> blockTypeId resolver using flat Uint16Array LUT with automatic cache invalidation
// when registry or blocksByStateId finishes loading, plus self-healing fallback to blocksByStateId & 1.8-1.12 metadata shift.
let stateToTypeLut = null
let lastBlockCount = 0
let lastRegRef = null
let lastHasByState = false

export const getStateToTypeLut = () => {
  const reg = getRegistry()
  const blocks = getBlocksArray()
  if (!blocks.length) return null
  const byState = reg?.blocksByStateId
  const hasByState = Boolean(byState)

  if (
    stateToTypeLut &&
    reg === lastRegRef &&
    blocks.length === lastBlockCount &&
    hasByState === lastHasByState
  ) {
    return stateToTypeLut
  }

  lastRegRef = reg
  lastBlockCount = blocks.length
  lastHasByState = hasByState

  let maxState = 0
  if (Array.isArray(byState)) {
    maxState = byState.length - 1
  } else if (byState && typeof byState === 'object') {
    for (const k of Object.keys(byState)) {
      const n = Number(k)
      if (n > maxState) maxState = n
    }
  }
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (typeof b.maxStateId === 'number' && b.maxStateId > maxState) maxState = b.maxStateId
    else if (typeof b.defaultState === 'number' && b.defaultState > maxState) maxState = b.defaultState
  }

  if (maxState > 0 && maxState < 300000) {
    stateToTypeLut = new Uint16Array(maxState + 1)
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      const minS = b.minStateId ?? b.defaultState
      const maxS = b.maxStateId ?? b.defaultState ?? minS
      if (typeof minS === 'number') {
        for (let s = minS; s <= maxS; s++) stateToTypeLut[s] = b.id
      }
    }
    if (Array.isArray(byState)) {
      for (let s = 0; s < byState.length; s++) {
        const b = byState[s]
        if (b && typeof b.id === 'number') stateToTypeLut[s] = b.id
      }
    } else if (byState) {
      for (const [s, b] of Object.entries(byState)) {
        if (b && typeof b.id === 'number') stateToTypeLut[Number(s)] = b.id
      }
    }
  } else {
    stateToTypeLut = null
  }
  return stateToTypeLut
}

export const stateIdToTypeId = (stateId) => {
  if (stateId == null || stateId <= 0) return 0
  const lut = getStateToTypeLut()
  if (lut && stateId < lut.length) {
    const id = lut[stateId]
    if (id > 0) return id
  }
  const reg = getRegistry()
  const byState = reg?.blocksByStateId
  const b = byState?.[stateId]
  if (b && typeof b.id === 'number') {
    if (lut && stateId < lut.length) lut[stateId] = b.id
    return b.id
  }
  if (!lut && !byState && reg?.blocks) {
    const legacyId = stateId >> 4
    if (legacyId > 0 && reg.blocks[legacyId]) return legacyId
  }
  return 0
}

// O(1) getter-probe detector: determines in ~10ns whether `sec.getBlockStateId` reads `.x/.y/.z` from an object
// argument (mode 2) or takes 3 numeric coordinates `(lx, ly, lz)` (mode 1), regardless of minification or rest/default args!
const localPos = { x: 0, y: 0, z: 0 }
const colPos = { x: 0, y: 0, z: 0 }
let probeTouchedObj = false
const probeArg = {
  get x() { probeTouchedObj = true; return 0 },
  get y() { probeTouchedObj = true; return 0 },
  get z() { probeTouchedObj = true; return 0 },
  valueOf() { return 0 },
}
const fnModeCache = new WeakMap() // Function -> 1 | 2
let lastFnRef = null
let lastFnMode = 0

const getSecFnMode = (sec, fn) => {
  if (fn === lastFnRef) return lastFnMode
  if (fn.length >= 3) { lastFnRef = fn; lastFnMode = 1; return 1 }
  const cached = fnModeCache.get(fn)
  if (cached !== undefined) {
    lastFnRef = fn
    lastFnMode = cached
    return cached
  }
  probeTouchedObj = false
  try {
    fn.call(sec, probeArg, 0, 0)
  } catch { /* ignore */ }
  const mode = probeTouchedObj ? 2 : 1
  fnModeCache.set(fn, mode)
  lastFnRef = fn
  lastFnMode = mode
  return mode
}

export const readSectionBlockTypeId = (col, sec, lx, ly, lz, wy) => {
  if (sec && typeof sec.getBlockStateId === 'function') {
    const fn = sec.getBlockStateId
    const mode = fn === lastFnRef ? lastFnMode : getSecFnMode(sec, fn)
    let stateId
    if (mode === 2) {
      localPos.x = lx; localPos.y = ly; localPos.z = lz
      stateId = fn.call(sec, localPos)
    } else {
      stateId = fn.call(sec, lx, ly, lz)
    }
    if (typeof stateId === 'number') return stateIdToTypeId(stateId)
  }
  if (sec && typeof sec.getBlockType === 'function') {
    const fn = sec.getBlockType
    const mode = fn === lastFnRef ? lastFnMode : getSecFnMode(sec, fn)
    if (mode === 2) {
      localPos.x = lx; localPos.y = ly; localPos.z = lz
      return fn.call(sec, localPos) ?? 0
    }
    return fn.call(sec, lx, ly, lz) ?? 0
  }
  if (col && typeof col.getBlockType === 'function') {
    colPos.x = lx; colPos.y = wy; colPos.z = lz
    return col.getBlockType(colPos) ?? 0
  }
  if (col && typeof col.getBlockStateId === 'function') {
    colPos.x = lx; colPos.y = wy; colPos.z = lz
    return stateIdToTypeId(col.getBlockStateId(colPos))
  }
  return 0
}

export const colMinY = (col) => {
  if (typeof col?.minY === 'number') return col.minY
  const dim = String(state.bot?.game?.dimension ?? 'overworld')
  if (dim.includes('overworld') && (col?.sections?.length ?? 0) >= 24) return -64
  return 0
}

const isSyncColumn = (c) => Boolean(c && typeof c === 'object' && typeof c.then !== 'function')

const lookupMapOrObj = (storeObj, keyStr) => {
  if (!storeObj) return null
  const c = typeof storeObj.get === 'function' ? storeObj.get(keyStr) : storeObj[keyStr]
  return isSyncColumn(c) ? c : null
}

export const getWorldColumn = (world, cx, cz) => {
  if (!world) return null
  if (typeof world.getColumn === 'function') {
    const c = world.getColumn(cx, cz)
    if (isSyncColumn(c)) return c
  }
  if (typeof world.sync?.getColumn === 'function') {
    const c = world.sync.getColumn(cx, cz)
    if (isSyncColumn(c)) return c
  }
  const k = `${cx},${cz}`
  return (
    lookupMapOrObj(world.columns, k) ??
    lookupMapOrObj(world.sync?.columns, k) ??
    lookupMapOrObj(world.async?.columns, k) ??
    null
  )
}

export const forEachWorldColumn = (world, cb) => {
  if (!world) return 0
  let count = 0
  const seen = new Set()
  const emitCol = (cx, cz, col) => {
    const x = Number(cx), z = Number(cz)
    if (!Number.isFinite(x) || !Number.isFinite(z) || !isSyncColumn(col)) return
    const k = `${x},${z}`
    if (seen.has(k)) return
    seen.add(k)
    count++
    cb(x, z, col)
  }

  for (const host of [world, world.sync, world.async]) {
    if (!host) continue
    if (typeof host.getColumns === 'function') {
      try {
        const list = host.getColumns()
        if (Array.isArray(list)) {
          for (let i = 0; i < list.length; i++) {
            const entry = list[i]
            if (entry) emitCol(entry.chunkX ?? entry.x, entry.chunkZ ?? entry.z, entry.column ?? entry)
          }
        }
      } catch { /* ignore */ }
    }
    const cols = host.columns
    if (cols && typeof cols === 'object') {
      if (typeof cols.entries === 'function') {
        for (const [k, col] of cols.entries()) {
          const comma = String(k).indexOf(',')
          if (comma > 0) emitCol(k.slice(0, comma), k.slice(comma + 1), col)
        }
      } else {
        for (const k of Object.keys(cols)) {
          const comma = k.indexOf(',')
          if (comma > 0) emitCol(k.slice(0, comma), k.slice(comma + 1), cols[k])
        }
      }
    }
  }
  return count
}

const scanSingleColumnMatches = (col, cx, cz, minY, idsMap) => {
  const matches = []
  const sections = col.sections
  if (!sections) return matches

  const baseX = cx * 16
  const baseZ = cz * 16

  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const sec = sections[sIdx]
    if (!sec) continue

    const baseY = minY + sIdx * 16

    if (typeof sec.data?.value === 'number') {
      const sid = sec.data.value
      if (sid <= 0) continue
      const tid = stateIdToTypeId(sid)
      const v = tid > 0 ? idsMap.get(tid) : undefined
      if (v === undefined) continue
      for (let ly = 0; ly < 16; ly++) {
        const wy = baseY + ly
        for (let lz = 0; lz < 16; lz++) {
          const wz = baseZ + lz
          for (let lx = 0; lx < 16; lx++) {
            matches.push({ x: baseX + lx, y: wy, z: wz, v })
          }
        }
      }
      continue
    }

    const palette = sec.palette ?? sec.data?.palette
    if (Array.isArray(palette) && palette.length > 0 && typeof palette[0] === 'number') {
      let hasAny = false
      for (let i = 0; i < palette.length; i++) {
        const tid = stateIdToTypeId(palette[i])
        if (tid > 0 && idsMap.has(tid)) { hasAny = true; break }
      }
      if (!hasAny) continue
    } else if (sec.isEmpty?.()) {
      continue
    }

    for (let lx = 0; lx < 16; lx++) {
      const wx = baseX + lx
      for (let lz = 0; lz < 16; lz++) {
        const wz = baseZ + lz
        for (let ly = 0; ly < 16; ly++) {
          const wy = baseY + ly
          const typeId = readSectionBlockTypeId(col, sec, lx, ly, lz, wy)
          if (typeId <= 0) continue
          const v = idsMap.get(typeId)
          if (v !== undefined) {
            matches.push({ x: wx, y: wy, z: wz, v })
          }
        }
      }
    }
  }

  return matches
}

const scanColumnsCached = (bot, t, xzRange, maxCount) => {
  const idsMap = t.ids
  const world = bot.world
  const center = getViewPos()
  const myCx = Math.floor(center.x / 16)
  const myCz = Math.floor(center.z / 16)
  const rChunks = Math.ceil(xzRange / 16)
  const rSq = xzRange * xzRange

  const dim = String(bot.game?.dimension ?? 'overworld')
  if (t.lastDim !== dim) {
    t.chunkCache.clear()
    t.dirtyChunks.clear()
    t.lastDim = dim
  }

  const cols = []
  for (let dx = -rChunks; dx <= rChunks; dx++) {
    for (let dz = -rChunks; dz <= rChunks; dz++) {
      const cx = myCx + dx, cz = myCz + dz
      const col = getWorldColumn(world, cx, cz)
      if (!col?.sections) continue
      const dSq = (dx * 16) * (dx * 16) + (dz * 16) * (dz * 16)
      cols.push({ cx, cz, col, dSq })
    }
  }

  if (!cols.length && !getStateToTypeLut()) {
    const point = globalThis.Vec3 ? new globalThis.Vec3(center.x, center.y, center.z) : bot.entity.position
    let positions = []
    try {
      positions = bot.findBlocks({ point, matching: [...idsMap.keys()], maxDistance: Math.min(xzRange, 128), count: maxCount })
    } catch { return new Map() }
    const next = new Map()
    for (const p of positions) {
      const b = bot.blockAt(p, false)
      const v = b && idsMap.get(b.type)
      if (v) next.set(key(p.x, p.y, p.z), { x: p.x, y: p.y, z: p.z, v })
    }
    return next
  }

  cols.sort((a, b) => a.dSq - b.dSq)
  const minY = colMinY(cols[0]?.col)
  const next = new Map()

  for (let cIdx = 0; cIdx < cols.length; cIdx++) {
    const { cx, cz, col } = cols[cIdx]
    const ck = `${cx},${cz}`
    let entry = t.chunkCache.get(ck)

    if (!entry || entry.col !== col || t.dirtyChunks.has(ck)) {
      const matches = scanSingleColumnMatches(col, cx, cz, minY, idsMap)
      entry = { col, matches }
      t.chunkCache.set(ck, entry)
      t.dirtyChunks.delete(ck)
    }

    const matches = entry.matches
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]
      const dx = m.x + 0.5 - center.x
      const dz = m.z + 0.5 - center.z
      if (dx * dx + dz * dz > rSq) continue
      next.set(key(m.x, m.y, m.z), m)
      if (next.size >= maxCount) return next
    }
  }

  if (t.chunkCache.size > 900) {
    for (const ck of t.chunkCache.keys()) {
      const [cx, cz] = ck.split(',').map(Number)
      if (Math.abs(cx - myCx) > rChunks + 4 || Math.abs(cz - myCz) > rChunks + 4) {
        t.chunkCache.delete(ck)
      }
    }
  }

  return next
}

export const makeTracker = (mod, cfg) => {
  const t = {
    ids: new Map(),
    tracked: new Map(),
    chunkCache: new Map(),
    dirtyChunks: new Set(),
    lastDim: '',
    timer: null,
  }
  const staggerOffset = trackers.length * 350

  t.rescan = () => {
    const bot = state.bot
    if (!bot?.entity?.position || !mod.enabled) return
    if (t.ids.size === 0) cfg.build(t)
    if (t.ids.size === 0) { t.tracked = new Map(); return }
    t.tracked = scanColumnsCached(bot, t, cfg.range(), cfg.max())
  }

  t.update = (oldB, newB) => {
    if (!mod.enabled) return
    const pos = newB?.position ?? oldB?.position
    if (!pos) return
    const ck = `${Math.floor(pos.x) >> 4},${Math.floor(pos.z) >> 4}`
    t.dirtyChunks.add(ck)
    const k = key(pos.x, pos.y, pos.z)
    const v = newB ? t.ids.get(newB.type) : null
    if (v) t.tracked.set(k, { x: pos.x, y: pos.y, z: pos.z, v })
    else t.tracked.delete(k)
  }

  t.rebuild = () => {
    t.ids.clear()
    t.chunkCache.clear()
    t.dirtyChunks.clear()
    cfg.build(t)
    t.rescan()
  }

  t.start = () => {
    t.rebuild()
    clearInterval(t.timer)
    setTimeout(() => {
      if (!mod.enabled) return
      clearInterval(t.timer)
      t.timer = setInterval(t.rescan, RESCAN_MS)
    }, staggerOffset)
  }

  t.stop = () => {
    clearInterval(t.timer)
    t.timer = null
    t.tracked = new Map()
    t.chunkCache.clear()
    t.dirtyChunks.clear()
  }

  trackers.push(t)
  return t
}
