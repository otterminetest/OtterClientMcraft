import { defineModule } from '../core/module.js'
import { state, clamp } from '../core/state.js'
import { store, save } from '../core/store.js'
import { readSectionBlockTypeId, colMinY, getWorldColumn, forEachWorldColumn } from '../core/tracker.js'
import { setRenderPaused } from '../core/render.js'
import { getResourcesManagers, getNativeItemIconUrl } from '../core/mc-assets.js'
import { T } from '../core/theme.js'
import { toast } from '../core/toast.js'
import { blockColor } from './block-esp.js'
import {
  AIR_RE,
  KIND_STORAGE,
  KIND_BED,
  KIND_PORTAL,
  KIND_PLAYER_UTILITY,
  KIND_PLAYER_BUILD,
  KIND_NETHER_ROOF_ONLY,
  normalizeDimension,
  formatDimensionName,
  makeChunkKey,
  getDimensionScannerProfile,
} from './scanner/dimensions.js'
import {
  MAX_ALLOWED_SPEED_BPS,
  DEFAULT_SCANNER_CAP_BPS,
  INITIAL_PROBE_SPEED_BPS,
  stepSquareSpiralPilot,
} from './scanner/square-pilot.js'
import {
  PackedScanStore,
  decodeChunkRunsToCoords,
  serializePackedScanPayload,
  importAnyPayloadIntoStore,
  unpackPayloadToObjects,
  canUseCompressionStream,
  gzipBytesAsync,
  gunzipBytesAsync,
  uint8ToBase64,
} from './scanner/codec.js'
import {
  SCANNER_DB_NAME,
  SCANNER_DB_VER,
  StorageWorkerClient,
} from './scanner/storage-worker.js'
import {
  updateMinimap,
  hideMinimap,
  resetMinimapCache,
  formatEta,
} from './scanner/minimap.js'
import { HTML_TEMPLATE } from './scanner/html-viewer.js'

export { unpackPayloadToObjects }

const MOVE_RE = /^(position|position_look|look|flying)$/
const CUSTOM_DIM_TERRAIN_FLOOD_CAP = 768
const RATE_WINDOW_MS = 12000
const FLUSH_INTERVAL_MS = 12000
const HOT_SPILL_RECORD_THRESHOLD = 2048
const DEFAULT_TARGET_RADIUS_M = 2500

const isShulkerType = (t) => String(t || '').endsWith('shulker_box')
const isChestType = (t) => {
  const s = String(t || '')
  return s === 'chest' || s === 'trapped_chest' || s === 'ender_chest' || s.endsWith('_chest') || s === 'chest_minecart' || /chest_boat|chest_raft/.test(s)
}

store.scannerState ??= {
  active: false,
  originX: 0,
  originZ: 0,
  cruiseY: 130,
  dim: 'overworld',
  startedAt: 0,
  dims: {},
}
store.scannerState.dims ??= {}

// Migrate legacy V3 fixed-100-b/s / 1000m settings & clean up removed llama-sync storage
if (!store._otterScannerV4) {
  store._otterScannerV4 = true
  store._otterScannerV3 = true
  if (store.modules && 'llama-sync' in store.modules) {
    delete store.modules['llama-sync']
  }
  const wsSt = store.modules?.['world-scanner']
  if (wsSt?.settings) {
    wsSt.settings.pauseRender = false
    delete wsSt.settings.pathMode
    delete wsSt.settings.drawSpiral
    if (!wsSt.settings.speed || wsSt.settings.speed === 100) {
      wsSt.settings.speed = DEFAULT_SCANNER_CAP_BPS
    }
    if (wsSt.settings.targetRadius === 1000) {
      wsSt.settings.targetRadius = DEFAULT_TARGET_RADIUS_M
    }
  }
  save()
}

document.getElementById('mg-scanner-screen')?.remove()

const getCurrentDimension = () => normalizeDimension(state.bot?.game?.dimension ?? 'overworld')

const ensureDimState = (dim, fallbackPos = null, cruiseY = 130, spacing = 128) => {
  const d = normalizeDimension(dim)
  let ds = store.scannerState.dims[d]
  if (!ds) {
    const leg = store.scannerState
    if (leg.startedAt && normalizeDimension(leg.dim) === d) {
      ds = {
        originX: leg.originX || 0,
        originZ: leg.originZ || 0,
        originPinned: false,
        cruiseY: leg.cruiseY || cruiseY,
        ringC: 0,
        confirmedFullR: 0,
        wpIdx: 0,
        sqSpacing: spacing,
        startedAt: leg.startedAt,
        targetNotified: false,
      }
    } else {
      const ox = fallbackPos ? Math.round(fallbackPos.x) : 0
      const oz = fallbackPos ? Math.round(fallbackPos.z) : 0
      ds = {
        originX: ox,
        originZ: oz,
        originPinned: false,
        cruiseY,
        ringC: 0,
        confirmedFullR: 0,
        wpIdx: 0,
        sqSpacing: spacing,
        startedAt: fallbackPos ? Date.now() : 0,
        targetNotified: false,
      }
    }
    store.scannerState.dims[d] = ds
  } else if (!ds.startedAt && fallbackPos && !ds.originPinned) {
    ds.originX = Math.round(fallbackPos.x)
    ds.originZ = Math.round(fallbackPos.z)
    ds.cruiseY = cruiseY
    ds.ringC = 0
    ds.confirmedFullR = 0
    ds.wpIdx = 0
    ds.ringPts = null
    ds.sqSpacing = spacing
    ds.startedAt = Date.now()
  }
  return ds
}

// ───────────────────────── 1-Bit Region Bitmap Store + Cold-Spill Storage Worker + Append-Only Disk Persistence ─────────────────────────
let dbInstance = null
export const scanStore = new PackedScanStore()
export const storageWorker = new StorageWorkerClient()
let progressCache = { sig: '', scannedInSquare: 0, totalInSquare: 1 }

// Rolling 12s chunk-scan rate & smoothed live ETA state
let isBaselineSweep = false
let rateSessionStartMs = 0
let rateTimes = []
let rateInSqFlags = []
let rateHead = 0
let rateWindowTotal = 0
let rateWindowInSq = 0
let smoothedEtaRate = 0
let lastRateSampleMs = 0

const resetRateTracker = () => {
  rateSessionStartMs = performance.now()
  rateTimes.length = 0
  rateInSqFlags.length = 0
  rateHead = 0
  rateWindowTotal = 0
  rateWindowInSq = 0
  smoothedEtaRate = 0
  lastRateSampleMs = 0
}

const pruneRateWindow = (nowMs) => {
  const cutoff = nowMs - RATE_WINDOW_MS
  while (rateHead < rateTimes.length && rateTimes[rateHead] < cutoff) {
    rateWindowTotal--
    rateWindowInSq -= rateInSqFlags[rateHead]
    rateHead++
  }
  if (rateHead > 1024 && rateHead * 2 >= rateTimes.length) {
    rateTimes = rateTimes.slice(rateHead)
    rateInSqFlags = rateInSqFlags.slice(rateHead)
    rateHead = 0
  }
}

const recordScrapedChunkForRate = (inSquare) => {
  if (isBaselineSweep) return
  const now = performance.now()
  if (rateSessionStartMs <= 0) rateSessionStartMs = now
  pruneRateWindow(now)
  rateTimes.push(now)
  const flag = inSquare ? 1 : 0
  rateInSqFlags.push(flag)
  rateWindowTotal++
  rateWindowInSq += flag
}

const getDimPinBuckets = (dim) => scanStore.getDim(dim).pins

const countScannedChunksNear = (dim, originX, originZ, radiusBlocks) => {
  const oCx = Math.floor((originX || 0) / 16)
  const oCz = Math.floor((originZ || 0) / 16)
  const rChunks = Math.max(1, Math.floor((radiusBlocks || DEFAULT_TARGET_RADIUS_M) / 16))
  return scanStore.countChunksInBox(dim, oCx - rChunks, oCx + rChunks, oCz - rChunks, oCz + rChunks)
}

// Computes exact [X, Z] origin WorldScanner is currently using or WILL use when toggled on
export const resolveEffectiveOrigin = (dim = getCurrentDimension(), pos = state.bot?.entity?.position) => {
  const ds = ensureDimState(dim)
  const targetR = worldScanner?.s?.targetRadius ?? DEFAULT_TARGET_RADIUS_M
  if (worldScanner?.enabled || ds.originPinned) {
    return { x: ds.originX || 0, z: ds.originZ || 0, pinned: Boolean(ds.originPinned) }
  }
  if (pos) {
    const distFromOrigin = Math.hypot(pos.x - (ds.originX || 0), pos.z - (ds.originZ || 0))
    const nearOldOrigin = countScannedChunksNear(dim, ds.originX, ds.originZ, targetR)
    if (!ds.startedAt || nearOldOrigin === 0 || distFromOrigin > Math.max(targetR * 1.5, 512)) {
      return { x: Math.round(pos.x), z: Math.round(pos.z), pinned: false }
    }
  }
  return { x: ds.originX || 0, z: ds.originZ || 0, pinned: false }
}

const parseOriginCoordsInput = (raw) => {
  const cleaned = String(raw ?? '').trim().replace(/^[[(]+|[\])]+$/g, '').trim()
  if (!cleaned || /^auto$/i.test(cleaned)) return null
  const parts = cleaned.split(/[\s,]+/).filter(Boolean)
  if (parts.length === 2) {
    const x = Number(parts[0]), z = Number(parts[1])
    if (Number.isFinite(x) && Number.isFinite(z)) return { x: Math.round(x), z: Math.round(z) }
  } else if (parts.length === 3) {
    const x = Number(parts[0]), z = Number(parts[2])
    if (Number.isFinite(x) && Number.isFinite(z)) return { x: Math.round(x), z: Math.round(z) }
  }
  return undefined
}

const syncOriginSettingDisplay = (dim = getCurrentDimension()) => {
  if (!worldScanner?.st?.settings) return
  const eff = resolveEffectiveOrigin(dim)
  worldScanner.st.settings.originCoords = `${eff.x}, ${eff.z}`
}

const applyPinnedOrigin = (dim, ox, oz, pinned = true) => {
  const nd = normalizeDimension(dim)
  const prev = ensureDimState(nd)
  store.scannerState.dims[nd] = {
    ...prev,
    originX: Math.round(ox),
    originZ: Math.round(oz),
    originPinned: Boolean(pinned),
    ringC: 0,
    confirmedFullR: 0,
    wpIdx: 0,
    ringPts: null,
    routeMode: 'ring',
    adaptiveBps: Math.min(worldScanner.s.speed, serverSpeedCapBps, INITIAL_PROBE_SPEED_BPS),
    startedAt: Date.now(),
    targetNotified: false,
  }
  store.scannerState.dim = nd
  store.scannerState.originX = Math.round(ox)
  store.scannerState.originZ = Math.round(oz)
  if (worldScanner?.st?.settings) {
    worldScanner.st.settings.originCoords = `${Math.round(ox)}, ${Math.round(oz)}`
  }
  progressCache.sig = ''
  activeGoal = null
  activeWaitState = null
  chunkTimeoutCounts.clear()
  unreachableChunks.clear()
  resetRateTracker()
  resetMinimapCache()
  save()
  scheduleFlush(true)
}

const getChunkProgress = (dim = getCurrentDimension()) => {
  const targetR = worldScanner.s?.targetRadius ?? DEFAULT_TARGET_RADIUS_M
  const rChunks = Math.max(1, Math.floor(targetR / 16))
  const eff = resolveEffectiveOrigin(dim)
  const oCx = Math.floor(eff.x / 16)
  const oCz = Math.floor(eff.z / 16)
  const total = (2 * rChunks + 1) * (2 * rChunks + 1)
  const sig = `${dim}|${oCx},${oCz}|${rChunks}`

  if (progressCache.sig !== sig) {
    const count = countScannedChunksNear(dim, eff.x, eff.z, targetR)
    progressCache = { sig, scannedInSquare: count, totalInSquare: total }
  }

  const loaded = Math.min(total, progressCache.scannedInSquare)
  return { loaded, total, pct: total ? Math.min(100, (loaded / total) * 100) : 0 }
}

