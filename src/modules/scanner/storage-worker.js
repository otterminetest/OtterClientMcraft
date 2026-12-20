// ───────────────────────── Dedicated Cold-Spill Storage Web Worker (OPFS Sync Log + Append-Only IDB Segments) ─────────────────────────
import { SCAN_SCHEMA_V8 } from './codec.js'

export const SCANNER_DB_NAME = 'OtterScannerDB'
export const SCANNER_DB_VER = 7
export const OPFS_SEG_FILENAME = 'otter-worldscan-v7.seg'

/**
 * Self-contained Worker runtime string (spawned via inline Blob URL so single-file userscript/mod builds work anywhere).
 * Architecture:
 *  - Coalesces incoming transferable Int32Array block batches up to `SEGMENT_FLUSH_INTS` (16,384 ints = 4,096 blocks = 64 KB)
 *  - Compresses each segment with native `CompressionStream('gzip')` and appends it to:
 *      1. Primary: OPFS `FileSystemSyncAccessHandle` (`otter-worldscan-v7.seg`) binary frame log (`O(1)` synchronous C-speed append)
 *      2. Fallback: Append-only IndexedDB `OtterScannerDB` v7 `segments` objectStore (`autoIncrement: true`, `O(1)` append)
 *      3. Memory safety net (only if both OPFS and IDB are unavailable, e.g. restricted sandbox)
 *  - Frees segment bytes from Worker RAM immediately after disk write so BOTH main-thread and Worker RAM remain flat!
 *  - Reassembles & delta-sorts `otter-worldscan/8` JSON (+ optional `gzipPacked` Base64) 100% off-thread on export!
 */
