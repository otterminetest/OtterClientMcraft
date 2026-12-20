import { defineModule } from '../core/module.js'
import { state, gameCanvas, isTyping, exitPointerLockSilently, clamp } from '../core/state.js'
import { getRegistry } from '../core/tracker.js'
import { blockColor } from './block-esp.js'
import {
  getMcGuiScale,
  getNativeInvBridge,
  getNativeItemCanvas,
  getHorseGuiSheet,
  getGenericContainerSheet,
} from '../core/mc-assets.js'

const MC_FONT = "'minecraft', 'mojangles', 'Minecraftia', 'Monocraft', monospace, sans-serif"
let cachedLiveFont = null
const getLiveMcFont = () => {
  if (cachedLiveFont) return cachedLiveFont
  try {
    const bf = globalThis.getComputedStyle?.(document.body)?.fontFamily
    if (bf && !/^(serif|sans-serif|times)/i.test(bf.trim())) {
      cachedLiveFont = `${bf}, ${MC_FONT}`
      return cachedLiveFont
    }
  } catch { /* fallback */ }
  return MC_FONT
}

const NON_INV_MODAL_RE = /^(chat|pause|option|setting|control|keybind|video|sound|audio|mod|server|main|login|auth|connect|disconnect|death|loading|resource|language|skin|debug|touch|gamepad|qr)/i
const UNIMPLEMENTED_CHAT_RE = /cannot open unimplemented window\s+(\d+)\s*\(([^)]+)\)/i
const KNOWN_UNIMPLEMENTED_TYPE_RE = /horse|lectern|crafter|loom|cartography|grindstone|stonecutter|smithing/i
const MOUNT_WITH_INVENTORY_RE = /(horse|donkey|mule|llama|camel|chest_boat|chest_raft)/i
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const MC_COLOR_HEX = {
  black: '#000000',
  dark_blue: '#0000aa',
  dark_green: '#00aa00',
  dark_aqua: '#00aaaa',
  dark_red: '#aa0000',
  dark_purple: '#aa00aa',
  gold: '#ffaa00',
  gray: '#aaaaaa',
  dark_gray: '#555555',
  blue: '#5555ff',
  green: '#55ff55',
  aqua: '#55ffff',
  red: '#ff5555',
  light_purple: '#ff55ff',
  yellow: '#ffff55',
  white: '#ffffff',
}

const LEGACY_SECTION_HEX = {
  '0': '#000000', '1': '#0000aa', '2': '#00aa00', '3': '#00aaaa',
  '4': '#aa0000', '5': '#aa00aa', '6': '#ffaa00', '7': '#aaaaaa',
  '8': '#555555', '9': '#5555ff', a: '#55ff55', b: '#55ffff',
  c: '#ff5555', d: '#ff55ff', e: '#ffff55', f: '#ffffff',
}

const CARPET_COLOR_HEX = {
  white: '#e9ecec', orange: '#f07613', magenta: '#bd44b3', light_blue: '#3aafd9',
  yellow: '#f8c627', lime: '#70b919', pink: '#ed8dac', gray: '#3e4447',
  light_gray: '#8e8e86', cyan: '#158991', purple: '#792aac', blue: '#35399d',
  brown: '#724728', green: '#546d1b', red: '#a12722', black: '#191a1f',
  moss: '#596d2c', pale_moss: '#6a7068',
}

let hookedClient = null
let hookedBotEmit = null
let origBotEmit = null
let hookedShowModal = false
let origShowModal = null

let activeWin = null
let hoveredSlotIdx = -1
let nextActionId = 1
let allowOwnCloseWinId = -1
let blockPrematureCloseWinId = -1
let blockPrematureCloseUntil = 0
let lastClickSlot = -1
let lastClickMs = 0
let isSyncingRealWin = false
let lastMountOpenReqMs = -10000
let wasAnyInvOpenPrevFrame = false

// Pre-baked offscreen layer & cached geometry so hover/mousemove runs in <0.03ms with ZERO lag or layout reflows!
let staticBoardCanvas = null
let staticBoardDirty = true
let cachedCanvasRect = null
let cachedTipSlotIdx = -2
let cachedTipW = 160
let cachedTipH = 42

const passengersByVehicle = new Map()
const recentOpens = new Map()
const cachedItemsPkts = new Map()
const fallbackTimers = new Map()

const prettyName = (raw) =>
  String(raw || 'Item')
    .replace(/^minecraft:/, '')
    .split(/[_:/-]+/)
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1))
    .join(' ')

const flattenChatComponent = (comp) => {
  if (comp == null) return ''
  if (typeof comp === 'string') {
    if (comp.startsWith('{') || comp.startsWith('[')) {
      try { return flattenChatComponent(JSON.parse(comp)) } catch { return comp.replace(/\u00a7[0-9a-fk-or]/gi, '') }
    }
    return comp.replace(/\u00a7[0-9a-fk-or]/gi, '')
  }
  if (Array.isArray(comp)) return comp.map(flattenChatComponent).join('')
  if (typeof comp === 'object') {
    if (typeof comp.value === 'string') return comp.value.replace(/\u00a7[0-9a-fk-or]/gi, '')
    let out = ''
    if (typeof comp.text === 'string') out += comp.text
    else if (typeof comp.text?.value === 'string') out += comp.text.value
    else if (typeof comp.translate === 'string') out += prettyName(comp.translate.replace(/^container\.|^entity\.minecraft\./, ''))
    if (Array.isArray(comp.extra)) out += comp.extra.map(flattenChatComponent).join('')
    if (Array.isArray(comp.value?.extra?.value?.value)) {
      out += comp.value.extra.value.value.map(flattenChatComponent).join('')
    }
    return out.replace(/\u00a7[0-9a-fk-or]/gi, '')
  }
  return String(comp)
}

const parseRichTextSpans = (comp, inherited = { color: null, bold: false, italic: null }) => {
  const spans = []
  if (comp == null) return spans

  const pushLegacyString = (str, style) => {
    if (!str) return
    if (!str.includes('\u00a7')) {
      spans.push({ text: str, ...style })
      return
    }
    let curColor = style.color
    let curBold = style.bold
    let curItalic = style.italic
    let buf = ''
    for (let i = 0; i < str.length; i++) {
      if (str[i] === '\u00a7' && i + 1 < str.length) {
        if (buf) { spans.push({ text: buf, color: curColor, bold: curBold, italic: curItalic }); buf = '' }
        const code = str[++i].toLowerCase()
        if (LEGACY_SECTION_HEX[code]) {
          curColor = LEGACY_SECTION_HEX[code]
          curBold = false
          curItalic = false
        } else if (code === 'l') curBold = true
        else if (code === 'o') curItalic = true
        else if (code === 'r') { curColor = style.color; curBold = false; curItalic = false }
      } else {
        buf += str[i]
      }
    }
    if (buf) spans.push({ text: buf, color: curColor, bold: curBold, italic: curItalic })
  }

  if (typeof comp === 'string') {
    const trimmed = comp.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try { return parseRichTextSpans(JSON.parse(trimmed), inherited) } catch { /* plain/legacy */ }
    }
    pushLegacyString(comp, inherited)
    return spans
  }

  if (Array.isArray(comp)) {
    for (const child of comp) spans.push(...parseRichTextSpans(child, inherited))
    return spans
  }

  if (typeof comp === 'object') {
    if ('type' in comp && 'value' in comp && typeof comp.type === 'string' && Object.keys(comp).length <= 3) {
      return parseRichTextSpans(comp.value, inherited)
    }

    let color = inherited.color
    const rawCol = comp.color?.value ?? comp.color
    if (typeof rawCol === 'string') {
      color = rawCol.startsWith('#') ? rawCol : (MC_COLOR_HEX[rawCol.toLowerCase()] ?? color)
    }
    const rawBold = comp.bold?.value ?? comp.bold
    const rawItalic = comp.italic?.value ?? comp.italic
    const nextStyle = {
      color,
      bold: rawBold !== undefined ? Boolean(rawBold) : inherited.bold,
      italic: rawItalic !== undefined ? Boolean(rawItalic) : inherited.italic,
    }

    const txt = typeof comp.text === 'string' ? comp.text : (typeof comp.text?.value === 'string' ? comp.text.value : '')
    if (txt) pushLegacyString(txt, nextStyle)
    else if (typeof comp.translate === 'string') pushLegacyString(prettyName(comp.translate), nextStyle)

    const extra = comp.extra?.value?.value ?? comp.extra?.value ?? comp.extra
    if (Array.isArray(extra)) {
      for (const ch of extra) spans.push(...parseRichTextSpans(ch, nextStyle))
    }
  }
  return spans
}

const extractRawCustomNameComponent = (raw) => {
  if (!raw || typeof raw !== 'object') return null
  if (raw.customName) return raw.customName
  if (raw.componentMap instanceof Map) {
    for (const key of ['custom_name', 'minecraft:custom_name', 'item_name', 'minecraft:item_name']) {
      if (raw.componentMap.has(key)) {
        const comp = raw.componentMap.get(key)
        return comp?.data ?? comp?.value ?? comp
      }
    }
  }
  if (Array.isArray(raw.components)) {
    for (const c of raw.components) {
      const t = String(c?.type ?? c?.name ?? '').replace(/^minecraft:/, '')
      if ((t === 'custom_name' || t === 'item_name') && (c.data != null || c.value != null)) {
        return c.data ?? c.value
      }
    }
  }
  return (
    raw.nbtData?.value?.display?.value?.Name?.value ??
    raw.nbt?.value?.display?.value?.Name?.value ??
    null
  )
}

const extractItemLoreComponents = (raw) => {
  if (!raw || typeof raw !== 'object') return []
  if (raw.componentMap instanceof Map) {
    for (const key of ['lore', 'minecraft:lore']) {
      if (raw.componentMap.has(key)) {
        const comp = raw.componentMap.get(key)
        const list = comp?.data ?? comp?.value ?? comp
        if (Array.isArray(list)) return list
      }
    }
  }
  if (Array.isArray(raw.components)) {
    for (const c of raw.components) {
      const t = String(c?.type ?? c?.name ?? '').replace(/^minecraft:/, '')
      if (t === 'lore') {
        const list = c?.data ?? c?.value
        if (Array.isArray(list)) return list
      }
    }
  }
  const nbtLore =
    raw.nbtData?.value?.display?.value?.Lore?.value?.value ??
    raw.nbt?.value?.display?.value?.Lore?.value?.value ??
    raw.nbt?.value?.display?.value?.Lore?.value
  return Array.isArray(nbtLore) ? nbtLore : []
}

