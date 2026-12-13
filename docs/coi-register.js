/* Registers the COI service worker; include on every page that needs SharedArrayBuffer. */
(function () {
  if (window.crossOriginIsolated) return;
  if (!window.isSecureContext) { console.warn("COI: not a secure context"); return; }
  if (!navigator.serviceWorker) { console.warn("COI: no serviceWorker support"); return; }

  const reloaded = sessionStorage.getItem("coiReloadedBySelf");
  sessionStorage.removeItem("coiReloadedBySelf");
  const reloadOnce = () => {
    if (reloaded) return; // avoid loops if isolation still fails after one reload
    sessionStorage.setItem("coiReloadedBySelf", "1");
    location.reload();
  };

  // The worker claims open pages on activation, so this fires on the very first visit.
  navigator.serviceWorker.addEventListener("controllerchange", reloadOnce);
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(
    () => { if (navigator.serviceWorker.controller) reloadOnce(); },
    (err) => console.error("COI SW registration failed:", err)
  );
})();
