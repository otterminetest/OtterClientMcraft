import { defineModule } from '../core/module.js'
import { state, gameCanvas, isTyping, exitPointerLockSilently } from '../core/state.js'
import { store, save } from '../core/store.js'
import { toast } from '../core/toast.js'
import { COMMAND_NAMES } from '../core/commands.js'
import { getIconUrls } from './shulker-peek.js'
import { blockColor } from './block-esp.js'
import {
  isFallbackWindowOpen,
  getActiveFallbackWindow,
  closeFallbackWindowLocally,
} from './window-fix.js'

const MC_FONT = "'minecraft', 'mojangles', 'Minecraftia', 'Monocraft', monospace, sans-serif"

// Outgoing GUI interaction packets controlled by Send packets / Delay packets
const GUI_INTERACT_PKT_RE = /^(window_click|enchant_item|select_trade|craft_recipe_request|displayed_recipe|name_item|set_beacon_effect)$/
const GUI_CLOSE_PKT_RE = /^close_window$/

// Modal types in mcraft.fun (zardoy/minecraft-web-client) that are NOT inventory/container menus
const NON_INV_MODAL_RE = /^(chat|pause|option|setting|control|keybind|video|sound|audio|mod|server|main|login|auth|connect|disconnect|death|loading|resource|language|skin|debug|touch|gamepad|qr)/i

store.uiUtils ??= { expanded: false }

// ───────────────────────── Protocol Sync Id, Revision & Packet Control State ─────────────────────────
let sendPacketsEnabled = true
let delayPacketsEnabled = false
let delayedPackets = []         // [{ name, params, t }]
let bypassSelfHook = false
let suppressCloseUntil = 0
let suppressCloseWinId = -1

let lastKnownSyncId = 0
let lastKnownRevision = 0
const revisionsByWin = new Map() // windowId -> stateId (1.17.1+ revision)
const rawTitlesByWin = new Map() // windowId -> raw JSON string or object from open_window
let nextLegacyActionId = 1

let savedGui = null              // { winRef, id, revision, titleText, rawTitleJson, type, inventoryStart, slots, savedAt }
let savedViewerOpen = false
let chatOverlayActive = false

// Chat history & Tab-complete state
const sentChatHistory = []
let historyCursor = -1
let draftBeforeHistory = ''
let tabMatches = []
let tabIndex = 0
let lastTabPrefix = null

let hookedClient = null

const clonePacketParams = (params) => {
  if (!params || typeof params !== 'object') return params
  try {
    if (typeof structuredClone === 'function') return structuredClone(params)
  } catch { /* fallback */ }
  try {
    return JSON.parse(JSON.stringify(params))
  } catch {
    return { ...params }
  }
}

export const writeRawUiPacket = (name, params) => {
  const c = state.bot?._client
  if (!c?.write) return false
  bypassSelfHook = true
  try {
    c.write(name, params)
    return true
  } catch (err) {
    console.error(`[UiUtils] Failed writing ${name}:`, err)
    toast(`<b>UiUtils:</b> Packet error (${err?.message || name})`, 'off', 2600)
    return false
  } finally {
    bypassSelfHook = false
  }
}

export const flushDelayedPackets = (silent = false) => {
  const count = delayedPackets.length
  if (!count) return 0
  const batch = delayedPackets.splice(0, delayedPackets.length)
  let sent = 0
  for (let i = 0; i < batch.length; i++) {
    if (writeRawUiPacket(batch[i].name, batch[i].params)) sent++
  }
  if (!silent) {
    toast(`<b>UiUtils:</b> Sent <b>${sent}</b> queued GUI packet${sent === 1 ? '' : 's'}`, 'on', 2200)
  }
  syncUiPanelDom()
  return sent
}

export const resetPacketFlags = (silent = false) => {
  const flushed = delayPacketsEnabled && delayedPackets.length ? flushDelayedPackets(true) : 0
  delayedPackets.length = 0
  sendPacketsEnabled = true
  delayPacketsEnabled = false
  syncUiPanelDom()
  if (!silent) {
    toast(`<b>UiUtils:</b> Packet flags reset${flushed ? ` (flushed ${flushed})` : ''}`, 'info', 2000)
  }
}

// ───────────────────────── Passive S2C Packet Listeners (Exact Sync Id, Revision & Title JSON) ─────────────────────────
const onS2COpenWindow = (pkt) => {
  if (!pkt) return
  if (typeof pkt.windowId === 'number') {
    lastKnownSyncId = pkt.windowId
    suppressCloseUntil = 0
    if (pkt.windowTitle !== undefined) {
      rawTitlesByWin.set(pkt.windowId, pkt.windowTitle)
    }
  }
}

const onS2CHorseWindow = (pkt) => {
  if (!pkt) return
  if (typeof pkt.windowId === 'number') {
    lastKnownSyncId = pkt.windowId
    suppressCloseUntil = 0
  }
}

const onS2CWindowItems = (pkt) => {
  if (!pkt) return
  if (typeof pkt.windowId === 'number') lastKnownSyncId = pkt.windowId
  if (typeof pkt.stateId === 'number') {
    lastKnownRevision = pkt.stateId
    if (typeof pkt.windowId === 'number') revisionsByWin.set(pkt.windowId, pkt.stateId)
  }
}

const onS2CSetSlot = (pkt) => {
  if (!pkt) return
  if (typeof pkt.stateId === 'number') {
    lastKnownRevision = pkt.stateId
    if (typeof pkt.windowId === 'number' && pkt.windowId >= 0) {
      revisionsByWin.set(pkt.windowId, pkt.stateId)
    }
  }
}

