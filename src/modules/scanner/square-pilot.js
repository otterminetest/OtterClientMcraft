// ───────────────────────── Uncapped Closed-Loop Adaptive Speed Controller, Zero-Overlap Square Spiral & Cluster Gap-Backtracking ─────────────────────────

export const MAX_ALLOWED_SPEED_BPS = 400
export const DEFAULT_SCANNER_CAP_BPS = 300
export const INITIAL_PROBE_SPEED_BPS = 64
export const TICKS_PER_SEC = 20

const clampNum = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)

const snapCardinalDir = (dx, dz) => {
  if (Math.abs(dx) >= Math.abs(dz)) {
    return { dirX: dx >= 0 ? 1 : -1, dirZ: 0 }
  }
  return { dirX: 0, dirZ: dz >= 0 ? 1 : -1 }
}

/**
 * Generates exact 1-chunk-spaced perimeter waypoints for a closed, zero-overlap clockwise square ring
 * of radius `C` chunks around `(oCx, oCz)`.
 */
export const buildSquareRingWaypoints = (oCx, oCz, prevC, C, startCx = null, startCz = null) => {
  const mkPt = (cx, cz, dirX, dirZ, isTransition = false) => ({
    cx,
    cz,
    wx: cx * 16 + 8,
    wz: cz * 16 + 8,
    dirX,
    dirZ,
    inX: isTransition ? 0 : -dirZ,
    inZ: isTransition ? 0 : dirX,
    outX: isTransition ? 0 : dirZ,
    outZ: isTransition ? 0 : -dirX,
    isTransition,
    isBacktrack: false,
  })

  const perim = []
  perim.push(mkPt(oCx, oCz - C, 1, 0, false))
  for (let x = oCx + 1; x <= oCx + C; x++) perim.push(mkPt(x, oCz - C, 1, 0, false))
  for (let z = oCz - C + 1; z <= oCz + C; z++) perim.push(mkPt(oCx + C, z, 0, 1, false))
  for (let x = oCx + C - 1; x >= oCx - C; x--) perim.push(mkPt(x, oCz + C, -1, 0, false))
  for (let z = oCz + C - 1; z >= oCz - C; z--) perim.push(mkPt(oCx - C, z, 0, -1, false))
  for (let x = oCx - C + 1; x < oCx; x++) perim.push(mkPt(x, oCz - C, 1, 0, false))

  const canonStartZ = oCz - Math.max(0, prevC)
  const useCanonicalNorth =
    startCx === null ||
    startCz === null ||
    (Math.abs(startCx - oCx) <= 2 && Math.abs(startCz - canonStartZ) <= 2)

  if (useCanonicalNorth) {
    const pts = []
    for (let z = canonStartZ - 1; z > oCz - C; z--) {
      pts.push(mkPt(oCx, z, 0, -1, true))
    }
    pts.push({
      ...perim[0],
      dirX: 0,
      dirZ: -1,
      inX: 1,
      inZ: 0,
      outX: -1,
      outZ: 0,
    })
    for (let i = 1; i < perim.length; i++) pts.push(perim[i])
    return pts
  }

  let bestIdx = 0
  let bestDistSq = Infinity
  for (let i = 0; i < perim.length; i++) {
    const dx = perim[i].cx - startCx
    const dz = perim[i].cz - startCz
    const dSq = dx * dx + dz * dz
    if (dSq < bestDistSq) {
      bestDistSq = dSq
      bestIdx = i
    }
  }

  const entry = perim[bestIdx]
  const pts = []
  const steps = Math.max(Math.abs(entry.cx - startCx), Math.abs(entry.cz - startCz))
  if (steps > 1) {
    const { dirX, dirZ } = snapCardinalDir(entry.cx - startCx, entry.cz - startCz)
    for (let s = 1; s < steps; s++) {
      const t = s / steps
      const cx = Math.round(startCx + (entry.cx - startCx) * t)
      const cz = Math.round(startCz + (entry.cz - startCz) * t)
      const prev = pts[pts.length - 1]
      if (!prev || prev.cx !== cx || prev.cz !== cz) {
        pts.push(mkPt(cx, cz, dirX, dirZ, true))
      }
    }
  }

  for (let k = 0; k < perim.length; k++) {
    pts.push(perim[(bestIdx + k) % perim.length])
  }
  return pts
}

