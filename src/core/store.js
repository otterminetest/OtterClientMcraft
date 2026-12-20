import { STORE_KEY } from './config.js'

export let store = {}
try { store = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') } catch { /* ignore */ }
store.modules ??= {}
store.windows ??= {}
store.hud ??= { x: 6, y: 6 }

export const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(store)) } catch { /* ignore */ } }

// Migrate legacy default keybinds (ChunkBorders: KeyG -> null, Freecam: KeyV -> KeyB, Flight: KeyF -> KeyG)
if (!store._otterBindsV2) {
  store._otterBindsV2 = true
  const cb = store.modules['chunk-borders']
  if (cb && cb.bind === 'KeyG') delete cb.bind
  const fc = store.modules['freecam']
  if (fc && fc.bind === 'KeyV') delete fc.bind
  const fl = store.modules['flight']
  if (fl && fl.bind === 'KeyF') delete fl.bind
  save()
}

// Migrate all flying module speeds from blocks/tick (0.05..5) to blocks/sec (1..100 b/s) and clean up removed new-chunks
if (!store._otterBpsUnifiedV1) {
  store._otterBpsUnifiedV1 = true
  delete store.modules['new-chunks']

  const fl = store.modules.flight?.settings
  if (fl) {
    if (typeof fl.speed === 'number' && fl.speed <= 5) fl.speed = Math.max(1, Math.round(fl.speed * 20))
    if (typeof fl.verticalSpeed === 'number' && fl.verticalSpeed <= 5) fl.verticalSpeed = Math.max(1, Math.round(fl.verticalSpeed * 20))
  }

  const nc = store.modules.noclip?.settings
  if (nc) {
    if (typeof nc.speed === 'number' && nc.speed <= 5) nc.speed = Math.max(1, Math.round(nc.speed * 20))
    if (typeof nc.verticalSpeed === 'number' && nc.verticalSpeed <= 5) nc.verticalSpeed = Math.max(1, Math.round(nc.verticalSpeed * 20))
  }

  const ws = store.modules['world-scanner']?.settings
  if (ws && typeof ws.speed === 'number' && ws.speed <= 5) {
    ws.speed = 100
  }

  save()
}