export const STORAGE_WORKER_SOURCE = `
'use strict';
const DB_NAME = ${JSON.stringify(SCANNER_DB_NAME)};
const DB_VER = ${SCANNER_DB_VER};
const OPFS_FILE = ${JSON.stringify(OPFS_SEG_FILENAME)};
const SCHEMA_V8 = ${JSON.stringify(SCAN_SCHEMA_V8)};
const FRAME_MAGIC = 0x4f545337; // "OTS7"
const CATS = ['storage', 'beds', 'portals', 'maps', 'builds'];
const CAT_TO_ID = { storage: 0, beds: 1, portals: 2, maps: 3, builds: 4 };
const SEGMENT_FLUSH_INTS = 16384; // 4,096 blocks (64 KB raw -> ~3-6 KB gzipped per disk segment)

let backend = 'uninit'; // 'opfs' | 'idb' | 'mem'
let opfsHandle = null;
let opfsOffset = 0;
let idbConn = null;
let memSegments = []; // fallback only when neither OPFS nor IDB exists
let diskSegmentCount = 0;
let diskBytesWritten = 0;

// Small per-(dim|cat) coalescing buffers inside worker (capped at <= 64 KB before spilling to disk)
const staging = new Map(); // "dim|cat" -> { dim, cat, buf: Int32Array, len: number }

const canGzip = () =>
  typeof CompressionStream === 'function' &&
  typeof DecompressionStream === 'function' &&
  typeof Response === 'function';

const gzipBytes = async (u8) => {
  if (!canGzip() || u8.byteLength < 2048) return null;
  try {
    const cs = new CompressionStream('gzip');
    const w = cs.writable.getWriter();
    w.write(u8);
    w.close();
    return new Uint8Array(await new Response(cs.readable).arrayBuffer());
  } catch {
    return null;
  }
};

const gunzipBytes = async (u8) => {
  if (!canGzip()) return null;
  try {
    const ds = new DecompressionStream('gzip');
    const w = ds.writable.getWriter();
    w.write(u8);
    w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  } catch {
    return null;
  }
};

const u8ToBase64 = (bytes) => {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(bin);
};

const openIdb = () => new Promise((resolve) => {
  if (idbConn) { resolve(idbConn); return; }
  try {
    if (typeof indexedDB === 'undefined') { resolve(null); return; }
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('segments')) db.createObjectStore('segments', { keyPath: 'seq', autoIncrement: true });
    };
    req.onsuccess = (e) => { idbConn = e.target.result; resolve(idbConn); };
    req.onerror = () => resolve(null);
  } catch {
    resolve(null);
  }
});

const validateOpfsHandle = (handle) => {
  const size = handle.getSize();
  let pos = 0;
  let count = 0;
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  while (pos + 16 <= size) {
    const r = handle.read(hdr, { at: pos });
    if (r < 16) break;
    const magic = dv.getUint32(0, false);
    if (magic !== FRAME_MAGIC) break;
    const dimLen = hdr[4];
    const catId = hdr[5];
    const byteLen = dv.getUint32(8, true);
    const nextPos = pos + 16 + dimLen + byteLen;
    if (catId > 4 || nextPos > size) break;
    pos = nextPos;
    count++;
  }
  if (pos < size) {
    handle.truncate(pos);
    handle.flush();
  }
  diskSegmentCount = count;
  diskBytesWritten = pos;
  return pos;
};

const initBackend = async () => {
  if (backend !== 'uninit') return backend;
  // 1. Try OPFS FileSystemSyncAccessHandle (fastest native C-speed append log)
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(OPFS_FILE, { create: true });
      if (fh && typeof fh.createSyncAccessHandle === 'function') {
        opfsHandle = await fh.createSyncAccessHandle();
        opfsOffset = validateOpfsHandle(opfsHandle);
        backend = 'opfs';
        return backend;
      }
    }
  } catch {
    opfsHandle = null;
  }

  // 2. Fallback to Append-Only IndexedDB v7 'segments' store
  const db = await openIdb();
  if (db && db.objectStoreNames.contains('segments')) {
    backend = 'idb';
    return backend;
  }

  // 3. Compressed in-worker memory fallback
  backend = 'mem';
  return backend;
};

const writeSegmentRecord = async (dim, cat, intSlice) => {
  if (!intSlice || intSlice.length === 0) return;
  await initBackend();

  const rawBytes = new Uint8Array(intSlice.buffer, intSlice.byteOffset, intSlice.byteLength);
  const gz = await gzipBytes(rawBytes);
  const payload = gz || rawBytes.slice();
  const isGz = Boolean(gz);
  const rawInts = intSlice.length;

  if (backend === 'opfs' && opfsHandle) {
    const dimBytes = new TextEncoder().encode(dim);
    const frameLen = 16 + dimBytes.byteLength + payload.byteLength;
    const frame = new Uint8Array(frameLen);
    const dv = new DataView(frame.buffer);
    dv.setUint32(0, FRAME_MAGIC, false);
    frame[4] = dimBytes.byteLength & 0xff;
    frame[5] = CAT_TO_ID[cat] ?? 4;
    frame[6] = isGz ? 1 : 0;
    frame[7] = 0;
    dv.setUint32(8, payload.byteLength, true);
    dv.setUint32(12, rawInts, true);
    frame.set(dimBytes, 16);
    frame.set(payload, 16 + dimBytes.byteLength);

    opfsHandle.write(frame, { at: opfsOffset });
    opfsOffset += frameLen;
    opfsHandle.flush();
    diskSegmentCount++;
    diskBytesWritten = opfsOffset;
    return;
  }

  if (backend === 'idb') {
    const db = await openIdb();
    if (db) {
      await new Promise((resolve) => {
        try {
          const tx = db.transaction('segments', 'readwrite');
          tx.objectStore('segments').add({ dim, cat, gz: isGz, rawInts, bytes: payload });
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
      diskSegmentCount++;
      diskBytesWritten += payload.byteLength;
      return;
    }
  }

  memSegments.push({ dim, cat, gz: isGz, rawInts, bytes: payload });
  diskSegmentCount++;
  diskBytesWritten += payload.byteLength;
};

const stageInts = async (dim, cat, ints) => {
  if (!ints || !ints.length) return;
  const key = dim + '|' + cat;
  let st = staging.get(key);
  if (!st) {
    st = { dim, cat, buf: new Int32Array(Math.max(512, Math.min(SEGMENT_FLUSH_INTS, ints.length))), len: 0 };
    staging.set(key, st);
  }
  if (st.len + ints.length >= SEGMENT_FLUSH_INTS) {
    if (st.len === 0) {
      await writeSegmentRecord(dim, cat, ints);
      return;
    }
    const merged = new Int32Array(st.len + ints.length);
    merged.set(st.buf.subarray(0, st.len), 0);
    merged.set(ints, st.len);
    st.len = 0;
    if (st.buf.length > 2048) st.buf = new Int32Array(512);
    await writeSegmentRecord(dim, cat, merged);
    return;
  }
  if (st.len + ints.length > st.buf.length) {
    let cap = st.buf.length * 2;
    while (cap < st.len + ints.length) cap *= 2;
    const next = new Int32Array(cap);
    next.set(st.buf.subarray(0, st.len));
    st.buf = next;
  }
  st.buf.set(ints, st.len);
  st.len += ints.length;
};

const flushAllStagingToDisk = async () => {
  for (const st of staging.values()) {
    if (st.len > 0) {
      const slice = st.buf.subarray(0, st.len);
      await writeSegmentRecord(st.dim, st.cat, slice);
      st.len = 0;
      if (st.buf.length > 1024) st.buf = new Int32Array(256);
    }
  }
};

const readAllIdbSegments = async () => {
  const db = await openIdb();
  if (!db || !db.objectStoreNames.contains('segments')) return [];
  return new Promise((resolve) => {
    try {
      const req = db.transaction('segments', 'readonly').objectStore('segments').getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
};

const readAllOpfsSegments = () => {
  if (!opfsHandle || opfsOffset <= 0) return [];
  const out = [];
  let pos = 0;
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  const td = new TextDecoder();
  while (pos + 16 <= opfsOffset) {
    const r = opfsHandle.read(hdr, { at: pos });
    if (r < 16 || dv.getUint32(0, false) !== FRAME_MAGIC) break;
    const dimLen = hdr[4];
    const cat = CATS[hdr[5]] || 'builds';
    const gz = (hdr[6] & 1) === 1;
    const byteLen = dv.getUint32(8, true);
    const rawInts = dv.getUint32(12, true);
    if (pos + 16 + dimLen + byteLen > opfsOffset) break;

    const dimBuf = new Uint8Array(dimLen);
    opfsHandle.read(dimBuf, { at: pos + 16 });
    const dim = td.decode(dimBuf);

    const bytes = new Uint8Array(byteLen);
    opfsHandle.read(bytes, { at: pos + 16 + dimLen });
    out.push({ dim, cat, gz, rawInts, bytes });
    pos += 16 + dimLen + byteLen;
  }
  return out;
};

const encodeBlockDeltaStream = (colView) => {
  const recCount = colView.length >> 2;
  if (recCount === 0) return [];
  // Deduplicate exact (x, y, z) within category during off-thread export sort so unload-evicted chunks never duplicate!
  const order = new Int32Array(recCount);
  for (let i = 0; i < recCount; i++) order[i] = i;
  order.sort((a, b) => {
    const ia = a << 2, ib = b << 2;
    return (colView[ia] - colView[ib]) || (colView[ia + 2] - colView[ib + 2]) || (colView[ia + 1] - colView[ib + 1]);
  });

  const out = [];
  let px = 0, pz = 0;
  let lastX = 0x7fffffff, lastY = 0x7fffffff, lastZ = 0x7fffffff;
  for (let k = 0; k < recCount; k++) {
    const base = order[k] << 2;
    const x = colView[base];
    const y = colView[base + 1];
    const z = colView[base + 2];
    const pid = colView[base + 3];
    if (x === lastX && y === lastY && z === lastZ) continue;
    lastX = x; lastY = y; lastZ = z;
    out.push(x - px, y, z - pz, pid);
    px = x;
    pz = z;
  }
  return out;
};

const buildExportJsonBytes = async ({ metaFields, palette, chunkRunsByDim, gzipWrap }) => {
  await initBackend();
  await flushAllStagingToDisk();

  // Gather segments from OPFS + IDB (in case of mid-session fallback or v6 migration) + memSegments
  const allSegs = [];
  if (opfsHandle && opfsOffset > 0) {
    const opfsSegs = readAllOpfsSegments();
    for (let i = 0; i < opfsSegs.length; i++) allSegs.push(opfsSegs[i]);
  }
  const idbSegs = await readAllIdbSegments();
  for (let i = 0; i < idbSegs.length; i++) allSegs.push(idbSegs[i]);
  for (let i = 0; i < memSegments.length; i++) allSegs.push(memSegments[i]);

  // Count ints per (dim, cat) so we allocate exact Int32Arrays once
  const totalsByDimCat = new Map();
  const decodedSegs = [];
  for (let i = 0; i < allSegs.length; i++) {
    const seg = allSegs[i];
    let rawU8 = seg.bytes;
    if (seg.gz) {
      rawU8 = await gunzipBytes(seg.bytes);
      if (!rawU8) continue;
    }
    const i32 = new Int32Array(rawU8.buffer, rawU8.byteOffset, rawU8.byteLength >> 2);
    const key = seg.dim + '|' + seg.cat;
    totalsByDimCat.set(key, (totalsByDimCat.get(key) || 0) + i32.length);
    decodedSegs.push({ dim: seg.dim, cat: seg.cat, i32 });
  }

  const mergedCols = new Map();
  const offsets = new Map();
  for (const [key, totalLen] of totalsByDimCat.entries()) {
    mergedCols.set(key, new Int32Array(totalLen));
    offsets.set(key, 0);
  }
  for (let i = 0; i < decodedSegs.length; i++) {
    const { dim, cat, i32 } = decodedSegs[i];
    const key = dim + '|' + cat;
    const dst = mergedCols.get(key);
    const off = offsets.get(key);
    dst.set(i32, off);
    offsets.set(key, off + i32.length);
  }
  decodedSegs.length = 0;

  const dimSet = new Set(Object.keys(chunkRunsByDim || {}));
  for (const key of mergedCols.keys()) dimSet.add(key.split('|')[0]);

  const packedDims = {};
  for (const dim of dimSet) {
    const chunkRuns = (chunkRunsByDim && chunkRunsByDim[dim]) || [];
    const getCol = (cat) => mergedCols.get(dim + '|' + cat) || new Int32Array(0);
    const storage = encodeBlockDeltaStream(getCol('storage'));
    const beds = encodeBlockDeltaStream(getCol('beds'));
    const portals = encodeBlockDeltaStream(getCol('portals'));
    const maps = encodeBlockDeltaStream(getCol('maps'));
    const builds = encodeBlockDeltaStream(getCol('builds'));
    if (chunkRuns.length || storage.length || beds.length || portals.length || maps.length || builds.length) {
      packedDims[dim] = { chunkRuns, storage, beds, portals, maps, builds };
    }
  }
  mergedCols.clear();

  let payloadObj = {
    schema: SCHEMA_V8,
    client: 'OtterClient WorldScanner',
    ...metaFields,
    palette,
    packedDims,
  };

  if (gzipWrap && canGzip()) {
    const innerStr = JSON.stringify({ palette, packedDims });
    if (innerStr.length >= 32768) {
      const gz = await gzipBytes(new TextEncoder().encode(innerStr));
      if (gz) {
        const { palette: _p, packedDims: _d, ...rest } = payloadObj;
        payloadObj = {
          ...rest,
          encoding: 'gzip-base64',
          gzipPacked: u8ToBase64(gz),
        };
      }
    }
  }

  return new TextEncoder().encode(JSON.stringify(payloadObj));
};

const wipeAllColdData = async () => {
  staging.clear();
  memSegments.length = 0;
  diskSegmentCount = 0;
  diskBytesWritten = 0;
  await initBackend();
  if (opfsHandle) {
    try {
      opfsHandle.truncate(0);
      opfsHandle.flush();
      opfsOffset = 0;
    } catch { /* ignore */ }
  }
  const db = await openIdb();
  if (db && db.objectStoreNames.contains('segments')) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction('segments', 'readwrite');
        tx.objectStore('segments').clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }
};

// Serialized async message queue inside Worker so appends, flushes, exports, and wipes never race
let queue = Promise.resolve();

self.onmessage = (ev) => {
  const msg = ev.data || {};
  const { id, op } = msg;
  queue = queue.then(async () => {
    try {
      if (op === 'init') {
        const b = await initBackend();
        self.postMessage({ id, ok: true, backend: b, diskSegmentCount, diskBytesWritten });
      } else if (op === 'append') {
        const batches = msg.batches || [];
        for (let i = 0; i < batches.length; i++) {
          const b = batches[i];
          const ints = b.ints instanceof Int32Array ? b.ints : new Int32Array(b.ints);
          await stageInts(b.dim, b.cat, ints);
        }
        if (msg.flushDisk) {
          await flushAllStagingToDisk();
        }
        self.postMessage({ id, ok: true, backend, diskSegmentCount, diskBytesWritten });
      } else if (op === 'flush') {
        await initBackend();
        await flushAllStagingToDisk();
        self.postMessage({ id, ok: true, backend, diskSegmentCount, diskBytesWritten });
      } else if (op === 'stats') {
        await initBackend();
        let stagedInts = 0;
        for (const st of staging.values()) stagedInts += st.len;
        self.postMessage({ id, ok: true, backend, diskSegmentCount, diskBytesWritten, stagedInts });
      } else if (op === 'export') {
        const jsonBytes = await buildExportJsonBytes(msg);
        self.postMessage({ id, ok: true, jsonBytes }, [jsonBytes.buffer]);
      } else if (op === 'wipe') {
        await wipeAllColdData();
        self.postMessage({ id, ok: true, backend, diskSegmentCount: 0, diskBytesWritten: 0 });
      } else {
        self.postMessage({ id, ok: false, error: 'Unknown op: ' + op });
      }
    } catch (err) {
      self.postMessage({ id, ok: false, error: String(err && err.message || err) });
    }
  });
};
`

