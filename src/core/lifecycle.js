import { state } from './state.js'
import { modules } from './module.js'
import { trackers } from './tracker.js'
import { hookClientWrite } from './packets.js'
import { ensureCanvas, clearCanvas, startLoop } from './render.js'
import { closeGui, keyName } from './gui.js'
import { GUI_KEY } from './config.js'
import { emit } from './bus.js'

const bound = []
const bind = (em, ev, fn) => { em.on(ev, fn); bound.push([em, ev, fn]) }
const onBlockUpdate = (o, n) => { for (const t of trackers) t.update(o, n) }

export const detach = () => {
  const bot = state.bot
  for (const m of modules) {
    if (m.enabled && bot) { try { m.onDisable?.(m) } catch (e) { console.error(e) } }
    if (m.enabled && m.persist === false) { m.enabled = false; m.refresh() }
    if (bot) { try { m.onDetach?.(m) } catch (e) { console.error(e) } }
  }
  for (const [em, ev, fn] of bound) em.removeListener(ev, fn)
  bound.length = 0
  state.bot = null
  if (state.guiOpen) closeGui()
  clearCanvas()
  emit('detach')
}

export const attach = () => {
  const b = globalThis.bot
  if (!b || b === state.bot) return
  detach()
  state.bot = b
  hookClientWrite()
  bind(b, 'blockUpdate', onBlockUpdate)
  bind(b, 'end', detach)
  bind(b, 'respawn', () => setTimeout(() => trackers.forEach(t => t.rescan()), 500))
  for (const m of modules) {
    for (const [ev, fn] of Object.entries(m.botEvents ?? {})) bind(b, ev, (...a) => { if (m.enabled) { try { fn(m, ...a) } catch (e) { console.error(e) } } })
    try { m.onAttach?.(m) } catch (e) { console.error(e) }
  }
  ensureCanvas()
  for (const m of modules) if (m.enabled) { try { m.onEnable?.(m) } catch (e) { console.error(e) } }
  setTimeout(() => trackers.forEach(t => t.rescan()), 500)
  startLoop()
  emit('attach')
  console.log(`[clickgui] attached. ${keyName(GUI_KEY)} opens the GUI.`)
}

export const boot = () => {
  const ce = globalThis.customEvents
  if (!ce?.on) { setTimeout(boot, 500); return }
  ce.on('gameLoaded', attach)
  if (globalThis.bot?.entity && globalThis.bot?.registry) attach()
}