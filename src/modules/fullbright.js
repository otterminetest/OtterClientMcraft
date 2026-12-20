import { defineModule } from '../core/module.js'
import { state, clamp, gameCanvas } from '../core/state.js'
import { getViewPos } from '../core/camera.js'

let svg = null
let gammaFuncs = null
let lastGammaVal = ''
let lastFilterStr = ''
let currentExp = 1.0        // smoothly interpolated gamma exponent (1.0 = untouched, < 1.0 = brighter shadows)
let cachedEnvLight = 1.0
let lastEnvSampleTime = 0
let extraLight = null       // Three.js AmbientLight injected into the scene when available

const ensureFilter = () => {
  if (svg) return
  svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('style', 'position:absolute;width:0;height:0;pointer-events:none')
  svg.innerHTML = `<filter id="mg-gamma" color-interpolation-filters="sRGB"><feComponentTransfer>${['R', 'G', 'B'].map(c => `<feFunc${c} type="gamma" amplitude="1" exponent="1" offset="0"/>`).join('')}</feComponentTransfer></filter>`
  document.body.appendChild(svg)
  gammaFuncs = [...svg.querySelectorAll('[type="gamma"]')]
}

const setGammaExponent = (exp) => {
  ensureFilter()
  const val = exp.toFixed(2)
  if (val === lastGammaVal) return
  lastGammaVal = val
  for (let i = 0; i < gammaFuncs.length; i++) {
    gammaFuncs[i].setAttribute('exponent', val)
  }
}

const setCanvasFilter = (c, filterStr) => {
  if (lastFilterStr === filterStr && c.style.filter === filterStr) return
  lastFilterStr = filterStr
  c.style.filter = filterStr
}

const samplePos = { x: 0, y: 0, z: 0 }

// Estimates how bright the player's current environment is on a 0.0 (pitch dark cave/night) to 1.0 (bright sunlit day) scale
const sampleEnvironmentLight = () => {
  const bot = state.bot
  if (!bot?.entity?.position) return 1.0

  const dim = String(bot.game?.dimension ?? 'overworld').replace(/^minecraft:/, '')
  const vp = getViewPos()
  let pos
  if (globalThis.Vec3) {
    pos = new globalThis.Vec3(Math.floor(vp.x), Math.floor(vp.y), Math.floor(vp.z))
  } else {
    samplePos.x = Math.floor(vp.x); samplePos.y = Math.floor(vp.y); samplePos.z = Math.floor(vp.z)
    pos = samplePos
  }

  let blockLight = 0
  let skyLight = dim === 'overworld' ? 15 : 0
  const b = bot.blockAt(pos, false)
  if (b) {
    if (typeof b.light === 'number') blockLight = b.light
    if (typeof b.skyLight === 'number') skyLight = b.skyLight
  }

  let sunFactor = 1.0
  if (dim === 'overworld' && typeof bot.time?.timeOfDay === 'number') {
    const t = bot.time.timeOfDay % 24000
    if (t >= 13000 && t <= 23000) sunFactor = 0.22
    else if (t > 12000 && t < 13000) sunFactor = 1 - ((t - 12000) / 1000) * 0.78
    else if (t > 23000) sunFactor = 0.22 + ((t - 23000) / 1000) * 0.78
  } else if (dim === 'the_nether' || dim === 'the_end') {
    sunFactor = 0.0
  }

  const effectiveSky = skyLight * sunFactor
  const effectiveLight = Math.max(blockLight, effectiveSky)
  return clamp(effectiveLight / 15, 0, 1)
}

// Optional Three.js scene AmbientLight boost (lifts dark 3D meshes directly in WebGL with zero CPU cost)
const updateSceneLight = (strength) => {
  const scene = globalThis.world?.scene ?? globalThis.viewer?.scene ?? globalThis.sceneRef?.current
  const THREE = globalThis.THREE
  if (!scene || !THREE?.AmbientLight) return

  if (!fullbright.enabled || strength <= 0.01) {
    if (extraLight) {
      scene.remove(extraLight)
      extraLight = null
    }
    return false
  }
  if (!extraLight) {
    extraLight = new THREE.AmbientLight(0xffffff, strength)
    extraLight.name = 'mg-fullbright-light'
  }
  if (extraLight.parent !== scene) scene.add(extraLight)
  extraLight.intensity = strength
  return true
}

