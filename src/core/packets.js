import { state } from './state.js'
import { modules } from './module.js'
import { executeChatCommand, autopilot, tickAutopilot, onAutopilotServerPosition } from './commands.js'

const CHAT_PKT_RE = /^(chat|chat_message|chat_command|chat_command_signed|command_execution)$/
const MOVE_RE = /^(position|position_look|look|flying)$/

export const hookClientWrite = () => {
  const bot = state.bot
  const c = bot?._client
  if (!c || c.__mgHooked) return
  c.__mgHooked = true

  // 1. Hook bot.chat directly so ".commands" never even reach the packet serializer
  if (typeof bot.chat === 'function' && !bot.__mgChatHooked) {
    bot.__mgChatHooked = true
    const origChat = bot.chat.bind(bot)
    bot.chat = (msg, ...rest) => {
      if (typeof msg === 'string' && msg.trim().startsWith('.')) {
        executeChatCommand(msg)
        return
      }
      return origChat(msg, ...rest)
    }
  }

  // 2. Prepend S2C `position` hook BEFORE Mineflayer's `teleport_confirm` echo so ground-spoofers
  //    (.goto, Flight, NoFall, WorldScanner) NEVER corrupt the server's awaitingPositionFromClient packet!
  const onRawServerPos = (pkt) => {
    state.inServerPositionEcho = true
    queueMicrotask(() => { state.inServerPositionEcho = false })
    try { onAutopilotServerPosition(pkt) } catch { /* ignore */ }
    for (const m of modules) {
      if (m.enabled && typeof m.onServerPosition === 'function') {
        try { m.onServerPosition(m, pkt) } catch { /* ignore */ }
      }
    }
  }
  if (typeof c.prependListener === 'function') {
    c.prependListener('position', onRawServerPos)
  } else if (typeof c.on === 'function') {
    c.on('position', onRawServerPos)
  }

  // 3. Tick .goto autopilot on physicsTick
  bot.on('physicsTick', tickAutopilot)

  // 4. Hook low-level client.write as a safety net for chat packets + module packet hooks
  const orig = c.write.bind(c)
  c.write = (name, params) => {
    if (CHAT_PKT_RE.test(name) && params) {
      const text = params.message ?? params.command ?? ''
      if (typeof text === 'string' && text.trim().startsWith('.')) {
        executeChatCommand(text)
        return // Drop packet completely so the server never sees it
      }
    }

    // Pass Mineflayer's synchronous `teleport_confirm` `position_look` echo untouched!
    if (state.inServerPositionEcho && MOVE_RE.test(name)) {
      return orig(name, params)
    }

    if (autopilot.active && autopilot.resyncHoldTicks <= 0 && params && MOVE_RE.test(name)) {
      if ('onGround' in params) params.onGround = true
      if ('flags' in params) params.flags = (params.flags | 0) | 1
    }

    for (const m of modules) {
      if (!m.enabled || !m.onPacketOut) continue
      try { if (m.onPacketOut(m, name, params) === false) return } catch (e) { console.error(e) }
    }
    return orig(name, params)
  }
}
