import { state, clamp } from '../../core/state.js'
import { store, save } from '../../core/store.js'
import { on } from '../../core/bus.js'
import { FONT } from '../../core/theme.js'
import { formatDimensionName } from './dimensions.js'

const MAP_PX = 168

let widget = null
let mapCanvas = null
let mapCtx = null
let baseCanvas = null
let baseCtx = null
let pctBarFill = null
let pctLabel = null
let subLabel = null
let flightLeftEl = null
let flightRightEl = null
let rateLeftEl = null
let etaRightEl = null
let statCells = null
let drag = null

let baseCacheSig = ''
let lastDrawnChunkIdx = 0
let lastUpdateMs = 0

const fmtCount = (n) => {
  const v = Number(n) || 0
  if (v < 10000) return String(v)
  if (v < 1000000) return (v / 1000).toFixed(v < 100000 ? 1 : 0) + 'k'
  return (v / 1000000).toFixed(1) + 'M'
}

export const formatEta = (sec) => {
  if (!Number.isFinite(sec) || sec < 0) return '--'
  const s = Math.round(sec)
  if (s < 60) return `${s}s`
  if (s < 3600) {
    const m = Math.floor(s / 60)
    const r = s % 60
    return r > 0 ? `${m}m ${r}s` : `${m}m`
  }
  const h = Math.floor(s / 3600)
  const m = Math.round((s % 3600) / 60)
  return m > 0 ? `${h}h ${m}m` : `${h}h`
}

export const applyMinimapPosition = () => {
  if (!widget) return
  const saved = store.scannerMinimap
  if (saved?.custom && typeof saved.x === 'number' && typeof saved.y === 'number') {
    const maxW = Math.max(0, innerWidth - (widget.offsetWidth || (MAP_PX + 16)))
    const maxH = Math.max(0, innerHeight - (widget.offsetHeight || (MAP_PX + 114)))
    widget.style.left = clamp(Math.round(saved.x), 0, maxW) + 'px'
    widget.style.top = clamp(Math.round(saved.y), 0, maxH) + 'px'
  } else {
    const logoEl = document.getElementById('mg-logo')
    const logoVisible = logoEl && logoEl.style.display !== 'none'
    widget.style.left = '10px'
    widget.style.top = logoVisible ? '36px' : '10px'
  }
}

const syncEditMode = () => {
  if (!widget) return
  if (state.guiOpen) {
    widget.style.pointerEvents = 'auto'
    widget.style.cursor = 'move'
    widget.style.touchAction = 'none'
    widget.style.outline = '1px dashed var(--mg-accent)'
  } else {
    drag = null
    widget.style.pointerEvents = 'none'
    widget.style.cursor = 'default'
    widget.style.outline = 'none'
  }
}