const apply = () => {
  const c = gameCanvas()
  if (!c) return
  if (!fullbright.enabled || !state.bot) {
    setCanvasFilter(c, '')
    updateSceneLight(0)
    return
  }

  const S = fullbright.s
  if (S.mode === 'Adaptive') {
    const boost = clamp(1 - currentExp, 0, 0.85)
    if (boost < 0.015) {
      setCanvasFilter(c, '')
      updateSceneLight(0)
    } else {
      // Use native WebGL AmbientLight + hardware GPU-composited CSS brightness() instead of
      // software CPU-readback SVG feComponentTransfer filters, preserving huge FPS on integrated/HiDPI GPUs
      const has3DLight = updateSceneLight(boost * 1.45)
      const cssMult = +(1 + boost * (has3DLight ? 0.85 : 1.55)).toFixed(2)
      setCanvasFilter(c, cssMult > 1.01 ? `brightness(${cssMult})` : '')
    }
  } else if (S.mode === 'Gamma') {
    setGammaExponent(S.gamma)
    setCanvasFilter(c, 'url(#mg-gamma)')
    updateSceneLight(0.8)
  } else {
    setCanvasFilter(c, `brightness(${S.brightness})`)
    updateSceneLight(0)
  }
}

setInterval(() => { if (state.bot && fullbright.enabled) apply() }, 3000)

const fullbright = defineModule({
  id: 'fullbright', name: 'Fullbright', category: 'Render',
  description: 'Darkness boost: Adaptive, Gamma, or Brightness',
  settings: [
    { key: 'mode', name: 'Mode', type: 'enum', values: ['Adaptive', 'Gamma', 'Brightness'], default: 'Adaptive', description: 'Adaptive: dynamic shadow lift | Gamma: fixed curve | Brightness: linear gain' },
    { key: 'minGamma', name: 'Dark gamma', type: 'number', min: 0.2, max: 0.9, step: 0.05, default: 0.42, description: 'Dark-area gamma floor (lower = brighter)' },
    { key: 'maxGamma', name: 'Bright gamma', type: 'number', min: 0.7, max: 1.0, step: 0.05, default: 1.0, description: 'Daylight gamma ceiling (1.0 = stock)' },
    { key: 'speed', name: 'Adapt speed', type: 'number', min: 1, max: 15, step: 0.5, default: 4, description: 'Light-to-dark transition rate' },
    { key: 'gamma', name: 'Fixed gamma', type: 'number', min: 0.2, max: 1, step: 0.05, default: 0.45, description: 'Fixed gamma exponent (lower = brighter)' },
    { key: 'brightness', name: 'Brightness', type: 'number', min: 1, max: 3, step: 0.1, default: 1.8, description: 'Linear brightness multiplier' },
  ],
  info: (m) => m.s.mode === 'Adaptive' ? `${Math.round((1 - currentExp) * 100)}%` : m.s.mode,
  onChange: () => { lastFilterStr = ''; apply() },
  onEnable: (m) => {
    cachedEnvLight = sampleEnvironmentLight()
    lastEnvSampleTime = performance.now()
    currentExp = m.s.minGamma + cachedEnvLight * (m.s.maxGamma - m.s.minGamma)
    lastFilterStr = ''
    apply()
  },
  onDisable: () => {
    currentExp = 1.0
    apply()
  },
  onDetach: () => {
    const c = gameCanvas()
    if (c) setCanvasFilter(c, '')
    updateSceneLight(0)
  },
  onFrame: (m, dt) => {
    if (m.s.mode !== 'Adaptive') return
    const now = performance.now()
    // Sample chunk light at 10 Hz instead of 60 Hz
    if (now - lastEnvSampleTime >= 100) {
      lastEnvSampleTime = now
      cachedEnvLight = sampleEnvironmentLight()
    }
    const targetExp = m.s.minGamma + cachedEnvLight * (m.s.maxGamma - m.s.minGamma)
    const alpha = 1 - Math.exp(-m.s.speed * dt)
    const nextExp = currentExp + (targetExp - currentExp) * alpha
    if (Math.abs(nextExp - currentExp) > 0.006) {
      currentExp = nextExp
      apply()
    }
  },
})

export default fullbright