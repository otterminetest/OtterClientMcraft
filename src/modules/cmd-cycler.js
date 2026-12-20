import { defineModule } from '../core/module.js'
import { state, clamp } from '../core/state.js'
import { store, save } from '../core/store.js'
import { T } from '../core/theme.js'
import { toast } from '../core/toast.js'
import { emit } from '../core/bus.js'

// One-time visibility migration so CmdCycler starts enabled in ActiveModules HUD
// and the Misc ClickGUI panel is un-collapsed even on existing localStorage saves
if (!store._otterCmdCyclerVisV1) {
  store._otterCmdCyclerVisV1 = true
  store.modules ??= {}
  store.modules['cmd-cycler'] ??= {}
  store.modules['cmd-cycler'].enabled = true
  if (store.windows?.Misc) {
    store.windows.Misc.collapsed = false
  }
  save()
}

// Persistent multi-command store:
// store.cmdCycler = { [cmdName]: { items: string[], index: number, lastIdx: number | null } }
store.cmdCycler ??= {}
store.cmdCyclerSelected ??= 'warp'

if (Object.keys(store.cmdCycler).length === 0) {
  store.cmdCycler.warp = { items: [], index: 0, lastIdx: null }
}

let lastTabReqText = ''
let activeLoop = null // { id, cmd, delaySec }
let loopRunCounter = 0

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

const notifyCyclerRefresh = () => {
  cmdCycler.refresh()
  emit('hudUpdate')
}

export const cleanCmdName = (raw) =>
  String(raw || '')
    .trim()
    .replace(/^[/.]+/, '')
    .split(/\s+/)[0]
    .toLowerCase()

const isValidEntry = (v) =>
  Boolean(v && typeof v === 'object' && Array.isArray(v.items))

const getTrackedCmdNames = () =>
  Object.keys(store.cmdCycler).filter(k => isValidEntry(store.cmdCycler[k]))

const ensureEntry = (cmdName) => {
  const cmd = cleanCmdName(cmdName)
  if (!cmd) return null
  let entry = store.cmdCycler[cmd]
  if (!isValidEntry(entry)) {
    entry = { items: [], index: 0, lastIdx: null }
    store.cmdCycler[cmd] = entry
  }
  if (typeof entry.index !== 'number' || !Number.isFinite(entry.index) || entry.index < 0) {
    entry.index = 0
  }
  if (entry.items.length > 0 && entry.index >= entry.items.length) {
    entry.index = 0
  }
  if (typeof entry.lastIdx !== 'number' || !Number.isFinite(entry.lastIdx) || entry.lastIdx < 0 || entry.lastIdx >= entry.items.length) {
    entry.lastIdx = null
  }
  if (!store.cmdCyclerSelected || !isValidEntry(store.cmdCycler[store.cmdCyclerSelected])) {
    store.cmdCyclerSelected = cmd
  }
  return entry
}

const normalizeMatches = (rawMatches, cmdName) => {
  if (!Array.isArray(rawMatches)) return []
  const prefix = `/${cmdName} `.toLowerCase()
  const out = []
  const seen = new Set()

  for (const m of rawMatches) {
    let str = typeof m === 'string' ? m : (m?.match ?? m?.text ?? m?.tooltip ?? '')
    str = String(str || '').trim()
    if (!str) continue

    if (str.toLowerCase().startsWith(prefix)) {
      str = str.slice(prefix.length).trim()
    }
    if (!str || seen.has(str)) continue
    seen.add(str)
    out.push(str)
  }
  return out
}

const saveOptionsForCmd = (cmdName, options, resetIndex = false) => {
  const cmd = cleanCmdName(cmdName)
  const entry = ensureEntry(cmd)
  if (!entry) return
  entry.items = options
  if (resetIndex || entry.index >= options.length) {
    entry.index = 0
    entry.lastIdx = null
  }
  store.cmdCyclerSelected = cmd
  save()
  notifyCyclerRefresh()
}

