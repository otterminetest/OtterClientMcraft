import { state, clamp, gameCanvas, isTyping, exitPointerLockSilently } from './state.js'
import { modules } from './module.js'
import { store, save } from './store.js'
import { GUI_KEY, CATEGORY_ORDER } from './config.js'
import { emit } from './bus.js'

let root = null
let tip = null
let listening = null
let modWin = null
let modCleanup = null
let panelControllers = []

const COL_STRIDE = 192
const ROW_STRIDE = 265

const defaultWindowPos = (i) => {
  const vw = Math.max(380, innerWidth || 1280)
  const cols = Math.max(1, Math.floor((vw - 16) / COL_STRIDE))
  return {
    x: 10 + (i % cols) * COL_STRIDE,
    y: 42 + Math.floor(i / cols) * ROW_STRIDE,
  }
}

export const clampWindowsToViewport = () => {
  if (!root || !state.guiOpen) return
  const vw = Math.max(220, innerWidth || 1280)
  const vh = Math.max(140, innerHeight || 720)
  let changed = false
  for (const p of panelControllers) {
    const w = Math.max(168, p.win.offsetWidth || 176)
    const h = Math.max(28, p.head.offsetHeight || 32)
    const rawX = Number.isFinite(p.ws.x) ? p.ws.x : 10
    const rawY = Number.isFinite(p.ws.y) ? p.ws.y : 42
    const nx = clamp(rawX, 4, Math.max(4, vw - w - 4))
    const ny = clamp(rawY, 4, Math.max(4, vh - h - 4))
    if (nx !== p.ws.x || ny !== p.ws.y) {
      p.ws.x = nx
      p.ws.y = ny
      p.place()
      changed = true
    }
  }
  if (changed) save()
}

export const matchesModuleQuery = (m, rawQuery) => {
  const q = String(rawQuery || '').trim().toLowerCase()
  if (!q) return false
  const compactQ = q.replace(/^[./]+/, '').replace(/[\s_-]+/g, '')
  const nameL = String(m.name || '').toLowerCase()
  const idL = String(m.id || '').toLowerCase()
  if (nameL.includes(q) || idL.includes(q)) return true
  if (compactQ && (nameL.replace(/[\s_-]+/g, '').includes(compactQ) || idL.replace(/[\s_-]+/g, '').includes(compactQ))) {
    return true
  }
  if (Array.isArray(m.keywords)) {
    for (const kw of m.keywords) {
      const kl = String(kw || '').toLowerCase()
      if (kl && (kl.includes(q) || (compactQ && kl.replace(/[\s_-]+/g, '').includes(compactQ)))) return true
    }
  }
  const descL = String(m.description || '').toLowerCase()
  if (descL && descL.includes(q)) return true
  return false
}

const el = (tag, cls, text) => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}
const KEY_NAMES = { ShiftRight: 'Right Shift', ShiftLeft: 'Left Shift', ControlRight: 'Right Control', ControlLeft: 'Left Control', AltRight: 'Right Alt', AltLeft: 'Left Alt', Space: 'Space', Tab: 'Tab', Enter: 'Enter', Backspace: 'Backspace', CapsLock: 'Caps Lock' }
export const keyName = (code) => {
  if (!code) return 'None'
  if (KEY_NAMES[code]) return KEY_NAMES[code]
  return code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Arrow/, '').replace(/^Numpad/, 'Numpad ')
}
const mkTri = (col) => { const t = el('div', 'mg-tri'); if (col) t.classList.add('col'); return t }

const showTip = (text, e) => { if (!text) return; tip.textContent = text; tip.style.display = ''; moveTip(e) }
const moveTip = (e) => {
  if (tip.style.display === 'none') return
  tip.style.left = clamp(e.clientX + 12, 0, innerWidth - tip.offsetWidth - 4) + 'px'
  tip.style.top = clamp(e.clientY + 14, 0, innerHeight - tip.offsetHeight - 4) + 'px'
}
const hideTip = () => { tip.style.display = 'none' }
const withTip = (node, text) => {
  if (!text) return node
  node.addEventListener('mouseenter', (e) => showTip(text, e))
  node.addEventListener('mousemove', moveTip)
  node.addEventListener('mouseleave', hideTip)
  return node
}
const closeDropdowns = () => root.querySelectorAll('.mg-ddlist').forEach(l => { l.style.display = 'none' })

