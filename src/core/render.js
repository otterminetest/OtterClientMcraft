import { state, gameCanvas } from './state.js'
import { modules } from './module.js'
import { getViewPos, findCamera } from './camera.js'
import { FONT } from './theme.js'
import { renderAutopilot, autopilot } from './commands.js'

let canvas = null
let ctx = null
let rafId = null
let lastFrame = performance.now()
let renderPaused = false
let canvasDirty = false
const preWebGLHooks = []

export const NEAR = 0.05
export const CENTER = [0, 0, 0, 1]   // crosshair in clip space

export const addPreWebGLHook = (fn) => {
  if (!preWebGLHooks.includes(fn)) preWebGLHooks.push(fn)
}

// Cached current-frame projection parameters for zero-allocation 3D line/point drawing
let pCx = 0, pCy = 0, pCz = 0
let pCosY = 1, pSinY = 0, pCosP = 1, pSinP = 0
let pFx = 1, pFy = 1
let pHalfW = 960, pHalfH = 540

// ───────────────────────── Safe WebGL Render Pause & Pre-Render Hook ─────────────────────────
const ensureWebGLPauseHook = () => {
  const r = globalThis.renderer
  if (!r?.render || r.__mgPauseHooked) return
  r.__mgPauseHooked = true
  const origRender = r.render
  r.render = function (scene, cam, ...rest) {
    if (renderPaused || document.hidden) {
      if (cam?.updateMatrixWorld) {
        try { cam.updateMatrixWorld() } catch { /* ignore */ }
      }
      return
    }
    for (let i = 0; i < preWebGLHooks.length; i++) {
      try { preWebGLHooks[i](scene, cam) } catch (e) { console.error(e) }
    }
    return origRender.call(this, scene, cam, ...rest)
  }
}

export const setRenderPaused = (paused) => {
  ensureWebGLPauseHook()
  renderPaused = Boolean(paused)
  if (renderPaused && ctx && canvasDirty) {
    ctx.clearRect(0, 0, innerWidth, innerHeight)
    canvasDirty = false
  }
}

export const isRenderPaused = () => renderPaused

// ───────────────────────── Background Tab Anti-Freeze Worker ─────────────────────────
let bgWorker = null

const clampGameTimestamps = () => {
  const now = performance.now()
  lastFrame = now
  const ps = globalThis.playerState
  if (ps && typeof ps.lastUpdateTime === 'number' && now - ps.lastUpdateTime > 120) {
    ps.lastUpdateTime = now - 50
  }
  const dr = globalThis.documentRenderer
  if (dr && typeof dr.lastRenderTime === 'number' && now - dr.lastRenderTime > 120) {
    dr.lastRenderTime = now - 16
  }
}

const initBackgroundWorker = () => {
  if (bgWorker) return
  try {
    const code = `setInterval(() => postMessage(0), 50);`
    const blob = new Blob([code], { type: 'application/javascript' })
    const url = URL.createObjectURL(blob)
    bgWorker = new Worker(url)
    bgWorker.onmessage = () => {
      ensureWebGLPauseHook()
      if (!document.hidden && !renderPaused) return
      clampGameTimestamps()
      if (document.hidden && state.bot) {
        for (let i = 0; i < modules.length; i++) {
          const m = modules[i]
          if (m.enabled && m.onFrame) {
            try { m.onFrame(m, 0.05) } catch (e) { console.error(e) }
          }
        }
      }
    }
  } catch { /* fallback if Worker CSP restricted */ }
}

document.addEventListener('visibilitychange', () => {
  clampGameTimestamps()
})

// ───────────────────────── Projection & Drawing ─────────────────────────
export const getProjector = () => {
  const e = state.bot?.entity
  if (!e?.position) return null
  const W = innerWidth, H = innerHeight
  const camPos = getViewPos()
  pCx = camPos.x; pCy = camPos.y; pCz = camPos.z

  const cam = findCamera()
  const fov = cam?.fov ?? globalThis.options?.fov ?? globalThis.settings?.fov ?? 75
  pCosY = Math.cos(-e.yaw); pSinY = Math.sin(-e.yaw)
  pCosP = Math.cos(-e.pitch); pSinP = Math.sin(-e.pitch)
  pFy = 1 / Math.tan(fov * Math.PI / 360)
  pFx = pFy / (W / H)
  pHalfW = W * 0.5
  pHalfH = H * 0.5

  return (x, y, z) => {
    const dx = x - pCx, dy = y - pCy, dz = z - pCz
    const x1 = dx * pCosY + dz * pSinY
    const z1 = -dx * pSinY + dz * pCosY
    const y2 = dy * pCosP - z1 * pSinP
    const z2 = dy * pSinP + z1 * pCosP
    return [x1 * pFx, y2 * pFy, 0, -z2]
  }
}

