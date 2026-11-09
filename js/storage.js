/* NexSion storage layer
 * -----------------------------------------------------------------------
 * Layout
 *   chrome.storage.sync   sp:<id> pages, sb:<id> boards, si:<id> items,
 *                         sync_settings (settings that follow the account)
 *   chrome.storage.local  ovf_<key>        records that didn't fit in sync
 *                         local_settings   device-only settings (+ overflow)
 *                         lb_trash         "Recently Deleted" (batched)
 *                         lb_pending_removals  keys whose sync delete failed
 *
 * v3.9.0 hardening (see README for the full list)
 *   - bucket cache can no longer be re-filled with stale data by a read that
 *     was already in flight when a write happened (generation counter)
 *   - a failed first read no longer poisons the cache forever
 *   - deletes are batched into ONE storage call and can't silently fail
 *     (failed removals are remembered and retried, and hidden meanwhile)
 *   - bulk writes are batched (1 sync write per ~40 records instead of 1 each)
 *   - trash/undo is serialised, so bulk delete + Undo no longer loses items
 *   - moveItem always persists the moved item
 *   - settings no longer get "stuck" on a stale device-local copy
 *   - backup import is validated, whitelisted and snapshotted first
 * -----------------------------------------------------------------------
 */

const uid = () => {
  try {
    const a = new Uint8Array(6);
    crypto.getRandomValues(a);
    return Array.from(a, b => b.toString(36).padStart(2, "0")).join("").slice(0, 8) +
      Date.now().toString(36).slice(-4);
  } catch {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }
};

const SYNCED_SETTINGS_KEYS = [
  "theme", "accentColor", "accentColorSecondary", "textColor", "mutedTextColor",
  "accentHueDeg", "accentMood", "openInNewTab", "wallpaperType", "wallpaperPreset",
  "wallpaperCloudUrl", "wallpaperGalleryId", "wallpaperYoutubeId", "quickSaveBoardId",
  "widgets", "widgetNotepad", "widgetLayout", "wallpaperCatalog"
];
const LOCAL_SETTINGS_KEYS = ["performanceMode", "privacyMode", "wallpaperLocal", "autoUpdate"];

const SETTINGS_DEFAULTS = {
  theme: "dark",
  accentColor: "#3b9eff",
  accentColorSecondary: "",
  textColor: "",
  mutedTextColor: "",
  accentHueDeg: null,
  accentMood: "",
  openInNewTab: false,
  wallpaperType: "preset",
  wallpaperPreset: "blue",
  wallpaperCloudUrl: "",
  wallpaperGalleryId: "",
  wallpaperYoutubeId: "",
  quickSaveBoardId: "board-quick",
  performanceMode: false,
  privacyMode: false,
  wallpaperLocal: false,
  autoUpdate: false,
  widgets: {
    clock: false,
    weather: false,
    quote: false,
    notepad: false
  },
  widgetNotepad: "",
  widgetLayout: {},
  // Admin-published wallpaper catalog (admin preview / publish state). Null →
  // the app uses the CDN catalog (wallpapers.json) or the built-in list.
  wallpaperCatalog: null
};

const RECORD_PREFIXES = ["sp:", "sb:", "si:"];
const PENDING_REMOVALS_KEY = "lb_pending_removals";
const TRASH_LIMIT = 100;
const WRITE_CHUNK = 40;

function isRecordKey(key) {
  return typeof key === "string" && RECORD_PREFIXES.some(p => key.startsWith(p));
}

/** Only plain web-ish URLs (or "" for checklist rows) are ever stored/opened. */
function isStorableUrl(u) {
  if (u === "" || u == null) return true;
  if (typeof u !== "string" || u.length > 4096) return false;
  try {
    return ["http:", "https:", "ftp:", "file:"].includes(new URL(u).protocol);
  } catch {
    return false;
  }
}

function nextOrder(list) {
  return list.reduce((m, x) => Math.max(m, Number.isFinite(x.order) ? x.order : -1), -1) + 1;
}

const byOrder = (a, b) => (a.order || 0) - (b.order || 0);

/* ---------------- tiny async mutex ---------------- */
function makeLock() {
  let chain = Promise.resolve();
  return fn => {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  };
}
const withTrashLock = makeLock();
const withPendingLock = makeLock();

/* ---------------- in-memory bucket cache ---------------- */
let _bucketCache = null; // resolved merged bucket
let _bucketPromise = null; // in-flight fetch (dedupes concurrent callers)
let _bucketGen = 0; // bumped on every invalidation

function invalidateBucketCache() {
  _bucketGen++;
  _bucketCache = null;
  _bucketPromise = null;
}

