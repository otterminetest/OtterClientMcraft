import { defineModule } from '../core/module.js'
import { state, clamp } from '../core/state.js'
import { T, FONT } from '../core/theme.js'
import { blockColor } from './block-esp.js'
import {
  getIconUrls as getNativeOrFallbackUrls,
  getNativeItemIconUrl,
} from '../core/mc-assets.js'

const SHULKER_COLORS = {
  shulker_box: '#976997',
  white_shulker_box: '#e9ecec',
  orange_shulker_box: '#f07613',
  magenta_shulker_box: '#bd44b3',
  light_blue_shulker_box: '#3aafd9',
  yellow_shulker_box: '#f8c627',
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
  black_shulker_box: '#141519',
}

let overlay = null
let mouseX = 0
let mouseY = 0
let lastSig = ''
let spLastX = -1, spLastY = -1, spLastCheck = 0

export const makeSpecialBlockIcon = (name) => getNativeItemIconUrl(name)
export const getIconUrls = (itemOrName) => getNativeOrFallbackUrls(itemOrName)

const ensureOverlay = () => {
  if (overlay && document.body.contains(overlay)) return overlay
  overlay = document.createElement('div')
  overlay.id = 'mg-shulker-peek'
  overlay.style.cssText = `
    position:fixed;z-index:2147483600;pointer-events:none;display:none;
    background:rgba(16,0,16,.95);border:2px solid #28007f;outline:2px solid #100010;
    padding:6px 7px;font-family:${FONT};font-size:11px;color:#fff;
    box-shadow:0 4px 14px rgba(0,0,0,.65);user-select:none;
  `
  document.body.appendChild(overlay)
  return overlay
}

const prettyName = (id) =>
  String(id ?? '')
    .replace(/^minecraft:/, '')
    .split('_')
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join(' ')

const shortCode = (id) => {
  const words = String(id ?? '').replace(/^minecraft:/, '').split('_').filter(Boolean)
  if (!words.length) return '?'
  if (words.length === 1) return words[0].slice(0, 3).toUpperCase()
  return words.map(w => w[0]).join('').slice(0, 3).toUpperCase()
}

const resolveItemName = (rawId) => {
  if (rawId == null) return null
  if (typeof rawId === 'number') {
    if (rawId <= 0) return null
    const reg = state.bot?.registry ?? globalThis.loadedData ?? globalThis.mcData
    return reg?.items?.[rawId]?.name ?? reg?.itemsArray?.find?.(x => x.id === rawId)?.name ?? null
  }
  const s = String(rawId).replace(/^minecraft:/, '').trim()
  if (!s || s === 'air' || s === '0') return null
  if (/^\d+$/.test(s)) return resolveItemName(Number(s))
  return s
}