const isChebyshevRingComplete = (oCx, oCz, r, isChunkReady) => {
  if (r === 0) return isChunkReady(oCx, oCz)
  for (let dx = -r; dx <= r; dx++) {
    if (!isChunkReady(oCx + dx, oCz - r) || !isChunkReady(oCx + dx, oCz + r)) return false
  }
  for (let dz = -r + 1; dz <= r - 1; dz++) {
    if (!isChunkReady(oCx - r, oCz + dz) || !isChunkReady(oCx + r, oCz + dz)) return false
  }
  return true
}

/**
 * Scans shells `[startR .. checkR]` around `(oCx, oCz)` for any missed/unscraped chunks and clusters them
 * into view-circle dwell centroids ordered by greedy nearest-neighbor from `(curCx, curCz)`.
 */
export const buildGapBacktrackWaypoints = ({
  oCx,
  oCz,
  curCx,
  curCz,
  startR = 0,
  checkR,
  liveLoadRadius = 5,
  isChunkReady,
  maxGoals = 64,
}) => {
  const R = clampNum(Math.floor(liveLoadRadius || 5), 2, 14)
  const missed = []
  let newConfirmedFullR = Math.max(0, Math.floor(startR || 0))
  let sawGap = false

  for (let r = newConfirmedFullR; r <= checkR; r++) {
    let ringClean = true
    if (r === 0) {
      if (!isChunkReady(oCx, oCz)) {
        missed.push({ cx: oCx, cz: oCz })
        ringClean = false
      }
    } else {
      for (let dx = -r; dx <= r; dx++) {
        if (!isChunkReady(oCx + dx, oCz - r)) { missed.push({ cx: oCx + dx, cz: oCz - r }); ringClean = false }
        if (!isChunkReady(oCx + dx, oCz + r)) { missed.push({ cx: oCx + dx, cz: oCz + r }); ringClean = false }
      }
      for (let dz = -r + 1; dz <= r - 1; dz++) {
        if (!isChunkReady(oCx - r, oCz + dz)) { missed.push({ cx: oCx - r, cz: oCz + dz }); ringClean = false }
        if (!isChunkReady(oCx + r, oCz + dz)) { missed.push({ cx: oCx + r, cz: oCz + dz }); ringClean = false }
      }
    }
    if (ringClean && !sawGap) {
      newConfirmedFullR = r + 1
    } else if (!ringClean) {
      sawGap = true
    }
  }

  if (missed.length === 0) {
    return { goals: [], totalMissed: 0, confirmedFullR: newConfirmedFullR }
  }

  const clusterR = clampNum(Math.floor((R - 1) * 0.72), 1, 6)
  const maxCoverEuclid = Math.max(1.5, R - 0.65)
  const used = new Uint8Array(missed.length)
  let remainingCount = missed.length
  let cursorCx = curCx
  let cursorCz = curCz
  const goals = []

  while (remainingCount > 0 && goals.length < maxGoals) {
    let bestSeedIdx = -1
    let bestDistSq = Infinity
    for (let i = 0; i < missed.length; i++) {
      if (used[i]) continue
      const dx = missed[i].cx - cursorCx
      const dz = missed[i].cz - cursorCz
      const dSq = dx * dx + dz * dz
      if (dSq < bestDistSq) {
        bestDistSq = dSq
        bestSeedIdx = i
      }
    }
    if (bestSeedIdx < 0) break

    const seed = missed[bestSeedIdx]
    let sumX = 0, sumZ = 0, cnt = 0
    const localSpan = clusterR * 2
    for (let i = 0; i < missed.length; i++) {
      if (used[i]) continue
      if (Math.abs(missed[i].cx - seed.cx) <= localSpan && Math.abs(missed[i].cz - seed.cz) <= localSpan) {
        sumX += missed[i].cx
        sumZ += missed[i].cz
        cnt++
      }
    }

    const centCx = cnt > 0 ? clampNum(Math.round(sumX / cnt), seed.cx - clusterR, seed.cx + clusterR) : seed.cx
    const centCz = cnt > 0 ? clampNum(Math.round(sumZ / cnt), seed.cz - clusterR, seed.cz + clusterR) : seed.cz

    const targetChunks = []
    for (let i = 0; i < missed.length; i++) {
      if (used[i]) continue
      const dx = missed[i].cx - centCx
      const dz = missed[i].cz - centCz
      if (Math.max(Math.abs(dx), Math.abs(dz)) <= clusterR && Math.hypot(dx, dz) <= maxCoverEuclid) {
        used[i] = 1
        remainingCount--
        targetChunks.push([missed[i].cx, missed[i].cz])
      }
    }

    if (!used[bestSeedIdx]) {
      used[bestSeedIdx] = 1
      remainingCount--
      targetChunks.push([seed.cx, seed.cz])
    }

    const { dirX, dirZ } = snapCardinalDir(centCx - cursorCx, centCz - cursorCz)
    goals.push({
      cx: centCx,
      cz: centCz,
      wx: centCx * 16 + 8,
      wz: centCz * 16 + 8,
      dirX,
      dirZ,
      inX: 0,
      inZ: 0,
      outX: 0,
      outZ: 0,
      isTransition: false,
      isBacktrack: true,
      targetChunks,
    })

    cursorCx = centCx
    cursorCz = centCz
  }

  return { goals, totalMissed: missed.length, confirmedFullR: newConfirmedFullR }
}