export const decodeNotchItem = (raw, slotIdx = 0) => {
  if (!raw || typeof raw !== 'object') return null

  if (typeof raw.name === 'string' && typeof raw.count === 'number') {
    const clean = raw.name.replace(/^minecraft:/, '')
    if (raw.count <= 0 || !clean || clean === 'air') return null
    const rawNameComp = extractRawCustomNameComponent(raw)
    const custom = flattenChatComponent(rawNameComp).trim()
    return {
      slot: slotIdx,
      id: raw.type ?? raw.id ?? 0,
      name: clean,
      displayName: custom || raw.displayName || prettyName(clean),
      rawNameComp,
      loreComps: extractItemLoreComponents(raw),
      hasCustomName: Boolean(custom),
      count: raw.count,
      stackSize: raw.stackSize ?? 64,
      maxDurability: raw.maxDurability ?? 0,
      durabilityUsed: raw.durabilityUsed ?? 0,
      pItem: raw,
      rawNotch: null,
    }
  }

  try {
    const PItem = globalThis.PrismarineItem
    if (typeof PItem?.fromNotch === 'function') {
      const parsed = PItem.fromNotch(raw)
      if (!parsed) return null
      if (typeof parsed.name === 'string') {
        const clean = parsed.name.replace(/^minecraft:/, '')
        const cnt = parsed.count ?? raw.itemCount ?? 1
        if (cnt <= 0 || !clean || clean === 'air') return null
        const rawNameComp = extractRawCustomNameComponent(parsed) ?? extractRawCustomNameComponent(raw)
        const custom = flattenChatComponent(rawNameComp).trim()
        const loreComps = extractItemLoreComponents(parsed)
        return {
          slot: slotIdx,
          id: parsed.type ?? raw.itemId ?? 0,
          name: clean,
          displayName: custom || parsed.displayName || prettyName(clean),
          rawNameComp,
          loreComps: loreComps.length ? loreComps : extractItemLoreComponents(raw),
          hasCustomName: Boolean(custom),
          count: cnt,
          stackSize: parsed.stackSize ?? 64,
          maxDurability: parsed.maxDurability ?? 0,
          durabilityUsed: parsed.durabilityUsed ?? 0,
          pItem: parsed,
          rawNotch: raw,
        }
      }
    }
  } catch { /* fallback */ }

  if (raw.present === false) return null
  if (typeof raw.itemCount === 'number' && raw.itemCount <= 0) return null
  if (typeof raw.count === 'number' && raw.count <= 0) return null

  const inner = (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data))
    ? raw.data
    : (raw.item && typeof raw.item === 'object') ? raw.item : raw

  if (inner.present === false) return null
  const itemId =
    inner.itemId ??
    raw.itemId ??
    (typeof inner.blockId === 'number' ? (inner.blockId >= 0 ? inner.blockId : null) : undefined) ??
    (typeof raw.blockId === 'number' ? (raw.blockId >= 0 ? raw.blockId : null) : undefined) ??
    inner.id

  if (itemId === undefined || itemId === null || itemId < 0) return null
  const count = Number(raw.itemCount ?? inner.itemCount ?? raw.count ?? inner.count ?? 1)
  if (!Number.isFinite(count) || count <= 0) return null

  const reg = getRegistry()
  const meta =
    reg?.items?.[itemId] ??
    reg?.itemsArray?.find?.(x => x.id === itemId) ??
    reg?.blocks?.[itemId]
  const clean = String(meta?.name ?? `item_${itemId}`).replace(/^minecraft:/, '')
  if (clean === 'air') return null
  const rawNameComp = extractRawCustomNameComponent(raw) ?? extractRawCustomNameComponent(inner)
  const custom = flattenChatComponent(rawNameComp).trim()
  const loreComps = extractItemLoreComponents(raw)

  return {
    slot: slotIdx,
    id: itemId,
    name: clean,
    displayName: custom || meta?.displayName || prettyName(clean),
    rawNameComp,
    loreComps: loreComps.length ? loreComps : extractItemLoreComponents(inner),
    hasCustomName: Boolean(custom),
    count,
    stackSize: meta?.stackSize ?? 64,
    maxDurability: meta?.maxDurability ?? 0,
    durabilityUsed: 0,
    pItem: null,
    rawNotch: raw,
  }
}

const toNotchSafe = (slotEntry) => {
  const PItem = globalThis.PrismarineItem
  if (!slotEntry) {
    try {
      if (typeof PItem?.toNotch === 'function') return PItem.toNotch(null)
    } catch { /* fallback */ }
    return { blockId: -1, present: false, itemCount: 0 }
  }
  if (slotEntry.pItem) {
    try {
      if (slotEntry.pItem.count !== slotEntry.count) {
        slotEntry.pItem.count = slotEntry.count
      }
      if (typeof PItem?.toNotch === 'function') return PItem.toNotch(slotEntry.pItem)
    } catch { /* fallback */ }
  }
  if (slotEntry.rawNotch && typeof slotEntry.rawNotch === 'object') {
    const copy = { ...slotEntry.rawNotch }
    if ('itemCount' in copy) copy.itemCount = slotEntry.count
    if ('count' in copy) copy.count = slotEntry.count
    return copy
  }
  return {
    present: true,
    blockId: slotEntry.id,
    itemId: slotEntry.id,
    itemCount: slotEntry.count,
    addedComponentCount: 0,
    removedComponentCount: 0,
    components: [],
    removeComponents: [],
  }
}

const isTopModalMatching = (re) => {
  const stack = globalThis.activeModalStack
  if (!Array.isArray(stack) || stack.length === 0) return false
  const top = stack[stack.length - 1]
  const rt = String(top?.reactType ?? top?.type ?? '').trim()
  return re.test(rt)
}

const closeModalTypeIfTop = (re) => {
  if (!isTopModalMatching(re)) return false
  try {
    if (typeof globalThis.hideCurrentModal === 'function') globalThis.hideCurrentModal()
    else globalThis.activeModalStack.pop()
    return true
  } catch { /* ignore */ }
  return false
}

const dismissStrayPauseModal = () => closeModalTypeIfTop(/^pause/i)

const isNativeInventoryModalOpen = () => {
  const stack = Array.isArray(globalThis.activeModalStack)
    ? globalThis.activeModalStack
    : globalThis.watchedModalsFromHooks?.value
  if (!Array.isArray(stack) || stack.length === 0) return false
  const top = stack[stack.length - 1]
  const rt = String(top?.reactType ?? top?.type ?? '').trim()
  return Boolean(rt && !NON_INV_MODAL_RE.test(rt))
}

// ───────────────────────── Ridden Mount Tracker & Genuine Protocol `entity_action` (`OPEN_INVENTORY`) ─────────────────────────
export const getRiddenInventoryMount = () => {
  const bot = state.bot
  const myId = bot?.entity?.id
  if (!bot) return null

  const checkEnt = (ent) => {
    if (!ent || typeof ent !== 'object') return null
    const kind = String(ent.name || ent.mobType || ent.displayName || ent.type || '')
    return MOUNT_WITH_INVENTORY_RE.test(kind) ? ent : null
  }

  const direct = checkEnt(bot.vehicle) || checkEnt(bot.entity?.vehicle)
  if (direct) return direct

  if (typeof myId !== 'number') return null

  for (const [vehId, passList] of passengersByVehicle.entries()) {
    if (Array.isArray(passList) && passList.includes(myId)) {
      const matched = checkEnt(bot.entities?.[vehId])
      if (matched) return matched
    }
  }

  const entities = bot.entities
  if (entities && typeof entities === 'object') {
    for (const ent of Object.values(entities)) {
      if (!ent) continue
      const p = ent.passengers
      if (Array.isArray(p) || ArrayBuffer.isView(p)) {
        const hasMe = Array.from(p).some(x => x === myId || x === bot.entity || (x && typeof x === 'object' && x.id === myId))
        if (hasMe) {
          const matched = checkEnt(ent)
          if (matched) return matched
        }
      }
    }
  }

  return null
}

export const requestRiddenMountInventory = () => {
  const bot = state.bot
  if (!windowFix.enabled || !bot?._client?.write) return false
  const mount = getRiddenInventoryMount()
  if (!mount) return false

  const now = performance.now()
  if (now - lastMountOpenReqMs < 120) return true
  lastMountOpenReqMs = now

  const entityId = typeof bot.entity?.id === 'number' ? bot.entity.id : 0
  const is18 = /^1\.8(\.|$)/.test(String(bot.version || ''))
  const actionId = is18 ? 6 : 7

  try {
    bot._client.write('entity_action', {
      entityId,
      actionId,
      jumpBoost: 0,
    })
    return true
  } catch (err) {
    console.error('[WindowFix] entity_action OPEN_INVENTORY failed:', err)
    return false
  }
}

const getInventoryKeyCode = () => {
  try {
    const custom =
      globalThis.controMax?.userConfig?.general?.inventory?.keys?.[0] ??
      globalThis.appStorage?.keybindings?.general?.inventory?.keys?.[0]
    if (typeof custom === 'string' && custom.length > 0) return custom
  } catch { /* default KeyE */ }
  return 'KeyE'
}

const isValidCustomEntityName = (str) => {
  if (!str || typeof str !== 'string') return false
  const s = str.trim()
  if (!s || s === 'true' || s === 'false') return false
  if (UUID_RE.test(s)) return false // Never treat owner UUID metadata[18] as an entity custom name!
  if (/^[0-9a-f-]{30,}$/i.test(s)) return false
  return true
}

const resolveEntityDetails = (entityId, fallbackTitle = 'Horse') => {
  const ent =
    (entityId != null ? state.bot?.entities?.[entityId] : null) ??
    getRiddenInventoryMount()
  if (!ent) return { title: fallbackTitle, entityKind: 'horse', entityId }
  const rawKind = String(ent.name || ent.mobType || ent.displayName || 'horse').toLowerCase()
  let entityKind = 'horse'
  if (rawKind.includes('llama')) entityKind = 'llama'
  else if (rawKind.includes('donkey') || rawKind.includes('mule')) entityKind = 'donkey'
  else if (rawKind.includes('camel')) entityKind = 'camel'

  // ONLY check `ent.customName` or Minecraft Entity Metadata index `2` (`CustomName`), NEVER index `18` (`owner_uuid`)!
  let customTitle = ''
  if (ent.customName) {
    const c = flattenChatComponent(ent.customName).trim()
    if (isValidCustomEntityName(c)) customTitle = c
  }
  if (!customTitle && ent.metadata?.[2] != null) {
    const c = flattenChatComponent(ent.metadata[2]).trim()
    if (isValidCustomEntityName(c)) customTitle = c
  }

  const baseDisplay = (ent.displayName && isValidCustomEntityName(String(ent.displayName)))
    ? String(ent.displayName)
    : prettyName(rawKind)
  const title = customTitle || baseDisplay
  return { title, entityKind, entityId: ent.id ?? entityId }
}

