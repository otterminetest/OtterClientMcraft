import { store, save } from './store.js'
import { state } from './state.js'
import { emit } from './bus.js'
import { toast } from './toast.js'

export const modules = []

export const defineModule = (def) => {
  const st = store.modules[def.id] ??= {}
  st.settings ??= {}
  const m = {
    ...def,
    defBind: def.bind ?? null,
    enabled: def.persist === false ? false : (st.enabled ?? def.default ?? false),
    bind: st.bind !== undefined ? st.bind : (def.bind ?? null),
    s: {}, st, refreshRows: new Set(), groups: [],
  }
  let g = { name: 'General', items: [] }
  for (const sd of def.settings ?? []) {
    if (sd.group) { if (g.items.length) m.groups.push(g); g = { name: sd.group, items: [] }; continue }
    g.items.push(sd)
    if (sd.type === 'button' || sd.type === 'custom') continue
    Object.defineProperty(m.s, sd.key, {
      get: () => st.settings[sd.key] !== undefined ? st.settings[sd.key] : sd.default,
      set: (v) => { st.settings[sd.key] = v; save(); def.onChange?.(m, sd.key); m.refresh() },
    })
  }
  if (g.items.length) m.groups.push(g)
  m.refresh = () => m.refreshRows.forEach(f => f())
  m.setBind = (v) => { m.bind = v; st.bind = v; save() }
  m.toggle = (v = !m.enabled, silent = false) => {
    if (v === m.enabled) return
    m.enabled = v
    if (def.persist !== false) st.enabled = v
    save()
    if (state.bot) { try { (v ? def.onEnable : def.onDisable)?.(m) } catch (e) { console.error(e) } }
    m.refresh()
    emit('moduleToggle', m)
    if (!silent && state.bot) {
      toast(`<b>${m.name}</b> toggled <b style="color:${v ? '#3ddc84' : '#ff5555'}">${v ? 'ON' : 'OFF'}</b>`, v ? 'on' : 'off', 1800)
    }
  }
  modules.push(m)
  return m
}
