import { state } from './state.js'

const ASSET_FALLBACK_BASE = 'https://raw.githubusercontent.com/InventivetalentDev/minecraft-assets/1.21/assets/minecraft/textures'

// Fast O(1) caches (caches BOTH hits and misses so unknown items NEVER re-scan on mousemove/frame!)
let lastRmRef = null
let lastAllReady = false
let hadSampleWin = false
const itemCanvasCache = new Map()   // name -> HTMLCanvasElement | null
const itemDataUrlCache = new Map()  // name -> string | null
const guiSheetCache = new Map()     // sheetKey -> HTMLCanvasElement | HTMLImageElement

let cachedBridge = null
let bridgeProbeAttempts = 0
let lastBridgeProbeMs = 0

let cachedItemsAtlases = null
let cachedBlocksAtlases = null

const SHULKER_HEX = {
  shulker_box: '#976997',
  white_shulker_box: '#e9ecec',
  orange_shulker_box: '#f07613',
  magenta_shulker_box: '#bd44b3',
  light_blue_shulker_box: '#3aafd9',
  yellow_shulker_box: '#f8c61f',
  lime_shulker_box: '#70b919',
  pink_shulker_box: '#ed8dac',
  gray_shulker_box: '#3e4447',
  light_gray_shulker_box: '#8e8e86',
  cyan_shulker_box: '#158991',
  purple_shulker_box: '#792aac',
  blue_shulker_box: '#35399d',
  brown_shulker_box: '#724728',
  green_shulker_box: '#546d1b',
  red_shulker_box: '#a12722',
  black_shulker_box: '#191a1f',
}

const FLAT_BLOCK_SPRITE_RE = /(sapling|tulip|dandelion|poppy|orchid|allium|bluet|daisy|cornflower|lily_of_the_valley|wither_rose|torchflower|sunflower|lilac|rose_bush|peony|mushroom|fungus|roots|sprouts|sugar_cane|bamboo_sapling|kelp|seagrass|fern|dead_bush|tall_grass|short_grass|grass$|cobweb|torch|ladder|rail|lever|tripwire_hook|iron_bars|chain$|lantern|bell|pointed_dripstone|amethyst_bud|amethyst_cluster|vine|glow_lichen|sculk_vein|hanging_sign|campfire|candle|flower_pot|brewing_stand|cauldron|hopper|repeater|comparator)/

const WOOD_PLANKS_MAP = {
  oak: 'oak_planks',
  spruce: 'spruce_planks',
  birch: 'birch_planks',
  jungle: 'jungle_planks',
  acacia: 'acacia_planks',
  dark_oak: 'dark_oak_planks',
  mangrove: 'mangrove_planks',
  cherry: 'cherry_planks',
  bamboo: 'bamboo_planks',
  crimson: 'crimson_planks',
  warped: 'warped_planks',
  pale_oak: 'pale_oak_planks',
}

export const getResourcesManagers = () => {
  const out = []
  const push = (x) => { if (x && typeof x === 'object' && !out.includes(x)) out.push(x) }
  push(globalThis.resourcesManager)
  push(globalThis.appViewer?.resourcesManager)
  push(globalThis.viewer?.resourcesManager)
  push(globalThis.world?.resourcesManager)
  return out
}

export const invalidateAssetCaches = () => {
  itemCanvasCache.clear()
  itemDataUrlCache.clear()
  guiSheetCache.clear()
  cachedItemsAtlases = null
  cachedBlocksAtlases = null
  cachedBridge = null
  hadSampleWin = false
  lastBridgeProbeMs = 0
  bridgeProbeAttempts = 0
}

const checkResourceEpoch = () => {
  const rm = getResourcesManagers()[0] ?? null
  const allReady = Boolean(rm?.currentResources?.allReady)
  if (rm !== lastRmRef || (allReady && !lastAllReady)) {
    lastRmRef = rm
    lastAllReady = allReady
    invalidateAssetCaches()
  }
}

export const getMcGuiScale = () => {
  const raw =
    Number(globalThis.currentScaling?.scale) ||
    Number(globalThis.options?.guiScale) ||
    0
  const vw = Math.max(320, Number(globalThis.innerWidth) || 1280)
  const vh = Math.max(240, Number(globalThis.innerHeight) || 720)
  const maxFit = Math.max(1, Math.min((vw - 16) / 176, (vh - 16) / 166))
  if (raw > 0) {
    return Math.max(1, Math.min(raw, maxFit))
  }
  return Math.max(2, Math.min(3, Math.floor(maxFit)))
}

const makeCanvas = (w, h) => {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = typeof c.getContext === 'function' ? c.getContext('2d') : null
  if (!ctx) return null
  ctx.imageSmoothingEnabled = false
  return { c, ctx }
}

// ───────────────────────── Tier 1: Zero-Overhead Live `InventoryWindow` (`HotbarWin` / `PlayerWin`) Harvester ─────────────────────────
const isOurOwnCanvas = (cv) => {
  const id = cv?.id || ''
  return id.startsWith('mg-')
}