// Bust the cache if another context (background worker, popup, another
// open tab, or an incoming cloud-sync pull) writes to storage directly.
if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener(() => invalidateBucketCache());
}

async function migrateWallpaperBlobIfNeeded() {
  const {
    local_settings: e
  } = await chrome.storage.local.get("local_settings");
  const dataUrl = e?.wallpaperDataUrl;
  if (!dataUrl) return;
  // The IndexedDB helper isn't available in every context. Never destroy the
  // user's wallpaper just because we can't migrate it *right now*.
  if (!self.WallpaperDB) return;
  try {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    await self.WallpaperDB.saveBlob(blob);
    const {
      wallpaperDataUrl,
      ...rest
    } = e;
    await chrome.storage.local.set({
      local_settings: {
        ...rest,
        wallpaperLocal: true
      }
    });
    console.log("[NexSion] Migrated wallpaper to IndexedDB.");
  } catch (err) {
    // Leave the data URL in place so a later run can retry — never drop it.
    console.warn("[NexSion] Wallpaper migration failed, will retry later:", err);
  }
}

async function getMergedBucket() {
  if (_bucketCache) return _bucketCache;
  if (_bucketPromise) return _bucketPromise;
  const gen = _bucketGen;
  const p = (async () => {
    const [syncData, localData] = await Promise.all([
      chrome.storage.sync.get(null),
      chrome.storage.local.get(null)
    ]);
    const pending = new Set(localData[PENDING_REMOVALS_KEY] || []);
    const merged = {};
    for (const key of Object.keys(syncData)) {
      if (!pending.has(key)) merged[key] = syncData[key];
    }
    for (const key of Object.keys(localData)) {
      if (!key.startsWith("ovf_")) continue;
      const bare = key.slice(4);
      if (!pending.has(bare)) merged[bare] = localData[key];
    }
    // Only cache if nothing was written while we were reading.
    if (gen === _bucketGen) _bucketCache = merged;
    return merged;
  })();
  _bucketPromise = p;
  p.catch(() => {
    if (_bucketPromise === p) _bucketPromise = null;
  });
  return p;
}

async function readRecord(key) {
  // Cheap path: served from the in-memory bucket cache when warm.
  if (_bucketCache) return _bucketCache[key];
  const {
    [PENDING_REMOVALS_KEY]: pending
  } = await chrome.storage.local.get(PENDING_REMOVALS_KEY);
  if (pending && pending.includes(key)) return undefined;
  const synced = await chrome.storage.sync.get(key);
  if (synced[key] !== undefined) return synced[key];
  const local = await chrome.storage.local.get("ovf_" + key);
  return local["ovf_" + key];
}

function notifyCloud() {
  try {
    self.CloudSync?.notifyChange();
  } catch {
    /* no-op: cloud sync optional */ }
}

/* ---------------- pending removals ---------------- */
async function addPendingRemovals(keys) {
  await withPendingLock(async () => {
    const {
      [PENDING_REMOVALS_KEY]: cur
    } = await chrome.storage.local.get(PENDING_REMOVALS_KEY);
    const set = new Set(cur || []);
    keys.forEach(k => set.add(k));
    await chrome.storage.local.set({
      [PENDING_REMOVALS_KEY]: [...set]
    });
  });
  invalidateBucketCache();
}

async function clearPendingRemovals(keys) {
  await withPendingLock(async () => {
    const {
      [PENDING_REMOVALS_KEY]: cur
    } = await chrome.storage.local.get(PENDING_REMOVALS_KEY);
    if (!cur || !cur.length) return;
    const drop = new Set(keys);
    const next = cur.filter(k => !drop.has(k));
    if (next.length === cur.length) return;
    if (next.length) await chrome.storage.local.set({
      [PENDING_REMOVALS_KEY]: next
    });
    else await chrome.storage.local.remove(PENDING_REMOVALS_KEY);
  });
}

/** Retries sync deletes that failed earlier (quota / rate limit). */
async function flushPendingRemovals() {
  const {
    [PENDING_REMOVALS_KEY]: cur
  } = await chrome.storage.local.get(PENDING_REMOVALS_KEY);
  if (!cur || !cur.length) return;
  try {
    await chrome.storage.sync.remove(cur);
    await clearPendingRemovals(cur);
    invalidateBucketCache();
  } catch (err) {
    console.warn("[NexSion] Still couldn't finish removing some records from sync:", err);
  }
}