export const toScreen = (c) => [(c[0] / c[3] + 1) * pHalfW, (1 - c[1] / c[3]) * pHalfH]

export const edge = (a, b) => {
  let aw = a[3], bw = b[3]
  if (aw < NEAR && bw < NEAR) return
  let ax = a[0], ay = a[1], bx = b[0], by = b[1]
  if (aw < NEAR) { const t = (NEAR - aw) / (bw - aw); ax += (bx - ax) * t; ay += (by - ay) * t; aw = NEAR }
  else if (bw < NEAR) { const t = (NEAR - bw) / (aw - bw); bx += (ax - bx) * t; by += (ay - by) * t; bw = NEAR }
  ctx.moveTo((ax / aw + 1) * pHalfW, (1 - ay / aw) * pHalfH)
  ctx.lineTo((bx / bw + 1) * pHalfW, (1 - by / bw) * pHalfH)
}

// Zero-allocation 3D world-space line segment projector + near-plane clipper
export const edgeWorld = (x0, y0, z0, x1, y1, z1) => {
  const dx0 = x0 - pCx, dy0 = y0 - pCy, dz0 = z0 - pCz
  const rx0 = dx0 * pCosY + dz0 * pSinY
  const rz0 = -dx0 * pSinY + dz0 * pCosY
  let ax = rx0 * pFx
  let ay = (dy0 * pCosP - rz0 * pSinP) * pFy
  let aw = -(dy0 * pSinP + rz0 * pCosP)

  const dx1 = x1 - pCx, dy1 = y1 - pCy, dz1 = z1 - pCz
  const rx1 = dx1 * pCosY + dz1 * pSinY
  const rz1 = -dx1 * pSinY + dz1 * pCosY
  let bx = rx1 * pFx
  let by = (dy1 * pCosP - rz1 * pSinP) * pFy
  let bw = -(dy1 * pSinP + rz1 * pCosP)

  if (aw < NEAR && bw < NEAR) return
  if (aw < NEAR) {
    const t = (NEAR - aw) / (bw - aw)
    ax += (bx - ax) * t
    ay += (by - ay) * t
    aw = NEAR
  } else if (bw < NEAR) {
    const t = (NEAR - bw) / (aw - bw)
    bx += (ax - bx) * t
    by += (ay - by) * t
    bw = NEAR
  }

  ctx.moveTo((ax / aw + 1) * pHalfW, (1 - ay / aw) * pHalfH)
  ctx.lineTo((bx / bw + 1) * pHalfW, (1 - by / bw) * pHalfH)
}

// Zero-allocation 3D world-space horizontal quad filler with exact near-plane polygon clipping
const qInX = new Float64Array(4), qInY = new Float64Array(4), qInW = new Float64Array(4)
const qOutX = new Float64Array(6), qOutY = new Float64Array(6), qOutW = new Float64Array(6)