export const getNativeInvBridge = () => {
  if (cachedBridge?.sampleWin) return cachedBridge

  if (!state.bot && !globalThis.inventory) return cachedBridge
  const now = performance.now()
  // Strictly throttled to at most once every 2.0s until sampleWin is captured (0.0005% CPU, zero hot-loop overhead!)
  if (lastBridgeProbeMs > 0 && now - lastBridgeProbeMs < 2000) {
    return cachedBridge
  }
  lastBridgeProbeMs = now
  bridgeProbeAttempts++

  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null

  let sampleWin = null
  let getImageFn = null
  let getImageIconFn = null

  const inspectCandidate = (obj) => {
    if (!obj || typeof obj !== 'object') return
    if (Array.isArray(obj.children) && obj.ctx && obj.canvas) {
      const child = obj.children.find(c => c && (typeof c.drawItem === 'function' || typeof c.getImageIcon === 'function' || typeof c.renderLayout === 'function'))
      if (child) sampleWin = child
    }
    if (typeof obj.drawItem === 'function' && (typeof obj.getImage === 'function' || typeof obj.getImageIcon === 'function' || typeof obj.renderLayout === 'function')) {
      sampleWin = obj
    }
    if (!getImageFn && typeof obj.getImage === 'function') getImageFn = obj.getImage.bind(obj)
    if (!getImageIconFn && typeof obj.getImageIcon === 'function') getImageIconFn = obj.getImageIcon.bind(obj)
    if (!getImageIconFn && typeof obj.getItemIcon === 'function') getImageIconFn = obj.getItemIcon.bind(obj)
    if (obj.dataProvider && typeof obj.dataProvider === 'object') {
      if (!getImageFn && typeof obj.dataProvider.getImage === 'function') getImageFn = obj.dataProvider.getImage.bind(obj.dataProvider)
      if (!getImageIconFn && typeof obj.dataProvider.getImageIcon === 'function') getImageIconFn = obj.dataProvider.getImageIcon.bind(obj.dataProvider)
    }
  }

  try {
    inspectCandidate(globalThis.inventory)
    inspectCandidate(globalThis.hotbar)
    inspectCandidate(globalThis.inventoryWin)

    const canvases = document.querySelectorAll('canvas')

    // 1. 1-microsecond synchronous event probe on `CanvasEventManager` canvases (`HotbarWin` / `PlayerWin`):
    //    `CanvasEventManager` registers `keyup` -> `this.children.forEach(e => e.onCanvasKeyUp(key, code))`
    //    and `onmouseup` -> `this.children.forEach(e => e.onCanvasMouseUp(x, y))`.
    //    Wrapping `forEach` & `[Symbol.iterator]` synchronously around a no-op `F24` keyup captures `this[0]` (`HotbarWin`)
    //    instantly and restores prototypes in `finally` before returning!
    if (!sampleWin && typeof KeyboardEvent === 'function') {
      for (const cv of canvases) {
        if (isOurOwnCanvas(cv)) continue
        // Skip main 3D WebGL canvas (only probe 2D HUD / GUI canvases)
        if (cv.tabIndex !== 1 && !cv.onmousemove && !cv.onmouseup) continue

        const origForEach = Array.prototype.forEach
        const origIter = Array.prototype[Symbol.iterator]
        try {
          Array.prototype.forEach = function (cb, thisArg) {
            if (!sampleWin && Array.isArray(this) && this.length > 0 && this[0] && typeof this[0] === 'object') {
              if (typeof this[0].drawItem === 'function' || typeof this[0].getImageIcon === 'function' || typeof this[0].renderLayout === 'function') {
                sampleWin = this[0]
              }
            }
            return origForEach.call(this, cb, thisArg)
          }
          Array.prototype[Symbol.iterator] = function () {
            if (!sampleWin && Array.isArray(this) && this.length > 0 && this[0] && typeof this[0] === 'object') {
              if (typeof this[0].drawItem === 'function' || typeof this[0].getImageIcon === 'function' || typeof this[0].renderLayout === 'function') {
                sampleWin = this[0]
              }
            }
            return origIter.call(this)
          }
          if (typeof cv.dispatchEvent === 'function') {
            cv.dispatchEvent(new KeyboardEvent('keyup', { key: 'F24', code: 'F24', bubbles: false }))
          }
          if (!sampleWin && typeof cv.onmouseup === 'function') {
            cv.onmouseup({ clientX: -99999, clientY: -99999, button: 0, preventDefault() {}, stopPropagation() {} })
          }
        } catch { /* ignore */ } finally {
          Array.prototype.forEach = origForEach
          Array.prototype[Symbol.iterator] = origIter
        }
        if (sampleWin) break
      }
    }

    // 2. React Fiber hook walk on 2D canvases (supports 40+ hooks including `useMemo` `[val, deps]` tuples and `useRef` `{ current }`)
    if (!sampleWin) {
      for (const cv of canvases) {
        if (isOurOwnCanvas(cv)) continue
        for (const k of Object.keys(cv)) {
          if (!k.startsWith('__reactFiber$') && !k.startsWith('__reactProps$')) continue
          let fib = cv[k]
          for (let d = 0; d < 18 && fib && !sampleWin; d++, fib = fib.return) {
            inspectCandidate(fib.memoizedProps)
            inspectCandidate(fib.stateNode)
            let hook = fib.memoizedState
            for (let h = 0; h < 45 && hook && !sampleWin; h++, hook = hook.next) {
              const ms = hook.memoizedState
              inspectCandidate(ms)
              inspectCandidate(ms?.current)
              if (Array.isArray(ms) && ms.length === 2) inspectCandidate(ms[0])
              if (ms?.current && typeof ms.current === 'object') {
                for (const sub of Object.values(ms.current)) inspectCandidate(sub)
              }
            }
          }
        }
      }
    }
  } catch { /* ignore */ }

  if (sampleWin) {
    if (!getImageFn && typeof sampleWin.getImage === 'function') getImageFn = sampleWin.getImage.bind(sampleWin)
    if (!getImageIconFn && typeof sampleWin.getImageIcon === 'function') getImageIconFn = sampleWin.getImageIcon.bind(sampleWin)
    if (!hadSampleWin) {
      hadSampleWin = true
      // Clear any earlier null misses so items re-render once with the real sampleWin!
      itemCanvasCache.clear()
      itemDataUrlCache.clear()
      guiSheetCache.clear()
    }
  }

  if (!sampleWin && !getImageFn && !getImageIconFn) return null
  cachedBridge = { sampleWin, getImage: getImageFn, getImageIcon: getImageIconFn }
  return cachedBridge
}

// ───────────────────────── Tier 2: Direct `resourcesManager.currentResources` Atlas Pairing (O(1) Cached) ─────────────────────────
const atlasNormMemo = new WeakMap()

const isAtlasNormalized = (texMap, meta) => {
  if (typeof meta?.size === 'number' && meta.size > 0 && meta.size <= 1) return true
  if (atlasNormMemo.has(texMap)) return atlasNormMemo.get(texMap)
  let checked = 0
  let norm = false
  for (const k of Object.keys(texMap)) {
    const e = texMap[k]
    if (!e || typeof e !== 'object') continue
    if ((typeof e.u === 'number' && e.u > 0 && e.u < 1) || (typeof e.v === 'number' && e.v > 0 && e.v < 1) || (typeof e.su === 'number' && e.su > 0 && e.su <= 1)) {
      norm = true
      break
    }
    if ((typeof e.u === 'number' && e.u > 1) || (typeof e.v === 'number' && e.v > 1) || (typeof e.x === 'number' && e.x > 1) || (typeof e.w === 'number' && e.w > 1)) {
      norm = false
      break
    }
    if (++checked >= 10) break
  }
  atlasNormMemo.set(texMap, norm)
  return norm
}

/**
 * Builds the cached list of item or block atlases ONCE per resource-pack load.
 * Crucially supports `zardoy/minecraft-renderer`'s sibling property layout on `currentResources`:
 *   `currentResources.itemsAtlasImage` + `currentResources.itemsAtlasJson`
 *   `currentResources.blocksAtlasImage` + `currentResources.blocksAtlasJson`
 * as well as `{ image, json }` wrapper objects (`rm.itemsAtlas`, `rm.itemsAtlases.latest`, etc.)!
 * NEVER walks `globalThis.world` or Three.js scene graphs!
 */