const ensureS2CHooks = () => {
  const c = state.bot?._client
  if (!c || c === hookedClient) return
  unhookS2CHooks()
  if (typeof c.on === 'function') {
    c.on('open_window', onS2COpenWindow)
    c.on('open_horse_window', onS2CHorseWindow)
    c.on('horse_open_window', onS2CHorseWindow)
    c.on('window_items', onS2CWindowItems)
    c.on('set_slot', onS2CSetSlot)
    hookedClient = c
  }
}

const unhookS2CHooks = () => {
  if (hookedClient && typeof hookedClient.removeListener === 'function') {
    try {
      hookedClient.removeListener('open_window', onS2COpenWindow)
      hookedClient.removeListener('open_horse_window', onS2CHorseWindow)
      hookedClient.removeListener('horse_open_window', onS2CHorseWindow)
      hookedClient.removeListener('window_items', onS2CWindowItems)
      hookedClient.removeListener('set_slot', onS2CSetSlot)
    } catch { /* ignore */ }
  }
  hookedClient = null
}

// ───────────────────────── Detecting Open Inventory / Container / Fallback Menus in mcraft.fun ─────────────────────────
export const isInventoryMenuOpen = () => {
  const bot = state.bot
  if (!bot || state.guiOpen) return false
  if (savedViewerOpen || isFallbackWindowOpen()) return true

  const stack = Array.isArray(globalThis.activeModalStack)
    ? globalThis.activeModalStack
    : globalThis.watchedModalsFromHooks?.value

  if (Array.isArray(stack) && stack.length > 0) {
    const top = stack[stack.length - 1]
    const rt = String(top?.reactType ?? top?.type ?? '').trim()
    if (rt && NON_INV_MODAL_RE.test(rt)) return false
    if (rt) return true
  }

  return Boolean(bot.currentWindow)
}

const getActiveWindowInfo = () => {
  const bot = state.bot
  const fbWin = getActiveFallbackWindow()
  const win = fbWin ?? bot?.currentWindow ?? (savedViewerOpen && savedGui?.winRef ? savedGui.winRef : bot?.inventory)
  const syncId = typeof win?.id === 'number' ? win.id : (bot?.currentWindow ? lastKnownSyncId : 0)
  const revision =
    typeof win?.stateId === 'number' && win.stateId > 0 ? win.stateId
    : revisionsByWin.has(syncId) ? revisionsByWin.get(syncId)
    : typeof win?.stateId === 'number' ? win.stateId
    : lastKnownRevision

  const rawTitle = fbWin?.rawTitleJson ?? rawTitlesByWin.get(syncId) ?? win?.title ?? (syncId === 0 ? { translate: 'container.crafting' } : null)
  let titleJsonStr
  if (typeof rawTitle === 'string') {
    titleJsonStr = rawTitle
  } else if (rawTitle !== null && rawTitle !== undefined) {
    try { titleJsonStr = JSON.stringify(rawTitle) } catch { titleJsonStr = String(rawTitle) }
  } else {
    titleJsonStr = JSON.stringify({ text: syncId === 0 ? 'Crafting' : `Window ${syncId}` })
  }

  let plainTitle = fbWin?.titleText || (syncId === 0 ? 'Player Inventory' : `Window #${syncId}`)
  if (!fbWin?.titleText) {
    if (typeof rawTitle === 'string') {
      try {
        const parsed = JSON.parse(rawTitle)
        plainTitle = parsed?.text || parsed?.translate || rawTitle
      } catch {
        plainTitle = rawTitle
      }
    } else if (rawTitle && typeof rawTitle === 'object') {
      plainTitle = rawTitle.text || rawTitle.value?.text?.value || rawTitle.translate || plainTitle
    }
  }

  return { win, syncId, revision: revision ?? 0, titleJsonStr, plainTitle }
}

// ───────────────────────── Core UI-Utils Actions ─────────────────────────
export const closeWithoutPacket = () => {
  const bot = state.bot
  if (!bot) return
  const { syncId } = getActiveWindowInfo()

  // Block any outgoing `close_window` packet emitted by React modal unmount or Mineflayer cleanup
  suppressCloseWinId = syncId
  suppressCloseUntil = performance.now() + 650

  if (savedViewerOpen) {
    closeSavedGuiModal()
  }
  if (isFallbackWindowOpen()) {
    closeFallbackWindowLocally()
  }
  hideChatOverlay()

  // Detach client-side currentWindow without sending close_window so movement/crosshair resume immediately
  if (bot.currentWindow) {
    bot.currentWindow = null
  }

  let closedModal = false
  try {
    if (typeof globalThis.hideCurrentModal === 'function') {
      globalThis.hideCurrentModal()
      closedModal = true
    } else if (typeof globalThis.mcraft?.ui?.hideCurrentModal === 'function') {
      globalThis.mcraft.ui.hideCurrentModal()
      closedModal = true
    }
  } catch { /* fallback below */ }

  if (!closedModal && Array.isArray(globalThis.activeModalStack) && globalThis.activeModalStack.length > 0) {
    try { globalThis.activeModalStack.pop() } catch { /* ignore */ }
  }

  setTimeout(() => {
    if (!isInventoryMenuOpen() && !state.guiOpen) {
      try { gameCanvas()?.requestPointerLock?.()?.catch?.(() => {}) } catch { /* ignore */ }
    }
    syncUiPanelDom(true)
  }, 30)

  toast(`<b>UiUtils:</b> Closed GUI without packet (Sync Id <b>${syncId}</b>)`, 'info', 2400)
}

export const desyncWindow = () => {
  const { syncId } = getActiveWindowInfo()
  if (writeRawUiPacket('close_window', { windowId: syncId })) {
    toast(`<b>UiUtils:</b> Sent <code>close_window</code> (Sync Id <b>${syncId}</b>) while keeping GUI open`, 'warn', 2600)
  }
}

