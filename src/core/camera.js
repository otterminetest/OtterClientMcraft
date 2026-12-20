import { state } from './state.js'

let activeFreecamPos = null
let cachedCamera = null
let lastCamLookup = 0

export const setFreecamPos = (pos) => { activeFreecamPos = pos }
export const getFreecamPos = () => activeFreecamPos

// Returns the active camera eye position in Minecraft world coordinates
export const getViewPos = () => {
  if (activeFreecamPos) return activeFreecamPos
  const e = state.bot?.entity
  if (!e?.position) return { x: 0, y: 0, z: 0 }
  return { x: e.position.x, y: e.position.y + (e.eyeHeight ?? 1.62), z: e.position.z }
}

// Finds and caches the main PerspectiveCamera so scene.traverse never runs every frame
export const findCamera = () => {
  if (cachedCamera?.isPerspectiveCamera) return cachedCamera

  const g = globalThis
  const cands = [
    g.world?.camera,
    g.viewer?.camera,
    g.appViewer?.backend?.camera,
    g.appViewer?.worldRenderer?.camera,
    g.threeJsBackend?.camera,
  ]
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i]
    if (c?.isPerspectiveCamera) {
      cachedCamera = c
      return c
    }
  }

  // Throttle expensive scene.traverse fallback to at most once per second
  const now = performance.now()
  if (now - lastCamLookup < 1000) return null
  lastCamLookup = now

  const scene = g.world?.scene ?? g.viewer?.scene ?? g.sceneRef?.current
  let found = null
  scene?.traverse?.(o => { if (!found && o.isPerspectiveCamera) found = o })
  if (found) cachedCamera = found
  return found
}