export const fillHorizontalQuadWorld = (x0, z0, x1, z1, y) => {
  const vx0 = x0, vz0 = z0
  const vx1 = x1, vz1 = z0
  const vx2 = x1, vz2 = z1
  const vx3 = x0, vz3 = z1
  const dy = y - pCy
  const dyCosP = dy * pCosP
  const dySinP = dy * pSinP

  let dx = vx0 - pCx, dz = vz0 - pCz, rx = dx * pCosY + dz * pSinY, rz = -dx * pSinY + dz * pCosY
  qInX[0] = rx * pFx; qInY[0] = (dyCosP - rz * pSinP) * pFy; qInW[0] = -(dySinP + rz * pCosP)

  dx = vx1 - pCx; dz = vz1 - pCz; rx = dx * pCosY + dz * pSinY; rz = -dx * pSinY + dz * pCosY
  qInX[1] = rx * pFx; qInY[1] = (dyCosP - rz * pSinP) * pFy; qInW[1] = -(dySinP + rz * pCosP)

  dx = vx2 - pCx; dz = vz2 - pCz; rx = dx * pCosY + dz * pSinY; rz = -dx * pSinY + dz * pCosY
  qInX[2] = rx * pFx; qInY[2] = (dyCosP - rz * pSinP) * pFy; qInW[2] = -(dySinP + rz * pCosP)

  dx = vx3 - pCx; dz = vz3 - pCz; rx = dx * pCosY + dz * pSinY; rz = -dx * pSinY + dz * pCosY
  qInX[3] = rx * pFx; qInY[3] = (dyCosP - rz * pSinP) * pFy; qInW[3] = -(dySinP + rz * pCosP)

  if (qInW[0] < NEAR && qInW[1] < NEAR && qInW[2] < NEAR && qInW[3] < NEAR) return

  let outCount = 0
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) & 3
    const aw = qInW[i], bw = qInW[j]
    const aIn = aw >= NEAR, bIn = bw >= NEAR
    if (aIn) {
      qOutX[outCount] = qInX[i]
      qOutY[outCount] = qInY[i]
      qOutW[outCount] = aw
      outCount++
    }
    if (aIn !== bIn) {
      const t = (NEAR - aw) / (bw - aw)
      qOutX[outCount] = qInX[i] + (qInX[j] - qInX[i]) * t
      qOutY[outCount] = qInY[i] + (qInY[j] - qInY[i]) * t
      qOutW[outCount] = NEAR
      outCount++
    }
  }

  if (outCount < 3) return
  const w0 = qOutW[0]
  ctx.moveTo((qOutX[0] / w0 + 1) * pHalfW, (1 - qOutY[0] / w0) * pHalfH)
  for (let i = 1; i < outCount; i++) {
    const wi = qOutW[i]
    ctx.lineTo((qOutX[i] / wi + 1) * pHalfW, (1 - qOutY[i] / wi) * pHalfH)
  }
  ctx.closePath()
}

// Writes clip-space [x, y, w] into out[offset..offset+2] with zero heap allocation
const projectInto = (x, y, z, out, offset) => {
  const dx = x - pCx, dy = y - pCy, dz = z - pCz
  const x1 = dx * pCosY + dz * pSinY
  const z1 = -dx * pSinY + dz * pCosY
  out[offset] = x1 * pFx
  out[offset + 1] = (dy * pCosP - z1 * pSinP) * pFy
  out[offset + 2] = -(dy * pSinP + z1 * pCosP)
}

const edgeBuf = (buf, i3, j3) => {
  let aw = buf[i3 + 2], bw = buf[j3 + 2]
  if (aw < NEAR && bw < NEAR) return
  let ax = buf[i3], ay = buf[i3 + 1], bx = buf[j3], by = buf[j3 + 1]
  if (aw < NEAR) { const t = (NEAR - aw) / (bw - aw); ax += (bx - ax) * t; ay += (by - ay) * t; aw = NEAR }
  else if (bw < NEAR) { const t = (NEAR - bw) / (aw - bw); bx += (ax - bx) * t; by += (ay - by) * t; bw = NEAR }
  ctx.moveTo((ax / aw + 1) * pHalfW, (1 - ay / aw) * pHalfH)
  ctx.lineTo((bx / bw + 1) * pHalfW, (1 - by / bw) * pHalfH)
}

const EDGES_FLAT = [
  0, 3,  3, 9,  9, 6,  6, 0,
  12, 15,  15, 21,  21, 18,  18, 12,
  0, 12,  3, 15,  6, 18,  9, 21,
]
const FACES_FLAT = [
  0, 3, 9, 6,
  12, 15, 21, 18,
  0, 3, 15, 12,
  6, 9, 21, 18,
  0, 6, 18, 12,
  3, 9, 21, 15,
]

let boxBuf = new Float64Array(24 * 64)