const makeDraggable = (head, win, pos, onMove, onClick) => {
  let drag = null
  head.onpointerdown = (e) => { if (e.button !== 0) return; drag = { dx: e.clientX - pos.x, dy: e.clientY - pos.y, moved: false }; head.setPointerCapture(e.pointerId) }
  head.onpointermove = (e) => {
    if (!drag) return
    const nx = clamp(e.clientX - drag.dx, 0, Math.max(0, innerWidth - win.offsetWidth))
    const ny = clamp(e.clientY - drag.dy, 0, Math.max(0, innerHeight - head.offsetHeight))
    if (Math.abs(nx - pos.x) > 2 || Math.abs(ny - pos.y) > 2) drag.moved = true
    pos.x = nx; pos.y = ny; onMove()
  }
  head.onpointerup = () => { if (!drag) return; if (!drag.moved) onClick?.(); drag = null; save() }
}
const mkWindow = (title, ws) => {
  const win = el('div', 'mg-win')
  const head = el('div', 'mg-head')
  const tri = mkTri(false)
  head.append(el('span', null, title), tri)
  const body = el('div', 'mg-body')
  const place = () => { win.style.left = ws.x + 'px'; win.style.top = ws.y + 'px' }
  const setCol = () => { tri.classList.toggle('col', !!ws.collapsed); body.style.display = ws.collapsed ? 'none' : '' }
  makeDraggable(head, win, ws, place, () => { ws.collapsed = !ws.collapsed; setCol() })
  win.append(head, body)
  place(); setCol()
  return { win, head, body, place }
}

const mkButton = (text, onClick) => { const b = el('div', 'mg-btn', text); b.onclick = onClick; return b }
const mkCheckbox = (get, set) => {
  const c = el('div', 'mg-cb')
  const upd = () => c.classList.toggle('on', !!get())
  c.onclick = () => set(!get())
  upd()
  return { node: c, upd }
}
const mkNumber = (sd, get, set) => {
  const w = el('div', 'mg-num')
  const box = el('input', 'mg-tb')
  const showSlider = sd.slider !== false
  const bar = el('div', 'mg-slbar')
  const fill = el('div', 'mg-slfill')
  const knob = el('div', 'mg-slknob')
  bar.append(fill, knob)
  if (showSlider) w.append(box, bar)
  else {
    box.style.width = (sd.width ?? 68) + 'px'
    w.append(box)
  }
  const dec = (String(sd.step).split('.')[1] || '').length
  const maxBox = sd.hardMax ?? sd.max
  const upd = () => {
    if (showSlider) {
      const f = clamp((get() - sd.min) / (sd.max - sd.min), 0, 1)
      fill.style.width = `${f * 100}%`
      knob.style.left = `${f * 100}%`
    }
    if (document.activeElement !== box) box.value = Number(get()).toFixed(dec)
  }
  const commit = (v, cap = sd.max) => { if (Number.isFinite(v)) set(+clamp(Math.round(v / sd.step) * sd.step, sd.min, cap).toFixed(dec)); upd() }
  box.onchange = () => commit(parseFloat(box.value), maxBox)
  box.onblur = () => upd()
  if (showSlider) {
    const fromEvent = (e) => { const r = bar.getBoundingClientRect(); commit(sd.min + clamp((e.clientX - r.left) / r.width, 0, 1) * (sd.max - sd.min), sd.max) }
    bar.onpointerdown = (e) => { bar.setPointerCapture(e.pointerId); fromEvent(e); bar.onpointermove = fromEvent }
    bar.onpointerup = bar.onpointercancel = () => { bar.onpointermove = null }
  }
  upd()
  return { node: w, upd }
}
const mkText = (sd, get, set) => {
  const box = el('input', 'mg-tb')
  box.style.width = (sd.width ?? 220) + 'px'
  if (sd.placeholder) box.placeholder = sd.placeholder
  box.spellcheck = false
  const upd = () => { if (document.activeElement !== box) box.value = get() }
  box.onchange = () => set(box.value)
  upd()
  return { node: box, upd }
}
const mkDropdown = (sd, get, set) => {
  const dd = el('div', 'mg-dd')
  const txt = el('span')
  const list = el('div', 'mg-ddlist')
  dd.append(txt, mkTri(false), list)
  const upd = () => { txt.textContent = String(get()) }
  for (const v of sd.values) {
    const it = el('div', null, v)
    it.onclick = (e) => { e.stopPropagation(); set(v); list.style.display = 'none' }
    list.appendChild(it)
  }
  dd.onclick = (e) => { e.stopPropagation(); const open = list.style.display !== 'none'; closeDropdowns(); list.style.display = open ? 'none' : '' }
  list.style.display = 'none'
  upd()
  return { node: dd, upd }
}