export class StorageWorkerClient {
  constructor() {
    this.worker = null
    this.workerUrl = null
    this.reqSeq = 0
    this.pending = new Map()
    this.backend = 'none'
    this.diskSegmentCount = 0
    this.diskBytesWritten = 0
    this.failed = false
  }

  canSpawn() {
    return (
      !this.failed &&
      typeof globalThis.Worker === 'function' &&
      typeof Blob === 'function' &&
      typeof URL?.createObjectURL === 'function'
    )
  }

  ensureStarted() {
    if (this.worker) return true
    if (!this.canSpawn()) return false
    try {
      this.workerUrl = URL.createObjectURL(new Blob([STORAGE_WORKER_SOURCE], { type: 'application/javascript' }))
      this.worker = new globalThis.Worker(this.workerUrl)
      this.worker.onmessage = (ev) => {
        const data = ev.data || {}
        if (typeof data.backend === 'string') this.backend = data.backend
        if (typeof data.diskSegmentCount === 'number') this.diskSegmentCount = data.diskSegmentCount
        if (typeof data.diskBytesWritten === 'number') this.diskBytesWritten = data.diskBytesWritten
        const waiter = this.pending.get(data.id)
        if (waiter) {
          this.pending.delete(data.id)
          if (data.ok) waiter.resolve(data)
          else waiter.reject(new Error(data.error || 'Storage worker error'))
        }
      }
      this.worker.onerror = (err) => {
        for (const w of this.pending.values()) w.reject(err || new Error('Worker crashed'))
        this.pending.clear()
      }
      this.call('init').catch(() => {})
      return true
    } catch {
      this.failed = true
      this.terminate()
      return false
    }
  }