/**
 * Picks the next non-overlapping square flight ring radius `C_next` based on the exact outer frontier
 * of already-loaded/scraped chunks (`firstUnscrapedR`) and the server's verified chunk-load radius `R`.
 */
export const pickNextAdaptiveRingRadius = ({
  oCx,
  oCz,
  prevRingC,
  confirmedFullR = 0,
  liveLoadRadius,
  autoSpacing,
  manualSpacingBlocks,
  isChunkReady,
  maxSearchRings = 800,
}) => {
  const R = clampNum(Math.floor(liveLoadRadius || 5), 2, 14)

  if (!autoSpacing) {
    const manualStep = Math.max(2, Math.round((manualSpacingBlocks || 128) / 16))
    return { nextC: Math.max(1, prevRingC + manualStep), confirmedFullR }
  }

  let fullR = Math.max(0, Math.floor(confirmedFullR || 0))
  let firstUnscrapedR = null
  const limit = Math.max(prevRingC, fullR) + maxSearchRings

  for (let r = fullR; r <= limit; r++) {
    if (isChebyshevRingComplete(oCx, oCz, r, isChunkReady)) {
      if (firstUnscrapedR === null) fullR = r + 1
    } else {
      firstUnscrapedR = r
      break
    }
  }

  const inwardReach = clampNum(R - 1, 1, 10)
  if (firstUnscrapedR === null) {
    return {
      nextC: Math.max(1, prevRingC + Math.max(2, 2 * R - 2)),
      confirmedFullR: fullR,
    }
  }

  const nextC = prevRingC === 0
    ? Math.max(1, firstUnscrapedR + inwardReach)
    : Math.max(prevRingC + 1, firstUnscrapedR + inwardReach)

  return { nextC, confirmedFullR: fullR }
}

const isWaypointSwathAlreadyScraped = (pt, inwardHalf, outwardHalf, isChunkReady) => {
  if (!isChunkReady(pt.cx, pt.cz)) return false
  for (let off = 1; off <= inwardHalf; off++) {
    if (!isChunkReady(pt.cx + pt.inX * off, pt.cz + pt.inZ * off)) return false
  }
  for (let off = 1; off <= outwardHalf; off++) {
    if (!isChunkReady(pt.cx + pt.outX * off, pt.cz + pt.outZ * off)) return false
  }
  return true
}

