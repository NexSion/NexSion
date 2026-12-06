/**
 * Runs synchronously in <head> (NOT deferred) so the very first paint of a new tab already shows
 * the last wallpaper frame and the right light/dark theme, instead of flashing the default look
 * until storage has loaded. Everything it reads was written by WallpaperManager.bootCacheSet().
 * The poster style is removed again by app.js as soon as the real wallpaper is showing.
 */
(function() {
  try {
    var raw = localStorage.getItem("nexsion_boot_v1");
    if (!raw) return;
    var b = JSON.parse(raw);
    if (!b || typeof b !== "object") return;
    if (b.theme === "light" || b.theme === "dark") document.documentElement.dataset.theme = b.theme;
    if (typeof b.poster === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(b.poster)) {
      var st = document.createElement("style");
      st.id = "nexsionBootPoster";
      st.textContent = '#bgCanvas{background-image:url("' + b.poster +
        '");background-size:cover;background-position:center}';
      document.head.appendChild(st);
    }
  } catch (e) { /* no instant paint — the normal startup still works */ }
})();