// Performs a 1-time tab-complete lookup for "/<cmd> " from the server
export const fetchCommandOptions = async (cmdName, force = true) => {
  const bot = state.bot
  const cmd = cleanCmdName(cmdName)
  if (!cmd) return []

  const entry = ensureEntry(cmd)
  store.cmdCyclerSelected = cmd
  save()
  notifyCyclerRefresh()

  if (!force && entry.items.length > 0) {
    return entry.items
  }
  if (!bot) return entry.items

  const query = `/${cmd} `
  lastTabReqText = query

  try {
    let raw = null
    if (typeof bot.tabComplete === 'function') {
      raw = await Promise.race([
        bot.tabComplete(query, true, false),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000)),
      ])
    }

    const parsed = normalizeMatches(raw, cmd)
    if (parsed.length > 0) {
      saveOptionsForCmd(cmd, parsed, false)
      return parsed
    }
  } catch { /* fallback below */ }

  if (entry.items.length > 0) {
    return entry.items
  }

  if (cmdCycler.s.playerFallback && bot.players) {
    const players = Object.keys(bot.players).filter(n => n && n !== bot.username)
    if (players.length > 0 && /^(tpa|tpahere|msg|tell|w|whisper|pay|trade|duel|invite|ignore|p|party)$/i.test(cmd)) {
      saveOptionsForCmd(cmd, players, false)
      return players
    }
  }

  toast(`No options found for <b>/${cmd}</b>`, 'warn', 1800)
  return []
}

export const clearCommandMemory = (cmdName, removeEntry = false) => {
  const cmd = cleanCmdName(cmdName)
  if (!cmd) return
  if (activeLoop?.cmd === cmd) {
    stopCmdLoop()
  }

  if (removeEntry) {
    delete store.cmdCycler[cmd]
    const remaining = getTrackedCmdNames()
    store.cmdCyclerSelected = remaining[0] || ''
  } else {
    store.cmdCycler[cmd] = { items: [], index: 0, lastIdx: null }
  }
  save()
  notifyCyclerRefresh()
}

export const clearAllCommandMemory = () => {
  if (activeLoop) stopCmdLoop(null)
  for (const cmd of getTrackedCmdNames()) {
    store.cmdCycler[cmd] = { items: [], index: 0, lastIdx: null }
  }
  save()
  notifyCyclerRefresh()
}

export const setStartingPoint = (cmdName, indexOrName) => {
  const cmd = cleanCmdName(cmdName)
  const entry = ensureEntry(cmd)
  if (!entry || !entry.items.length) return false

  let targetIdx = -1
  if (typeof indexOrName === 'number' || /^\d+$/.test(String(indexOrName).trim())) {
    const n = Number(indexOrName)
    targetIdx = clamp(n - 1, 0, entry.items.length - 1)
  } else {
    const q = String(indexOrName).trim().toLowerCase()
    targetIdx = entry.items.findIndex(x => x.toLowerCase() === q)
    if (targetIdx === -1) {
      targetIdx = entry.items.findIndex(x => x.toLowerCase().includes(q))
    }
  }

  if (targetIdx < 0 || targetIdx >= entry.items.length) return false

  entry.index = targetIdx
  entry.lastIdx = null
  store.cmdCyclerSelected = cmd
  save()
  notifyCyclerRefresh()
  return true
}

// Runs `.<cmd>next` / `.<cmd> next` (step = 1) or `.<cmd>prev` / `.<cmd> prev` (step = -1)
export const runCycleCommand = async (cmdName, step = 1) => {
  const bot = state.bot
  const cmd = cleanCmdName(cmdName)
  if (!bot || !cmd) return

  if (!cmdCycler.enabled) {
    cmdCycler.toggle(true, true)
  }

  const entry = ensureEntry(cmd)
  store.cmdCyclerSelected = cmd
  save()
  notifyCyclerRefresh()

  if (entry.items.length === 0) {
    const fetched = await fetchCommandOptions(cmd, false)
    if (!fetched.length) return
  }

  const total = entry.items.length
  if (!total) return

  let runIdx
  if (step < 0) {
    const base = entry.lastIdx !== null ? entry.lastIdx : entry.index
    runIdx = (base - 1 + total) % total
  } else {
    runIdx = (entry.index >= 0 && entry.index < total) ? entry.index : 0
  }

  const arg = entry.items[runIdx]
  const fullCommand = `/${cmd} ${arg}`

  try {
    bot.chat(fullCommand)
  } catch { /* ignore */ }

  entry.lastIdx = runIdx
  if (runIdx + 1 < total) {
    entry.index = runIdx + 1
  } else if (cmdCycler.s.loop) {
    entry.index = 0
  } else {
    entry.index = runIdx
  }

  save()
  notifyCyclerRefresh()

  toast(`<b>${fullCommand}</b>`, 'on', 1800)
}

