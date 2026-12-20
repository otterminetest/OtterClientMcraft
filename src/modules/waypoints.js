import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'
import { store, save } from '../core/store.js'
import { getViewPos } from '../core/camera.js'
import { edge, toScreen, NEAR, getCtx } from '../core/render.js'
import { FONT, T } from '../core/theme.js'
import { toast } from '../core/toast.js'

store.waypoints ??= [] // [{ id, name, x, y, z, dim, color, enabled }]

// One-time migration: clear old default KeyB / KeyM waypoint binds so Waypoints has no keybinds by default
if (!store._otterWpNoBindsV1) {
  store._otterWpNoBindsV1 = true
  const wpSt = store.modules?.waypoints
  if (wpSt) {
    wpSt.bind = null
    if (wpSt.settings) {
      if (wpSt.settings.addKey === 'KeyB') wpSt.settings.addKey = null
      if (wpSt.settings.removeKey === 'KeyM') wpSt.settings.removeKey = null
    }
  }
  save()
}

const PALETTE = ['#38d6ff', '#3ddc84', '#ffcc33', '#b26cff', '#ff9933', '#ff5555']
const HORIZON_CLAMP = 180

const getDimension = () =>
  String(state.bot?.game?.dimension ?? 'overworld').replace(/^minecraft:/, '')

export const addWaypoint = ({ name, x, y, z, dim, color }) => {
  const idx = store.waypoints.length + 1
  const wp = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: String(name || `WP ${idx}`).trim(),
    x: Math.round(Number(x)),
    y: Math.round(Number(y)),
    z: Math.round(Number(z)),
    dim: dim || getDimension(),
    color: color || PALETTE[(idx - 1) % PALETTE.length],
    enabled: true,
  }
  store.waypoints.push(wp)
  save()
  waypointsMod.refresh()
  toast(`Waypoint added: <b>${wp.name}</b> <span style="color:#aaa">[${wp.x}, ${wp.y}, ${wp.z}]</span>`, 'info')
  return wp
}