export const getLiveScanRateAndEta = (dim = getCurrentDimension()) => {
  const now = performance.now()
  pruneRateWindow(now)

  const elapsedSec = rateSessionStartMs > 0
    ? clamp((now - rateSessionStartMs) / 1000, 1.0, RATE_WINDOW_MS / 1000)
    : (RATE_WINDOW_MS / 1000)

  const chunksPerSec = rateWindowTotal / elapsedSec
  const inSqPerSec = rateWindowInSq / elapsedSec

  if (now - lastRateSampleMs >= 220) {
    lastRateSampleMs = now
    if (inSqPerSec > 0) {
      smoothedEtaRate = smoothedEtaRate > 0
        ? smoothedEtaRate * 0.78 + inSqPerSec * 0.22
        : inSqPerSec
    } else {
      smoothedEtaRate *= 0.92
      if (smoothedEtaRate < 0.03) smoothedEtaRate = 0
    }
  }

  const prog = getChunkProgress(dim)
  const remaining = Math.max(0, prog.total - prog.loaded)
  if (remaining === 0) {
    return { chunksPerSec, etaSeconds: 0 }
  }

  let effectiveInSqRate = smoothedEtaRate > 0 ? smoothedEtaRate : inSqPerSec
  if (effectiveInSqRate < 0.1 && worldScanner.enabled && worldScanner.s?.flySpiral && activeEffectiveBps > 1) {
    const swathChunks = Math.max(2, Math.floor(liveLoadRadius))
    effectiveInSqRate = (activeEffectiveBps / 16) * swathChunks * 0.82
  }

  const etaSeconds = effectiveInSqRate >= 0.05 ? (remaining / effectiveInSqRate) : NaN
  return { chunksPerSec, etaSeconds }
}

const onNewChunkRecorded = (dim, cx, cz) => {
  const eff = resolveEffectiveOrigin(dim)
  const oCx = Math.floor(eff.x / 16)
  const oCz = Math.floor(eff.z / 16)
  const rChunks = Math.floor((worldScanner.s?.targetRadius ?? DEFAULT_TARGET_RADIUS_M) / 16)
  const inSquare = Math.abs(cx - oCx) <= rChunks && Math.abs(cz - oCz) <= rChunks
  if (inSquare && progressCache.sig.startsWith(`${dim}|`)) {
    progressCache.scannedInSquare++
  }
  if (dim === getCurrentDimension()) {
    recordScrapedChunkForRate(inSquare)
  }
}

const openDB = () => new Promise((resolve) => {
  if (dbInstance) { resolve(dbInstance); return }
  try {
    if (typeof indexedDB === 'undefined') { resolve(null); return }
    const req = indexedDB.open(SCANNER_DB_NAME, SCANNER_DB_VER)
    req.onupgradeneeded = (e) => {
      const db = e.target.result
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv')
      if (!db.objectStoreNames.contains('segments')) db.createObjectStore('segments', { keyPath: 'seq', autoIncrement: true })
    }
    req.onsuccess = (e) => { dbInstance = e.target.result; resolve(dbInstance) }
    req.onerror = () => resolve(null)
  } catch { resolve(null) }
})

let spillInFlight = Promise.resolve()

// Transfers hot block columns off the main thread into the Storage Worker (which appends to OPFS / IDB segments and frees RAM!)
export const spillHotBlocksToWorkerNow = async (flushDisk = false) => {
  if (!storageWorker.canSpawn()) return false
  if (scanStore.hotStagedRecords === 0) {
    if (flushDisk) {
      await spillInFlight
      try { await storageWorker.flushToDisk() } catch { return false }
    }
    return true
  }
  const detached = scanStore.detachHotBlocksForSpill()
  if (!detached) return false

  const job = spillInFlight.then(async () => {
    try {
      await storageWorker.appendBatches(detached.batches, detached.transferables, flushDisk)
      return true
    } catch {
      return false
    }
  })
  spillInFlight = job.catch(() => {})
  return job
}

const maybeAutoSpillHotBlocks = () => {
  if (scanStore.hotStagedRecords >= HOT_SPILL_RECORD_THRESHOLD && storageWorker.canSpawn()) {
    spillHotBlocksToWorkerNow(false)
  }
}

let flushTimer = null
let flushDirty = false
let flushInFlight = false

// Zero-lag metadata + append-only cold segment flush
const flushToDBNow = async () => {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (!flushDirty || flushInFlight) return
  flushDirty = false
  flushInFlight = true
  try {
    const workerUsed = await spillHotBlocksToWorkerNow(true)
    const db = await openDB()
    if (!db) return

    const dirtyList = [...scanStore.dirtyDims]
    scanStore.dirtyDims.clear()
    scanStore.metaDirty = false

    if (workerUsed) {
      // Schema v7: lightweight HUD index ONLY in 'kv' (historical block segments live on disk in OPFS / 'segments'!)
      const preparedMeta = []
      for (const dim of dirtyList) {
        const b = scanStore.dims.get(dim)
        if (!b) continue
        preparedMeta.push({
          dim,
          chunkRuns: new Int32Array(b.chunkBits.toChunkRuns()),
          pins: b.pins,
          spilledCounts: { ...b.spilledCounts },
        })
      }
      const st = db.transaction('kv', 'readwrite').objectStore('kv')
      st.put(7, 'schemaVer')
      st.put([...scanStore.dims.keys()], 'dimKeys')
      st.put(scanStore.palette, 'paletteV7')
      st.put([...scanStore.players.values()], 'playersV7')
      st.put(scanStore.trailsByDim, 'trailsByDim')
      st.put({ ...scanStore.totals }, 'totalsV7')
      for (const item of preparedMeta) {
        st.put({ chunkRuns: item.chunkRuns, pins: item.pins, spilledCounts: item.spilledCounts }, `meta7:${item.dim}`)
      }
      return
    }

    // Fallback if Web Workers are disabled in browser: compact RLE + binary v6 record
    const preparedDims = []
    for (const dim of dirtyList) {
      const b = scanStore.dims.get(dim)
      if (!b) continue
      const chunkRuns = new Int32Array(b.chunkBits.toChunkRuns())
      const storageCopy = b.storage.view().slice()
      const bedsCopy = b.beds.view().slice()
      const portalsCopy = b.portals.view().slice()
      const mapsCopy = b.maps.view().slice()
      let buildsPayload = b.builds.view().slice()
      let buildsGzip = false

      if (buildsPayload.byteLength >= 65536 && canUseCompressionStream()) {
        const gz = await gzipBytesAsync(new Uint8Array(buildsPayload.buffer, buildsPayload.byteOffset, buildsPayload.byteLength))
        if (gz) {
          buildsPayload = gz
          buildsGzip = true
        }
      }

      preparedDims.push({
        dim,
        record: {
          v: 6,
          chunkRuns,
          storage: storageCopy,
          beds: bedsCopy,
          portals: portalsCopy,
          maps: mapsCopy,
          builds: buildsPayload,
          buildsGzip,
        },
      })
    }

    const st = db.transaction('kv', 'readwrite').objectStore('kv')
    st.put(6, 'schemaVer')
    st.put([...scanStore.dims.keys()], 'dimKeys')
    st.put(scanStore.palette, 'paletteV6')
    st.put([...scanStore.players.values()], 'playersV6')
    st.put(scanStore.trailsByDim, 'trailsByDim')
    for (const item of preparedDims) {
      st.put(item.record, `dim:${item.dim}`)
    }
  } catch { /* ignore */ } finally {
    flushInFlight = false
  }
}

const scheduleFlush = (immediate = false) => {
  flushDirty = true
  maybeAutoSpillHotBlocks()
  if (immediate) {
    flushToDBNow()
    return
  }
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flushToDBNow()
  }, FLUSH_INTERVAL_MS)
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => { flushToDBNow() })
  window.addEventListener('beforeunload', () => { flushToDBNow() })
}