const ensureWidget = () => {
  if (widget && document.body.contains(widget)) return widget

  widget = document.createElement('div')
  widget.id = 'mg-scanner-minimap'
  widget.style.cssText = `
    position:fixed;top:36px;left:10px;z-index:2147483200;display:none;
    width:${MAP_PX + 16}px;padding:7px;background:rgba(16,17,20,0.88);
    border:1px solid rgba(0,0,0,0.92);font-family:${FONT};color:#e8eaed;
    pointer-events:none;user-select:none;box-shadow:0 3px 10px rgba(0,0,0,0.45);
    box-sizing:border-box;
  `

  const head = document.createElement('div')
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-size:11px;margin-bottom:4px;gap:6px'
  subLabel = document.createElement('span')
  subLabel.style.cssText = 'font-weight:700;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
  pctLabel = document.createElement('span')
  pctLabel.style.cssText = 'font-weight:700;color:#3ddc84;flex:none'
  head.append(subLabel, pctLabel)

  mapCanvas = document.createElement('canvas')
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  mapCanvas.width = MAP_PX * dpr
  mapCanvas.height = MAP_PX * dpr
  mapCanvas.style.cssText = `display:block;width:${MAP_PX}px;height:${MAP_PX}px;background:#111317;border:1px solid #2a2d35;image-rendering:pixelated`
  mapCtx = mapCanvas.getContext('2d')
  mapCtx.setTransform(dpr, 0, 0, dpr, 0, 0)

  baseCanvas = document.createElement('canvas')
  baseCanvas.width = MAP_PX * dpr
  baseCanvas.height = MAP_PX * dpr
  baseCtx = baseCanvas.getContext('2d')
  baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0)

  const barTrack = document.createElement('div')
  barTrack.style.cssText = 'height:4px;background:#22252c;margin-top:5px;overflow:hidden'
  pctBarFill = document.createElement('div')
  pctBarFill.style.cssText = 'height:100%;width:0%;background:#3ddc84'
  barTrack.appendChild(pctBarFill)

  // Row 1: target radius + loaded/total chunks + live flight speed
  const flightRow = document.createElement('div')
  flightRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-size:10.5px;color:#aeb4bc;margin-top:5px;line-height:1.25;gap:4px'
  flightLeftEl = document.createElement('span')
  flightRightEl = document.createElement('span')
  flightRightEl.style.fontWeight = '600'
  flightRow.append(flightLeftEl, flightRightEl)

  // Row 2: chunks scanned per sec (ch/s) + prominent live ETA
  const rateRow = document.createElement('div')
  rateRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;font-size:10.5px;color:#cfd4dc;margin-top:2px;line-height:1.3;gap:4px'
  rateLeftEl = document.createElement('span')
  etaRightEl = document.createElement('span')
  etaRightEl.style.fontWeight = '700'
  etaRightEl.style.color = '#38d6ff'
  rateRow.append(rateLeftEl, etaRightEl)

  // Clean 2-column x 3-row stats grid: zero truncation
  const statsGrid = document.createElement('div')
  statsGrid.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:2px 8px;margin-top:4px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.08);font-size:10.5px;line-height:1.35'

  const mkCell = (label, color) => {
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:4px'
    const lbl = document.createElement('span')
    lbl.style.color = color
    lbl.textContent = label
    const val = document.createElement('b')
    val.style.color = '#eef0f4'
    val.textContent = '0'
    row.append(lbl, val)
    statsGrid.appendChild(row)
    return val
  }

  statCells = {
    shulkers: mkCell('Shulkers', '#ff66cc'),
    chests: mkCell('Chests', '#ffcc33'),
    other: mkCell('Other St.', '#d9a066'),
    beds: mkCell('Beds', '#ff5555'),
    portals: mkCell('Portals', '#b266ff'),
    builds: mkCell('Builds', '#58a6ff'),
  }

  // Dragging support ONLY while Right-Shift ClickGUI is open
  widget.addEventListener('pointerdown', (e) => {
    if (!state.guiOpen || e.button !== 0) return
    const rect = widget.getBoundingClientRect()
    drag = {
      startX: e.clientX,
      startY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
    }
    widget.setPointerCapture?.(e.pointerId)
    e.stopPropagation()
    e.preventDefault()
  })

  widget.addEventListener('pointermove', (e) => {
    if (!drag) return
    const nx = clamp(Math.round(drag.startLeft + (e.clientX - drag.startX)), 0, Math.max(0, innerWidth - widget.offsetWidth))
    const ny = clamp(Math.round(drag.startTop + (e.clientY - drag.startY)), 0, Math.max(0, innerHeight - widget.offsetHeight))
    store.scannerMinimap = { x: nx, y: ny, custom: true }
    applyMinimapPosition()
    e.stopPropagation()
  })

  widget.addEventListener('pointerup', (e) => {
    if (!drag) return
    drag = null
    save()
    e.stopPropagation()
  })

  widget.append(head, mapCanvas, barTrack, flightRow, rateRow, statsGrid)
  document.body.appendChild(widget)
  syncEditMode()
  applyMinimapPosition()
  return widget
}

on('guiOpen', () => { syncEditMode(); applyMinimapPosition() })
on('guiClose', () => { syncEditMode() })
window.addEventListener('resize', () => { if (widget && widget.style.display !== 'none') applyMinimapPosition() })