const unwrapNbt = (node, depth = 0) => {
  if (node == null || typeof node !== 'object' || depth > 12) return node
  if (node instanceof Map) {
    const out = {}
    for (const [k, v] of node.entries()) out[k] = unwrapNbt(v, depth + 1)
    return out
  }
  if ('type' in node && 'value' in node && Object.keys(node).length <= 3 && typeof node.type === 'string') {
    if (node.type === 'list' && node.value && typeof node.value === 'object' && 'value' in node.value) {
      return Array.isArray(node.value.value) ? node.value.value.map(x => unwrapNbt(x, depth + 1)) : []
    }
    if (node.type === 'end') return null
    return unwrapNbt(node.value, depth + 1)
  }
  if (Array.isArray(node)) return node.map(x => unwrapNbt(x, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(node)) out[k] = unwrapNbt(v, depth + 1)
  return out
}

const normalizeSlotEntry = (raw, fallbackSlot) => {
  if (!raw || typeof raw !== 'object') return null
  const entry = unwrapNbt(raw)
  if (!entry || typeof entry !== 'object') return null

  if (entry.present === false || entry.itemCount === 0 || entry.count === 0 || entry.Count === 0) return null

  const inner = (entry.item && typeof entry.item === 'object') ? unwrapNbt(entry.item) : entry
  if (inner.present === false) return null

  const rawId =
    inner.name ??
    inner.id ??
    inner.itemId ??
    inner.type ??
    inner.blockId ??
    entry.name ??
    entry.id ??
    entry.itemId ??
    entry.type

  const name = resolveItemName(rawId)
  if (!name) return null

  const count = Number(
    inner.count ?? inner.Count ?? inner.itemCount ??
    entry.count ?? entry.Count ?? entry.itemCount ?? 1
  )
  if (!Number.isFinite(count) || count <= 0) return null

  const explicitSlot = entry.Slot ?? entry.slot ?? inner.Slot ?? inner.slot
  const slot = (typeof explicitSlot === 'number' && explicitSlot >= 0 && explicitSlot < 27)
    ? explicitSlot
    : fallbackSlot

  return {
    name,
    displayName: inner.displayName || prettyName(name),
    count,
    slot: (typeof slot === 'number' && slot >= 0 && slot < 27) ? slot : fallbackSlot,
  }
}

const parseShulkerContents = (item) => {
  const slots = new Array(27).fill(null)
  if (!item) return slots

  const applyArray = (arr) => {
    if (!Array.isArray(arr) || !arr.length) return false
    let found = false
    for (let i = 0; i < arr.length; i++) {
      const parsed = normalizeSlotEntry(arr[i], i)
      if (parsed && parsed.slot >= 0 && parsed.slot < 27) {
        slots[parsed.slot] = parsed
        found = true
      }
    }
    return found
  }

  if (item.componentMap instanceof Map) {
    for (const [k, comp] of item.componentMap.entries()) {
      const keyName = String(k).replace(/^minecraft:/, '')
      const u = unwrapNbt(comp)
      const data = u?.data ?? u?.value ?? u
      if (keyName === 'container' || keyName === 'block_entity_data' || keyName === 'bundle_contents') {
        if (applyArray(data)) return slots
        if (applyArray(data?.contents)) return slots
        if (applyArray(data?.items ?? data?.Items)) return slots
      }
    }
  }

  if (Array.isArray(item.components)) {
    for (const comp of item.components) {
      const t = String(comp?.type ?? comp?.name ?? '').replace(/^minecraft:/, '')
      const u = unwrapNbt(comp?.data ?? comp?.value ?? comp)
      if (t === 'container' || t === 'block_entity_data' || Array.isArray(u?.contents) || Array.isArray(u)) {
        if (applyArray(u)) return slots
        if (applyArray(u?.contents)) return slots
        if (applyArray(u?.items ?? u?.Items)) return slots
      }
    }
  } else if (item.components && typeof item.components === 'object') {
    const u = unwrapNbt(item.components)
    for (const v of Object.values(u)) {
      if (applyArray(v)) return slots
      if (applyArray(v?.contents ?? v?.items ?? v?.Items)) return slots
    }
  }

  if (item.nbt) {
    const nbt = unwrapNbt(item.nbt)
    const bet = nbt?.BlockEntityTag ?? nbt?.block_entity_data ?? nbt?.['minecraft:block_entity_data']
    if (applyArray(bet?.Items ?? bet?.items)) return slots
    if (applyArray(nbt?.Items ?? nbt?.items)) return slots
    const compCont = nbt?.components?.['minecraft:container'] ?? nbt?.components?.container
    if (applyArray(compCont) || applyArray(compCont?.contents ?? compCont?.items)) return slots
  }

  const visited = new Set()
  const deepSearch = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 7 || visited.has(obj)) return false
    visited.add(obj)

    if (Array.isArray(obj)) {
      if (obj.length >= 1 && obj.length <= 54) {
        let validCount = 0
        for (let i = 0; i < obj.length; i++) {
          const e = obj[i]
          if (e && typeof e === 'object' && ('itemId' in e || 'id' in e || 'Count' in e || 'itemCount' in e || 'item' in e || 'Slot' in e || 'slot' in e)) {
            if (normalizeSlotEntry(e, i)) validCount++
          }
        }
        if (validCount > 0 && applyArray(obj)) return true
      }
      for (const child of obj) if (deepSearch(child, depth + 1)) return true
      return false
    }

    const entries = obj instanceof Map ? [...obj.values()] : Object.values(obj)
    for (const val of entries) {
      const u = (val && typeof val === 'object' && 'type' in val && 'value' in val) ? unwrapNbt(val) : val
      if (deepSearch(u, depth + 1)) return true
    }
    return false
  }

  deepSearch({
    nbt: item.nbt,
    components: item.components,
    componentMap: item.componentMap,
    blockEntity: item.blockEntity,
    data: item.data,
    extra: item,
  })

  return slots
}