async function writeRecordSafe(key, value) {
  invalidateBucketCache();
  try {
    await chrome.storage.sync.set({
      [key]: value
    });
    await chrome.storage.local.remove("ovf_" + key).catch(() => {});
    await clearPendingRemovals([key]);
    notifyCloud();
    return true;
  } catch (err) {
    console.warn(`[NexSion] Sync quota hit — "${key}" kept on this device only.`, err);
    await chrome.storage.local.set({
      ["ovf_" + key]: value
    });
    await clearPendingRemovals([key]);
    notifyCloud();
    return false;
  }
}

/** Removes records in ONE storage call per area. Failed sync deletes are
 *  remembered (and hidden from reads) so they can't silently come back. */
async function removeRecords(keys) {
  keys = [...new Set(keys)];
  if (!keys.length) return;
  invalidateBucketCache();
  await chrome.storage.local.remove(keys.map(k => "ovf_" + k)).catch(() => {});
  try {
    await chrome.storage.sync.remove(keys);
  } catch (err) {
    console.warn("[NexSion] Sync delete failed, will retry:", err);
    await addPendingRemovals(keys);
  }
  notifyCloud();
}
const removeRecord = key => removeRecords([key]);

/** Batched write. Returns how many records overflowed to device-local storage. */
async function writeManySafe(entries) {
  if (!entries.length) return 0;
  invalidateBucketCache();
  let overflow = 0;
  for (let i = 0; i < entries.length; i += WRITE_CHUNK) {
    const chunk = entries.slice(i, i + WRITE_CHUNK);
    try {
      await chrome.storage.sync.set(Object.fromEntries(chunk));
      await chrome.storage.local.remove(chunk.map(([k]) => "ovf_" + k)).catch(() => {});
      await clearPendingRemovals(chunk.map(([k]) => k));
    } catch {
      // The whole chunk was rejected (quota?) — find out which records fit.
      for (const [key, value] of chunk) {
        if (!(await writeRecordSafe(key, value))) overflow++;
      }
    }
  }
  notifyCloud();
  return overflow;
}

async function migrateFromLocalArraysIfPresent() {
  const e = await chrome.storage.local.get(["lb_pages", "lb_boards", "lb_items", "lb_settings"]);
  if (!e.lb_pages || e.lb_pages.length === 0) return false;
  console.log("[NexSion] Migrating existing bookmarks to the new sync-enabled storage…");
  const pages = e.lb_pages || [],
    boards = e.lb_boards || [],
    items = e.lb_items || [];
  const overflow = await writeManySafe([
    ...pages.map(p => ["sp:" + p.id, p]),
    ...boards.map(b => ["sb:" + b.id, b]),
    ...items.map(i => ["si:" + i.id, i])
  ]);
  if (e.lb_settings) {
    const src = e.lb_settings,
      synced = {},
      local = {};
    for (const key of Object.keys(src)) {
      if (LOCAL_SETTINGS_KEYS.includes(key)) local[key] = src[key];
      else if (SYNCED_SETTINGS_KEYS.includes(key)) synced[key] = src[key];
    }
    if (Object.keys(synced).length) await chrome.storage.sync.set({
      sync_settings: synced
    }).catch(() => {});
    if (Object.keys(local).length) await chrome.storage.local.set({
      local_settings: local
    });
  }
  await chrome.storage.local.set({
    lb_pages_backup_v1: pages,
    lb_boards_backup_v1: boards,
    lb_items_backup_v1: items
  });
  await chrome.storage.local.remove(["lb_pages", "lb_boards", "lb_items", "lb_settings"]);
  invalidateBucketCache();
  console.log(
    `[NexSion] Migration done: ${pages.length} pages, ${boards.length} boards, ${items.length} items` +
    (overflow ? ` (${overflow} kept device-local — sync quota was full).` : "."));
  return true;
}

/** Pages/boards created before v3.9 have no createdAt. Cloud sync needs it to
 *  tell "deleted on another device" from "just created here, not pushed yet",
 *  so stamp the old ones once. */
async function stampLegacyCreatedAt() {
  const bucket = await getMergedBucket();
  const now = Date.now();
  const writes = [];
  for (const key of Object.keys(bucket)) {
    if ((key.startsWith("sp:") || key.startsWith("sb:")) && bucket[key] &&
      typeof bucket[key].createdAt !== "number") {
      writes.push([key, {
        ...bucket[key],
        createdAt: now
      }]);
    }
  }
  if (writes.length) await writeManySafe(writes);
}