const ensureActiveRoute = ({
  dimState,
  oCx,
  oCz,
  curCx,
  curCz,
  targetRadiusBlocks,
  liveLoadRadius,
  autoSpacing,
  spacingBlocks,
  isChunkReady,
}) => {
  if (
    Array.isArray(dimState.ringPts) &&
    dimState.ringPts.length > 0 &&
    typeof dimState.wpIdx === 'number' &&
    dimState.wpIdx < dimState.ringPts.length &&
    dimState.lastAutoSpacing === Boolean(autoSpacing) &&
    (autoSpacing || dimState.sqSpacing === spacingBlocks)
  ) {
    return
  }

  const R = clampNum(Math.floor(liveLoadRadius || 5), 2, 14)
  const outwardHalf = Math.max(1, Math.floor((R - 1) * 0.7))
  const targetRChunks = Math.max(1, Math.floor((targetRadiusBlocks || 2500) / 16))
  const prevC = (dimState.lastAutoSpacing === Boolean(autoSpacing) && (autoSpacing || dimState.sqSpacing === spacingBlocks))
    ? Math.max(0, Math.floor(dimState.ringC ?? 0))
    : 0

  if (prevC > 0) {
    const checkR = (prevC >= targetRChunks || prevC + outwardHalf >= targetRChunks)
      ? targetRChunks
      : Math.min(targetRChunks, Math.max(1, prevC - 1))

    const gapPlan = buildGapBacktrackWaypoints({
      oCx,
      oCz,
      curCx,
      curCz,
      startR: dimState.confirmedFullR ?? 0,
      checkR,
      liveLoadRadius: R,
      isChunkReady,
    })

    dimState.confirmedFullR = gapPlan.confirmedFullR
    if (gapPlan.goals.length > 0) {
      dimState.routeMode = 'backtrack'
      dimState.ringPts = gapPlan.goals
      dimState.wpIdx = 0
      dimState.justBuiltRing = false
      dimState.backtrackDwell = null
      dimState.lastAutoSpacing = Boolean(autoSpacing)
      dimState.sqSpacing = spacingBlocks
      return
    }
  }

  const wasBacktracking = dimState.routeMode === 'backtrack'
  const { nextC, confirmedFullR } = pickNextAdaptiveRingRadius({
    oCx,
    oCz,
    prevRingC: prevC,
    confirmedFullR: dimState.confirmedFullR ?? 0,
    liveLoadRadius: R,
    autoSpacing,
    manualSpacingBlocks: spacingBlocks,
    isChunkReady,
  })

  dimState.confirmedFullR = confirmedFullR
  dimState.routeMode = 'ring'
  dimState.ringPts = buildSquareRingWaypoints(
    oCx,
    oCz,
    prevC,
    nextC,
    wasBacktracking ? curCx : null,
    wasBacktracking ? curCz : null,
  )
  dimState.ringC = nextC
  dimState.wpIdx = 0
  dimState.justBuiltRing = true
  dimState.backtrackDwell = null
  dimState.lastAutoSpacing = Boolean(autoSpacing)
  dimState.sqSpacing = spacingBlocks
}

export const getUpcomingSquarePreview = (dimState, _oCx, _oCz, count = 20) => {
  const out = []
  const pts = dimState?.ringPts
  if (!Array.isArray(pts) || !pts.length) return out
  const start = clampNum(Math.floor(dimState.wpIdx ?? 0), 0, pts.length - 1)
  const stride = dimState.routeMode === 'backtrack' ? 1 : Math.max(1, Math.floor((dimState.ringC ?? 4) / 4))
  for (let i = start, added = 0; i < pts.length && added < count; i += stride, added++) {
    out.push(pts[i])
  }
  if (out.length && pts[pts.length - 1] !== out[out.length - 1]) {
    out.push(pts[pts.length - 1])
  }
  return out
}

const probeAheadLoadedHorizon = (posX, posZ, uX, uZ, distToGoal, pts, wpIdx, maxSteps, isChunkLoadedRaw) => {
  let loaded = 0
  for (let k = 1; k <= maxSteps; k++) {
    const dBlocks = k * 16
    let pCx, pCz
    if (dBlocks <= distToGoal + 4 || !pts || pts.length === 0) {
      pCx = Math.floor((posX + uX * dBlocks) / 16)
      pCz = Math.floor((posZ + uZ * dBlocks) / 16)
    } else {
      const extraSteps = Math.max(0, Math.round((dBlocks - distToGoal) / 16))
      const idx = Math.min(pts.length - 1, wpIdx + extraSteps)
      pCx = pts[idx].cx
      pCz = pts[idx].cz
    }
    if (isChunkLoadedRaw(pCx, pCz)) loaded++
    else break
  }
  return loaded
}

/**
 * Advances along the adaptive square spiral (or nearest-neighbor gap-backtrack route) and computes the next
 * 1-tick displacement `(stepX, stepZ)` with closed-loop AIMD/BBR chunk-loading speed control.
 *
 * Self-tunes `adaptiveBps` both DOWN (to `6 b/s` on slow servers) and UP (past `100 b/s` up to `maxBps = 400 b/s`
 * on fast servers when forward horizon and perpendicular swaths load cleanly without gaps or setbacks).
 */