// ───────────────────────── Safe Two-Way Sync With Mineflayer's `bot.currentWindow` ─────────────────────────
const markBoardDirty = () => {
  staticBoardDirty = true
  cachedTipSlotIdx = -2
}

const detachRealWinListener = () => {
  if (activeWin?.realWin && activeWin.realWinListener && typeof activeWin.realWin.removeListener === 'function') {
    try { activeWin.realWin.removeListener('updateSlot', activeWin.realWinListener) } catch { /* ignore */ }
  }
  if (activeWin) {
    activeWin.realWin = null
    activeWin.realWinListener = null
  }
}

const bindRealMineflayerWindowIfPresent = () => {
  if (!activeWin || !state.bot) return
  const cw = state.bot.currentWindow
  if (!cw || cw.id !== activeWin.id || typeof cw.updateSlot !== 'function') return
  if (activeWin.realWin === cw) return

  detachRealWinListener()
  activeWin.realWin = cw
  const onSlotUpdate = () => {
    if (isSyncingRealWin || !activeWin || activeWin.realWin !== cw) return
    syncSlotsFromRealWinAndInventory()
    markBoardDirty()
    renderFallbackModal()
  }
  activeWin.realWinListener = onSlotUpdate
  if (typeof cw.on === 'function') {
    cw.on('updateSlot', onSlotUpdate)
  }
  syncSlotsFromRealWinAndInventory()
  markBoardDirty()
}

const syncSlotsFromRealWinAndInventory = () => {
  if (!activeWin || !state.bot) return
  const cSlots = activeWin.containerSlots

  const rw = activeWin.realWin
  if (rw && Array.isArray(rw.slots) && rw.slots.length >= cSlots + 36) {
    if (rw.slots.length > 36 && rw.slots.length - 36 !== activeWin.containerSlots) {
      activeWin.containerSlots = rw.slots.length - 36
      activeWin.inventoryStart = activeWin.containerSlots
    }
    activeWin.slots = rw.slots.map((it, idx) => decodeNotchItem(it, idx))
    if (rw.selectedItem !== undefined) {
      activeWin.cursorItem = decodeNotchItem(rw.selectedItem, -1)
    }
    if (typeof rw.stateId === 'number') activeWin.stateId = rw.stateId
    return
  }

  const invSlots = state.bot.inventory?.slots
  if (Array.isArray(invSlots) && !activeWin.hasProtocolItems) {
    const needed = activeWin.containerSlots + 36
    while (activeWin.slots.length < needed) activeWin.slots.push(null)
    for (let i = 0; i < 36; i++) {
      const pIt = invSlots[9 + i]
      activeWin.slots[activeWin.containerSlots + i] = pIt ? decodeNotchItem(pIt, activeWin.containerSlots + i) : null
    }
  }
}

const syncActiveBackToRealWinAndInventory = () => {
  if (!activeWin || !state.bot) return
  const cSlots = activeWin.containerSlots

  const rw = activeWin.realWin
  if (rw && Array.isArray(rw.slots)) {
    isSyncingRealWin = true
    try {
      while (rw.slots.length < activeWin.slots.length) rw.slots.push(null)
      for (let i = 0; i < activeWin.slots.length; i++) {
        const entry = activeWin.slots[i]
        if (!entry) {
          rw.slots[i] = null
        } else if (entry.pItem) {
          entry.pItem.count = entry.count
          entry.pItem.slot = i
          rw.slots[i] = entry.pItem
        } else {
          rw.slots[i] = { type: entry.id, name: entry.name, displayName: entry.displayName, count: entry.count, stackSize: entry.stackSize, slot: i }
        }
      }
      rw.selectedItem = activeWin.cursorItem?.pItem ?? null
    } finally {
      isSyncingRealWin = false
    }
  }

  const invSlots = state.bot.inventory?.slots
  if (Array.isArray(invSlots) && invSlots.length >= 45) {
    for (let i = 0; i < 36; i++) {
      const entry = activeWin.slots[cSlots + i]
      if (!entry) {
        invSlots[9 + i] = null
      } else if (entry.pItem) {
        entry.pItem.count = entry.count
        entry.pItem.slot = 9 + i
        invSlots[9 + i] = entry.pItem
      }
    }
  }
}

export const isFallbackWindowOpen = () => Boolean(windowFix?.enabled && activeWin)
export const getActiveFallbackWindow = () => (isFallbackWindowOpen() ? activeWin : null)

export const openFallbackWindow = ({
  windowId,
  kind = 'HorseWindow',
  entityKind = 'horse',
  titleText = 'Horse',
  rawTitleJson = null,
  containerSlots = 2,
  entityId = null,
}) => {
  if (!windowFix.enabled || !state.bot) return null
  detachRealWinListener()

  closeModalTypeIfTop(/^player_win_items$/i)

  const cSlots = Math.max(1, Number(containerSlots) || 2)
  const jsonTitle = rawTitleJson ?? JSON.stringify({ text: titleText })

  activeWin = {
    id: Number(windowId) || 0,
    stateId: 0,
    kind,
    entityKind,
    titleText,
    rawTitleJson: typeof jsonTitle === 'string' ? jsonTitle : JSON.stringify(jsonTitle),
    containerSlots: cSlots,
    inventoryStart: cSlots,
    entityId,
    slots: new Array(cSlots + 36).fill(null),
    slotLayout: [],
    winW: 176,
    winH: 166,
    scale: 2,
    cursorItem: null,
    hasProtocolItems: false,
    realWin: null,
    realWinListener: null,
  }
  hoveredSlotIdx = -1
  cachedCanvasRect = null
  markBoardDirty()
  globalThis.__otterHoveredSlotItem = null
  globalThis.__otterFallbackWinOpen = true

  blockPrematureCloseWinId = activeWin.id
  blockPrematureCloseUntil = performance.now() + 800

  syncSlotsFromRealWinAndInventory()
  bindRealMineflayerWindowIfPresent()

  const cached = cachedItemsPkts.get(activeWin.id)
  if (cached) {
    applyWindowItemsToActive(cached)
  }

  try { state.bot.clearControlStates?.() } catch { /* ignore */ }
  exitPointerLockSilently()
  dismissStrayPauseModal()
  requestAnimationFrame(dismissStrayPauseModal)
  renderFallbackModal()
  return activeWin
}

const applyWindowItemsToActive = (pkt) => {
  if (!activeWin || !pkt) return
  if (typeof pkt.stateId === 'number') activeWin.stateId = pkt.stateId
  const rawList =
    Array.isArray(pkt.items) ? pkt.items
    : Array.isArray(pkt.contents) ? pkt.contents
    : Array.isArray(pkt.slots) ? pkt.slots
    : null

  if (rawList && rawList.length > 0) {
    if (rawList.length > 36) {
      activeWin.containerSlots = rawList.length - 36
      activeWin.inventoryStart = activeWin.containerSlots
    }
    activeWin.slots = rawList.map((raw, idx) => decodeNotchItem(raw, idx))
    activeWin.hasProtocolItems = true
  }
  if (pkt.carriedItem !== undefined) {
    activeWin.cursorItem = decodeNotchItem(pkt.carriedItem, -1)
  }
  bindRealMineflayerWindowIfPresent()
  markBoardDirty()
  renderFallbackModal()
}

export const closeFallbackWindowLocally = () => {
  if (!activeWin) return
  const closedId = activeWin.id
  syncActiveBackToRealWinAndInventory()
  detachRealWinListener()
  activeWin = null
  hoveredSlotIdx = -1
  cachedCanvasRect = null
  cachedTipSlotIdx = -2
  globalThis.__otterHoveredSlotItem = null
  globalThis.__otterFallbackWinOpen = false
  if (state.bot?.currentWindow?.id === closedId) {
    state.bot.currentWindow = null
  }
  hideFallbackDom()
  dismissStrayPauseModal()
  setTimeout(() => {
    dismissStrayPauseModal()
    if (!isNativeInventoryModalOpen() && !state.guiOpen) {
      try { gameCanvas()?.requestPointerLock?.()?.catch?.(() => {}) } catch { /* ignore */ }
    }
  }, 25)
}

export const closeFallbackWindowWithPacket = () => {
  if (!activeWin) return
  const winId = activeWin.id
  const rw = activeWin.realWin
  allowOwnCloseWinId = winId
  try {
    if (rw && state.bot?.currentWindow === rw && typeof state.bot.closeWindow === 'function') {
      state.bot.closeWindow(rw)
    } else {
      state.bot?._client?.write?.('close_window', { windowId: winId })
    }
  } catch {
    try { state.bot?._client?.write?.('close_window', { windowId: winId }) } catch { /* ignore */ }
  } finally {
    allowOwnCloseWinId = -1
  }
  closeFallbackWindowLocally()
}

// ───────────────────────── Freeze-Proof Vanilla Click Mechanics + Direct `window_click` Packet Dispatch ─────────────────────────
const canStackTogether = (a, b) =>
  Boolean(a && b && a.name === b.name && a.displayName === b.displayName && a.stackSize > 1 && !a.durabilityUsed && !b.durabilityUsed)

const isSaddleItem = (it) => Boolean(it && it.name === 'saddle')
const isHorseArmorOrCarpet = (it, entityKind) => {
  if (!it) return false
  if (entityKind === 'llama') return it.name.endsWith('_carpet')
  if (entityKind === 'horse') return it.name.endsWith('_horse_armor')
  return false
}

const cloneEntryWithCount = (entry, count, slot) => {
  let nextPItem = entry.pItem
  if (nextPItem && typeof nextPItem === 'object') {
    try {
      nextPItem = Object.assign(Object.create(Object.getPrototypeOf(nextPItem)), nextPItem, { count, slot })
    } catch {
      nextPItem = { ...nextPItem, count, slot }
    }
  }
  return { ...entry, count, slot, pItem: nextPItem }
}