export const toggleSendPackets = () => {
  sendPacketsEnabled = !sendPacketsEnabled
  syncUiPanelDom(true)
  toast(`<b>UiUtils:</b> Send packets: <b style="color:${sendPacketsEnabled ? '#3ddc84' : '#ff5555'}">${sendPacketsEnabled}</b>`, sendPacketsEnabled ? 'on' : 'off', 1900)
  return sendPacketsEnabled
}

export const toggleDelayPackets = () => {
  delayPacketsEnabled = !delayPacketsEnabled
  if (!delayPacketsEnabled && delayedPackets.length > 0) {
    flushDelayedPackets(false)
  } else {
    toast(`<b>UiUtils:</b> Delay packets: <b style="color:${delayPacketsEnabled ? '#ffcc33' : '#3ddc84'}">${delayPacketsEnabled}</b>`, delayPacketsEnabled ? 'warn' : 'info', 1900)
  }
  syncUiPanelDom(true)
  return delayPacketsEnabled
}

const extractItemDisplayInfo = (it) => {
  if (!it) return null
  const custom = it.customName || it.displayName || it.name || 'Item'
  let cleanCustom = String(custom)
  if (cleanCustom.startsWith('{')) {
    try {
      const j = JSON.parse(cleanCustom)
      cleanCustom = j.text || (Array.isArray(j.extra) ? j.extra.map(x => x?.text || '').join('') : cleanCustom)
    } catch { /* keep raw */ }
  }
  return {
    slot: it.slot,
    type: it.type ?? it.id ?? 0,
    name: String(it.name || 'air').replace(/^minecraft:/, ''),
    displayName: cleanCustom,
    count: it.count ?? 1,
  }
}

export const saveCurrentGui = () => {
  const { win, syncId, revision, titleJsonStr, plainTitle } = getActiveWindowInfo()
  if (!win?.slots) {
    toast('<b>UiUtils:</b> No open GUI window to save', 'off', 2000)
    return null
  }
  savedGui = {
    winRef: state.bot?.currentWindow ?? win,
    id: syncId,
    revision,
    titleText: plainTitle,
    rawTitleJson: titleJsonStr,
    type: String(win.type ?? win.kind ?? 'inventory'),
    inventoryStart: typeof win.inventoryStart === 'number' ? win.inventoryStart : Math.max(0, win.slots.length - 36),
    slots: win.slots.map(extractItemDisplayInfo),
    savedAt: Date.now(),
  }
  syncUiPanelDom(true)
  toast(`<b>UiUtils:</b> Saved GUI <b>${plainTitle}</b> (Sync Id ${syncId}, ${win.slots.length} slots)`, 'on', 2400)
  return savedGui
}

export const disconnectAndSendPackets = () => {
  const count = delayedPackets.length
  if (count > 0) flushDelayedPackets(true)
  delayPacketsEnabled = false
  sendPacketsEnabled = true
  syncUiPanelDom(true)
  try {
    if (state.bot?._client?.end) state.bot._client.end('UiUtils disconnect')
    else state.bot?.quit?.('UiUtils disconnect')
  } catch { /* ignore */ }
  toast(`<b>UiUtils:</b> Flushed <b>${count}</b> packet${count === 1 ? '' : 's'} & disconnected`, 'warn', 2800)
}

export const fabricateWindowClickPacket = ({ syncId, revision, slot, button, mode }) => {
  const wId = Number.isFinite(Number(syncId)) ? Number(syncId) : 0
  const rev = Number.isFinite(Number(revision)) ? Number(revision) : 0
  const sl = Number.isFinite(Number(slot)) ? Number(slot) : 0
  const btn = Number.isFinite(Number(button)) ? Number(button) : 0
  const md = Number.isFinite(Number(mode)) ? Number(mode) : 0

  const emptySlot = { blockId: -1, present: false, itemCount: 0 }
  const payload = {
    windowId: wId,
    stateId: rev,
    slot: sl,
    mouseButton: btn,
    action: nextLegacyActionId++,
    mode: md,
    changedSlots: [],
    cursorItem: emptySlot,
    item: emptySlot,
  }

  if (writeRawUiPacket('window_click', payload)) {
    toast(`<b>UiUtils:</b> Sent <code>window_click</code> (win=${wId}, rev=${rev}, slot=${sl}, btn=${btn}, mode=${md})`, 'purple', 2500)
    return true
  }
  return false
}

export const copyGuiTitleJson = () => {
  const { syncId, revision, titleJsonStr } = getActiveWindowInfo()
  try { navigator.clipboard?.writeText?.(titleJsonStr)?.catch?.(() => {}) } catch { /* ignore */ }
  const preview = titleJsonStr.length > 68 ? titleJsonStr.slice(0, 65) + '...' : titleJsonStr
  toast(`<b>UiUtils:</b> Copied Title JSON (Sync ${syncId}, Rev ${revision}):<br><span style="color:#aeb4bc;font-family:monospace">${preview.replace(/</g, '&lt;')}</span>`, 'on', 3000)
  return titleJsonStr
}

export const sendInventoryChatMessage = (rawText) => {
  const msg = String(rawText ?? '').trim()
  if (!msg || !state.bot) return false

  sentChatHistory.push(msg)
  if (sentChatHistory.length > 100) sentChatHistory.shift()
  historyCursor = -1
  draftBeforeHistory = ''

  try {
    state.bot.chat(msg)
    return true
  } catch (err) {
    console.error('[UiUtils] Chat send failed:', err)
    return false
  }
}

// ───────────────────────── Authentic UI-Utils DOM (Matching Fabric UI-Utils Look) & Seamless Enter-to-Chat ─────────────────────────
let rootEl = null
let collapsedBtnEl = null
let expandedWrapEl = null
let syncLineEl = null
let revLineEl = null
let btnSendPkts = null
let btnDelayPkts = null
let btnOpenSaved = null
let fabFormEl = null
let fabInputs = {}
let panelChatInputEl = null