const isShulkerName = (name) =>
  typeof name === 'string' && name.replace(/^minecraft:/, '').endsWith('shulker_box')

const isShulkerItem = (it) =>
  Boolean(it && typeof it === 'object' && isShulkerName(it.name ?? it.id))

const hasRichData = (it) =>
  Boolean(it && (it.nbt || (it.componentMap && it.componentMap.size > 0) || (Array.isArray(it.components) && it.components.length > 0)))

const resolveStrictSlotItem = (candidate, slotHint) => {
  const bot = state.bot
  if (!bot) return null

  const activeWin = bot.currentWindow ?? bot.inventory
  const activeSlots = activeWin?.slots ?? []

  if (isShulkerItem(candidate) && hasRichData(candidate)) {
    return candidate
  }

  const slotNum = typeof slotHint === 'number' ? slotHint : (typeof candidate?.slot === 'number' ? candidate.slot : null)
  if (slotNum != null) {
    const exact = activeSlots[slotNum]
    return isShulkerItem(exact) ? exact : null
  }

  return isShulkerItem(candidate) ? candidate : null
}

const isSlotSizedElement = (el, x, y) => {
  if (!el?.getBoundingClientRect) return false
  const r = el.getBoundingClientRect()
  if (r.width < 14 || r.height < 14 || r.width > 96 || r.height > 96) return false
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
}

const findHoveredShulker = (x, y) => {
  const bot = state.bot
  if (!bot) return null

  // 1. Check canvas-rendered WindowFix (Llama / Donkey / Horse / Container GUI) hovered slot directly!
  const otterSlotItem = globalThis.__otterHoveredSlotItem
  if (otterSlotItem && isShulkerItem(otterSlotItem)) {
    return otterSlotItem
  }
  if (globalThis.__otterFallbackWinOpen) {
    return null
  }

  const inspectSlotProps = (props) => {
    if (!props || typeof props !== 'object') return null
    if (Array.isArray(props.items) || Array.isArray(props.slots) || Array.isArray(props.inventory)) return null

    const slotNum =
      typeof props.slot === 'number' ? props.slot
      : typeof props.index === 'number' ? props.index
      : typeof props.slotIndex === 'number' ? props.slotIndex
      : typeof props.slotId === 'number' ? props.slotId
      : null

    if ('item' in props) {
      if (!props.item || !isShulkerItem(props.item)) return false
      return resolveStrictSlotItem(props.item, slotNum)
    }

    if (isShulkerItem(props)) return resolveStrictSlotItem(props, slotNum)
    if (slotNum != null) return resolveStrictSlotItem(null, slotNum)
    return null
  }

  if (typeof document.elementsFromPoint !== 'function') return null
  const els = document.elementsFromPoint(x, y)
  for (const el of els) {
    if (el.id === 'mg-shulker-peek' || el.closest?.('#mg-shulker-peek') || el.closest?.('.mg-root')) continue

    let cur = el
    for (let d = 0; d < 3 && cur; d++, cur = cur.parentElement) {
      if (!isSlotSizedElement(cur, x, y)) continue

      for (const attr of ['data-slot', 'data-index', 'data-slot-index']) {
        const raw = cur.getAttribute?.(attr)
        if (raw != null && /^\d+$/.test(raw)) {
          return resolveStrictSlotItem(null, Number(raw))
        }
      }

      for (const k of Object.keys(cur)) {
        if (k.startsWith('__reactProps$') || k.startsWith('__reactFiber$')) {
          const obj = cur[k]
          let fiber = obj
          for (let f = 0; f < 2 && fiber; f++, fiber = fiber.return) {
            const props = fiber.memoizedProps ?? fiber.pendingProps ?? (f === 0 ? obj : null)
            const res = inspectSlotProps(props)
            if (res === false) return null
            if (res) return res
          }
        }
      }
    }
  }

  return null
}