const fillBoxCorners = (it, base) => {
  projectInto(it.x0, it.y0, it.z0, boxBuf, base)
  projectInto(it.x1, it.y0, it.z0, boxBuf, base + 3)
  projectInto(it.x0, it.y0, it.z1, boxBuf, base + 6)
  projectInto(it.x1, it.y0, it.z1, boxBuf, base + 9)
  projectInto(it.x0, it.y1, it.z0, boxBuf, base + 12)
  projectInto(it.x1, it.y1, it.z0, boxBuf, base + 15)
  projectInto(it.x0, it.y1, it.z1, boxBuf, base + 18)
  projectInto(it.x1, it.y1, it.z1, boxBuf, base + 21)
}

const rect2DBuf = (base, outRect) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (let k = 0; k < 24; k += 3) {
    const w = boxBuf[base + k + 2]
    if (w < NEAR) return false
    const sx = (boxBuf[base + k] / w + 1) * pHalfW
    const sy = (1 - boxBuf[base + k + 1] / w) * pHalfH
    if (sx < x0) x0 = sx
    if (sy < y0) y0 = sy
    if (sx > x1) x1 = sx
    if (sy > y1) y1 = sy
  }
  outRect[0] = x0; outRect[1] = y0; outRect[2] = x1 - x0; outRect[3] = y1 - y0
  return true
}

const tmpRect = [0, 0, 0, 0]

export const drawItems = (toClip, items, o = {}) => {
  const n = items.length
  if (!n) return
  if (boxBuf.length < n * 24) {
    boxBuf = new Float64Array(Math.ceil((n * 24) * 1.5))
  }

  const firstColor = items[0].color
  let singleColor = true
  for (let i = 0; i < n; i++) {
    fillBoxCorners(items[i], i * 24)
    if (items[i].color !== firstColor) singleColor = false
  }

  ctx.lineWidth = o.lineWidth ?? 1
  ctx.lineJoin = 'round'
  const is2D = o.mode === '2D'

  const renderColorBatch = (color, indices) => {
    const count = indices ? indices.length : n
    if (o.fill) {
      ctx.globalAlpha = o.fillAlpha ?? 0.15
      ctx.fillStyle = color
      ctx.beginPath()
      for (let idx = 0; idx < count; idx++) {
        const i = indices ? indices[idx] : idx
        const base = i * 24
        if (is2D) {
          if (rect2DBuf(base, tmpRect)) ctx.rect(tmpRect[0], tmpRect[1], tmpRect[2], tmpRect[3])
          continue
        }
        for (let f = 0; f < 24; f += 4) {
          const i0 = base + FACES_FLAT[f], i1 = base + FACES_FLAT[f + 1], i2 = base + FACES_FLAT[f + 2], i3 = base + FACES_FLAT[f + 3]
          const w0 = boxBuf[i0 + 2], w1 = boxBuf[i1 + 2], w2 = boxBuf[i2 + 2], w3 = boxBuf[i3 + 2]
          if (w0 < NEAR || w1 < NEAR || w2 < NEAR || w3 < NEAR) continue
          ctx.moveTo((boxBuf[i0] / w0 + 1) * pHalfW, (1 - boxBuf[i0 + 1] / w0) * pHalfH)
          ctx.lineTo((boxBuf[i1] / w1 + 1) * pHalfW, (1 - boxBuf[i1 + 1] / w1) * pHalfH)
          ctx.lineTo((boxBuf[i2] / w2 + 1) * pHalfW, (1 - boxBuf[i2 + 1] / w2) * pHalfH)
          ctx.lineTo((boxBuf[i3] / w3 + 1) * pHalfW, (1 - boxBuf[i3 + 1] / w3) * pHalfH)
          ctx.closePath()
        }
      }
      ctx.fill()
    }

    ctx.globalAlpha = o.alpha ?? 0.9
    ctx.strokeStyle = color
    ctx.beginPath()
    for (let idx = 0; idx < count; idx++) {
      const i = indices ? indices[idx] : idx
      const base = i * 24
      if (is2D) {
        if (rect2DBuf(base, tmpRect)) ctx.rect(tmpRect[0], tmpRect[1], tmpRect[2], tmpRect[3])
      } else {
        for (let e = 0; e < 24; e += 2) {
          edgeBuf(boxBuf, base + EDGES_FLAT[e], base + EDGES_FLAT[e + 1])
        }
      }
    }
    if (o.tracers) {
      for (let idx = 0; idx < count; idx++) {
        const it = items[indices ? indices[idx] : idx]
        edge(CENTER, toClip((it.x0 + it.x1) * 0.5, (it.y0 + it.y1) * 0.5, (it.z0 + it.z1) * 0.5))
      }
    }
    ctx.stroke()
  }

  if (singleColor) {
    renderColorBatch(firstColor, null)
  } else {
    const groups = new Map()
    for (let i = 0; i < n; i++) {
      const c = items[i].color
      let g = groups.get(c)
      if (!g) groups.set(c, (g = []))
      g.push(i)
    }
    for (const [color, indices] of groups) {
      renderColorBatch(color, indices)
    }
  }
  ctx.globalAlpha = 1
}