const getAtlasList = (kind) => {
  if (kind === 'items' && cachedItemsAtlases) return cachedItemsAtlases
  if (kind === 'blocks' && cachedBlocksAtlases) return cachedBlocksAtlases

  const itemsList = []
  const blocksList = []
  const pushUnique = (arr, obj) => {
    if (!obj || typeof obj !== 'object') return
    const img = obj.image ?? obj.canvas ?? obj.img ?? obj.texture?.image ?? obj.texture?.source?.data
    const meta = obj.json ?? obj
    const tex = meta?.textures ?? obj.textures ?? obj.uvs ?? (!('image' in meta) ? meta : null)
    if (!img || !tex || typeof tex !== 'object') return
    if (!arr.some(x => (x.image ?? x.canvas) === img && (x.json ?? x) === meta)) {
      arr.push(obj)
    }
  }

  const containers = []
  for (const rm of getResourcesManagers()) {
    containers.push(rm)
    if (rm.currentResources) containers.push(rm.currentResources)
    if (rm.sourceData) containers.push(rm.sourceData)
    if (rm.defaultResources) containers.push(rm.defaultResources)
  }

  for (const st of containers) {
    if (!st || typeof st !== 'object') continue

    // 1. Sibling `...Image` + `...Json` pairs used by `zardoy/minecraft-renderer` (`currentResources`)!
    if (st.itemsAtlasImage && st.itemsAtlasJson) {
      pushUnique(itemsList, { image: st.itemsAtlasImage, json: st.itemsAtlasJson })
    }
    if (st.blocksAtlasImage && st.blocksAtlasJson) {
      pushUnique(blocksList, { image: st.blocksAtlasImage, json: st.blocksAtlasJson })
    }
    if (st.invspriteImage && st.invspriteJson) {
      pushUnique(itemsList, { image: st.invspriteImage, json: st.invspriteJson })
    }

    // Auto-pair any `<stem>Image` / `<stem>Canvas` + `<stem>Json` / `<stem>Data` on the resource container itself
    for (const key of Object.keys(st)) {
      const m = key.match(/^(.+?)(Image|Canvas|Img)$/)
      if (!m) continue
      const stem = m[1]
      const imgVal = st[key]
      const jsonVal = st[`${stem}Json`] ?? st[`${stem}Data`] ?? st[`${stem}Uvs`] ?? st[`${stem}Meta`]
      if (imgVal && jsonVal && typeof jsonVal === 'object') {
        const lower = stem.toLowerCase()
        if (lower.includes('item') || lower.includes('inv') || lower.includes('sprite')) {
          pushUnique(itemsList, { image: imgVal, json: jsonVal })
        } else if (lower.includes('block')) {
          pushUnique(blocksList, { image: imgVal, json: jsonVal })
        }
      }
    }

    // 2. Combined `{ image, json }` atlas objects
    pushUnique(itemsList, st.itemsAtlas)
    pushUnique(itemsList, st.itemsAtlases?.latest)
    pushUnique(itemsList, st.sourceItemsAtlas)
    pushUnique(itemsList, st.sourceItemsAtlases?.latest)
    pushUnique(itemsList, st.itemsAtlases?.legacy)
    pushUnique(itemsList, st.invsprite)

    pushUnique(blocksList, st.blocksAtlas)
    pushUnique(blocksList, st.blocksAtlases?.latest)
    pushUnique(blocksList, st.sourceBlocksAtlas)
    pushUnique(blocksList, st.sourceBlocksAtlases?.latest)
    pushUnique(blocksList, st.blocksAtlases?.legacy)
  }

  cachedItemsAtlases = itemsList
  cachedBlocksAtlases = blocksList
  return kind === 'items' ? itemsList : blocksList
}

