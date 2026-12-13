/*! coi-serviceworker - Guido Zuidhof, licensed under MIT (modified) */
/* Service Worker: adds COOP/COEP headers + rewrites absolute paths for GitHub Pages subdir hosting. */
/* v4 — cache-first for heavy immutable assets (WASM, blobs, pipeline DB), network-first for pages,
   and game-data archives bypass the worker entirely so multi-GB downloads aren't piped through it. */

// Bump when any cached asset (WASM/JS/blobs) changes, so clients drop the old copies.
const CACHE = "mkw-static-v5";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(
  (async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })()
));

// The WASM binary hardcodes absolute fetch paths like /blobs/*, /play/*, etc.
// On GitHub Pages the site lives at /mkw-web/, so rewrite those to the correct subdir.
const BASE = new URL("./", self.registration.scope).pathname;
const REWRITE_PREFIXES = ["/blobs/", "/play/", "/game/"];

function rewriteUrl(url) {
  const u = new URL(url);
  if (u.origin !== self.location.origin) return url;
  for (const prefix of REWRITE_PREFIXES) {
    if (u.pathname.startsWith(prefix) && !u.pathname.startsWith(BASE)) {
      u.pathname = BASE + u.pathname.slice(1);
      return u.href;
    }
  }
  return url;
}

function withIsolationHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Engine files (JS must match its WASM) and data blobs: cache-first, invalidated only by bumping CACHE.
const isHeavyAsset = (path) => /\.(wasm|bin|db|pem)$/.test(path) || path.includes("/blobs/") || path.includes("/play/");

self.addEventListener("fetch", (e) => {
  const req0 = e.request;
  if (req0.cache === "only-if-cached" && req0.mode !== "same-origin") return;
  const reqUrl = new URL(req0.url);
  // Cross-origin requests pass through untouched.
  if (reqUrl.origin !== self.location.origin) return;
  // Game-data archives (hundreds of MB, ranged) go straight to the network: no SW copy, no cache.
  if (reqUrl.pathname.includes("/gamedata/")) return;

  const rewritten = rewriteUrl(req0.url);
  const req = rewritten !== req0.url ? new Request(rewritten, req0) : req0;
  const path = new URL(req.url).pathname;
  const cacheable = req.method === "GET" && !req.headers.has("range") && !path.startsWith(BASE + "game/");
  const networkFirst = req.mode === "navigate" || path.endsWith(".html") || path.endsWith("/") || path.endsWith(".index.json");

  const fromNetwork = async (cache) => {
    const response = await fetch(req);
    if (response.status === 0) return response;
    const wrapped = withIsolationHeaders(response);
    if (cache && response.ok) cache.put(req, wrapped.clone()).catch(() => {});
    return wrapped;
  };

  const respond = async () => {
    if (!cacheable) return fromNetwork(null);
    const cache = await caches.open(CACHE);
    if (networkFirst) {
      try { return await fromNetwork(cache); }
      catch (err) { const hit = await cache.match(req); if (hit) return hit; throw err; }
    }
    const hit = await cache.match(req);
    if (hit) {
      // Small scripts: serve instantly, refresh in the background. Heavy assets: versioned by CACHE.
      if (!isHeavyAsset(path)) e.waitUntil(fromNetwork(cache).catch(() => {}));
      return hit;
    }
    return fromNetwork(cache);
  };

  e.respondWith(respond());
});