const renderOverlay = (m, shulker) => {
  const el = ensureOverlay()
  const slots = parseShulkerContents(shulker)
  const cleanShulkerName = String(shulker.name ?? 'shulker_box').replace(/^minecraft:/, '')
  const borderCol = SHULKER_COLORS[cleanShulkerName] ?? '#976997'
  const sig = `${cleanShulkerName}:${shulker.slot}:${m.s.slotSize}:${m.s.summary}:${slots.map(s => s ? `${s.name}x${s.count}` : '').join(',')}`

  if (sig !== lastSig) {
    lastSig = sig
    const usedCount = slots.filter(Boolean).length
    const totalItems = slots.reduce((acc, s) => acc + (s ? s.count : 0), 0)
    const title = shulker.customName || shulker.displayName || prettyName(cleanShulkerName)
    const sz = m.s.slotSize
    const iconSz = Math.max(16, sz - 6)

    el.textContent = ''

    const head = document.createElement('div')
    head.style.cssText = `display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:5px;padding-bottom:3px;border-bottom:1px solid ${borderCol}`
    const titleWrap = document.createElement('span')
    titleWrap.style.cssText = 'display:flex;align-items:center;gap:6px;font-weight:700;color:#fff'
    const swatch = document.createElement('i')
    swatch.style.cssText = `display:inline-block;width:9px;height:9px;background:${borderCol};border:1px solid #000`
    const titleTxt = document.createElement('span')
    titleTxt.textContent = String(title)
    titleWrap.append(swatch, titleTxt)

    const metaTxt = document.createElement('span')
    metaTxt.style.cssText = `color:${T.textSecondary};font-size:10.5px`
    metaTxt.textContent = `${usedCount}/27 · ${totalItems}`
    head.append(titleWrap, metaTxt)
    el.appendChild(head)

    // Authentic Minecraft 9x3 Shulker slot grid using mcraft.fun's own loaded item & 3D block images!
    const grid = document.createElement('div')
    grid.style.cssText = `display:grid;grid-template-columns:repeat(9,${sz}px);grid-template-rows:repeat(3,${sz}px);gap:0;background:#c6c6c6;padding:4px;border:2px solid #000;box-shadow:inset 2px 2px 0 #fff, inset -2px -2px 0 #555`

    for (let i = 0; i < 27; i++) {
      const s = slots[i]
      const cell = document.createElement('div')
      cell.style.cssText = `
        position:relative;width:${sz}px;height:${sz}px;box-sizing:border-box;
        background:#8b8b8b;
        border-top:2px solid #373737;border-left:2px solid #373737;
        border-right:2px solid #ffffff;border-bottom:2px solid #ffffff;
        display:flex;align-items:center;justify-content:center;
      `
      if (s) {
        const urls = getIconUrls(s)
        const img = document.createElement('img')
        let uIdx = 0
        img.src = urls[0]
        img.style.cssText = `width:${iconSz}px;height:${iconSz}px;image-rendering:pixelated;object-fit:contain;pointer-events:none`

        const fb = document.createElement('div')
        fb.style.cssText = `display:none;width:${iconSz - 2}px;height:${iconSz - 2}px;background:${blockColor(s.name)};border:1px solid rgba(0,0,0,.7);align-items:center;justify-content:center;font-size:8px;font-weight:700;color:#fff;text-shadow:1px 1px 0 #000`
        fb.textContent = shortCode(s.name)

        img.addEventListener('error', () => {
          uIdx++
          if (uIdx < urls.length) {
            img.src = urls[uIdx]
          } else {
            img.style.display = 'none'
            fb.style.display = 'flex'
          }
        })
        cell.append(img, fb)

        if (s.count > 1) {
          const cnt = document.createElement('span')
          cnt.style.cssText = 'position:absolute;right:1px;bottom:0px;font-size:11px;font-weight:700;color:#fff;text-shadow:1.5px 1.5px 0 #3f3f3f;line-height:1'
          cnt.textContent = String(s.count)
          cell.appendChild(cnt)
        }
      }
      grid.appendChild(cell)
    }
    el.appendChild(grid)

    if (m.s.summary) {
      const totals = new Map()
      for (const s of slots) {
        if (!s) continue
        totals.set(s.displayName, (totals.get(s.displayName) ?? 0) + s.count)
      }
      if (totals.size > 0) {
        const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, m.s.maxSummary)
        const listEl = document.createElement('div')
        listEl.style.cssText = 'margin-top:5px;display:flex;flex-direction:column;gap:2px'
        for (const [name, cnt] of sorted) {
          const row = document.createElement('div')
          row.style.cssText = 'display:flex;justify-content:space-between;gap:12px;font-size:10.5px'
          const nSp = document.createElement('span')
          nSp.style.color = '#ddd'
          nSp.textContent = name
          const cSp = document.createElement('span')
          cSp.style.cssText = `color:${T.textSecondary};font-weight:600`
          cSp.textContent = `×${cnt}`
          row.append(nSp, cSp)
          listEl.appendChild(row)
        }
        el.appendChild(listEl)
      }
    }
  }

  el.style.display = 'block'
  const w = el.offsetWidth || 290
  const h = el.offsetHeight || 120
  const left = clamp(mouseX + 12, 4, innerWidth - w - 4)
  const top = clamp(mouseY - 12, 4, innerHeight - h - 4)
  el.style.left = `${left}px`
  el.style.top = `${top}px`
}