export const stopCmdLoop = (reason = 'Stopped') => {
  if (!activeLoop) return false
  loopRunCounter++
  activeLoop = null
  notifyCyclerRefresh()
  if (reason) {
    toast(reason, 'warn', 1600)
  }
  return true
}

export const isCmdLoopActive = () => Boolean(activeLoop)

export const startCmdAllLoop = async (cmdName, delaySec = 1) => {
  const bot = state.bot
  const cmd = cleanCmdName(cmdName)
  if (!bot || !cmd) return

  if (!cmdCycler.enabled) {
    cmdCycler.toggle(true, true)
  }

  if (activeLoop) {
    stopCmdLoop(null)
  }

  const entry = ensureEntry(cmd)
  store.cmdCyclerSelected = cmd
  save()
  notifyCyclerRefresh()

  const runId = ++loopRunCounter
  activeLoop = { id: runId, cmd, delaySec }
  notifyCyclerRefresh()

  if (entry.items.length === 0) {
    const fetched = await fetchCommandOptions(cmd, false)
    if (runId !== loopRunCounter) return
    if (!fetched.length) {
      activeLoop = null
      notifyCyclerRefresh()
      return
    }
  }

  const total = entry.items.length
  if (!total) {
    activeLoop = null
    notifyCyclerRefresh()
    return
  }

  if (entry.index >= total || entry.index < 0) {
    entry.index = 0
  }

  while (runId === loopRunCounter && state.bot && cmdCycler.enabled) {
    const curTotal = entry.items.length
    if (!curTotal) break
    if (entry.index >= curTotal) entry.index = 0

    const curIdx = entry.index
    const arg = entry.items[curIdx]
    const fullCommand = `/${cmd} ${arg}`

    try {
      state.bot.chat(fullCommand)
    } catch { /* ignore */ }

    toast(`<b>${fullCommand}</b>`, 'on', 1600)

    entry.lastIdx = curIdx
    const isLastItem = curIdx + 1 >= curTotal
    if (!isLastItem) {
      entry.index = curIdx + 1
      save()
      notifyCyclerRefresh()
    } else {
      entry.index = 0
      save()
      notifyCyclerRefresh()
      if (!cmdCycler.s.repeatAll) {
        activeLoop = null
        notifyCyclerRefresh()
        return
      }
    }

    if (delaySec > 0) {
      await sleep(delaySec * 1000)
    } else {
      await sleep(isLastItem && cmdCycler.s.repeatAll ? 50 : 0)
    }
  }

  if (activeLoop?.id === runId) {
    activeLoop = null
    notifyCyclerRefresh()
  }
}

const installPassiveTabCapture = (bot) => {
  const client = bot?._client
  if (!client || client.__mgCmdCyclerHooked) return
  client.__mgCmdCyclerHooked = true

  client.on('tab_complete', (packet) => {
    if (!cmdCycler.enabled) return
    const req = String(lastTabReqText || '')
    const m = /^\/([a-zA-Z0-9_:-]+)\s+$/.exec(req)
    if (!m) return

    const reqCmd = m[1].toLowerCase()
    const isTracked = isValidEntry(store.cmdCycler[reqCmd])
    if (!isTracked && !cmdCycler.s.autoCapture) return

    const entry = ensureEntry(reqCmd)
    if (!entry || entry.items.length > 0) return

    const rawList = packet?.matches ?? packet?.completions ?? packet?.options
    const parsed = normalizeMatches(rawList, reqCmd)
    if (parsed.length > 0) {
      saveOptionsForCmd(reqCmd, parsed, false)
    }
  })
}

