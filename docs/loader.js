// Game-data bootstrap. If the disc isn't fully in OPFS yet, starts dl-worker.js, which reports
// 'ready' as soon as the game can boot and keeps downloading in the background while you play.

// Game files replaced by our own edited copies, served from patches/<path>. Each one is exactly the
// size of the original, so the streaming download and the archive index stay valid. Bump the
// version whenever the list or a file changes, so finished installs pick it up.
//   files/Scene/UI/Title_U.szs: the title screen says "Press the X Button" (X is the A button).
export const GAME_PATCHES = { version: 'x-prompt-1', files: ['files/Scene/UI/Title_U.szs'] };

async function loadPatches(base) {
  const out = [];
  await Promise.all(GAME_PATCHES.files.map(async (path) => {
    try {
      const r = await fetch(new URL('patches/' + path, base));
      if (r.ok) out.push([path, new Uint8Array(await r.arrayBuffer())]);
    } catch {}
  }));
  return out;
}

// For installs that finished downloading before a patch existed: write the patched files once.
export async function applyGamePatches() {
  try {
    const dvd = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('WiiCompiled')).getDirectoryHandle('dvd');
    let have = '';
    try { have = await (await (await dvd.getFileHandle('.patches')).getFile()).text(); } catch {}
    if (have === GAME_PATCHES.version) return;
    for (const [path, bytes] of await loadPatches(new URL('./', location.href))) {
      const parts = path.split('/');
      const name = parts.pop();
      let dir = dvd;
      for (const p of parts) dir = await dir.getDirectoryHandle(p);
      const fh = await dir.getFileHandle(name);
      if ((await fh.getFile()).size !== bytes.length) continue; // not the disc this patch was made for
      const w = await fh.createWritable();
      await w.write(bytes);
      await w.close();
    }
    const w = await (await dvd.getFileHandle('.patches', { create: true })).createWritable();
    await w.write(GAME_PATCHES.version);
    await w.close();
  } catch (err) {
    console.warn('[loader] could not apply game patches:', err);
  }
}

export async function isGameDataReady() {
  try {
    const root = await navigator.storage.getDirectory();
    const wc = await root.getDirectoryHandle('WiiCompiled');
    const dvd = await wc.getDirectoryHandle('dvd');
    await dvd.getFileHandle('.complete');
    return true;
  } catch {
    return false;
  }
}

// handlers: { onStatus(text), onProgress(loaded, total, phase), onWaiting(n, path), onDone(), onError(err) }
// Resolves when the game can start; the worker keeps running until everything is downloaded.
export function startGameData(handlers, { cutscenes = false } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('dl-worker.js?v=3', import.meta.url));
    let ready = false;
    const fail = (err) => { worker.terminate(); handlers.onError?.(err); if (!ready) reject(err); };
    worker.onmessage = ({ data: d }) => {
      if (d.type === 'status') handlers.onStatus?.(d.text);
      else if (d.type === 'progress') handlers.onProgress?.(d.loaded, d.total, d.phase);
      else if (d.type === 'waiting') handlers.onWaiting?.(d.n, d.path);
      else if (d.type === 'ready') { ready = true; resolve(); }
      else if (d.type === 'done') { worker.terminate(); handlers.onDone?.(); }
      else if (d.type === 'error') fail(new Error(d.message));
    };
    worker.onerror = (e) => fail(new Error(e.message || 'download worker failed'));
    worker.postMessage({ type: 'start', base: new URL('./', location.href).href, cutscenes, patches: GAME_PATCHES });
  });
}