const loadFromDB = async () => {
  const db = await openDB()
  if (!db) return
  const get = (k) => new Promise((res) => {
    try {
      const r = db.transaction('kv', 'readonly').objectStore('kv').get(k)
      r.onsuccess = () => res(r.result)
      r.onerror = () => res(null)
    } catch { res(null) }
  })

  const schemaVer = await get('schemaVer')
  if (schemaVer === 7) {
    // Fast cold-spill restore: loads ONLY 1-bit chunk bitmaps + HUD pins (~20 KB RAM) while historical blocks stay on disk!
    storageWorker.ensureStarted()
    const [dimKeys, palette, players, trailsByDim, totalsV7] = await Promise.all([
      get('dimKeys'),
      get('paletteV7'),
      get('playersV7'),
      get('trailsByDim'),
      get('totalsV7'),
    ])
    if (Array.isArray(palette)) {
      for (const p of palette) {
        if (p?.type) scanStore.internMeta(p.type, p.label || '', p.color || '', p.cat || '')
      }
    }
    if (Array.isArray(dimKeys)) {
      const metas = await Promise.all(dimKeys.map(d => get(`meta7:${d}`)))
      for (let i = 0; i < dimKeys.length; i++) {
        const dim = normalizeDimension(dimKeys[i])
        const meta = metas[i]
        if (!meta) continue
        const b = scanStore.getDim(dim)
        if (meta.chunkRuns) {
          const added = b.chunkBits.loadChunkRuns(meta.chunkRuns)
          scanStore.totals.chunks += added
        }
        if (meta.pins && typeof meta.pins === 'object') {
          b.pins = {
            shulkers: Array.isArray(meta.pins.shulkers) ? meta.pins.shulkers : [],
            chests: Array.isArray(meta.pins.chests) ? meta.pins.chests : [],
            otherStorage: Array.isArray(meta.pins.otherStorage) ? meta.pins.otherStorage : [],
            beds: Array.isArray(meta.pins.beds) ? meta.pins.beds : [],
            portals: Array.isArray(meta.pins.portals) ? meta.pins.portals : [],
            buildsCount: Number(meta.pins.buildsCount) || 0,
          }
        }
        if (meta.spilledCounts && typeof meta.spilledCounts === 'object') {
          b.spilledCounts = {
            storage: Number(meta.spilledCounts.storage) || 0,
            beds: Number(meta.spilledCounts.beds) || 0,
            portals: Number(meta.spilledCounts.portals) || 0,
            maps: Number(meta.spilledCounts.maps) || 0,
            builds: Number(meta.spilledCounts.builds) || 0,
          }
        }
      }
    }
    if (totalsV7 && typeof totalsV7 === 'object') {
      scanStore.totals = { ...scanStore.totals, ...totalsV7, chunks: scanStore.totals.chunks }
    }
    if (Array.isArray(players)) {
      for (const p of players) if (p?.username) scanStore.players.set(p.username, p)
    }
    if (trailsByDim && typeof trailsByDim === 'object' && !Array.isArray(trailsByDim)) {
      scanStore.trailsByDim = trailsByDim
    }
    scanStore.dirtyDims.clear()
    scanStore.metaDirty = false
  } else if (schemaVer === 6) {
    // Seamless upgrade from v6 into v7 cold-spill segments!
    const [dimKeys, palette, players, trailsByDim] = await Promise.all([
      get('dimKeys'),
      get('paletteV6'),
      get('playersV6'),
      get('trailsByDim'),
    ])
    const pal = Array.isArray(palette) ? palette : []
    const getPal = (pid) => pal[pid] || { type: 'stone', label: '', color: '#8a8a8a', cat: 'build' }

    if (Array.isArray(dimKeys)) {
      const dimRecs = await Promise.all(dimKeys.map(d => get(`dim:${d}`)))
      for (let idx = 0; idx < dimKeys.length; idx++) {
        const dim = normalizeDimension(dimKeys[idx])
        const rec = dimRecs[idx]
        if (!rec) continue

        if (rec.chunkRuns) {
          const coords = decodeChunkRunsToCoords(rec.chunkRuns)
          for (let i = 0; i < coords.length; i += 2) {
            scanStore.addChunk(dim, coords[i], coords[i + 1], false)
          }
        }

        const loadCol = (i32, fn) => {
          if (!i32 || !i32.length) return
          for (let i = 0; i + 3 < i32.length; i += 4) {
            fn(i32[i], i32[i + 1], i32[i + 2], getPal(i32[i + 3]))
          }
        }

        loadCol(rec.storage, (x, y, z, m) => scanStore.addStorage(dim, x, y, z, m.type, m.label || 'Storage', m.color || '#d9a066', isShulkerType(m.type), isChestType(m.type)))
        loadCol(rec.beds, (x, y, z, m) => scanStore.addBed(dim, x, y, z, m.type, m.color || blockColor(m.type)))
        loadCol(rec.portals, (x, y, z, m) => scanStore.addPortal(dim, x, y, z, m.type))
        loadCol(rec.maps, (x, y, z, m) => scanStore.addMap(dim, x, y, z, m.type))

        let buildsI32 = rec.builds
        if (rec.buildsGzip && buildsI32 instanceof Uint8Array) {
          const rawBytes = await gunzipBytesAsync(buildsI32)
          if (rawBytes) {
            buildsI32 = new Int32Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength >> 2)
          } else {
            buildsI32 = null
          }
        }
        loadCol(buildsI32, (x, y, z, m) => scanStore.addPlayerBlock(dim, x, y, z, m.type, m.cat || 'build', m.color || blockColor(m.type)))
        scanStore.getDim(dim).blockTagsByChunk.clear()
      }
    }

    if (Array.isArray(players)) {
      for (const p of players) if (p?.username) scanStore.players.set(p.username, p)
    }
    if (trailsByDim && typeof trailsByDim === 'object' && !Array.isArray(trailsByDim)) {
      scanStore.trailsByDim = trailsByDim
    }
    scheduleFlush(true)
  } else {
    // Migrate legacy DB_VER <= 5 records automatically
    const [chunks, storage, beds, portals, maps, pb, players, trailsByDim, legacyTrail] = await Promise.all(
      ['chunks', 'storage', 'beds', 'portals', 'maps', 'playerBlocks', 'players', 'trailsByDim', 'trail'].map(get)
    )
    const legacyObj = {
      chunks: Array.isArray(chunks) ? chunks : [],
      storage: Array.isArray(storage) ? storage.map(e => Array.isArray(e) ? e[1] : e).filter(Boolean) : [],
      beds: Array.isArray(beds) ? beds.map(e => Array.isArray(e) ? e[1] : e).filter(Boolean) : [],
      portals: Array.isArray(portals) ? portals.map(e => Array.isArray(e) ? e[1] : e).filter(Boolean) : [],
      maps: Array.isArray(maps) ? maps.map(e => Array.isArray(e) ? e[1] : e).filter(Boolean) : [],
      playerBlocks: Array.isArray(pb) ? pb.map(e => Array.isArray(e) ? e[1] : e).filter(Boolean) : [],
      players: Array.isArray(players) ? players.map(e => Array.isArray(e) ? e[1] : e).filter(Boolean) : [],
      trailsByDim: (trailsByDim && typeof trailsByDim === 'object' && !Array.isArray(trailsByDim))
        ? trailsByDim
        : (Array.isArray(legacyTrail) && legacyTrail.length ? { [normalizeDimension(store.scannerState.dim)]: legacyTrail } : {}),
    }
    await importAnyPayloadIntoStore(legacyObj, scanStore, isShulkerType, isChestType)
    if (scanStore.totals.chunks > 0 || scanStore.totals.storage > 0 || scanStore.totals.playerBlocks > 0) {
      scheduleFlush(true)
    }
  }

  const totalBlocks = scanStore.totals.storage + scanStore.totals.beds + scanStore.totals.portals + scanStore.totals.maps + scanStore.totals.playerBlocks
  if (scanStore.totals.chunks > 0 && totalBlocks === 0) {
    scanStore.clearAll()
    await storageWorker.wipe().catch(() => {})
    scheduleFlush(true)
  }

  progressCache.sig = ''
  resetMinimapCache()
  syncOriginSettingDisplay()
  worldScanner.refresh()
}
loadFromDB()

// ───────────────────────── Unthrottled 50ms Overnight Background-Tab Web Worker Physics & WakeLock ─────────────────────────
let bgWorker = null
let bgWorkerUrl = null
let wakeLockSentinel = null
let lastNativePhysicsMs = 0

const acquireWakeLock = async () => {
  try {
    if (!worldScanner.enabled || wakeLockSentinel || typeof navigator === 'undefined' || !navigator.wakeLock?.request) return
    if (typeof document !== 'undefined' && document.hidden) return
    wakeLockSentinel = await navigator.wakeLock.request('screen')
    wakeLockSentinel?.addEventListener?.('release', () => { wakeLockSentinel = null })
  } catch { /* ignore */ }
}

const releaseWakeLock = () => {
  if (wakeLockSentinel) {
    try { wakeLockSentinel.release?.() } catch { /* ignore */ }
    wakeLockSentinel = null
  }
}

const startBackgroundHeartbeat = () => {
  acquireWakeLock()
  storageWorker.ensureStarted()
  if (bgWorker || typeof globalThis.Worker !== 'function' || typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') return
  try {
    const code = 'const id=setInterval(()=>postMessage(1),50);onmessage=(e)=>{if(e.data==="stop")clearInterval(id)}'
    bgWorkerUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }))
    bgWorker = new globalThis.Worker(bgWorkerUrl)
    bgWorker.onmessage = () => {
      if (!worldScanner.enabled || !state.bot?.entity?.position) return
      const now = performance.now()
      if (now - lastNativePhysicsMs >= 105) {
        stepScannerPhysicsTick(worldScanner, true)
      } else if ((typeof document !== 'undefined' && document.hidden) || worldScanner.s.pauseRender) {
        drainPendingChunkQueue(state.bot, 8.0)
      }
    }
  } catch {
    stopBackgroundHeartbeat()
  }
}

const stopBackgroundHeartbeat = () => {
  releaseWakeLock()
  if (bgWorker) {
    try { bgWorker.postMessage('stop') } catch { /* ignore */ }
    try { bgWorker.terminate() } catch { /* ignore */ }
    bgWorker = null
  }
  if (bgWorkerUrl) {
    try { URL.revokeObjectURL(bgWorkerUrl) } catch { /* ignore */ }
    bgWorkerUrl = null
  }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      flushToDBNow()
    } else if (worldScanner.enabled) {
      acquireWakeLock()
    }
  })
}

// ───────────────────────── Populated-Column Verification & Lossless Chunk Scraper ─────────────────────────
const pendingChunkMap = new Map()
let pendingChunkQueue = []
let pendingHead = 0
let liveLoadRadius = 5
const chunkTimeoutCounts = new Map()
const unreachableChunks = new Set()
const scrapedColPopCount = new WeakMap()
let packetScrapeWindowStart = 0
let packetScrapeSpentMs = 0

export const countPopulatedSections = (col) => {
  const sections = col?.sections
  if (!Array.isArray(sections) || !sections.length) return 0
  let populated = 0
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i]
    if (!sec) continue
    if (typeof sec.data?.value === 'number') {
      if (sec.data.value > 0) populated++
      continue
    }
    const pal = sec.palette ?? sec.data?.palette
    if (Array.isArray(pal) && pal.length > 0) {
      if (typeof pal[0] === 'number') {
        for (let k = 0; k < pal.length; k++) {
          if (pal[k] > 0) { populated++; break }
        }
      } else if (!sec.isEmpty?.()) {
        populated++
      }
      continue
    }
    if (typeof sec.solidBlockCount === 'number') {
      if (sec.solidBlockCount > 0) populated++
      continue
    }
    if (typeof sec.isEmpty === 'function') {
      if (!sec.isEmpty()) populated++
      continue
    }
    populated++
  }
  return populated
}

const isColumnNeedingScrape = (dim, cx, cz, col) => {
  if (!col?.sections) return false
  if (!scanStore.hasChunk(dim, cx, cz)) return true
  const pop = countPopulatedSections(col)
  if (pop <= 0) return false
  if (scanStore.isVoidChunk(dim, cx, cz)) return true
  const prevPop = scrapedColPopCount.get(col)
  if (prevPop === undefined || pop > prevPop) return true
  return false
}

const measureLiveWorldLoadRadius = (bot, goal = null) => {
  const p = bot?.entity?.position
  if (!p || !bot.world) return
  const myCx = Math.floor(p.x / 16), myCz = Math.floor(p.z / 16)

  let symAxisR = 0
  for (let r = 1; r <= 14; r++) {
    const hasAll4 =
      Boolean(getWorldColumn(bot.world, myCx + r, myCz)) &&
      Boolean(getWorldColumn(bot.world, myCx - r, myCz)) &&
      Boolean(getWorldColumn(bot.world, myCx, myCz + r)) &&
      Boolean(getWorldColumn(bot.world, myCx, myCz - r))
    if (hasAll4) symAxisR = r
    else break
  }

  if (goal && !goal.isTransition && !goal.isBacktrack && (goal.outX !== 0 || goal.outZ !== 0)) {
    let rOut = 0
    for (let r = 1; r <= 14; r++) {
      if (getWorldColumn(bot.world, myCx + goal.outX * r, myCz + goal.outZ * r)) rOut = r
      else break
    }
    if (rOut >= 2) {
      liveLoadRadius = clamp(liveLoadRadius * 0.7 + rOut * 0.3, 2, 13)
      return
    }
  }

  if (symAxisR >= 2) {
    liveLoadRadius = clamp(symAxisR, 2, 13)
  }
}

const notify = (html, kind) => {
  if (worldScanner.s?.toasts) toast(`<b>Scanner:</b> ${html}`, kind, 2800)
}