const applyLocalVanillaClick = (slotIdx, mouseButton, mode) => {
  const changed = new Set()
  const slots = activeWin.slots
  const cSlots = activeWin.containerSlots
  const total = slots.length
  const mark = (i) => { if (i >= 0 && i < total) changed.add(i) }

  if (slotIdx === -999 && mode === 0) {
    if (activeWin.cursorItem) {
      if (mouseButton === 1 && activeWin.cursorItem.count > 1) {
        activeWin.cursorItem = cloneEntryWithCount(activeWin.cursorItem, activeWin.cursorItem.count - 1, -1)
      } else {
        activeWin.cursorItem = null
      }
    }
    return changed
  }

  if (slotIdx < 0 || slotIdx >= total) return changed

  if (mode === 0) {
    const clicked = slots[slotIdx]
    const cur = activeWin.cursorItem
    if (mouseButton === 0) {
      if (cur && clicked && canStackTogether(cur, clicked) && clicked.count < clicked.stackSize) {
        const add = Math.min(cur.count, clicked.stackSize - clicked.count)
        slots[slotIdx] = cloneEntryWithCount(clicked, clicked.count + add, slotIdx)
        const rem = cur.count - add
        activeWin.cursorItem = rem > 0 ? cloneEntryWithCount(cur, rem, -1) : null
        mark(slotIdx)
      } else {
        slots[slotIdx] = cur ? cloneEntryWithCount(cur, cur.count, slotIdx) : null
        activeWin.cursorItem = clicked ? cloneEntryWithCount(clicked, clicked.count, -1) : null
        mark(slotIdx)
      }
    } else if (mouseButton === 1) {
      if (!cur && clicked) {
        const take = Math.ceil(clicked.count / 2)
        const rem = clicked.count - take
        activeWin.cursorItem = cloneEntryWithCount(clicked, take, -1)
        slots[slotIdx] = rem > 0 ? cloneEntryWithCount(clicked, rem, slotIdx) : null
        mark(slotIdx)
      } else if (cur && !clicked) {
        slots[slotIdx] = cloneEntryWithCount(cur, 1, slotIdx)
        activeWin.cursorItem = cur.count > 1 ? cloneEntryWithCount(cur, cur.count - 1, -1) : null
        mark(slotIdx)
      } else if (cur && clicked && canStackTogether(cur, clicked) && clicked.count < clicked.stackSize) {
        slots[slotIdx] = cloneEntryWithCount(clicked, clicked.count + 1, slotIdx)
        activeWin.cursorItem = cur.count > 1 ? cloneEntryWithCount(cur, cur.count - 1, -1) : null
        mark(slotIdx)
      } else if (cur && clicked && !canStackTogether(cur, clicked)) {
        slots[slotIdx] = cloneEntryWithCount(cur, cur.count, slotIdx)
        activeWin.cursorItem = cloneEntryWithCount(clicked, clicked.count, -1)
        mark(slotIdx)
      }
    }
    return changed
  }

  if (mode === 1) {
    const src = slots[slotIdx]
    if (!src) return changed
    let remaining = src.count
    const isHorse = /horse/i.test(activeWin.kind)

    const tryMoveIntoRange = (start, end, reverse = false, maxStackOverride = null) => {
      const s0 = Math.max(0, Math.min(total, start | 0))
      const e0 = Math.max(0, Math.min(total, end | 0))
      if (s0 >= e0 || remaining <= 0) return

      if (reverse) {
        for (let i = e0 - 1; i >= s0 && remaining > 0; i--) {
          const dst = slots[i]
          const cap = maxStackOverride ?? dst?.stackSize ?? 64
          if (dst && canStackTogether(src, dst) && dst.count < cap) {
            const add = Math.min(remaining, cap - dst.count)
            slots[i] = cloneEntryWithCount(dst, dst.count + add, i)
            remaining -= add
            mark(i)
          }
        }
        for (let i = e0 - 1; i >= s0 && remaining > 0; i--) {
          if (!slots[i]) {
            const put = Math.min(remaining, maxStackOverride ?? src.stackSize ?? 64)
            slots[i] = cloneEntryWithCount(src, put, i)
            remaining -= put
            mark(i)
          }
        }
      } else {
        for (let i = s0; i < e0 && remaining > 0; i++) {
          const dst = slots[i]
          const cap = maxStackOverride ?? dst?.stackSize ?? 64
          if (dst && canStackTogether(src, dst) && dst.count < cap) {
            const add = Math.min(remaining, cap - dst.count)
            slots[i] = cloneEntryWithCount(dst, dst.count + add, i)
            remaining -= add
            mark(i)
          }
        }
        for (let i = s0; i < e0 && remaining > 0; i++) {
          if (!slots[i]) {
            const put = Math.min(remaining, maxStackOverride ?? src.stackSize ?? 64)
            slots[i] = cloneEntryWithCount(src, put, i)
            remaining -= put
            mark(i)
          }
        }
      }
    }

    if (slotIdx < cSlots) {
      tryMoveIntoRange(cSlots, total, true)
    } else if (isHorse) {
      const before = remaining
      if (isSaddleItem(src) && activeWin.entityKind !== 'llama' && !slots[0]) {
        tryMoveIntoRange(0, 1, false, 1)
      } else if (cSlots >= 2 && isHorseArmorOrCarpet(src, activeWin.entityKind) && !slots[1]) {
        tryMoveIntoRange(1, 2, false, 1)
      } else if (cSlots > 2) {
        tryMoveIntoRange(2, cSlots, false)
      }
      if (remaining === before) {
        const hotbarStart = cSlots + 27
        if (slotIdx < hotbarStart) tryMoveIntoRange(hotbarStart, total, false)
        else tryMoveIntoRange(cSlots, hotbarStart, false)
      }
    } else {
      tryMoveIntoRange(0, cSlots, false)
    }

    if (remaining !== src.count) {
      slots[slotIdx] = remaining > 0 ? cloneEntryWithCount(src, remaining, slotIdx) : null
      mark(slotIdx)
    }
    return changed
  }

  if (mode === 2 && mouseButton >= 0 && mouseButton <= 8) {
    const hotIdx = cSlots + 27 + mouseButton
    if (hotIdx < total && hotIdx !== slotIdx) {
      const a = slots[slotIdx]
      const b = slots[hotIdx]
      slots[slotIdx] = b ? cloneEntryWithCount(b, b.count, slotIdx) : null
      slots[hotIdx] = a ? cloneEntryWithCount(a, a.count, hotIdx) : null
      mark(slotIdx)
      mark(hotIdx)
    }
    return changed
  }

  if (mode === 4) {
    const cur = slots[slotIdx]
    if (cur) {
      if (mouseButton === 0 && cur.count > 1) {
        slots[slotIdx] = cloneEntryWithCount(cur, cur.count - 1, slotIdx)
      } else {
        slots[slotIdx] = null
      }
      mark(slotIdx)
    }
    return changed
  }

  if (mode === 6 && activeWin.cursorItem && activeWin.cursorItem.count < activeWin.cursorItem.stackSize) {
    const cur = activeWin.cursorItem
    let totalCur = cur.count
    for (let pass = 0; pass < 2 && totalCur < cur.stackSize; pass++) {
      for (let i = 0; i < total && totalCur < cur.stackSize; i++) {
        const s = slots[i]
        if (!s || !canStackTogether(cur, s)) continue
        if (pass === 0 && s.count >= s.stackSize) continue
        const take = Math.min(s.count, cur.stackSize - totalCur)
        totalCur += take
        slots[i] = s.count > take ? cloneEntryWithCount(s, s.count - take, i) : null
        mark(i)
      }
    }
    activeWin.cursorItem = cloneEntryWithCount(cur, totalCur, -1)
  }

  return changed
}

export const clickFallbackSlot = (slotIdx, mouseButton = 0, mode = 0) => {
  if (!activeWin || !state.bot?._client?.write) return false

  const clickedBefore = slotIdx >= 0 && slotIdx < activeWin.slots.length ? activeWin.slots[slotIdx] : null
  const changedIndices = applyLocalVanillaClick(slotIdx, mouseButton, mode)
  const changedSlots = [...changedIndices].map((loc) => ({
    location: loc,
    item: toNotchSafe(activeWin.slots[loc]),
  }))
  const cursorNotch = toNotchSafe(activeWin.cursorItem)
  const legacyClickedNotch = toNotchSafe(clickedBefore)

  const payload = {
    windowId: activeWin.id,
    stateId: activeWin.stateId ?? 0,
    slot: slotIdx,
    mouseButton,
    action: nextActionId++,
    mode,
    changedSlots,
    cursorItem: cursorNotch,
    item: legacyClickedNotch,
  }

  try {
    state.bot._client.write('window_click', payload)
  } catch (err) {
    console.error('[WindowFix] window_click failed:', err)
    return false
  }

  syncActiveBackToRealWinAndInventory()
  markBoardDirty()
  renderFallbackModal()
  refreshTooltipContentIfNeeded(lastMouseX, lastMouseY, true)
  return true
}

// ───────────────────────── Prepend S2C Protocol Interceptors (Passengers + Windows) ─────────────────────────
const scheduleUnimplementedCheck = (winId) => {
  clearTimeout(fallbackTimers.get(winId))
  const tid = setTimeout(() => {
    fallbackTimers.delete(winId)
    if (!windowFix.enabled || !state.bot) return
    if (activeWin?.id === winId) return
    if (isNativeInventoryModalOpen()) return
    const info = recentOpens.get(winId)
    if (!info) return
    if (!cachedItemsPkts.has(winId) && state.bot.currentWindow?.id !== winId) return
    openFallbackWindow({
      windowId: winId,
      kind: info.kind,
      entityKind: info.entityKind,
      titleText: info.titleText,
      rawTitleJson: info.rawTitleJson,
      containerSlots: info.containerSlots,
      entityId: info.entityId,
    })
  }, 55)
  fallbackTimers.set(winId, tid)
}

const handleSetPassengersPacket = (pkt) => {
  if (!pkt || typeof pkt.entityId !== 'number') return
  const raw = pkt.passengers
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const arr = Array.from(raw)
    if (arr.length > 0) passengersByVehicle.set(pkt.entityId, arr)
    else passengersByVehicle.delete(pkt.entityId)
  }
}

const handleAttachEntityPacket = (pkt) => {
  if (!pkt || pkt.leash) return
  const passengerId = pkt.passengerId ?? pkt.entityId
  const vehicleId = pkt.vehicleId
  if (typeof passengerId !== 'number') return
  if (typeof vehicleId === 'number' && vehicleId >= 0) {
    passengersByVehicle.set(vehicleId, [passengerId])
  } else {
    for (const [vId, list] of passengersByVehicle.entries()) {
      const idx = list.indexOf(passengerId)
      if (idx >= 0) {
        list.splice(idx, 1)
        if (!list.length) passengersByVehicle.delete(vId)
      }
    }
  }
}

const handleEntityDestroyPacket = (pkt) => {
  const ids = pkt?.entityIds ?? pkt?.entities
  if (Array.isArray(ids) || ArrayBuffer.isView(ids)) {
    for (const id of ids) passengersByVehicle.delete(id)
  }
}