const mkKeybind = (get, set) => {
  const wrap = el('div')
  wrap.style.cssText = 'display:inline-flex;align-items:center;gap:4px'
  const b = el('div', 'mg-btn')
  const clearBtn = el('div', 'mg-btn', '×')
  clearBtn.title = 'Remove keybind (set to None)'
  clearBtn.style.padding = '3px 7px'

  const upd = () => {
    const cur = get()
    b.textContent = keyName(cur)
    b.classList.remove('l')
    clearBtn.style.display = cur ? 'inline-block' : 'none'
  }
  b.onclick = () => {
    if (listening) listening.done()
    listening = { set, done: () => { upd(); listening = null } }
    b.textContent = 'Press key (Esc = None)...'
    b.classList.add('l')
  }
  clearBtn.onclick = (e) => {
    e.stopPropagation()
    if (listening) listening.done()
    set(null)
    upd()
  }
  wrap.append(b, clearBtn)
  upd()
  return { node: wrap, upd }
}

const buildModuleRow = (m) => {
  const row = el('div', 'mg-mod', m.name)
  const refresh = () => row.classList.toggle('on', m.enabled)
  row.onclick = () => m.toggle()
  row.oncontextmenu = (e) => { e.preventDefault(); openModule(m) }
  withTip(row, m.description)
  m.refreshRows.add(refresh)
  refresh()
  return { node: row, refresh }
}

const buildSection = (m, g, added) => {
  const sec = el('div')
  const head = el('div', 'mg-sech')
  const tri = mkTri(false)
  head.append(el('span', null, g.name), tri)
  const table = el('div', 'mg-table')
  let open = true
  head.onclick = () => { open = !open; tri.classList.toggle('col', !open); table.style.display = open ? '' : 'none' }
  for (const sd of g.items) {
    if (sd.type === 'custom') {
      const box = el('div')
      box.style.gridColumn = '1 / -1'
      const upd = sd.render?.(box, m)
      if (typeof upd === 'function') { m.refreshRows.add(upd); added.push(upd) }
      table.appendChild(box)
      continue
    }
    const label = el('div', 'mg-lbl')
    if (sd.color) { const sw = el('i', 'mg-sw'); sw.style.background = sd.color; label.appendChild(sw) }
    label.appendChild(document.createTextNode(sd.name))
    withTip(label, sd.description)
    if (sd.type === 'button') { table.append(label, mkButton(sd.text ?? 'Run', () => sd.action(m)), el('span')); continue }
    const get = () => m.s[sd.key]
    const set = (v) => { m.s[sd.key] = v }
    const w = sd.type === 'bool' ? mkCheckbox(get, set)
      : sd.type === 'number' ? mkNumber(sd, get, set)
      : sd.type === 'enum' ? mkDropdown(sd, get, set)
      : sd.type === 'text' ? mkText(sd, get, set)
      : sd.type === 'bind' ? mkKeybind(get, set)
      : { node: el('span', null, '?'), upd() {} }
    const reset = mkButton('Reset', () => set(sd.default))
    const refresh = () => { w.upd(); reset.style.visibility = get() === sd.default ? 'hidden' : '' }
    table.append(label, w.node, reset)
    m.refreshRows.add(refresh)
    added.push(refresh)
    refresh()
  }
  sec.append(head, table)
  return sec
}

const openModule = (m) => {
  closeModule()
  const ws = { x: 0, y: 0 }
  const { win, body, place } = mkWindow(m.name, ws)
  win.classList.add('mg-mwin')
  body.appendChild(el('div', 'mg-desc', m.description ?? ''))
  const added = []
  for (const g of m.groups) body.appendChild(buildSection(m, g, added))
  const kb = mkKeybind(() => m.bind, (v) => { m.setBind(v); kb.upd() })
  const bindRow = el('div', 'mg-row')
  bindRow.append(el('span', 'mg-lbl', 'Toggle Bind:'), kb.node, mkButton('Reset', () => { m.setBind(m.defBind); kb.upd() }))
  const cb = mkCheckbox(() => m.enabled, (v) => m.toggle(v))
  const activeRow = el('div', 'mg-row')
  activeRow.append(el('span', 'mg-lbl', 'Active:'), cb.node)
  body.append(bindRow, activeRow)
  m.refreshRows.add(cb.upd)
  added.push(cb.upd)
  modCleanup = () => added.forEach(f => m.refreshRows.delete(f))
  root.appendChild(win)
  modWin = win
  ws.x = Math.max(0, Math.round((innerWidth - win.offsetWidth) / 2))
  ws.y = Math.max(0, Math.round((innerHeight - win.offsetHeight) / 2))
  place()
  root.classList.add('modscreen')
}
const closeModule = () => {
  if (!modWin) return
  modCleanup?.()
  modWin.remove()
  modWin = null
  modCleanup = null
  hideTip()
  if (listening) listening.done()
  root.classList.remove('modscreen')
}

