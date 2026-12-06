const WP_DB_NAME = "nexsion_wallpaper_db",
  WP_STORE = "wallpapers",
  WP_KEY = "current",
  WP_GALLERY_STORE = "galleryWallpapers",
  // Wallpapers downloaded from a user-supplied link. One record per link, keyed by a
  // hash of the URL: { blob, poster, mime, size, width, height, duration, optimized,
  // optimizeTried, sourceUrl, savedAt, lastUsed }. Only the *link* is synced to the
  // cloud — this store is the per-device cache that gets rebuilt from it.
  WP_CUSTOM_STORE = "customWallpapers",
  WP_CUSTOM_KEEP = 3; // cached custom videos kept per device (least-recently-used pruned)

function openWpDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(WP_DB_NAME, 3);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(WP_STORE)) db.createObjectStore(WP_STORE);
      if (!db.objectStoreNames.contains(WP_GALLERY_STORE)) db.createObjectStore(WP_GALLERY_STORE);
      if (!db.objectStoreNames.contains(WP_CUSTOM_STORE)) db.createObjectStore(WP_CUSTOM_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close(); // never block a future upgrade
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Wallpaper database is busy — close other NexSion tabs"));
  });
}

// Runs one operation and ALWAYS closes the connection afterwards (they used to
// pile up, one per call) and always settles (an aborted transaction used to hang).
async function wpRun(storeName, mode, op) {
  const db = await openWpDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      let result;
      const req = op(tx.objectStore(storeName));
      if (req) req.onsuccess = () => {
        result = req.result;
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Wallpaper transaction aborted"));
    });
  } finally {
    db.close();
  }
}
const WallpaperDB = {
  saveBlob: blob => wpRun(WP_STORE, "readwrite", s => s.put(blob, WP_KEY)).then(() => undefined),
  getBlob: () => wpRun(WP_STORE, "readonly", s => s.get(WP_KEY)).then(r => r || null),
  clearBlob: () => wpRun(WP_STORE, "readwrite", s => s.delete(WP_KEY)).then(() => undefined),
  saveGalleryBlob: (id, blob) => wpRun(WP_GALLERY_STORE, "readwrite", s => s.put(blob, id)).then(
    () => undefined),
  getGalleryBlob: id => wpRun(WP_GALLERY_STORE, "readonly", s => s.get(id)).then(r => r || null),

  // ---- custom (user-link) wallpapers ----
  getCustom: key => wpRun(WP_CUSTOM_STORE, "readonly", s => s.get(key)).then(r => r || null),
  deleteCustom: key => wpRun(WP_CUSTOM_STORE, "readwrite", s => s.delete(key)).then(() => undefined),
  // Writes the record, then drops the least-recently-used extras so a few big videos can
  // never quietly eat the disk. The record being saved is never the one pruned.
  async saveCustom(key, record) {
    await wpRun(WP_CUSTOM_STORE, "readwrite", s => s.put(record, key));
    try {
      await WallpaperDB.pruneCustom(key);
    } catch (e) {
      console.warn("[NexSion] Couldn't prune old custom wallpapers:", e);
    }
  },
  async pruneCustom(keepKey) {
    const db = await openWpDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(WP_CUSTOM_STORE, "readwrite"),
          store = tx.objectStore(WP_CUSTOM_STORE),
          rows = [];
        const cur = store.openCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (c) {
            rows.push({
              key: c.key,
              lastUsed: (c.value && (c.value.lastUsed || c.value.savedAt)) || 0
            });
            c.continue();
            return;
          }
          rows.filter(r => r.key !== keepKey).sort((a, b) => b.lastUsed - a.lastUsed)
            .slice(WP_CUSTOM_KEEP - 1).forEach(r => store.delete(r.key));
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("Prune aborted"));
      });
    } finally {
      db.close();
    }
  }
};
self.WallpaperDB = WallpaperDB;