async function ensureSeeded() {
  await migrateWallpaperBlobIfNeeded();
  if (await migrateFromLocalArraysIfPresent()) {
    await stampLegacyCreatedAt();
    return;
  }
  await flushPendingRemovals().catch(() => {});

  const bucket = await getMergedBucket();
  if (!Object.keys(bucket).some(k => k.startsWith("sp:"))) {
    const pageId = "page-home",
      quickId = "board-quick",
      readingId = "board-reading",
      now = Date.now();
    await writeManySafe([
      ["sp:" + pageId, {
        id: pageId,
        name: "Home",
        order: 0,
        createdAt: now
      }],
      ["sb:" + quickId, {
        id: quickId,
        pageId,
        name: "Quick Saves",
        order: 0,
        column: 0,
        color: "#2F6F62",
        type: "links",
        createdAt: now
      }],
      ["sb:" + readingId, {
        id: readingId,
        pageId,
        name: "Reading List",
        order: 0,
        column: 1,
        color: "#D9A441",
        type: "links",
        createdAt: now
      }]
    ]);
  } else {
    await stampLegacyCreatedAt();
  }

  const local = await chrome.storage.local.get(["lb_trash", "local_settings"]);
  const patch = {};
  if (!local.lb_trash) patch.lb_trash = [];
  if (!local.local_settings) {
    patch.local_settings = {
      performanceMode: SETTINGS_DEFAULTS.performanceMode,
      privacyMode: SETTINGS_DEFAULTS.privacyMode,
      wallpaperLocal: SETTINGS_DEFAULTS.wallpaperLocal
    };
  }
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
}

let overflowNotified = false;

function notifyOverflow() {
  if (overflowNotified) return;
  overflowNotified = true;
  try {
    self.dispatchEvent(new CustomEvent("nexsion-sync-overflow"));
  } catch {
    /* no listener yet */ }
}

/* ---------------- backup (file) helpers ---------------- */
function stripLocalSettings(ls) {
  if (!ls || typeof ls !== "object") return ls;
  const {
    wallpaperDataUrl,
    ...rest
  } = ls;
  return rest;
}

/** The part of storage that is "the user's data" — what exports, snapshots
 *  and cloud backups should contain (and nothing else). */
async function collectBoardData() {
  const [sync, local] = await Promise.all([chrome.storage.sync.get(null), chrome.storage.local.get(
    null)]);
  const pending = new Set(local[PENDING_REMOVALS_KEY] || []);
  const outSync = {},
    outLocal = {};
  for (const key of Object.keys(sync)) {
    if (pending.has(key)) continue;
    if (isRecordKey(key) || key === "sync_settings") outSync[key] = sync[key];
  }
  for (const key of Object.keys(local)) {
    if (key.startsWith("ovf_")) {
      const bare = key.slice(4);
      if (isRecordKey(bare) && !pending.has(bare)) outLocal[key] = local[key];
    } else if (key === "lb_trash") outLocal[key] = local[key];
    else if (key === "local_settings") outLocal[key] = stripLocalSettings(local[key]);
  }
  return {
    sync: outSync,
    local: outLocal
  };
}

const clampStr = (v, max) => typeof v === "string" ? v.slice(0, max) : "";

/** Validates one record from an untrusted backup. Returns a clean copy or null. */
function sanitizeRecord(key, v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const prefix = key.slice(0, 3),
    id = key.slice(3);
  if (!id || id.length > 80 || typeof v.id !== "string" || v.id !== id) return null;
  const num = (x, d = 0) => Number.isFinite(x) ? x : d;
  if (prefix === "sp:") {
    return {
      id,
      name: clampStr(v.name, 200) || "Untitled",
      order: num(v.order),
      ...(Number.isFinite(v.createdAt) ? {
        createdAt: v.createdAt
      } : {})
    };
  }
  if (prefix === "sb:") {
    if (typeof v.pageId !== "string") return null;
    return {
      id,
      pageId: v.pageId.slice(0, 80),
      name: clampStr(v.name, 200) || "Untitled",
      order: num(v.order),
      column: num(v.column),
      color: /^#[0-9a-f]{3,8}$/i.test(v.color || "") ? v.color : "#2F6F62",
      type: v.type === "checklist" ? "checklist" : "links",
      ...(Number.isFinite(v.createdAt) ? {
        createdAt: v.createdAt
      } : {})
    };
  }
  if (prefix === "si:") {
    if (typeof v.boardId !== "string") return null;
    const url = typeof v.url === "string" ? v.url : "";
    if (!isStorableUrl(url)) return null;
    return {
      id,
      boardId: v.boardId.slice(0, 80),
      title: clampStr(v.title, 500) || url,
      url,
      favicon: typeof v.favicon === "string" && /^https?:\/\//i.test(v.favicon) ? v.favicon.slice(
        0, 2048) : "",
      description: clampStr(v.description, 2000),
      checked: !!v.checked,
      remindAt: typeof v.remindAt === "string" && !isNaN(Date.parse(v.remindAt)) ? v.remindAt : null,
      tags: Array.isArray(v.tags) ? v.tags.filter(t => typeof t === "string").slice(0, 20).map(t => t
        .slice(0, 60)) : [],
      order: num(v.order),
      createdAt: num(v.createdAt, Date.now())
    };
  }
  return null;
}