const renderCmdCyclerManager = (box) => {
  let filterText = ''

  const rebuild = () => {
    box.innerHTML = ''

    const wrap = document.createElement('div')
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:7px;margin-top:4px'

    if (activeLoop) {
      const banner = document.createElement('div')
      banner.style.cssText = `display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 7px;background:rgba(61,220,132,.18);border:1px solid ${T.accent}`
      const infoSpan = document.createElement('span')
      const loopEntry = ensureEntry(activeLoop.cmd)
      infoSpan.innerHTML = `Running <b>.${activeLoop.cmd}all</b> (${activeLoop.delaySec}s) · Next: <b>#${(loopEntry?.index ?? 0) + 1}</b>`
      const stopBtn = document.createElement('div')
      stopBtn.className = 'mg-btn'
      stopBtn.style.borderColor = '#ff5555'
      stopBtn.style.color = '#ff5555'
      stopBtn.textContent = 'Stop Loop'
      stopBtn.onclick = () => stopCmdLoop('Stopped')
      banner.append(infoSpan, stopBtn)
      wrap.appendChild(banner)
    }

    const form = document.createElement('div')
    form.style.cssText = `display:flex;gap:5px;padding:6px;background:rgba(0,0,0,.35);border:1px solid ${T.outline}`

    const cmdInp = document.createElement('input')
    cmdInp.className = 'mg-tb'
    cmdInp.style.flex = '1'
    cmdInp.style.width = '140px'
    cmdInp.placeholder = 'Command (e.g. warp, tpa, home)'

    const submitNewCmd = () => {
      const cmd = cleanCmdName(cmdInp.value)
      if (!cmd) return
      cmdInp.value = ''
      ensureEntry(cmd)
      store.cmdCyclerSelected = cmd
      save()
      fetchCommandOptions(cmd, true)
    }

    cmdInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitNewCmd()
    })

    const addBtn = document.createElement('div')
    addBtn.className = 'mg-btn'
    addBtn.textContent = '+ Track & Lookup'
    addBtn.onclick = submitNewCmd

    const clearAllBtn = document.createElement('div')
    clearAllBtn.className = 'mg-btn'
    clearAllBtn.textContent = 'Clear All'
    clearAllBtn.title = 'Clear saved options for all tracked commands'
    clearAllBtn.onclick = () => clearAllCommandMemory()

    form.append(cmdInp, addBtn, clearAllBtn)
    wrap.appendChild(form)

    const cmdNames = getTrackedCmdNames()
    if (!cmdNames.length) {
      const empty = document.createElement('div')
      empty.style.cssText = `color:${T.textSecondary};padding:2px 0;font-style:italic`
      empty.textContent = 'No commands tracked yet. Add one above or type .warp next / .warpnext in chat.'
      wrap.appendChild(empty)
      box.appendChild(wrap)
      return
    }

    if (!store.cmdCyclerSelected || !cmdNames.includes(store.cmdCyclerSelected)) {
      store.cmdCyclerSelected = cmdNames[0]
    }

    const cmdListWrap = document.createElement('div')
    cmdListWrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;max-height:145px;overflow-y:auto;padding-right:3px'

    for (const cmd of cmdNames) {
      const entry = ensureEntry(cmd)
      const isSelected = store.cmdCyclerSelected === cmd
      const count = entry.items.length
      const nextLabel = count > 0 ? `#${entry.index + 1} (${entry.items[entry.index]})` : 'empty'

      const row = document.createElement('div')
      row.style.cssText =
        `display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 6px;` +
        `background:${isSelected ? T.moduleActive : 'rgba(0,0,0,.35)'};` +
        `border:1px solid ${isSelected ? T.accent : T.outline}`

      const left = document.createElement('div')
      left.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;overflow:hidden;flex:1'
      left.innerHTML =
        `<b style="color:${isSelected ? T.accent : '#fff'}">/${cmd}</b> ` +
        `<span style="color:${T.textSecondary};font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">` +
        `[${count}] · Next: ${nextLabel}</span>`
      left.onclick = () => {
        store.cmdCyclerSelected = cmd
        filterText = ''
        save()
        rebuild()
        emit('hudUpdate')
      }

      const actions = document.createElement('div')
      actions.style.cssText = 'display:flex;align-items:center;gap:3px;flex:none'

      const prevBtn = document.createElement('div')
      prevBtn.className = 'mg-btn'
      prevBtn.style.padding = '1px 6px'
      prevBtn.textContent = 'Prev'
      prevBtn.title = `Run .${cmd}prev`
      prevBtn.onclick = (e) => { e.stopPropagation(); runCycleCommand(cmd, -1) }

      const nextBtn = document.createElement('div')
      nextBtn.className = 'mg-btn'
      nextBtn.style.padding = '1px 6px'
      nextBtn.textContent = 'Next'
      nextBtn.title = `Run .${cmd}next`
      nextBtn.onclick = (e) => { e.stopPropagation(); runCycleCommand(cmd, 1) }

      const allBtn = document.createElement('div')
      allBtn.className = 'mg-btn'
      allBtn.style.padding = '1px 6px'
      allBtn.textContent = 'All'
      allBtn.title = `Run .${cmd}all ${cmdCycler.s.defaultDelay}`
      allBtn.onclick = (e) => { e.stopPropagation(); startCmdAllLoop(cmd, cmdCycler.s.defaultDelay) }

      const fetchBtn = document.createElement('div')
      fetchBtn.className = 'mg-btn'
      fetchBtn.style.padding = '1px 6px'
      fetchBtn.textContent = '↻'
      fetchBtn.title = `Lookup / refresh options for /${cmd}`
      fetchBtn.onclick = (e) => { e.stopPropagation(); fetchCommandOptions(cmd, true) }

      const clearBtn = document.createElement('div')
      clearBtn.className = 'mg-btn'
      clearBtn.style.padding = '1px 6px'
      clearBtn.textContent = 'Clear'
      clearBtn.title = `Clear saved memory for /${cmd}`
      clearBtn.onclick = (e) => { e.stopPropagation(); clearCommandMemory(cmd, false) }

      const delBtn = document.createElement('div')
      delBtn.className = 'mg-btn'
      delBtn.style.padding = '1px 6px'
      delBtn.textContent = '×'
      delBtn.title = `Remove /${cmd} from list`
      delBtn.onclick = (e) => { e.stopPropagation(); clearCommandMemory(cmd, true) }

      actions.append(prevBtn, nextBtn, allBtn, fetchBtn, clearBtn, delBtn)
      row.append(left, actions)
      cmdListWrap.appendChild(row)
    }

    wrap.appendChild(cmdListWrap)

    const selCmd = store.cmdCyclerSelected
    const selEntry = ensureEntry(selCmd)
    if (selEntry) {
      const secBox = document.createElement('div')
      secBox.style.cssText = `display:flex;flex-direction:column;gap:5px;padding:6px;background:rgba(0,0,0,.38);border:1px solid ${T.outline}`

      const headRow = document.createElement('div')
      headRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px'

      const items = selEntry.items
      if (items.length > 0) {
        const nextName = items[selEntry.index] ?? items[0]
        const curText = selEntry.lastIdx !== null && items[selEntry.lastIdx]
          ? `Current: <b>#${selEntry.lastIdx + 1} (${items[selEntry.lastIdx]})</b> · `
          : ''
        headRow.innerHTML =
          `<span><b>/${selCmd}</b> ${curText}Next: <b style="color:${T.accent}">#${selEntry.index + 1} (${nextName})</b></span>` +
          `<span style="color:${T.textSecondary};font-size:11px">${items.length} saved</span>`
        secBox.appendChild(headRow)

        const filterInp = document.createElement('input')
        filterInp.className = 'mg-tb'
        filterInp.style.width = '100%'
        filterInp.placeholder = `Filter /${selCmd} options (click any row to set starting point)...`
        filterInp.value = filterText

        const optList = document.createElement('div')
        optList.style.cssText = 'display:flex;flex-direction:column;gap:3px;max-height:175px;overflow-y:auto;padding-right:3px'

        const renderOptionRows = () => {
          optList.innerHTML = ''
          const q = filterText.trim().toLowerCase()

          for (let i = 0; i < items.length; i++) {
            const opt = items[i]
            if (q && !opt.toLowerCase().includes(q) && !String(i + 1).includes(q)) continue

            const isNext = i === selEntry.index
            const isLast = i === selEntry.lastIdx
            const oRow = document.createElement('div')
            oRow.style.cssText =
              `display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 7px;cursor:pointer;` +
              `background:${isNext ? T.moduleActive : isLast ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.35)'};` +
              `border:1px solid ${isNext ? T.accent : T.outline}`

            const left = document.createElement('span')
            left.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis'
            left.innerHTML = `<b style="color:${isNext ? T.accent : T.textSecondary}">#${i + 1}</b> ${opt}`

            const badge = document.createElement('span')
            badge.style.cssText = `font-size:11px;color:${isNext ? '#fff' : T.textSecondary}`
            badge.textContent = isNext ? 'START / NEXT' : isLast ? 'CURRENT' : 'Set Start'

            oRow.onclick = () => {
              selEntry.index = i
              selEntry.lastIdx = null
              save()
              rebuild()
              emit('hudUpdate')
            }

            oRow.append(left, badge)
            optList.appendChild(oRow)
          }
        }

        filterInp.oninput = () => {
          filterText = filterInp.value
          renderOptionRows()
        }

        renderOptionRows()
        secBox.append(filterInp, optList)
      } else {
        headRow.innerHTML =
          `<span style="color:${T.textSecondary}">No options saved for <b>/${selCmd}</b> yet. Click <b>↻</b> or run <b>.${selCmd} next</b>.</span>`
        secBox.appendChild(headRow)
      }

      wrap.appendChild(secBox)
    }

    box.appendChild(wrap)
  }

  rebuild()
  return rebuild
}