export const stepSquareSpiralPilot = ({
  posX,
  posZ,
  dimState,
  targetRadiusBlocks = 2500,
  autoSpacing = true,
  spacingBlocks = 128,
  configuredSpeedBps = DEFAULT_SCANNER_CAP_BPS,
  measuredChunksPerSec = 0,
  liveLoadRadius = 5,
  waitForChunks = true,
  retrySeconds = 15,
  nowMs = 0,
  isChunkReady,
  isChunkLoadedRaw,
  onChunkTimeout,
}) => {
  const maxBps = clampNum(Number(configuredSpeedBps) || DEFAULT_SCANNER_CAP_BPS, 1, MAX_ALLOWED_SPEED_BPS)
  const oCx = Math.floor((dimState.originX || 0) / 16)
  const oCz = Math.floor((dimState.originZ || 0) / 16)
  const myCx = Math.floor(posX / 16)
  const myCz = Math.floor(posZ / 16)
  const R = clampNum(Math.floor(liveLoadRadius || 5), 2, 14)
  const inwardHalf = Math.max(1, R - 1)
  const outwardHalf = Math.max(1, Math.floor((R - 1) * 0.7))

  if (!Number.isFinite(dimState.adaptiveBps) || dimState.adaptiveBps <= 0) {
    dimState.adaptiveBps = waitForChunks ? Math.min(maxBps, INITIAL_PROBE_SPEED_BPS) : maxBps
  } else if (dimState.adaptiveBps > maxBps) {
    dimState.adaptiveBps = maxBps
  }

  ensureActiveRoute({
    dimState,
    oCx,
    oCz,
    curCx: myCx,
    curCz: myCz,
    targetRadiusBlocks,
    liveLoadRadius: R,
    autoSpacing,
    spacingBlocks,
    isChunkReady,
  })

  // Fast-skip already-scraped segments on initial ring creation/resume
  let skipped = 0
  if (dimState.justBuiltRing && dimState.routeMode !== 'backtrack') {
    while (skipped < 800) {
      const pts = dimState.ringPts
      if (!pts || dimState.wpIdx >= pts.length) {
        dimState.ringPts = null
        ensureActiveRoute({
          dimState, oCx, oCz, curCx: myCx, curCz: myCz,
          targetRadiusBlocks, liveLoadRadius: R, autoSpacing, spacingBlocks, isChunkReady,
        })
        break
      }
      const cand = pts[dimState.wpIdx]
      const swathDone = cand.isTransition
        ? isChunkReady(cand.cx, cand.cz)
        : isWaypointSwathAlreadyScraped(cand, inwardHalf, outwardHalf, isChunkReady)
      if (!swathDone) break
      dimState.wpIdx++
      skipped++
    }
    dimState.justBuiltRing = false
  }

  // Auto-advance any backtrack goal whose target pocket already finished loading in our approaching view circle
  let btGuard = 0
  while (
    btGuard++ < 64 &&
    dimState.ringPts &&
    dimState.wpIdx < dimState.ringPts.length &&
    dimState.ringPts[dimState.wpIdx]?.isBacktrack
  ) {
    const btPt = dimState.ringPts[dimState.wpIdx]
    const allReady = Array.isArray(btPt.targetChunks) && btPt.targetChunks.length > 0
      ? btPt.targetChunks.every(([tx, tz]) => isChunkReady(tx, tz))
      : isChunkReady(btPt.cx, btPt.cz)
    if (!allReady) break
    dimState.wpIdx++
    dimState.backtrackDwell = null
    dimState.waitState = null
    if (dimState.wpIdx >= dimState.ringPts.length) {
      dimState.ringPts = null
      ensureActiveRoute({
        dimState, oCx, oCz, curCx: myCx, curCz: myCz,
        targetRadiusBlocks, liveLoadRadius: R, autoSpacing, spacingBlocks, isChunkReady,
      })
    }
  }

  if (!dimState.ringPts || dimState.wpIdx >= dimState.ringPts.length) {
    dimState.ringPts = null
    ensureActiveRoute({
      dimState, oCx, oCz, curCx: myCx, curCz: myCz,
      targetRadiusBlocks, liveLoadRadius: R, autoSpacing, spacingBlocks, isChunkReady,
    })
  }

  let curPt = dimState.ringPts[dimState.wpIdx]
  let distToGoal = Math.hypot(curPt.wx - posX, curPt.wz - posZ)
  const handoffDist = clampNum((dimState.adaptiveBps / TICKS_PER_SEC) * 0.85 + 1.5, 6.0, 14.5)

  // Handle arrival at a backtrack pocket centroid: dwell while pocket chunks stream in
  if (curPt.isBacktrack && distToGoal <= handoffDist) {
    const targets = Array.isArray(curPt.targetChunks) && curPt.targetChunks.length
      ? curPt.targetChunks
      : [[curPt.cx, curPt.cz]]
    let readyNow = 0
    let firstUnready = null
    for (let i = 0; i < targets.length; i++) {
      const [tx, tz] = targets[i]
      if (isChunkReady(tx, tz)) readyNow++
      else if (!firstUnready) firstUnready = { cx: tx, cz: tz }
    }

    if (!firstUnready || !waitForChunks) {
      dimState.wpIdx++
      dimState.backtrackDwell = null
      dimState.waitState = null
      if (dimState.wpIdx >= dimState.ringPts.length) {
        dimState.ringPts = null
        ensureActiveRoute({
          dimState, oCx, oCz, curCx: myCx, curCz: myCz,
          targetRadiusBlocks, liveLoadRadius: R, autoSpacing, spacingBlocks, isChunkReady,
        })
      }
      curPt = dimState.ringPts[dimState.wpIdx]
      distToGoal = Math.hypot(curPt.wx - posX, curPt.wz - posZ)
    } else {
      if (!dimState.backtrackDwell || dimState.backtrackDwell.wpIdx !== dimState.wpIdx) {
        dimState.backtrackDwell = { wpIdx: dimState.wpIdx, startedAt: nowMs, lastProgressAt: nowMs, readyCount: readyNow }
      } else if (readyNow > dimState.backtrackDwell.readyCount) {
        dimState.backtrackDwell.readyCount = readyNow
        dimState.backtrackDwell.lastProgressAt = nowMs
      }

      const dwellLimitMs = clampNum((retrySeconds || 15) * 650, 4000, 14000)
      if (nowMs - dimState.backtrackDwell.lastProgressAt >= dwellLimitMs) {
        for (let i = 0; i < targets.length; i++) {
          const [tx, tz] = targets[i]
          if (!isChunkReady(tx, tz)) onChunkTimeout?.(tx, tz)
        }
        dimState.backtrackDwell = null
        dimState.waitState = null
        dimState.wpIdx++
        if (dimState.wpIdx >= dimState.ringPts.length) {
          dimState.ringPts = null
          ensureActiveRoute({
            dimState, oCx, oCz, curCx: myCx, curCz: myCz,
            targetRadiusBlocks, liveLoadRadius: R, autoSpacing, spacingBlocks, isChunkReady,
          })
        }
        curPt = dimState.ringPts[dimState.wpIdx]
        distToGoal = Math.hypot(curPt.wx - posX, curPt.wz - posZ)
      } else {
        const waitObj = {
          key: `${firstUnready.cx},${firstUnready.cz}`,
          cx: firstUnready.cx,
          cz: firstUnready.cz,
          startedAt: dimState.backtrackDwell.lastProgressAt,
        }
        dimState.waitState = waitObj
        return {
          goal: curPt,
          ringC: dimState.ringC,
          stepX: 0,
          stepZ: 0,
          effectiveBps: 0,
          adaptiveBps: +dimState.adaptiveBps.toFixed(1),
          maxBps,
          status: 'backtracking',
          waitingOn: waitObj,
          skipped,
        }
      }
    }
  } else {
    // Allow multi-waypoint handoff along straight segments at >100 b/s without losing corner precision
    let handoffs = 0
    while (
      handoffs < 2 &&
      !curPt.isBacktrack &&
      distToGoal <= handoffDist &&
      (!waitForChunks || isChunkLoadedRaw(curPt.cx, curPt.cz))
    ) {
      dimState.wpIdx++
      dimState.waitState = null
      dimState.catchupState = null
      if (dimState.wpIdx >= dimState.ringPts.length) {
        dimState.ringPts = null
        ensureActiveRoute({
          dimState, oCx, oCz, curCx: myCx, curCz: myCz,
          targetRadiusBlocks, liveLoadRadius: R, autoSpacing, spacingBlocks, isChunkReady,
        })
      }
      curPt = dimState.ringPts[dimState.wpIdx]
      distToGoal = Math.hypot(curPt.wx - posX, curPt.wz - posZ)
      handoffs++
    }
  }

  const uX = distToGoal > 1e-4 ? (curPt.wx - posX) / distToGoal : curPt.dirX
  const uZ = distToGoal > 1e-4 ? (curPt.wz - posZ) / distToGoal : curPt.dirZ

  let cruiseBps = maxBps
  let status = curPt.isBacktrack ? 'backtracking' : 'cruising'
  let waitingOn = null

  if (waitForChunks) {
    const curLoaded = isChunkLoadedRaw(myCx, myCz)
    const aheadLoaded = probeAheadLoadedHorizon(
      posX, posZ, uX, uZ, distToGoal,
      dimState.ringPts, dimState.wpIdx, R + 2, isChunkLoadedRaw,
    )

    let unreadySwathNow = 0
    let lagNear = 0
    let lagCritical = 0

    if (!curPt.isTransition && !curPt.isBacktrack) {
      for (let off = 1; off <= inwardHalf; off++) {
        if (!isChunkReady(curPt.cx + curPt.inX * off, curPt.cz + curPt.inZ * off)) unreadySwathNow++
      }
      for (let off = 1; off <= outwardHalf; off++) {
        if (!isChunkReady(curPt.cx + curPt.outX * off, curPt.cz + curPt.outZ * off)) unreadySwathNow++
      }

      for (let b = 1; b <= 2; b++) {
        if (dimState.wpIdx >= b) {
          const bp = dimState.ringPts[dimState.wpIdx - b]
          if (bp && !bp.isTransition && !bp.isBacktrack) {
            for (let off = 1; off <= inwardHalf; off++) {
              if (!isChunkReady(bp.cx + bp.inX * off, bp.cz + bp.inZ * off)) lagNear++
            }
            const checkOut = Math.min(2, outwardHalf)
            for (let off = 1; off <= checkOut; off++) {
              if (!isChunkReady(bp.cx + bp.outX * off, bp.cz + bp.outZ * off)) lagNear++
            }
          }
        }
      }

      const backEdgeIdx = clampNum(R - 2, 2, 4)
      if (dimState.wpIdx >= backEdgeIdx) {
        const critPt = dimState.ringPts[dimState.wpIdx - backEdgeIdx]
        if (critPt && !critPt.isTransition && !critPt.isBacktrack) {
          for (let off = 1; off <= inwardHalf; off++) {
            if (!isChunkReady(critPt.cx + critPt.inX * off, critPt.cz + critPt.inZ * off)) lagCritical++
          }
        }
      }
    }

    const healthyHorizon = Math.max(2, R - 2)
    if (aheadLoaded >= healthyHorizon && lagNear === 0 && lagCritical === 0) {
      // Probe upward smoothly — accelerates past 100 b/s up to maxBps whenever server chunk streaming keeps up!
      const boost = aheadLoaded >= R ? 4.5 : 3.2
      dimState.adaptiveBps = Math.min(maxBps, dimState.adaptiveBps + boost)
    } else if (lagNear > 0 || aheadLoaded < healthyHorizon) {
      const horizonRatio = clampNum((aheadLoaded + 0.3) / Math.max(2.0, R - 1.2), 0.16, 1.0)
      const swathRatio = clampNum(1.0 - lagNear * 0.09, 0.20, 0.94)
      let desiredBps = Math.min(maxBps * horizonRatio, dimState.adaptiveBps * swathRatio)

      if (measuredChunksPerSec > 0.5 && (lagNear >= 2 || aheadLoaded <= 2)) {
        const demandPerStep = Math.max(2.5, unreadySwathNow || (inwardHalf + outwardHalf) * 0.7)
        const sustainBps = clampNum((measuredChunksPerSec / demandPerStep) * 16 * 1.06, 6, maxBps)
        desiredBps = desiredBps * 0.55 + sustainBps * 0.45
      }
      dimState.adaptiveBps = clampNum(dimState.adaptiveBps * 0.70 + desiredBps * 0.30, 6, maxBps)
    }

    cruiseBps = dimState.adaptiveBps

    if (lagCritical > 0 && !curPt.isBacktrack) {
      if (!dimState.catchupState || dimState.catchupState.wpIdx !== dimState.wpIdx) {
        dimState.catchupState = { wpIdx: dimState.wpIdx, startedAt: nowMs }
      }
      if (nowMs - dimState.catchupState.startedAt < 2400) {
        cruiseBps = Math.min(cruiseBps, clampNum(dimState.adaptiveBps * 0.15, 4.5, 14))
        dimState.adaptiveBps = Math.max(6, dimState.adaptiveBps * 0.95)
      }
    } else {
      dimState.catchupState = null
    }

    // Brake proportionally to actual remaining loaded distance so high-speed (>100 b/s) probes never slam borders
    if (aheadLoaded === 0) {
      cruiseBps = Math.min(cruiseBps, 16)
    } else if (aheadLoaded === 1) {
      cruiseBps = Math.min(cruiseBps, 36)
    } else if (aheadLoaded === 2) {
      cruiseBps = Math.min(cruiseBps, 72)
    }

    if (!curPt.isBacktrack) {
      status = cruiseBps < Math.min(maxBps, 100) * 0.82 ? 'throttled' : 'cruising'
    }

    if (!curLoaded) {
      cruiseBps = 0
      waitingOn = { cx: myCx, cz: myCz }
      status = 'waiting'
    }
  } else {
    dimState.waitState = null
    dimState.catchupState = null
    dimState.adaptiveBps = maxBps
  }

  let effectiveBps = +cruiseBps.toFixed(2)
  const maxStepThisTick = effectiveBps / TICKS_PER_SEC

  let stepX = 0
  let stepZ = 0
  if (distToGoal > 0.02 && maxStepThisTick > 0) {
    let stepDist = Math.min(maxStepThisTick, distToGoal)

    if (waitForChunks) {
      // Verify every intermediate chunk along stepDist (critical when stepDist > 16m at > 320 b/s!)
      const checkDist = Math.min(distToGoal, Math.max(stepDist, 0.75))
      const samples = Math.max(2, Math.ceil(checkDist / 8))
      let blockedCx = null
      let blockedCz = null
      let firstBlockedDist = checkDist

      for (let s = 1; s <= samples; s++) {
        const d = (checkDist * s) / samples
        const sx = Math.floor((posX + uX * d) / 16)
        const sz = Math.floor((posZ + uZ * d) / 16)
        if (!isChunkLoadedRaw(sx, sz)) {
          blockedCx = sx
          blockedCz = sz
          firstBlockedDist = d
          break
        }
      }

      if (blockedCx !== null) {
        let lo = 0
        let hi = firstBlockedDist
        for (let iter = 0; iter < 8; iter++) {
          const mid = (lo + hi) * 0.5
          if (isChunkLoadedRaw(Math.floor((posX + uX * mid) / 16), Math.floor((posZ + uZ * mid) / 16))) lo = mid
          else hi = mid
        }
        stepDist = Math.min(stepDist, Math.max(0, lo - 0.28))
        effectiveBps = +(stepDist * TICKS_PER_SEC).toFixed(2)
        if (stepDist <= 0.03) {
          stepDist = 0
          effectiveBps = 0
          status = 'waiting'
          waitingOn = { cx: blockedCx, cz: blockedCz }
        }
      }
    }

    stepX = uX * stepDist
    stepZ = uZ * stepDist
  }

  if (waitForChunks && waitingOn) {
    dimState.adaptiveBps = Math.max(8, dimState.adaptiveBps * 0.94)
    const wKey = `${waitingOn.cx},${waitingOn.cz}`
    if (!dimState.waitState || dimState.waitState.key !== wKey) {
      dimState.waitState = { key: wKey, cx: waitingOn.cx, cz: waitingOn.cz, startedAt: nowMs }
    } else if (nowMs - dimState.waitState.startedAt >= (retrySeconds || 15) * 1000) {
      onChunkTimeout?.(waitingOn.cx, waitingOn.cz)
      dimState.waitState = null
      dimState.wpIdx++
      if (!dimState.ringPts || dimState.wpIdx >= dimState.ringPts.length) {
        dimState.ringPts = null
      }
    }
  } else if (!curPt.isBacktrack || status !== 'backtracking') {
    dimState.waitState = null
  }

  return {
    goal: curPt,
    ringC: dimState.ringC,
    routeMode: dimState.routeMode || 'ring',
    stepX,
    stepZ,
    effectiveBps,
    adaptiveBps: +dimState.adaptiveBps.toFixed(1),
    maxBps,
    status,
    waitingOn: dimState.waitState,
    skipped,
  }
}
