// ───────────────────────── 1-Bit Region Bitmaps, Unload Dedupe Eviction, RLE/Delta Codec & Gzip Stream Codec ─────────────────────────
import { normalizeDimension, parseChunkKey } from './dimensions.js'
import { blockColor } from '../block-esp.js'

export const SCAN_SCHEMA_V8 = 'otter-worldscan/8'

// Signed chunk coords [-2,097,152 .. +2,097,151] (±33.5M blocks > ±30M MC border) packed into exact 44-bit IEEE-754 integer
const CHUNK_OFFSET = 0x200000
const CHUNK_STRIDE = 0x400000

export const packChunkXZ = (cx, cz) => ((cx + CHUNK_OFFSET) * CHUNK_STRIDE) + (cz + CHUNK_OFFSET)
export const unpackChunkX = (key) => Math.floor(key / CHUNK_STRIDE) - CHUNK_OFFSET
export const unpackChunkZ = (key) => (key % CHUNK_STRIDE) - CHUNK_OFFSET

// 20-bit local coordinate + 3-bit category tag => 23-bit V8 SMI (zero heap / string allocations)
export const CAT_TAG_STORAGE = 0
export const CAT_TAG_BED = 1
export const CAT_TAG_PORTAL = 2
export const CAT_TAG_MAP = 3
export const CAT_TAG_BUILD = 4

export const MAX_LIVE_DEDUPE_CHUNKS = 1024

export const packLocalBlockTag = (x, y, z, catTag) =>
  ((catTag & 7) << 20) | (((y + 2048) & 0xfff) << 8) | ((z & 15) << 4) | (x & 15)