const buildCategoryWindow = (cat, i) => {
  const def = defaultWindowPos(i)
  const ws = store.windows[cat] ??= { x: def.x, y: def.y, collapsed: false }
  const { win, head, body, place } = mkWindow(cat, ws)
  win.dataset.category = cat
  panelControllers.push({ win, head, ws, place })
  const catMods = modules
    .filter(m => m.category === cat)
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const m of catMods) body.appendChild(buildModuleRow(m).node)
  return win
}
const buildSearchWindow = (i) => {
  const def = defaultWindowPos(i)
  const ws = store.windows.Search ??= { x: def.x, y: def.y, collapsed: false }
  const { win, head, body, place } = mkWindow('Search', ws)
  win.classList.add('mg-search')
  win.dataset.category = 'Search'
  panelControllers.push({ win, head, ws, place })
  const pad = el('div', 'mg-pad')
  const input = el('input', 'mg-tb')
  input.placeholder = 'Search'
  pad.appendChild(input)
  const results = el('div')
  body.append(pad, results)
  let current = []
  input.oninput = () => {
    for (const [m, f] of current) m.refreshRows.delete(f)
    current = []
    results.innerHTML = ''
    const q = input.value.trim().toLowerCase()
    if (!q) return
    const matched = modules
      .filter(m => matchesModuleQuery(m, q))
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const m of matched) {
      const r = buildModuleRow(m)
      current.push([m, r.refresh])
      results.appendChild(r.node)
    }
  }
  return win
}

const buildGui = () => {
  panelControllers = []
  root = el('div', 'mg-root')
  root.style.display = 'none'
  const cats = [...CATEGORY_ORDER, ...modules.map(m => m.category)].filter((c, i, a) => a.indexOf(c) === i && modules.some(m => m.category === c))
  cats.forEach((cat, i) => root.appendChild(buildCategoryWindow(cat, i)))
  root.appendChild(buildSearchWindow(cats.length))
  tip = el('div', 'mg-tip')
  tip.style.display = 'none'
  root.appendChild(tip)
  root.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.mg-dd')) closeDropdowns()
    if (e.target === root && modWin) closeModule()
    if (!e.target.closest('input')) document.activeElement?.blur?.()
  }, true)
  root.addEventListener('contextmenu', (e) => e.preventDefault())
  for (const ev of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup', 'wheel', 'contextmenu'])
    root.addEventListener(ev, (e) => e.stopPropagation())
  document.body.appendChild(root)
}

export const rebuildWindows = () => {
  if (!root) return
  const wasOpen = state.guiOpen
  root.remove()
  root = null
  panelControllers = []
  if (wasOpen) openGui()
}

export const openGui = () => {
  if (!root) buildGui()
  state.guiOpen = true
  root.style.display = ''
  clampWindowsToViewport()
  modules.forEach(m => m.refresh())
  exitPointerLockSilently()
  emit('guiOpen')
}
export const closeGui = () => {
  if (!root) return
  closeModule()
  state.guiOpen = false
  root.style.display = 'none'
  hideTip()
  if (listening) listening.done()
  document.activeElement?.blur?.()
  try { gameCanvas()?.requestPointerLock?.()?.catch?.(() => {}) } catch { /* ignore */ }
  emit('guiClose')
}

export const installKeys = () => {
  window.addEventListener('resize', clampWindowsToViewport)
  document.addEventListener('keydown', (e) => {
    if (listening) {
      e.preventDefault(); e.stopPropagation()
      if (e.repeat) return
      const clearKey = e.code === 'Escape' || e.code === 'Backspace' || e.code === 'Delete'
      listening.set(clearKey ? null : e.code)
      listening.done()
      return
    }
    const typing = isTyping()
    if (state.guiOpen) {
      if (typing) {
        if (e.code === 'Escape' || e.code === 'Enter') document.activeElement.blur()
        e.stopPropagation()
        return
      }
      if (!e.repeat && (e.code === 'Escape' || e.code === GUI_KEY)) { if (modWin) closeModule(); else closeGui() }
      e.stopPropagation(); e.preventDefault()
      return
    }
    if (typing || !state.bot || e.repeat) return
    if (e.code === GUI_KEY) { openGui(); e.stopPropagation(); e.preventDefault(); return }
    for (const m of modules) {
      if (m.bind && m.bind === e.code) m.toggle()
      for (const g of m.groups) {
        for (const sd of g.items) {
          if (sd.type === 'bind' && sd.onPress && m.s[sd.key] && m.s[sd.key] === e.code) {
            try { sd.onPress(m) } catch (err) { console.error(err) }
          }
        }
      }
    }
  }, true)
  document.addEventListener('keyup', (e) => { if ((state.guiOpen || listening) && !isTyping()) e.stopPropagation() }, true)
}
