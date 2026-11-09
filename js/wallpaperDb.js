const WP_DB_NAME = "nexsion_wallpaper_db",
  WP_STORE = "wallpapers",
  WP_KEY = "current",
  WP_GALLERY_STORE = "galleryWallpapers";

function openWpDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(WP_DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(WP_STORE)) db.createObjectStore(WP_STORE);
      if (!db.objectStoreNames.contains(WP_GALLERY_STORE)) db.createObjectStore(WP_GALLERY_STORE);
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
  getGalleryBlob: id => wpRun(WP_GALLERY_STORE, "readonly", s => s.get(id)).then(r => r || null)
};
self.WallpaperDB = WallpaperDB;
