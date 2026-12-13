// Game-data worker: lets the game start before its data has finished downloading.
//
// Stream mode (default, needs <archive>.index.json + HTTP Range support):
//   1. Create every game file in OPFS at its final size (empty), so the engine's disc index is complete.
//   2. Report 'ready': the page boots the game right away.
//   3. The engine (patched by web/patch-streaming.mjs) asks for each byte range before reading it;
//      ranges that aren't on disk yet are fetched immediately, ahead of everything else.
//   4. Meanwhile the rest of the archive downloads in the background, 512 KB blocks at a time.
//   Progress lives in WiiCompiled/.mkw-stream, so a reload resumes where it left off.
// Classic mode (fallback): stream the whole tar, extract it, then report 'ready'.
//
// In:  { type: 'start', base, cutscenes, patches: { version, files } }  (see GAME_PATCHES in loader.js)
// Out: { type: 'status', text } | { type: 'progress', loaded, total, phase } | { type: 'ready' }
//      { type: 'waiting', n } | { type: 'done' } | { type: 'error', message }

const CORE = { name: 'game-data-core.tar', size: 856590848 };
const VIDEO = { name: 'game-data-video.tar', size: 1828199936 };
const BLOCK = 512 * 1024;
const RUN = 16;              // blocks per background request (8 MB)
const BG_PARALLEL = 4;       // background requests in flight
const STALL_MS = 15000;      // abort a request that sends nothing for this long
const RETRIES = 6;