export const scrapeSingleChunk = (bot, item, S, forceFinalizeEmpty = false) => {
  const { dim, cx, cz, ck } = item
  if (normalizeDimension(bot?.game?.dimension ?? dim) !== dim) return -1

  const col = getWorldColumn(bot?.world, cx, cz)
  if (!col?.sections) return 0

  const popCount = countPopulatedSections(col)

  if (popCount === 0 && !forceFinalizeEmpty) {
    const now = performance.now()
    if (!item.lastEmptyCheckMs || now - item.lastEmptyCheckMs >= 180) {
      item.emptyChecks = (item.emptyChecks || 0) + 1
      item.lastEmptyCheckMs = now
    }
    if ((item.emptyChecks || 0) < 10) {
      return 0
    }
  }

  const prevPop = scrapedColPopCount.get(col)
  if (scanStore.hasChunk(dim, cx, cz) && !scanStore.isVoidChunk(dim, cx, cz) && prevPop !== undefined && popCount <= prevPop) {
    return 1
  }

  const profile = getDimensionScannerProfile(dim)
  if (!profile) return 0

  const { typeKindLut, stateKindLut, metaById, isCustomFamily, resolveStateTypeId } = profile
  const maxType = typeKindLut.length - 1
  const scanPB = Boolean(S?.scanPlayerBlocks ?? true)
  const minY = colMinY(col)
  const baseX = cx * 16, baseZ = cz * 16
  const sections = col.sections

  const foundStorage = {}
  let firstStoragePos = null, foundPortal = null, foundBed = null
  let carpetCount = 0
  let firstCarpetPos = null

  const stagedPlayerBlocks = []
  const buildTypeCounts = isCustomFamily ? new Map() : null

  const processBlock = (tId, wx, wy, wz) => {
    if (tId <= 0 || tId > maxType) return
    let kind = typeKindLut[tId]
    if (kind === 0) return

    if (kind === KIND_NETHER_ROOF_ONLY) {
      if (wy < 128) return
      kind = KIND_PLAYER_BUILD
    }

    if (kind === KIND_STORAGE) {
      const meta = metaById[tId]
      const added = scanStore.addStorage(dim, wx, wy, wz, meta.type, meta.label, meta.color, isShulkerType(meta.type), isChestType(meta.type))
      if (added) {
        foundStorage[meta.label] = (foundStorage[meta.label] ?? 0) + 1
        if (!firstStoragePos) firstStoragePos = [wx, wy, wz]
      }
      return
    }

    if (kind === KIND_BED) {
      const meta = metaById[tId]
      if (scanStore.addBed(dim, wx, wy, wz, meta.type, meta.color) && !foundBed) {
        foundBed = [wx, wy, wz, meta.type]
      }
      return
    }

    if (kind === KIND_PORTAL) {
      const meta = metaById[tId]
      if (scanStore.addPortal(dim, wx, wy, wz, meta.type) && !foundPortal) {
        foundPortal = [wx, wy, wz, meta.type]
      }
      return
    }

    if (!scanPB) return
    const meta = metaById[tId]
    if (!meta) return

    if (isCustomFamily && kind === KIND_PLAYER_BUILD) {
      buildTypeCounts.set(tId, (buildTypeCounts.get(tId) ?? 0) + 1)
    }
    stagedPlayerBlocks.push({ tId, kind, meta, wx, wy, wz })
  }

  if (popCount > 0) {
    for (let sIdx = 0; sIdx < sections.length; sIdx++) {
      const sec = sections[sIdx]
      if (!sec) continue
      const baseY = minY + sIdx * 16

      if (typeof sec.data?.value === 'number') {
        const sid = sec.data.value
        if (sid <= 0) continue
        const tid = resolveStateTypeId(sid)
        if (tid <= 0 || tid > maxType || typeKindLut[tid] === 0) continue
        if (!scanPB && typeKindLut[tid] >= KIND_PLAYER_UTILITY) continue
        for (let ly = 0; ly < 16; ly++) {
          const wy = baseY + ly
          for (let lz = 0; lz < 16; lz++) {
            const wz = baseZ + lz
            for (let lx = 0; lx < 16; lx++) {
              processBlock(tid, baseX + lx, wy, wz)
            }
          }
        }
        continue
      }

      const palette = sec.palette ?? sec.data?.palette
      let palTypeIds = null
      let hasNumericPalette = false
      if (Array.isArray(palette) && palette.length > 0 && typeof palette[0] === 'number') {
        hasNumericPalette = true
        for (let i = 0; i < palette.length; i++) {
          const sid = palette[i]
          if (sid <= 0) continue
          const sk = sid < stateKindLut.length ? stateKindLut[sid] : -1
          let tid = 0
          if (sk > 0) {
            if (scanPB || sk < KIND_PLAYER_UTILITY) tid = resolveStateTypeId(sid)
          } else if (sk === -1) {
            const cand = resolveStateTypeId(sid)
            if (cand > 0 && cand <= maxType) {
              const tk = typeKindLut[cand]
              if (tk > 0 && (scanPB || tk < KIND_PLAYER_UTILITY)) tid = cand
            }
          }
          if (tid > 0) {
            if (!palTypeIds) palTypeIds = new Uint16Array(palette.length)
            palTypeIds[i] = tid
          }
        }
        if (!palTypeIds) continue
      }

      const bitArr = sec.data
      if (hasNumericPalette && bitArr && typeof bitArr.get === 'function') {
        let idx = 0
        for (let ly = 0; ly < 16; ly++) {
          const wy = baseY + ly
          for (let lz = 0; lz < 16; lz++) {
            const wz = baseZ + lz
            for (let lx = 0; lx < 16; lx++) {
              const tid = palTypeIds[bitArr.get(idx++)]
              if (tid > 0) processBlock(tid, baseX + lx, wy, wz)
            }
          }
        }
        continue
      }

      for (let lx = 0; lx < 16; lx++) {
        const wx = baseX + lx
        for (let lz = 0; lz < 16; lz++) {
          const wz = baseZ + lz
          for (let ly = 0; ly < 16; ly++) {
            const wy = baseY + ly
            const tid = readSectionBlockTypeId(col, sec, lx, ly, lz, wy)
            if (tid > 0) processBlock(tid, wx, wy, wz)
          }
        }
      }
    }
  }

  let newPlayerBlockCount = 0
  let firstPlayerBlockPos = null
  for (let i = 0; i < stagedPlayerBlocks.length; i++) {
    const { tId, kind, meta, wx, wy, wz } = stagedPlayerBlocks[i]
    if (isCustomFamily && kind === KIND_PLAYER_BUILD && (buildTypeCounts.get(tId) ?? 0) > CUSTOM_DIM_TERRAIN_FLOOD_CAP) {
      continue
    }
    if (scanStore.addPlayerBlock(dim, wx, wy, wz, meta.type, meta.cat, meta.color)) {
      newPlayerBlockCount++
      if (!firstPlayerBlockPos) firstPlayerBlockPos = [wx, wy, wz]
      if (meta.type.endsWith('_carpet')) {
        carpetCount++
        if (!firstCarpetPos) firstCarpetPos = [wx, wy, wz]
      }
    }
  }

  const stEntries = Object.entries(foundStorage)
  if (stEntries.length && firstStoragePos) {
    const hasShulker = 'Shulker Box' in foundStorage
    notify(`<span style="color:${hasShulker ? '#ff66cc' : '#ffcc33'}">${stEntries.map(([l, c]) => `${c}× ${l}`).join(', ')}</span> @ [${firstStoragePos.join(', ')}]`, hasShulker ? 'purple' : 'warn')
  }
  if (foundBed) {
    notify(`<span style="color:#ff5555">Bed (${foundBed[3]})</span> @ [${foundBed[0]}, ${foundBed[1]}, ${foundBed[2]}]`, 'off')
  }
  if (foundPortal) {
    notify(`<span style="color:#b266ff">${foundPortal[3]}</span> @ [${foundPortal[0]}, ${foundPortal[1]}, ${foundPortal[2]}]`, 'purple')
  }
  if (carpetCount >= 64 && firstCarpetPos) {
    const [mx, my, mz] = firstCarpetPos
    scanStore.addMap(dim, mx, my, mz, `map_art_carpet (${carpetCount})`)
    notify(`<span style="color:#38d6ff">Map art (${carpetCount} carpets)</span> @ [${mx}, ${my}, ${mz}]`, 'info')
  }
  if (newPlayerBlockCount >= 50 && firstPlayerBlockPos) {
    notify(`<span style="color:#38d6ff">${newPlayerBlockCount} player blocks</span> @ [${firstPlayerBlockPos.join(', ')}]`, 'info')
  }

  scrapedColPopCount.set(col, popCount)
  unreachableChunks.delete(ck)
  chunkTimeoutCounts.delete(ck)
  const isNewChunk = scanStore.addChunk(dim, cx, cz, popCount === 0)
  if (isNewChunk) {
    onNewChunkRecorded(dim, cx, cz)
  }
  scheduleFlush()
  return 1
}

export const queueChunkForScrape = (cx, cz, explicitDim = null, immediate = false) => {
  const dim = explicitDim ? normalizeDimension(explicitDim) : getCurrentDimension()
  const col = state.bot?.world ? getWorldColumn(state.bot.world, cx, cz) : null

  if (col && !isColumnNeedingScrape(dim, cx, cz, col)) return
  if (!col && scanStore.hasChunk(dim, cx, cz)) return

  const ck = makeChunkKey(dim, cx, cz)

  if (immediate && state.bot?.world && col && countPopulatedSections(col) > 0) {
    const now = performance.now()
    if (now - packetScrapeWindowStart > 50) {
      packetScrapeWindowStart = now
      packetScrapeSpentMs = 0
    }
    const maxPacketBudget = (typeof document !== 'undefined' && document.hidden) ? 14.0 : 8.5
    if (packetScrapeSpentMs < maxPacketBudget) {
      const t0 = now
      const res = scrapeSingleChunk(state.bot, { dim, cx, cz, ck, tries: 0, emptyChecks: 0, lastEmptyCheckMs: 0 }, worldScanner.s, false)
      packetScrapeSpentMs += performance.now() - t0
      if (res === 1 || res === -1) {
        pendingChunkMap.delete(ck)
        return
      }
    }
  }

  if (pendingChunkMap.has(ck)) return
  const item = { dim, cx, cz, ck, tries: 0, emptyChecks: 0, lastEmptyCheckMs: 0 }
  pendingChunkMap.set(ck, item)
  pendingChunkQueue.push(item)
}

const drainPendingChunkQueue = (bot, budgetMs) => {
  if (!bot?.world || pendingHead >= pendingChunkQueue.length) return false
  const deadline = performance.now() + budgetMs
  let scrapedAny = false
  const deferred = []

  while (pendingHead < pendingChunkQueue.length && performance.now() < deadline) {
    const item = pendingChunkQueue[pendingHead++]
    const res = scrapeSingleChunk(bot, item, worldScanner.s, false)
    if (res === 1) {
      pendingChunkMap.delete(item.ck)
      scrapedAny = true
    } else if (res === 0) {
      item.tries++
      if (item.tries <= 120) deferred.push(item)
      else pendingChunkMap.delete(item.ck)
    } else {
      pendingChunkMap.delete(item.ck)
    }
  }

  for (let i = 0; i < deferred.length; i++) pendingChunkQueue.push(deferred[i])

  if (pendingHead >= pendingChunkQueue.length) {
    pendingChunkQueue.length = 0
    pendingHead = 0
  } else if (pendingHead > 512) {
    pendingChunkQueue = pendingChunkQueue.slice(pendingHead)
    pendingHead = 0
  }

  return scrapedAny
}

const handleLiveBlockUpdate = (dim, newB, S) => {
  if (!newB?.position || !newB.name || AIR_RE.test(newB.name)) return
  const profile = getDimensionScannerProfile(dim)
  if (!profile) return
  const tid = newB.type
  if (typeof tid !== 'number' || tid <= 0 || tid >= profile.typeKindLut.length) return
  let kind = profile.typeKindLut[tid]
  if (kind === 0) return

  const wx = Math.floor(newB.position.x), wy = Math.floor(newB.position.y), wz = Math.floor(newB.position.z)
  if (kind === KIND_NETHER_ROOF_ONLY) {
    if (wy < 128) return
    kind = KIND_PLAYER_BUILD
  }
  const meta = profile.metaById[tid]
  if (!meta) return

  if (kind === KIND_STORAGE) {
    if (scanStore.addStorage(dim, wx, wy, wz, meta.type, meta.label, meta.color, isShulkerType(meta.type), isChestType(meta.type))) scheduleFlush()
  } else if (kind === KIND_BED) {
    if (scanStore.addBed(dim, wx, wy, wz, meta.type, meta.color)) scheduleFlush()
  } else if (kind === KIND_PORTAL) {
    if (scanStore.addPortal(dim, wx, wy, wz, meta.type)) scheduleFlush()
  } else if (S.scanPlayerBlocks) {
    if (scanStore.addPlayerBlock(dim, wx, wy, wz, meta.type, meta.cat, meta.color)) scheduleFlush()
  }
}

const sweepLoadedChunks = (bot) => {
  const pos = bot?.entity?.position
  if (!pos || !bot.world) return
  const dim = getCurrentDimension()

  const enumerated = forEachWorldColumn(bot.world, (cx, cz, col) => {
    if (isColumnNeedingScrape(dim, cx, cz, col)) {
      queueChunkForScrape(cx, cz, dim, false)
    }
  })

  if (enumerated === 0) {
    const myCx = Math.floor(pos.x / 16), myCz = Math.floor(pos.z / 16)
    const sweepR = Math.min(15, Math.ceil(liveLoadRadius) + 4)
    for (let dx = -sweepR; dx <= sweepR; dx++) {
      for (let dz = -sweepR; dz <= sweepR; dz++) {
        const col = getWorldColumn(bot.world, myCx + dx, myCz + dz)
        if (col && isColumnNeedingScrape(dim, myCx + dx, myCz + dz, col)) {
          queueChunkForScrape(myCx + dx, myCz + dz, dim, false)
        }
      }
    }
  }
}

