import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'

let activeRun = 0

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// Returns the number of container slots (excluding the player's 36-slot inventory)
const getContainerSlotCount = (win) => {
  if (!win?.slots) return 0
  if (typeof win.inventoryStart === 'number' && win.inventoryStart > 0) {
    return win.inventoryStart
  }
  return Math.max(0, win.slots.length - 36)
}

// Drop a full stack from a specific slot onto the ground (Ctrl + Q = mode 4, button 1)
const dropSlot = async (bot, slot) => {
  try {
    // Pass () => {} callback or await promise so mineflayer doesn't wait indefinitely on server transaction acks
    const p = bot.clickWindow(slot, 1, 4, () => {})
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch { /* ignore */ }
}

const cleanWindow = async (m, win) => {
  const bot = state.bot
  if (!m.enabled || !bot || !win) return

  const runId = ++activeRun

  // Wait briefly for the server's window_items packet to populate win.slots
  if (m.s.startDelay > 0) await sleep(m.s.startDelay)
  if (!m.enabled || runId !== activeRun || bot.currentWindow !== win) return

  const count = getContainerSlotCount(win)
  if (count <= 0) return

  // Collect all occupied slot indices in the container
  const slots = []
  for (let i = 0; i < count; i++) {
    if (win.slots[i]) slots.push(i)
  }
  if (!slots.length) {
    if (m.s.autoClose && bot.currentWindow === win) {
      try { bot.closeWindow(win) } catch { /* ignore */ }
    }
    return
  }

  if (m.s.order === 'Reverse') slots.reverse()
  else if (m.s.order === 'Random') slots.sort(() => Math.random() - 0.5)

  for (const slot of slots) {
    if (!m.enabled || runId !== activeRun || bot.currentWindow !== win) return
    if (!win.slots[slot]) continue

    await dropSlot(bot, slot)

    if (m.s.delay > 0) {
      await sleep(m.s.delay)
    }
  }

  if (!m.enabled || runId !== activeRun || bot.currentWindow !== win) return

  if (m.s.autoClose) {
    try { bot.closeWindow(win) } catch { /* ignore */ }
  }
}

const chestCleaner = defineModule({
  id: 'chest-cleaner', name: 'ChestCleaner', category: 'World', bind: null,
  description: 'Auto-drop container contents on open',
  settings: [
    { key: 'delay', name: 'Delay (ms)', type: 'number', min: 0, max: 300, step: 10, default: 40, description: 'Interval per slot drop (0 = instant)' },
    { key: 'startDelay', name: 'Start delay (ms)', type: 'number', min: 0, max: 500, step: 25, default: 100, description: 'Initial wait for container slot sync' },
    { key: 'order', name: 'Order', type: 'enum', values: ['Top-down', 'Reverse', 'Random'], default: 'Top-down', description: 'Slot traversal order' },
    { key: 'autoClose', name: 'Auto close', type: 'bool', default: true, description: 'Close container when empty' },
    { name: 'Clean open container', type: 'button', text: 'Clean now', description: 'Drop all slots in active container', action: (m) => {
      const win = state.bot?.currentWindow
      if (win) cleanWindow(m, win)
    } },
  ],
  info: (m) => `${m.s.delay}ms`,
  onEnable: (m) => {
    // If a container is already open when toggled on, clean it immediately
    const win = state.bot?.currentWindow
    if (win) cleanWindow(m, win)
  },
  onDisable: () => {
    activeRun++
  },
  botEvents: {
    windowOpen: (m, win) => {
      cleanWindow(m, win)
    },
    windowClose: () => {
      activeRun++
    },
  },
})

export default chestCleaner