const Store = {
  uid,
  ensureSeeded,
  flushPendingRemovals,

  async getPages() {
    const bucket = await getMergedBucket();
    return Object.keys(bucket).filter(k => k.startsWith("sp:")).map(k => bucket[k]).sort(byOrder);
  },

  async getBoards(pageId) {
    const bucket = await getMergedBucket();
    return Object.keys(bucket).filter(k => k.startsWith("sb:")).map(k => bucket[k])
      .filter(b => !pageId || b.pageId === pageId).sort(byOrder);
  },

  async getItems(boardId) {
    const bucket = await getMergedBucket();
    return Object.keys(bucket).filter(k => k.startsWith("si:")).map(k => bucket[k])
      .filter(i => !boardId || i.boardId === boardId).sort(byOrder);
  },

  async getAllItems() {
    return this.getItems(null);
  },

  async addPage(name) {
    const pages = await this.getPages();
    const page = {
      id: "page-" + uid(),
      name,
      order: nextOrder(pages),
      createdAt: Date.now()
    };
    if (!(await writeRecordSafe("sp:" + page.id, page))) notifyOverflow();
    return page;
  },

  async renamePage(id, name) {
    const page = await readRecord("sp:" + id);
    if (page) await writeRecordSafe("sp:" + id, {
      ...page,
      name
    });
  },

  async deletePage(id) {
    const bucket = await getMergedBucket();
    const boardKeys = Object.keys(bucket).filter(k => k.startsWith("sb:") && bucket[k]
      .pageId === id);
    const boardIds = new Set(boardKeys.map(k => bucket[k].id));
    const itemKeys = Object.keys(bucket).filter(k => k.startsWith("si:") && boardIds.has(
      bucket[k].boardId));
    await removeRecords(["sp:" + id, ...boardKeys, ...itemKeys]);
  },

  async addBoard(pageId, name, color, column, kind) {
    const col = column ?? 0;
    const boards = await this.getBoards(pageId);
    const board = {
      id: "board-" + uid(),
      pageId,
      name,
      order: nextOrder(boards.filter(b => (b.column ?? 0) === col)),
      column: col,
      color: color || "#2F6F62",
      type: kind === "checklist" ? "checklist" : "links",
      createdAt: Date.now()
    };
    if (!(await writeRecordSafe("sb:" + board.id, board))) notifyOverflow();
    return board;
  },

  async renameBoard(id, name) {
    const board = await readRecord("sb:" + id);
    if (board) await writeRecordSafe("sb:" + id, {
      ...board,
      name
    });
  },

  async deleteBoard(id) {
    const bucket = await getMergedBucket();
    const itemKeys = Object.keys(bucket).filter(k => k.startsWith("si:") && bucket[k]
      .boardId === id);
    await removeRecords(["sb:" + id, ...itemKeys]);
  },

  async reorderBoards(pageId, orderedIds) {
    const boards = await this.getBoards(pageId);
    const writes = [];
    orderedIds.forEach((id, order) => {
      const board = boards.find(b => b.id === id);
      if (board && board.order !== order) writes.push(["sb:" + id, {
        ...board,
        order
      }]);
    });
    if (writes.length) await writeManySafe(writes);
  },

  async applyBoardLayout(pageId, columns) {
    const boards = await this.getBoards(pageId);
    const writes = [];
    columns.forEach((col, colIndex) => {
      col.forEach((id, order) => {
        const board = boards.find(b => b.id === id);
        if (board && !(board.column === colIndex && board.order === order)) {
          writes.push(["sb:" + id, {
            ...board,
            column: colIndex,
            order
          }]);
        }
      });
    });
    if (writes.length) await writeManySafe(writes);
  },

  async addItem({
    boardId,
    title,
    url,
    favicon,
    description,
    checked,
    remindAt,
    tags
  }) {
    const items = await this.getItems(boardId);
    const item = {
      id: "item-" + uid(),
      boardId,
      title: title || url,
      url: url || "",
      favicon: favicon || "",
      description: description || "",
      checked: !!checked,
      remindAt: remindAt || null,
      tags: Array.isArray(tags) ? tags : [],
      order: nextOrder(items),
      createdAt: Date.now()
    };
    if (!(await writeRecordSafe("si:" + item.id, item))) notifyOverflow();
    return item;
  },

  /** Batched version of addItem for imports — one storage write per ~40 links. */
  async addItems(boardId, list) {
    const existing = await this.getItems(boardId);
    let order = nextOrder(existing);
    const now = Date.now();
    const items = list.map(x => ({
      id: "item-" + uid(),
      boardId,
      title: x.title || x.url,
      url: x.url || "",
      favicon: x.favicon || "",
      description: x.description || "",
      checked: !!x.checked,
      remindAt: x.remindAt || null,
      tags: Array.isArray(x.tags) ? x.tags : [],
      order: order++,
      createdAt: now
    }));
    const overflow = await writeManySafe(items.map(i => ["si:" + i.id, i]));
    if (overflow) notifyOverflow();
    return items;
  },

  async updateItem(id, patch) {
    const item = await readRecord("si:" + id);
    if (item) await writeRecordSafe("si:" + id, {
      ...item,
      ...patch
    });
  },

  async deleteItem(id) {
    return this.deleteItems([id]);
  },

  /** Moves any number of items to "Recently Deleted" in one go. The trash copy
   *  is written BEFORE the originals are removed, so a crash can only ever
   *  leave a duplicate, never a loss. */
  async deleteItems(ids) {
    const bucket = await getMergedBucket();
    const items = [...new Set(ids)].map(id => bucket["si:" + id]).filter(Boolean);
    if (!items.length) return 0;
    const now = Date.now();
    await withTrashLock(async () => {
      const {
        lb_trash
      } = await chrome.storage.local.get("lb_trash");
      const gone = new Set(items.map(i => i.id));
      const trash = [
        ...items.map(i => ({
          ...i,
          deletedAt: now
        })),
        ...(lb_trash || []).filter(t => !gone.has(t.id))
      ].slice(0, Math.max(TRASH_LIMIT, items.length));
      await chrome.storage.local.set({
        lb_trash: trash
      });
    });
    await removeRecords(items.map(i => "si:" + i.id));
    return items.length;
  },

  async getTrash() {
    const {
      lb_trash
    } = await chrome.storage.local.get("lb_trash");
    return lb_trash || [];
  },

  async restoreFromTrash(id) {
    return this.restoreManyFromTrash([id]);
  },

  async restoreManyFromTrash(ids) {
    return withTrashLock(async () => {
      const want = new Set(ids);
      const trash = await this.getTrash();
      const entries = trash.filter(t => want.has(t.id));
      if (!entries.length) return 0;
      const boards = await this.getBoards();
      if (!boards.length) return 0;
      const nextByBoard = {};
      const writes = [];
      for (const entry of entries) {
        const board = boards.find(b => b.id === entry.boardId) || boards[0];
        if (nextByBoard[board.id] === undefined) {
          nextByBoard[board.id] = nextOrder(await this.getItems(board.id));
        }
        const {
          deletedAt,
          ...rest
        } = entry;
        writes.push(["si:" + rest.id, {
          ...rest,
          boardId: board.id,
          order: nextByBoard[board.id]++
        }]);
      }
      await writeManySafe(writes);
      const restored = new Set(entries.map(e => e.id));
      await chrome.storage.local.set({
        lb_trash: trash.filter(t => !restored.has(t.id))
      });
      notifyCloud();
      return entries.length;
    });
  },

  async clearTrash() {
    await withTrashLock(() => chrome.storage.local.set({
      lb_trash: []
    }));
    notifyCloud();
  },

  async moveItem(id, boardId, order) {
    const bucket = await getMergedBucket();
    const moving = bucket["si:" + id];
    if (!moving) return;
    const siblings = Object.keys(bucket)
      .filter(k => k.startsWith("si:") && bucket[k].boardId === boardId && k !== "si:" + id)
      .map(k => bucket[k]).sort(byOrder);
    const at = Math.max(0, Math.min(siblings.length, Number.isFinite(+order) ? +order : siblings
      .length));
    siblings.splice(at, 0, {
      ...moving,
      boardId
    });
    // The moved item is ALWAYS written (it may keep the same order number
    // while changing board — that used to be silently skipped).
    const writes = [];
    siblings.forEach((item, idx) => {
      if (item.id === id || item.order !== idx) writes.push(["si:" + item.id, {
        ...item,
        boardId: item.id === id ? boardId : item.boardId,
        order: idx
      }]);
    });
    if (writes.length) await writeManySafe(writes);
  },

  async getSettings() {
    const [sync, local] = await Promise.all([
      chrome.storage.sync.get("sync_settings"),
      chrome.storage.local.get("local_settings")
    ]);
    return {
      ...SETTINGS_DEFAULTS,
      ...(sync.sync_settings || {}),
      ...(local.local_settings || {})
    };
  },

  async setSettings(patch) {
    const current = await this.getSettings();
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const synced = {},
      local = {};
    for (const key of Object.keys(patch)) {
      if (same(current[key], patch[key])) continue; // nothing changed — don't churn sync/cloud
      (LOCAL_SETTINGS_KEYS.includes(key) ? local : synced)[key] = patch[key];
    }
    if (!Object.keys(synced).length && !Object.keys(local).length) return;

    if (Object.keys(synced).length) {
      const existing = (await chrome.storage.sync.get("sync_settings")).sync_settings || {};
      let savedToSync = true;
      try {
        await chrome.storage.sync.set({
          sync_settings: {
            ...existing,
            ...synced
          }
        });
      } catch (err) {
        savedToSync = false;
        console.warn("[NexSion] Settings sync quota hit, saving locally instead:", err);
        const existingLocal = (await chrome.storage.local.get("local_settings"))
          .local_settings || {};
        await chrome.storage.local.set({
          local_settings: {
            ...existingLocal,
            ...synced
          }
        });
      }
      if (savedToSync) {
        // A stale device-local copy of these keys (left by an earlier quota
        // hit) would keep overriding the fresh synced value forever.
        const ls = (await chrome.storage.local.get("local_settings")).local_settings;
        if (ls && Object.keys(synced).some(k => k in ls)) {
          const cleaned = {
            ...ls
          };
          Object.keys(synced).forEach(k => delete cleaned[k]);
          await chrome.storage.local.set({
            local_settings: cleaned
          });
        }
      }
    }
    if (Object.keys(local).length) {
      const existing = (await chrome.storage.local.get("local_settings")).local_settings || {};
      await chrome.storage.local.set({
        local_settings: {
          ...existing,
          ...local
        }
      });
    }
    notifyCloud();
  },

  async getUser() {
    const {
      lb_user
    } = await chrome.storage.local.get("lb_user");
    return lb_user || null;
  },

  async setUser(user) {
    await chrome.storage.local.set({
      lb_user: user
    });
  },

  async exportPageData(pageId) {
    const page = (await this.getPages()).find(p => p.id === pageId);
    if (!page) return null;
    const boards = await this.getBoards(pageId);
    const items = await this.getAllItems();
    return {
      exportedFrom: "NexSion",
      page: {
        name: page.name
      },
      boards: boards.map(b => ({
        name: b.name,
        column: b.column ?? 0,
        order: b.order ?? 0,
        color: b.color || "",
        links: items.filter(i => i.boardId === b.id).sort(byOrder)
          .map(i => ({
            title: i.title,
            url: i.url,
            description: i.description || ""
          }))
      }))
    };
  },

  async importFromChromeBookmarks() {
    const tree = await chrome.bookmarks.getTree();
    let importPage = (await this.getPages()).find(p => p.name === "Imported");
    if (!importPage) importPage = await this.addPage("Imported");
    const existingBoards = await this.getBoards(importPage.id);
    const allItems = await this.getAllItems();
    const COLS = 3;
    const writes = [];
    let boardsAdded = 0,
      itemsAdded = 0,
      boardCounter = existingBoards.length;
    const now = Date.now();
    for (const node of (function* flatten(nodes) {
        for (const n of nodes) {
          if (n.children) {
            yield n;
            yield* flatten(n.children);
          }
        }
      })(tree)) {
      const links = node.children.filter(c => c.url && isStorableUrl(c.url));
      if (!links.length) continue;
      const name = node.title || "Untitled Folder";
      // Re-importing must not duplicate: reuse a same-named board and skip
      // links it already has.
      let board = existingBoards.find(b => b.name === name);
      let known = new Set();
      let order = 0;
      if (board) {
        const have = allItems.filter(i => i.boardId === board.id);
        known = new Set(have.map(i => i.url));
        order = nextOrder(have);
      } else {
        const boardId = "board-" + uid();
        board = {
          id: boardId,
          pageId: importPage.id,
          name,
          order: Math.floor(boardCounter / COLS),
          column: boardCounter % COLS,
          color: "#4A5568",
          type: "links",
          createdAt: now
        };
        boardCounter++;
        writes.push(["sb:" + boardId, board]);
        boardsAdded++;
      }
      for (const link of links) {
        if (known.has(link.url)) continue;
        known.add(link.url);
        const itemId = "item-" + uid();
        writes.push(["si:" + itemId, {
          id: itemId,
          boardId: board.id,
          title: link.title || link.url,
          url: link.url,
          favicon: "",
          description: "",
          checked: false,
          remindAt: null,
          tags: [],
          order: order++,
          createdAt: now
        }]);
        itemsAdded++;
      }
    }
    if (writes.length === 0) return {
      boardsAdded: 0,
      itemsAdded: 0,
      overflowCount: 0
    };
    const overflowCount = await writeManySafe(writes);
    return {
      boardsAdded,
      itemsAdded,
      overflowCount
    };
  },

  /** Just the user's data — never tokens, caches or update bookkeeping. */
  async snapshotBoardData() {
    return collectBoardData();
  },

  async exportAllData() {
    const data = await collectBoardData();
    return {
      exportedFrom: "NexSion",
      exportedAt: Date.now(),
      version: chrome.runtime.getManifest().version,
      sync: data.sync,
      local: data.local
    };
  },

  /** Replaces this device's boards with the ones in a backup file. The file is
   *  validated and whitelisted first, and the current data is snapshotted so a
   *  bad import can be undone. */
  async importAllData(data) {
    if (!data || typeof data !== "object" || !data.sync || typeof data.sync !== "object") {
      throw new Error("That doesn't look like a valid NexSion backup file.");
    }
    const records = new Map();
    const take = obj => {
      for (const key of Object.keys(obj || {})) {
        const bare = key.startsWith("ovf_") ? key.slice(4) : key;
        if (!isRecordKey(bare)) continue;
        const clean = sanitizeRecord(bare, obj[key]);
        if (clean) records.set(bare, clean);
      }
    };
    take(data.sync);
    take(data.local);
    if (![...records.keys()].some(k => k.startsWith("sp:"))) {
      throw new Error("That backup doesn't contain any pages — nothing was imported.");
    }

    const settings = {};
    const pickSettings = src => {
      if (!src || typeof src !== "object") return;
      for (const k of SYNCED_SETTINGS_KEYS) if (k in src) settings[k] = src[k];
    };
    pickSettings(data.local?.local_settings);
    pickSettings(data.sync.sync_settings);

    // Safety net: keep what's here right now until the next import.
    await chrome.storage.local.set({
      lb_pre_import_backup_v1: {
        at: Date.now(),
        data: await collectBoardData()
      }
    });

    const bucket = await getMergedBucket();
    const stale = Object.keys(bucket).filter(k => isRecordKey(k) && !records.has(k));
    await removeRecords(stale);
    await writeManySafe([...records.entries()]);
    if (Object.keys(settings).length) await this.setSettings(settings);
    if (Array.isArray(data.local?.lb_trash)) {
      const trash = data.local.lb_trash.map(t => t && sanitizeRecord("si:" + t.id, t) && {
        ...sanitizeRecord("si:" + t.id, t),
        deletedAt: Number.isFinite(t.deletedAt) ? t.deletedAt : Date.now()
      }).filter(Boolean).slice(0, TRASH_LIMIT);
      await withTrashLock(() => chrome.storage.local.set({
        lb_trash: trash
      }));
    }
    invalidateBucketCache();
    notifyCloud();
    return {
      pages: [...records.keys()].filter(k => k.startsWith("sp:")).length,
      boards: [...records.keys()].filter(k => k.startsWith("sb:")).length,
      links: [...records.keys()].filter(k => k.startsWith("si:")).length
    };
  },

  async deleteAllLocalData() {
    const bucket = await getMergedBucket();
    await removeRecords(Object.keys(bucket).filter(isRecordKey));
    await withTrashLock(() => chrome.storage.local.set({
      lb_trash: []
    }));
    // Old safety copies hold the same data — they must go too.
    const all = await chrome.storage.local.get(null);
    const extra = Object.keys(all).filter(k => k.startsWith("weatherCache:") || [
      "lb_pages_backup_v1", "lb_boards_backup_v1", "lb_items_backup_v1",
      "lb_pre_import_backup_v1", "lb_pre_switch_backup_v1", PENDING_REMOVALS_KEY,
      // the data is gone, so it no longer "belongs" to an account and nothing is waiting to sync
      "cs_owner_uid", "cs_local_updated_at", "cs_dirty"
    ].includes(k));
    if (extra.length) await chrome.storage.local.remove(extra);
    await (self.WallpaperDB?.clearBlob().catch(() => {}));
    invalidateBucketCache();
  },

  async clearBoardData() {
    const bucket = await getMergedBucket();
    await removeRecords(Object.keys(bucket).filter(isRecordKey));
    await withTrashLock(() => chrome.storage.local.set({
      lb_trash: []
    }));
  }
};

self.Store = Store;