let chatWrapEl = null
let chatInputEl = null
let savedModalEl = null
let lastPanelSig = ''

// Authentic Minecraft stone widget button: uniform 172px minimum width AND width:max-content so long labels
// like "Disconnect and send packets" automatically widen with full 12px padding and NEVER overflow!
const MC_BTN_BASE_BG = 'linear-gradient(180deg, #787878 0%, #6d6d6d 52%, #636363 100%)'
const MC_BTN_BASE_SHADOW = 'inset 2px 2px 0 #aaaaaa, inset -2px -2px 0 #383838'
const MC_BTN_HOVER_BG = 'linear-gradient(180deg, #838dc4 0%, #737cb0 100%)'
const MC_BTN_HOVER_SHADOW = 'inset 2px 2px 0 #bec7f5, inset -2px -2px 0 #424869'

const MC_BTN_STYLE = `
  display:inline-flex;align-items:center;justify-content:center;
  box-sizing:border-box;min-width:172px;width:max-content;max-width:calc(100vw - 24px);
  min-height:26px;padding:5px 12px;text-align:center;
  background:${MC_BTN_BASE_BG};color:#e8e8e8;
  font-family:${MC_FONT};font-size:12px;font-weight:400;line-height:1.2;letter-spacing:0.1px;
  border:1.5px solid #000000;box-shadow:${MC_BTN_BASE_SHADOW};
  text-shadow:1.5px 1.5px 0 #242424;cursor:pointer;user-select:none;white-space:nowrap;
`

const styleMcBtnHover = (btn) => {
  btn.addEventListener('mouseenter', () => {
    btn.style.background = MC_BTN_HOVER_BG
    btn.style.boxShadow = MC_BTN_HOVER_SHADOW
    btn.style.borderColor = '#ffffff'
  })
  btn.addEventListener('mouseleave', () => {
    btn.style.background = MC_BTN_BASE_BG
    btn.style.boxShadow = MC_BTN_BASE_SHADOW
    btn.style.borderColor = '#000000'
  })
}

const mkMcButton = (label, titleTip, onClick) => {
  const b = document.createElement('button')
  b.type = 'button'
  b.textContent = label
  if (titleTip) b.title = titleTip
  b.style.cssText = MC_BTN_STYLE
  styleMcBtnHover(b)
  b.addEventListener('click', (e) => {
    e.stopPropagation()
    onClick(e)
  })
  return b
}

const closeSavedGuiModal = () => {
  savedViewerOpen = false
  if (savedModalEl) savedModalEl.style.display = 'none'
  syncUiPanelDom(true)
}

export const openSavedGuiModal = () => {
  if (!savedGui) {
    toast('<b>UiUtils:</b> Save a GUI first with <b>Save GUI</b>', 'warn', 2200)
    return
  }
  ensureDom()
  if (state.bot && savedGui.winRef && savedGui.id !== 0) {
    state.bot.currentWindow = savedGui.winRef
  }
  savedViewerOpen = true
  exitPointerLockSilently()
  renderSavedGuiModal()
  syncUiPanelDom(true)
}

const toggleSavedGuiModal = () => {
  if (savedViewerOpen) closeSavedGuiModal()
  else openSavedGuiModal()
}

const renderSavedGuiModal = () => {
  if (!savedModalEl || !savedGui) return
  savedModalEl.textContent = ''
  savedModalEl.style.display = 'block'

  const header = document.createElement('div')
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:7px;padding-bottom:5px;border-bottom:1px solid #3a3a3a'
  const titleSpan = document.createElement('span')
  titleSpan.style.cssText = 'color:#fff;font-size:12.5px;text-shadow:1.5px 1.5px 0 #222'
  titleSpan.textContent = `${savedGui.titleText} (Sync Id: ${savedGui.id}, Rev: ${savedGui.revision})`
  const closeBtn = mkMcButton('Close', 'Closes the saved GUI viewer locally (no packet sent).', () => closeSavedGuiModal())
  closeBtn.style.minWidth = '0'
  closeBtn.style.padding = '3px 9px'
  closeBtn.style.minHeight = '22px'
  closeBtn.style.fontSize = '11px'
  header.append(titleSpan, closeBtn)

  const hint = document.createElement('div')
  hint.style.cssText = 'font-size:11px;color:#b8bec6;margin-bottom:6px'
  hint.textContent = 'Left-click: Pickup (mode 0) : Shift+Click: Quick Move (mode 1) : Right-click: Half/Btn 1'

  const grid = document.createElement('div')
  const sz = 34
  grid.style.cssText = `display:grid;grid-template-columns:repeat(9,${sz}px);gap:0;background:#8b8b8b;padding:4px;border:2px solid #000`

  for (let idx = 0; idx < savedGui.slots.length; idx++) {
    const it = savedGui.slots[idx]
    const cell = document.createElement('div')
    const isContainerPart = idx < savedGui.inventoryStart
    cell.style.cssText = `
      position:relative;width:${sz}px;height:${sz}px;box-sizing:border-box;
      background:${isContainerPart ? '#8b8b8b' : '#7b7b7b'};
      border-top:2px solid #373737;border-left:2px solid #373737;
      border-right:2px solid #ffffff;border-bottom:2px solid #ffffff;
      display:flex;align-items:center;justify-content:center;cursor:pointer;
    `
    cell.title = it ? `[Slot ${idx}] ${it.displayName} (${it.name} x${it.count})` : `[Slot ${idx}] Empty`

    if (it) {
      const urls = getIconUrls(it.name)
      const img = document.createElement('img')
      let uIdx = 0
      img.src = urls[0]
      img.style.cssText = 'width:24px;height:24px;image-rendering:pixelated;object-fit:contain;pointer-events:none'

      const fb = document.createElement('div')
      fb.style.cssText = `display:none;width:22px;height:22px;background:${blockColor(it.name)};border:1px solid #000;align-items:center;justify-content:center;font-size:8px;color:#fff`
      fb.textContent = it.name.slice(0, 3).toUpperCase()

      img.addEventListener('error', () => {
        uIdx++
        if (uIdx < urls.length) img.src = urls[uIdx]
        else { img.style.display = 'none'; fb.style.display = 'flex' }
      })

      cell.append(img, fb)
      if (it.count > 1) {
        const cnt = document.createElement('span')
        cnt.style.cssText = 'position:absolute;right:2px;bottom:1px;font-size:11px;color:#fff;text-shadow:1.5px 1.5px 0 #202020;line-height:1;pointer-events:none'
        cnt.textContent = String(it.count)
        cell.appendChild(cnt)
      }
    } else {
      const num = document.createElement('span')
      num.style.cssText = 'font-size:8px;color:rgba(0,0,0,0.38);pointer-events:none'
      num.textContent = String(idx)
      cell.appendChild(num)
    }

    cell.addEventListener('click', (e) => {
      e.stopPropagation()
      fabricateWindowClickPacket({
        syncId: savedGui.id,
        revision: getActiveWindowInfo().revision || savedGui.revision,
        slot: idx,
        button: 0,
        mode: e.shiftKey ? 1 : 0,
      })
    })
    cell.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      fabricateWindowClickPacket({
        syncId: savedGui.id,
        revision: getActiveWindowInfo().revision || savedGui.revision,
        slot: idx,
        button: 1,
        mode: e.shiftKey ? 1 : 0,
      })
    })
    grid.appendChild(cell)
  }

  savedModalEl.append(header, hint, grid)
}