const handleHorseOpenPacket = (pkt) => {
  if (!windowFix.enabled || !pkt) return
  const winId = pkt.windowId
  if (typeof winId !== 'number') return

  const nbSlots =
    typeof pkt.nbSlots === 'number' ? pkt.nbSlots
    : typeof pkt.slotCount === 'number' ? pkt.slotCount
    : typeof pkt.numberOfSlots === 'number' ? pkt.numberOfSlots
    : typeof pkt.inventoryColumns === 'number' ? (2 + pkt.inventoryColumns * 3)
    : typeof pkt.columns === 'number' ? (2 + pkt.columns * 3)
    : 2

  const rawEntityId = pkt.entityId ?? pkt.horseId ?? null
  const { title, entityKind, entityId } = resolveEntityDetails(rawEntityId, nbSlots > 2 ? 'Donkey' : 'Horse')

  blockPrematureCloseWinId = winId
  blockPrematureCloseUntil = performance.now() + 800

  recentOpens.set(winId, {
    id: winId,
    kind: 'HorseWindow',
    entityKind,
    titleText: title,
    rawTitleJson: JSON.stringify({ text: title }),
    containerSlots: Math.max(1, nbSlots),
    entityId,
    openedAt: performance.now(),
  })

  openFallbackWindow({
    windowId: winId,
    kind: 'HorseWindow',
    entityKind,
    titleText: title,
    rawTitleJson: JSON.stringify({ text: title }),
    containerSlots: Math.max(1, nbSlots),
    entityId,
  })
}

const handleOpenWindowPacket = (pkt) => {
  if (!pkt || typeof pkt.windowId !== 'number') return
  if (performance.now() - lastMountOpenReqMs < 800) {
    closeModalTypeIfTop(/^player_win_items$/i)
  }

  const winId = pkt.windowId
  const invType = String(pkt.inventoryType ?? pkt.windowType ?? 'container')
  const rawTitle = pkt.windowTitle
  const titleText = flattenChatComponent(rawTitle).trim() || prettyName(invType)
  const rawTitleJson = typeof rawTitle === 'string' ? rawTitle : JSON.stringify(rawTitle ?? { text: titleText })
  const slotCount = typeof pkt.slotCount === 'number' && pkt.slotCount > 0 ? pkt.slotCount : 9

  recentOpens.set(winId, {
    id: winId,
    kind: invType,
    entityKind: /llama/i.test(titleText) ? 'llama' : /donkey|mule/i.test(titleText) ? 'donkey' : 'horse',
    titleText,
    rawTitleJson,
    containerSlots: slotCount,
    entityId: pkt.entityId ?? null,
    openedAt: performance.now(),
  })
  if (recentOpens.size > 8) {
    recentOpens.delete(recentOpens.keys().next().value)
  }

  if (!windowFix.enabled) return

  if (KNOWN_UNIMPLEMENTED_TYPE_RE.test(invType)) {
    blockPrematureCloseWinId = winId
    blockPrematureCloseUntil = performance.now() + 800
  }
  if (/horse/i.test(invType)) {
    openFallbackWindow({
      windowId: winId,
      kind: 'HorseWindow',
      entityKind: /llama/i.test(titleText) ? 'llama' : 'horse',
      titleText,
      rawTitleJson,
      containerSlots: slotCount,
      entityId: pkt.entityId ?? null,
    })
    return
  }

  scheduleUnimplementedCheck(winId)
}

const handleWindowItemsPacket = (pkt) => {
  if (!pkt || typeof pkt.windowId !== 'number') return
  cachedItemsPkts.set(pkt.windowId, pkt)
  if (cachedItemsPkts.size > 6) {
    cachedItemsPkts.delete(cachedItemsPkts.keys().next().value)
  }
  if (activeWin && pkt.windowId === activeWin.id) {
    applyWindowItemsToActive(pkt)
    queueMicrotask(() => {
      if (activeWin && activeWin.id === pkt.windowId) {
        bindRealMineflayerWindowIfPresent()
        markBoardDirty()
        renderFallbackModal()
      }
    })
  }
}

const handleSetSlotPacket = (pkt) => {
  if (!pkt || !activeWin) return
  if (pkt.windowId === -1 && pkt.slot === -1) {
    if (typeof pkt.stateId === 'number') activeWin.stateId = pkt.stateId
    activeWin.cursorItem = decodeNotchItem(pkt.item, -1)
    renderCursorCanvas()
    return
  }
  if (pkt.windowId === activeWin.id) {
    if (typeof pkt.stateId === 'number') activeWin.stateId = pkt.stateId
    if (pkt.slot >= 0) {
      while (activeWin.slots.length <= pkt.slot) activeWin.slots.push(null)
      activeWin.slots[pkt.slot] = decodeNotchItem(pkt.item, pkt.slot)
      syncActiveBackToRealWinAndInventory()
      markBoardDirty()
      renderFallbackModal()
      refreshTooltipContentIfNeeded(lastMouseX, lastMouseY, true)
    }
    return
  }
  if (pkt.windowId === 0 && pkt.slot >= 9 && pkt.slot < 45) {
    const targetIdx = activeWin.containerSlots + (pkt.slot - 9)
    if (targetIdx < activeWin.slots.length) {
      activeWin.slots[targetIdx] = decodeNotchItem(pkt.item, targetIdx)
      markBoardDirty()
      renderFallbackModal()
      refreshTooltipContentIfNeeded(lastMouseX, lastMouseY, true)
    }
  }
}

const handleCloseWindowPacket = (pkt) => {
  const winId = pkt?.windowId
  clearTimeout(fallbackTimers.get(winId))
  fallbackTimers.delete(winId)
  if (activeWin && (winId === undefined || winId === activeWin.id)) {
    closeFallbackWindowLocally()
  }
}

let lastHandledPktObj = null
const onUniversalPacket = (data, meta) => {
  const name = meta?.name
  if (!name || !data || data === lastHandledPktObj) return
  if (name === 'set_passengers') {
    lastHandledPktObj = data
    handleSetPassengersPacket(data)
  } else if (name === 'attach_entity') {
    lastHandledPktObj = data
    handleAttachEntityPacket(data)
  } else if (name === 'entity_destroy') {
    lastHandledPktObj = data
    handleEntityDestroyPacket(data)
  } else if (name === 'open_horse_window' || name === 'horse_open_window') {
    lastHandledPktObj = data
    handleHorseOpenPacket(data)
  } else if (name === 'open_window') {
    lastHandledPktObj = data
    handleOpenWindowPacket(data)
  } else if (name === 'window_items' || name === 'container_set_content' || name === 'set_container_content') {
    lastHandledPktObj = data
    handleWindowItemsPacket(data)
  } else if (name === 'set_slot' || name === 'container_set_slot' || name === 'set_container_slot') {
    lastHandledPktObj = data
    handleSetSlotPacket(data)
  } else if (name === 'close_window' || name === 'container_close') {
    lastHandledPktObj = data
    handleCloseWindowPacket(data)
  }
}

const onNamedPassengers = (pkt) => onUniversalPacket(pkt, { name: 'set_passengers' })
const onNamedAttachEntity = (pkt) => onUniversalPacket(pkt, { name: 'attach_entity' })
const onNamedEntityDestroy = (pkt) => onUniversalPacket(pkt, { name: 'entity_destroy' })
const onNamedHorseOpen = (pkt) => onUniversalPacket(pkt, { name: 'open_horse_window' })
const onNamedOpenWin = (pkt) => onUniversalPacket(pkt, { name: 'open_window' })
const onNamedWinItems = (pkt) => onUniversalPacket(pkt, { name: 'window_items' })
const onNamedSetSlot = (pkt) => onUniversalPacket(pkt, { name: 'set_slot' })
const onNamedCloseWin = (pkt) => onUniversalPacket(pkt, { name: 'close_window' })

export const handleUnimplementedWindowErrorText = (msgText) => {
  if (!windowFix.enabled || typeof msgText !== 'string') return false
  const m = msgText.match(UNIMPLEMENTED_CHAT_RE)
  if (!m) return false
  const winId = Number(m[1])
  const winKind = m[2].trim()
  clearTimeout(fallbackTimers.get(winId))
  fallbackTimers.delete(winId)

  blockPrematureCloseWinId = winId
  blockPrematureCloseUntil = performance.now() + 800

  if (activeWin?.id === winId) {
    bindRealMineflayerWindowIfPresent()
    return true
  }
  const info = recentOpens.get(winId)
  const isHorse = /horse/i.test(winKind)
  const fallbackMount = isHorse ? resolveEntityDetails(info?.entityId ?? null, 'Horse') : null
  openFallbackWindow({
    windowId: winId,
    kind: winKind,
    entityKind: info?.entityKind ?? fallbackMount?.entityKind ?? 'horse',
    titleText: info?.titleText || fallbackMount?.title || (isHorse ? 'Horse' : prettyName(winKind)),
    rawTitleJson: info?.rawTitleJson || null,
    containerSlots: info?.containerSlots ?? (isHorse ? 2 : 9),
    entityId: info?.entityId ?? fallbackMount?.entityId ?? null,
  })
  return true
}

const attachListenerFirst = (emitter, ev, fn) => {
  if (typeof emitter.prependListener === 'function') emitter.prependListener(ev, fn)
  else if (typeof emitter.on === 'function') emitter.on(ev, fn)
}

const ensureHooks = () => {
  const bot = state.bot
  const c = bot?._client
  if (c && c !== hookedClient) {
    unhookClient()
    attachListenerFirst(c, 'packet', onUniversalPacket)
    attachListenerFirst(c, 'set_passengers', onNamedPassengers)
    attachListenerFirst(c, 'attach_entity', onNamedAttachEntity)
    attachListenerFirst(c, 'entity_destroy', onNamedEntityDestroy)
    attachListenerFirst(c, 'open_horse_window', onNamedHorseOpen)
    attachListenerFirst(c, 'horse_open_window', onNamedHorseOpen)
    attachListenerFirst(c, 'open_window', onNamedOpenWin)
    attachListenerFirst(c, 'window_items', onNamedWinItems)
    attachListenerFirst(c, 'set_slot', onNamedSetSlot)
    attachListenerFirst(c, 'close_window', onNamedCloseWin)
    hookedClient = c
  }

  if (bot && bot !== hookedBotEmit && typeof bot.emit === 'function') {
    unhookBotEmit()
    origBotEmit = bot.emit
    hookedBotEmit = bot
    bot.emit = function (ev, ...args) {
      if (windowFix.enabled && (ev === 'message' || ev === 'messagestr')) {
        const txt = flattenChatComponent(args[0])
        if (UNIMPLEMENTED_CHAT_RE.test(txt)) {
          handleUnimplementedWindowErrorText(txt)
          if (windowFix.s.hideErrorSpam) return false
        }
        if (windowFix.s.hideErrorSpam && /zardoy\/minecraft-inventory/i.test(txt)) {
          return false
        }
      }
      const res = origBotEmit.apply(this, [ev, ...args])
      if (ev === 'windowOpen' && activeWin && args[0]?.id === activeWin.id && typeof args[0]?.updateSlot === 'function') {
        if (!bot.currentWindow) bot.currentWindow = args[0]
        bindRealMineflayerWindowIfPresent()
        markBoardDirty()
        renderFallbackModal()
      }
      return res
    }
  }

  if (!hookedShowModal && typeof globalThis.showModal === 'function') {
    try {
      origShowModal = globalThis.showModal
      globalThis.showModal = function (modalArg, ...rest) {
        const rt = String(modalArg?.reactType ?? modalArg?.type ?? '')
        if (windowFix.enabled && /^player_win_items$/i.test(rt) && getRiddenInventoryMount()) {
          requestRiddenMountInventory()
          return
        }
        return origShowModal.apply(this, [modalArg, ...rest])
      }
      hookedShowModal = true
    } catch { /* non-writable */ }
  }
}

