import { defineModule, modules } from '../core/module.js'
import { state, clamp, hash } from '../core/state.js'
import { store, save } from '../core/store.js'
import { T, PRESETS, applyTheme } from '../core/theme.js'
import { rebuildWindows } from '../core/gui.js'
import { on } from '../core/bus.js'
import { applyMinimapPosition } from './scanner/minimap.js'

// One-time migration so the new defaults (top-right HUD, align Right, rainbow speed 0.1) apply immediately
if (!store._otterDefaultsV1) {
  store._otterDefaultsV1 = true
  store.hud = { x: 10, right: 10, y: 10 }
  if (store.modules?.['active-modules']?.settings) {
    const s = store.modules['active-modules'].settings
    s.align = 'Right'
    s.rainbow = true
    s.rainbowSpeed = 0.1
    s.sort = 'Longest'
  }
  if (store.modules?.['client-theme']?.settings) {
    delete store.modules['client-theme'].settings.logoRainbow
  }
  save()
}

store.hud.right ??= 10
store.hud.x ??= 10
store.hud.y ??= 10

// ───────────────────────── OtterClient Top-Left Title ─────────────────────────
const logo = document.createElement('div')
logo.id = 'mg-logo'
logo.textContent = 'OtterClient'
document.body.appendChild(logo)

// ───────────────────────── Active Modules HUD ─────────────────────────
const hud = document.createElement('div')
hud.id = 'mg-hud'
hud.style.display = 'none'
document.body.appendChild(hud)

let lastLogoSig = ''
let lastPosSig = ''
let lastDomSig = ''
let cachedNameSpans = []
let cachedLastHues = []
let lastRainbowTick = 0

// ───────────────────────── MODULE: Theme / Client Look ─────────────────────────
export const themeMod = defineModule({
  id: 'client-theme', name: 'Theme', category: 'HUD', default: true,
  description: 'GUI colors, font size, opacity & watermark',
  settings: [
    { key: 'preset', name: 'Color theme', type: 'enum', values: Object.keys(PRESETS), default: 'Emerald Green', description: 'Accent & active module palette' },
    { key: 'fontSize', name: 'Font size', type: 'number', min: 12, max: 20, step: 1, default: 15, description: 'GUI & HUD base font size' },
    { key: 'opacity', name: 'Window opacity', type: 'number', min: 0.5, max: 1.0, step: 0.05, default: 0.85, description: 'ClickGUI panel alpha' },
    { key: 'showLogo', name: 'Show title', type: 'enum', values: ['Always', 'GUI Only', 'Off'], default: 'Always', description: 'Top-left watermark visibility' },
    { key: 'logoColor', name: 'Title color', type: 'enum', values: ['White', 'Black', 'Theme'], default: 'White', description: 'Top-left watermark color' },
    { name: 'Reset window positions', type: 'button', text: 'Reset layout', description: 'Restore default window, HUD & minimap positions', action: () => {
      store.windows = {}
      store.hud = { x: 10, right: 10, y: 10 }
      delete store.scannerMinimap
      save()
      lastPosSig = ''
      rebuildWindows()
      updateHud(true)
      applyMinimapPosition()
    } },
  ],
  onChange: () => {
    syncTheme()
    lastLogoSig = ''
    lastDomSig = ''
    updateHud(true)
    applyMinimapPosition()
  },
  onEnable: () => { syncTheme(); lastLogoSig = ''; lastDomSig = ''; updateHud(true); applyMinimapPosition() },
  onDisable: () => { syncTheme(); lastLogoSig = ''; lastDomSig = ''; updateHud(true); applyMinimapPosition() },
})

const syncTheme = () => {
  applyTheme({
    preset: themeMod.s.preset,
    fontSize: themeMod.s.fontSize,
    opacity: themeMod.s.opacity,
  })
}
syncTheme()

const updateLogo = () => {
  const mode = themeMod.s.showLogo
  const visible = mode === 'Always' ? Boolean(state.bot || state.guiOpen)
    : mode === 'GUI Only' ? state.guiOpen
    : false

  const sig = `${visible}|${themeMod.s.logoColor}|${T.accent}`
  if (sig === lastLogoSig) return
  lastLogoSig = sig

  if (!visible) {
    logo.style.display = 'none'
    return
  }
  logo.style.display = 'block'

  if (themeMod.s.logoColor === 'Black') {
    logo.style.color = '#111111'
    logo.style.textShadow = '1px 1px 0 rgba(255,255,255,.35)'
  } else if (themeMod.s.logoColor === 'Theme') {
    logo.style.color = T.accent
    logo.style.textShadow = '2px 2px 0 rgba(0,0,0,.9)'
  } else {
    logo.style.color = '#ffffff'
    logo.style.textShadow = '2px 2px 0 rgba(0,0,0,.9)'
  }
}

