// Clean, plain, non-AI 3D HTML map viewer with:
// - Instant zero-dependency data parsing + built-in HTML5 Canvas 3D renderer (works 100% offline / file://)
// - Seamless multi-CDN WebGL Three.js upgrade (jsdelivr -> esm.sh -> unpkg)
// - Local coordinate anchor shifting (anchorX, anchorZ) so bases millions of blocks out never hit Float32 jitter/clipping
// - Smart dimension auto-selection & auto-fit camera framing onto actual discovered blocks / scanned chunks
// - Load .json button, toggleable Waypoints/Beams vs X-Ray Boxes vs Chunk Grid, universal search spotlight, and adjustable Fly speed (b/s).

export const HTML_TEMPLATE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>World Scan Map</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#141414;color:#e0e0e0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:12.5px;height:100vh;display:flex;overflow:hidden}
#side{width:292px;background:#1c1c1c;border-right:1px solid #2e2e2e;padding:10px;display:flex;flex-direction:column;gap:8px;z-index:2;flex:none}
body.collapsed #side{display:none}
.row{display:flex;gap:5px;align-items:center}
select,input[type=text],input[type=number]{width:100%;background:#121212;color:#eee;border:1px solid #333;padding:5px 7px;font:inherit;border-radius:2px;outline:none}
select:focus,input[type=text]:focus,input[type=number]:focus{border-color:#666}
input[type=range]{flex:1;accent-color:#3ddc84;cursor:pointer}
button{background:#262626;color:#ddd;border:1px solid #383838;padding:4px 8px;font:inherit;cursor:pointer;border-radius:2px;white-space:nowrap}
button:hover{background:#303030;border-color:#555}
.filters{display:grid;grid-template-columns:1fr 1fr;gap:4px 8px;padding:2px}
label{display:flex;align-items:center;gap:5px;cursor:pointer;user-select:none;color:#ccc;font-size:12px;white-space:nowrap}
label small{color:#777;margin-left:auto;font-family:Consolas,monospace;font-size:11px}
.dot{width:8px;height:8px;display:inline-block;flex:none;border:1px solid rgba(0,0,0,.6)}
.speed-box{display:flex;align-items:center;gap:7px;padding:4px 6px;background:#161616;border:1px solid #2b2b2b;border-radius:2px;font-size:12px;color:#ccc}
.speed-box span{white-space:nowrap;color:#aaa}
#flySpeedNum{width:54px;padding:2px 5px;text-align:right;font-family:Consolas,monospace;font-size:11.5px}
#searchInfo{display:none;font-size:11.5px;color:#bbb;background:#151515;border:1px solid #2c2c2c;padding:4px 7px;border-radius:2px;align-items:center;justify-content:space-between;gap:6px}
#statusBanner{display:none;font-size:11.5px;color:#bbb;background:#171a1e;border:1px solid #2c3540;padding:5px 7px;border-radius:2px;line-height:1.35}
#list{display:flex;flex-direction:column;gap:2px;overflow-y:auto;flex:1;border-top:1px solid #2a2a2a;padding-top:6px}
.it{padding:4px 6px;border-radius:2px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:6px}
.it:hover{background:#282828}
.it-left{display:flex;align-items:center;gap:6px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.it small{color:#888;font-family:Consolas,monospace;font-size:11px;white-space:nowrap}
.ico{width:15px;height:15px;image-rendering:pixelated;object-fit:contain;flex:none}
#wrap{flex:1;position:relative;overflow:hidden}
#wrap canvas{position:absolute;inset:0;display:block;width:100%;height:100%;outline:none}
#topHud{position:absolute;top:8px;left:8px;z-index:5;display:flex;gap:6px;align-items:center}
#topHud button{background:rgba(28,28,28,.9)}
#liveCoords{background:rgba(22,22,22,.88);border:1px solid #333;padding:4px 8px;font-family:Consolas,monospace;font-size:11.5px;color:#ccc;border-radius:2px;pointer-events:none}
#coordsBar{position:absolute;left:8px;bottom:8px;z-index:5;background:rgba(22,22,22,.85);border:1px solid #333;padding:4px 8px;font-size:11.5px;color:#aaa;pointer-events:none;border-radius:2px}
#tip{position:fixed;display:none;pointer-events:none;background:rgba(20,20,20,.95);border:1px solid #3a3a3a;padding:5px 8px;z-index:10;font-size:12px;border-radius:2px}
#copied{position:fixed;right:14px;bottom:14px;background:#222;border:1px solid #444;padding:6px 10px;color:#eee;display:none;z-index:20;border-radius:2px;font-size:12px}
</style>
</head><body>
<div id="side">
  <div class="row">
    <select id="dim" style="flex:1"></select>
    <button id="btnLoadJson" title="Load an exported world-scan .json file">Load .json</button>
    <input type="file" id="jsonFileInp" accept=".json,application/json" style="display:none">
  </div>
  <div class="row">
    <button id="btnFit" style="flex:1" title="Center camera on scanned blocks and chunks">Fit</button>
    <button id="btn3D" style="flex:1">3D</button>
    <button id="btnTop" style="flex:1">Top</button>
    <button id="btnOrigin" style="flex:1">Origin</button>
  </div>
  <div class="speed-box" title="WASD + Space/Shift flight speed in blocks per second (hold Ctrl for 2.5x boost)">
    <span>Fly speed</span>
    <input type="range" id="flySpeed" min="5" max="600" step="5" value="80">
    <input type="number" id="flySpeedNum" min="1" max="2000" step="5" value="80">
    <span style="font-size:11px;color:#777">b/s</span>
  </div>
  <div class="filters">
    <label><input type="checkbox" id="lShulkers" checked><i class="dot" style="background:#ff66cc"></i>Shulkers<small id="cShulkers">0</small></label>
    <label><input type="checkbox" id="lChests" checked><i class="dot" style="background:#ffcc33"></i>Chests<small id="cChests">0</small></label>
    <label><input type="checkbox" id="lOtherSt" checked><i class="dot" style="background:#d9a066"></i>Other St.<small id="cOtherSt">0</small></label>
    <label><input type="checkbox" id="lBeds" checked><i class="dot" style="background:#ff4444"></i>Beds<small id="cBeds">0</small></label>
    <label><input type="checkbox" id="lPortals" checked><i class="dot" style="background:#b266ff"></i>Portals<small id="cPortals">0</small></label>
    <label><input type="checkbox" id="lPlayers" checked><i class="dot" style="background:#3ddc84"></i>Players<small id="cPlayers">0</small></label>
    <label><input type="checkbox" id="lBuilds" checked><i class="dot" style="background:#7a9ec2"></i>Builds<small id="cBuilds">0</small></label>
    <label title="Toggle floating waypoint pins and vertical light beams"><input type="checkbox" id="lWaypoints" checked>Waypoints</label>
    <label title="Toggle see-through X-Ray block outlines"><input type="checkbox" id="lXray" checked>X-Ray Boxes</label>
    <label title="Toggle scanned chunk grid and flight trail"><input type="checkbox" id="lGrid" checked>Chunk Grid<small id="cChunks">0</small></label>
  </div>
  <div class="row">
    <input type="text" id="search" placeholder="Search any block (e.g. spawner, ice, obsidian)">
    <button id="clearSearch" style="display:none;padding:4px 7px" title="Clear search">x</button>
  </div>
  <div id="searchInfo">
    <span id="searchCount">0 matches</span>
    <button id="nextMatchBtn" style="padding:2px 7px;font-size:11.5px">Next</button>
  </div>
  <div id="statusBanner"></div>
  <div id="list"></div>
</div>
<div id="wrap">
  <div id="topHud">
    <button id="toggleBtn" title="Toggle sidebar">Sidebar</button>
    <div id="liveCoords">XYZ: 0, 64, 0</div>
  </div>
  <canvas id="c2d"></canvas>
  <canvas id="cgl" style="display:none"></canvas>
  <div id="coordsBar">Drag: Orbit / Right-drag: Pan / Scroll: Zoom / WASD+Space+Shift: Fly (Ctrl: 2.5x, [ / ]: Speed) / Click: Copy coords</div>
</div>
<div id="tip"></div>
<div id="copied"></div>
<script>
(function() {
  let DATA = __DATA__;
  let EMBEDDED = (DATA && DATA.embeddedTextures) || {};

  const $ = (id) => document.getElementById(id);
  const wrapEl = $('wrap'), c2d = $('c2d'), cgl = $('cgl'), tip = $('tip'), copiedEl = $('copied'), liveCoordsEl = $('liveCoords');

  const normDim = (raw) => {
    if (raw === 0 || raw === '0') return 'overworld';
    if (raw === -1 || raw === '-1') return 'the_nether';
    if (raw === 1 || raw === '1') return 'the_end';
    const s = String(raw || 'overworld').trim();
    if (!s) return 'overworld';
    if (s.startsWith('minecraft:')) {
      const sub = s.slice(10);
      return sub === 'overworld_caves' ? 'overworld' : (sub || 'overworld');
    }
    return s;
  };

  const formatDim = (d) => {
    if (d === 'overworld') return 'Overworld';
    if (d === 'the_nether') return 'The Nether';
    if (d === 'the_end') return 'The End';
    return String(d || 'overworld').split(/[_:/-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  };

  const pretty = (s) => String(s || '').replace(/^minecraft:/, '').split('_').filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  const isShulker = (t) => String(t || '').endsWith('shulker_box');
  const isChest = (t) => {
    const s = String(t || '');
    return s === 'chest' || s === 'trapped_chest' || s === 'ender_chest' || s.endsWith('_chest') || s === 'chest_minecart' || /chest_boat|chest_raft/.test(s);
  };
  const isGlassType = (t) => t === 'glass' || t === 'glass_pane' || t === 'tinted_glass' || String(t).endsWith('_stained_glass') || String(t).endsWith('_stained_glass_pane');
  const isSlabType = (t) => String(t).endsWith('_slab');
  const isCarpetType = (t) => String(t).endsWith('_carpet') || String(t).endsWith('_pressure_plate') || String(t).endsWith('rail') || t === 'redstone_wire' || t === 'repeater' || t === 'comparator';
  const isTorchType = (t) => String(t).includes('torch') || String(t).includes('lantern') || t === 'end_rod' || t === 'lightning_rod';
  const isFenceOrBar = (t) => String(t).endsWith('_fence') || String(t).endsWith('_wall') || t === 'iron_bars' || t === 'chain';

  const DYE_HEX = {
    white: '#e9ecec', orange: '#f07613', magenta: '#bd44b3', light_blue: '#3aafd9',
    yellow: '#f8c627', lime: '#70b919', pink: '#ed8dac', gray: '#3e4447',
    light_gray: '#8e8e86', cyan: '#158991', purple: '#792aac', blue: '#35399d',
    brown: '#724728', green: '#546d1b', red: '#b82622', black: '#191a1f',
  };
  const getDyeColor = (t, def) => {
    const m = String(t || '').match(/^(white|orange|magenta|light_blue|yellow|lime|pink|gray|light_gray|cyan|purple|blue|brown|green|red|black)_/);
    return m ? DYE_HEX[m[1]] : (def || '#976997');
  };

  // Persistent flight speed control (blocks/sec)
  let flySpeedBps = 80;
  try {
    const savedSpd = Number(localStorage.getItem('otter_viewer_fly_speed'));
    if (Number.isFinite(savedSpd) && savedSpd >= 1 && savedSpd <= 2000) flySpeedBps = savedSpd;
  } catch (e) {}

  function setFlySpeed(v) {
    const clamped = Math.max(1, Math.min(2000, Math.round(Number(v) || 80)));
    flySpeedBps = clamped;
    $('flySpeed').value = String(Math.min(600, Math.max(5, clamped)));
    if (document.activeElement !== $('flySpeedNum')) $('flySpeedNum').value = String(clamped);
    try { localStorage.setItem('otter_viewer_fly_speed', String(clamped)); } catch (e) {}
  }
  setFlySpeed(flySpeedBps);
  $('flySpeed').oninput = (e) => { setFlySpeed(e.target.value); $('flySpeedNum').value = String(flySpeedBps); };
  $('flySpeedNum').oninput = (e) => {
    const n = Number(e.target.value);
    if (Number.isFinite(n) && n >= 1) setFlySpeed(n);
  };
  $('flySpeedNum').onchange = (e) => { setFlySpeed(e.target.value); $('flySpeedNum').value = String(flySpeedBps); };

  let copyTimer = null;
  function copyCoords(x, y, z, label) {
    const str = Math.round(x) + ' ' + Math.round(y) + ' ' + Math.round(z);
    try { navigator.clipboard && navigator.clipboard.writeText && navigator.clipboard.writeText(str).catch(() => {}); } catch (e) {}
    copiedEl.textContent = 'Copied: ' + str + (label ? ' (' + label + ')' : '');
    copiedEl.style.display = 'block';
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copiedEl.style.display = 'none'; }, 2000);
  }

  // Normalized per-dimension stats, zero-object Int32Array chunk buffers & otter-worldscan/8 RLE/Delta/Gzip unpacker
  const dimChunkCounts = new Map();
  const dimBlockCounts = new Map();
  const dimChunkCoords = new Map(); // dim -> Int32Array([cx0, cz0, cx1, cz1, ...])
  const EMPTY_CHUNKS = { length: 0, coords: new Int32Array(0) };

  async function decompressGzipPayloadIfNeeded(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.gzipPacked !== 'string' || raw.packedDims) return raw;
    if (typeof DecompressionStream !== 'function' || typeof Response !== 'function') return raw;
    try {
      const bin = atob(raw.gzipPacked);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const ds = new DecompressionStream('gzip');
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const buf = await new Response(ds.readable).arrayBuffer();
      const inner = JSON.parse(new TextDecoder().decode(new Uint8Array(buf)));
      return Object.assign({}, raw, inner);
    } catch (e) {
      console.error('Gzip unpack failed:', e);
      return raw;
    }
  }

  function decodeChunkRuns(runs) {
    if (!Array.isArray(runs) || !runs.length) return new Int32Array(0);
    let total = 0;
    for (let i = 2; i < runs.length; i += 3) total += (runs[i] | 0);
    const out = new Int32Array(total * 2);
    let ptr = 0;
    for (let i = 0; i + 2 < runs.length; i += 3) {
      const cz = runs[i] | 0, cx0 = runs[i + 1] | 0, len = runs[i + 2] | 0;
      for (let k = 0; k < len; k++) { out[ptr++] = cx0 + k; out[ptr++] = cz; }
    }
    return out;
  }

  function normalizePayload(raw) {
    const obj = raw && typeof raw === 'object' ? raw : {};
    for (const k of ['beds', 'storage', 'portals', 'maps', 'players', 'chunks', 'playerBlocks']) {
      if (!Array.isArray(obj[k])) obj[k] = [];
    }

    dimChunkCoords.clear();
    dimChunkCounts.clear();
    dimBlockCounts.clear();

    // 1. Unpack compressed otter-worldscan/8 RLE chunkRuns & delta-sorted block streams
    if (obj.packedDims && typeof obj.packedDims === 'object') {
      const pal = Array.isArray(obj.palette) ? obj.palette : [];
      const getPal = (pid) => {
        const e = pal[pid];
        if (!e) return { type: 'stone', label: '', color: '#8a8a8a', cat: 'build' };
        return Array.isArray(e)
          ? { type: e[0] || 'stone', label: e[1] || '', color: e[2] || '', cat: e[3] || '' }
          : e;
      };
      for (const [rawDim, pack] of Object.entries(obj.packedDims)) {
        if (!pack || typeof pack !== 'object') continue;
        const d = normDim(rawDim);
        if (Array.isArray(pack.chunkRuns) && pack.chunkRuns.length) {
          const coords = decodeChunkRuns(pack.chunkRuns);
          dimChunkCoords.set(d, coords);
        }
        const unpackStream = (arr, pushFn) => {
          if (!Array.isArray(arr) || !arr.length) return;
          let px = 0, pz = 0;
          for (let i = 0; i + 3 < arr.length; i += 4) {
            px += arr[i] | 0;
            const y = arr[i + 1] | 0;
            pz += arr[i + 2] | 0;
            pushFn(px, y, pz, getPal(arr[i + 3] | 0));
          }
        };
        unpackStream(pack.storage, (x, y, z, m) => obj.storage.push({ dim: d, x, y, z, type: m.type, label: m.label || 'Storage', color: m.color || '#d9a066' }));
        unpackStream(pack.beds, (x, y, z, m) => obj.beds.push({ dim: d, x, y, z, type: m.type, color: m.color || '#ff5555' }));
        unpackStream(pack.portals, (x, y, z, m) => obj.portals.push({ dim: d, x, y, z, type: m.type }));
        unpackStream(pack.maps, (x, y, z, m) => obj.maps.push({ dim: d, x, y, z, type: m.type }));
        unpackStream(pack.builds, (x, y, z, m) => obj.playerBlocks.push({ dim: d, x, y, z, type: m.type, cat: m.cat || 'build', color: m.color || '#8a8a8a' }));
      }
      delete obj.packedDims;
    }

    // 2. Legacy otter-worldscan/1..7 chunks array compatibility -> pack into dimChunkCoords Int32Arrays
    if (obj.chunks.length > 0) {
      const tempByDim = new Map();
      for (let i = 0; i < obj.chunks.length; i++) {
        const c = obj.chunks[i];
        let d, cx, cz;
        if (typeof c === 'string') {
          const idx = c.lastIndexOf(':');
          d = idx >= 0 ? normDim(c.slice(0, idx)) : 'overworld';
          const parts = (idx >= 0 ? c.slice(idx + 1) : c).split(',');
          cx = Number(parts[0]) || 0; cz = Number(parts[1]) || 0;
        } else {
          d = normDim(c.d || c.dim); cx = Number(c.cx) || 0; cz = Number(c.cz) || 0;
        }
        let arr = tempByDim.get(d);
        if (!arr) { arr = []; tempByDim.set(d, arr); }
        arr.push(cx, cz);
      }
      for (const [d, arr] of tempByDim.entries()) {
        const prev = dimChunkCoords.get(d);
        if (prev && prev.length) {
          const merged = new Int32Array(prev.length + arr.length);
          merged.set(prev, 0);
          merged.set(arr, prev.length);
          dimChunkCoords.set(d, merged);
        } else {
          dimChunkCoords.set(d, new Int32Array(arr));
        }
      }
      obj.chunks = [];
    }

    const remPb = [];
    for (const b of obj.playerBlocks) {
      if (!b) continue;
      b.dim = normDim(b.dim);
      b.x = Number(b.x) || 0; b.y = Number(b.y) || 0; b.z = Number(b.z) || 0;
      if (b.type && String(b.type).endsWith('_bed')) obj.beds.push(b);
      else remPb.push(b);
    }
    obj.playerBlocks = remPb;

    for (const k of ['storage', 'beds', 'portals', 'maps', 'players']) {
      for (const r of obj[k]) {
        if (!r) continue;
        r.dim = normDim(r.dim);
        r.x = Number(r.x) || 0; r.y = Number(r.y) || 0; r.z = Number(r.z) || 0;
      }
    }

    if (obj.origin) obj.origin.dim = normDim(obj.origin.dim);
    if (obj.origins && typeof obj.origins === 'object') {
      const nextOrig = {};
      for (const [k, v] of Object.entries(obj.origins)) nextOrig[normDim(k)] = v;
      obj.origins = nextOrig;
    }
    if (obj.trailsByDim && typeof obj.trailsByDim === 'object') {
      const nextTr = {};
      for (const [k, v] of Object.entries(obj.trailsByDim)) if (Array.isArray(v)) nextTr[normDim(k)] = v;
      obj.trailsByDim = nextTr;
    }

    const touchDim = (d) => {
      if (!d) return;
      if (!dimChunkCounts.has(d)) dimChunkCounts.set(d, 0);
      if (!dimBlockCounts.has(d)) dimBlockCounts.set(d, 0);
    };
    ['overworld', 'the_nether', 'the_end'].forEach(touchDim);
    if (obj.origin && obj.origin.dim) touchDim(obj.origin.dim);
    if (obj.origins) Object.keys(obj.origins).forEach(touchDim);
    for (const [d, coords] of dimChunkCoords.entries()) {
      touchDim(d);
      dimChunkCounts.set(d, coords.length >> 1);
    }
    for (const arr of [obj.storage, obj.beds, obj.portals, obj.maps, obj.playerBlocks, obj.players]) {
      for (const r of arr) { touchDim(r.dim); dimBlockCounts.set(r.dim, (dimBlockCounts.get(r.dim) || 0) + 1); }
    }

    const dimSelect = $('dim');
    dimSelect.textContent = '';
    const score = (d) => (dimBlockCounts.get(d) || 0) * 10 + (dimChunkCounts.get(d) || 0);
    const sortedDims = [...dimChunkCounts.keys()].sort((a, b) => score(b) - score(a));

    for (const d of sortedDims) {
      const chCnt = dimChunkCounts.get(d) || 0;
      const blkCnt = dimBlockCounts.get(d) || 0;
      if (chCnt === 0 && blkCnt === 0 && ['overworld', 'the_nether', 'the_end'].includes(d) && sortedDims.length > 3 && d !== (obj.origin && obj.origin.dim)) continue;
      const opt = document.createElement('option');
      opt.value = d;
      opt.textContent = formatDim(d) + ' (' + chCnt + ' ch, ' + blkCnt + ' blk)';
      dimSelect.appendChild(opt);
    }

    const prefDim = obj.origin && obj.origin.dim;
    if (prefDim && dimChunkCounts.has(prefDim) && ((dimBlockCounts.get(prefDim) || 0) > 0 || (dimChunkCounts.get(prefDim) || 0) > 0)) {
      dimSelect.value = prefDim;
    } else if (sortedDims.length > 0) {
      dimSelect.value = sortedDims[0];
    }

    return obj;
  }

  function getDimOrigin(d) {
    if (DATA.origins && DATA.origins[d] && (DATA.origins[d].x || DATA.origins[d].z)) return DATA.origins[d];
    if (DATA.origin && (!DATA.origin.dim || DATA.origin.dim === d) && (DATA.origin.x || DATA.origin.z)) return DATA.origin;
    const coords = dimChunkCoords.get(d);
    if (coords && coords.length >= 2) return { x: coords[0] * 16 + 8, z: coords[1] * 16 + 8, cruiseY: 130 };
    return { x: 0, z: 0, cruiseY: 130 };
  }

  // Computes true bounding box & dense center of discovered blocks (or scanned chunks if 0 blocks) in dimension 'd'
  function computeDimensionBounds(d) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let sumX = 0, sumY = 0, sumZ = 0, count = 0;

    const addPt = (x, y, z) => {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      sumX += x; sumY += y; sumZ += z; count++;
    };

    // Prioritize high-interest blocks first for camera focus
    for (const arr of [DATA.storage, DATA.beds, DATA.portals, DATA.players, DATA.maps, DATA.playerBlocks]) {
      for (let i = 0; i < arr.length; i++) {
        const r = arr[i];
        if (r.dim === d) addPt(r.x, r.y, r.z);
      }
    }

    if (count > 0) {
      const span = Math.max(maxX - minX, maxZ - minZ, (maxY - minY) * 1.4, 24);
      return {
        cx: (minX + maxX) * 0.5,
        cy: Math.round(sumY / count),
        cz: (minZ + maxZ) * 0.5,
        gridY: Math.round(Math.max(-64, Math.min(256, minY - 1))),
        span,
        hasBlocks: true,
      };
    }

    // Fallback to scanned chunk grid bounds (Int32Array)
    let cMinX = Infinity, cMaxX = -Infinity, cMinZ = Infinity, cMaxZ = -Infinity, cCnt = 0;
    const coords = dimChunkCoords.get(d);
    if (coords) {
      for (let i = 0; i < coords.length; i += 2) {
        const wx = coords[i] * 16 + 8, wz = coords[i + 1] * 16 + 8;
        if (wx < cMinX) cMinX = wx; if (wx > cMaxX) cMaxX = wx;
        if (wz < cMinZ) cMinZ = wz; if (wz > cMaxZ) cMaxZ = wz;
        cCnt++;
      }
    }
    if (cCnt > 0) {
      const span = Math.max(cMaxX - cMinX + 16, cMaxZ - cMinZ + 16, 48);
      return {
        cx: (cMinX + cMaxX) * 0.5,
        cy: 64,
        cz: (cMinZ + cMaxZ) * 0.5,
        gridY: 64,
        span,
        hasBlocks: false,
      };
    }

    const orig = getDimOrigin(d);
    return { cx: orig.x || 0, cy: 64, cz: orig.z || 0, gridY: 64, span: 120, hasBlocks: false };
  }

  // Procedural 16x16 UI icons (zero external network required)
  const iconUrlMap = new Map();
  function getUiIconUrl(type, fallbackHex) {
    const key = 'ui:' + type + ':' + (fallbackHex || '');
    if (iconUrlMap.has(key)) return iconUrlMap.get(key);
    const n = String(type || '').replace(/^minecraft:/, '');
    if (EMBEDDED[n]) {
      iconUrlMap.set(key, EMBEDDED[n]);
      return EMBEDDED[n];
    }
    const c = document.createElement('canvas'); c.width = 16; c.height = 16;
    const g = c.getContext('2d');
    if (n === 'ender_chest') {
      g.fillStyle = '#0c1417'; g.fillRect(0, 0, 16, 16);
      g.fillStyle = '#1c353d'; g.fillRect(1, 1, 14, 14);
      g.fillStyle = '#48f5d5'; g.fillRect(6, 5, 4, 4);
    } else if (isChest(n)) {
      g.fillStyle = '#24170b'; g.fillRect(0, 0, 16, 16);
      g.fillStyle = '#c88d3a'; g.fillRect(1, 1, 14, 5);
      g.fillStyle = '#ad752b'; g.fillRect(1, 7, 14, 8);
      g.fillStyle = '#efefef'; g.fillRect(6, 5, 4, 4);
    } else if (n.endsWith('_bed')) {
      const col = getDyeColor(n, '#b82622');
      g.fillStyle = '#ffffff'; g.fillRect(1, 4, 5, 8);
      g.fillStyle = col; g.fillRect(6, 4, 9, 8);
    } else if (isShulker(n)) {
      const col = getDyeColor(n, '#ff66cc');
      g.fillStyle = '#151515'; g.fillRect(0, 0, 16, 16);
      g.fillStyle = col; g.fillRect(1, 1, 14, 14);
      g.fillStyle = 'rgba(0,0,0,0.35)'; g.fillRect(1, 7, 14, 2);
    } else if (n.includes('portal')) {
      g.fillStyle = '#6f1fd1'; g.fillRect(0, 0, 16, 16);
      g.fillStyle = '#d388ff'; g.fillRect(3, 3, 4, 4); g.fillRect(9, 8, 4, 5);
    } else {
      g.fillStyle = fallbackHex || '#8a8a8a'; g.fillRect(0, 0, 16, 16);
      g.fillStyle = 'rgba(255,255,255,0.18)'; g.fillRect(0, 0, 16, 2); g.fillRect(0, 0, 2, 16);
      g.fillStyle = 'rgba(0,0,0,0.28)'; g.fillRect(0, 14, 16, 2); g.fillRect(14, 0, 2, 16);
    }
    const url = c.toDataURL();
    iconUrlMap.set(key, url);
    return url;
  }

  // Shared Scene Model & Camera State (world coordinates!)
  // Both the instant Canvas 3D renderer and the WebGL Three.js renderer read from this unified state.
  let sceneAnchor = { x: 0, z: 0, gridY: 64 };
  let activeBlocks = [];      // [{ x, y, z, type, name, catLabel, color, ghost, hScale, yOff }]
  let activeEspTargets = [];  // [{ x, y, z, type, name, catLabel, color, beam }]
  let activeChunks = EMPTY_CHUNKS; // { length, coords: Int32Array }
  let activeTrail = [];       // [[x, z], ...]
  let searchMatches = [];
  let searchCycleIdx = 0;

  // Unified Spherical Orbit + Free-Fly Camera in true world coordinates
  const camState = {
    tx: 0, ty: 64, tz: 0,   // orbit target (world coords)
    yaw: Math.PI * 0.25,    // horizontal angle (radians)
    pitch: 0.68,            // elevation angle (radians, 0.05..1.55)
    dist: 140,              // distance from target
  };

  function getCameraWorldPos() {
    const cosP = Math.cos(camState.pitch);
    return {
      x: camState.tx + Math.sin(camState.yaw) * cosP * camState.dist,
      y: camState.ty + Math.sin(camState.pitch) * camState.dist,
      z: camState.tz + Math.cos(camState.yaw) * cosP * camState.dist,
    };
  }

  let webglHook = null; // { onSceneRebuilt(), onCameraChanged(), onResize() }

  function syncCameraToWebgl() {
    const p = getCameraWorldPos();
    liveCoordsEl.textContent = 'Target XYZ: ' + Math.round(camState.tx) + ', ' + Math.round(camState.ty) + ', ' + Math.round(camState.tz) + '  (Zoom: ' + Math.round(camState.dist) + 'm)';
    if (webglHook) webglHook.onCameraChanged(p);
  }

  function flyToWorld(x, y, z, dist) {
    camState.tx = x + 0.5;
    camState.ty = y + 0.5;
    camState.tz = z + 0.5;
    if (typeof dist === 'number') camState.dist = Math.max(6, Math.min(25000, dist));
    syncCameraToWebgl();
  }

  function fitCameraToDimension(d) {
    const b = computeDimensionBounds(d);
    camState.yaw = Math.PI * 0.25;
    camState.pitch = 0.72;
    flyToWorld(b.cx, b.cy, b.cz, Math.max(36, Math.min(3500, b.span * 0.95)));
  }

  function parseSearchTerms(raw) {
    return String(raw || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  }
  function matchesSearch(terms, type, title, extra) {
    if (!terms.length) return true;
    const hay = (String(type) + ' ' + String(title) + ' ' + String(extra || '')).toLowerCase();
    return terms.some(t => hay.includes(t));
  }

  function rebuildUnifiedScene() {
    const d = $('dim').value || 'overworld';
    const bounds = computeDimensionBounds(d);
    sceneAnchor = { x: Math.round(bounds.cx), z: Math.round(bounds.cz), gridY: bounds.gridY };

    const rawQuery = $('search').value.trim();
    const terms = parseSearchTerms(rawQuery);
    const hasSearch = terms.length > 0;
    const showWaypoints = $('lWaypoints').checked;
    const showXray = $('lXray').checked;
    const showGrid = $('lGrid').checked;
    const wantOverlay = showWaypoints || showXray;

    $('clearSearch').style.display = hasSearch ? 'block' : 'none';

    let shulkCnt = 0, chestCnt = 0, otherStCnt = 0;
    for (const s of DATA.storage) {
      if (s.dim !== d) continue;
      if (isShulker(s.type)) shulkCnt++;
      else if (isChest(s.type)) chestCnt++;
      else otherStCnt++;
    }
    const bedCnt = DATA.beds.filter(x => x.dim === d).length;
    const portalCnt = DATA.portals.filter(x => x.dim === d).length;
    const buildCnt = DATA.playerBlocks.filter(x => x.dim === d).length + DATA.maps.filter(x => x.dim === d).length;
    const playerCnt = DATA.players.filter(x => x.dim === d).length;
    const chunkCnt = dimChunkCounts.get(d) || 0;

    $('cShulkers').textContent = shulkCnt;
    $('cChests').textContent = chestCnt;
    $('cOtherSt').textContent = otherStCnt;
    $('cBeds').textContent = bedCnt;
    $('cPortals').textContent = portalCnt;
    $('cBuilds').textContent = buildCnt;
    $('cPlayers').textContent = playerCnt;
    $('cChunks').textContent = chunkCnt;

    const totalInteresting = shulkCnt + chestCnt + otherStCnt + bedCnt + portalCnt + buildCnt + playerCnt;
    const banner = $('statusBanner');
    if (chunkCnt === 0 && totalInteresting === 0) {
      banner.style.display = 'block';
      banner.textContent = 'No chunks or blocks scanned yet in ' + formatDim(d) + '. Turn on WorldScanner in-game first or click Load .json.';
    } else if (totalInteresting === 0 && chunkCnt > 0) {
      banner.style.display = 'block';
      banner.textContent = 'Showing ' + chunkCnt + ' scanned chunks in ' + formatDim(d) + ' (0 storage or player blocks were present in those chunks).';
    } else {
      banner.style.display = 'none';
    }

    activeBlocks = [];
    activeEspTargets = [];
    searchMatches = [];
    searchCycleIdx = 0;

    // 1. Storage
    for (const s of DATA.storage) {
      if (s.dim !== d) continue;
      const shulk = isShulker(s.type);
      const ch = !shulk && isChest(s.type);
      if (shulk && !$('lShulkers').checked) continue;
      if (ch && !$('lChests').checked) continue;
      if (!shulk && !ch && !$('lOtherSt').checked) continue;

      const title = pretty(s.type);
      const col = shulk ? getDyeColor(s.type, '#ff66cc') : (s.type === 'ender_chest' ? '#2dd4bf' : (ch ? '#ffcc33' : (s.color || '#d9a066')));
      const catLabel = shulk ? 'Shulker' : (ch ? 'Chest' : (s.label || 'Storage'));
      const matched = matchesSearch(terms, s.type, title, catLabel);
      const rec = { x: s.x, y: s.y, z: s.z, type: s.type, name: title, catLabel, color: col, beam: shulk || s.type === 'ender_chest', ghost: hasSearch && !matched };
      if (matched || hasSearch) activeBlocks.push(rec);
      if (matched) {
        if (hasSearch) searchMatches.push(rec);
        if (wantOverlay) activeEspTargets.push(rec);
      }
    }

    // 2. Beds
    if ($('lBeds').checked) {
      for (const b of DATA.beds) {
        if (b.dim !== d) continue;
        const title = pretty(b.type);
        const matched = matchesSearch(terms, b.type, title, 'bed');
        const col = getDyeColor(b.type, '#ff4444');
        const rec = { x: b.x, y: b.y, z: b.z, type: b.type, name: title, catLabel: 'Bed', color: col, beam: true, ghost: hasSearch && !matched, isBed: true };
        if (matched || hasSearch) activeBlocks.push(rec);
        if (matched) {
          if (hasSearch) searchMatches.push(rec);
          if (wantOverlay) activeEspTargets.push({ ...rec, color: '#ff4444' });
        }
      }
    }

    // 3. Portals
    if ($('lPortals').checked) {
      for (const p of DATA.portals) {
        if (p.dim !== d) continue;
        const title = pretty(p.type);
        const matched = matchesSearch(terms, p.type, title, 'portal');
        const rec = { x: p.x, y: p.y, z: p.z, type: p.type, name: title, catLabel: 'Portal', color: '#c066ff', beam: true, ghost: hasSearch && !matched, isPortal: true };
        if (matched || hasSearch) activeBlocks.push(rec);
        if (matched) {
          if (hasSearch) searchMatches.push(rec);
          if (wantOverlay) activeEspTargets.push(rec);
        }
      }
    }

    // 4. Builds & Maps
    if ($('lBuilds').checked) {
      const pushBuild = (b, catLabel, defCol) => {
        if (b.dim !== d) return;
        const title = pretty(b.type);
        const matched = matchesSearch(terms, b.type, title, catLabel);
        if (!matched && !hasSearch) return;
        const col = hasSearch && matched ? '#38d6ff' : (b.color || defCol);
        const rec = { x: b.x, y: b.y, z: b.z, type: b.type, name: title, catLabel, color: col, beam: hasSearch && matched, ghost: hasSearch && !matched };
        activeBlocks.push(rec);
        if (matched && hasSearch) {
          searchMatches.push(rec);
          if (wantOverlay) activeEspTargets.push(rec);
        }
      };
      for (const b of DATA.playerBlocks) pushBuild(b, b.cat === 'utility' ? 'Utility' : 'Build', b.cat === 'utility' ? '#ff8844' : '#9f7a4e');
      for (const m of DATA.maps) pushBuild({ ...m, type: m.type || 'item_frame', color: '#38d6ff' }, 'Map/Frame', '#38d6ff');
    }

    // 5. Players
    if ($('lPlayers').checked) {
      for (const p of DATA.players) {
        if (p.dim !== d) continue;
        const matched = matchesSearch(terms, 'player', p.username, 'player');
        if (hasSearch && !matched) continue;
        const rec = { x: p.x, y: p.y, z: p.z, type: 'player_head', name: p.username, catLabel: 'Player', color: '#3ddc84', beam: true, isPlayer: true, ghost: false };
        activeBlocks.push(rec);
        if (hasSearch) searchMatches.push(rec);
        if (wantOverlay) activeEspTargets.push(rec);
      }
    }

    const dCoords = showGrid ? dimChunkCoords.get(d) : null;
    activeChunks = (dCoords && dCoords.length) ? { length: dCoords.length >> 1, coords: dCoords } : EMPTY_CHUNKS;
    const tr = (DATA.trailsByDim && DATA.trailsByDim[d]) || (d === ((DATA.origin && DATA.origin.dim) || 'overworld') ? DATA.trail : null);
    activeTrail = (showGrid && Array.isArray(tr)) ? tr : [];

    const sInfo = $('searchInfo');
    if (hasSearch) {
      sInfo.style.display = 'flex';
      $('searchCount').textContent = searchMatches.length + (searchMatches.length === 1 ? ' match highlighted' : ' matches highlighted');
      $('nextMatchBtn').style.display = searchMatches.length > 0 ? 'inline-block' : 'none';
    } else {
      sInfo.style.display = 'none';
    }

    rebuildSidebarList(hasSearch, d);
    if (webglHook) webglHook.onSceneRebuilt(hasSearch, showWaypoints, showXray, showGrid, d);
  }

  function rebuildSidebarList(hasSearch, d) {
    const listEl = $('list');
    listEl.textContent = '';
    let entries = [];
    if (hasSearch) {
      entries = searchMatches;
    } else {
      if ($('lShulkers').checked) DATA.storage.forEach(s => { if (s.dim === d && isShulker(s.type)) entries.push({ name: pretty(s.type), type: s.type, x: s.x, y: s.y, z: s.z, color: '#ff77d4' }); });
      if ($('lBeds').checked) DATA.beds.forEach(b => { if (b.dim === d) entries.push({ name: pretty(b.type), type: b.type, x: b.x, y: b.y, z: b.z, color: '#ff6b6b' }); });
      if ($('lPortals').checked) DATA.portals.forEach(p => { if (p.dim === d) entries.push({ name: pretty(p.type), type: p.type, x: p.x, y: p.y, z: p.z, color: '#c084fc' }); });
      if ($('lChests').checked) DATA.storage.forEach(s => { if (s.dim === d && !isShulker(s.type) && isChest(s.type)) entries.push({ name: pretty(s.type), type: s.type, x: s.x, y: s.y, z: s.z, color: s.type === 'ender_chest' ? '#2dd4bf' : '#ffd166' }); });
      if ($('lOtherSt').checked) DATA.storage.forEach(s => { if (s.dim === d && !isShulker(s.type) && !isChest(s.type)) entries.push({ name: pretty(s.type), type: s.type, x: s.x, y: s.y, z: s.z, color: '#e0a96d' }); });
      if ($('lPlayers').checked) DATA.players.forEach(p => { if (p.dim === d) entries.push({ name: p.username, type: 'player_head', x: p.x, y: p.y, z: p.z, color: '#4ade80' }); });
      if ($('lBuilds').checked) {
        DATA.maps.forEach(m => { if (m.dim === d) entries.push({ name: pretty(m.type), type: 'item_frame', x: m.x, y: m.y, z: m.z, color: '#67e8f9' }); });
        DATA.playerBlocks.forEach(b => { if (b.dim === d && b.cat === 'utility') entries.push({ name: pretty(b.type), type: b.type, x: b.x, y: b.y, z: b.z, color: '#cbd5e1' }); });
        if (entries.length < 150) {
          DATA.playerBlocks.forEach(b => { if (b.dim === d && b.cat !== 'utility') entries.push({ name: pretty(b.type), type: b.type, x: b.x, y: b.y, z: b.z, color: '#9f7a4e' }); });
        }
      }
    }

    const shown = entries.slice(0, 450);
    const frag = document.createDocumentFragment();
    for (const e of shown) {
      const src = getUiIconUrl(e.type, e.color);
      const div = document.createElement('div');
      div.className = 'it';
      div.innerHTML =
        '<span class="it-left"><img class="ico" src="' + src + '"><span style="color:' + e.color + '">' + e.name.replace(/</g, '&lt;') + '</span></span>' +
        '<small>' + Math.round(e.x) + ', ' + Math.round(e.y) + ', ' + Math.round(e.z) + '</small>';
      div.onclick = () => {
        flyToWorld(e.x, e.y, e.z, 24);
        copyCoords(e.x, e.y, e.z, e.name);
      };
      frag.appendChild(div);
    }
    listEl.appendChild(frag);
  }

  // ───────────────────────── Built-In Zero-Dependency HTML5 Canvas 3D Perspective Renderer ─────────────────────────
  // Renders immediately on page open and acts as a 100% offline-proof 3D renderer if external Three.js CDNs are blocked!
  const ctx2d = c2d.getContext('2d');
  let screenProjections = []; // [{ sx, sy, rec }] for hover & click picking in Canvas 3D mode
  let hoveredRec = null;

  function resizeAll() {
    const w = Math.max(1, wrapEl.clientWidth), h = Math.max(1, wrapEl.clientHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    c2d.width = Math.round(w * dpr);
    c2d.height = Math.round(h * dpr);
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (webglHook) webglHook.onResize(w, h);
  }

  function renderCanvas3DFallback() {
    const w = wrapEl.clientWidth, h = wrapEl.clientHeight;
    ctx2d.fillStyle = '#141414';
    ctx2d.fillRect(0, 0, w, h);

    const cp = getCameraWorldPos();
    // Forward = normalize(target - camPos)
    let fx = camState.tx - cp.x, fy = camState.ty - cp.y, fz = camState.tz - cp.z;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;

    // Right = normalize(cross(forward, [0,1,0]))
    let rx = -fz, ry = 0, rz = fx;
    const rl = Math.hypot(rx, rz);
    if (rl < 1e-5) { rx = 1; rz = 0; } else { rx /= rl; rz /= rl; }

    // Up = cross(right, forward)
    const ux = ry * fz - rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy - ry * fx;

    const fovScale = (h * 0.5) / Math.tan((55 * 0.5 * Math.PI) / 180);
    const halfW = w * 0.5, halfH = h * 0.5;

    const project = (wx, wy, wz) => {
      const dx = wx - cp.x, dy = wy - cp.y, dz = wz - cp.z;
      const cz = dx * fx + dy * fy + dz * fz;
      if (cz <= 0.25) return null;
      const cx = dx * rx + dy * ry + dz * rz;
      const cy = dx * ux + dy * uy + dz * uz;
      return {
        sx: halfW + (cx / cz) * fovScale,
        sy: halfH - (cy / cz) * fovScale,
        depth: cz,
      };
    };

    const drawLine3D = (x1, y1, z1, x2, y2, z2) => {
      const p1 = project(x1, y1, z1), p2 = project(x2, y2, z2);
      if (!p1 || !p2) return;
      ctx2d.moveTo(p1.sx, p1.sy);
      ctx2d.lineTo(p2.sx, p2.sy);
    };

    // 1. Scanned Chunk Grid & Trail
    const gy = sceneAnchor.gridY;
    if (activeChunks.length > 0) {
      ctx2d.strokeStyle = 'rgba(110, 145, 185, 0.28)';
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      const stride = activeChunks.length > 3500 ? Math.ceil(activeChunks.length / 3500) : 1;
      const cCoords = activeChunks.coords;
      for (let i = 0; i < activeChunks.length; i += stride) {
        const x0 = cCoords[i * 2] * 16, z0 = cCoords[i * 2 + 1] * 16, s = 16;
        drawLine3D(x0, gy, z0, x0 + s, gy, z0);
        drawLine3D(x0 + s, gy, z0, x0 + s, gy, z0 + s);
        drawLine3D(x0 + s, gy, z0 + s, x0, gy, z0 + s);
        drawLine3D(x0, gy, z0 + s, x0, gy, z0);
      }
      ctx2d.stroke();
    }

    if (activeTrail.length > 1) {
      const d = $('dim').value || 'overworld';
      const ty = (getDimOrigin(d).cruiseY) || (gy + 30);
      ctx2d.strokeStyle = 'rgba(88, 166, 255, 0.6)';
      ctx2d.lineWidth = 1.6;
      ctx2d.beginPath();
      for (let i = 1; i < activeTrail.length; i++) {
        drawLine3D(activeTrail[i - 1][0], ty, activeTrail[i - 1][1], activeTrail[i][0], ty, activeTrail[i][1]);
      }
      ctx2d.stroke();
    }

    // Origin Cross Marker
    const orig = getDimOrigin($('dim').value || 'overworld');
    ctx2d.strokeStyle = 'rgba(61, 220, 132, 0.75)';
    ctx2d.lineWidth = 2;
    ctx2d.beginPath();
    drawLine3D((orig.x || 0) - 6, gy + 0.2, orig.z || 0, (orig.x || 0) + 6, gy + 0.2, orig.z || 0);
    drawLine3D(orig.x || 0, gy + 0.2, (orig.z || 0) - 6, orig.x || 0, gy + 0.2, (orig.z || 0) + 6);
    ctx2d.stroke();

    // 2. Depth-sorted 3D Blocks
    screenProjections = [];
    const projectedBlocks = [];
    const maxDraw = 14000;
    const bStride = activeBlocks.length > maxDraw ? Math.ceil(activeBlocks.length / maxDraw) : 1;
    for (let i = 0; i < activeBlocks.length; i += bStride) {
      const b = activeBlocks[i];
      const p = project(b.x + 0.5, b.y + 0.5, b.z + 0.5);
      if (!p || p.sx < -40 || p.sx > w + 40 || p.sy < -40 || p.sy > h + 40) continue;
      projectedBlocks.push({ b, p });
    }
    projectedBlocks.sort((a, b) => b.p.depth - a.p.depth);

    const showXray = $('lXray').checked;
    const showWaypoints = $('lWaypoints').checked;

    for (let i = 0; i < projectedBlocks.length; i++) {
      const { b, p } = projectedBlocks[i];
      const pxSize = Math.max(2.2, Math.min(48, (1.0 / p.depth) * fovScale));
      ctx2d.globalAlpha = b.ghost ? 0.14 : (isGlassType(b.type) ? 0.45 : 0.94);
      ctx2d.fillStyle = b.color || '#9f7a4e';
      ctx2d.fillRect(p.sx - pxSize * 0.5, p.sy - pxSize * 0.5, pxSize, pxSize);
      if (pxSize >= 4 && !b.ghost) {
        ctx2d.strokeStyle = 'rgba(0,0,0,0.55)';
        ctx2d.lineWidth = 1;
        ctx2d.strokeRect(p.sx - pxSize * 0.5, p.sy - pxSize * 0.5, pxSize, pxSize);
      }
      if (!b.ghost) screenProjections.push({ sx: p.sx, sy: p.sy, r: Math.max(6, pxSize * 0.6), rec: b });
    }
    ctx2d.globalAlpha = 1;

    // 3. High-Visibility X-Ray Boxes & Waypoint Beams / Diamond Pins
    if (showXray || showWaypoints) {
      const beamClusters = new Set();
      for (let i = 0; i < activeEspTargets.length; i++) {
        const t = activeEspTargets[i];
        const p = project(t.x + 0.5, t.y + 0.5, t.z + 0.5);
        if (!p) continue;

        if (showWaypoints && t.beam) {
          const ck = (t.x >> 3) + ',' + (t.z >> 3) + ':' + t.color;
          if (!beamClusters.has(ck)) {
            beamClusters.add(ck);
            const topP = project(t.x + 0.5, Math.max(t.y + 95, 220), t.z + 0.5);
            if (topP) {
              ctx2d.strokeStyle = t.color;
              ctx2d.globalAlpha = 0.38;
              ctx2d.lineWidth = 1.4;
              ctx2d.beginPath();
              ctx2d.moveTo(p.sx, p.sy);
              ctx2d.lineTo(topP.sx, topP.sy);
              ctx2d.stroke();
            }
          }
        }

        if (showXray && p.sx >= -30 && p.sx <= w + 30 && p.sy >= -30 && p.sy <= h + 30) {
          const sz = Math.max(5, Math.min(52, (1.12 / p.depth) * fovScale));
          ctx2d.globalAlpha = 0.9;
          ctx2d.strokeStyle = t.color;
          ctx2d.lineWidth = 1.5;
          ctx2d.strokeRect(p.sx - sz * 0.5, p.sy - sz * 0.5, sz, sz);
        }

        if (showWaypoints && p.sx >= -20 && p.sx <= w + 20 && p.sy >= -20 && p.sy <= h + 20) {
          ctx2d.globalAlpha = 1;
          ctx2d.save();
          ctx2d.translate(p.sx, p.sy);
          ctx2d.rotate(Math.PI / 4);
          ctx2d.fillStyle = '#000';
          ctx2d.fillRect(-4.5, -4.5, 9, 9);
          ctx2d.fillStyle = t.color;
          ctx2d.fillRect(-3.2, -3.2, 6.4, 6.4);
          ctx2d.restore();
          screenProjections.push({ sx: p.sx, sy: p.sy, r: 9, rec: t });
        }
      }
      ctx2d.globalAlpha = 1;
    }
  }

  // Mouse Orbit / Pan / Zoom & Hover Picking for Canvas 3D mode
  let dragMode = 0; // 1 = orbit, 2 = pan
  let dragStart = { x: 0, y: 0 };
  let downStart = null;

  c2d.addEventListener('contextmenu', (e) => e.preventDefault());
  c2d.addEventListener('pointerdown', (e) => {
    c2d.setPointerCapture(e.pointerId);
    dragMode = (e.button === 2 || e.shiftKey) ? 2 : 1;
    dragStart = { x: e.clientX, y: e.clientY };
    downStart = { x: e.clientX, y: e.clientY };
  });
  c2d.addEventListener('pointermove', (e) => {
    if (dragMode === 1) {
      const dx = e.clientX - dragStart.x, dy = e.clientY - dragStart.y;
      dragStart = { x: e.clientX, y: e.clientY };
      camState.yaw -= dx * 0.0065;
      camState.pitch = Math.max(-1.48, Math.min(1.52, camState.pitch + dy * 0.0065));
      syncCameraToWebgl();
      return;
    }
    if (dragMode === 2) {
      const dx = e.clientX - dragStart.x, dy = e.clientY - dragStart.y;
      dragStart = { x: e.clientX, y: e.clientY };
      const panScale = camState.dist * 0.0018;
      const sinY = Math.sin(camState.yaw), cosY = Math.cos(camState.yaw);
      // Right vector in XZ = (cosY, -sinY), Forward in XZ = (-sinY, -cosY)
      camState.tx -= (cosY * dx + sinY * dy) * panScale;
      camState.tz -= (-sinY * dx + cosY * dy) * panScale;
      syncCameraToWebgl();
      return;
    }

    const rect = c2d.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    let best = null, bestDSq = 12 * 12;
    for (let i = screenProjections.length - 1; i >= 0; i--) {
      const sp = screenProjections[i];
      const dSq = (sp.sx - mx) * (sp.sx - mx) + (sp.sy - my) * (sp.sy - my);
      const radSq = Math.max(100, sp.r * sp.r);
      if (dSq <= radSq && dSq < bestDSq) { bestDSq = dSq; best = sp.rec; }
    }
    hoveredRec = best;
    if (!best) { tip.style.display = 'none'; return; }
    tip.textContent = best.name + '  [' + Math.round(best.x) + ', ' + Math.round(best.y) + ', ' + Math.round(best.z) + ']';
    tip.style.display = 'block';
    tip.style.left = Math.min(window.innerWidth - tip.offsetWidth - 8, e.clientX + 12) + 'px';
    tip.style.top = Math.min(window.innerHeight - tip.offsetHeight - 8, e.clientY + 12) + 'px';
  });
  c2d.addEventListener('pointerup', (e) => {
    if (downStart && Math.hypot(e.clientX - downStart.x, e.clientY - downStart.y) < 4 && hoveredRec) {
      copyCoords(hoveredRec.x, hoveredRec.y, hoveredRec.z, hoveredRec.name);
    }
    dragMode = 0;
    downStart = null;
  });
  c2d.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.14 : 0.88;
    camState.dist = Math.max(5, Math.min(35000, camState.dist * factor));
    syncCameraToWebgl();
  }, { passive: false });

  // WASD + Space / Shift Flight Loop
  const heldKeys = {};
  window.addEventListener('keydown', (e) => {
    if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'SELECT')) return;
    heldKeys[e.code] = true;
    if (e.code === 'BracketLeft') { setFlySpeed(Math.max(5, Math.round(flySpeedBps * 0.8))); $('flySpeedNum').value = String(flySpeedBps); }
    else if (e.code === 'BracketRight') { setFlySpeed(Math.min(2000, Math.round(flySpeedBps * 1.25))); $('flySpeedNum').value = String(flySpeedBps); }
  });
  window.addEventListener('keyup', (e) => { heldKeys[e.code] = false; });

  function stepWasd(dt) {
    const f = (heldKeys.KeyW ? 1 : 0) - (heldKeys.KeyS ? 1 : 0);
    const r = (heldKeys.KeyD ? 1 : 0) - (heldKeys.KeyA ? 1 : 0);
    const u = (heldKeys.Space ? 1 : 0) - (heldKeys.ShiftLeft || heldKeys.ShiftRight ? 1 : 0);
    if (!f && !r && !u) return false;

    const boost = (heldKeys.ControlLeft || heldKeys.ControlRight) ? 2.5 : 1.0;
    const step = flySpeedBps * boost * dt;

    if (webglHook && webglHook.stepFly) {
      webglHook.stepFly(f, r, u, step);
      return true;
    }

    // Forward in XZ from camPos -> target is (-sin(yaw), -cos(yaw))
    const fwdX = -Math.sin(camState.yaw), fwdZ = -Math.cos(camState.yaw);
    const rightX = Math.cos(camState.yaw), rightZ = -Math.sin(camState.yaw);
    if (f || r) {
      const hLen = Math.hypot(f, r);
      camState.tx += ((f / hLen) * fwdX + (r / hLen) * rightX) * step;
      camState.tz += ((f / hLen) * fwdZ + (r / hLen) * rightZ) * step;
    }
    camState.ty += u * step;
    syncCameraToWebgl();
    return true;
  }

  // UI Button Wiring
  $('toggleBtn').onclick = () => { document.body.classList.toggle('collapsed'); resizeAll(); };
  ['lShulkers', 'lChests', 'lOtherSt', 'lBeds', 'lPortals', 'lBuilds', 'lPlayers', 'lWaypoints', 'lXray', 'lGrid', 'search'].forEach(id => {
    $(id).oninput = () => rebuildUnifiedScene();
  });
  $('dim').onchange = () => {
    rebuildUnifiedScene();
    fitCameraToDimension($('dim').value);
  };
  $('btnFit').onclick = () => fitCameraToDimension($('dim').value);
  $('btnOrigin').onclick = () => {
    const orig = getDimOrigin($('dim').value);
    flyToWorld(orig.x || 0, sceneAnchor.gridY, orig.z || 0, 140);
  };
  $('btn3D').onclick = () => {
    camState.pitch = 0.72;
    camState.dist = Math.max(40, camState.dist);
    syncCameraToWebgl();
  };
  $('btnTop').onclick = () => {
    camState.pitch = 1.52;
    camState.dist = Math.max(60, camState.dist);
    syncCameraToWebgl();
  };
  $('nextMatchBtn').onclick = () => {
    if (!searchMatches.length) return;
    const r = searchMatches[searchCycleIdx % searchMatches.length];
    searchCycleIdx = (searchCycleIdx + 1) % searchMatches.length;
    flyToWorld(r.x, r.y, r.z, 22);
    copyCoords(r.x, r.y, r.z, r.name);
  };
  $('clearSearch').onclick = () => {
    $('search').value = '';
    rebuildUnifiedScene();
  };
  $('btnLoadJson').onclick = () => $('jsonFileInp').click();
  $('jsonFileInp').onchange = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const parsed = await decompressGzipPayloadIfNeeded(JSON.parse(await file.text()));
      DATA = normalizePayload(parsed);
      EMBEDDED = DATA.embeddedTextures || {};
      iconUrlMap.clear();
      rebuildUnifiedScene();
      fitCameraToDimension($('dim').value);
    } catch (err) {
      alert('Failed to parse JSON file: ' + (err && err.message ? err.message : err));
    }
  };

  window.addEventListener('resize', resizeAll);

  // Boot immediately (synchronously for uncompressed/packed payloads, upgrading seamlessly if gzipPacked is present)
  const hasGzipBoot = Boolean(DATA && typeof DATA.gzipPacked === 'string' && !DATA.packedDims);
  DATA = normalizePayload(DATA);
  resizeAll();
  rebuildUnifiedScene();
  fitCameraToDimension($('dim').value);
  if (hasGzipBoot) {
    decompressGzipPayloadIfNeeded(DATA).then((unpacked) => {
      DATA = normalizePayload(unpacked);
      EMBEDDED = DATA.embeddedTextures || {};
      iconUrlMap.clear();
      rebuildUnifiedScene();
      fitCameraToDimension($('dim').value);
    });
  }

  let lastFrameMs = performance.now();
  function fallbackLoop(now) {
    if (webglHook) return; // Handed off cleanly to Three.js WebGL loop!
    const dt = Math.min(0.1, Math.max(0.001, (now - lastFrameMs) / 1000));
    lastFrameMs = now;
    stepWasd(dt);
    renderCanvas3DFallback();
    requestAnimationFrame(fallbackLoop);
  }
  requestAnimationFrame(fallbackLoop);

  // ───────────────────────── Progressive Multi-CDN Hardware WebGL Three.js Upgrade ─────────────────────────
  // Tries jsDelivr -> esm.sh -> unpkg; if online, upgrades viewport to full textured 3D WebGL seamlessly!
  const CDN_PAIRS = [
    [
      'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js',
      'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js/+esm',
    ],
    [
      'https://esm.sh/three@0.160.0',
      'https://esm.sh/three@0.160.0/examples/jsm/controls/OrbitControls.js',
    ],
  ];

  async function tryBootWebGL() {
    let THREE = null, OrbitControls = null;
    for (let i = 0; i < CDN_PAIRS.length; i++) {
      try {
        const [tMod, oMod] = await Promise.all([
          import(CDN_PAIRS[i][0]),
          import(CDN_PAIRS[i][1]),
        ]);
        if (tMod && tMod.WebGLRenderer && oMod && oMod.OrbitControls) {
          THREE = tMod;
          OrbitControls = oMod.OrbitControls;
          break;
        }
      } catch (e) { /* try next CDN */ }
    }
    if (!THREE || !OrbitControls) return; // Offline or blocked: Canvas 3D renderer continues seamlessly!

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas: cgl, antialias: true, powerPreference: 'high-performance' });
    } catch (e) {
      return;
    }

    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.sortObjects = true;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x141414);

    const camera = new THREE.PerspectiveCamera(55, Math.max(1, wrapEl.clientWidth) / Math.max(1, wrapEl.clientHeight), 0.25, 250000);
    const controls = new OrbitControls(camera, cgl);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.screenSpacePanning = false;

    const rootGroup = new THREE.Group();
    scene.add(rootGroup);
    let pickableMeshes = [];
    let espPointsObj = null;

    const ASSET_BASE = 'https://raw.githubusercontent.com/InventivetalentDev/minecraft-assets/1.21/assets/minecraft/textures';
    const texCache = new Map();

    function makePinSpriteTexture() {
      const c = document.createElement('canvas'); c.width = 32; c.height = 32;
      const g = c.getContext('2d');
      g.translate(16, 16); g.rotate(Math.PI / 4);
      g.fillStyle = '#000000'; g.fillRect(-10, -10, 20, 20);
      g.fillStyle = '#ffffff'; g.fillRect(-7.5, -7.5, 15, 15);
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      return tex;
    }
    const PIN_TEX = makePinSpriteTexture();

    function getFaceTextureNames(type) {
      const n = String(type || '').replace(/^minecraft:/, '');
      if (n === 'crafting_table') return { top: 'crafting_table_top', bottom: 'oak_planks', front: 'crafting_table_front', side: 'crafting_table_side' };
      if (n === 'furnace' || n === 'blast_furnace' || n === 'smoker') return { top: n + '_top', bottom: n + '_top', front: n + '_front', side: n + '_side' };
      if (n === 'barrel') return { top: 'barrel_top', bottom: 'barrel_bottom', front: 'barrel_top', side: 'barrel_side' };
      if (n === 'bookshelf') return { top: 'oak_planks', bottom: 'oak_planks', front: 'bookshelf', side: 'bookshelf' };
      if (n === 'tnt') return { top: 'tnt_top', bottom: 'tnt_bottom', front: 'tnt_side', side: 'tnt_side' };
      if (n === 'enchanting_table') return { top: 'enchanting_table_top', bottom: 'obsidian', front: 'enchanting_table_side', side: 'enchanting_table_side' };
      if (n === 'piston' || n === 'sticky_piston') return { top: n === 'sticky_piston' ? 'piston_top_sticky' : 'piston_top', bottom: 'piston_bottom', front: 'piston_side', side: 'piston_side' };
      if (n === 'observer') return { top: 'observer_top', bottom: 'observer_top', front: 'observer_front', side: 'observer_side', back: 'observer_back' };
      if (n === 'dispenser' || n === 'dropper' || n === 'crafter') return { top: 'furnace_top', bottom: 'furnace_top', front: n + '_front', side: 'furnace_side' };
      const base = n.replace(/_stairs$|_slab$|_wall$|_fence$|_fence_gate$|_carpet$|_pressure_plate$|_button$|_pane$/, '');
      return { top: base, bottom: base, front: base, side: base };
    }

    function getFaceTexture(texName, fallbackHex, isGlass) {
      const key = (isGlass ? 'glass:' : '') + texName + ':' + (fallbackHex || '');
      if (texCache.has(key)) return texCache.get(key);

      const c = document.createElement('canvas'); c.width = 16; c.height = 16;
      const g = c.getContext('2d');
      if (isGlass) {
        const dyeHex = getDyeColor(texName, '#c8f4ff');
        g.fillStyle = dyeHex; g.globalAlpha = 0.24; g.fillRect(1, 1, 14, 14);
        g.globalAlpha = 0.85; g.strokeStyle = dyeHex; g.lineWidth = 1; g.strokeRect(0.5, 0.5, 15, 15);
        g.globalAlpha = 1;
      } else if (texName === 'nether_portal') {
        g.fillStyle = 'rgba(130, 35, 235, 0.82)'; g.fillRect(0, 0, 16, 16);
        g.fillStyle = 'rgba(215, 125, 255, 0.92)'; g.fillRect(3, 3, 4, 4); g.fillRect(9, 8, 4, 5);
      } else {
        g.fillStyle = fallbackHex || '#8a8a8a'; g.fillRect(0, 0, 16, 16);
        g.fillStyle = 'rgba(255,255,255,0.14)'; g.fillRect(0, 0, 16, 1); g.fillRect(0, 0, 1, 16);
        g.fillStyle = 'rgba(0,0,0,0.22)'; g.fillRect(0, 15, 16, 1); g.fillRect(15, 0, 1, 16);
      }

      const tex = new THREE.CanvasTexture(c);
      tex.magFilter = THREE.NearestFilter;
      tex.minFilter = THREE.NearestFilter;
      tex.colorSpace = THREE.SRGBColorSpace;
      texCache.set(key, tex);

      if (!isGlass && texName !== 'nether_portal') {
        const emb = EMBEDDED[texName];
        const clean = String(texName).replace(/^minecraft:/, '').replace(/_wall_sign$/, '_sign').replace(/_wall_banner$/, '_banner').replace(/_wall_torch$/, '_torch');
        const urls = emb ? [emb] : [
          ASSET_BASE + '/block/' + clean + '.png',
          ASSET_BASE + '/block/' + clean + '_top.png',
          ASSET_BASE + '/block/' + clean + '_side.png',
          ASSET_BASE + '/block/' + clean + '_front.png',
          ASSET_BASE + '/item/' + clean + '.png',
        ];
        const img = new Image();
        img.crossOrigin = 'anonymous';
        let idx = 0;
        img.onload = () => {
          g.imageSmoothingEnabled = false;
          g.clearRect(0, 0, 16, 16);
          g.drawImage(img, 0, 0, 16, 16);
          tex.needsUpdate = true;
        };
        img.onerror = () => { idx++; if (idx < urls.length) img.src = urls[idx]; };
        img.src = urls[0];
      }
      return tex;
    }

    function makeShadedBoxGeometry(w, h, d, yOffset) {
      const geo = new THREE.BoxGeometry(w, h, d);
      if (yOffset) geo.translate(0, yOffset, 0);
      const mults = [0.74, 0.74, 1.0, 0.58, 0.88, 0.88];
      const count = geo.attributes.position.count;
      const colors = new Float32Array(count * 3);
      for (let face = 0; face < 6; face++) {
        const m = mults[face];
        for (let v = 0; v < 4; v++) {
          const idx = (face * 4 + v) * 3;
          const ao = (face !== 2 && (v === 2 || v === 3)) ? 0.92 : 1.0;
          colors[idx] = m * ao; colors[idx + 1] = m * ao; colors[idx + 2] = m * ao;
        }
      }
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      return geo;
    }

    function makeBlockMaterials(type, fallbackHex, isGlass, ghostOpacity) {
      const faces = getFaceTextureNames(type);
      const isGhost = ghostOpacity < 0.99;
      const mk = (tName) => {
        const tex = getFaceTexture(tName, fallbackHex, isGlass);
        if (isGlass || isGhost) {
          return new THREE.MeshBasicMaterial({
            map: tex,
            transparent: true,
            opacity: isGlass ? Math.min(0.48, ghostOpacity) : ghostOpacity,
            depthWrite: !isGhost && !isGlass,
            side: isGlass ? THREE.DoubleSide : THREE.FrontSide,
            vertexColors: !isGlass,
          });
        }
        return new THREE.MeshBasicMaterial({ map: tex, vertexColors: true });
      };
      const mSide = mk(faces.side);
      const mTop = faces.top === faces.side ? mSide : mk(faces.top);
      const mBot = faces.bottom === faces.side ? mSide : (faces.bottom === faces.top ? mTop : mk(faces.bottom));
      const mFront = faces.front === faces.side ? mSide : mk(faces.front);
      const mBack = faces.back ? mk(faces.back) : mSide;
      return [mSide, mSide, mTop, mBot, mFront, mBack];
    }

    const UNIT_EDGES = [
      [0,0,0, 1,0,0], [1,0,0, 1,0,1], [1,0,1, 0,0,1], [0,0,1, 0,0,0],
      [0,1,0, 1,1,0], [1,1,0, 1,1,1], [1,1,1, 0,1,1], [0,1,1, 0,1,0],
      [0,0,0, 0,1,0], [1,0,0, 1,1,0], [1,0,1, 1,1,1], [0,0,1, 0,1,1],
    ];
    const dummy = new THREE.Object3D();

    function buildWebglScene() {
      rootGroup.clear();
      pickableMeshes = [];
      espPointsObj = null;

      const ax = sceneAnchor.x, az = sceneAnchor.z, gy = sceneAnchor.gridY;
      const hasSearch = Boolean($('search').value.trim());
      const showWaypoints = $('lWaypoints').checked;
      const showXray = $('lXray').checked;
      const showGrid = $('lGrid').checked;
      const bgAlpha = 0.12;

      // Group activeBlocks into chests, beds, portals, players, glass, and instanced blocks
      const chestFg = [], chestBg = [], bedFg = [], bedBg = [], glassFg = [], glassBg = [];
      const glassSet = new Set();
      const instFg = new Map(), instBg = new Map();

      for (let i = 0; i < activeBlocks.length; i++) {
        const b = activeBlocks[i];
        if (b.isPlayer) {
          const m = new THREE.Mesh(makeShadedBoxGeometry(0.65, 1.8, 0.65, 0), new THREE.MeshBasicMaterial({ color: 0x3ddc84, vertexColors: true }));
          m.position.set(b.x - ax, b.y + 0.9, b.z - az);
          m.userData.records = [b];
          rootGroup.add(m);
          pickableMeshes.push(m);
          continue;
        }
        if (b.isPortal) {
          const mat = b.ghost
            ? new THREE.MeshBasicMaterial({ color: 0xb266ff, transparent: true, opacity: bgAlpha, depthWrite: false, side: THREE.DoubleSide })
            : new THREE.MeshBasicMaterial({ map: getFaceTexture('nether_portal', '#b266ff', false), transparent: true, opacity: 0.88, side: THREE.DoubleSide });
          const pm = new THREE.Mesh(new THREE.BoxGeometry(0.85, 1, 0.85), mat);
          pm.position.set(b.x + 0.5 - ax, b.y + 0.5, b.z + 0.5 - az);
          pm.userData.records = [b];
          rootGroup.add(pm);
          if (!b.ghost) pickableMeshes.push(pm);
          continue;
        }
        if (b.isBed) {
          (b.ghost ? bedBg : bedFg).push(b);
          continue;
        }
        if (!isShulker(b.type) && isChest(b.type) && b.type !== 'chest_minecart' && !/boat|raft/.test(b.type)) {
          (b.ghost ? chestBg : chestFg).push(b);
          continue;
        }
        if (isGlassType(b.type)) {
          glassSet.add(b.x + ',' + b.y + ',' + b.z);
          (b.ghost ? glassBg : glassFg).push(b);
          continue;
        }
        const map = b.ghost ? instBg : instFg;
        let list = map.get(b.type);
        if (!list) { list = []; map.set(b.type, list); }
        list.push(b);
      }

      // 3D Chests (shifted by ax, az)
      const addChests = (records, alpha) => {
        if (!records.length) return;
        const isGhost = alpha < 0.99;
        const matOpts = isGhost ? { transparent: true, opacity: alpha, depthWrite: false } : {};
        const posMap = new Map();
        for (const r of records) posMap.set(r.x + ',' + r.y + ',' + r.z, r);
        const used = new Set();
        const bodyGeo = makeShadedBoxGeometry(14 / 16, 10 / 16, 14 / 16, -3 / 16);
        const lidGeo = makeShadedBoxGeometry(14 / 16, 4 / 16, 14 / 16, 4 / 16);
        const latchGeo = new THREE.BoxGeometry(2 / 16, 4 / 16, 1.2 / 16); latchGeo.translate(0, 1 / 16, 7.3 / 16);
        const dblBodyX = makeShadedBoxGeometry(30 / 16, 10 / 16, 14 / 16, -3 / 16);
        const dblLidX = makeShadedBoxGeometry(30 / 16, 4 / 16, 14 / 16, 4 / 16);
        const dblBodyZ = makeShadedBoxGeometry(14 / 16, 10 / 16, 30 / 16, -3 / 16);
        const dblLidZ = makeShadedBoxGeometry(14 / 16, 4 / 16, 30 / 16, 4 / 16);
        const latchZGeo = new THREE.BoxGeometry(1.2 / 16, 4 / 16, 2 / 16); latchZGeo.translate(7.3 / 16, 1 / 16, 0);

        for (const r of records) {
          const k = r.x + ',' + r.y + ',' + r.z;
          if (used.has(k)) continue;
          used.add(k);
          const isEnder = r.type === 'ender_chest', isTrap = r.type === 'trapped_chest';
          const bodyMat = new THREE.MeshBasicMaterial({ color: isEnder ? 0x162c33 : isTrap ? 0xb3742d : 0xc68b39, vertexColors: true, ...matOpts });
          const lidMat = new THREE.MeshBasicMaterial({ color: isEnder ? 0x203e47 : isTrap ? 0xc88438 : 0xdba048, vertexColors: true, ...matOpts });
          const latchMat = new THREE.MeshBasicMaterial({ color: isEnder ? 0x48f5d5 : isTrap ? 0xff4444 : 0xe8e8e8, ...matOpts });

          const nx = !isEnder && posMap.get((r.x + 1) + ',' + r.y + ',' + r.z);
          const nz = !isEnder && !nx && posMap.get(r.x + ',' + r.y + ',' + (r.z + 1));
          let cx = r.x + 0.5 - ax, cy = r.y + 0.5, cz = r.z + 0.5 - az;
          let bG = bodyGeo, lG = lidGeo, ltG = latchGeo;
          if (nx && nx.type === r.type) { used.add((r.x + 1) + ',' + r.y + ',' + r.z); cx = r.x + 1.0 - ax; bG = dblBodyX; lG = dblLidX; }
          else if (nz && nz.type === r.type) { used.add(r.x + ',' + r.y + ',' + (r.z + 1)); cz = r.z + 1.0 - az; bG = dblBodyZ; lG = dblLidZ; ltG = latchZGeo; }

          const cm = new THREE.Mesh(bG, bodyMat);
          cm.position.set(cx, cy, cz);
          cm.userData.records = [r];
          cm.add(new THREE.Mesh(lG, lidMat), new THREE.Mesh(ltG, latchMat));
          rootGroup.add(cm);
          if (!isGhost) pickableMeshes.push(cm);
        }
      };
      addChests(chestFg, 1.0);
      addChests(chestBg, bgAlpha);

      // 3D Beds
      const addBeds = (records, alpha) => {
        if (!records.length) return;
        const isGhost = alpha < 0.99;
        const matOpts = isGhost ? { transparent: true, opacity: alpha, depthWrite: false } : {};
        for (const r of records) {
          const m = new THREE.Mesh(makeShadedBoxGeometry(0.95, 9 / 16, 0.95, -3.5 / 16), new THREE.MeshBasicMaterial({ color: getDyeColor(r.type, '#d62828'), vertexColors: true, ...matOpts }));
          m.position.set(r.x + 0.5 - ax, r.y + 0.5, r.z + 0.5 - az);
          m.userData.records = [r];
          rootGroup.add(m);
          if (!isGhost) pickableMeshes.push(m);
        }
      };
      addBeds(bedFg, 1.0);
      addBeds(bedBg, bgAlpha);

      // Instanced Blocks
      const addInstanced = (map, alpha) => {
        const isGhost = alpha < 0.99;
        for (const [type, list] of map.entries()) {
          const mats = makeBlockMaterials(type, list[0].color, false, alpha);
          let geo;
          if (type === 'hopper') geo = makeShadedBoxGeometry(0.88, 0.88, 0.88, 0);
          else if (isSlabType(type)) geo = makeShadedBoxGeometry(1, 0.5, 1, -0.25);
          else if (isCarpetType(type)) geo = makeShadedBoxGeometry(1, 1 / 16, 1, -7.5 / 16);
          else if (isTorchType(type)) geo = makeShadedBoxGeometry(3 / 16, 10 / 16, 3 / 16, -3 / 16);
          else if (isFenceOrBar(type)) geo = makeShadedBoxGeometry(4 / 16, 1, 4 / 16, 0);
          else if (type === 'enchanting_table') geo = makeShadedBoxGeometry(1, 12 / 16, 1, -2 / 16);
          else geo = makeShadedBoxGeometry(1, 1, 1, 0);

          const mesh = new THREE.InstancedMesh(geo, mats, list.length);
          for (let i = 0; i < list.length; i++) {
            const r = list[i];
            dummy.position.set(r.x + 0.5 - ax, r.y + 0.5, r.z + 0.5 - az);
            dummy.scale.setScalar(1);
            dummy.updateMatrix();
            mesh.setMatrixAt(i, dummy.matrix);
          }
          mesh.instanceMatrix.needsUpdate = true;
          mesh.frustumCulled = false;
          mesh.userData.records = list;
          rootGroup.add(mesh);
          if (!isGhost) pickableMeshes.push(mesh);
        }
      };
      addInstanced(instFg, 1.0);
      addInstanced(instBg, bgAlpha);

      // Translucent Glass with interior face culling
      const addGlass = (records, opacity) => {
        if (!records.length) return;
        const byType = new Map();
        for (const r of records) { let l = byType.get(r.type); if (!l) { l = []; byType.set(r.type, l); } l.push(r); }
        const dirs = [
          { dx: 1, dy: 0, dz: 0, c: [[1,0,1],[1,0,0],[1,1,0],[1,1,1]] },
          { dx:-1, dy: 0, dz: 0, c: [[0,0,0],[0,0,1],[0,1,1],[0,1,0]] },
          { dx: 0, dy: 1, dz: 0, c: [[0,1,1],[1,1,1],[1,1,0],[0,1,0]] },
          { dx: 0, dy:-1, dz: 0, c: [[0,0,0],[1,0,0],[1,0,1],[0,0,1]] },
          { dx: 0, dy: 0, dz: 1, c: [[0,0,1],[1,0,1],[1,1,1],[0,1,1]] },
          { dx: 0, dy: 0, dz:-1, c: [[1,0,0],[0,0,0],[0,1,0],[1,1,0]] },
        ];
        for (const [type, list] of byType.entries()) {
          const pos = [], uvs = [], indices = [];
          let vc = 0;
          for (const r of list) {
            for (const dir of dirs) {
              if (glassSet.has((r.x + dir.dx) + ',' + (r.y + dir.dy) + ',' + (r.z + dir.dz))) continue;
              for (const [cx, cy, cz] of dir.c) pos.push(r.x + cx - ax, r.y + cy, r.z + cz - az);
              uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
              indices.push(vc, vc + 1, vc + 2, vc, vc + 2, vc + 3);
              vc += 4;
            }
          }
          if (indices.length) {
            const gGeo = new THREE.BufferGeometry();
            gGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
            gGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
            gGeo.setIndex(indices);
            const gMesh = new THREE.Mesh(gGeo, new THREE.MeshBasicMaterial({ map: getFaceTexture(type, list[0].color, true), transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide }));
            gMesh.renderOrder = 500;
            rootGroup.add(gMesh);
          }
        }
      };
      addGlass(glassFg, 0.46);
      addGlass(glassBg, 0.08);

      // High-Vis X-Ray Outlines & Waypoint Pins / Beams
      if (activeEspTargets.length && (showXray || showWaypoints)) {
        const tmpCol = new THREE.Color();
        const pad = hasSearch ? 0.08 : 0.05;
        const edgePos = showXray ? new Float32Array(activeEspTargets.length * 12 * 6) : null;
        const edgeCol = showXray ? new Float32Array(activeEspTargets.length * 12 * 6) : null;
        let ePtr = 0;

        const glowLim = showXray ? Math.min(activeEspTargets.length, 4000) : 0;
        const glowMesh = glowLim > 0 ? new THREE.InstancedMesh(
          new THREE.BoxGeometry(1 + pad * 1.6, 1 + pad * 1.6, 1 + pad * 1.6),
          new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: hasSearch ? 0.34 : 0.22, depthTest: false, depthWrite: false }),
          glowLim
        ) : null;

        const pinPos = showWaypoints ? new Float32Array(activeEspTargets.length * 3) : null;
        const pinCol = showWaypoints ? new Float32Array(activeEspTargets.length * 3) : null;
        const beamClusters = new Set();
        const beamPos = [], beamCol = [];

        for (let i = 0; i < activeEspTargets.length; i++) {
          const t = activeEspTargets[i];
          tmpCol.set(t.color || '#ffcc33');
          const r = tmpCol.r, g = tmpCol.g, b = tmpCol.b;
          const lx = t.x - ax, lz = t.z - az;

          if (showXray) {
            const x0 = lx - pad, y0 = t.y - pad, z0 = lz - pad, span = 1 + pad * 2;
            for (let e = 0; e < 12; e++) {
              const seg = UNIT_EDGES[e];
              edgePos[ePtr] = x0 + seg[0] * span; edgePos[ePtr + 1] = y0 + seg[1] * span; edgePos[ePtr + 2] = z0 + seg[2] * span;
              edgePos[ePtr + 3] = x0 + seg[3] * span; edgePos[ePtr + 4] = y0 + seg[4] * span; edgePos[ePtr + 5] = z0 + seg[5] * span;
              edgeCol[ePtr] = r; edgeCol[ePtr + 1] = g; edgeCol[ePtr + 2] = b;
              edgeCol[ePtr + 3] = r; edgeCol[ePtr + 4] = g; edgeCol[ePtr + 5] = b;
              ePtr += 6;
            }
            if (glowMesh && i < glowLim) {
              dummy.position.set(lx + 0.5, t.y + 0.5, lz + 0.5);
              dummy.updateMatrix();
              glowMesh.setMatrixAt(i, dummy.matrix);
              glowMesh.setColorAt(i, tmpCol);
            }
          }

          if (showWaypoints) {
            const p3 = i * 3;
            pinPos[p3] = lx + 0.5; pinPos[p3 + 1] = t.y + 0.5; pinPos[p3 + 2] = lz + 0.5;
            pinCol[p3] = r; pinCol[p3 + 1] = g; pinCol[p3 + 2] = b;
            if (t.beam || hasSearch) {
              const ck = (t.x >> 3) + ',' + (t.z >> 3) + ':' + t.color;
              if (!beamClusters.has(ck)) {
                beamClusters.add(ck);
                const topY = Math.max(t.y + 95, 220);
                beamPos.push(lx + 0.5, t.y + 0.5, lz + 0.5, lx + 0.5, topY, lz + 0.5);
                beamCol.push(r, g, b, r, g, b);
              }
            }
          }
        }

        if (showXray) {
          if (glowMesh) {
            glowMesh.instanceMatrix.needsUpdate = true;
            if (glowMesh.instanceColor) glowMesh.instanceColor.needsUpdate = true;
            glowMesh.frustumCulled = false; glowMesh.renderOrder = 994;
            rootGroup.add(glowMesh);
          }
          const eGeo = new THREE.BufferGeometry();
          eGeo.setAttribute('position', new THREE.BufferAttribute(edgePos, 3));
          eGeo.setAttribute('color', new THREE.BufferAttribute(edgeCol, 3));
          const eLines = new THREE.LineSegments(eGeo, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true, opacity: hasSearch ? 0.96 : 0.88 }));
          eLines.frustumCulled = false; eLines.renderOrder = 996;
          rootGroup.add(eLines);
        }

        if (showWaypoints) {
          if (beamPos.length) {
            const bGeo = new THREE.BufferGeometry();
            bGeo.setAttribute('position', new THREE.Float32BufferAttribute(beamPos, 3));
            bGeo.setAttribute('color', new THREE.Float32BufferAttribute(beamCol, 3));
            const bLines = new THREE.LineSegments(bGeo, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true, opacity: hasSearch ? 0.58 : 0.4 }));
            bLines.frustumCulled = false; bLines.renderOrder = 993;
            rootGroup.add(bLines);
          }
          const pGeo = new THREE.BufferGeometry();
          pGeo.setAttribute('position', new THREE.BufferAttribute(pinPos, 3));
          pGeo.setAttribute('color', new THREE.BufferAttribute(pinCol, 3));
          espPointsObj = new THREE.Points(pGeo, new THREE.PointsMaterial({
            size: hasSearch ? 11 : 8.5, sizeAttenuation: false, map: PIN_TEX,
            alphaTest: 0.15, transparent: true, vertexColors: true, depthTest: false,
          }));
          espPointsObj.frustumCulled = false; espPointsObj.renderOrder = 999;
          espPointsObj.userData.records = activeEspTargets;
          rootGroup.add(espPointsObj);
        }
      }

      // Crisp Scanned Chunk Grid, Origin Cross & Flight Trail
      if (showGrid && !hasSearch) {
        if (activeChunks.length) {
          const pts = new Float32Array(activeChunks.length * 24);
          const cCoords = activeChunks.coords;
          let ptr = 0;
          for (let i = 0; i < activeChunks.length; i++) {
            const x0 = cCoords[i * 2] * 16 - ax, z0 = cCoords[i * 2 + 1] * 16 - az;
            const x1 = x0 + 16, z1 = z0 + 16;
            pts[ptr++] = x0; pts[ptr++] = gy; pts[ptr++] = z0; pts[ptr++] = x1; pts[ptr++] = gy; pts[ptr++] = z0;
            pts[ptr++] = x1; pts[ptr++] = gy; pts[ptr++] = z0; pts[ptr++] = x1; pts[ptr++] = gy; pts[ptr++] = z1;
            pts[ptr++] = x1; pts[ptr++] = gy; pts[ptr++] = z1; pts[ptr++] = x0; pts[ptr++] = gy; pts[ptr++] = z1;
            pts[ptr++] = x0; pts[ptr++] = gy; pts[ptr++] = z1; pts[ptr++] = x0; pts[ptr++] = gy; pts[ptr++] = z0;
          }
          const g = new THREE.BufferGeometry();
          g.setAttribute('position', new THREE.BufferAttribute(pts, 3));
          const gl = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x6e91b9, transparent: true, opacity: 0.26 }));
          gl.frustumCulled = false;
          rootGroup.add(gl);
        }

        const orig = getDimOrigin($('dim').value || 'overworld');
        const ox = (orig.x || 0) - ax, oz = (orig.z || 0) - az;
        const oGeo = new THREE.BufferGeometry();
        oGeo.setAttribute('position', new THREE.Float32BufferAttribute([ox - 7, gy + 0.25, oz, ox + 7, gy + 0.25, oz, ox, gy + 0.25, oz - 7, ox, gy + 0.25, oz + 7], 3));
        const oCross = new THREE.LineSegments(oGeo, new THREE.LineBasicMaterial({ color: 0x3ddc84, transparent: true, opacity: 0.8 }));
        oCross.frustumCulled = false;
        rootGroup.add(oCross);

        if (activeTrail.length > 1) {
          const ty = orig.cruiseY || (gy + 30);
          const tPts = new Float32Array(activeTrail.length * 3);
          for (let i = 0; i < activeTrail.length; i++) {
            const tp = activeTrail[i];
            const i3 = i * 3;
            tPts[i3] = tp[0] - ax; tPts[i3 + 1] = ty; tPts[i3 + 2] = tp[1] - az;
          }
          const tGeo = new THREE.BufferGeometry();
          tGeo.setAttribute('position', new THREE.BufferAttribute(tPts, 3));
          const tLine = new THREE.Line(tGeo, new THREE.LineBasicMaterial({ color: 0x58a6ff, transparent: true, opacity: 0.55 }));
          tLine.frustumCulled = false;
          rootGroup.add(tLine);
        }
      }
    }

    function applyCamStateToThree() {
      const p = getCameraWorldPos();
      controls.target.set(camState.tx - sceneAnchor.x, camState.ty, camState.tz - sceneAnchor.z);
      camera.position.set(p.x - sceneAnchor.x, p.y, p.z - sceneAnchor.z);
      controls.update();
    }

    controls.addEventListener('change', () => {
      const t = controls.target;
      camState.tx = t.x + sceneAnchor.x;
      camState.ty = t.y;
      camState.tz = t.z + sceneAnchor.z;
      const dx = camera.position.x - t.x, dy = camera.position.y - t.y, dz = camera.position.z - t.z;
      camState.dist = Math.max(1, Math.hypot(dx, dy, dz));
      camState.pitch = Math.asin(Math.max(-0.999, Math.min(0.999, dy / camState.dist)));
      camState.yaw = Math.atan2(dx, dz);
      liveCoordsEl.textContent = 'Target XYZ: ' + Math.round(camState.tx) + ', ' + Math.round(camState.ty) + ', ' + Math.round(camState.tz) + '  (Zoom: ' + Math.round(camState.dist) + 'm)';
    });

    // Raycast & Screen-space Pin Hover/Click on WebGL canvas
    const raycaster = new THREE.Raycaster();
    const mouse = new THREE.Vector2();
    const projVec = new THREE.Vector3();
    let glHovered = null, glDown = null, lastHoverRayMs = 0;

    cgl.addEventListener('pointerdown', (e) => { glDown = { x: e.clientX, y: e.clientY }; });
    cgl.addEventListener('pointerup', (e) => {
      if (glDown && Math.hypot(e.clientX - glDown.x, e.clientY - glDown.y) < 4 && glHovered) {
        copyCoords(glHovered.x, glHovered.y, glHovered.z, glHovered.name);
      }
      glDown = null;
    });
    cgl.addEventListener('pointermove', (e) => {
      if (glDown && e.buttons) { tip.style.display = 'none'; return; }
      const nowRay = performance.now();
      if (nowRay - lastHoverRayMs < 45) return;
      lastHoverRayMs = nowRay;
      const rect = cgl.getBoundingClientRect();
      mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(mouse, camera);

      let r = null;
      const hits = raycaster.intersectObjects(pickableMeshes, true);
      if (hits.length) {
        const hit = hits[0];
        let obj = hit.object;
        while (obj && !(obj.userData && obj.userData.records)) obj = obj.parent;
        r = obj && obj.userData && obj.userData.records ? obj.userData.records[hit.instanceId || 0] : null;
      }
      if (!r && espPointsObj && espPointsObj.userData && espPointsObj.userData.records) {
        const targets = espPointsObj.userData.records;
        let bestDSq = 144;
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i];
          projVec.set(t.x + 0.5 - sceneAnchor.x, t.y + 0.5, t.z + 0.5 - sceneAnchor.z).project(camera);
          if (projVec.z < -1 || projVec.z > 1) continue;
          const sx = rect.left + (projVec.x * 0.5 + 0.5) * rect.width;
          const sy = rect.top + (-projVec.y * 0.5 + 0.5) * rect.height;
          const dSq = (sx - e.clientX) * (sx - e.clientX) + (sy - e.clientY) * (sy - e.clientY);
          if (dSq < bestDSq) { bestDSq = dSq; r = t; }
        }
      }
      glHovered = r;
      if (!r) { tip.style.display = 'none'; return; }
      tip.textContent = r.name + '  [' + Math.round(r.x) + ', ' + Math.round(r.y) + ', ' + Math.round(r.z) + ']';
      tip.style.display = 'block';
      tip.style.left = Math.min(window.innerWidth - tip.offsetWidth - 8, e.clientX + 12) + 'px';
      tip.style.top = Math.min(window.innerHeight - tip.offsetHeight - 8, e.clientY + 12) + 'px';
    });
    cgl.addEventListener('pointerleave', () => { tip.style.display = 'none'; glHovered = null; });

    const moveFwd = new THREE.Vector3(), moveRight = new THREE.Vector3(), moveDelta = new THREE.Vector3();

    webglHook = {
      onSceneRebuilt: () => {
        buildWebglScene();
        applyCamStateToThree();
      },
      onCameraChanged: () => {
        applyCamStateToThree();
      },
      onResize: (w, h) => {
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      },
      stepFly: (f, r, u, dist) => {
        camera.getWorldDirection(moveFwd);
        moveFwd.y = 0;
        if (moveFwd.lengthSq() < 1e-6) moveFwd.set(0, 0, -1);
        else moveFwd.normalize();
        moveRight.crossVectors(moveFwd, camera.up).normalize();
        moveDelta.set(0, 0, 0);
        if (f || r) {
          const hLen = Math.hypot(f, r);
          moveDelta.addScaledVector(moveFwd, (f / hLen) * dist);
          moveDelta.addScaledVector(moveRight, (r / hLen) * dist);
        }
        moveDelta.y += u * dist;
        camera.position.add(moveDelta);
        controls.target.add(moveDelta);
      },
    };

    // Switch seamlessly from Canvas 3D fallback to hardware Three.js WebGL!
    cgl.style.display = 'block';
    c2d.style.display = 'none';
    webglHook.onResize(Math.max(1, wrapEl.clientWidth), Math.max(1, wrapEl.clientHeight));
    buildWebglScene();
    applyCamStateToThree();

    let lastGlTime = performance.now();
    renderer.setAnimationLoop(() => {
      const now = performance.now();
      const dt = Math.min(0.1, Math.max(0.001, (now - lastGlTime) / 1000));
      lastGlTime = now;
      stepWasd(dt);
      controls.update();
      renderer.render(scene, camera);
    });
  }

  tryBootWebGL();
})();
</script></body></html>`