const unhookClient = () => {
  if (hookedClient && typeof hookedClient.removeListener === 'function') {
    try {
      hookedClient.removeListener('packet', onUniversalPacket)
      hookedClient.removeListener('set_passengers', onNamedPassengers)
      hookedClient.removeListener('attach_entity', onNamedAttachEntity)
      hookedClient.removeListener('entity_destroy', onNamedEntityDestroy)
      hookedClient.removeListener('open_horse_window', onNamedHorseOpen)
      hookedClient.removeListener('horse_open_window', onNamedHorseOpen)
      hookedClient.removeListener('open_window', onNamedOpenWin)
      hookedClient.removeListener('window_items', onNamedWinItems)
      hookedClient.removeListener('set_slot', onNamedSetSlot)
      hookedClient.removeListener('close_window', onNamedCloseWin)
    } catch { /* ignore */ }
  }
  hookedClient = null
}

const unhookBotEmit = () => {
  if (hookedBotEmit && origBotEmit) {
    try { hookedBotEmit.emit = origBotEmit } catch { /* ignore */ }
  }
  hookedBotEmit = null
  origBotEmit = null
}

const unhookShowModal = () => {
  if (hookedShowModal && origShowModal) {
    try { globalThis.showModal = origShowModal } catch { /* ignore */ }
  }
  hookedShowModal = false
  origShowModal = null
}

// ───────────────────────── Ultra-Fast Pre-Baked `<canvas>` Renderer (`0.02 ms` Hover Blit, `NORMAL.png` Parity!) ─────────────────────────
let backdropEl = null
let winCanvasEl = null
let tipEl = null
let cursorCanvasEl = null
let lastMouseX = 0
let lastMouseY = 0

const computeSlotLayout1x = () => {
  if (!activeWin) return []
  const cSlots = activeWin.containerSlots
  const isHorse = /horse/i.test(activeWin.kind)
  const layout = []

  if (isHorse) {
    activeWin.winW = 176
    activeWin.winH = 166
    if (activeWin.entityKind === 'llama') {
      if (cSlots >= 2) {
        if (activeWin.slots[0]) {
          layout.push({ slot: 0, x: 8, y: 18, emptySprite: 'saddle' })
          layout.push({ slot: 1, x: 8, y: 36, emptySprite: 'carpet' })
        } else {
          layout.push({ slot: 1, x: 8, y: 18, emptySprite: 'carpet' })
        }
      } else {
        layout.push({ slot: 0, x: 8, y: 18, emptySprite: 'carpet' })
      }
    } else {
      layout.push({ slot: 0, x: 8, y: 18, emptySprite: 'saddle' })
      if (cSlots >= 2 && (activeWin.entityKind === 'horse' || activeWin.slots[1])) {
        layout.push({ slot: 1, x: 8, y: 36, emptySprite: 'horse_armor' })
      }
    }

    if (cSlots > 2) {
      const cols = Math.max(1, Math.min(5, Math.ceil((cSlots - 2) / 3)))
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < cols; col++) {
          const sIdx = 2 + col + row * cols
          if (sIdx < cSlots) {
            layout.push({ slot: sIdx, x: 80 + col * 18, y: 18 + row * 18, emptySprite: 'plain' })
          }
        }
      }
    }

    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 9; col++) {
        layout.push({ slot: cSlots + col + row * 9, x: 8 + col * 18, y: 84 + row * 18 })
      }
    }
    for (let col = 0; col < 9; col++) {
      layout.push({ slot: cSlots + 27 + col, x: 8 + col * 18, y: 142 })
    }
  } else {
    const cols = cSlots === 9 || cSlots === 10 ? 3 : cSlots < 9 ? Math.max(1, cSlots) : 9
    const rows = Math.max(1, Math.ceil(cSlots / cols))
    activeWin.winW = 176
    activeWin.winH = 114 + rows * 18
    const startX = Math.floor((176 - cols * 18) / 2) + 1
    for (let s = 0; s < cSlots; s++) {
      const col = s % cols
      const row = Math.floor(s / cols)
      layout.push({ slot: s, x: startX + col * 18, y: 18 + row * 18 })
    }
    const invY = 18 + rows * 18 + 14
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 9; col++) {
        layout.push({ slot: cSlots + col + row * 9, x: 8 + col * 18, y: invY + row * 18 })
      }
    }
    for (let col = 0; col < 9; col++) {
      layout.push({ slot: cSlots + 27 + col, x: 8 + col * 18, y: invY + 58 })
    }
  }

  activeWin.slotLayout = layout
  return layout
}

const drawMountPreview1x = (ctx) => {
  ctx.save()
  if (typeof ctx.rect === 'function' && typeof ctx.clip === 'function') {
    ctx.beginPath()
    ctx.rect(26, 18, 52, 52)
    ctx.clip()
  }

  const kind = activeWin.entityKind
  const hasChest = activeWin.containerSlots > 2
  const slot0 = activeWin.slots[0]
  const slot1 = activeWin.slots[1]

  if (kind === 'llama') {
    const carpetColorKey = slot1?.name?.endsWith('_carpet') ? slot1.name.slice(0, -7) : null
    const carpetHex = carpetColorKey ? (CARPET_COLOR_HEX[carpetColorKey] ?? '#792aac') : null

    ctx.fillStyle = '#b9a582'
    ctx.fillRect(42, 53, 4, 13); ctx.fillRect(48, 53, 4, 13)
    ctx.fillRect(57, 53, 4, 13); ctx.fillRect(63, 53, 4, 13)
    ctx.fillStyle = '#dfd0b2'
    ctx.fillRect(41, 40, 26, 14)
    ctx.fillStyle = '#cbb997'
    ctx.fillRect(41, 50, 26, 4)

    if (carpetHex) {
      ctx.fillStyle = carpetHex
      ctx.fillRect(44, 40, 19, 10)
      ctx.fillStyle = 'rgba(255,255,255,0.22)'
      ctx.fillRect(45, 41, 17, 2)
      ctx.fillStyle = 'rgba(0,0,0,0.25)'
      ctx.fillRect(44, 49, 19, 2)
    }

    if (hasChest) {
      ctx.fillStyle = '#2a1c0e'
      ctx.fillRect(54, 42, 11, 9)
      ctx.fillStyle = '#a87431'
      ctx.fillRect(55, 43, 9, 7)
      ctx.fillStyle = '#dcdcdc'
      ctx.fillRect(59, 45, 1, 2)
    }

    ctx.fillStyle = '#e5d7ba'
    ctx.fillRect(39, 31, 9, 14)
    ctx.fillRect(37, 25, 10, 9)
    ctx.fillStyle = '#cbb997'
    ctx.fillRect(39, 21, 3, 4)
    ctx.fillRect(43, 21, 3, 4)
    ctx.fillStyle = '#bba886'
    ctx.fillRect(33, 28, 5, 5)
    ctx.fillStyle = '#202020'
    ctx.fillRect(39, 28, 2, 2)
  } else {
    const isDonkey = kind === 'donkey'
    const isCamel = kind === 'camel'
    const coat = isCamel ? '#d69e53' : isDonkey ? '#7a6f65' : '#8b5a2b'
    const darkCoat = isCamel ? '#b5803b' : isDonkey ? '#5c534b' : '#69411c'

    ctx.fillStyle = darkCoat
    ctx.fillRect(41, 53, 4, 13); ctx.fillRect(47, 53, 4, 13)
    ctx.fillRect(58, 53, 4, 13); ctx.fillRect(64, 53, 4, 13)
    ctx.fillRect(67, 42, 3, 12)

    ctx.fillStyle = coat
    ctx.fillRect(40, 41, 27, 13)
    if (isCamel) ctx.fillRect(48, 37, 11, 5)

    if (slot1 && slot1.name.includes('horse_armor')) {
      const armCol = slot1.name.startsWith('diamond') ? '#4aedd9'
        : slot1.name.startsWith('golden') ? '#fcee4b'
        : slot1.name.startsWith('iron') ? '#d8d8d8'
        : '#a65c37'
      ctx.fillStyle = armCol
      ctx.fillRect(40, 41, 27, 10)
    }

    if (slot0 && slot0.name === 'saddle') {
      ctx.fillStyle = '#a0522d'
      ctx.fillRect(48, 40, 10, 6)
      ctx.fillStyle = '#5c2c16'
      ctx.fillRect(49, 46, 8, 2)
    }

    if (hasChest) {
      ctx.fillStyle = '#2a1c0e'
      ctx.fillRect(55, 42, 11, 9)
      ctx.fillStyle = '#a87431'
      ctx.fillRect(56, 43, 9, 7)
      ctx.fillStyle = '#dcdcdc'
      ctx.fillRect(60, 45, 1, 2)
    }

    ctx.fillStyle = coat
    ctx.fillRect(38, 34, 9, 12)
    ctx.fillRect(35, 29, 10, 7)
    ctx.fillRect(31, 31, 5, 5)
    if (isDonkey) {
      ctx.fillRect(38, 22, 2, 7)
      ctx.fillRect(42, 22, 2, 7)
    } else {
      ctx.fillRect(38, 26, 2, 3)
      ctx.fillRect(42, 26, 2, 3)
    }
    ctx.fillStyle = '#1c1c1c'
    ctx.fillRect(37, 31, 2, 2)
  }

  ctx.restore()
}