const applyHudPosition = () => {
  const align = hudMod.s.align
  const maxX = Math.max(10, (innerWidth || 1280) - 40)
  const maxY = Math.max(10, (innerHeight || 720) - 24)
  const top = clamp(store.hud.y ?? 10, 0, maxY)
  const x = clamp(store.hud.x ?? 10, 0, maxX)
  const right = clamp(store.hud.right ?? 10, 0, maxX)
  const sig = `${align}|${top}|${x}|${right}`
  if (sig === lastPosSig) return
  lastPosSig = sig

  hud.style.top = top + 'px'
  if (align === 'Right') {
    hud.style.left = 'auto'
    hud.style.right = right + 'px'
    hud.style.textAlign = 'right'
  } else {
    hud.style.right = 'auto'
    hud.style.left = x + 'px'
    hud.style.textAlign = 'left'
  }
}

const applyRainbowColors = (now) => {
  if (!cachedNameSpans.length) return
  const t = now * 0.05 * hudMod.s.rainbowSpeed
  for (let i = 0; i < cachedNameSpans.length; i++) {
    // Round to nearest whole degree so CSS color only updates when visibly changed
    const hue = Math.round((t - i * 22 + 36000) % 360)
    if (cachedLastHues[i] !== hue) {
      cachedLastHues[i] = hue
      cachedNameSpans[i].style.color = `hsl(${hue},100%,62%)`
    }
  }
}

// ───────────────────────── MODULE: ActiveModules HUD ─────────────────────────
export const updateHud = (force = false) => {
  updateLogo()

  if (!hudMod.enabled || (!state.bot && !state.guiOpen)) {
    if (hud.style.display !== 'none') hud.style.display = 'none'
    lastDomSig = 'hidden'
    cachedNameSpans = []
    return
  }
  if (hud.style.display !== 'block') hud.style.display = 'block'
  applyHudPosition()

  const s = hudMod.s
  const entries = []
  for (let i = 0; i < modules.length; i++) {
    const m = modules[i]
    if (!m.enabled || m === hudMod || m === themeMod) continue
    const rawInfo = s.info && m.info ? m.info(m) : ''
    const infoStr = (rawInfo !== '' && rawInfo != null) ? String(rawInfo) : ''
    const fullLen = infoStr ? (m.name.length + 1 + infoStr.length) : m.name.length
    entries.push({ m, infoStr, fullLen })
  }

  if (s.sort === 'Alphabetical') {
    entries.sort((a, b) => a.m.name.localeCompare(b.m.name))
  } else if (s.sort === 'Shortest') {
    entries.sort((a, b) => a.fullLen - b.fullLen || a.m.name.localeCompare(b.m.name))
  } else {
    entries.sort((a, b) => b.fullLen - a.fullLen || a.m.name.localeCompare(b.m.name))
  }

  const staticKey = s.rainbow ? 'rb' : `${s.color}:${T.accent}`
  let domSig = `${staticKey}|`
  for (let i = 0; i < entries.length; i++) {
    domSig += `${entries[i].m.id}:${entries[i].m.name}:${entries[i].infoStr};`
  }

  if (!force && domSig === lastDomSig) {
    if (s.rainbow) applyRainbowColors(performance.now())
    return
  }
  lastDomSig = domSig

  if (typeof hud.replaceChildren === 'function') hud.replaceChildren()
  else {
    hud.textContent = ''
    if (Array.isArray(hud.children)) hud.children.length = 0
  }
  cachedNameSpans = []
  cachedLastHues = []

  if (!entries.length) {
    const empty = document.createElement('div')
    empty.style.color = '#777'
    empty.textContent = 'no active modules (drag me)'
    hud.appendChild(empty)
    return
  }

  const frag = document.createDocumentFragment()
  for (let i = 0; i < entries.length; i++) {
    const { m, infoStr } = entries[i]
    const row = document.createElement('div')
    const nameSpan = document.createElement('span')
    nameSpan.textContent = m.name

    if (!s.rainbow) {
      nameSpan.style.color =
        s.color === 'Random' ? `hsl(${hash(m.id) % 360},90%,62%)`
        : s.color === 'White' ? '#ffffff'
        : s.color === 'Flat Red' ? T.hudFlat
        : T.accent
    }

    row.appendChild(nameSpan)
    if (infoStr) {
      const infoSpan = document.createElement('span')
      infoSpan.style.color = T.hudInfo
      infoSpan.textContent = ' ' + infoStr
      row.appendChild(infoSpan)
    }
    frag.appendChild(row)
    cachedNameSpans.push(nameSpan)
    cachedLastHues.push(-1)
  }
  hud.appendChild(frag)

  if (s.rainbow) applyRainbowColors(performance.now())
}