const openChatOverlay = (initialText = '') => {
  ensureDom()
  chatOverlayActive = true
  chatWrapEl.style.display = 'block'
  chatInputEl.value = initialText
  chatInputEl.focus()
  const len = chatInputEl.value.length
  try { chatInputEl.setSelectionRange(len, len) } catch { /* ignore */ }
}

const hideChatOverlay = () => {
  chatOverlayActive = false
  lastTabPrefix = null
  historyCursor = -1
  if (chatInputEl) {
    chatInputEl.value = ''
    if (document.activeElement === chatInputEl) chatInputEl.blur()
  }
  if (chatWrapEl) chatWrapEl.style.display = 'none'
}

const ensureDom = () => {
  if (rootEl && document.body.contains(rootEl)) return

  // 1. Authentic Top-Left UI-Utils Overlay (mimics Fabric UI-Utils mod layout 1:1)
  rootEl = document.createElement('div')
  rootEl.id = 'mg-ui-utils'
  rootEl.style.cssText = `
    position:fixed;top:6px;left:6px;z-index:2147482950;display:none;
    font-family:${MC_FONT};color:#ffffff;user-select:none;
  `
  for (const ev of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'contextmenu', 'wheel']) {
    rootEl.addEventListener(ev, (e) => e.stopPropagation())
  }

  // Discreet stone toggle button when UI-Utils is collapsed
  collapsedBtnEl = mkMcButton('UI-Utils', 'Show UI-Utils container & packet menu.', () => {
    store.uiUtils.expanded = true
    save()
    syncUiPanelDom(true)
  })
  collapsedBtnEl.style.minWidth = '0'
  collapsedBtnEl.style.minHeight = '22px'
  collapsedBtnEl.style.padding = '3px 9px'
  collapsedBtnEl.style.fontSize = '11px'

  // Expanded two-column layout matching test.webp:
  //   Left column: vertical stack of Minecraft stone buttons + blank black text input underneath
  //   Right column: Sync Id: X stacked above Revision: Y + compact Hide button
  expandedWrapEl = document.createElement('div')
  expandedWrapEl.style.cssText = 'display:none;align-items:flex-start;gap:26px'

  const leftCol = document.createElement('div')
  leftCol.style.cssText = 'display:flex;flex-direction:column;gap:7px;align-items:flex-start'

  const btnCloseNoPkt = mkMcButton(
    'Close without packet',
    'Closes the GUI locally without sending close_window (server keeps container open).',
    () => closeWithoutPacket()
  )
  const btnDesync = mkMcButton(
    'De-sync',
    'Sends close_window to the server while keeping this GUI open on your screen.',
    () => desyncWindow()
  )
  btnSendPkts = mkMcButton(
    'Send packets: true',
    'Toggle whether GUI clicks and closes send packets to the server.',
    () => toggleSendPackets()
  )
  btnDelayPkts = mkMcButton(
    'Delay packets: false',
    'Queues GUI click packets in memory when true; flushes all queued packets in order when toggled back to false.',
    () => toggleDelayPackets()
  )
  const btnSaveGui = mkMcButton(
    'Save GUI',
    'Snapshots the open window (Sync Id, Revision, title, and slots) so you can reopen and click it anytime.',
    () => saveCurrentGui()
  )
  btnOpenSaved = mkMcButton(
    'Load saved GUI',
    'Reopens your last saved GUI snapshot on screen.',
    () => toggleSavedGuiModal()
  )
  const btnDiscSend = mkMcButton(
    'Disconnect and send packets',
    'Flushes all queued delayed packets to the server and immediately disconnects.',
    () => disconnectAndSendPackets()
  )
  const btnFabToggle = mkMcButton(
    'Fabricate packet',
    'Toggle custom window_click packet sender pre-filled with the active Sync Id and Revision.',
    () => {
      const open = fabFormEl.style.display !== 'none'
      if (!open) {
        const info = getActiveWindowInfo()
        fabInputs.syncId.value = String(info.syncId)
        fabInputs.revision.value = String(info.revision)
      }
      fabFormEl.style.display = open ? 'none' : 'flex'
    }
  )
  const btnCopyTitle = mkMcButton(
    'Copy GUI Title JSON',
    'Copies the raw JSON title component of the open GUI window to your clipboard.',
    () => copyGuiTitleJson()
  )

  // Inline Fabricate Packet builder card
  fabFormEl = document.createElement('div')
  fabFormEl.style.cssText = 'display:none;flex-direction:column;gap:5px;min-width:196px;width:max-content;padding:7px;background:rgba(16,16,18,0.94);border:1.5px solid #000;font-size:11px'
  const mkFabField = (lbl, defVal) => {
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px'
    const sp = document.createElement('span')
    sp.style.color = '#d8d8d8'
    sp.textContent = lbl
    const inp = document.createElement('input')
    inp.type = 'number'
    inp.value = String(defVal)
    inp.style.cssText = `width:78px;background:#000;color:#fff;border:1px solid #a0a0a0;padding:2px 5px;font-family:${MC_FONT};font-size:11px`
    row.append(sp, inp)
    fabFormEl.appendChild(row)
    return inp
  }
  fabInputs.syncId = mkFabField('Sync Id', 0)
  fabInputs.revision = mkFabField('Revision', 0)
  fabInputs.slot = mkFabField('Slot', 0)
  fabInputs.button = mkFabField('Button', 0)

  const modeRow = document.createElement('div')
  modeRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px'
  const modeLbl = document.createElement('span')
  modeLbl.style.color = '#d8d8d8'
  modeLbl.textContent = 'Mode'
  const modeSel = document.createElement('select')
  modeSel.style.cssText = `width:118px;background:#000;color:#fff;border:1px solid #a0a0a0;padding:2px 4px;font-family:${MC_FONT};font-size:10.5px`
  ;[
    ['0', '0: Pickup'],
    ['1', '1: Shift-Click'],
    ['2', '2: Hotbar Swap'],
    ['3', '3: Clone'],
    ['4', '4: Drop'],
    ['5', '5: Drag'],
    ['6', '6: Pickup All'],
  ].forEach(([val, txt]) => {
    const o = document.createElement('option')
    o.value = val
    o.textContent = txt
    modeSel.appendChild(o)
  })
  modeRow.append(modeLbl, modeSel)
  fabFormEl.appendChild(modeRow)
  fabInputs.mode = modeSel

  const sendFabBtn = mkMcButton('Send packet', 'Dispatches the fabricated window_click packet now.', () => {
    fabricateWindowClickPacket({
      syncId: fabInputs.syncId.value,
      revision: fabInputs.revision.value,
      slot: fabInputs.slot.value,
      button: fabInputs.button.value,
      mode: fabInputs.mode.value,
    })
  })
  sendFabBtn.style.minWidth = '100%'
  sendFabBtn.style.minHeight = '24px'
  sendFabBtn.style.padding = '4px 8px'
  fabFormEl.appendChild(sendFabBtn)

  // Blank black chat/command input box right under Copy GUI Title JSON (exact UI-Utils box from test.webp!)
  panelChatInputEl = document.createElement('input')
  panelChatInputEl.id = 'mg-uiutils-chat-box'
  panelChatInputEl.type = 'text'
  panelChatInputEl.placeholder = ''
  panelChatInputEl.spellcheck = false
  panelChatInputEl.autocomplete = 'off'
  panelChatInputEl.style.cssText = `
    box-sizing:border-box;width:196px;height:26px;padding:4px 7px;margin-top:2px;
    background:#000000;color:#ffffff;font-family:${MC_FONT};font-size:12px;
    border:1.5px solid #a0a0a0;outline:1.5px solid #000000;
  `

  leftCol.append(
    btnCloseNoPkt,
    btnDesync,
    btnSendPkts,
    btnDelayPkts,
    btnSaveGui,
    btnOpenSaved,
    btnDiscSend,
    btnFabToggle,
    fabFormEl,
    btnCopyTitle,
    panelChatInputEl
  )

  const rightCol = document.createElement('div')
  rightCol.style.cssText = 'display:flex;flex-direction:column;gap:14px;padding-top:3px;align-items:flex-start'

  syncLineEl = document.createElement('div')
  syncLineEl.style.cssText = 'font-size:12.5px;color:#ffffff;text-shadow:1.5px 1.5px 0 #242424;white-space:nowrap'

  revLineEl = document.createElement('div')
  revLineEl.style.cssText = 'font-size:12.5px;color:#ffffff;text-shadow:1.5px 1.5px 0 #242424;white-space:nowrap'

  const hideUiBtn = mkMcButton('Hide UI-Utils', 'Collapse UI-Utils menu.', () => {
    store.uiUtils.expanded = false
    save()
    syncUiPanelDom(true)
  })
  hideUiBtn.style.minWidth = '0'
  hideUiBtn.style.minHeight = '22px'
  hideUiBtn.style.padding = '3px 9px'
  hideUiBtn.style.fontSize = '11px'

  rightCol.append(syncLineEl, revLineEl, hideUiBtn)
  expandedWrapEl.append(leftCol, rightCol)
  rootEl.append(collapsedBtnEl, expandedWrapEl)
  document.body.appendChild(rootEl)

  // 2. Invisible-Until-Enter Vanilla Bottom Chat Line (zero permanent GUI clutter, completely blank input!)
  chatWrapEl = document.createElement('div')
  chatWrapEl.id = 'mg-inv-chat'
  chatWrapEl.style.cssText = `
    position:fixed;left:4px;right:4px;bottom:4px;z-index:2147482975;display:none;
    font-family:${MC_FONT};
  `
  for (const ev of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'contextmenu']) {
    chatWrapEl.addEventListener(ev, (e) => e.stopPropagation())
  }

  chatInputEl = document.createElement('input')
  chatInputEl.id = 'mg-inv-chat-input'
  chatInputEl.type = 'text'
  chatInputEl.placeholder = ''
  chatInputEl.spellcheck = false
  chatInputEl.autocomplete = 'off'
  chatInputEl.style.cssText = `
    box-sizing:border-box;width:100%;height:24px;padding:3px 7px;
    background:rgba(0,0,0,0.78);color:#ffffff;
    border:1px solid rgba(255,255,255,0.16);outline:none;
    font-family:${MC_FONT};font-size:12.5px;text-shadow:1px 1px 0 #181818;
  `
  chatInputEl.addEventListener('blur', () => {
    if (chatOverlayActive && !chatInputEl.value) {
      hideChatOverlay()
    }
  })
  chatWrapEl.appendChild(chatInputEl)
  document.body.appendChild(chatWrapEl)

  // 3. Centered Saved GUI Inspector Modal
  savedModalEl = document.createElement('div')
  savedModalEl.id = 'mg-saved-gui-modal'
  savedModalEl.style.cssText = `
    position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147482970;
    display:none;padding:10px;background:#c6c6c6;color:#222;
    border:2px solid #000;box-shadow:inset 2px 2px 0 #fff, inset -2px -2px 0 #555, 0 8px 28px rgba(0,0,0,0.75);
    font-family:${MC_FONT};
  `
  for (const ev of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'contextmenu', 'wheel']) {
    savedModalEl.addEventListener(ev, (e) => e.stopPropagation())
  }
  document.body.appendChild(savedModalEl)
}

