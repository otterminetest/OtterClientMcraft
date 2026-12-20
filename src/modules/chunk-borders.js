import { defineModule } from '../core/module.js'
import { state } from '../core/state.js'
import { colMinY, getWorldColumn } from '../core/tracker.js'
import { edge, getCtx } from '../core/render.js'

// Vanilla Minecraft F3+G chunk border layout:
// - Red   (alpha 0.5): Vertical lines at the 16 corners of the 3x3 chunk grid around you (excluding the 4 inner blue corners)
// - Blue  (alpha 1.0): Vertical lines at the 4 corners of your current chunk + horizontal 16x16 rings every 16 blocks in Y
// - Yellow(alpha 1.0): Vertical lines every 2 blocks along the 4 walls of your chunk + horizontal 16x16 rings every 2 blocks in Y

const getWorldBounds = () => {
  const bot = state.bot
  const p = bot?.entity?.position
  const col = p ? getWorldColumn(bot.world, p.x >> 4, p.z >> 4) : null
  const minY = col ? colMinY(col) : (typeof bot?.game?.minY === 'number' ? bot.game.minY : -64)
  const height = col?.sections?.length ? col.sections.length * 16 : (bot?.game?.height ?? 384)
  return { minY, maxY: minY + height }
}

// Subdivide long vertical lines into 8-block steps so 3D near-plane clipping stays exact at steep camera angles
const drawVerticalLine = (toClip, x, z, minY, maxY) => {
  const step = 8
  for (let y = minY; y < maxY; y += step) {
    const y2 = Math.min(maxY, y + step)
    edge(toClip(x, y, z), toClip(x, y2, z))
  }
}

// Subdivide horizontal 16-block chunk perimeter edges into 4-block steps
const drawHorizontalRing = (toClip, ox, oz, y) => {
  const step = 4
  for (let i = 0; i < 16; i += step) {
    const i2 = i + step
    edge(toClip(ox + i,  y, oz),      toClip(ox + i2, y, oz))
    edge(toClip(ox + 16, y, oz + i),  toClip(ox + 16, y, oz + i2))
    edge(toClip(ox + i2, y, oz + 16), toClip(ox + i,  y, oz + 16))
    edge(toClip(ox,      y, oz + i2), toClip(ox,      y, oz + i))
  }
}

const chunkBorders = defineModule({
  id: 'chunk-borders', name: 'ChunkBorders', category: 'Render', default: false, bind: null,
  description: 'Vanilla F3+G chunk & section grid',
  settings: [
    { key: 'rangeY', name: 'Vertical range', type: 'number', min: 32, max: 384, step: 16, default: 128, description: 'Vertical grid render span' },
    { key: 'lineWidth', name: 'Line width', type: 'number', min: 0.5, max: 3, step: 0.5, default: 1.2 },
  ],
  render: (m, toClip) => {
    const ctx = getCtx()
    const p = state.bot?.entity?.position
    if (!ctx || !p) return

    const { minY: worldMinY, maxY: worldMaxY } = getWorldBounds()
    const rY = m.s.rangeY
    const py = Math.floor(p.y)
    // Snap minY and maxY to 16-block section boundaries within rangeY of the player
    const minY = Math.max(worldMinY, Math.floor((py - rY) / 16) * 16)
    const maxY = Math.min(worldMaxY, Math.ceil((py + rY) / 16) * 16)

    const ox = (Math.floor(p.x) >> 4) * 16
    const oz = (Math.floor(p.z) >> 4) * 16

    ctx.save()
    ctx.lineWidth = m.s.lineWidth

    // 1. RED: Outer 3x3 chunk corners
    ctx.strokeStyle = '#ff2222'
    ctx.globalAlpha = 0.55
    ctx.beginPath()
    for (const dx of [-16, 0, 16, 32]) {
      for (const dz of [-16, 0, 16, 32]) {
        // Skip the 4 inner corners of the current chunk (drawn in blue below)
        if ((dx === 0 || dx === 16) && (dz === 0 || dz === 16)) continue
        drawVerticalLine(toClip, ox + dx, oz + dz, minY, maxY)
      }
    }
    ctx.stroke()

    // 2. YELLOW: 2-block subdivisions on the current chunk's 4 walls + horizontal rings every 2 blocks
    ctx.strokeStyle = '#ffff00'
    ctx.globalAlpha = 0.85
    ctx.beginPath()
    for (let i = 2; i < 16; i += 2) {
      drawVerticalLine(toClip, ox + i,  oz,      minY, maxY)
      drawVerticalLine(toClip, ox + i,  oz + 16, minY, maxY)
      drawVerticalLine(toClip, ox,      oz + i,  minY, maxY)
      drawVerticalLine(toClip, ox + 16, oz + i,  minY, maxY)
    }
    for (let y = minY; y <= maxY; y += 2) {
      if (y % 16 !== 0) drawHorizontalRing(toClip, ox, oz, y)
    }
    ctx.stroke()

    // 3. BLUE: 4 corners of the current chunk + horizontal section rings every 16 blocks
    ctx.strokeStyle = '#3f66ff'
    ctx.globalAlpha = 1.0
    ctx.beginPath()
    for (const dx of [0, 16]) {
      for (const dz of [0, 16]) {
        drawVerticalLine(toClip, ox + dx, oz + dz, minY, maxY)
      }
    }
    for (let y = minY; y <= maxY; y += 16) {
      drawHorizontalRing(toClip, ox, oz, y)
    }
    ctx.stroke()

    ctx.restore()
  },
})

export default chunkBorders