const hudMod = defineModule({
  id: 'active-modules', name: 'ActiveModules', category: 'HUD', default: true,
  description: 'Draggable active-module arraylist',
  settings: [
    { key: 'rainbow', name: 'Rainbow', type: 'bool', default: true, description: 'Animated rainbow wave' },
    { key: 'rainbowSpeed', name: 'Rainbow speed', type: 'number', min: 0.05, max: 5, step: 0.05, default: 0.1, description: 'Rainbow cycle speed' },
    { key: 'color', name: 'Static color', type: 'enum', values: ['Theme', 'Flat Red', 'Random', 'White'], default: 'Theme', description: 'Fallback color when Rainbow is off' },
    { key: 'info', name: 'Active info', type: 'bool', default: true, description: 'Show module metadata tags' },
    { key: 'sort', name: 'Sort', type: 'enum', values: ['Longest', 'Shortest', 'Alphabetical'], default: 'Longest', description: 'Arraylist sort order' },
    { key: 'align', name: 'Text align', type: 'enum', values: ['Right', 'Left'], default: 'Right', description: 'Right or left edge alignment' },
  ],
  onChange: () => { lastPosSig = ''; lastDomSig = ''; updateHud(true) },
  onEnable: () => { lastDomSig = ''; updateHud(true) },
  onDisable: () => { lastDomSig = ''; updateHud(true) },
  onFrame: () => {
    if (!hudMod.s.rainbow || !cachedNameSpans.length) return
    const now = performance.now()
    // 30 Hz rainbow color updates on pre-cached spans (zero innerHTML parsing or layout reflow)
    if (now - lastRainbowTick < 33) return
    lastRainbowTick = now
    applyRainbowColors(now)
  },
})

on('moduleToggle', () => updateHud())
on('hudUpdate', () => updateHud())
on('attach', () => { syncTheme(); lastLogoSig = ''; lastDomSig = ''; updateHud(true) })
on('detach', () => { lastLogoSig = ''; lastDomSig = ''; updateHud(true) })
on('guiOpen', () => { hud.classList.add('edit'); lastLogoSig = ''; updateHud(true) })
on('guiClose', () => { hud.classList.remove('edit'); lastLogoSig = ''; updateHud(true) })
window.addEventListener('resize', () => { lastPosSig = ''; updateHud() })
setInterval(() => { if (state.bot && (hudMod.enabled || themeMod.s.showLogo !== 'Off')) updateHud() }, 250)

// Dragging the ActiveModules HUD while ClickGUI is open
let drag = null
hud.addEventListener('pointerdown', (e) => {
  if (!state.guiOpen) return
  const rect = hud.getBoundingClientRect()
  drag = {
    startX: e.clientX,
    startY: e.clientY,
    startLeft: rect.left,
    startRight: innerWidth - rect.right,
    startTop: rect.top,
  }
  hud.setPointerCapture(e.pointerId)
  e.stopPropagation()
  e.preventDefault()
})
hud.addEventListener('pointermove', (e) => {
  if (!drag) return
  const dx = e.clientX - drag.startX
  const dy = e.clientY - drag.startY
  store.hud.x = clamp(Math.round(drag.startLeft + dx), 0, Math.max(0, innerWidth - hud.offsetWidth))
  store.hud.right = clamp(Math.round(drag.startRight - dx), 0, Math.max(0, innerWidth - hud.offsetWidth))
  store.hud.y = clamp(Math.round(drag.startTop + dy), 0, Math.max(0, innerHeight - hud.offsetHeight))
  applyHudPosition()
  e.stopPropagation()
})
hud.addEventListener('pointerup', (e) => {
  if (!drag) return
  drag = null
  save()
  e.stopPropagation()
})

export default hudMod