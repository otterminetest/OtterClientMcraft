export const state = { bot: null, guiOpen: false }

export const key = (x, y, z) => `${x},${y},${z}`
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v))
export const hash = (s) => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return Math.abs(h) }
export const gameCanvas = () => document.querySelector('#viewer-canvas') || [...document.querySelectorAll('canvas')].find(c => c.id !== 'mg-canvas')
export const isTyping = () => {
  const a = document.activeElement
  const tag = (a?.tagName || '').toLowerCase()
  return tag === 'input' || tag === 'textarea' || !!a?.isContentEditable
}

// Suppresses mcraft.fun's pointerlockchange -> pause-screen (Esc menu) reaction when OtterClient opens its own GUI
let suppressPlcUntil = 0
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('pointerlockchange', (e) => {
    if (!document.pointerLockElement && performance.now() < suppressPlcUntil) {
      e.stopImmediatePropagation()
    }
  }, true)
}

export const exitPointerLockSilently = () => {
  suppressPlcUntil = performance.now() + 400
  try { document.exitPointerLock?.() } catch { /* ignore */ }
}