// ───────────────────────── Raw S2C Packet Hooks: Pre-Unload Scrape + Dedupe Eviction + Pre-Mineflayer Setback Lock ─────────────────────────
let hookedClient = null

const onRawMapChunk = (pkt) => {
  if (!worldScanner.enabled || !pkt || typeof pkt.x !== 'number' || typeof pkt.z !== 'number') return
  queueChunkForScrape(pkt.x, pkt.z, null, false)
}

// CRITICAL: Prepend to S2C `unload_chunk` so we scrape any newly populated sections BEFORE Mineflayer deletes `col`,
// AND immediately evict per-chunk block dedupe Set from main-thread RAM once unloaded!
const onRawUnloadChunk = (pkt) => {
  if (!pkt) return
  const cx = pkt.chunkX ?? pkt.x
  const cz = pkt.chunkZ ?? pkt.z
  if (typeof cx !== 'number' || typeof cz !== 'number') return
  const dim = getCurrentDimension()
  if (worldScanner.enabled && state.bot?.world) {
    const col = getWorldColumn(state.bot.world, cx, cz)
    if (col && isColumnNeedingScrape(dim, cx, cz, col)) {
      const ck = makeChunkKey(dim, cx, cz)
      scrapeSingleChunk(state.bot, { dim, cx, cz, ck, tries: 0, emptyChecks: 10, lastEmptyCheckMs: 0 }, worldScanner.s, true)
      pendingChunkMap.delete(ck)
    }
  }
  scanStore.evictChunkDedupe(dim, cx, cz)
}

const onRawServerPosition = () => {
  if (worldScanner.enabled && worldScanner.s?.flySpiral) {
    handleServerSetback()
  }
}

const ensureRawPacketHook = () => {
  const c = state.bot?._client
  if (!c || c === hookedClient) return
  unhookRawPacketHook()
  if (typeof c.on === 'function') {
    const addEarly = typeof c.prependListener === 'function' ? c.prependListener.bind(c) : c.on.bind(c)
    c.on('map_chunk', onRawMapChunk)
    addEarly('unload_chunk', onRawUnloadChunk)
    addEarly('position', onRawServerPosition)
    hookedClient = c
  }
}

const unhookRawPacketHook = () => {
  if (hookedClient && typeof hookedClient.removeListener === 'function') {
    try { hookedClient.removeListener('map_chunk', onRawMapChunk) } catch { /* ignore */ }
    try { hookedClient.removeListener('unload_chunk', onRawUnloadChunk) } catch { /* ignore */ }
    try { hookedClient.removeListener('position', onRawServerPosition) } catch { /* ignore */ }
  }
  hookedClient = null
}

const inspectSingleEntity = (e, me, dim, now) => {
  if (!e || e === me || !e.position) return
  const x = Math.round(e.position.x * 10) / 10
  const y = Math.round(e.position.y * 10) / 10
  const z = Math.round(e.position.z * 10) / 10

  if (e.type === 'player' && e.username) {
    const prev = scanStore.players.get(e.username)
    if (!prev || prev.dim !== dim || Math.hypot(prev.x - x, prev.z - z) >= 3 || now - prev.t > 10000) {
      scanStore.players.set(e.username, {
        username: e.username,
        uuid: e.uuid || '',
        dim,
        x,
        y,
        z,
        t: now,
        history: [...(prev?.history ?? []).slice(-49), { x, y, z, dim, t: now }],
      })
      if (!prev) notify(`<span style="color:#3ddc84">Player ${e.username}</span> @ [${Math.round(x)}, ${Math.round(y)}, ${Math.round(z)}]`, 'on')
      scheduleFlush()
    }
  } else if (e.name && /chest_minecart|hopper_minecart|chest_boat|chest_raft/.test(e.name)) {
    const bx = Math.floor(x), by = Math.floor(y), bz = Math.floor(z)
    const isHopper = e.name.includes('hopper')
    const label = isHopper ? 'Hopper Minecart' : e.name.includes('minecart') ? 'Chest Minecart' : 'Chest Boat'
    if (scanStore.addStorage(dim, bx, by, bz, e.name, label, '#ffcc33', false, !isHopper)) {
      notify(`<span style="color:#ffcc33">${label}</span> @ [${bx}, ${by}, ${bz}]`, 'warn')
      scheduleFlush()
    }
  }
}

const scanEntities = (bot) => {
  const me = bot?.entity
  if (!me || !bot.entities) return
  const dim = getCurrentDimension()
  const now = Date.now()
  for (const id in bot.entities) {
    inspectSingleEntity(bot.entities[id], me, dim, now)
  }
}

// ───────────────────────── Square-Spiral Flight State, Physics Hook & Setback Resync Pacer ─────────────────────────
let tickCount = 0
let activeGoal = null
let activePilotStatus = 'cruising'
let activeEffectiveBps = INITIAL_PROBE_SPEED_BPS
let activeWaitState = null
let serverSpeedCapBps = MAX_ALLOWED_SPEED_BPS
let setbackHoldTicks = 0
let lastSetbackAtMs = 0
let lastCleanRampMs = 0
let waitingBorderTicks = 0
let unloadedUnderfootTicks = 0
let lastSafeLoadedPos = null

const handleServerSetback = () => {
  if (!worldScanner.enabled || !worldScanner.s?.flySpiral) return
  setbackHoldTicks = 10
  const e = state.bot?.entity
  if (e?.velocity) e.velocity.set(0, 0, 0)

  if (tickCount < 4) return
  const now = performance.now()
  if (now - lastSetbackAtMs < 60) return
  lastSetbackAtMs = now

  const configuredMax = worldScanner.s?.speed ?? DEFAULT_SCANNER_CAP_BPS
  const referenceBps = Math.min(
    serverSpeedCapBps,
    configuredMax,
    activeEffectiveBps > 12 ? activeEffectiveBps : configuredMax,
  )
  if (referenceBps > 12) {
    serverSpeedCapBps = Math.max(12, Math.round(referenceBps * 0.84))
  }
  const dim = getCurrentDimension()
  const ds = store.scannerState?.dims?.[dim]
  if (ds && Number.isFinite(ds.adaptiveBps)) {
    ds.adaptiveBps = Math.min(ds.adaptiveBps, serverSpeedCapBps)
  }
  lastCleanRampMs = now
}

const ensureScannerPhysicsHook = () => {
  const bot = state.bot
  if (!bot?.physics || typeof bot.physics.simulatePlayer !== 'function' || bot.physics.__mgScannerHooked) return
  bot.physics.__mgScannerHooked = true
  const origSim = bot.physics.simulatePlayer
  bot.physics.simulatePlayer = function (entityState, world) {
    if (worldScanner.enabled && worldScanner.s.flySpiral && state.bot) {
      if (setbackHoldTicks > 0 && entityState?.vel) {
        entityState.vel.set?.(0, 0, 0)
      }
      return entityState
    }
    return origSim.call(this, entityState, world)
  }
}

const getHighestObstacleY = (bot, x, z, minY, maxY) => {
  if (typeof bot?.blockAt !== 'function') return null
  const Ctor = globalThis.Vec3 ?? bot?.entity?.position?.constructor
  const v = (typeof Ctor === 'function' && Ctor !== Object) ? new Ctor(Math.floor(x), 0, Math.floor(z)) : { x: Math.floor(x), y: 0, z: Math.floor(z) }
  for (let y = Math.min(319, maxY + 32); y >= minY; y--) {
    v.y = y
    const b = bot.blockAt(v, false)
    if (b && !AIR_RE.test(b.name) && b.boundingBox !== 'empty') return y
  }
  return null
}