export const drawLabels = (toClip, items, textOf, size = 12) => {
  ctx.font = `500 ${size}px ${FONT}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'bottom'
  ctx.lineWidth = 3
  ctx.strokeStyle = 'rgba(0,0,0,0.8)'
  ctx.globalAlpha = 1
  const maxW = innerWidth + 80, maxH = innerHeight + 20
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    const c = toClip((it.x0 + it.x1) * 0.5, it.y1 + 0.15, (it.z0 + it.z1) * 0.5)
    if (c[3] < NEAR) continue
    const sx = (c[0] / c[3] + 1) * pHalfW
    const sy = (1 - c[1] / c[3]) * pHalfH
    if (sx < -80 || sx > maxW || sy < -20 || sy > maxH) continue
    const text = textOf(it)
    ctx.fillStyle = it.color
    ctx.strokeText(text, sx, sy)
    ctx.fillText(text, sx, sy)
  }
}

export const getCtx = () => ctx

const resize = () => {
  if (!canvas) return
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
  canvas.width = Math.floor(innerWidth * dpr)
  canvas.height = Math.floor(innerHeight * dpr)
  canvas.style.width = innerWidth + 'px'
  canvas.style.height = innerHeight + 'px'
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  canvasDirty = true
}
window.addEventListener('resize', resize)

export const ensureCanvas = () => {
  initBackgroundWorker()
  ensureWebGLPauseHook()
  if (canvas && document.body.contains(canvas)) return
  canvas = document.createElement('canvas')
  canvas.id = 'mg-canvas'
  const gc = gameCanvas()
  if (gc?.parentElement) gc.insertAdjacentElement('afterend', canvas)
  else document.body.appendChild(canvas)
  ctx = canvas.getContext('2d')
  resize()
}
export const clearCanvas = () => {
  if (ctx && canvasDirty) {
    ctx.clearRect(0, 0, innerWidth, innerHeight)
    canvasDirty = false
  }
}

const loop = () => {
  rafId = requestAnimationFrame(loop)
  const now = performance.now()
  const dt = Math.min((now - lastFrame) / 1000, 0.1)
  lastFrame = now
  const bot = state.bot
  if (bot) {
    for (let i = 0; i < modules.length; i++) {
      const m = modules[i]
      if (m.enabled && m.onFrame) {
        try { m.onFrame(m, dt) } catch (e) { console.error(e) }
      }
    }
  }
  if (!ctx || renderPaused || document.hidden) return
  if (!bot?.entity?.position) {
    if (canvasDirty) {
      ctx.clearRect(0, 0, innerWidth, innerHeight)
      canvasDirty = false
    }
    return
  }

  let hasActiveRender = autopilot.active
  if (!hasActiveRender) {
    for (let i = 0; i < modules.length; i++) {
      const m = modules[i]
      if (m.enabled && m.render) { hasActiveRender = true; break }
    }
  }

  if (!hasActiveRender) {
    if (canvasDirty) {
      ctx.clearRect(0, 0, innerWidth, innerHeight)
      canvasDirty = false
    }
    return
  }

  ctx.clearRect(0, 0, innerWidth, innerHeight)
  canvasDirty = true

  const toClip = getProjector()
  if (!toClip) return
  for (let i = 0; i < modules.length; i++) {
    const m = modules[i]
    if (m.enabled && m.render) {
      try { m.render(m, toClip) } catch (e) { console.error(e) }
    }
  }
  if (autopilot.active) renderAutopilot(toClip)
  ctx.globalAlpha = 1
}
export const startLoop = () => { if (!rafId) { lastFrame = performance.now(); loop() } }
