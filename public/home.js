// The home page's one script. A sign-in can finish in another tab (an installed app hands Google's pages to the
// phone's browser); when this window comes back, ask once whether it did and load the app if so. No data is kept.
(function () {
  var busy = false;
  function check(e) {
    if (busy || document.visibilityState === "hidden" || (e && e.type === "pageshow" && !e.persisted)) return;
    busy = true;
    fetch("/api/session", { credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j && j.connected) location.reload(); })
      .catch(function () {})
      .then(function () { busy = false; });
  }
  document.addEventListener("visibilitychange", check);
  window.addEventListener("focus", check);
  window.addEventListener("pageshow", check);
})();