export const hideMinimap = () => {
  if (widget) widget.style.display = 'none'
}

export const resetMinimapCache = () => {
  baseCacheSig = ''
  lastDrawnChunkIdx = 0
}

export const updateMinimap = ({
  enabled,
  showMinimap,
  dim,
  dimState,
  targetRadius,
  progress,
  pilotStatus,
  effectiveBps,
  activeGoal = null,
  waitingOn,
  chunksPerSec = 0,
  etaSeconds = null,
  buildsCount = 0,
  dimChunkBits = null,  // RegionBitset2D (1-bit per chunk, zero array retention)
  dimChunkDelta = null, // Int32Column incremental delta (cleared immediately on draw)
  dimChunksList = null, // legacy [cx0, cz0, ...] fallback
  dimPins,
  force = false,
}) => {
  if (!enabled || !showMinimap || !state.bot) {
    hideMinimap()
    return
  }

  const now = performance.now()
  if (!force && now - lastUpdateMs < 180) return
  lastUpdateMs = now

  ensureWidget()
  if (widget.style.display !== 'block') widget.style.display = 'block'
  syncEditMode()
  applyMinimapPosition()

  const originX = dimState.originX || 0
  const originZ = dimState.originZ || 0
  const pos = state.bot.entity?.position
  const px = pos ? pos.x : originX
  const pz = pos ? pos.z : originZ

  const playerReach = Math.max(Math.abs(px - originX), Math.abs(pz - originZ))
  const viewHalfBlocks = Math.max(targetRadius, Math.ceil((playerReach + 64) / 64) * 64)
  const halfPx = MAP_PX * 0.5
  const scale = (halfPx - 4) / Math.max(16, viewHalfBlocks)
  const chunkPx = Math.max(1.35, 16 * scale)

  const toMapX = (wx) => halfPx + (wx - originX) * scale
  const toMapY = (wz) => halfPx + (wz - originZ) * scale

  const shulkPins = dimPins?.shulkers || []
  const chestPins = dimPins?.chests || []
  const otherPins = dimPins?.otherStorage || []
  const bedPins = dimPins?.beds || []
  const prtPins = dimPins?.portals || []
  const sig = `${dim}|${originX},${originZ}|${targetRadius}|${viewHalfBlocks}`

  const resetBackground = () => {
    baseCtx.fillStyle = '#111317'
    baseCtx.fillRect(0, 0, MAP_PX, MAP_PX)

    const tHalfPx = targetRadius * scale
    baseCtx.fillStyle = '#171b22'
    baseCtx.fillRect(halfPx - tHalfPx, halfPx - tHalfPx, tHalfPx * 2, tHalfPx * 2)
    baseCtx.strokeStyle = 'rgba(255, 255, 255, 0.24)'
    baseCtx.lineWidth = 1
    baseCtx.strokeRect(
      Math.round(halfPx - tHalfPx) + 0.5,
      Math.round(halfPx - tHalfPx) + 0.5,
      Math.round(tHalfPx * 2) - 1,
      Math.round(tHalfPx * 2) - 1
    )

    baseCtx.strokeStyle = 'rgba(255, 255, 255, 0.07)'
    baseCtx.beginPath()
    baseCtx.moveTo(halfPx, halfPx - tHalfPx)
    baseCtx.lineTo(halfPx, halfPx + tHalfPx)
    baseCtx.moveTo(halfPx - tHalfPx, halfPx)
    baseCtx.lineTo(halfPx + tHalfPx, halfPx)
    baseCtx.stroke()
  }

  if (dimChunkBits && typeof dimChunkBits.forEach === 'function') {
    if (sig !== baseCacheSig) {
      baseCacheSig = sig
      resetBackground()
      baseCtx.fillStyle = 'rgba(61, 220, 132, 0.65)'
      dimChunkBits.forEach((cx, cz) => {
        const mx = toMapX(cx * 16)
        const my = toMapY(cz * 16)
        if (mx < -chunkPx || mx > MAP_PX || my < -chunkPx || my > MAP_PX) return
        baseCtx.fillRect(mx, my, chunkPx, chunkPx)
      })
      if (dimChunkDelta) dimChunkDelta.clear()
    } else if (dimChunkDelta && dimChunkDelta.len > 0) {
      const deltaView = dimChunkDelta.view()
      baseCtx.fillStyle = 'rgba(61, 220, 132, 0.65)'
      for (let i = 0; i + 1 < deltaView.length; i += 2) {
        const mx = toMapX(deltaView[i] * 16)
        const my = toMapY(deltaView[i + 1] * 16)
        if (mx < -chunkPx || mx > MAP_PX || my < -chunkPx || my > MAP_PX) continue
        baseCtx.fillRect(mx, my, chunkPx, chunkPx)
      }
      dimChunkDelta.clear()
    }
  } else {
    const list = dimChunksList || []
    if (sig !== baseCacheSig || list.length < lastDrawnChunkIdx) {
      baseCacheSig = sig
      lastDrawnChunkIdx = 0
      resetBackground()
    }
    if (lastDrawnChunkIdx < list.length) {
      baseCtx.fillStyle = 'rgba(61, 220, 132, 0.65)'
      for (let i = lastDrawnChunkIdx; i < list.length; i += 2) {
        const mx = toMapX(list[i] * 16)
        const my = toMapY(list[i + 1] * 16)
        if (mx < -chunkPx || mx > MAP_PX || my < -chunkPx || my > MAP_PX) continue
        baseCtx.fillRect(mx, my, chunkPx, chunkPx)
      }
      lastDrawnChunkIdx = list.length
    }
  }

  mapCtx.save()
  mapCtx.setTransform(1, 0, 0, 1, 0, 0)
  mapCtx.drawImage(baseCanvas, 0, 0)
  mapCtx.restore()

  // Layer markers: Other Storage -> Chests -> Portals -> Beds -> Shulkers on top
  mapCtx.fillStyle = '#d9a066'
  for (let i = Math.max(0, otherPins.length - 500); i < otherPins.length; i++) {
    const p = otherPins[i]
    const x = toMapX(p[0]), y = toMapY(p[1])
    if (x >= 0 && x <= MAP_PX && y >= 0 && y <= MAP_PX) mapCtx.fillRect(x - 0.8, y - 0.8, 1.6, 1.6)
  }

  mapCtx.fillStyle = '#ffcc33'
  for (let i = Math.max(0, chestPins.length - 600); i < chestPins.length; i++) {
    const p = chestPins[i]
    const x = toMapX(p[0]), y = toMapY(p[1])
    if (x >= 0 && x <= MAP_PX && y >= 0 && y <= MAP_PX) mapCtx.fillRect(x - 1.0, y - 1.0, 2.0, 2.0)
  }

  mapCtx.fillStyle = '#b266ff'
  for (let i = 0; i < prtPins.length; i++) {
    const p = prtPins[i]
    const x = toMapX(p[0]), y = toMapY(p[1])
    if (x >= 0 && x <= MAP_PX && y >= 0 && y <= MAP_PX) mapCtx.fillRect(x - 1.2, y - 1.2, 2.4, 2.4)
  }

  mapCtx.fillStyle = '#ff4444'
  for (let i = 0; i < bedPins.length; i++) {
    const p = bedPins[i]
    const x = toMapX(p[0]), y = toMapY(p[1])
    if (x >= 0 && x <= MAP_PX && y >= 0 && y <= MAP_PX) mapCtx.fillRect(x - 1.3, y - 1.3, 2.6, 2.6)
  }

  mapCtx.fillStyle = '#ff66cc'
  for (let i = 0; i < shulkPins.length; i++) {
    const p = shulkPins[i]
    const x = toMapX(p[0]), y = toMapY(p[1])
    if (x >= 0 && x <= MAP_PX && y >= 0 && y <= MAP_PX) mapCtx.fillRect(x - 1.5, y - 1.5, 3.0, 3.0)
  }

  const plX = Math.max(2, Math.min(MAP_PX - 2, toMapX(px)))
  const plY = Math.max(2, Math.min(MAP_PX - 2, toMapY(pz)))

  if (pilotStatus === 'backtracking' && activeGoal) {
    const gx = clamp(toMapX(activeGoal.wx), 2, MAP_PX - 2)
    const gy = clamp(toMapY(activeGoal.wz), 2, MAP_PX - 2)
    mapCtx.strokeStyle = 'rgba(56, 214, 255, 0.72)'
    mapCtx.lineWidth = 1
    mapCtx.beginPath()
    mapCtx.moveTo(plX, plY)
    mapCtx.lineTo(gx, gy)
    mapCtx.stroke()
    mapCtx.strokeRect(gx - 2.5, gy - 2.5, 5, 5)
  }

  mapCtx.fillStyle = '#000000'
  mapCtx.beginPath()
  mapCtx.arc(plX, plY, 3.2, 0, Math.PI * 2)
  mapCtx.fill()
  mapCtx.fillStyle = '#ffffff'
  mapCtx.beginPath()
  mapCtx.arc(plX, plY, 2.1, 0, Math.PI * 2)
  mapCtx.fill()

  subLabel.textContent = `${formatDimensionName(dim)} [${originX}, ${originZ}]`
  pctLabel.textContent = `${progress.pct.toFixed(1)}%`
  pctBarFill.style.width = `${Math.min(100, progress.pct).toFixed(1)}%`
  pctBarFill.style.background =
    pilotStatus === 'waiting' || pilotStatus === 'resync'
      ? '#ffcc33'
      : pilotStatus === 'backtracking'
        ? '#38d6ff'
        : '#3ddc84'

  flightLeftEl.textContent = `±${targetRadius}m · ${fmtCount(progress.loaded)}/${fmtCount(progress.total)} ch`
  if (pilotStatus === 'passive') {
    flightRightEl.style.color = '#9aa0a6'
    flightRightEl.textContent = 'Passive'
  } else if (pilotStatus === 'resync') {
    flightRightEl.style.color = '#ffcc33'
    flightRightEl.textContent = 'Resync'
  } else if (pilotStatus === 'waiting') {
    flightRightEl.style.color = '#ffcc33'
    flightRightEl.textContent = waitingOn ? `Wait ${waitingOn.cx},${waitingOn.cz}` : 'Chunk wait'
  } else if (pilotStatus === 'backtracking') {
    flightRightEl.style.color = '#38d6ff'
    flightRightEl.textContent = (effectiveBps ?? 0) >= 0.5 ? `Gap ${(effectiveBps ?? 0).toFixed(0)} b/s` : 'Gap load'
  } else if (pilotStatus === 'throttled') {
    flightRightEl.style.color = '#9be870'
    flightRightEl.textContent = `${(effectiveBps ?? 0).toFixed(0)} b/s`
  } else {
    flightRightEl.style.color = '#3ddc84'
    flightRightEl.textContent = `${(effectiveBps ?? 0).toFixed(0)} b/s`
  }

  rateLeftEl.textContent = `Rate: ${chunksPerSec.toFixed(1)} ch/s`
  if (progress.loaded >= progress.total && progress.total > 0) {
    etaRightEl.style.color = '#3ddc84'
    etaRightEl.textContent = 'ETA: Done'
  } else {
    etaRightEl.style.color = '#38d6ff'
    etaRightEl.textContent = `ETA: ${formatEta(etaSeconds)}`
  }

  statCells.shulkers.textContent = fmtCount(shulkPins.length)
  statCells.chests.textContent = fmtCount(chestPins.length)
  statCells.other.textContent = fmtCount(otherPins.length)
  statCells.beds.textContent = fmtCount(bedPins.length)
  statCells.portals.textContent = fmtCount(prtPins.length)
  statCells.builds.textContent = fmtCount(buildsCount)
}