const parsePastedCoords = (rawText, customName) => {
  const str = String(rawText || '').trim()
  if (!str) return null

  let extractedName = customName?.trim() || ''
  let coordPart = str

  const prefixMatch = str.match(/^([a-zA-Z0-9_ /()-]+?)\s*[:@]\s*([-\d.,\s[\]]+)$/)
  if (prefixMatch) {
    if (!extractedName) extractedName = prefixMatch[1].trim()
    coordPart = prefixMatch[2]
  }

  const nums = (coordPart.match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
  const vp = getViewPos()
  if (nums.length >= 3) {
    return { name: extractedName, x: nums[0], y: nums[1], z: nums[2] }
  }
  if (nums.length === 2) {
    return { name: extractedName, x: nums[0], y: Math.round(vp.y - 1.62), z: nums[1] }
  }
  return null
}

const removeNearestWaypoint = () => {
  const dim = getDimension()
  const vp = getViewPos()
  let bestIdx = -1
  let bestDist = Infinity

  for (let i = 0; i < store.waypoints.length; i++) {
    const wp = store.waypoints[i]
    if (wp.dim !== dim) continue
    const d = Math.hypot(wp.x - vp.x, wp.y - vp.y, wp.z - vp.z)
    if (d < bestDist) {
      bestDist = d
      bestIdx = i
    }
  }

  if (bestIdx === -1) {
    toast('Waypoints: None in this dimension to remove', 'warn', 1800)
    return
  }

  const [removed] = store.waypoints.splice(bestIdx, 1)
  save()
  waypointsMod.refresh()
  toast(`Waypoint removed: <b>${removed.name}</b> <span style="color:#aaa">[${removed.x}, ${removed.y}, ${removed.z}]</span>`, 'off')
}

const renderWaypointManager = (box, m) => {
  const rebuild = () => {
    box.innerHTML = ''
    const dim = getDimension()

    const form = document.createElement('div')
    form.style.cssText = 'display:flex;flex-direction:column;gap:5px;margin-bottom:8px;padding:6px;background:rgba(0,0,0,.35);border:1px solid ' + T.outline

    const row1 = document.createElement('div')
    row1.style.cssText = 'display:flex;gap:5px'

    const nameInp = document.createElement('input')
    nameInp.className = 'mg-tb'
    nameInp.style.width = '110px'
    nameInp.placeholder = 'Name (optional)'

    const coordInp = document.createElement('input')
    coordInp.className = 'mg-tb'
    coordInp.style.flex = '1'
    coordInp.style.width = '150px'
    coordInp.placeholder = 'Paste X, Y, Z (blank = here)'

    row1.append(nameInp, coordInp)

    const row2 = document.createElement('div')
    row2.style.cssText = 'display:flex;gap:5px'

    const submitCoords = (rawStr) => {
      const text = rawStr ?? coordInp.value.trim()
      if (!text) {
        const vp = getViewPos()
        addWaypoint({ name: nameInp.value.trim(), x: vp.x, y: vp.y - 1.62, z: vp.z })
        nameInp.value = ''
        return
      }
      const parsed = parsePastedCoords(text, nameInp.value)
      if (!parsed) {
        toast('Waypoints: Invalid coords (use "X, Y, Z")', 'warn', 2000)
        return
      }
      addWaypoint({ name: parsed.name, x: parsed.x, y: parsed.y, z: parsed.z })
      coordInp.value = ''
      nameInp.value = ''
    }

    coordInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitCoords()
    })

    const addBtn = document.createElement('div')
    addBtn.className = 'mg-btn'
    addBtn.style.flex = '1'
    addBtn.textContent = '+ Add Waypoint'
    addBtn.onclick = () => submitCoords()

    const pasteBtn = document.createElement('div')
    pasteBtn.className = 'mg-btn'
    pasteBtn.style.flex = '1'
    pasteBtn.textContent = 'Paste & Add'
    pasteBtn.title = 'Reads coordinates from your clipboard and adds a waypoint immediately'
    pasteBtn.onclick = async () => {
      try {
        const clip = await navigator.clipboard.readText()
        if (clip) {
          coordInp.value = clip.trim()
          submitCoords(clip.trim())
        }
      } catch {
        toast('Press Ctrl+V in the coords box, then click + Add', 'info', 2400)
        coordInp.focus()
      }
    }

    row2.append(addBtn, pasteBtn)
    form.append(row1, row2)
    box.appendChild(form)

    const list = store.waypoints
    if (!list.length) {
      const empty = document.createElement('div')
      empty.style.cssText = `color:${T.textSecondary};padding:2px 0;font-style:italic`
      empty.textContent = 'No waypoints saved yet.'
      box.appendChild(empty)
      return
    }

    const wrap = document.createElement('div')
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:4px;max-height:190px;overflow-y:auto;padding-right:4px'

    for (const wp of list) {
      const row = document.createElement('div')
      row.style.cssText = `display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px;background:rgba(0,0,0,.35);border:1px solid ${T.outline}`

      const left = document.createElement('div')
      left.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;overflow:hidden'
      const sw = document.createElement('i')
      const hex = wp.color || '#38d6ff'
      sw.style.cssText = `display:inline-block;width:10px;height:10px;flex:none;background:${wp.enabled ? hex : 'transparent'};border:1px solid ${hex}`
      const title = document.createElement('span')
      title.style.cssText = `color:${wp.enabled ? '#fff' : '#777'};white-space:nowrap;overflow:hidden;text-overflow:ellipsis`
      title.textContent = `${wp.name} [${wp.x}, ${wp.y}, ${wp.z}]`
      if (wp.dim !== dim) {
        const dTag = document.createElement('span')
        dTag.style.cssText = 'color:#888;font-size:11px;margin-left:4px'
        dTag.textContent = `(${wp.dim.replace('the_', '')})`
        title.appendChild(dTag)
      }
      left.append(sw, title)
      left.onclick = () => { wp.enabled = !wp.enabled; save(); rebuild() }

      const del = document.createElement('div')
      del.className = 'mg-btn'
      del.style.padding = '1px 6px'
      del.textContent = '×'
      del.onclick = () => {
        store.waypoints = store.waypoints.filter(x => x.id !== wp.id)
        save()
        toast(`Waypoint removed: <b>${wp.name}</b>`, 'off', 1800)
        m.refresh()
      }

      row.append(left, del)
      wrap.appendChild(row)
    }

    box.appendChild(wrap)
  }

  rebuild()
  return rebuild
}