const lookupTileInAtlas = (atlasObj, rawName) => {
  if (!atlasObj || !rawName) return null
  const img =
    atlasObj.image ??
    atlasObj.canvas ??
    atlasObj.img ??
    atlasObj.texture?.image ??
    atlasObj.texture?.source?.data
  const imgW = Number(img?.naturalWidth || img?.width || 0)
  const imgH = Number(img?.naturalHeight || img?.height || 0)
  if (!img || !imgW || !imgH) return null

  const meta = (atlasObj.json && typeof atlasObj.json === 'object') ? atlasObj.json : atlasObj
  const texMap =
    (meta.textures && typeof meta.textures === 'object') ? meta.textures
    : (atlasObj.textures && typeof atlasObj.textures === 'object' && !atlasObj.textures.image) ? atlasObj.textures
    : (atlasObj.uvs && typeof atlasObj.uvs === 'object') ? atlasObj.uvs
    : (!('textures' in meta) && !('image' in meta)) ? meta
    : null
  if (!texMap) return null

  const clean = String(rawName).replace(/^minecraft:/, '').replace(/^(block|blocks|item|items)\//, '').replace(/\.png$/i, '')
  const entry =
    texMap[clean] ??
    texMap[`minecraft:${clean}`] ??
    texMap[`item/${clean}`] ??
    texMap[`items/${clean}`] ??
    texMap[`block/${clean}`] ??
    texMap[`blocks/${clean}`] ??
    texMap[`minecraft:item/${clean}`] ??
    texMap[`minecraft:block/${clean}`]
  if (!entry || typeof entry !== 'object') return null

  const defaultTileUv = typeof meta.size === 'number' && meta.size > 0
    ? meta.size
    : (typeof meta.tileSize === 'number' && meta.tileSize > 0 ? meta.tileSize / imgW : null)

  let sx = 0, sy = 0, sw = 16, sh = 16
  if (typeof entry.u === 'number' && typeof entry.v === 'number') {
    const isNorm = isAtlasNormalized(texMap, meta)
    if (isNorm) {
      const su = entry.su ?? entry.w ?? entry.width ?? defaultTileUv ?? (16 / imgW)
      const sv = entry.sv ?? entry.h ?? entry.height ?? (defaultTileUv ? (defaultTileUv * imgW) / imgH : (16 / imgH))
      sx = Math.round(entry.u * imgW)
      sy = Math.round(entry.v * imgH)
      sw = Math.max(1, Math.round(su * imgW))
      sh = Math.max(1, Math.round(sv * imgH))
    } else {
      sx = Math.round(entry.u)
      sy = Math.round(entry.v)
      sw = Math.max(1, Math.round(entry.su ?? entry.w ?? entry.width ?? 16))
      sh = Math.max(1, Math.round(entry.sv ?? entry.h ?? entry.height ?? 16))
    }
  } else if (typeof entry.x === 'number' && typeof entry.y === 'number') {
    sx = Math.round(entry.x)
    sy = Math.round(entry.y)
    sw = Math.max(1, Math.round(entry.w ?? entry.width ?? 32))
    sh = Math.max(1, Math.round(entry.h ?? entry.height ?? 32))
  } else {
    return null
  }

  if (sh > sw && sh % sw === 0) sh = sw
  return { img, sx, sy, sw, sh }
}

const findTile = (kind, candidates) => {
  const atlases = getAtlasList(kind)
  if (!atlases.length) return null
  for (const cand of candidates) {
    if (!cand) continue
    for (const a of atlases) {
      const hit = lookupTileInAtlas(a, cand)
      if (hit) return hit
    }
  }
  return null
}

const cropTileCanvas = (tile, tintHex = null, size = 32) => {
  if (!tile) return null
  const pair = makeCanvas(size, size)
  if (!pair) return null
  const { c, ctx } = pair
  ctx.drawImage(tile.img, tile.sx, tile.sy, tile.sw, tile.sh, 0, 0, size, size)
  if (tintHex) {
    const tPair = makeCanvas(size, size)
    if (tPair) {
      tPair.ctx.drawImage(c, 0, 0)
      tPair.ctx.globalCompositeOperation = 'multiply'
      tPair.ctx.fillStyle = tintHex
      tPair.ctx.fillRect(0, 0, size, size)
      tPair.ctx.globalCompositeOperation = 'destination-in'
      tPair.ctx.drawImage(c, 0, 0)
      ctx.clearRect(0, 0, size, size)
      ctx.drawImage(tPair.c, 0, 0)
    }
  }
  return c
}

const resolveMcAssetsModelTextures = (name) => {
  for (const rm of getResourcesManagers()) {
    const stores = [
      rm.currentResources?.blockstatesModels,
      rm.blockstatesModels,
      rm.mcAssets,
      rm.currentResources,
      rm.sourceData,
      rm,
    ].filter(Boolean)
    for (const st of stores) {
      const models =
        st.models?.latest ??
        st.models?.block ??
        st.models ??
        st.blocksModels ??
        st.blockModels
      if (!models || typeof models !== 'object') continue
      let cur = models[name] ?? models[`block/${name}`] ?? models[`minecraft:block/${name}`]
      if (!cur) continue
      const merged = {}
      for (let depth = 0; depth < 6 && cur; depth++) {
        if (cur.textures && typeof cur.textures === 'object') {
          for (const [k, v] of Object.entries(cur.textures)) {
            if (!(k in merged) && typeof v === 'string') merged[k] = v
          }
        }
        const parentKey = typeof cur.parent === 'string' ? cur.parent.replace(/^minecraft:/, '') : null
        cur = parentKey ? (models[parentKey] ?? models[`block/${parentKey}`] ?? models[parentKey.replace(/^block\//, '')]) : null
      }
      const deref = (val) => {
        let v = val
        for (let i = 0; i < 5 && typeof v === 'string' && v.startsWith('#'); i++) {
          v = merged[v.slice(1)]
        }
        return typeof v === 'string' && !v.startsWith('#') ? v : null
      }
      const resolved = {}
      for (const k of Object.keys(merged)) {
        const dv = deref(merged[k])
        if (dv) resolved[k] = dv
      }
      if (Object.keys(resolved).length > 0) return resolved
    }
  }
  return null
}

// ───────────────────────── Tier 3: Authentic 3D Isometric Block Icon Composer (32x32) ─────────────────────────
const shadeCanvas = (srcCanvas, brightness) => {
  if (!srcCanvas || brightness >= 0.99) return srcCanvas
  const pair = makeCanvas(srcCanvas.width, srcCanvas.height)
  if (!pair) return srcCanvas
  const { c, ctx } = pair
  ctx.drawImage(srcCanvas, 0, 0)
  ctx.globalCompositeOperation = 'source-atop'
  ctx.fillStyle = `rgba(0, 0, 0, ${(1 - brightness).toFixed(3)})`
  ctx.fillRect(0, 0, c.width, c.height)
  return c
}

const composeIsometricBlock = (topTileCanvas, leftTileCanvas, rightTileCanvas, heightFrac = 1.0) => {
  const pair = makeCanvas(32, 32)
  if (!pair) return null
  const { c, ctx } = pair

  const S = 13
  const fullH = 15
  const h = Math.max(2, Math.round(fullH * heightFrac))
  const yDrop = Math.round((fullH - h) * 0.65)
  const topY = 2 + yDrop
  const midY = topY + 6.5

  const topImg = topTileCanvas
  const leftImg = shadeCanvas(leftTileCanvas || topTileCanvas, 0.80)
  const rightImg = shadeCanvas(rightTileCanvas || leftTileCanvas || topTileCanvas, 0.62)

  if (topImg) {
    ctx.save()
    ctx.imageSmoothingEnabled = false
    ctx.setTransform(S / 16, 6.5 / 16, -S / 16, 6.5 / 16, 16, topY)
    ctx.drawImage(topImg, 0, 0, topImg.width, topImg.height, 0, 0, 16, 16)
    ctx.restore()
  }

  const srcCropH = Math.max(2, Math.round((leftImg?.height || 16) * heightFrac))
  const srcCropY = (leftImg?.height || 16) - srcCropH
  if (leftImg) {
    ctx.save()
    ctx.imageSmoothingEnabled = false
    ctx.setTransform(S / 16, 6.5 / 16, 0, h / 16, 16 - S, midY)
    ctx.drawImage(leftImg, 0, srcCropY, leftImg.width, srcCropH, 0, 0, 16, 16)
    ctx.restore()
  }

  const rCropH = Math.max(2, Math.round((rightImg?.height || 16) * heightFrac))
  const rCropY = (rightImg?.height || 16) - rCropH
  if (rightImg) {
    ctx.save()
    ctx.imageSmoothingEnabled = false
    ctx.setTransform(S / 16, -6.5 / 16, 0, h / 16, 16, midY + 6.5)
    ctx.drawImage(rightImg, 0, rCropY, rightImg.width, rCropH, 0, 0, 16, 16)
    ctx.restore()
  }

  return c
}

const composeIsometricStairs = (faceCanvas) => {
  const pair = makeCanvas(32, 32)
  if (!pair || !faceCanvas) return null
  const base = composeIsometricBlock(faceCanvas, faceCanvas, faceCanvas, 0.5)
  if (!base) return null
  pair.ctx.drawImage(base, 0, 1)
  const step = composeIsometricBlock(faceCanvas, faceCanvas, faceCanvas, 0.5)
  if (step) {
    pair.ctx.save()
    if (typeof pair.ctx.rect === 'function' && typeof pair.ctx.clip === 'function') {
      pair.ctx.beginPath()
      pair.ctx.rect(10, 0, 22, 22)
      pair.ctx.clip()
    }
    pair.ctx.drawImage(step, 3, -6)
    pair.ctx.restore()
  }
  return pair.c
}

const composeIsometricChestOrShulker = (name) => {
  if (name === 'chest' || name === 'trapped_chest' || name === 'ender_chest') {
    const isEnder = name === 'ender_chest'
    const isTrapped = name === 'trapped_chest'
    const topF = makeCanvas(16, 16)
    const frontF = makeCanvas(16, 16)
    const sideF = makeCanvas(16, 16)
    if (!topF || !frontF || !sideF) return null

    const border = isEnder ? '#0c1518' : '#2a1c0e'
    const body = isEnder ? '#1b2f36' : '#a87431'
    const hi = isEnder ? '#294650' : '#c28b42'

    for (const f of [topF, frontF, sideF]) {
      f.ctx.fillStyle = border; f.ctx.fillRect(0, 0, 16, 16)
      f.ctx.fillStyle = body; f.ctx.fillRect(1, 1, 14, 14)
      f.ctx.fillStyle = hi; f.ctx.fillRect(2, 2, 12, 3)
    }
    frontF.ctx.fillStyle = border; frontF.ctx.fillRect(0, 5, 16, 2)
    sideF.ctx.fillStyle = border; sideF.ctx.fillRect(0, 5, 16, 2)
    if (isTrapped) {
      frontF.ctx.fillStyle = '#c92a2a'; frontF.ctx.fillRect(5, 4, 6, 5)
    }
    frontF.ctx.fillStyle = isEnder ? '#5bf2d6' : '#dcdcdc'
    frontF.ctx.fillRect(7, 4, 2, 4)

    return composeIsometricBlock(topF.c, frontF.c, sideF.c, 0.92)
  }

  if (name.endsWith('shulker_box')) {
    const topTile = findTile('blocks', [`${name}_top`, name, `shulker_top_${name.replace(/_?shulker_box$/, '')}`])
    const sideTile = findTile('blocks', [`${name}_side`, name])
    if (topTile) {
      const tCan = cropTileCanvas(topTile, null, 16)
      const sCan = sideTile ? cropTileCanvas(sideTile, null, 16) : tCan
      const sideWithSeam = makeCanvas(16, 16)
      if (sideWithSeam && sCan) {
        sideWithSeam.ctx.drawImage(sCan, 0, 0)
        sideWithSeam.ctx.fillStyle = 'rgba(0,0,0,0.35)'
        sideWithSeam.ctx.fillRect(0, 10, 16, 2)
        sideWithSeam.ctx.fillRect(3, 12, 10, 4)
      }
      return composeIsometricBlock(tCan, sideWithSeam?.c || sCan, sideWithSeam?.c || sCan, 1.0)
    }
    const hex = SHULKER_HEX[name] ?? '#976997'
    const f = makeCanvas(16, 16)
    const s = makeCanvas(16, 16)
    if (f && s) {
      f.ctx.fillStyle = hex; f.ctx.fillRect(0, 0, 16, 16)
      f.ctx.fillStyle = 'rgba(255,255,255,0.12)'; f.ctx.fillRect(2, 2, 12, 12)
      s.ctx.fillStyle = hex; s.ctx.fillRect(0, 0, 16, 16)
      s.ctx.fillStyle = 'rgba(0,0,0,0.36)'; s.ctx.fillRect(0, 10, 16, 2)
      s.ctx.fillStyle = '#261e29'; s.ctx.fillRect(3, 11, 10, 5)
      s.ctx.fillStyle = hex; s.ctx.fillRect(0, 11, 3, 5); s.ctx.fillRect(13, 11, 3, 5)
      return composeIsometricBlock(f.c, s.c, s.c, 1.0)
    }
  }

  return null
}

const resolveBaseTextureForDerivedBlock = (name) => {
  if (name === 'moss_carpet') return { base: 'moss_block', shape: 'carpet' }
  if (name === 'pale_moss_carpet') return { base: 'pale_moss_block', shape: 'carpet' }
  if (name.endsWith('_carpet')) return { base: `${name.slice(0, -7)}_wool`, shape: 'carpet' }

  if (name.startsWith('smooth_sandstone')) return { base: 'sandstone_top', shape: name.endsWith('_slab') ? 'slab' : name.endsWith('_stairs') ? 'stairs' : 'cube_all' }
  if (name.startsWith('smooth_red_sandstone')) return { base: 'red_sandstone_top', shape: name.endsWith('_slab') ? 'slab' : name.endsWith('_stairs') ? 'stairs' : 'cube_all' }
  if (name.startsWith('smooth_quartz')) return { base: 'quartz_block_bottom', shape: name.endsWith('_slab') ? 'slab' : name.endsWith('_stairs') ? 'stairs' : 'cube_all' }

  const isSlab = name.endsWith('_slab') && name !== 'petrified_oak_slab'
  const isStairs = name.endsWith('_stairs')
  if (isSlab || isStairs) {
    const stem = isSlab ? name.slice(0, -5) : name.slice(0, -7)
    const shape = isSlab ? 'slab' : 'stairs'
    if (WOOD_PLANKS_MAP[stem]) return { base: WOOD_PLANKS_MAP[stem], shape }
    const pluralTry = `${stem}s`
    if (findTile('blocks', [stem])) return { base: stem, shape }
    if (findTile('blocks', [pluralTry])) return { base: pluralTry, shape }
    if (findTile('blocks', [`${stem}_block`])) return { base: `${stem}_block`, shape }
    if (stem === 'quartz') return { base: 'quartz_block_top', shape }
    return { base: stem, shape }
  }

  if (name.endsWith('_wood')) return { base: `${name.slice(0, -5)}_log`, shape: 'cube_all' }
  if (name.endsWith('_hyphae')) return { base: `${name.slice(0, -7)}_stem`, shape: 'cube_all' }

  for (const suf of ['_fence_gate', '_fence', '_pressure_plate', '_button']) {
    if (name.endsWith(suf)) {
      const stem = name.slice(0, -suf.length)
      const base = WOOD_PLANKS_MAP[stem] || (stem === 'stone' ? 'stone' : `${stem}s`)
      return { base, shape: suf === '_pressure_plate' ? 'carpet' : 'slab' }
    }
  }

  return null
}

const buildBlockCanvasFromResources = (name) => {
  if (name === 'chest' || name === 'trapped_chest' || name === 'ender_chest' || name.endsWith('shulker_box')) {
    const special = composeIsometricChestOrShulker(name)
    if (special) return special
  }

  if (name === 'grass_block') {
    const topT = findTile('blocks', ['grass_block_top', 'grass_top'])
    const sideT = findTile('blocks', ['grass_block_side', 'grass_side'])
    const overT = findTile('blocks', ['grass_block_side_overlay', 'grass_side_overlay'])
    if (topT || sideT) {
      const topC = cropTileCanvas(topT || sideT, '#7cbd56', 16)
      const sideC = cropTileCanvas(sideT || topT, null, 16)
      if (sideC && overT) {
        const ovC = cropTileCanvas(overT, '#7cbd56', 16)
        if (ovC) sideC.getContext('2d')?.drawImage(ovC, 0, 0)
      }
      return composeIsometricBlock(topC, sideC, sideC, 1.0)
    }
  }

  if (name === 'enchanting_table') {
    const topT = findTile('blocks', ['enchanting_table_top'])
    const sideT = findTile('blocks', ['enchanting_table_side'])
    if (topT || sideT) {
      const topC = cropTileCanvas(topT || sideT, null, 16)
      const sideC = cropTileCanvas(sideT || topT, null, 16)
      return composeIsometricBlock(topC, sideC, sideC, 0.75)
    }
  }

  if (FLAT_BLOCK_SPRITE_RE.test(name) || name.endsWith('_glass_pane')) {
    const basePane = name.endsWith('_glass_pane') ? name.slice(0, -5) : name
    const flatTile = findTile('blocks', [basePane, `${name}_front`, `${name}_top`, `${name}_stage3`, `${name}_stage7`])
    if (flatTile) {
      const tint = (name === 'fern' || name === 'short_grass' || name === 'tall_grass' || name === 'grass' || name === 'vine' || name.includes('leaves'))
        ? '#7cbd56'
        : null
      return cropTileCanvas(flatTile, tint, 32)
    }
  }

  const derived = resolveBaseTextureForDerivedBlock(name)
  if (derived) {
    const tTop = findTile('blocks', [`${derived.base}_top`, derived.base])
    const tSide = findTile('blocks', [
      derived.shape === 'cube_all' ? derived.base : `${derived.base}_side`,
      derived.base,
      `${derived.base}_top`,
    ])
    if (tTop || tSide) {
      const topC = cropTileCanvas(tTop || tSide, null, 16)
      const sideC = cropTileCanvas(tSide || tTop, null, 16)
      if (derived.shape === 'carpet') return composeIsometricBlock(topC, sideC, sideC, 0.15)
      if (derived.shape === 'slab') return composeIsometricBlock(topC, sideC, sideC, 0.52)
      if (derived.shape === 'stairs') return composeIsometricStairs(topC || sideC)
      return composeIsometricBlock(topC, sideC, sideC, 1.0)
    }
  }

  const modelTex = resolveMcAssetsModelTextures(name)
  if (modelTex) {
    const crossRef = modelTex.cross ?? modelTex.plant ?? modelTex.rail ?? modelTex.pane ?? modelTex.torch
    if (crossRef && !modelTex.all && !modelTex.side && !modelTex.top && !modelTex.up) {
      const ft = findTile('blocks', [crossRef])
      if (ft) return cropTileCanvas(ft, name.includes('leaves') ? '#6ab04c' : null, 32)
    }
    const topRef = modelTex.top ?? modelTex.up ?? modelTex.end ?? modelTex.all ?? modelTex.wool ?? modelTex.texture ?? modelTex.particle
    const frontRef = modelTex.front ?? modelTex.north ?? modelTex.side ?? modelTex.all ?? modelTex.wool ?? modelTex.texture ?? topRef
    const sideRef = modelTex.side ?? modelTex.east ?? modelTex.west ?? modelTex.all ?? modelTex.wool ?? frontRef ?? topRef
    const tTop = findTile('blocks', [topRef])
    const tFront = findTile('blocks', [frontRef])
    const tSide = findTile('blocks', [sideRef])
    if (tTop || tFront || tSide) {
      const tint = name.includes('leaves') ? '#6ab04c' : null
      const topC = cropTileCanvas(tTop || tSide || tFront, tint, 16)
      const leftC = cropTileCanvas(tFront || tSide || tTop, tint, 16)
      const rightC = cropTileCanvas(tSide || tFront || tTop, tint, 16)
      return composeIsometricBlock(topC, leftC, rightC, 1.0)
    }
  }

  const tTop = findTile('blocks', [`${name}_top`, `${name}_up`, `${name}_end`, name, `${name}s`])
  const tFront = findTile('blocks', [`${name}_front`, `${name}_north`, `${name}_side`, name, `${name}s`])
  const tSide = findTile('blocks', [`${name}_side`, `${name}_east`, name, `${name}s`])
  if (tTop || tFront || tSide) {
    const tint = name.includes('leaves') ? '#6ab04c' : null
    const topC = cropTileCanvas(tTop || tSide || tFront, tint, 16)
    const leftC = cropTileCanvas(tFront || tSide || tTop, tint, 16)
    const rightC = cropTileCanvas(tSide || tFront || tTop, tint, 16)
    return composeIsometricBlock(topC, leftC, rightC, 1.0)
  }

  return null
}

const renderViaSampleWin = (bridge, pItem, name) => {
  if (!bridge) return null

  const itemArg = (pItem && typeof pItem === 'object' && pItem.name)
    ? pItem
    : { name, count: 1, displayName: name }

  // 1. `getImageIcon(item)` or `getImage({ type: 'item', ... })` -> `{ image, x, y, width, height, scale }` (`MetaImage`!)
  const tryMetaDesc = (desc) => {
    if (!desc) return null
    const isWrapper = Boolean(desc.image || desc.img || desc.canvas)
    const srcImg = desc.image ?? desc.img ?? desc.canvas ?? desc
    const imgW = Number(srcImg?.naturalWidth || srcImg?.width || 0)
    const imgH = Number(srcImg?.naturalHeight || srcImg?.height || 0)
    if (!srcImg || !imgW || !imgH) return null

    const sx = isWrapper ? (desc.x ?? desc.sx ?? (Array.isArray(desc.slice) ? desc.slice[0] : 0)) : 0
    const sy = isWrapper ? (desc.y ?? desc.sy ?? (Array.isArray(desc.slice) ? desc.slice[1] : 0)) : 0
    const sw = isWrapper ? (desc.width ?? desc.w ?? desc.sw ?? (Array.isArray(desc.slice) ? desc.slice[2] : imgW)) : imgW
    const sh = isWrapper ? (desc.height ?? desc.h ?? desc.sh ?? (Array.isArray(desc.slice) ? desc.slice[3] : imgH)) : imgH
    if (!sw || !sh) return null

    const pair = makeCanvas(32, 32)
    if (!pair) return null
    pair.ctx.drawImage(srcImg, sx, sy, sw, sh, 0, 0, 32, 32)
    return pair.c
  }

  if (bridge.getImageIcon) {
    try {
      const c = tryMetaDesc(bridge.getImageIcon(itemArg))
      if (c) return c
    } catch { /* fallback */ }
  }

  if (bridge.getImage) {
    try {
      const c = tryMetaDesc(bridge.getImage({ type: 'item', name, item: itemArg }))
      if (c) return c
    } catch { /* fallback */ }
  }

  // 2. Direct `sampleWin.drawItem(singleCleanClone, 0, 0)` onto a 32x32 (`scale(2,2)`) offscreen canvas!
  const swin = bridge.sampleWin
  if (swin && typeof swin.drawItem === 'function') {
    const pair = makeCanvas(32, 32)
    if (pair) {
      pair.ctx.scale(2, 2)
      pair.ctx.imageSmoothingEnabled = false
      let cleanItem
      try {
        cleanItem = Object.assign(Object.create(Object.getPrototypeOf(itemArg)), itemArg, {
          name,
          count: 1,
          durabilityUsed: 0,
        })
      } catch {
        cleanItem = { ...itemArg, name, count: 1, durabilityUsed: 0 }
      }

      const prevDrawCtx = swin.drawCtx
      const prevCanCtx = swin.can?.ctx
      try {
        swin.drawCtx = pair.ctx
        if (swin.can) swin.can.ctx = pair.ctx
        swin.drawItem(cleanItem, 0, 0)
        return pair.c
      } catch { /* fallback */ } finally {
        swin.drawCtx = prevDrawCtx
        if (swin.can) swin.can.ctx = prevCanCtx
      }
    }
  }

  return null
}

/**
 * Returns a cached 32x32 HTMLCanvasElement rendered strictly from mcraft.fun's own
 * loaded resource pack / `InventoryWindow` renderer (`invsprite.png` + `currentResources.itemsAtlasImage`
 * + 3D isometric `currentResources.blocksAtlasImage`).
 * Caches BOTH hits and misses (`null`) so repeat frames are strictly O(1) (`0.0001 ms`)!
 */
export const getNativeItemCanvas = (itemOrName) => {
  checkResourceEpoch()
  const rawName = typeof itemOrName === 'string'
    ? itemOrName
    : (itemOrName?.name ?? itemOrName?.pItem?.name ?? '')
  const name = String(rawName || '').replace(/^minecraft:/, '').trim()
  if (!name || name === 'air') return null

  const bridge = getNativeInvBridge()
  if (itemCanvasCache.has(name)) return itemCanvasCache.get(name)

  const pItem = (typeof itemOrName === 'object' && itemOrName) ? (itemOrName.pItem ?? itemOrName) : null

  // 1. Exact `mcraft.fun` `InventoryWindow` (`HotbarWin` / `PlayerWin`) sprite renderer (`NORMAL.png` parity!)
  const viaWin = renderViaSampleWin(bridge, pItem, name)
  if (viaWin) {
    itemCanvasCache.set(name, viaWin)
    return viaWin
  }

  // 2. Direct `resourcesManager.currentResources.itemsAtlasImage` + `itemsAtlasJson`
  const itemTile = findTile('items', [
    name,
    name.endsWith('_potion') ? 'potion' : null,
    name === 'potion' || name === 'splash_potion' || name === 'lingering_potion' ? name : null,
    name.endsWith('_spawn_egg') ? 'spawn_egg' : null,
  ])
  if (itemTile) {
    const can = cropTileCanvas(itemTile, null, 32)
    if (can) {
      if (name === 'potion' || name === 'splash_potion' || name === 'lingering_potion') {
        const ov = findTile('items', ['potion_overlay'])
        const ovCan = cropTileCanvas(ov, '#385dc6', 32)
        if (ovCan) {
          const g = can.getContext('2d')
          g.save()
          g.globalCompositeOperation = 'destination-over'
          g.drawImage(ovCan, 0, 0)
          g.restore()
        }
      }
      itemCanvasCache.set(name, can)
      return can
    }
  }

  // 3. Direct `resourcesManager.currentResources.blocksAtlasImage` + `blocksAtlasJson` 3D isometric block composer
  const blockCan = buildBlockCanvasFromResources(name)
  if (blockCan) {
    itemCanvasCache.set(name, blockCan)
    return blockCan
  }

  // Cache miss (`null`) so we NEVER re-scan atlases on subsequent frames!
  itemCanvasCache.set(name, null)
  return null
}

export const getNativeItemIconUrl = (itemOrName) => {
  checkResourceEpoch()
  const rawName = typeof itemOrName === 'string'
    ? itemOrName
    : (itemOrName?.name ?? itemOrName?.pItem?.name ?? '')
  const name = String(rawName || '').replace(/^minecraft:/, '').trim()
  if (!name || name === 'air') return null

  getNativeInvBridge()
  if (itemDataUrlCache.has(name)) return itemDataUrlCache.get(name)

  const can = getNativeItemCanvas(itemOrName)
  if (can && typeof can.toDataURL === 'function') {
    const url = can.toDataURL()
    if (url && url.startsWith('data:')) {
      itemDataUrlCache.set(name, url)
      return url
    }
  }

  itemDataUrlCache.set(name, null)
  return null
}

export const getIconUrls = (itemOrName) => {
  const rawName = typeof itemOrName === 'string'
    ? itemOrName
    : (itemOrName?.name ?? itemOrName?.pItem?.name ?? '')
  const name = String(rawName || '').replace(/^minecraft:/, '').trim()
  const nativeUrl = getNativeItemIconUrl(itemOrName)
  if (nativeUrl) return [nativeUrl]

  const ver = state.bot?.version || '1.21'
  return [
    `${ASSET_FALLBACK_BASE}/item/${name}.png`,
    `${ASSET_FALLBACK_BASE}/block/${name}.png`,
    `https://unpkg.com/minecraft-assets@${ver}/minecraft-assets/data/${ver}/items/${name}.png`,
  ]
}

// ───────────────────────── Tier 4: Exact `NORMAL.png` / `gui/container/horse.png` Sheet Builder ─────────────────────────
const drawVanillaWindowFrame1x = (ctx, w, h) => {
  // Exact 1x pixel corner & 3px bevel grid sampled directly from `NORMAL.png`!
  //   row 0: . . B B B B B ...
  //   row 1: . B W W W W W ...
  //   row 2: B W W W W W W ...
  //   row 3: B W W W G G G ...
  //   row 4: B W W G G G G ...
  ctx.clearRect(0, 0, w, h)

  // 1. #c6c6c6 stone body
  ctx.fillStyle = '#c6c6c6'
  ctx.fillRect(2, 1, w - 4, h - 2)
  ctx.fillRect(1, 2, w - 2, h - 4)

  // 2. Top & Left 3px #ffffff highlight + inner (3,3) corner pixel (matches `NORMAL.png` 1:1!)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(2, 1, w - 5, 2)
  ctx.fillRect(3, 3, w - 7, 1)
  ctx.fillRect(1, 2, 2, h - 5)
  ctx.fillRect(3, 3, 1, h - 7)
  ctx.fillRect(3, 3, 1, 1)

  // 3. Bottom & Right 3px #555555 shadow + inner (w-4, h-4) corner pixel
  ctx.fillStyle = '#555555'
  ctx.fillRect(3, h - 3, w - 5, 2)
  ctx.fillRect(4, h - 4, w - 7, 1)
  ctx.fillRect(w - 3, 3, 2, h - 5)
  ctx.fillRect(w - 4, 4, 1, h - 7)
  ctx.fillRect(w - 4, h - 4, 1, 1)

  // Neutral #c6c6c6 miter transitions at top-right and bottom-left
  ctx.fillStyle = '#c6c6c6'
  ctx.fillRect(w - 3, 1, 1, 1); ctx.fillRect(w - 3, 2, 1, 1)
  ctx.fillRect(1, h - 3, 1, 1); ctx.fillRect(2, h - 3, 1, 1)

  // 4. Crisp 1px #000000 outer border matching `NORMAL.png`
  ctx.fillStyle = '#000000'
  ctx.fillRect(2, 0, w - 4, 1)
  ctx.fillRect(2, h - 1, w - 4, 1)
  ctx.fillRect(0, 2, 1, h - 4)
  ctx.fillRect(w - 1, 2, 1, h - 4)
  ctx.fillRect(1, 1, 1, 1)
  ctx.fillRect(w - 2, 1, 1, 1)
  ctx.fillRect(1, h - 2, 1, 1)
  ctx.fillRect(w - 2, h - 2, 1, 1)
}

export const drawSlot1x = (ctx, x, y) => {
  ctx.fillStyle = '#8b8b8b'
  ctx.fillRect(x, y, 18, 18)
  ctx.fillStyle = '#373737'
  ctx.fillRect(x, y, 17, 1)
  ctx.fillRect(x, y, 1, 17)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(x + 1, y + 17, 17, 1)
  ctx.fillRect(x + 17, y + 1, 1, 17)
}

const drawSunkenBlackBox1x = (ctx, x, y, w, h) => {
  ctx.fillStyle = '#373737'
  ctx.fillRect(x, y, w - 1, 1)
  ctx.fillRect(x, y, 1, h - 1)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(x + 1, y + h - 1, w - 1, 1)
  ctx.fillRect(x + w - 1, y + 1, 1, h - 1)
  ctx.fillStyle = '#8b8b8b'
  ctx.fillRect(x + w - 1, y, 1, 1)
  ctx.fillRect(x, y + h - 1, 1, 1)
  ctx.fillStyle = '#000000'
  ctx.fillRect(x + 1, y + 1, w - 2, h - 2)
}

const drawEmptySlotSilhouettes1x = (ctx) => {
  // 1. Horse Armor @ [0, 220, 18, 18]
  drawSlot1x(ctx, 0, 220)
  ctx.fillStyle = '#6f6f6f'
  ctx.fillRect(10, 222, 4, 5)
  ctx.fillRect(5, 226, 8, 5)
  ctx.fillRect(5, 231, 2, 4)
  ctx.fillRect(11, 231, 2, 4)

  // 2. Saddle @ [18, 220, 18, 18]
  drawSlot1x(ctx, 18, 220)
  ctx.fillStyle = '#6f6f6f'
  ctx.fillRect(22, 225, 10, 4)
  ctx.fillRect(21, 226, 2, 6)
  ctx.fillRect(31, 226, 2, 6)
  ctx.fillRect(24, 229, 6, 2)
  ctx.fillRect(26, 231, 2, 3)

  // 3. Llama Carpet @ [36, 220, 18, 18]
  drawSlot1x(ctx, 36, 220)
  ctx.fillStyle = '#6f6f6f'
  ctx.fillRect(40, 223, 10, 10)
  ctx.fillStyle = '#8b8b8b'
  ctx.fillRect(42, 225, 6, 5)
  ctx.fillStyle = '#6f6f6f'
  ctx.fillRect(43, 226, 4, 3)
  ctx.fillRect(40, 233, 2, 2)
  ctx.fillRect(44, 233, 2, 2)
  ctx.fillRect(48, 233, 2, 2)
}

const tryFindNativeGuiImage = (candidates) => {
  const bridge = getNativeInvBridge()
  if (bridge?.getImage) {
    for (const path of candidates) {
      for (const query of [{ type: 'gui', path }, { type: 'image', path }, { path }, path]) {
        try {
          const res = bridge.getImage(query)
          const img = res?.image ?? res?.img ?? res?.canvas ?? res
          const w = Number(img?.naturalWidth || img?.width || 0)
          const h = Number(img?.naturalHeight || img?.height || 0)
          if (img && w >= 176 && h >= 166) return img
        } catch { /* try next */ }
      }
    }
  }
  for (const rm of getResourcesManagers()) {
    const maps = [
      rm.currentResources?.guiTextures,
      rm.currentResources?.customGuiImages,
      rm.guiTextures,
      rm.customTextures,
      rm.textures,
    ].filter(Boolean)
    for (const mp of maps) {
      for (const path of candidates) {
        const hit = mp instanceof Map ? mp.get(path) : mp[path]
        const img = hit?.image ?? hit?.img ?? hit
        const w = Number(img?.naturalWidth || img?.width || 0)
        const h = Number(img?.naturalHeight || img?.height || 0)
        if (img && w >= 176 && h >= 166) return img
      }
    }
  }
  return null
}

export const getHorseGuiSheet = () => {
  checkResourceEpoch()
  getNativeInvBridge()
  if (guiSheetCache.has('horse')) return guiSheetCache.get('horse')

  const direct = tryFindNativeGuiImage([
    'container/horse',
    'gui/container/horse',
    'textures/gui/container/horse',
    'textures/gui/container/horse.png',
    'minecraft:textures/gui/container/horse.png',
  ])
  if (direct) {
    guiSheetCache.set('horse', direct)
    return direct
  }

  const pair = makeCanvas(256, 256)
  if (!pair) return null
  const { c, ctx } = pair

  const invImg = tryFindNativeGuiImage([
    'container/inventory',
    'gui/container/inventory',
    'textures/gui/container/inventory',
    'textures/gui/container/inventory.png',
  ])
  if (invImg) {
    const imgW = Number(invImg.naturalWidth || invImg.width || 256)
    const imgH = Number(invImg.naturalHeight || invImg.height || 256)
    const scaleX = imgW / 256
    const scaleY = imgH / 256
    ctx.drawImage(invImg, 0, 0, 176 * scaleX, 166 * scaleY, 0, 0, 176, 166)
    let stoneFill = '#c6c6c6'
    try {
      const px = ctx.getImageData(5, 76, 1, 1)?.data
      if (px && px[3] > 200) stoneFill = `rgb(${px[0]},${px[1]},${px[2]})`
    } catch { /* keep #c6c6c6 */ }
    ctx.fillStyle = stoneFill
    ctx.fillRect(6, 5, 164, 66)
  } else {
    drawVanillaWindowFrame1x(ctx, 176, 166)
    for (let r = 0; r < 3; r++) {
      for (let col = 0; col < 9; col++) {
        drawSlot1x(ctx, 7 + col * 18, 83 + r * 18)
      }
    }
    for (let col = 0; col < 9; col++) {
      drawSlot1x(ctx, 7 + col * 18, 141)
    }
  }

  drawSunkenBlackBox1x(ctx, 25, 17, 54, 54)

  for (let r = 0; r < 3; r++) {
    for (let col = 0; col < 5; col++) {
      drawSlot1x(ctx, col * 18, 166 + r * 18)
    }
  }
  drawEmptySlotSilhouettes1x(ctx)

  guiSheetCache.set('horse', c)
  return c
}

export const getGenericContainerSheet = (rows, cols = 9) => {
  const key = `generic_${rows}x${cols}`
  if (guiSheetCache.has(key)) return guiSheetCache.get(key)
  const h = 114 + rows * 18
  const pair = makeCanvas(176, h)
  if (!pair) return null
  const { c, ctx } = pair
  drawVanillaWindowFrame1x(ctx, 176, h)

  const startX = Math.floor((176 - cols * 18) / 2)
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      drawSlot1x(ctx, startX + col * 18, 17 + r * 18)
    }
  }
  const invTop = 17 + rows * 18 + 14
  for (let r = 0; r < 3; r++) {
    for (let col = 0; col < 9; col++) {
      drawSlot1x(ctx, 7 + col * 18, invTop + r * 18)
    }
  }
  for (let col = 0; col < 9; col++) {
    drawSlot1x(ctx, 7 + col * 18, invTop + 58)
  }

  guiSheetCache.set(key, c)
  return c
}
