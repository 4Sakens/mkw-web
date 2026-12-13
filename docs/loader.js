// Game-data bootstrap. If the disc isn't fully in OPFS yet, starts dl-worker.js, which reports
// 'ready' as soon as the game can boot and keeps downloading in the background while you play.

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
    const worker = new Worker(new URL('dl-worker.js', import.meta.url));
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
    worker.postMessage({ type: 'start', base: new URL('./', location.href).href, cutscenes });
  });
}