const waypointsMod = defineModule({
  id: 'waypoints', name: 'Waypoints', category: 'Render', default: true, bind: null,
  description: '3D world beacons, death markers & .wp',
  settings: [
    { key: 'addKey', name: 'Add key', type: 'bind', default: null, description: 'Hotkey: add waypoint at current pos', onPress: () => {
      const vp = getViewPos()
      addWaypoint({ x: vp.x, y: vp.y - 1.62, z: vp.z })
    } },
    { key: 'removeKey', name: 'Remove key', type: 'bind', default: null, description: 'Hotkey: delete nearest waypoint', onPress: () => {
      removeNearestWaypoint()
    } },
    { key: 'line', name: 'Vertical line', type: 'bool', default: true, description: 'Render vertical beacon beam' },
    { key: 'deathWp', name: 'Death waypoint', type: 'bool', default: true, description: 'Auto-mark death coordinates' },
    { type: 'custom', render: renderWaypointManager },
  ],
  info: () => store.waypoints.filter(w => w.enabled).length,
  botEvents: {
    death: (m) => {
      if (!m.s.deathWp) return
      const p = state.bot?.entity?.position
      if (!p) return
      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      addWaypoint({ name: `Death (${time})`, x: p.x, y: p.y, z: p.z, color: '#ff4444' })
    },
  },
  render: (m, toClip) => {
    const ctx = getCtx()
    if (!ctx || !store.waypoints.length) return
    const S = m.s
    const me = getViewPos()
    const dim = getDimension()

    ctx.save()
    ctx.font = `600 12px ${FONT}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'bottom'

    for (const wp of store.waypoints) {
      if (!wp.enabled || wp.dim !== dim) continue
      const color = wp.color || '#38d6ff'

      const wx = wp.x + 0.5
      const wy = wp.y + 0.5
      const wz = wp.z + 0.5
      const dx = wx - me.x
      const dy = wy - me.y
      const dz = wz - me.z
      const trueDistXZ = Math.hypot(dx, dz)
      const trueDist3D = Math.round(Math.hypot(dx, dy, dz))

      const scale = trueDistXZ > HORIZON_CLAMP ? (HORIZON_CLAMP / trueDistXZ) : 1
      const px = me.x + dx * scale
      const py = me.y + dy * scale
      const pz = me.z + dz * scale

      if (S.line) {
        ctx.strokeStyle = color
        ctx.globalAlpha = 0.65
        ctx.lineWidth = 1.6
        ctx.beginPath()
        for (let y = -64; y < 320; y += 16) {
          edge(toClip(px, y, pz), toClip(px, y + 16, pz))
        }
        ctx.stroke()
      }

      const c = toClip(px, py, pz)
      if (c[3] < NEAR) continue
      const [sx, sy] = toScreen(c)
      if (sx < -120 || sx > innerWidth + 120 || sy < -40 || sy > innerHeight + 40) continue

      ctx.globalAlpha = 1
      ctx.fillStyle = color
      ctx.strokeStyle = '#000000'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.arc(sx, sy, 4, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()

      const label = `${wp.name} [${wp.x}, ${wp.y}, ${wp.z}] (${trueDist3D}m)`
      ctx.lineWidth = 3
      ctx.strokeStyle = 'rgba(0,0,0,0.85)'
      ctx.strokeText(label, sx, sy - 7)
      ctx.fillStyle = '#ffffff'
      ctx.fillText(label, sx, sy - 7)
    }

    ctx.restore()
  },
})

export default waypointsMod