const stepScannerPhysicsTick = (m, fromBackgroundWorker = false) => {
  const bot = state.bot
  const e = bot?.entity
  if (!e?.position) return
  if (!fromBackgroundWorker) {
    lastNativePhysicsMs = performance.now()
  }
  ensureScannerPhysicsHook()
  ensureRawPacketHook()
  tickCount++
  const S = m.s
  const dim = getCurrentDimension()
  const ds = ensureDimState(dim, e.position, S.cruiseY, S.spacing)
  const dimBucket = scanStore.getDim(dim)

  if (tickCount % 5 === 0) {
    sweepLoadedChunks(bot)
    measureLiveWorldLoadRadius(bot, activeGoal)
    scanEntities(bot)
  }

  const tickDrainBudget = (fromBackgroundWorker || S.pauseRender || (typeof document !== 'undefined' && document.hidden)) ? 14.0 : 5.5
  const scrapedInTick = drainPendingChunkQueue(bot, tickDrainBudget)
  if ((scrapedInTick || tickCount % 10 === 0) && state.guiOpen) m.refresh()

  if (tickCount % 20 === 0) {
    const p = getChunkProgress(dim)
    if (p.pct >= 100 && p.total > 0 && !ds.targetNotified) {
      ds.targetNotified = true
      save()
      toast(`<b>WorldScanner</b> completed 100% of ±${S.targetRadius}m in <b>${formatDimensionName(dim)}</b> (continuing outward)`, 'on', 3600)
    }
  }

  const dimTrail = (scanStore.trailsByDim[dim] ??= [])
  const lastPt = dimTrail[dimTrail.length - 1]
  if (!lastPt || Math.hypot(lastPt[0] - e.position.x, lastPt[1] - e.position.z) >= 16) {
    dimTrail.push([Math.round(e.position.x), Math.round(e.position.z)])
    if (dimTrail.length > 10000) dimTrail.splice(0, 2000)
  }

  if (!S.flySpiral) {
    activeEffectiveBps = 0
    activePilotStatus = 'passive'
    activeWaitState = null
    if (!fromBackgroundWorker && tickCount % 5 === 0) refreshMinimapNow(false)
    return
  }

  if (setbackHoldTicks > 0) {
    setbackHoldTicks--
    activeEffectiveBps = 0
    activePilotStatus = 'resync'
    if (e.velocity) e.velocity.set(0, 0, 0)
    if (!fromBackgroundWorker && tickCount % 4 === 0) refreshMinimapNow(false)
    return
  }

  const curCx = Math.floor(e.position.x / 16)
  const curCz = Math.floor(e.position.z / 16)
  if (getWorldColumn(bot.world, curCx, curCz)) {
    lastSafeLoadedPos = { dim, x: e.position.x, y: e.position.y, z: e.position.z }
    unloadedUnderfootTicks = 0
  } else if (S.waitForChunks) {
    unloadedUnderfootTicks++
    if (
      unloadedUnderfootTicks >= 35 &&
      lastSafeLoadedPos &&
      lastSafeLoadedPos.dim === dim &&
      getWorldColumn(bot.world, Math.floor(lastSafeLoadedPos.x / 16), Math.floor(lastSafeLoadedPos.z / 16))
    ) {
      e.position.set(lastSafeLoadedPos.x, e.position.y, lastSafeLoadedPos.z)
      unloadedUnderfootTicks = 0
    }
  }

  const nowMs = performance.now()
  if (serverSpeedCapBps < S.speed && nowMs - lastCleanRampMs >= 10000) {
    const bump = Math.max(6, Math.round(serverSpeedCapBps * 0.08))
    serverSpeedCapBps = Math.min(MAX_ALLOWED_SPEED_BPS, S.speed, serverSpeedCapBps + bump)
    lastCleanRampMs = nowMs
  }

  const { chunksPerSec: liveChPerSec } = getLiveScanRateAndEta(dim)

  // Fast O(1) 1-bit region bitmap lookup (zero object or string allocations!)
  const isChunkScraped = (cx, cz) => {
    if (dimBucket.chunkBits.has(cx, cz) && !dimBucket.voidBits.has(cx, cz)) return true
    if (unreachableChunks.size > 0 && unreachableChunks.has(makeChunkKey(dim, cx, cz))) return true
    const col = getWorldColumn(bot.world, cx, cz)
    if (col) {
      queueChunkForScrape(cx, cz, dim, true)
      return dimBucket.chunkBits.has(cx, cz)
    }
    return dimBucket.chunkBits.has(cx, cz)
  }

  const isChunkLoadedInWorld = (cx, cz) => {
    const col = getWorldColumn(bot.world, cx, cz)
    if (col) {
      if (isColumnNeedingScrape(dim, cx, cz, col)) {
        queueChunkForScrape(cx, cz, dim, true)
      }
      return true
    }
    return false
  }

  const pilot = stepSquareSpiralPilot({
    posX: e.position.x,
    posZ: e.position.z,
    dimState: ds,
    targetRadiusBlocks: S.targetRadius,
    autoSpacing: S.autoSpacing,
    spacingBlocks: S.spacing,
    configuredSpeedBps: Math.min(S.speed, serverSpeedCapBps),
    measuredChunksPerSec: liveChPerSec,
    liveLoadRadius,
    waitForChunks: S.waitForChunks,
    retrySeconds: S.retrySeconds,
    nowMs,
    isChunkReady: isChunkScraped,
    isChunkLoadedRaw: isChunkLoadedInWorld,
    onChunkTimeout: (cx, cz) => {
      const ck = makeChunkKey(dim, cx, cz)
      const tries = (chunkTimeoutCounts.get(ck) ?? 0) + 1
      chunkTimeoutCounts.set(ck, tries)
      if (tries >= 2) {
        unreachableChunks.add(ck)
        notify(`Chunk [${cx}, ${cz}] unreachable (${tries}x): skipping`, 'warn')
      } else {
        notify(`Chunk [${cx}, ${cz}] slow (${S.retrySeconds}s): rerouting`, 'warn')
      }
    },
  })

  activeGoal = pilot.goal
  activeEffectiveBps = pilot.effectiveBps
  activePilotStatus = pilot.status
  activeWaitState = pilot.waitingOn

  if (tickCount % 80 === 0) save()

  const lookDirX = pilot.goal.dirX, lookDirZ = pilot.goal.dirZ
  let desiredY = S.cruiseY
  const obsY = getHighestObstacleY(bot, e.position.x + lookDirX * 4, e.position.z + lookDirZ * 4, S.cruiseY - 8, S.cruiseY + 40)
  if (obsY !== null && obsY + 4 > desiredY) desiredY = obsY + 5

  const maxVertTick = Math.min(3.0, Math.max(0.2, (Math.min(S.speed, serverSpeedCapBps) / 20) * 0.75))
  let stepY = clamp(desiredY - e.position.y, -maxVertTick, maxVertTick)
  if (S.antiKick && !e.onGround && stepY >= -0.02 && tickCount % 35 === 0) {
    stepY = -0.05
  }

  let stepX = pilot.stepX
  let stepZ = pilot.stepZ

  if (pilot.status === 'waiting' && Math.abs(stepX) + Math.abs(stepZ) < 1e-5) {
    waitingBorderTicks++
    if (waitingBorderTicks % 70 === 0 && getWorldColumn(bot.world, curCx, curCz)) {
      const cxCenter = curCx * 16 + 8
      const czCenter = curCz * 16 + 8
      stepX = clamp(cxCenter - e.position.x, -0.08, 0.08)
      stepZ = clamp(czCenter - e.position.z, -0.08, 0.08)
    }
  } else {
    waitingBorderTicks = 0
  }

  const prevPos = typeof e.position.clone === 'function'
    ? e.position.clone()
    : { x: e.position.x, y: e.position.y, z: e.position.z }

  const nx = prevPos.x + stepX
  const ny = prevPos.y + stepY
  const nz = prevPos.z + stepZ

  if (e.velocity) e.velocity.set(0, 0, 0)
  e.position.set(nx, ny, nz)
  e.onGround = false
  e.isCollidedHorizontally = false
  e.isCollidedVertically = false

  const didMove = Math.abs(stepX) + Math.abs(stepY) + Math.abs(stepZ) > 1e-5
  if (didMove) {
    try { bot.emit?.('move', prevPos) } catch { /* ignore */ }
    if (fromBackgroundWorker && bot._client?.write) {
      try {
        bot._client.write('position', {
          x: nx,
          y: ny,
          z: nz,
          onGround: true,
          flags: 1,
        })
      } catch { /* ignore */ }
    }
  }

  if (!fromBackgroundWorker && tickCount % 4 === 0) refreshMinimapNow(false)
}

// ───────────────────────── Off-Thread & Synchronous Export: JSON + Offline-Safe 3D HTML Map (otter-worldscan/8) ─────────────────────────
const downloadBlob = (filename, blobOrParts, mime) => {
  const blob = blobOrParts instanceof Blob
    ? blobOrParts
    : new Blob(Array.isArray(blobOrParts) ? blobOrParts : [blobOrParts], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url) }, 1500)
}

const getImgDim = (img) => ({
  w: Number(img?.naturalWidth || img?.videoWidth || img?.width || 0),
  h: Number(img?.naturalHeight || img?.videoHeight || img?.height || 0),
})

const extractEmbeddedTextures = () => {
  const out = {}
  const types = new Set()
  for (const p of scanStore.palette) {
    if (p?.type) types.add(p.type)
  }
  if (!types.size) return out

  let img = null
  let texMap = null
  let tileSize = 0

  for (const rm of getResourcesManagers()) {
    const cr = rm?.currentResources
    const candImg = cr?.blocksAtlasImage ?? rm?.blocksAtlas?.image ?? rm?.blocksAtlas?.canvas ?? rm?.sourceBlocksAtlases?.latest?.image
    const candJson = cr?.blocksAtlasJson ?? rm?.blocksAtlas?.json ?? rm?.sourceBlocksAtlases?.latest?.json
    const { w, h } = getImgDim(candImg)
    if (w > 0 && h > 0 && candJson && typeof candJson === 'object') {
      img = candImg
      texMap = (candJson.textures && typeof candJson.textures === 'object') ? candJson.textures : candJson
      tileSize = typeof candJson.size === 'number' ? candJson.size : 0
      break
    }
  }

  if (img && texMap && typeof document !== 'undefined') {
    const { w: imgW, h: imgH } = getImgDim(img)
    const c = document.createElement('canvas')
    c.width = 16; c.height = 16
    const ctx = c.getContext?.('2d')
    if (ctx) {
      ctx.imageSmoothingEnabled = false
      const tryCrop = (texKey) => {
        const e = texMap[texKey] ?? texMap[`minecraft:${texKey}`] ?? texMap[`block/${texKey}`] ?? texMap[`blocks/${texKey}`]
        if (!e) return null
        let sx, sy, sw, sh
        if (typeof e.u === 'number' && typeof e.v === 'number') {
          const isNorm = e.u <= 1 && e.v <= 1 && (e.su ?? e.w ?? tileSize ?? 0) <= 1
          const uw = e.su ?? e.w ?? (tileSize > 0 ? tileSize : (isNorm ? 16 / imgW : 16))
          const uh = e.sv ?? e.h ?? (tileSize > 0 ? tileSize : (isNorm ? 16 / imgH : 16))
          sx = isNorm ? Math.round(e.u * imgW) : e.u
          sy = isNorm ? Math.round(e.v * imgH) : e.v
          sw = Math.max(1, isNorm ? Math.round(uw * imgW) : uw)
          sh = Math.max(1, isNorm ? Math.round(uh * imgH) : uh)
        } else if (typeof e.x === 'number' && typeof e.y === 'number') {
          sx = e.x; sy = e.y; sw = e.w ?? 16; sh = e.h ?? 16
        } else return null
        ctx.clearRect(0, 0, 16, 16)
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, 16, 16)
        return c.toDataURL()
      }

      try {
        for (const t of types) {
          for (const suffix of ['', '_top', '_bottom', '_side', '_front', '_back']) {
            const key = `${t}${suffix}`
            const url = tryCrop(key)
            if (url) out[key] = url
          }
        }
      } catch { /* ignore */ }
    }
  }

  try {
    for (const t of types) {
      if (!out[t]) {
        const iconUrl = getNativeItemIconUrl(t)
        if (iconUrl) out[t] = iconUrl
      }
    }
  } catch { /* ignore */ }

  return out
}

const buildExportMetaFields = (includeEmbeddedTextures = false) => {
  if (state.bot?.world) {
    sweepLoadedChunks(state.bot)
    drainPendingChunkQueue(state.bot, 25.0)
    scanEntities(state.bot)
  }

  const curDim = getCurrentDimension()
  const ds = ensureDimState(curDim, state.bot?.entity?.position)
  const eff = resolveEffectiveOrigin(curDim)
  const origins = {}
  for (const [d, info] of Object.entries(store.scannerState.dims || {})) {
    origins[d] = { x: info.originX || 0, z: info.originZ || 0, cruiseY: info.cruiseY || 130, ringC: info.ringC || 0 }
  }
  origins[curDim] ??= { x: eff.x, z: eff.z, cruiseY: ds.cruiseY || 130, ringC: ds.ringC || 0 }

  return {
    exportedAt: new Date().toISOString(),
    origin: { dim: curDim, x: eff.x, z: eff.z, cruiseY: ds.cruiseY, ringC: ds.ringC || 0 },
    origins,
    stats: {
      scannedChunks: scanStore.totals.chunks,
      storageBlocks: scanStore.totals.storage,
      shulkers: scanStore.totals.shulkers,
      chests: scanStore.totals.chests,
      otherStorage: scanStore.totals.otherStorage,
      beds: scanStore.totals.beds,
      portals: scanStore.totals.portals,
      maps: scanStore.totals.maps,
      playerBlocks: scanStore.totals.playerBlocks,
      playersLogged: scanStore.players.size,
    },
    players: [...scanStore.players.values()],
    trailsByDim: scanStore.trailsByDim,
    trail: scanStore.trailsByDim[curDim] ?? [],
    ...(includeEmbeddedTextures ? { embeddedTextures: extractEmbeddedTextures() } : {}),
  }
}

export const getExportPayload = (includeEmbeddedTextures = false) =>
  serializePackedScanPayload(scanStore, buildExportMetaFields(includeEmbeddedTextures))