const syncUiPanelDom = (force = false) => {
  if (!uiUtils.enabled || !state.bot) {
    if (lastPanelSig !== 'off') {
      lastPanelSig = 'off'
      if (rootEl) rootEl.style.display = 'none'
      hideChatOverlay()
      if (savedModalEl) savedModalEl.style.display = 'none'
    }
    return
  }

  const invOpen = isInventoryMenuOpen()
  if (!invOpen && chatOverlayActive) {
    hideChatOverlay()
  }

  const { syncId, revision } = invOpen ? getActiveWindowInfo() : { syncId: 0, revision: 0 }
  const sig = `${invOpen}|${store.uiUtils.expanded}|${uiUtils.s.showToggleBtn}|${syncId}|${revision}|${sendPacketsEnabled}|${delayPacketsEnabled}|${delayedPackets.length}|${savedGui?.savedAt ?? 0}|${savedViewerOpen}`
  if (!force && sig === lastPanelSig) return
  lastPanelSig = sig

  ensureDom()

  const minimapEl = document.getElementById('mg-scanner-minimap')
  const minimapDefaultBlocking = minimapEl && minimapEl.style.display !== 'none' && !store.scannerMinimap?.custom
  const topPx = minimapDefaultBlocking ? (36 + (minimapEl.offsetHeight || 276) + 8) : 6
  rootEl.style.top = `${topPx}px`

  const hasActiveOverride = !sendPacketsEnabled || delayPacketsEnabled || delayedPackets.length > 0
  if (invOpen && (uiUtils.s.showToggleBtn || hasActiveOverride)) {
    rootEl.style.display = 'block'
    const exp = Boolean(store.uiUtils.expanded)
    collapsedBtnEl.style.display = exp ? 'none' : 'inline-flex'
    expandedWrapEl.style.display = exp ? 'flex' : 'none'

    if (!exp) {
      const badge = delayedPackets.length > 0 ? ` (${delayedPackets.length})` : (!sendPacketsEnabled ? ' (Off)' : '')
      collapsedBtnEl.textContent = `UI-Utils${badge}`
    } else {
      syncLineEl.textContent = `Sync Id: ${syncId}`
      revLineEl.textContent = delayedPackets.length > 0
        ? `Revision: ${revision} (Queued: ${delayedPackets.length})`
        : `Revision: ${revision}`

      btnSendPkts.textContent = `Send packets: ${sendPacketsEnabled}`
      btnSendPkts.style.color = sendPacketsEnabled ? '#e8e8e8' : '#ff8888'

      btnDelayPkts.textContent = delayedPackets.length > 0
        ? `Delay packets: ${delayPacketsEnabled} (${delayedPackets.length})`
        : `Delay packets: ${delayPacketsEnabled}`
      btnDelayPkts.style.color = delayPacketsEnabled ? '#ffe066' : '#e8e8e8'

      btnOpenSaved.style.display = savedGui ? 'inline-flex' : 'none'
      if (savedGui) {
        btnOpenSaved.textContent = savedViewerOpen ? 'Hide saved GUI' : `Load saved GUI (Id ${savedGui.id})`
      }
    }
  } else {
    rootEl.style.display = 'none'
  }
}