// Fast 32-bit SWAR popcount
export const popcount32 = (v) => {
  let x = v >>> 0
  x = x - ((x >>> 1) & 0x55555555)
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

/**
 * 2D Sparse Region Bitmap (`64x64` chunks per region = `128` Uint32 words = `512 bytes` = `1 bit/chunk`).
 * Tracks 100,000+ chunks in ~16 KB with O(1) bit lookups and zero V8 Set/Map object tracing!
 */
export class RegionBitset2D {
  constructor() {
    this.regions = new Map() // packedRegionXZ(rx, rz) -> Uint32Array(128)
    this.size = 0
  }

  has(cx, cz) {
    const words = this.regions.get(packChunkXZ(cx >> 6, cz >> 6))
    if (!words) return false
    const lx = cx & 63
    const lz = cz & 63
    return (words[(lz << 1) | (lx >>> 5)] & (1 << (lx & 31))) !== 0
  }

  add(cx, cz) {
    const rk = packChunkXZ(cx >> 6, cz >> 6)
    let words = this.regions.get(rk)
    if (!words) {
      words = new Uint32Array(128)
      this.regions.set(rk, words)
    }
    const lx = cx & 63
    const lz = cz & 63
    const wi = (lz << 1) | (lx >>> 5)
    const mask = (1 << (lx & 31)) >>> 0
    const prev = words[wi]
    if ((prev & mask) !== 0) return false
    words[wi] = (prev | mask) >>> 0
    this.size++
    return true
  }

  delete(cx, cz) {
    const rk = packChunkXZ(cx >> 6, cz >> 6)
    const words = this.regions.get(rk)
    if (!words) return false
    const lx = cx & 63
    const lz = cz & 63
    const wi = (lz << 1) | (lx >>> 5)
    const mask = (1 << (lx & 31)) >>> 0
    if ((words[wi] & mask) === 0) return false
    words[wi] = (words[wi] & ~mask) >>> 0
    this.size--
    let any = 0
    for (let i = 0; i < 128; i++) {
      any |= words[i]
      if (any !== 0) break
    }
    if (any === 0) this.regions.delete(rk)
    return true
  }

  clear() {
    this.regions.clear()
    this.size = 0
  }

  byteLength() {
    return this.regions.size * 512
  }

  // Counts set bits inside [minCx..maxCx] x [minCz..maxCz] via 32-bit word popcount
  countInBox(minCx, maxCx, minCz, maxCz) {
    if (this.size === 0 || minCx > maxCx || minCz > maxCz) return 0
    const minRx = minCx >> 6, maxRx = maxCx >> 6
    const minRz = minCz >> 6, maxRz = maxCz >> 6
    let count = 0

    for (const [rk, words] of this.regions.entries()) {
      const rx = unpackChunkX(rk)
      if (rx < minRx || rx > maxRx) continue
      const rz = unpackChunkZ(rk)
      if (rz < minRz || rz > maxRz) continue

      const baseX = rx << 6
      const baseZ = rz << 6

      // Fast path: entire 64x64 region lies inside target box
      if (baseX >= minCx && baseX + 63 <= maxCx && baseZ >= minCz && baseZ + 63 <= maxCz) {
        for (let w = 0; w < 128; w++) {
          const val = words[w]
          if (val !== 0) count += popcount32(val)
        }
        continue
      }

      // Boundary region: apply exact row range and 64-bit (2x32-bit) column masks
      const lz0 = Math.max(0, minCz - baseZ)
      const lz1 = Math.min(63, maxCz - baseZ)
      const lx0 = Math.max(0, minCx - baseX)
      const lx1 = Math.min(63, maxCx - baseX)

      let maskLo = 0
      if (lx0 <= 31) {
        const hi0 = Math.min(31, lx1)
        const width0 = hi0 - lx0 + 1
        maskLo = width0 >= 32 ? 0xffffffff : (((1 << width0) - 1) << lx0) >>> 0
      }
      let maskHi = 0
      if (lx1 >= 32) {
        const lo1 = Math.max(32, lx0) - 32
        const hi1 = lx1 - 32
        const width1 = hi1 - lo1 + 1
        maskHi = width1 >= 32 ? 0xffffffff : (((1 << width1) - 1) << lo1) >>> 0
      }

      for (let lz = lz0; lz <= lz1; lz++) {
        const w0 = words[lz << 1] & maskLo
        const w1 = words[(lz << 1) | 1] & maskHi
        if (w0 !== 0) count += popcount32(w0)
        if (w1 !== 0) count += popcount32(w1)
      }
    }
    return count
  }

  forEach(cb) {
    if (this.size === 0) return
    for (const [rk, words] of this.regions.entries()) {
      const baseX = unpackChunkX(rk) << 6
      const baseZ = unpackChunkZ(rk) << 6
      for (let wIdx = 0; wIdx < 128; wIdx++) {
        let w = words[wIdx] >>> 0
        if (w === 0) continue
        const cz = baseZ + (wIdx >>> 1)
        const halfX = baseX + ((wIdx & 1) << 5)
        while (w !== 0) {
          const lsb = (w & -w) >>> 0
          const bit = 31 - Math.clz32(lsb)
          cb(halfX + bit, cz)
          w = (w ^ lsb) >>> 0
        }
      }
    }
  }

  toCoordsInt32() {
    const out = new Int32Array(this.size * 2)
    let ptr = 0
    this.forEach((cx, cz) => {
      if (ptr + 1 < out.length) {
        out[ptr++] = cx
        out[ptr++] = cz
      }
    })
    return ptr === out.length ? out : out.subarray(0, ptr)
  }

  // Emits sorted row-major RLE [cz, cx0, runLen, ...] directly from region words (zero per-chunk sort!)
  toChunkRuns() {
    if (this.size === 0) return []
    const regList = []
    for (const [rk, words] of this.regions.entries()) {
      regList.push({ rx: unpackChunkX(rk), rz: unpackChunkZ(rk), words })
    }
    regList.sort((a, b) => (a.rz - b.rz) || (a.rx - b.rx))

    const runs = []
    let i = 0
    while (i < regList.length) {
      const rz = regList[i].rz
      let j = i + 1
      while (j < regList.length && regList[j].rz === rz) j++
      const baseZ = rz << 6

      for (let lz = 0; lz < 64; lz++) {
        const cz = baseZ + lz
        let runStart = 0
        let runLen = 0

        for (let rIdx = i; rIdx < j; rIdx++) {
          const reg = regList[rIdx]
          const baseX = reg.rx << 6
          for (let half = 0; half < 2; half++) {
            let w = reg.words[(lz << 1) | half] >>> 0
            if (w === 0) continue
            const halfX = baseX + (half << 5)
            // Full 32-chunk span fast path!
            if (w === 0xffffffff) {
              if (runLen > 0 && runStart + runLen === halfX) {
                runLen += 32
              } else {
                if (runLen > 0) runs.push(cz, runStart, runLen)
                runStart = halfX
                runLen = 32
              }
              continue
            }
            while (w !== 0) {
              const lsb = (w & -w) >>> 0
              const cx = halfX + (31 - Math.clz32(lsb))
              if (runLen > 0 && runStart + runLen === cx) {
                runLen++
              } else {
                if (runLen > 0) runs.push(cz, runStart, runLen)
                runStart = cx
                runLen = 1
              }
              w = (w ^ lsb) >>> 0
            }
          }
        }
        if (runLen > 0) runs.push(cz, runStart, runLen)
      }
      i = j
    }
    return runs
  }

  loadChunkRuns(runs) {
    if (!Array.isArray(runs) && !ArrayBuffer.isView(runs)) return 0
    let added = 0
    for (let i = 0; i + 2 < runs.length; i += 3) {
      const cz = runs[i] | 0
      const cx0 = runs[i + 1] | 0
      const len = runs[i + 2] | 0
      for (let k = 0; k < len; k++) {
        if (this.add(cx0 + k, cz)) added++
      }
    }
    return added
  }
}

export class Int32Column {
  constructor(initialInts = 256) {
    this.initialInts = Math.max(16, initialInts)
    this.buf = new Int32Array(this.initialInts)
    this.len = 0
  }

  ensure(extra) {
    const needed = this.len + extra
    if (needed <= this.buf.length) return
    let nextCap = this.buf.length * 2
    while (nextCap < needed) nextCap *= 2
    const next = new Int32Array(nextCap)
    next.set(this.buf.subarray(0, this.len))
    this.buf = next
  }

  push2(a, b) {
    this.ensure(2)
    const i = this.len
    this.buf[i] = a | 0
    this.buf[i + 1] = b | 0
    this.len = i + 2
  }

  push4(a, b, c, d) {
    this.ensure(4)
    const i = this.len
    this.buf[i] = a | 0
    this.buf[i + 1] = b | 0
    this.buf[i + 2] = c | 0
    this.buf[i + 3] = d | 0
    this.len = i + 4
  }

  view() {
    return this.buf.subarray(0, this.len)
  }

  // Copies exact live slice into standalone Int32Array (suitable for zero-copy Worker transfer) and shrinks buffer back to initial cap!
  detachAndShrink() {
    if (this.len === 0) return null
    const out = this.buf.slice(0, this.len)
    this.len = 0
    if (this.buf.length > this.initialInts * 2) {
      this.buf = new Int32Array(this.initialInts)
    }
    return out
  }

  loadFrom(arrLike) {
    if (!arrLike || !arrLike.length) {
      this.len = 0
      return
    }
    if (this.buf.length < arrLike.length) {
      this.buf = new Int32Array(arrLike.length)
    }
    this.buf.set(arrLike)
    this.len = arrLike.length
  }

  clear() {
    this.len = 0
    if (this.buf.length > this.initialInts * 4) {
      this.buf = new Int32Array(this.initialInts)
    }
  }
}

export class PackedScanStore {
  constructor() {
    this.dims = new Map()       // dim -> DimBucket
    this.dirtyDims = new Set()  // dims with modified metadata/chunks since last DB flush
    this.metaDirty = false

    // Interned block metadata palette: pid -> { type, label, color, cat }
    this.palette = []
    this.metaKeyToPid = new Map()

    this.players = new Map()    // username -> player record
    this.trailsByDim = {}       // dim -> [[x, z], ...]

    this.hotStagedRecords = 0   // Total unspilled block records currently staged on main thread

    this.totals = {
      chunks: 0,
      storage: 0,
      shulkers: 0,
      chests: 0,
      otherStorage: 0,
      beds: 0,
      portals: 0,
      maps: 0,
      playerBlocks: 0,
    }
  }

  internMeta(type, label = '', color = '', cat = '') {
    const cleanType = String(type || 'unknown')
    const cleanLabel = String(label || '')
    const cleanColor = String(color || '')
    const cleanCat = String(cat || '')
    const key = `${cleanType}|${cleanLabel}|${cleanColor}|${cleanCat}`
    let pid = this.metaKeyToPid.get(key)
    if (pid !== undefined) return pid
    pid = this.palette.length
    this.palette.push({
      type: cleanType,
      label: cleanLabel,
      color: cleanColor,
      cat: cleanCat,
    })
    this.metaKeyToPid.set(key, pid)
    this.metaDirty = true
    return pid
  }

  getDim(rawDim) {
    const dim = normalizeDimension(rawDim)
    let b = this.dims.get(dim)
    if (!b) {
      b = {
        dim,
        chunkBits: new RegionBitset2D(),    // 1-bit per chunk spatial bitmap
        voidBits: new RegionBitset2D(),     // 1-bit per all-air chunk eligible for terrain upgrade
        minimapDelta: new Int32Column(128), // Drained on every minimap draw frame -> stays near 0!
        blockTagsByChunk: new Map(),        // Live loaded chunks ONLY (evicted on unload_chunk + capped at 1024)
        storage: new Int32Column(128),      // Hot staging buffer before Worker/Disk spill
        beds: new Int32Column(64),
        portals: new Int32Column(128),
        maps: new Int32Column(64),
        builds: new Int32Column(1024),
        spilledCounts: {
          storage: 0,
          beds: 0,
          portals: 0,
          maps: 0,
          builds: 0,
        },
        pins: {
          shulkers: [],
          chests: [],
          otherStorage: [],
          beds: [],
          portals: [],
          buildsCount: 0,
        },
      }
      this.dims.set(dim, b)
    }
    return b
  }

  hasChunk(rawDim, cx, cz) {
    const b = this.dims.get(normalizeDimension(rawDim))
    return b ? b.chunkBits.has(cx, cz) : false
  }

  isVoidChunk(rawDim, cx, cz) {
    const b = this.dims.get(normalizeDimension(rawDim))
    return b ? b.voidBits.has(cx, cz) : false
  }

  countChunksInBox(rawDim, minCx, maxCx, minCz, maxCz) {
    const b = this.dims.get(normalizeDimension(rawDim))
    return b ? b.chunkBits.countInBox(minCx, maxCx, minCz, maxCz) : 0
  }

  addChunk(rawDim, cx, cz, isVoid = false) {
    const b = this.getDim(rawDim)
    if (b.chunkBits.has(cx, cz)) {
      if (!isVoid && b.voidBits.has(cx, cz)) {
        b.voidBits.delete(cx, cz)
      }
      return false
    }
    b.chunkBits.add(cx, cz)
    if (isVoid) b.voidBits.add(cx, cz)
    if (b.minimapDelta.len < 65536) {
      b.minimapDelta.push2(cx, cz)
    }
    this.totals.chunks++
    this.dirtyDims.add(b.dim)
    return true
  }

  // Evicts per-chunk block dedupe Set immediately when chunk unloads from bot.world so V8 GC never traces unloaded chunks!
  evictChunkDedupe(rawDim, cx, cz) {
    const b = this.dims.get(normalizeDimension(rawDim))
    if (!b) return false
    return b.blockTagsByChunk.delete(packChunkXZ(cx, cz))
  }

  liveDedupeChunkCount(rawDim = null) {
    if (rawDim !== null) {
      const b = this.dims.get(normalizeDimension(rawDim))
      return b ? b.blockTagsByChunk.size : 0
    }
    let sum = 0
    for (const b of this.dims.values()) sum += b.blockTagsByChunk.size
    return sum
  }

  _claimBlockTag(dimBucket, x, y, z, catTag) {
    const nk = packChunkXZ(x >> 4, z >> 4)
    let set = dimBucket.blockTagsByChunk.get(nk)
    const tag = packLocalBlockTag(x, y, z, catTag)
    if (!set) {
      if (dimBucket.blockTagsByChunk.size >= MAX_LIVE_DEDUPE_CHUNKS) {
        const oldestKey = dimBucket.blockTagsByChunk.keys().next().value
        if (oldestKey !== undefined) dimBucket.blockTagsByChunk.delete(oldestKey)
      }
      set = new Set([tag])
      dimBucket.blockTagsByChunk.set(nk, set)
      return true
    }
    if (set.has(tag)) return false
    set.add(tag)
    return true
  }

  addStorage(rawDim, x, y, z, type, label, color, isShulker, isChest) {
    const b = this.getDim(rawDim)
    if (!this._claimBlockTag(b, x, y, z, CAT_TAG_STORAGE)) return false
    const pid = this.internMeta(type, label, color, '')
    b.storage.push4(x, y, z, pid)
    this.hotStagedRecords++
    this.totals.storage++
    if (isShulker) {
      b.pins.shulkers.push([x, z, color])
      this.totals.shulkers++
    } else if (isChest) {
      b.pins.chests.push([x, z, color])
      this.totals.chests++
    } else {
      b.pins.otherStorage.push([x, z, color])
      this.totals.otherStorage++
    }
    this.dirtyDims.add(b.dim)
    return true
  }

  addBed(rawDim, x, y, z, type, color) {
    const b = this.getDim(rawDim)
    if (!this._claimBlockTag(b, x, y, z, CAT_TAG_BED)) return false
    const pid = this.internMeta(type, 'Bed', color || blockColor(type), '')
    b.beds.push4(x, y, z, pid)
    this.hotStagedRecords++
    b.pins.beds.push([x, z])
    this.totals.beds++
    this.dirtyDims.add(b.dim)
    return true
  }

  addPortal(rawDim, x, y, z, type) {
    const b = this.getDim(rawDim)
    if (!this._claimBlockTag(b, x, y, z, CAT_TAG_PORTAL)) return false
    const pid = this.internMeta(type, 'Portal', '#b266ff', '')
    b.portals.push4(x, y, z, pid)
    this.hotStagedRecords++
    b.pins.portals.push([x, z])
    this.totals.portals++
    this.dirtyDims.add(b.dim)
    return true
  }

  addMap(rawDim, x, y, z, type) {
    const b = this.getDim(rawDim)
    if (!this._claimBlockTag(b, x, y, z, CAT_TAG_MAP)) return false
    const pid = this.internMeta(type, 'Map', '#38d6ff', '')
    b.maps.push4(x, y, z, pid)
    this.hotStagedRecords++
    b.pins.buildsCount++
    this.totals.maps++
    this.dirtyDims.add(b.dim)
    return true
  }

  addPlayerBlock(rawDim, x, y, z, type, cat, color) {
    if (String(type || '').endsWith('_bed')) {
      return this.addBed(rawDim, x, y, z, type, color)
    }
    const b = this.getDim(rawDim)
    if (!this._claimBlockTag(b, x, y, z, CAT_TAG_BUILD)) return false
    const pid = this.internMeta(type, '', color || blockColor(type), cat || 'build')
    b.builds.push4(x, y, z, pid)
    this.hotStagedRecords++
    b.pins.buildsCount++
    this.totals.playerBlocks++
    this.dirtyDims.add(b.dim)
    return true
  }

  // Detaches all staged block columns for zero-copy transfer to Storage Worker and immediately frees main-thread buffers!
  detachHotBlocksForSpill() {
    if (this.hotStagedRecords === 0) return null
    const batches = []
    const transferables = []
    const cats = ['storage', 'beds', 'portals', 'maps', 'builds']

    for (const [dim, b] of this.dims.entries()) {
      for (const cat of cats) {
        const col = b[cat]
        if (col.len > 0) {
          const recCount = col.len >>> 2
          const detached = col.detachAndShrink()
          if (detached) {
            b.spilledCounts[cat] += recCount
            batches.push({ dim, cat, ints: detached })
            transferables.push(detached.buffer)
          }
        }
      }
    }
    this.hotStagedRecords = 0
    return batches.length > 0 ? { batches, transferables } : null
  }

  hasAnySpilledBlocks() {
    for (const b of this.dims.values()) {
      const sc = b.spilledCounts
      if (sc.storage + sc.beds + sc.portals + sc.maps + sc.builds > 0) return true
    }
    return false
  }

  clearAll() {
    this.dims.clear()
    this.dirtyDims.clear()
    this.palette.length = 0
    this.metaKeyToPid.clear()
    this.players.clear()
    this.trailsByDim = {}
    this.metaDirty = true
    this.hotStagedRecords = 0
    this.totals = {
      chunks: 0,
      storage: 0,
      shulkers: 0,
      chests: 0,
      otherStorage: 0,
      beds: 0,
      portals: 0,
      maps: 0,
      playerBlocks: 0,
    }
  }
}

// ───────────────────────── Row-Span RLE Chunk Compression & Delta-Sorted Block Streams ─────────────────────────
export const encodeChunkRuns = (coordsOrBitset) => {
  if (coordsOrBitset instanceof RegionBitset2D) {
    return coordsOrBitset.toChunkRuns()
  }
  const coordsView = coordsOrBitset
  if (!coordsView || !coordsView.length) return []
  const bs = new RegionBitset2D()
  for (let i = 0; i + 1 < coordsView.length; i += 2) {
    bs.add(coordsView[i], coordsView[i + 1])
  }
  return bs.toChunkRuns()
}

export const decodeChunkRunsToCoords = (runs) => {
  if (!Array.isArray(runs) && !ArrayBuffer.isView(runs)) return new Int32Array(0)
  let total = 0
  for (let i = 2; i < runs.length; i += 3) total += (runs[i] | 0)
  const out = new Int32Array(total * 2)
  let ptr = 0
  for (let i = 0; i + 2 < runs.length; i += 3) {
    const cz = runs[i] | 0
    const cx0 = runs[i + 1] | 0
    const len = runs[i + 2] | 0
    for (let k = 0; k < len; k++) {
      out[ptr++] = cx0 + k
      out[ptr++] = cz
    }
  }
  return out
}

export const encodeBlockDeltaStream = (colView) => {
  const recCount = colView.length >> 2
  if (recCount === 0) return []
  const order = new Int32Array(recCount)
  for (let i = 0; i < recCount; i++) order[i] = i
  order.sort((a, b) => {
    const ia = a << 2, ib = b << 2
    return (colView[ia] - colView[ib]) || (colView[ia + 2] - colView[ib + 2]) || (colView[ia + 1] - colView[ib + 1])
  })

  const out = new Array(recCount * 4)
  let px = 0, pz = 0, ptr = 0
  for (let k = 0; k < recCount; k++) {
    const base = order[k] << 2
    const x = colView[base]
    const y = colView[base + 1]
    const z = colView[base + 2]
    const pid = colView[base + 3]
    out[ptr++] = x - px
    out[ptr++] = y
    out[ptr++] = z - pz
    out[ptr++] = pid
    px = x
    pz = z
  }
  return out
}

export const decodeBlockDeltaStreamToColumn = (stream) => {
  if (!Array.isArray(stream) && !ArrayBuffer.isView(stream)) return new Int32Array(0)
  const out = new Int32Array(stream.length)
  let px = 0, pz = 0
  for (let i = 0; i + 3 < stream.length; i += 4) {
    px += stream[i] | 0
    const y = stream[i + 1] | 0
    pz += stream[i + 2] | 0
    const pid = stream[i + 3] | 0
    out[i] = px
    out[i + 1] = y
    out[i + 2] = pz
    out[i + 3] = pid
  }
  return out
}

// ───────────────────────── Browser-Native Streaming Gzip Helpers (Zero Main-Thread Blocking) ─────────────────────────
export const canUseCompressionStream = () =>
  typeof globalThis.CompressionStream === 'function' &&
  typeof globalThis.DecompressionStream === 'function' &&
  typeof globalThis.Response === 'function'

export const uint8ToBase64 = (bytes) => {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

export const base64ToUint8 = (b64) => {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export const gzipBytesAsync = async (uint8) => {
  if (!canUseCompressionStream()) return null
  try {
    const cs = new globalThis.CompressionStream('gzip')
    const writer = cs.writable.getWriter()
    writer.write(uint8)
    writer.close()
    const buf = await new globalThis.Response(cs.readable).arrayBuffer()
    return new Uint8Array(buf)
  } catch {
    return null
  }
}

export const gunzipBytesAsync = async (uint8) => {
  if (!canUseCompressionStream()) return null
  try {
    const ds = new globalThis.DecompressionStream('gzip')
    const writer = ds.writable.getWriter()
    writer.write(uint8)
    writer.close()
    const buf = await new globalThis.Response(ds.readable).arrayBuffer()
    return new Uint8Array(buf)
  } catch {
    return null
  }
}

// Builds compact otter-worldscan/8 payload directly from in-RAM hot store (used when cold Worker spill has not occurred)
export const serializePackedScanPayload = (storeObj, metaFields) => {
  const palette = storeObj.palette.map(p => [p.type, p.label || '', p.color || '', p.cat || ''])
  const packedDims = {}
  for (const [dim, b] of storeObj.dims.entries()) {
    const hasAny =
      b.chunkBits.size > 0 ||
      b.storage.len > 0 ||
      b.beds.len > 0 ||
      b.portals.len > 0 ||
      b.maps.len > 0 ||
      b.builds.len > 0
    if (!hasAny) continue
    packedDims[dim] = {
      chunkRuns: b.chunkBits.toChunkRuns(),
      storage: encodeBlockDeltaStream(b.storage.view()),
      beds: encodeBlockDeltaStream(b.beds.view()),
      portals: encodeBlockDeltaStream(b.portals.view()),
      maps: encodeBlockDeltaStream(b.maps.view()),
      builds: encodeBlockDeltaStream(b.builds.view()),
    }
  }

  return {
    schema: SCAN_SCHEMA_V8,
    client: 'OtterClient WorldScanner',
    ...metaFields,
    palette,
    packedDims,
  }
}

// Universal importer/unpacker: imports BOTH otter-worldscan/8 (packedDims / gzipPacked) AND legacy otter-worldscan/1..7
export const importAnyPayloadIntoStore = async (rawPayload, targetStore, isShulkerFn, isChestFn) => {
  if (!rawPayload || typeof rawPayload !== 'object') return

  let data = rawPayload
  if (typeof data.gzipPacked === 'string' && !data.packedDims) {
    const rawBytes = await gunzipBytesAsync(base64ToUint8(data.gzipPacked))
    if (rawBytes) {
      const parsedInner = JSON.parse(new TextDecoder().decode(rawBytes))
      data = { ...data, ...parsedInner }
    }
  }

  // 1. otter-worldscan/8 packedDims fast path
  if (data.packedDims && typeof data.packedDims === 'object') {
    const pal = Array.isArray(data.palette) ? data.palette : []
    const getPal = (pid) => {
      const entry = pal[pid]
      if (!entry) return { type: 'stone', label: '', color: '#8a8a8a', cat: 'build' }
      if (Array.isArray(entry)) return { type: entry[0] || 'stone', label: entry[1] || '', color: entry[2] || '', cat: entry[3] || '' }
      return entry
    }

    for (const [rawDim, pack] of Object.entries(data.packedDims)) {
      if (!pack || typeof pack !== 'object') continue
      const dim = normalizeDimension(rawDim)

      if (Array.isArray(pack.chunkRuns)) {
        const coords = decodeChunkRunsToCoords(pack.chunkRuns)
        for (let i = 0; i < coords.length; i += 2) {
          targetStore.addChunk(dim, coords[i], coords[i + 1], false)
        }
      }

      const loadDelta = (arr, handler) => {
        if (!Array.isArray(arr) || !arr.length) return
        let px = 0, pz = 0
        for (let i = 0; i + 3 < arr.length; i += 4) {
          px += arr[i] | 0
          const y = arr[i + 1] | 0
          pz += arr[i + 2] | 0
          const m = getPal(arr[i + 3] | 0)
          handler(px, y, pz, m)
        }
      }

      loadDelta(pack.storage, (x, y, z, m) =>
        targetStore.addStorage(dim, x, y, z, m.type, m.label || 'Storage', m.color || '#d9a066', isShulkerFn(m.type), isChestFn(m.type))
      )
      loadDelta(pack.beds, (x, y, z, m) =>
        targetStore.addBed(dim, x, y, z, m.type, m.color || blockColor(m.type))
      )
      loadDelta(pack.portals, (x, y, z, m) =>
        targetStore.addPortal(dim, x, y, z, m.type)
      )
      loadDelta(pack.maps, (x, y, z, m) =>
        targetStore.addMap(dim, x, y, z, m.type)
      )
      loadDelta(pack.builds, (x, y, z, m) =>
        targetStore.addPlayerBlock(dim, x, y, z, m.type, m.cat || 'build', m.color || blockColor(m.type))
      )
      // Free live per-chunk dedupe sets after bulk import so imported history doesn't sit in V8 Sets!
      targetStore.getDim(dim).blockTagsByChunk.clear()
    }
  }

  // 2. Legacy otter-worldscan/1..7 array compatibility
  for (const c of data.chunks ?? []) {
    if (typeof c === 'string') {
      const parsed = parseChunkKey(c)
      targetStore.addChunk(parsed.d, parsed.cx, parsed.cz, false)
    } else if (c && typeof c === 'object') {
      targetStore.addChunk(c.d || c.dim, Number(c.cx) || 0, Number(c.cz) || 0, false)
    }
  }
  for (const s of data.storage ?? []) {
    targetStore.addStorage(s.dim, s.x, s.y, s.z, s.type, s.label || 'Storage', s.color || '#d9a066', isShulkerFn(s.type), isChestFn(s.type))
  }
  for (const b of data.beds ?? []) {
    targetStore.addBed(b.dim, b.x, b.y, b.z, b.type, b.color || blockColor(b.type))
  }
  for (const p of data.portals ?? []) {
    targetStore.addPortal(p.dim, p.x, p.y, p.z, p.type)
  }
  for (const m of data.maps ?? []) {
    targetStore.addMap(m.dim, m.x, m.y, m.z, m.type)
  }
  for (const b of data.playerBlocks ?? []) {
    targetStore.addPlayerBlock(b.dim, b.x, b.y, b.z, b.type, b.cat || 'build', b.color || blockColor(b.type))
  }
  for (const b of targetStore.dims.values()) {
    b.blockTagsByChunk.clear()
  }
  for (const p of data.players ?? []) {
    if (p?.username) targetStore.players.set(p.username, { ...p, dim: normalizeDimension(p.dim) })
  }
  if (data.trailsByDim && typeof data.trailsByDim === 'object') {
    for (const [d, tr] of Object.entries(data.trailsByDim)) {
      if (Array.isArray(tr)) targetStore.trailsByDim[normalizeDimension(d)] = tr
    }
  } else if (Array.isArray(data.trail)) {
    targetStore.trailsByDim[normalizeDimension(data.origin?.dim)] = data.trail
  }
}

// Expands an otter-worldscan/8 payload to legacy record arrays on demand (for callers/tools expecting .chunks / .storage)
export const unpackPayloadToObjects = (raw) => {
  if (!raw || typeof raw !== 'object' || !raw.packedDims) return raw
  const pal = Array.isArray(raw.palette) ? raw.palette : []
  const getPal = (pid) => {
    const e = pal[pid]
    if (!e) return { type: 'stone', label: '', color: '#8a8a8a', cat: 'build' }
    return Array.isArray(e) ? { type: e[0] || 'stone', label: e[1] || '', color: e[2] || '', cat: e[3] || '' } : e
  }

  const chunks = Array.isArray(raw.chunks) ? [...raw.chunks] : []
  const storage = Array.isArray(raw.storage) ? [...raw.storage] : []
  const beds = Array.isArray(raw.beds) ? [...raw.beds] : []
  const portals = Array.isArray(raw.portals) ? [...raw.portals] : []
  const maps = Array.isArray(raw.maps) ? [...raw.maps] : []
  const playerBlocks = Array.isArray(raw.playerBlocks) ? [...raw.playerBlocks] : []

  for (const [rawDim, pack] of Object.entries(raw.packedDims)) {
    if (!pack || typeof pack !== 'object') continue
    const dim = normalizeDimension(rawDim)
    const coords = decodeChunkRunsToCoords(pack.chunkRuns)
    for (let i = 0; i < coords.length; i += 2) {
      chunks.push({ d: dim, cx: coords[i], cz: coords[i + 1] })
    }
    const unpack = (arr, cb) => {
      if (!Array.isArray(arr)) return
      let px = 0, pz = 0
      for (let i = 0; i + 3 < arr.length; i += 4) {
        px += arr[i] | 0
        const y = arr[i + 1] | 0
        pz += arr[i + 2] | 0
        cb(px, y, pz, getPal(arr[i + 3] | 0))
      }
    }
    unpack(pack.storage, (x, y, z, m) => storage.push({ dim, x, y, z, type: m.type, label: m.label || 'Storage', color: m.color || '#d9a066' }))
    unpack(pack.beds, (x, y, z, m) => beds.push({ dim, x, y, z, type: m.type, color: m.color || '#ff5555' }))
    unpack(pack.portals, (x, y, z, m) => portals.push({ dim, x, y, z, type: m.type }))
    unpack(pack.maps, (x, y, z, m) => maps.push({ dim, x, y, z, type: m.type }))
    unpack(pack.builds, (x, y, z, m) => playerBlocks.push({ dim, x, y, z, type: m.type, cat: m.cat || 'build', color: m.color || '#8a8a8a' }))
  }

  return {
    ...raw,
    chunks,
    storage,
    beds,
    portals,
    maps,
    playerBlocks,
  }
}