const CONFIG_TOML = `[paths]
dvd_root = "/opfs/WiiCompiled/dvd"

[video]
window_width = 854
window_height = 480

[network]
enabled = false
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const td = new TextDecoder();
let lastPost = 0;
const post = (msg, force) => {
  const now = performance.now();
  if (msg.type === 'progress' && !force && now - lastPost < 100) return;
  if (msg.type === 'progress') lastPost = now;
  postMessage(msg);
};

// ── Network ──

// Fetch a byte range, streaming chunks to onData. Retries, and aborts requests that stall.
async function fetchRange(url, start, end, onData) {
  let got = 0;
  for (let attempt = 0; ; attempt++) {
    const ac = new AbortController();
    let timer = setTimeout(() => ac.abort(), STALL_MS);
    try {
      const resp = await fetch(url, { headers: { Range: `bytes=${start + got}-${end}` }, cache: 'no-store', signal: ac.signal });
      if (resp.status !== 206) throw new Error(`HTTP ${resp.status} for range`);
      const reader = resp.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(timer); timer = setTimeout(() => ac.abort(), STALL_MS);
        await onData(value, start + got);
        got += value.length;
      }
      clearTimeout(timer);
      if (start + got !== end + 1) throw new Error('short read');
      return;
    } catch (err) {
      clearTimeout(timer);
      if (attempt >= RETRIES) throw err;
      await sleep(Math.min(8000, 500 * 2 ** attempt));
    }
  }
}

// ── OPFS ──

let root, wc, dvd;
// Patched game files (path -> bytes). They replace the archive's bytes wherever that file is written.
let overrides = new Map(), patchVersion = '';
async function loadOverrides(base, patches) {
  patchVersion = patches?.version || '';
  await Promise.all((patches?.files || []).map(async (p) => {
    try { const r = await fetch(new URL('patches/' + p, base)); if (r.ok) overrides.set(p, new Uint8Array(await r.arrayBuffer())); } catch {}
  }));
}
const markPatched = () => (patchVersion ? writeText(dvd, '.patches', patchVersion) : null);
const dirCache = new Map();
async function dirFor(parts) {
  let dir = dvd, key = '';
  for (const p of parts) {
    key += '/' + p;
    let d = dirCache.get(key);
    if (!d) { d = await dir.getDirectoryHandle(p, { create: true }); dirCache.set(key, d); }
    dir = d;
  }
  return dir;
}
const handleCache = new Map();
async function fileHandle(p) {
  let h = handleCache.get(p);
  if (!h) {
    const parts = p.split('/');
    const name = parts.pop();
    h = await (await dirFor(parts)).getFileHandle(name, { create: true });
    handleCache.set(p, h);
  }
  return h;
}
// Sync access handles are exclusive, so writes to one file are serialized and the handle is
// closed right away (the engine can't read a file while a handle is open).
const fileLocks = new Map();
function withAccess(p, fn) {
  const prev = fileLocks.get(p) || Promise.resolve();
  const next = prev.then(async () => {
    const fh = await fileHandle(p);
    let ah;
    for (let i = 0; ; i++) {
      try { ah = await fh.createSyncAccessHandle(); break; } catch (e) { if (i > 100) throw e; await sleep(20); }
    }
    try { return fn(ah); } finally { ah.close(); }
  });
  fileLocks.set(p, next.catch(() => {}));
  return next;
}
async function writeText(dir, name, text) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await w.write(text);
  await w.close();
}
async function writeConfig() {
  let config = null;
  try { config = await (await (await wc.getFileHandle('Config.toml')).getFile()).text(); } catch {}
  if (config === null) config = CONFIG_TOML;
  else if (!/^dvd_root\s*=\s*"\/opfs/m.test(config)) {
    config = /^#?\s*dvd_root\s*=.*$/m.test(config)
      ? config.replace(/^#?\s*dvd_root\s*=.*$/m, 'dvd_root = "/opfs/WiiCompiled/dvd"')
      : config + '\n[paths]\ndvd_root = "/opfs/WiiCompiled/dvd"\n';
  }
  await writeText(wc, 'Config.toml', config);
}

// ── Stream mode ──

async function streamMode(base, cutscenes) {
  const url = new URL('gamedata/' + CORE.name, base).href;
  post({ type: 'status', text: 'Connecting…' });
  const [index, probe] = await Promise.all([
    fetch(new URL(CORE.name + '.index.json', base).href, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' }).catch(() => null),
  ]);
  const total = parseInt(/\/(\d+)\s*$/.exec(probe?.headers.get('content-range') || '')?.[1], 10);
  try { await probe?.body?.cancel(); } catch {}
  if (!index || probe?.status !== 206 || total !== index.size) return false; // fall back to classic

  const files = index.files.map(([p, off, size]) => ({ p, off, size }));
  const byPath = new Map(files.map((f) => [f.p, f]));
  const nBlocks = Math.ceil(total / BLOCK);
  const done = new Uint8Array(nBlocks);

  // Resume state: [8-byte archive size][1 byte: files created][nBlocks bytes]
  const stateFh = await wc.getFileHandle('.mkw-stream', { create: true });
  const state = await stateFh.createSyncAccessHandle();
  const hdr = new DataView(new ArrayBuffer(9));
  let created = false;
  if (state.getSize() === 9 + nBlocks) {
    state.read(hdr, { at: 0 });
    if (hdr.getFloat64(0) === total) { created = hdr.getUint8(8) === 1; state.read(done, { at: 9 }); }
  }
  hdr.setFloat64(0, total);
  const saveState = () => { hdr.setUint8(8, created ? 1 : 0); state.write(hdr, { at: 0 }); state.write(done, { at: 9 }); state.flush(); };

  if (!created) {
    post({ type: 'status', text: 'Preparing game files…' });
    let i = 0;
    for (const f of files) {
      await withAccess(f.p, (ah) => { if (ah.getSize() !== f.size) ah.truncate(f.size); });
      if (++i % 50 === 0) post({ type: 'progress', loaded: i, total: files.length, phase: 'prepare' });
    }
    await writeConfig();
    created = true;
    saveState();
  }

  // Patched files go in whole up front (same size as the originals, so block tracking is unaffected).
  for (const [p, bytes] of overrides) {
    const f = byPath.get(p);
    if (!f || f.size !== bytes.length) { overrides.delete(p); continue; }
    await withAccess(p, (ah) => { ah.write(bytes, { at: 0 }); ah.flush(); });
  }

  let doneCount = done.reduce((s, b) => s + b, 0);
  const report = (force) => post({ type: 'progress', loaded: Math.min(total, doneCount * BLOCK), total, phase: 'stream' }, force);

  // Files overlapping an archive span, by binary search over the sorted index.
  const firstFileAt = (pos) => { let lo = 0, hi = files.length; while (lo < hi) { const m = (lo + hi) >> 1; if (files[m].off + files[m].size <= pos) lo = m + 1; else hi = m; } return lo; };
  async function writeSpan(pos, bytes) {
    const end = pos + bytes.length;
    const jobs = [];
    for (let i = firstFileAt(pos); i < files.length && files[i].off < end; i++) {
      const f = files[i];
      const s = Math.max(pos, f.off), e = Math.min(end, f.off + f.size);
      if (e <= s) continue;
      const ov = overrides.get(f.p);
      const slice = ov ? ov.subarray(s - f.off, e - f.off) : bytes.subarray(s - pos, e - pos);
      jobs.push(withAccess(f.p, (ah) => ah.write(slice, { at: s - f.off })));
    }
    await Promise.all(jobs);
  }

  // Block fetching: each block has one in-flight promise that resolves once it's on disk.
  const inflight = new Map();
  let priorityPending = 0, bgInFlight = 0, dirty = false;
  function fetchRun(b0, b1) {
    const resolvers = [];
    for (let b = b0; b <= b1; b++) inflight.set(b, new Promise((r) => { resolvers[b - b0] = r; }));
    const start = b0 * BLOCK, end = Math.min(total, (b1 + 1) * BLOCK) - 1;
    let buf = new Uint8Array(BLOCK), fill = 0, blk = b0;
    const flushBlock = async (len) => {
      const b = blk++;
      await writeSpan(b * BLOCK, buf.subarray(0, len));
      done[b] = 1; doneCount++; dirty = true;
      inflight.delete(b); resolvers[b - b0]();
      report();
      buf = new Uint8Array(BLOCK); fill = 0;
    };
    return fetchRange(url, start, end, async (chunk) => {
      let off = 0;
      while (off < chunk.length) {
        const blockLen = Math.min(BLOCK, total - blk * BLOCK);
        const take = Math.min(blockLen - fill, chunk.length - off);
        buf.set(chunk.subarray(off, off + take), fill);
        fill += take; off += take;
        if (fill === blockLen) await flushBlock(blockLen);
      }
    }).catch((err) => {
      // Release unfinished blocks so they can be fetched again.
      for (let b = blk; b <= b1; b++) { inflight.delete(b); resolvers[b - b0](); }
      throw err;
    });
  }

  // On-demand requests from the engine.
  const fileDone = (f) => { for (let b = Math.floor(f.off / BLOCK); b <= Math.floor((f.off + Math.max(f.size, 1) - 1) / BLOCK); b++) if (!done[b]) return false; return true; };
  async function ensureRange(a, z) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const waits = [];
      let runStart = -1;
      const b0 = Math.floor(a / BLOCK), b1 = Math.floor((z - 1) / BLOCK);
      for (let b = b0; b <= b1 + 1; b++) {
        const need = b <= b1 && !done[b] && !inflight.has(b);
        if (need && runStart < 0) runStart = b;
        if (!need && runStart >= 0) { waits.push(fetchRun(runStart, b - 1).catch(() => {})); runStart = -1; }
        if (b <= b1 && inflight.has(b)) waits.push(inflight.get(b));
      }
      if (!waits.length) return;
      await Promise.all(waits);
    }
  }
  const channel = new BroadcastChannel('mkw-stream');
  channel.onmessage = async ({ data: d }) => {
    if (d?.type !== 'need') return;
    const f = byPath.get(d.path);
    if (!f) { channel.postMessage({ type: 'have', id: d.id, fileDone: true }); return; }
    const a = f.off + Math.max(0, Math.min(d.start, f.size)), z = f.off + Math.max(0, Math.min(d.end, f.size));
    if (z > a) {
      let blocked = false;
      for (let b = Math.floor(a / BLOCK); b <= Math.floor((z - 1) / BLOCK); b++) if (!done[b]) { blocked = true; break; }
      if (blocked) {
        priorityPending++; post({ type: 'waiting', n: priorityPending, path: d.path });
        try { await ensureRange(a, z); } finally { priorityPending--; post({ type: 'waiting', n: priorityPending }); }
      }
    }
    channel.postMessage({ type: 'have', id: d.id, fileDone: fileDone(f) });
  };

  post({ type: 'ready' });
  report(true);

  // Background fill. Music streams go last: the engine pulls those on demand as they play.
  const isLow = new Uint8Array(nBlocks);
  for (const f of files) if (f.p.includes('/sound/strm/')) for (let b = Math.floor(f.off / BLOCK); b <= Math.floor((f.off + Math.max(f.size, 1) - 1) / BLOCK); b++) isLow[b] = 1;
  for (const f of files) if (!f.p.includes('/sound/strm/')) for (let b = Math.floor(f.off / BLOCK); b <= Math.floor((f.off + Math.max(f.size, 1) - 1) / BLOCK); b++) isLow[b] = 0;
  const order = [];
  for (let b = 0; b < nBlocks; b++) if (!isLow[b]) order.push(b);
  for (let b = 0; b < nBlocks; b++) if (isLow[b]) order.push(b);

  const saver = setInterval(() => { if (dirty) { dirty = false; saveState(); } }, 1500);
  let cursor = 0, failure = null;
  await new Promise((resolve) => {
    const pump = () => {
      if (failure) return;
      while (bgInFlight < (priorityPending ? 1 : BG_PARALLEL)) {
        while (cursor < order.length && (done[order[cursor]] || inflight.has(order[cursor]))) cursor++;
        if (cursor >= order.length) break;
        const b0 = order[cursor];
        let b1 = b0;
        while (b1 + 1 < nBlocks && b1 - b0 + 1 < RUN && order[cursor + (b1 - b0) + 1] === b1 + 1 && !done[b1 + 1] && !inflight.has(b1 + 1)) b1++;
        cursor += b1 - b0 + 1;
        bgInFlight++;
        fetchRun(b0, b1).then(() => { bgInFlight--; pump(); }, (err) => { bgInFlight--; cursor = 0; failure = failure || err; setTimeout(() => { failure = null; pump(); }, 5000); });
      }
      if (doneCount >= nBlocks && inflight.size === 0) resolve();
      else if (cursor >= order.length && bgInFlight === 0) { cursor = 0; setTimeout(pump, 200); }
    };
    pump();
  });
  clearInterval(saver);
  await Promise.all(fileLocks.values());
  state.close();

  await markPatched();
  await writeText(dvd, '.complete', 'done');
  await wc.removeEntry('.mkw-stream');
  channel.postMessage({ type: 'all' });
  report(true);
  if (cutscenes) await classicExtract(base, [VIDEO]);
  return true;
}

// ── Classic mode: stream the tar front to back and extract it ──

async function classicExtract(base, archives) {
  const total = archives.reduce((s, a) => s + a.size, 0);
  let loaded = 0;
  for (const a of archives) {
    const url = new URL('gamedata/' + a.name, base).href;
    const chunks = [];
    let have = 0, wake = null, finished = false, failed = null;
    // Producer: parallel ordered ranges (bounded read-ahead).
    (async () => {
      const queue = [];
      let next = 0;
      const launch = () => {
        while (queue.length < 6 && next < a.size) {
          const s = next, e = Math.min(a.size, s + 8 * 1048576) - 1; next = e + 1;
          const out = new Uint8Array(e - s + 1);
          queue.push(fetchRange(url, s, e, (c, at) => { out.set(c, at - s); loaded += c.length; post({ type: 'progress', loaded, total, phase: 'classic' }); }).then(() => out));
        }
      };
      launch();
      while (queue.length) { const c = await queue.shift(); launch(); chunks.push(c); have += c.length; wake?.(); }
      finished = true; wake?.();
    })().catch((e) => { failed = e; wake?.(); });

    const need = async (n) => { while (have < n && !finished && !failed) await new Promise((r) => { wake = r; }); if (failed) throw failed; };
    const take = async (n) => {
      await need(n); if (have < n) return null;
      const out = new Uint8Array(n); let w = 0;
      while (w < n) { const c = chunks[0]; const k = Math.min(c.length, n - w); out.set(c.subarray(0, k), w); w += k; if (k === c.length) chunks.shift(); else chunks[0] = c.subarray(k); }
      have -= n; return out;
    };
    let longName = null;
    for (;;) {
      const h = await take(512);
      if (!h || h.every((b) => b === 0)) break;
      const str = (s, e) => td.decode(h.subarray(s, e)).replace(/\0.*$/s, '');
      const size = parseInt(str(124, 136).trim(), 8) || 0, type = h[156], padded = Math.ceil(size / 512) * 512;
      const prefix = str(345, 500);
      let name = prefix ? prefix + '/' + str(0, 100) : str(0, 100);
      const body = padded ? await take(padded) : null;
      if (type === 0x4c) { longName = td.decode(body.subarray(0, size)).replace(/\0.*$/s, ''); continue; }
      if (!(type === 0 || type === 0x30) || !size) { longName = null; continue; }
      name = (longName || name).replace(/^\.\//, ''); longName = null;
      const data = overrides.get(name) || body.subarray(0, size);
      await withAccess(name, (ah) => { ah.truncate(0); ah.write(data, { at: 0 }); ah.flush(); });
    }
  }
}

self.onmessage = async (e) => {
  if (e.data?.type !== 'start') return;
  const { base, cutscenes, patches } = e.data;
  try {
    if (navigator.storage.persist) { try { await navigator.storage.persist(); } catch {} }
    root = await navigator.storage.getDirectory();
    wc = await root.getDirectoryHandle('WiiCompiled', { create: true });
    dvd = await wc.getDirectoryHandle('dvd', { create: true });
    await loadOverrides(base, patches);

    if (!(await streamMode(base, cutscenes))) {
      post({ type: 'status', text: 'Downloading game data…' });
      await classicExtract(base, cutscenes ? [CORE, VIDEO] : [CORE]);
      await writeConfig();
      await markPatched();
      await writeText(dvd, '.complete', 'done');
      post({ type: 'ready' });
    }
    post({ type: 'done' });
  } catch (err) {
    post({ type: 'error', message: String(err?.message || err) });
  }
};