// ───────────────────────── Capture-Phase Key Isolation & Enter / T / Slash Chat Trigger ─────────────────────────
const handleTabCompleteOnInput = (inp) => {
  if (!inp || !state.bot) return
  const val = inp.value
  const spIdx = val.lastIndexOf(' ')
  const token = val.slice(spIdx + 1)
  const lower = token.toLowerCase()

  if (lastTabPrefix === null || !tabMatches.length || token !== tabMatches[tabIndex]) {
    lastTabPrefix = lower
    if (spIdx === -1 && token.startsWith('.')) {
      const q = lower.slice(1)
      tabMatches = COMMAND_NAMES.filter(c => c.startsWith(q)).map(c => '.' + c)
    } else {
      const players = Object.keys(state.bot.players ?? {})
      tabMatches = players.filter(p => p.toLowerCase().startsWith(lower))
    }
    tabIndex = 0
  } else {
    tabIndex = (tabIndex + 1) % tabMatches.length
  }

  if (tabMatches.length > 0) {
    inp.value = (spIdx >= 0 ? val.slice(0, spIdx + 1) : '') + tabMatches[tabIndex]
  }
}

const isOurChatInputFocused = () => {
  const a = document.activeElement
  return Boolean(a && (a === chatInputEl || a === panelChatInputEl))
}