const hideOverlay = () => {
  if (overlay) overlay.style.display = 'none'
  lastSig = ''
}

window.addEventListener('pointermove', (e) => {
  mouseX = e.clientX
  mouseY = e.clientY
}, { passive: true })

const shulkerPeek = defineModule({
  id: 'shulker-peek', name: 'ShulkerPeek', category: 'Render', default: true, bind: null,
  description: '9x3 shulker contents tooltip on hover',
  settings: [
    { key: 'slotSize', name: 'Slot size', type: 'number', min: 22, max: 40, step: 2, default: 32, description: 'Grid slot size (px)' },
    { key: 'summary', name: 'Show text list', type: 'bool', default: false, description: 'Item count list below grid' },
    { key: 'maxSummary', name: 'Max list items', type: 'number', min: 1, max: 15, step: 1, default: 6 },
  ],
  onDisable: hideOverlay,
  onDetach: hideOverlay,
  onFrame: (m) => {
    if (document.pointerLockElement || state.guiOpen || !state.bot) {
      if (lastSig) hideOverlay()
      return
    }
    const now = performance.now()
    if (mouseX === spLastX && mouseY === spLastY && now - spLastCheck < 200) return
    spLastX = mouseX
    spLastY = mouseY
    spLastCheck = now
    const shulker = findHoveredShulker(mouseX, mouseY)
    if (!shulker) {
      if (lastSig) hideOverlay()
      return
    }
    renderOverlay(m, shulker)
  },
})

export default shulkerPeek
