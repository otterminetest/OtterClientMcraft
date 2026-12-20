let container = null

const COLORS = {
  on: '#3ddc84',
  off: '#ff5555',
  info: '#38d6ff',
  warn: '#ffcc33',
  purple: '#b266ff',
}

const ensureContainer = () => {
  if (container && document.body.contains(container)) return container
  container = document.createElement('div')
  container.id = 'mg-toasts'
  document.body.appendChild(container)
  return container
}

/**
 * Show a sleek toast notification in the bottom-right corner.
 * @param {string} text
 * @param {'on'|'off'|'info'|'warn'|'purple'} [kind='info']
 * @param {number} [duration=2600]
 */
export const toast = (text, kind = 'info', duration = 2600) => {
  // Do not accumulate DOM toast nodes while the browser tab is in the background
  if (document.hidden) return

  const wrap = ensureContainer()
  const item = document.createElement('div')
  item.className = 'mg-toast'
  const barColor = COLORS[kind] ?? COLORS.info
  item.style.borderLeft = `3px solid ${barColor}`
  item.innerHTML = text

  wrap.appendChild(item)

  while (wrap.children.length > 6) {
    wrap.firstElementChild?.remove()
  }

  requestAnimationFrame(() => item.classList.add('show'))

  setTimeout(() => {
    item.classList.remove('show')
    setTimeout(() => item.remove(), 220)
  }, duration)
}