window.addEventListener('keydown', (e) => {
  if (!uiUtils?.enabled || !state.bot || state.guiOpen) return

  // 1. When typing inside either the Enter chat bar OR the UI-Utils blank black box:
  //    isolate ALL keys from mcraft.fun so E / 1-9 / Q / WASD / Esc never affect inventory!
  if (isOurChatInputFocused()) {
    const activeInp = document.activeElement
    e.stopPropagation()
    e.stopImmediatePropagation()

    if (e.code === 'Escape') {
      e.preventDefault()
      if (activeInp === chatInputEl) hideChatOverlay()
      else activeInp.blur()
      return
    }
    if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      e.preventDefault()
      if (activeInp.value.trim()) {
        sendInventoryChatMessage(activeInp.value)
        activeInp.value = ''
      }
      lastTabPrefix = null
      if (activeInp === chatInputEl) hideChatOverlay()
      else activeInp.blur()
      return
    }
    if (e.code === 'ArrowUp') {
      e.preventDefault()
      if (!sentChatHistory.length) return
      if (historyCursor === -1) {
        draftBeforeHistory = activeInp.value
        historyCursor = sentChatHistory.length - 1
      } else if (historyCursor > 0) {
        historyCursor--
      }
      activeInp.value = sentChatHistory[historyCursor] ?? ''
      return
    }
    if (e.code === 'ArrowDown') {
      e.preventDefault()
      if (historyCursor === -1) return
      if (historyCursor < sentChatHistory.length - 1) {
        historyCursor++
        activeInp.value = sentChatHistory[historyCursor] ?? ''
      } else {
        historyCursor = -1
        activeInp.value = draftBeforeHistory
      }
      return
    }
    if (e.code === 'Tab') {
      e.preventDefault()
      handleTabCompleteOnInput(activeInp)
      return
    }
    lastTabPrefix = null
    return
  }

  // 2. When an inventory menu is open and the user is NOT focused in another input (e.g. Creative search / Anvil rename):
  //    Pressing `Enter`, `T`, or `/` opens the clean, blank single-line chat input immediately!
  if (uiUtils.s.chatInInv && isInventoryMenuOpen() && !isTyping() && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'KeyT' || e.code === 'Slash') {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      openChatOverlay(e.code === 'Slash' ? '/' : '')
    }
  }
}, true)

for (const evName of ['keyup', 'keypress']) {
  window.addEventListener(evName, (e) => {
    if (isOurChatInputFocused()) {
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
  }, true)
}

// ───────────────────────── Module Definition ─────────────────────────
const uiUtils = defineModule({
  id: 'ui-utils', name: 'UiUtils', category: 'World', default: true, bind: null,
  description: 'UI-Utils packet debugger & inventory chat (Enter / T / /)',
  settings: [
    { key: 'chatInInv', name: 'Chat in inventory', type: 'bool', default: true, description: 'Chat & commands inside open inventories (Enter / T / /)' },
    { key: 'showToggleBtn', name: 'Show UI-Utils button', type: 'bool', default: true, description: 'Top-left UI-Utils toggle in containers' },
    { key: 'restoreBind', name: 'Open saved GUI key', type: 'bind', default: null, description: 'Hotkey to reopen saved GUI', onPress: () => toggleSavedGuiModal() },
    { name: 'Saved GUI viewer', type: 'button', text: 'Open saved GUI', description: 'Reopen stored GUI snapshot', action: () => openSavedGuiModal() },
    { name: 'Packet controls', type: 'button', text: 'Reset packet flags', description: 'Re-enable packet send & flush delayed queue', action: () => resetPacketFlags(false) },
  ],
  info: () => {
    if (!sendPacketsEnabled) return 'NoSend'
    if (delayPacketsEnabled) return `Delay(${delayedPackets.length})`
    return ''
  },
  onChange: () => syncUiPanelDom(true),
  onAttach: () => { delayedPackets.length = 0; sendPacketsEnabled = true; delayPacketsEnabled = false; ensureS2CHooks(); syncUiPanelDom(true) },
  onEnable: () => { ensureS2CHooks(); syncUiPanelDom(true) },
  onDisable: () => {
    resetPacketFlags(true)
    closeSavedGuiModal()
    hideChatOverlay()
    syncUiPanelDom(true)
  },
  onDetach: () => {
    unhookS2CHooks()
    delayedPackets.length = 0
    sendPacketsEnabled = true
    delayPacketsEnabled = false
    closeSavedGuiModal()
    hideChatOverlay()
    syncUiPanelDom(true)
  },
  botEvents: {
    windowOpen: (_m, win) => {
      ensureS2CHooks()
      if (typeof win?.id === 'number') lastKnownSyncId = win.id
      if (typeof win?.stateId === 'number') {
        lastKnownRevision = win.stateId
        revisionsByWin.set(win.id, win.stateId)
      }
      syncUiPanelDom(true)
    },
    windowClose: () => {
      setTimeout(() => syncUiPanelDom(true), 20)
    },
  },
  onFrame: () => {
    ensureS2CHooks()
    syncUiPanelDom(false)
  },
  onPacketOut: (_m, name, params) => {
    if (bypassSelfHook) return

    // Always block close_window during an intentional `Close without packet` action
    if (GUI_CLOSE_PKT_RE.test(name) && performance.now() < suppressCloseUntil && (params?.windowId === undefined || params.windowId === suppressCloseWinId)) {
      return false
    }

    if (GUI_INTERACT_PKT_RE.test(name) || GUI_CLOSE_PKT_RE.test(name)) {
      if (!sendPacketsEnabled) {
        return false
      }
      if (delayPacketsEnabled) {
        delayedPackets.push({ name, params: clonePacketParams(params), t: Date.now() })
        syncUiPanelDom(true)
        return false
      }
    }
  },
})

export default uiUtils