const cmdCycler = defineModule({
  id: 'cmd-cycler', name: 'CmdCycler', category: 'Misc', default: true, bind: null,
  keywords: ['warp', 'warpnext', 'warpprev', 'warpall', 'next', 'prev', 'all', 'tpa', 'tpanext', 'home', 'command', 'cycler'],
  description: 'Command tab-cycler & batch runner (.warp next / .warpnext / .all)',
  settings: [
    { key: 'defaultDelay', name: 'Default .all delay (s)', type: 'number', slider: false, min: 0, max: 3600, hardMax: 3600, step: 1, default: 1, description: 'Fallback interval (s) for .<cmd>all' },
    { key: 'loop', name: 'Wrap .next at end', type: 'bool', default: true, description: 'Loop .<cmd>next back to start' },
    { key: 'repeatAll', name: 'Repeat .all loop', type: 'bool', default: false, description: 'Continuous .<cmd>all loop until .stop' },
    { key: 'autoCapture', name: 'Passive chat capture', type: 'bool', default: true, description: 'Auto-harvest tab completions on "/<cmd> "' },
    { key: 'playerFallback', name: 'Player list fallback', type: 'bool', default: true, description: 'Fallback to online player list on empty tab-complete' },
    { type: 'custom', render: renderCmdCyclerManager },
  ],
  info: () => {
    if (activeLoop) return `.${activeLoop.cmd}all (${activeLoop.delaySec}s)`
    const sel = store.cmdCyclerSelected || getTrackedCmdNames()[0]
    if (!sel) return ''
    const entry = ensureEntry(sel)
    if (!entry?.items.length) return `/${sel}`
    return `/${sel} ${entry.index + 1}/${entry.items.length}`
  },
  onAttach: () => {
    installPassiveTabCapture(state.bot)
  },
  onDetach: () => {
    if (activeLoop) stopCmdLoop(null)
  },
  onEnable: () => {
    installPassiveTabCapture(state.bot)
    emit('hudUpdate')
  },
  onDisable: () => {
    if (activeLoop) stopCmdLoop(null)
    emit('hudUpdate')
  },
  onPacketOut: (_m, name, params) => {
    if (!cmdCycler.enabled) return
    if (name === 'tab_complete' && params && typeof params.text === 'string') {
      lastTabReqText = params.text
    }
  },
})

export default cmdCycler