const drawSingleItem1x = (ctx, item, x, y) => {
  if (!item) return

  const iconCan = getNativeItemCanvas(item)
  if (iconCan) {
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(iconCan, 0, 0, iconCan.width, iconCan.height, x, y, 16, 16)
  } else {
    ctx.fillStyle = blockColor(item.name)
    ctx.fillRect(x + 1, y + 1, 14, 14)
  }

  // Exact vanilla Minecraft HSV durability bar (`Mth.hsvToRgb(ratio / 3.0F, 1.0F, 1.0F)`, matching `NORMAL.png`!)
  if (item.maxDurability > 0 && item.durabilityUsed > 0) {
    const ratio = clamp(1 - item.durabilityUsed / item.maxDurability, 0, 1)
    ctx.fillStyle = '#000000'
    ctx.fillRect(x + 2, y + 13, 13, 2)
    ctx.fillStyle = `hsl(${Math.round(ratio * 120)}, 100%, 50%)`
    ctx.fillRect(x + 2, y + 13, Math.max(1, Math.round(13 * ratio)), 1)
  }

  if (item.count > 1) {
    const s = String(item.count)
    ctx.save()
    ctx.font = `8px ${getLiveMcFont()}`
    ctx.textAlign = 'right'
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#3f3f3f'
    ctx.fillText(s, x + 17, y + 17)
    ctx.fillStyle = '#ffffff'
    ctx.fillText(s, x + 16, y + 16)
    ctx.restore()
  }
}

const positionCursorAt = (clientX, clientY) => {
  if (cursorCanvasEl && cursorCanvasEl.style.display !== 'none') {
    cursorCanvasEl.style.transform = `translate3d(${clientX}px, ${clientY}px, 0) translate(-50%, -50%)`
  }
}

const renderCursorCanvas = () => {
  if (!cursorCanvasEl) return
  if (!activeWin?.cursorItem) {
    cursorCanvasEl.style.display = 'none'
    return
  }
  const S = activeWin.scale || getMcGuiScale()
  const dpr = Math.max(1, Math.round(Number(globalThis.devicePixelRatio) || 1))
  const pxW = Math.round(18 * S)
  const pxH = Math.round(18 * S)
  if (cursorCanvasEl.width !== pxW * dpr || cursorCanvasEl.height !== pxH * dpr) {
    cursorCanvasEl.width = pxW * dpr
    cursorCanvasEl.height = pxH * dpr
    cursorCanvasEl.style.width = `${pxW}px`
    cursorCanvasEl.style.height = `${pxH}px`
  }
  cursorCanvasEl.style.display = 'block'
  positionCursorAt(lastMouseX, lastMouseY)

  const ctx = typeof cursorCanvasEl.getContext === 'function' ? cursorCanvasEl.getContext('2d') : null
  if (!ctx) return
  ctx.setTransform(S * dpr, 0, 0, S * dpr, 0, 0)
  ctx.imageSmoothingEnabled = false
  ctx.clearRect(0, 0, 18, 18)
  drawSingleItem1x(ctx, activeWin.cursorItem, 1, 1)
}

const positionTooltipAt = (clientX, clientY) => {
  if (!tipEl || tipEl.style.display === 'none') return
  const vw = Number(globalThis.innerWidth) || 1280
  const vh = Number(globalThis.innerHeight) || 720
  const tx = clamp(clientX + 14, 4, vw - cachedTipW - 4)
  const ty = clamp(clientY - 12, 4, vh - cachedTipH - 4)
  tipEl.style.transform = `translate3d(${tx}px, ${ty}px, 0)`
}

// Rebuilds tooltip DOM ONLY when `hoveredSlotIdx` (or `force`) changes — zero DOM allocations or reflows on intra-slot mousemove!
const refreshTooltipContentIfNeeded = (clientX, clientY, force = false) => {
  if (!tipEl) return
  const item = hoveredSlotIdx >= 0 ? activeWin?.slots?.[hoveredSlotIdx] : null
  if (!item || activeWin?.cursorItem) {
    cachedTipSlotIdx = -1
    tipEl.style.display = 'none'
    return
  }

  if (!force && cachedTipSlotIdx === hoveredSlotIdx) {
    positionTooltipAt(clientX, clientY)
    return
  }

  cachedTipSlotIdx = hoveredSlotIdx
  tipEl.textContent = ''

  const titleDiv = document.createElement('div')
  const nameSpans = item.rawNameComp
    ? parseRichTextSpans(item.rawNameComp, { color: '#ffffff', bold: false, italic: item.hasCustomName ? true : false })
    : [{ text: item.displayName, color: item.hasCustomName ? '#55ffff' : '#ffffff', bold: false, italic: item.hasCustomName }]

  for (const sp of nameSpans) {
    const s = document.createElement('span')
    s.textContent = sp.text
    s.style.color = sp.color || '#ffffff'
    if (sp.bold) s.style.fontWeight = '700'
    if (sp.italic) s.style.fontStyle = 'italic'
    titleDiv.appendChild(s)
  }
  tipEl.appendChild(titleDiv)

  if (Array.isArray(item.loreComps) && item.loreComps.length > 0) {
    for (const loreComp of item.loreComps) {
      const lineDiv = document.createElement('div')
      lineDiv.style.minHeight = '13px'
      const lSpans = parseRichTextSpans(loreComp, { color: '#aa00aa', bold: false, italic: true })
      if (lSpans.length === 0 || lSpans.every(x => !x.text)) {
        lineDiv.textContent = ' '
      } else {
        for (const sp of lSpans) {
          const s = document.createElement('span')
          s.textContent = sp.text
          s.style.color = sp.color || '#aaaaaa'
          if (sp.bold) s.style.fontWeight = '700'
          if (sp.italic === true) s.style.fontStyle = 'italic'
          lineDiv.appendChild(s)
        }
      }
      tipEl.appendChild(lineDiv)
    }
  }

  const idDiv = document.createElement('div')
  idDiv.style.cssText = 'color:#808080;margin-top:1px'
  idDiv.textContent = `minecraft:${item.name}`
  tipEl.appendChild(idDiv)

  tipEl.style.display = 'block'
  cachedTipW = tipEl.offsetWidth || 160
  cachedTipH = tipEl.offsetHeight || 42
  positionTooltipAt(clientX, clientY)
}

const getCanvasRectFast = () => {
  if (cachedCanvasRect) return cachedCanvasRect
  if (!winCanvasEl?.getBoundingClientRect) return null
  const r = winCanvasEl.getBoundingClientRect()
  if (r && r.width > 0 && r.height > 0) {
    cachedCanvasRect = r
  }
  return r
}

const hitTestSlotAtClientPos = (clientX, clientY) => {
  if (!activeWin) return -2
  const r = getCanvasRectFast()
  if (!r || !r.width || !r.height) return -2
  if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) {
    return -999
  }
  const gx = ((clientX - r.left) / r.width) * activeWin.winW
  const gy = ((clientY - r.top) / r.height) * activeWin.winH
  for (let i = 0; i < activeWin.slotLayout.length; i++) {
    const s = activeWin.slotLayout[i]
    if (gx >= s.x - 1 && gx < s.x + 17 && gy >= s.y - 1 && gy < s.y + 17) {
      return s.slot
    }
  }
  return -1
}

const ensureFallbackDom = () => {
  if (backdropEl && document.body.contains(backdropEl)) return

  // Exact `rgba(0, 0, 0, 0.52)` screen dim measured from `NORMAL.png` (`[117, 28, 21]` vs `[253, 20, 16]`)!
  backdropEl = document.createElement('div')
  backdropEl.id = 'mg-fallback-win'
  backdropEl.style.cssText = `
    position:fixed;inset:0;z-index:2147482850;display:none;
    background:rgba(0,0,0,0.52);align-items:center;justify-content:center;
    font-family:${MC_FONT};user-select:none;
  `
  for (const ev of ['mouseup', 'pointerdown', 'pointerup', 'wheel']) {
    backdropEl.addEventListener(ev, (e) => e.stopPropagation())
  }

  winCanvasEl = document.createElement('canvas')
  winCanvasEl.id = 'mg-fallback-canvas'
  winCanvasEl.style.cssText = 'image-rendering:pixelated;cursor:default;display:block'
  backdropEl.appendChild(winCanvasEl)

  backdropEl.addEventListener('mousedown', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (!activeWin) return
    lastMouseX = e.clientX
    lastMouseY = e.clientY
    cachedCanvasRect = null // refresh once on click in case viewport shifted
    const slotHit = hitTestSlotAtClientPos(e.clientX, e.clientY)
    if (slotHit === -999) {
      if (activeWin.cursorItem) {
        clickFallbackSlot(-999, e.button === 2 ? 1 : 0, 0)
      }
      return
    }
    if (slotHit < 0) return

    const now = performance.now()
    if (e.button === 0) {
      if (e.shiftKey) {
        clickFallbackSlot(slotHit, 0, 1)
      } else if (activeWin.cursorItem && lastClickSlot === slotHit && now - lastClickMs < 280) {
        clickFallbackSlot(slotHit, 0, 6)
      } else {
        clickFallbackSlot(slotHit, 0, 0)
      }
      lastClickSlot = slotHit
      lastClickMs = now
    } else if (e.button === 2) {
      clickFallbackSlot(slotHit, 1, e.shiftKey ? 1 : 0)
    } else if (e.button === 1) {
      clickFallbackSlot(slotHit, 2, 3)
    }
  })

  backdropEl.addEventListener('mousemove', (e) => {
    if (!activeWin) return
    lastMouseX = e.clientX
    lastMouseY = e.clientY
    positionCursorAt(e.clientX, e.clientY)

    const hit = hitTestSlotAtClientPos(e.clientX, e.clientY)
    const nextHover = hit >= 0 ? hit : -1
    if (nextHover === hoveredSlotIdx) {
      // Same slot: 0 canvas draws, 0 DOM mutations, 0 layout reflows!
      positionTooltipAt(e.clientX, e.clientY)
      return
    }

    hoveredSlotIdx = nextHover
    const hovEntry = hoveredSlotIdx >= 0 ? activeWin.slots[hoveredSlotIdx] : null
    globalThis.__otterHoveredSlotItem = hovEntry ? (hovEntry.pItem ?? hovEntry) : null

    refreshTooltipContentIfNeeded(e.clientX, e.clientY, true)
    blitBoardWithHoverHighlight()
  }, { passive: true })

  backdropEl.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    e.stopPropagation()
  })

  tipEl = document.createElement('div')
  tipEl.id = 'mg-fallback-tip'
  tipEl.style.cssText = `
    position:fixed;left:0;top:0;display:none;pointer-events:none;z-index:2147482990;
    background:rgba(16,0,16,0.94);color:#ffffff;padding:5px 8px;
    border:2px solid #3c00b8;outline:2px solid #100010;
    box-shadow:inset 0 1px 0 #5000ff;will-change:transform;
    font-family:${MC_FONT};font-size:12px;line-height:1.32;text-shadow:1.5px 1.5px 0 #222;
    white-space:pre-wrap;max-width:340px;
  `

  cursorCanvasEl = document.createElement('canvas')
  cursorCanvasEl.id = 'mg-fallback-cursor'
  cursorCanvasEl.style.cssText = `
    position:fixed;left:0;top:0;display:none;pointer-events:none;z-index:2147482985;
    image-rendering:pixelated;will-change:transform;
  `

  document.body.append(backdropEl, tipEl, cursorCanvasEl)
}