const escapeJsonForHtmlScript = (jsonStr) =>
  jsonStr
    .replace(/<\//g, '<\\/')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')

// Escapes '</' inside raw UTF-8 JSON bytes only if '</' occurs, avoiding multi-MB string allocation when clean!
const sanitizeUtf8JsonForHtmlBlob = (u8) => {
  for (let i = 0; i + 1 < u8.length; i++) {
    if (u8[i] === 0x3c && u8[i + 1] === 0x2f) {
      return escapeJsonForHtmlScript(new TextDecoder().decode(u8))
    }
  }
  return u8
}

// Reassembles full otter-worldscan/8 UTF-8 JSON bytes off-thread from OPFS / IndexedDB segments + hot store
export const getExportJsonBytesAsync = async (includeEmbeddedTextures = false, gzipWrap = false) => {
  const metaFields = buildExportMetaFields(includeEmbeddedTextures)
  if (storageWorker.canSpawn() && (storageWorker.worker || scanStore.hasAnySpilledBlocks() || scanStore.hotStagedRecords > 0)) {
    const spilled = await spillHotBlocksToWorkerNow(true)
    if (spilled) {
      const palette = scanStore.palette.map(p => [p.type, p.label || '', p.color || '', p.cat || ''])
      const chunkRunsByDim = {}
      for (const [dim, b] of scanStore.dims.entries()) {
        if (b.chunkBits.size > 0) chunkRunsByDim[dim] = b.chunkBits.toChunkRuns()
      }
      try {
        return await storageWorker.buildExportBytes({ metaFields, palette, chunkRunsByDim, gzipWrap })
      } catch { /* fallback below */ }
    }
  }

  let payload = serializePackedScanPayload(scanStore, metaFields)
  if (gzipWrap) {
    payload = await maybeCompressPackedPayloadAsync(payload)
  }
  return new TextEncoder().encode(JSON.stringify(payload))
}

const buildHtmlMapBlobPartsFromJsonPart = (jsonPart) => {
  const marker = '__DATA__'
  const idx = HTML_TEMPLATE.indexOf(marker)
  const prefix = idx >= 0 ? HTML_TEMPLATE.slice(0, idx) : HTML_TEMPLATE
  const suffix = idx >= 0 ? HTML_TEMPLATE.slice(idx + marker.length) : ''
  return [prefix, jsonPart, suffix]
}

export const buildHtmlMapDocument = (payload) => {
  const safeJson = escapeJsonForHtmlScript(JSON.stringify(payload))
  return HTML_TEMPLATE.replace('__DATA__', () => safeJson)
}

const maybeCompressPackedPayloadAsync = async (payload) => {
  if (!canUseCompressionStream() || !payload.packedDims) return payload
  const innerStr = JSON.stringify({ palette: payload.palette, packedDims: payload.packedDims })
  if (innerStr.length < 32768) return payload
  const gz = await gzipBytesAsync(new TextEncoder().encode(innerStr))
  if (!gz) return payload
  const { palette: _p, packedDims: _d, ...rest } = payload
  return {
    ...rest,
    encoding: 'gzip-base64',
    gzipPacked: uint8ToBase64(gz),
  }
}

const exportJsonFile = async () => {
  const jsonBytes = await getExportJsonBytesAsync(false, false)
  downloadBlob(`world-scan-${Date.now()}.json`, [jsonBytes], 'application/json')
}

const exportHtmlMap = async () => {
  const jsonBytes = await getExportJsonBytesAsync(true, true)
  const safePart = sanitizeUtf8JsonForHtmlBlob(jsonBytes)
  const blobParts = buildHtmlMapBlobPartsFromJsonPart(safePart)
  downloadBlob(`world-scan-${Date.now()}.html`, blobParts, 'text/html')
}

const syncRenderPauseState = () => {
  const shouldPause = Boolean(worldScanner.enabled && worldScanner.s.pauseRender && state.bot)
  setRenderPaused(shouldPause)
}

const refreshMinimapNow = (force = false) => {
  const dim = getCurrentDimension()
  const ds = ensureDimState(dim, state.bot?.entity?.position, worldScanner.s?.cruiseY ?? 130, worldScanner.s?.spacing ?? 128)
  const eff = resolveEffectiveOrigin(dim)
  const b = scanStore.getDim(dim)
  const pins = b.pins
  const { chunksPerSec, etaSeconds } = getLiveScanRateAndEta(dim)
  updateMinimap({
    enabled: worldScanner.enabled,
    showMinimap: worldScanner.s.showMinimap,
    dim,
    dimState: { ...ds, originX: eff.x, originZ: eff.z },
    targetRadius: worldScanner.s.targetRadius,
    progress: getChunkProgress(dim),
    pilotStatus: worldScanner.s.flySpiral ? (setbackHoldTicks > 0 ? 'resync' : activePilotStatus) : 'passive',
    effectiveBps: worldScanner.s.flySpiral ? (setbackHoldTicks > 0 ? 0 : activeEffectiveBps) : 0,
    activeGoal,
    waitingOn: activeWaitState,
    chunksPerSec,
    etaSeconds,
    buildsCount: pins.buildsCount,
    dimChunkBits: b.chunkBits,
    dimChunkDelta: b.minimapDelta,
    dimPins: pins,
    force,
  })
}

const renderScannerStats = (box) => {
  const upd = () => {
    const dim = getCurrentDimension()
    ensureDimState(dim)
    syncOriginSettingDisplay(dim)
    const eff = resolveEffectiveOrigin(dim)
    const p = getChunkProgress(dim)
    const pins = getDimPinBuckets(dim)
    const { chunksPerSec, etaSeconds } = getLiveScanRateAndEta(dim)
    const etaStr = (p.loaded >= p.total && p.total > 0) ? 'Done' : formatEta(etaSeconds)
    const modeTag = !worldScanner.s?.flySpiral
      ? 'Passive'
      : setbackHoldTicks > 0
        ? 'Resyncing...'
        : activePilotStatus === 'backtracking'
          ? `Gap (${activeEffectiveBps.toFixed(0)} b/s)`
          : `${activeEffectiveBps.toFixed(0)} b/s`
    const originBadge = eff.pinned
      ? '<span style="color:#3ddc84">(pinned)</span>'
      : '<span style="color:#9aa0a6">(auto)</span>'
    const waitMsg = activeWaitState
      ? `<div style="color:${activePilotStatus === 'backtracking' ? '#38d6ff' : '#ffcc33'}">${activePilotStatus === 'backtracking' ? 'Gap chunk' : 'Wait chunk'} [${activeWaitState.cx}, ${activeWaitState.cz}]</div>`
      : ''
    box.innerHTML = `<div style="background:rgba(0,0,0,.38);border:1px solid ${T.outline};padding:7px 9px;font-size:12px;line-height:1.55">
      <div><b>${formatDimensionName(dim)}</b> · ${p.loaded}/${p.total} ch (<b>${p.pct.toFixed(1)}%</b>) · View ~<b>${liveLoadRadius.toFixed(1)}ch</b></div>
      <div>Origin: <b style="color:#eef0f4">[${eff.x}, ${eff.z}]</b> ${originBadge}</div>
      <div>ETA: <b style="color:#38d6ff">${etaStr}</b> · Rate: <b style="color:#3ddc84">${chunksPerSec.toFixed(1)} ch/s</b> · Speed: <b>${modeTag}</b></div>
      <div>Shulkers <b style="color:#ff66cc">${pins.shulkers.length}</b> · Chests <b style="color:#ffcc33">${pins.chests.length}</b> · Other Storage <b style="color:#d9a066">${pins.otherStorage.length}</b></div>
      <div>Beds <b style="color:#ff5555">${pins.beds.length}</b> · Portals <b style="color:#b266ff">${pins.portals.length}</b> · Builds <b style="color:#38d6ff">${pins.buildsCount}</b></div>
      ${waitMsg}
    </div>`
  }
  upd()
  return upd
}

const worldScanner = defineModule({
  id: 'world-scanner', name: 'WorldScanner', category: 'World', bind: null, persist: false,
  description: 'Adaptive spiral chunk mapper: storage, beds, portals, builds, players',
  settings: [
    { type: 'custom', render: renderScannerStats },
    { key: 'originCoords', name: 'Origin (X, Z)', type: 'text', width: 124, default: 'Auto', placeholder: 'x, z (or Auto)', description: 'Active scan center X, Z (type coords to pin or Reset for auto)' },
    { key: 'targetRadius', name: 'Target radius (m)', type: 'number', min: 64, max: 10000, hardMax: 25000, step: 64, default: DEFAULT_TARGET_RADIUS_M, description: 'Scan square half-width around origin' },
    { key: 'flySpiral', name: 'Auto-fly', type: 'bool', default: true, description: 'Expand square spiral + auto-backtrack missed gaps' },
    { key: 'speed', name: 'Speed cap (b/s)', type: 'number', min: 10, max: MAX_ALLOWED_SPEED_BPS, hardMax: MAX_ALLOWED_SPEED_BPS, step: 5, default: DEFAULT_SCANNER_CAP_BPS, description: 'Adaptive speed ceiling: auto-tunes 6-400 b/s to live chunk rate' },
    { key: 'autoSpacing', name: 'Adaptive ring spacing', type: 'bool', default: true, description: 'Match ring stride to live server view distance' },
    { key: 'spacing', name: 'Manual ring spacing', type: 'number', min: 32, max: 384, step: 16, default: 128, description: 'Ring stride when Adaptive ring spacing is off' },
    { key: 'cruiseY', name: 'Cruise Y', type: 'number', min: -50, max: 260, step: 5, default: 130, description: 'Target flight altitude' },
    { key: 'showMinimap', name: 'Top-left minimap', type: 'bool', default: true, description: 'Coverage HUD, ch/s, ETA & draggable minimap' },
    { key: 'waitForChunks', name: 'Adaptive chunk pacing', type: 'bool', default: true, description: 'Self-tune speed to chunk load rate & prevent unloaded steps' },
    { key: 'retrySeconds', name: 'Chunk timeout (s)', type: 'number', min: 5, max: 30, step: 1, default: 15, description: 'Max wait on stalled chunk before rerouting' },
    { key: 'scanPlayerBlocks', name: 'Scan player blocks', type: 'bool', default: true, description: 'Dimension-filtered player builds & utilities' },
    { key: 'toasts', name: 'Discovery toasts', type: 'bool', default: true, description: 'Alert on storage, beds, portals & players' },
    { key: 'pauseRender', name: 'Pause 3D rendering', type: 'bool', default: false, description: 'Low-power mode: pause WebGL world render' },
    { key: 'autoResume', name: 'Auto-resume on join', type: 'bool', default: true, description: 'Resume active scan after reconnect' },
    { key: 'antiKick', name: 'Anti-kick', type: 'bool', default: true, description: 'Periodic micro-dip against vanilla fly kick' },
    { group: 'Controls & Export' },
    { name: 'Reset origin to here', type: 'button', text: 'Set Origin Here', description: 'Pin scan origin to current player X, Z', action: (m) => {
      const p = state.bot?.entity?.position
      if (!p) return
      const dim = getCurrentDimension()
      const ox = Math.round(p.x), oz = Math.round(p.z)
      applyPinnedOrigin(dim, ox, oz, true)
      scanStore.trailsByDim[dim] = [[ox, oz]]
      toast(`Origin for <b>${formatDimensionName(dim)}</b> pinned to [${ox}, ${oz}]`, 'info')
      m.refresh()
      refreshMinimapNow(true)
    } },
    { name: '3D Map viewer', type: 'button', text: 'Download Map (.html)', description: 'Export standalone compressed 3D map (.html)', action: () => { exportHtmlMap(); toast('Downloading compressed 3D world map (.html)', 'on') } },
    { name: 'Raw data', type: 'button', text: 'Export JSON', description: 'Export compressed RLE/delta scan (.json)', action: () => { exportJsonFile(); toast('Exported compressed scan JSON', 'info') } },
    { name: 'Load previous scan', type: 'button', text: 'Import JSON', description: 'Merge exported scan JSON (v1-v8)', action: (m) => {
      const inp = document.createElement('input')
      inp.type = 'file'; inp.accept = '.json,application/json'
      inp.onchange = async () => {
        const file = inp.files?.[0]
        if (!file) return
        try {
          const data = JSON.parse(await file.text())
          await importAnyPayloadIntoStore(data, scanStore, isShulkerType, isChestType)
          await spillHotBlocksToWorkerNow(true)
          if (data.origins && typeof data.origins === 'object') {
            for (const [d, info] of Object.entries(data.origins)) {
              const nd = normalizeDimension(d)
              store.scannerState.dims[nd] = { ...ensureDimState(nd), originX: info.x ?? 0, originZ: info.z ?? 0, cruiseY: info.cruiseY ?? 130, ringC: 0, confirmedFullR: 0, ringPts: null, routeMode: 'ring', wpIdx: 0, startedAt: Date.now() }
            }
          } else if (data.origin) {
            const nd = normalizeDimension(data.origin.dim)
            store.scannerState.dims[nd] = { ...ensureDimState(nd), originX: data.origin.x ?? 0, originZ: data.origin.z ?? 0, ringC: 0, confirmedFullR: 0, ringPts: null, routeMode: 'ring', wpIdx: 0, startedAt: Date.now() }
          }
          chunkTimeoutCounts.clear()
          unreachableChunks.clear()
          progressCache.sig = ''
          resetMinimapCache()
          resetRateTracker()
          syncOriginSettingDisplay()
          save(); scheduleFlush(true)
          toast('Imported scan JSON', 'on')
          m.refresh()
          refreshMinimapNow(true)
        } catch (e) { console.error('[WorldScanner] Import failed:', e); toast('Import failed (see console)', 'off') }
      }
      inp.click()
    } },
    { name: 'Clear all scanned data', type: 'button', text: 'Wipe Database', description: 'Clear all stored chunks & disk segments', action: (m) => {
      scanStore.clearAll()
      storageWorker.wipe().catch(() => {})
      openDB().then((db) => {
        if (!db) return
        try {
          const txNames = db.objectStoreNames.contains('segments') ? ['kv', 'segments'] : ['kv']
          const tx = db.transaction(txNames, 'readwrite')
          tx.objectStore('kv').clear()
          if (txNames.includes('segments')) tx.objectStore('segments').clear()
        } catch { /* ignore */ }
      })
      store.scannerState.dims = {}
      store.scannerState.startedAt = 0
      const p = state.bot?.entity?.position
      if (p) {
        const dim = getCurrentDimension()
        store.scannerState.dim = dim
        store.scannerState.originX = Math.round(p.x)
        store.scannerState.originZ = Math.round(p.z)
        ensureDimState(dim, p, m.s.cruiseY, m.s.spacing)
      }
      pendingChunkMap.clear(); pendingChunkQueue = []; pendingHead = 0
      activeGoal = null; activeWaitState = null
      chunkTimeoutCounts.clear(); unreachableChunks.clear()
      progressCache.sig = ''
      resetRateTracker()
      resetMinimapCache()
      syncOriginSettingDisplay()
      save(); scheduleFlush(true)
      toast('WorldScanner database wiped', 'off')
      m.refresh()
      refreshMinimapNow(true)
    } },
  ],
  info: () => {
    const dim = getCurrentDimension()
    const p = getChunkProgress(dim)
    if (setbackHoldTicks > 0) return `${Math.round(p.pct)}% (Resync)`
    if (activePilotStatus === 'backtracking') {
      const { etaSeconds } = getLiveScanRateAndEta(dim)
      const etaStr = (p.loaded >= p.total && p.total > 0) ? 'Done' : formatEta(etaSeconds)
      return etaStr !== '--' ? `${Math.round(p.pct)}% (${etaStr})` : `${Math.round(p.pct)}% (Gap)`
    }
    if (activeWaitState) return `Wait [${activeWaitState.cx},${activeWaitState.cz}]`
    const { etaSeconds } = getLiveScanRateAndEta(dim)
    const etaStr = (p.loaded >= p.total && p.total > 0) ? 'Done' : formatEta(etaSeconds)
    return etaStr !== '--' ? `${Math.round(p.pct)}% (${etaStr})` : `${Math.round(p.pct)}%`
  },
  onChange: (m, key) => {
    if (key === 'originCoords') {
      const dim = getCurrentDimension()
      const parsed = parseOriginCoordsInput(m.st.settings.originCoords)
      if (parsed === null) {
        // User clicked Reset ('Auto') or cleared input -> unpin and snap back to auto origin
        const ds = ensureDimState(dim)
        ds.originPinned = false
        const p = state.bot?.entity?.position
        if (p) {
          ds.originX = Math.round(p.x)
          ds.originZ = Math.round(p.z)
          store.scannerState.originX = ds.originX
          store.scannerState.originZ = ds.originZ
        }
        progressCache.sig = ''
        resetMinimapCache()
        syncOriginSettingDisplay(dim)
        save()
      } else if (parsed) {
        applyPinnedOrigin(dim, parsed.x, parsed.z, true)
        toast(`Origin for <b>${formatDimensionName(dim)}</b> pinned to [${parsed.x}, ${parsed.z}]`, 'info')
      } else {
        syncOriginSettingDisplay(dim)
        toast('Origin format: <b>X, Z</b> (e.g. <b>0, 0</b>)', 'warn')
      }
    }
    if (key === 'targetRadius') {
      progressCache.sig = ''
      const ds = store.scannerState?.dims?.[getCurrentDimension()]
      if (ds) ds.targetNotified = false
    }
    if (key === 'speed') serverSpeedCapBps = MAX_ALLOWED_SPEED_BPS
    syncRenderPauseState()
    refreshMinimapNow(true)
  },
  onAttach: (m) => {
    ensureScannerPhysicsHook()
    ensureRawPacketHook()
    storageWorker.ensureStarted()
    syncOriginSettingDisplay()
    if (m.s.autoResume && store.scannerState?.active && !m.enabled) {
      setTimeout(() => {
        if (state.bot && !m.enabled) {
          m.toggle(true, true)
          const p = getChunkProgress()
          toast(`<b>WorldScanner</b> resumed (${p.pct.toFixed(1)}%)`, 'info', 2600)
        }
      }, 1200)
    }
  },
  onEnable: (m) => {
    const bot = state.bot
    if (!bot?.entity?.position) return
    ensureScannerPhysicsHook()
    ensureRawPacketHook()
    lastNativePhysicsMs = performance.now()
    startBackgroundHeartbeat()
    measureLiveWorldLoadRadius(bot, null)
    const p = bot.entity.position
    const dim = getCurrentDimension()
    const ds = ensureDimState(dim, p, m.s.cruiseY, m.s.spacing)

    if (!ds.originPinned) {
      const distFromOrigin = Math.hypot(p.x - (ds.originX || 0), p.z - (ds.originZ || 0))
      const nearOldOrigin = countScannedChunksNear(dim, ds.originX, ds.originZ, m.s.targetRadius)
      if (nearOldOrigin === 0 || distFromOrigin > Math.max(m.s.targetRadius * 1.5, 512)) {
        ds.originX = Math.round(p.x)
        ds.originZ = Math.round(p.z)
        ds.startedAt = Date.now()
        ds.targetNotified = false
        progressCache.sig = ''
        scanStore.trailsByDim[dim] = [[ds.originX, ds.originZ]]
        resetMinimapCache()
      }
    }

    ds.ringPts = null
    ds.routeMode = 'ring'
    ds.ringC = 0
    ds.confirmedFullR = 0
    ds.wpIdx = 0
    ds.adaptiveBps = m.s.waitForChunks ? Math.min(m.s.speed, INITIAL_PROBE_SPEED_BPS) : m.s.speed
    ds.waitState = null
    ds.catchupState = null
    ds.backtrackDwell = null
    store.scannerState.active = true
    store.scannerState.dim = dim
    store.scannerState.originX = ds.originX
    store.scannerState.originZ = ds.originZ
    scanStore.trailsByDim[dim] ??= [[ds.originX, ds.originZ]]
    syncOriginSettingDisplay(dim)
    save()

    tickCount = 0
    activeGoal = null
    activeWaitState = null
    activePilotStatus = 'cruising'
    activeEffectiveBps = ds.adaptiveBps
    serverSpeedCapBps = MAX_ALLOWED_SPEED_BPS
    setbackHoldTicks = 0
    lastSetbackAtMs = 0
    waitingBorderTicks = 0
    unloadedUnderfootTicks = 0
    lastSafeLoadedPos = getWorldColumn(bot.world, Math.floor(p.x / 16), Math.floor(p.z / 16))
      ? { dim, x: p.x, y: p.y, z: p.z }
      : null
    chunkTimeoutCounts.clear()
    unreachableChunks.clear()
    lastCleanRampMs = performance.now()
    if (m.s.flySpiral && bot.entity.velocity) bot.entity.velocity.set(0, 0, 0)

    isBaselineSweep = true
    sweepLoadedChunks(bot)
    drainPendingChunkQueue(bot, 14.0)
    isBaselineSweep = false
    resetRateTracker()

    scanEntities(bot)
    syncRenderPauseState()
    refreshMinimapNow(true)
  },
  onDisable: () => {
    stopBackgroundHeartbeat()
    store.scannerState.active = false
    activeGoal = null
    activeWaitState = null
    setbackHoldTicks = 0
    setRenderPaused(false)
    hideMinimap()
    syncOriginSettingDisplay()
    save()
    const e = state.bot?.entity
    if (e?.velocity) e.velocity.set(0, 0, 0)
    scheduleFlush(true)
  },
  onDetach: () => {
    stopBackgroundHeartbeat()
    unhookRawPacketHook()
    activeGoal = null
    activeWaitState = null
    setbackHoldTicks = 0
    setRenderPaused(false)
    hideMinimap()
    scheduleFlush(true)
  },
  botEvents: {
    chunkColumnLoad: (_m, point) => {
      if (point) queueChunkForScrape(Math.floor(point.x) >> 4, Math.floor(point.z) >> 4, null, true)
    },
    chunkColumnUnload: (m, point) => {
      if (!point) return
      const cx = Math.floor(point.x) >> 4, cz = Math.floor(point.z) >> 4
      const dim = getCurrentDimension()
      if (state.bot?.world) {
        const col = getWorldColumn(state.bot.world, cx, cz)
        if (col && isColumnNeedingScrape(dim, cx, cz, col)) {
          const ck = makeChunkKey(dim, cx, cz)
          scrapeSingleChunk(state.bot, { dim, cx, cz, ck, tries: 0, emptyChecks: 10, lastEmptyCheckMs: 0 }, m.s, true)
          pendingChunkMap.delete(ck)
        }
      }
      scanStore.evictChunkDedupe(dim, cx, cz)
    },
    forcedMove: (m) => {
      if (!m.s.flySpiral) return
      handleServerSetback()
    },
    blockUpdate: (m, _oldB, newB) => {
      handleLiveBlockUpdate(getCurrentDimension(), newB, m.s)
    },
    entitySpawn: (_m, entity) => {
      if (state.bot?.entity) inspectSingleEntity(entity, state.bot.entity, getCurrentDimension(), Date.now())
    },
    respawn: (m) => {
      setTimeout(() => {
        if (!m.enabled || !state.bot?.entity?.position) return
        measureLiveWorldLoadRadius(state.bot, null)
        const dim = getCurrentDimension()
        const ds = ensureDimState(dim, state.bot.entity.position, m.s.cruiseY, m.s.spacing)
        ds.ringPts = null
        ds.routeMode = 'ring'
        ds.ringC = 0
        ds.confirmedFullR = 0
        ds.wpIdx = 0
        ds.adaptiveBps = Math.min(m.s.speed, serverSpeedCapBps, INITIAL_PROBE_SPEED_BPS)
        store.scannerState.dim = dim
        store.scannerState.originX = ds.originX
        store.scannerState.originZ = ds.originZ
        scanStore.trailsByDim[dim] ??= [[ds.originX, ds.originZ]]
        progressCache.sig = ''
        setbackHoldTicks = 0
        chunkTimeoutCounts.clear()
        unreachableChunks.clear()
        resetMinimapCache()
        syncOriginSettingDisplay(dim)

        isBaselineSweep = true
        sweepLoadedChunks(state.bot)
        drainPendingChunkQueue(state.bot, 12.0)
        isBaselineSweep = false
        resetRateTracker()

        scanEntities(state.bot)
        refreshMinimapNow(true)
        m.refresh()
      }, 450)
    },
    physicsTick: (m) => {
      stepScannerPhysicsTick(m, false)
    },
  },
  onFrame: (m) => {
    const bot = state.bot
    if (!bot?.world) return

    const budget = (m.s.pauseRender || (typeof document !== 'undefined' && document.hidden)) ? 10.0 : 4.0
    const scrapedAny = drainPendingChunkQueue(bot, budget)
    if (scrapedAny && state.guiOpen) m.refresh()

    refreshMinimapNow(false)
  },
  onPacketOut: (m, name, params) => {
    if (!m.s.flySpiral || state.inServerPositionEcho || setbackHoldTicks > 0 || !params || !MOVE_RE.test(name)) return
    if ('onGround' in params) params.onGround = true
    if ('flags' in params) params.flags = (params.flags | 0) | 1
  },
})

export default worldScanner