  call(op, payload = {}, transfer = []) {
    if (!this.ensureStarted()) {
      return Promise.reject(new Error('StorageWorker unavailable'))
    }
    const id = ++this.reqSeq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.worker.postMessage({ id, op, ...payload }, transfer)
      } catch (err) {
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  async appendBatches(batches, transferables = [], flushDisk = false) {
    if (!batches || !batches.length) return false
    await this.call('append', { batches, flushDisk }, transferables)
    return true
  }

  async flushToDisk() {
    if (!this.worker && !this.canSpawn()) return false
    await this.call('flush')
    return true
  }

  async getStats() {
    if (!this.worker && !this.canSpawn()) {
      return { backend: 'none', diskSegmentCount: 0, diskBytesWritten: 0, stagedInts: 0 }
    }
    return this.call('stats')
  }

  async buildExportBytes({ metaFields, palette, chunkRunsByDim, gzipWrap }) {
    const res = await this.call('export', { metaFields, palette, chunkRunsByDim, gzipWrap })
    return res.jsonBytes
  }

  async wipe() {
    if (!this.worker && !this.canSpawn()) return false
    await this.call('wipe')
    return true
  }

  terminate() {
    if (this.worker) {
      try { this.worker.terminate() } catch { /* ignore */ }
      this.worker = null
    }
    if (this.workerUrl) {
      try { URL.revokeObjectURL(this.workerUrl) } catch { /* ignore */ }
      this.workerUrl = null
    }
    for (const w of this.pending.values()) w.reject(new Error('Worker terminated'))
    this.pending.clear()
  }
}