const hideFallbackDom = () => {
  if (backdropEl) backdropEl.style.display = 'none'
  if (tipEl) tipEl.style.display = 'none'
  if (cursorCanvasEl) cursorCanvasEl.style.display = 'none'
  globalThis.__otterHoveredSlotItem = null
  globalThis.__otterFallbackWinOpen = false
}

const rebuildStaticBoard = (bufW, bufH, S, dpr) => {
  if (!staticBoardCanvas && typeof document !== 'undefined') {
    staticBoardCanvas = document.createElement('canvas')
  }
  if (!staticBoardCanvas) return
  if (staticBoardCanvas.width !== bufW || staticBoardCanvas.height !== bufH) {
    staticBoardCanvas.width = bufW
    staticBoardCanvas.height = bufH
  }
  const bCtx = typeof staticBoardCanvas.getContext === 'function' ? staticBoardCanvas.getContext('2d') : null
  if (!bCtx) return

  bCtx.setTransform(S * dpr, 0, 0, S * dpr, 0, 0)
  bCtx.imageSmoothingEnabled = false
  bCtx.clearRect(0, 0, activeWin.winW, activeWin.winH)

  getNativeInvBridge()

  const layout = activeWin.slotLayout
  const isHorse = /horse/i.test(activeWin.kind)

  if (isHorse) {
    const sheet = getHorseGuiSheet()
    if (sheet) {
      const sheetW = Number(sheet.naturalWidth || sheet.width || 256)
      const sheetH = Number(sheet.naturalHeight || sheet.height || 256)
      const sxRatio = sheetW / 256
      const syRatio = sheetH / 256
      bCtx.drawImage(sheet, 0, 0, 176 * sxRatio, 166 * syRatio, 0, 0, 176, 166)

      for (const s of layout) {
        if (s.slot >= activeWin.containerSlots) continue
        const hasItem = Boolean(activeWin.slots[s.slot])
        let srcX = 0
        let srcY = 166
        if (!hasItem && s.emptySprite === 'horse_armor') { srcX = 0; srcY = 220 }
        else if (!hasItem && s.emptySprite === 'saddle') { srcX = 18; srcY = 220 }
        else if (!hasItem && s.emptySprite === 'carpet') { srcX = 36; srcY = 220 }
        bCtx.drawImage(sheet, srcX * sxRatio, srcY * syRatio, 18 * sxRatio, 18 * syRatio, s.x - 1, s.y - 1, 18, 18)
      }
    }
    drawMountPreview1x(bCtx)
  } else {
    const cSlots = activeWin.containerSlots
    const cols = cSlots === 9 || cSlots === 10 ? 3 : cSlots < 9 ? Math.max(1, cSlots) : 9
    const rows = Math.max(1, Math.ceil(cSlots / cols))
    const sheet = getGenericContainerSheet(rows, cols)
    if (sheet) {
      bCtx.drawImage(sheet, 0, 0, activeWin.winW, activeWin.winH, 0, 0, activeWin.winW, activeWin.winH)
    }
  }

  // Title & "Inventory" label
  bCtx.save()
  bCtx.font = `8px ${getLiveMcFont()}`
  bCtx.fillStyle = '#404040'
  bCtx.textAlign = 'left'
  bCtx.textBaseline = 'top'
  bCtx.fillText(activeWin.titleText, 8, 6)
  const invLabelY = isHorse ? 72 : (activeWin.winH - 94)
  bCtx.fillText('Inventory', 8, invLabelY)
  bCtx.restore()

  // All slot items, durability bars, and stack counts
  for (let i = 0; i < layout.length; i++) {
    const s = layout[i]
    const item = activeWin.slots[s.slot]
    if (item) {
      drawSingleItem1x(bCtx, item, s.x, s.y)
    }
  }

  staticBoardDirty = false
}

// Fast 0.02ms blit: copies pre-baked `staticBoardCanvas` + 1 hover highlight rect!
const blitBoardWithHoverHighlight = () => {
  if (!activeWin || !winCanvasEl) return
  const ctx = typeof winCanvasEl.getContext === 'function' ? winCanvasEl.getContext('2d') : null
  if (!ctx) return

  const S = activeWin.scale
  const dpr = Math.max(1, Math.round(Number(globalThis.devicePixelRatio) || 1))

  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.imageSmoothingEnabled = false
  ctx.clearRect(0, 0, winCanvasEl.width, winCanvasEl.height)
  if (staticBoardCanvas) {
    ctx.drawImage(staticBoardCanvas, 0, 0)
  }

  if (hoveredSlotIdx >= 0) {
    const layout = activeWin.slotLayout
    for (let i = 0; i < layout.length; i++) {
      if (layout[i].slot === hoveredSlotIdx) {
        ctx.setTransform(S * dpr, 0, 0, S * dpr, 0, 0)
        ctx.fillStyle = 'rgba(255, 255, 255, 0.48)'
        ctx.fillRect(layout[i].x, layout[i].y, 16, 16)
        break
      }
    }
  }
}

const renderFallbackModal = () => {
  if (!activeWin) {
    hideFallbackDom()
    return
  }
  ensureFallbackDom()
  backdropEl.style.display = 'flex'

  computeSlotLayout1x()
  const S = getMcGuiScale()
  const dpr = Math.max(1, Math.round(Number(globalThis.devicePixelRatio) || 1))
  const cssW = Math.round(activeWin.winW * S)
  const cssH = Math.round(activeWin.winH * S)
  const bufW = cssW * dpr
  const bufH = cssH * dpr

  if (winCanvasEl.width !== bufW || winCanvasEl.height !== bufH || activeWin.scale !== S) {
    activeWin.scale = S
    winCanvasEl.width = bufW
    winCanvasEl.height = bufH
    winCanvasEl.style.width = `${cssW}px`
    winCanvasEl.style.height = `${cssH}px`
    cachedCanvasRect = null
    staticBoardDirty = true
  }

  if (staticBoardDirty) {
    rebuildStaticBoard(bufW, bufH, S, dpr)
  }
  blitBoardWithHoverHighlight()
  renderCursorCanvas()
}

window.addEventListener('resize', () => {
  cachedCanvasRect = null
  if (activeWin) {
    markBoardDirty()
    renderFallbackModal()
  }
})

window.addEventListener('keydown', (e) => {
  if (!windowFix.enabled || state.guiOpen || isTyping()) return

  const invKeyCode = getInventoryKeyCode()
  const justOpenedLocalInvThisTick =
    !wasAnyInvOpenPrevFrame &&
    isTopModalMatching(/^player_win_items$/i)

  if (!isFallbackWindowOpen() && (!isNativeInventoryModalOpen() || justOpenedLocalInvThisTick)) {
    if (e.code === invKeyCode && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (getRiddenInventoryMount()) {
        if (justOpenedLocalInvThisTick) {
          closeModalTypeIfTop(/^player_win_items$/i)
          dismissStrayPauseModal()
        }
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        requestRiddenMountInventory()
        return
      }
    }
    if (!justOpenedLocalInvThisTick) return
  }

  if (!isFallbackWindowOpen()) return

  if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'KeyT' || e.code === 'Slash') {
    return
  }

  if (e.code === 'Escape' || e.code === invKeyCode || e.code === 'KeyE') {
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    closeFallbackWindowWithPacket()
    return
  }

  if (hoveredSlotIdx >= 0 && /^Digit[1-9]$/.test(e.code)) {
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    const hotbarBtn = Number(e.code.slice(5)) - 1
    clickFallbackSlot(hoveredSlotIdx, hotbarBtn, 2)
    return
  }

  if (hoveredSlotIdx >= 0 && e.code === 'KeyQ') {
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    clickFallbackSlot(hoveredSlotIdx, e.ctrlKey || e.metaKey ? 1 : 0, 4)
    return
  }

  if (/^(KeyW|KeyA|KeyS|KeyD|Space|ShiftLeft|ShiftRight)$/.test(e.code)) {
    e.stopPropagation()
  }
}, true)

const windowFix = defineModule({
  id: 'window-fix', name: 'WindowFix', category: 'World', default: true, bind: null,
  description: 'Native canvas GUI for mounts, chest boats & custom windows',
  settings: [
    { key: 'hideErrorSpam', name: 'Hide unimplemented chat error', type: 'bool', default: true, description: 'Mute unimplemented-window chat errors' },
  ],
  onAttach: () => {
    passengersByVehicle.clear()
    ensureHooks()
  },
  onEnable: () => ensureHooks(),
  onDisable: () => {
    if (activeWin) closeFallbackWindowWithPacket()
  },
  onDetach: () => {
    for (const tid of fallbackTimers.values()) clearTimeout(tid)
    fallbackTimers.clear()
    passengersByVehicle.clear()
    detachRealWinListener()
    activeWin = null
    unhookClient()
    unhookBotEmit()
    unhookShowModal()
    hideFallbackDom()
  },
  botEvents: {
    windowOpen: (_m, win) => {
      if (activeWin && win?.id === activeWin.id) {
        bindRealMineflayerWindowIfPresent()
        markBoardDirty()
        renderFallbackModal()
      }
    },
    messagestr: (_m, msg) => {
      handleUnimplementedWindowErrorText(msg)
    },
    death: () => {
      passengersByVehicle.clear()
      if (activeWin) closeFallbackWindowLocally()
    },
    respawn: () => {
      passengersByVehicle.clear()
      if (activeWin) closeFallbackWindowLocally()
    },
  },
  onFrame: () => {
    ensureHooks()
    // O(1) short-circuit: only inspect ridden mount if `player_win_items` just became top modal!
    if (!wasAnyInvOpenPrevFrame && !activeWin && isTopModalMatching(/^player_win_items$/i) && getRiddenInventoryMount()) {
      closeModalTypeIfTop(/^player_win_items$/i)
      dismissStrayPauseModal()
      requestRiddenMountInventory()
    }
    if (activeWin) {
      dismissStrayPauseModal()
      bindRealMineflayerWindowIfPresent()
    }
    wasAnyInvOpenPrevFrame = Boolean(isFallbackWindowOpen() || isNativeInventoryModalOpen())
  },
  onPacketOut: (_m, name, params) => {
    if (
      name === 'close_window' &&
      params &&
      params.windowId === blockPrematureCloseWinId &&
      params.windowId !== allowOwnCloseWinId &&
      performance.now() < blockPrematureCloseUntil
    ) {
      return false
    }
  },
})

export default windowFix
