/* NexSion service worker
 * -----------------------------------------------------------------------
 * Everything that must work without a NexSion tab being open: quick-save,
 * the context menu, reminders, update checks, cloud-sync catch-up and the
 * website <-> extension bridge.
 *
 * Listeners are registered synchronously at the top level (MV3 requirement)
 * and every handler is written to fail soft: an error here must never leave
 * the popup showing a false "Saved ✓" or a message channel hanging.
 * ----------------------------------------------------------------------- */
importScripts("js/wallpaperDb.js", "js/storage.js", "js/cloudSync.js", "js/updater.js");

const WEBSITE_ORIGIN = "https://nexsion.vercel.app";
const WELCOME_URL = WEBSITE_ORIGIN + "/welcome?src=install";
const CTX_PARENT_ID = "nexsion-save-parent";
const CTX_BOARD_PREFIX = "nexsion-save-board:";
const REMIND_PREFIX = "remind:";
const UPDATE_CHECK_ALARM = "nexsion-update-check";
const SYNC_FLUSH_ALARM = "nexsion-sync-flush";
const UPDATE_NOTIFICATION_ID = "nexsion-update-available";
const UPDATE_FAILED_NOTIFICATION_ID = "nexsion-auto-update-failed";
const UPDATE_CHECK_PERIOD_MINUTES = 180; // every 3 hours
const SYNC_FLUSH_PERIOD_MINUTES = 10;

/** Only real web pages can be saved — not chrome://, edge://, about:, extension pages, etc. */
function isSavableUrl(url) {
  try {
    return ["http:", "https:", "ftp:", "file:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

function notify(title, message, id) {
  try {
    const opts = {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title,
      message: message || ""
    };
    const done = () => void chrome.runtime.lastError; // swallow "notifications disabled" etc.
    id ? chrome.notifications.create(id, opts, done) : chrome.notifications.create(opts, done);
  } catch (e) {
    console.warn("[NexSion] Couldn't show a notification:", e);
  }
}

function broadcast(message) {
  try {
    chrome.runtime.sendMessage(message).catch(() => {});
  } catch {}
}

/** A favicon is only worth keeping if it's a short http(s) URL (data: URLs can blow the 8 KB sync item limit). */
function keepableFavicon(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url) && url.length < 1000 ? url : "";
}

/* ---------------- quick save ---------------- */
async function saveUrlToBoard({
  boardId,
  title,
  url,
  favicon
}) {
  let boards = await Store.getBoards();
  if (!boards.length) {
    await Store.ensureSeeded();
    boards = await Store.getBoards();
  }
  const board = boards.find(b => b.id === boardId) || null;
  if (!board) return {
    ok: false,
    error: "That board no longer exists — reopen the menu to refresh the list."
  };
  const existing = await Store.getItems(board.id);
  if (existing.some(i => i.url === url)) {
    return {
      ok: true,
      duplicate: true,
      board
    };
  }
  await Store.addItem({
    boardId: board.id,
    title: title || url,
    url,
    favicon: keepableFavicon(favicon)
  });
  broadcast({
    type: "nexsion-data-changed"
  });
  return {
    ok: true,
    board
  };
}

async function quickSaveActiveTab() {
  const [tab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true
  });
  if (!tab || !isSavableUrl(tab.url)) {
    notify("Can't save this page", "This tab can't be saved to NexSion.");
    return {
      ok: false,
      error: "This tab can't be saved to NexSion."
    };
  }
  const settings = await Store.getSettings();
  let boards = await Store.getBoards();
  if (!boards.length) {
    await Store.ensureSeeded();
    boards = await Store.getBoards();
  }
  const board = boards.find(b => b.id === (settings.quickSaveBoardId || "board-quick")) || boards[0];
  if (!board) {
    notify("No board available", "Create a board in NexSion first.");
    return {
      ok: false,
      error: "Create a board in NexSion first."
    };
  }
  const result = await saveUrlToBoard({
    boardId: board.id,
    title: tab.title,
    url: tab.url,
    favicon: tab.favIconUrl
  });
  if (!result.ok) {
    notify("Couldn't save", result.error);
    return result;
  }
  notify(result.duplicate ? "Already saved" : "Saved to NexSion",
    `${tab.title||tab.url} → ${result.board.name}`);
  return result;
}

/* ---------------- context menu ---------------- */
function ctxCreate(props) {
  return new Promise(resolve => chrome.contextMenus.create(props, () => {
    void chrome.runtime.lastError; // e.g. duplicate id from a racing rebuild — harmless
    resolve();
  }));
}

async function doRebuildContextMenu() {
  await new Promise(resolve => chrome.contextMenus.removeAll(resolve));
  await ctxCreate({
    id: CTX_PARENT_ID,
    title: "Save to NexSion",
    contexts: ["page", "link"]
  });
  let boards = [];
  try {
    boards = await Store.getBoards();
  } catch (e) {
    console.warn("[NexSion] Couldn't load boards for context menu:", e);
  }
  if (!boards.length) {
    return ctxCreate({
      id: "nexsion-save-noboards",
      parentId: CTX_PARENT_ID,
      title: "No boards yet — open NexSion first",
      enabled: false
    });
  }
  const pageNames = {};
  try {
    (await Store.getPages()).forEach(p => pageNames[p.id] = p.name);
  } catch {}
  for (const b of boards) {
    const suffix = pageNames[b.pageId] ? ` (${pageNames[b.pageId]})` : "";
    await ctxCreate({
      id: CTX_BOARD_PREFIX + b.id,
      parentId: CTX_PARENT_ID,
      title: ((b.name || "Untitled board") + suffix).slice(0, 120)
    });
  }
}

// Rebuilds are queued: two overlapping removeAll+create runs used to collide
// and leave a half-built (or empty) menu.
let ctxChain = Promise.resolve();

function rebuildContextMenu() {
  ctxChain = ctxChain.then(doRebuildContextMenu, doRebuildContextMenu).catch(e => console.warn(
    "[NexSion] Context menu rebuild failed:", e));
  return ctxChain;
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (typeof info.menuItemId !== "string" || !info.menuItemId.startsWith(CTX_BOARD_PREFIX)) return;
  try {
    const boardId = info.menuItemId.slice(CTX_BOARD_PREFIX.length);
    const url = info.linkUrl || info.pageUrl || tab?.url;
    if (!isSavableUrl(url)) {
      notify("Can't save this", "Only web pages and links can be saved to NexSion.");
      return;
    }
    const title = info.linkUrl ? (info.selectionText || info.linkUrl) : (tab?.title || url);
    const result = await saveUrlToBoard({
      boardId,
      title,
      url,
      // The tab's favicon belongs to the page, not to a link inside it.
      favicon: info.linkUrl ? "" : tab?.favIconUrl
    });
    if (!result.ok) notify("Couldn't save", result.error);
    else notify(result.duplicate ? "Already saved" : "Saved to NexSion", `${title} → ${result.board.name}`);
  } catch (e) {
    console.warn("[NexSion] Context-menu save failed:", e);
    notify("Couldn't save", "Something went wrong — please try again.");
  }
});

/* ---------------- reminders ---------------- */
async function fireReminder(item, missed) {
  notify((missed ? "⏰ (missed) " : "⏰ ") + (item.title || item.url), item.url || "", REMIND_PREFIX + item
    .id);
  await Store.updateItem(item.id, {
    remindAt: null
  });
}

/** Alarms can be lost (browser restart, extension update) and reminders can
 *  come due while the browser is closed. Re-create the future ones, fire the
 *  overdue ones, drop alarms whose reminder no longer exists. */
async function reconcileRemindersInBackground() {
  let items;
  try {
    items = await Store.getAllItems();
  } catch (e) {
    return console.warn("[NexSion] Couldn't reconcile reminders:", e);
  }
  const now = Date.now(),
    wanted = new Set();
  for (const item of items) {
    if (!item.remindAt) continue;
    const when = Date.parse(item.remindAt);
    if (Number.isNaN(when)) continue;
    const name = REMIND_PREFIX + item.id;
    if (when > now + 1000) {
      wanted.add(name);
      chrome.alarms.create(name, {
        when
      });
    } else {
      await fireReminder(item, now - when > 2 * 60 * 1000);
    }
  }
  const alarms = await chrome.alarms.getAll();
  for (const a of alarms) {
    if (a.name.startsWith(REMIND_PREFIX) && !wanted.has(a.name)) chrome.alarms.clear(a.name);
  }
}

chrome.alarms.onAlarm.addListener(async alarm => {
  try {
    if (alarm.name === UPDATE_CHECK_ALARM) {
      runBackgroundUpdateCheck();
      reconcileRemindersInBackground();
      return;
    }
    if (alarm.name === SYNC_FLUSH_ALARM) {
      CloudSync.flushIfDirty().catch(e => console.warn("[NexSion] Background sync flush failed:", e));
      return;
    }
    if (!alarm.name.startsWith(REMIND_PREFIX)) return;
    const id = alarm.name.slice(REMIND_PREFIX.length);
    const item = (await Store.getAllItems()).find(i => i.id === id);
    if (!item || !item.remindAt) return; // deleted, or the reminder was removed
    if (Date.parse(item.remindAt) > Date.now() + 60 * 1000) return; // since moved to later
    await fireReminder(item, false);
  } catch (e) {
    console.warn("[NexSion] Alarm handler failed:", e);
  }
});

/* ---------------- background auto-update ----------------
 * Runs independently of whether any NexSion tab is open: a system notification
 * if nothing else, or a fully silent install if Auto-Update is on and the
 * update folder is linked (with write permission still granted).
 * ----------------------------------------------------------------------- */
let updateCheckRunning = false;

function scheduleBackgroundAlarms() {
  chrome.alarms.create(UPDATE_CHECK_ALARM, {
    periodInMinutes: UPDATE_CHECK_PERIOD_MINUTES,
    delayInMinutes: 1
  });
  chrome.alarms.create(SYNC_FLUSH_ALARM, {
    periodInMinutes: SYNC_FLUSH_PERIOD_MINUTES,
    delayInMinutes: 2
  });
}

async function runBackgroundUpdateCheck() {
  if (updateCheckRunning) return;
  updateCheckRunning = true;
  try {
    let result;
    try {
      result = await NexSionUpdater.checkForUpdate();
    } catch (e) {
      console.warn("[NexSion] Background update check failed:", e);
      return;
    }

    await chrome.storage.local.set({
      nexsion_update_state: {
        current: result.current,
        latest: result.latest,
        available: result.available,
        zipUrl: result.zipUrl,
        notes: result.notes,
        checkedAt: Date.now()
      }
    });
    broadcast({
      type: "nexsion-update-state-changed",
      state: result
    });

    if (!result.available) return;

    const {
      nexsion_last_notified_version: lastNotified
    } = await chrome.storage.local.get("nexsion_last_notified_version");
    if (lastNotified === result.latest) return; // already handled this version once

    let settings = {};
    try {
      settings = await Store.getSettings();
    } catch {}

    const canInstallSilently = settings.autoUpdate && await NexSionUpdater.hasSilentWritePermission();
    if (canInstallSilently) await attemptSilentAutoUpdate(result);
    else notifyUpdateAvailable(result);

    await chrome.storage.local.set({
      nexsion_last_notified_version: result.latest
    });
  } finally {
    updateCheckRunning = false;
  }
}

function notifyUpdateAvailable(result) {
  try {
    chrome.notifications.create(UPDATE_NOTIFICATION_ID, {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "NexSion update available",
      message: `v${result.latest} is ready — click to view what's new and install in one click.`,
      buttons: [{
        title: "View & Install"
      }],
      priority: 2
    }, () => void chrome.runtime.lastError);
  } catch (e) {
    console.warn("[NexSion] Couldn't show the update notification:", e);
  }
}

async function attemptSilentAutoUpdate(result) {
  broadcast({
    type: "nexsion-update-progress",
    stage: "Downloading update…"
  });
  try {
    await NexSionUpdater.installUpdate(result.zipUrl, stage => broadcast({
      type: "nexsion-update-progress",
      stage
    }), result.sha256, result.latest);
    // installUpdate() hands off to finishUpdateAndReload() below, which calls
    // chrome.runtime.reload() — this service worker instance ends there.
  } catch (e) {
    console.warn("[NexSion] Silent auto-update failed:", e);
    broadcast({
      type: "nexsion-update-progress",
      stage: null
    });
    notify("NexSion couldn't auto-update",
      `Couldn't install v${result.latest} automatically (${e.message||"unknown error"}). Click to install it yourself — one click, no re-download.`,
      UPDATE_FAILED_NOTIFICATION_ID);
    notifyUpdateAvailable(result); // the normal "view & install" path is the 1-click fallback
  }
}

/** Opens (or focuses) a NexSion tab and tells it to jump straight to Settings → Updates. */
async function openUpdatesTab() {
  const extNewtabUrl = chrome.runtime.getURL("newtab.html");
  try {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find(t => t.url === "chrome://newtab/" || (t.url && t.url.startsWith(
      extNewtabUrl)));
    if (existing) {
      await chrome.windows.update(existing.windowId, {
        focused: true
      });
      await chrome.tabs.update(existing.id, {
        active: true
      });
      chrome.tabs.sendMessage(existing.id, {
        type: "nexsion-open-updates"
      }).catch(() => {});
      return;
    }
  } catch (e) {
    console.warn("[NexSion] Couldn't look for an open NexSion tab:", e);
  }
  try {
    await chrome.tabs.create({
      url: extNewtabUrl + "?open=updates"
    });
  } catch (e) {
    console.warn("[NexSion] Couldn't open a NexSion tab:", e);
  }
}

function onNotificationActivated(id) {
  if (id === UPDATE_NOTIFICATION_ID || id === UPDATE_FAILED_NOTIFICATION_ID) {
    chrome.notifications.clear(id);
    openUpdatesTab();
    return;
  }
  if (id.startsWith(REMIND_PREFIX)) {
    const itemId = id.slice(REMIND_PREFIX.length);
    // The reminder already cleared remindAt, but the item (and its URL) still exists.
    Store.getAllItems().then(items => {
      const item = items.find(i => i.id === itemId);
      if (item?.url && isSavableUrl(item.url)) chrome.tabs.create({
        url: item.url
      });
    }).catch(() => {});
    chrome.notifications.clear(id);
  }
}
chrome.notifications.onClicked.addListener(onNotificationActivated);
chrome.notifications.onButtonClicked.addListener(onNotificationActivated);

/**
 * Runs after installUpdate() has written the new files to disk. Remembers
 * every open NexSion tab, then reloads the extension. Reloading tears down
 * this service worker immediately, so the actual tab swap happens in
 * handlePendingPostUpdateSwap() below, which runs again as soon as the
 * freshly-updated background.js starts back up.
 */
async function finishUpdateAndReload() {
  const extNewtabUrl = chrome.runtime.getURL("newtab.html");
  let idsToSwap = [];
  try {
    const tabs = await chrome.tabs.query({});
    idsToSwap = tabs
      .filter(t => t.url === "chrome://newtab/" || (t.url && t.url.startsWith(extNewtabUrl)))
      .map(t => t.id);
  } catch (e) {
    console.warn("[NexSion] Couldn't enumerate NexSion tabs before reload:", e);
  }
  await chrome.storage.local.set({
    nexsion_pending_tab_swap_ids: idsToSwap
  });
  chrome.runtime.reload();
}

async function handlePendingPostUpdateSwap() {
  const {
    nexsion_pending_tab_swap_ids: ids
  } = await chrome.storage.local.get("nexsion_pending_tab_swap_ids");
  if (!ids || !ids.length) return;
  await chrome.storage.local.remove("nexsion_pending_tab_swap_ids");
  for (const id of ids) {
    try {
      await chrome.tabs.create({});
    } catch (e) {
      console.warn("[NexSion] Couldn't open a fresh tab after update:", e);
    }
    try {
      await chrome.tabs.remove(id);
    } catch (e) {
      console.warn("[NexSion] Couldn't close a pre-update tab:", e);
    }
  }
}

/* ---------------- install / startup ---------------- */
// First-run onboarding: right after a fresh install, open the website's
// welcome flow. Only for reason "install" — self-updates and manual reloads
// report "update" and must not reopen it.
async function openWelcomePage() {
  try {
    await chrome.tabs.create({
      url: WELCOME_URL
    });
  } catch (e) {
    console.warn("[NexSion] Couldn't open the welcome page:", e);
  }
}

/* ---------------- session rescue ----------------
 * If this browser has been signed in before ("cs_owner_uid") but the stored
 * cloud session is missing or un-recoverable (revoked refresh token, wiped
 * storage…), the person used to be thrown to the sign-in gate and had to
 * visit the website by hand to get back in.
 * Instead: open the website ONCE in a minimized, unfocused window — the site
 * automatically re-pushes its own Firebase session through the
 * "nexsion-adopt-session" bridge (messaging works the same for any session,
 * pushed or re-pushed) — embrace it, then close the window. No click, no
 * visible tab.
 * Only started at browser start / extension load, and at most once per
 * cooldown, so it can never loop. A genuine fresh install has no owner
 * marker and never triggers it. */
const SESSION_RESCUE_URL = WEBSITE_ORIGIN + "/";
const SESSION_RESCUE_COOLDOWN_KEY = "cs_rescue_last";
const SESSION_RESCUE_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes between attempts
const SESSION_RESCUE_TIMEOUT_MS = 20000;
let rescueRunning = false;

async function maybeRescueSession() {
  if (rescueRunning) return;
  rescueRunning = true;
  try {
    if (await CloudSync.isSignedIn()) return;
    const keys = await chrome.storage.local.get(["cs_owner_uid", SESSION_RESCUE_COOLDOWN_KEY]);
    // A genuinely fresh install has no owner marker — never pop anything.
    if (!keys["cs_owner_uid"]) return;
    const now = Date.now();
    const last = keys[SESSION_RESCUE_COOLDOWN_KEY];
    if (typeof last === "number" && now - last < SESSION_RESCUE_COOLDOWN_MS) return;
    await chrome.storage.local.set({
      [SESSION_RESCUE_COOLDOWN_KEY]: now
    });
    const deadline = now + SESSION_RESCUE_TIMEOUT_MS;
    let rescueWindowId = null;
    try {
      // Minimized + unfocused: the page loads, sees its own signed-in Firebase
      // session and pushes it to this background through the bridge.
      const win = await chrome.windows.create({
        url: SESSION_RESCUE_URL,
        state: "minimized",
        focused: false
      });
      rescueWindowId = win?.id ?? null;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 750));
        if (await CloudSync.isSignedIn()) {
          // Success — remember it worked, drop the cooldown so a future
          // failure can retry on the very next start.
          await chrome.storage.local.remove(SESSION_RESCUE_COOLDOWN_KEY);
          break;
        }
      }
    } catch (e) {
      console.warn("[NexSion] Session rescue attempt failed:", e);
    }
    if (rescueWindowId != null) {
      try {
        await chrome.windows.remove(rescueWindowId);
      } catch {}
    }
    if (!(await CloudSync.isSignedIn())) {
      notify("NexSion couldn't auto-restore your sign-in",
        "Sign in once on nexsion.vercel.app (or inside NexSion) and this browser will get back in by itself. If you meant to stay signed out, that's fine — nothing was changed.");
    }
  } catch (e) {
    console.warn("[NexSion] Session rescue failed:", e);
  } finally {
    rescueRunning = false;
  }
}

chrome.runtime.onInstalled.addListener(details => {
  scheduleBackgroundAlarms();
  (async () => {
    try {
      await Store.ensureSeeded();
      await CloudSync.adoptLegacyOwner();
    } catch (e) {
      console.warn("[NexSion] First-run setup failed:", e);
    }
    await rebuildContextMenu();
    await reconcileRemindersInBackground();
    maybeRescueSession();
  })();
  if (details && details.reason === "install") openWelcomePage();
});

chrome.runtime.onStartup.addListener(() => {
  scheduleBackgroundAlarms();
  rebuildContextMenu();
  reconcileRemindersInBackground();
  CloudSync.flushIfDirty().catch(() => {});
  maybeRescueSession();
});

chrome.commands.onCommand.addListener(command => {
  if (command === "quick-save") quickSaveActiveTab().catch(e => {
    console.warn("[NexSion] Quick save failed:", e);
    notify("Couldn't save", "Something went wrong — please try again.");
  });
});

/* ---------------- messages from NexSion's own pages ---------------- */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id && sender.id !== chrome.runtime.id) return;
  const reply = promise => {
    promise.then(r => sendResponse({
      ok: true,
      ...(r && typeof r === "object" ? r : {})
    })).catch(e => {
      console.warn("[NexSion] Message handler failed:", message?.type, e);
      sendResponse({
        ok: false,
        error: e?.message || "Something went wrong"
      });
    });
    return true; // keep the channel open for the async reply
  };
  switch (message?.type) {
    case "quick-save":
      return reply(quickSaveActiveTab().then(r => {
        if (!r.ok) throw new Error(r.error || "Couldn't save this page.");
        return {
          duplicate: !!r.duplicate
        };
      }));
    case "nexsion-finish-update":
      return reply(finishUpdateAndReload());
    case "nexsion-check-for-update":
      return reply(runBackgroundUpdateCheck());
    case "boards-changed":
      rebuildContextMenu();
      return;
    default:
      return;
  }
});

/* ---------------- shared-link import ---------------- */
const IMPORT_MAX_LINKS = 5000;
const IMPORT_MAX_BOARDS = 200;

function cleanText(v, max, fallback = "") {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : fallback;
}

function cleanLinks(list, budget) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const l of list) {
    if (out.length >= budget) break;
    if (!l || typeof l.url !== "string" || l.url.length > 4096 || !/^https?:\/\//i.test(l.url)) continue;
    out.push({
      title: cleanText(l.title, 500, l.url),
      url: l.url,
      description: cleanText(l.description, 2000)
    });
  }
  return out;
}

/**
 * Imports a shared-link payload straight into local storage — no code, no
 * clipboard. Two shapes, matching what CloudSync.createShareLink() /
 * Store.exportPageData() produce:
 *   - board share: { kind: "board", board: {name}, links: [...] }
 *       -> targetPageId picks an existing page, or "__new__" for a fresh one.
 *   - page share:  { page: {name}, boards: [{name, links}, ...] }
 *       -> always becomes a brand-new page.
 * Everything coming in is treated as untrusted and cleaned.
 */
async function importSharedPayload({
  payload,
  targetPageId
}) {
  if (!payload || typeof payload !== "object") throw new Error("Nothing to import");

  if (payload.kind === "board" && payload.board && Array.isArray(payload.links)) {
    let pageId = targetPageId;
    let pageName = null;
    if (!pageId || pageId === "__new__") {
      const page = await Store.addPage(cleanText(payload.board.name, 200, "Imported Board"));
      pageId = page.id;
      pageName = page.name;
    } else {
      const pages = await Store.getPages();
      if (!pages.some(p => p.id === pageId)) throw new Error(
        "That page no longer exists — refresh and pick another.");
    }
    const board = await Store.addBoard(pageId, cleanText(payload.board.name, 200, "Untitled Board"));
    const links = cleanLinks(payload.links, IMPORT_MAX_LINKS);
    await Store.addItems(board.id, links);
    return {
      kind: "board",
      pageId,
      pageName,
      boardName: board.name,
      linksAdded: links.length
    };
  }

  if (payload.page && Array.isArray(payload.boards)) {
    const page = await Store.addPage(cleanText(payload.page.name, 200, "Imported Page"));
    let boardsAdded = 0,
      linksAdded = 0;
    for (const b of payload.boards.slice(0, IMPORT_MAX_BOARDS)) {
      if (!b || typeof b !== "object") continue;
      const color = /^#[0-9a-f]{3,8}$/i.test(b.color || "") ? b.color : undefined;
      const column = Number.isInteger(b.column) && b.column >= 0 && b.column < 12 ? b.column : 0;
      const board = await Store.addBoard(page.id, cleanText(b.name, 200, "Untitled Board"), color, column);
      boardsAdded++;
      const links = cleanLinks(b.links, IMPORT_MAX_LINKS - linksAdded);
      await Store.addItems(board.id, links);
      linksAdded += links.length;
    }
    return {
      kind: "page",
      pageId: page.id,
      pageName: page.name,
      boardsAdded,
      linksAdded
    };
  }

  throw new Error("Unrecognized share format");
}

/* ---------------- website <-> extension bridge ----------------
 * Only reachable from origins listed in manifest.json's
 * "externally_connectable" (the NexSion website) — and re-checked here as
 * defence in depth. Lets the website:
 *   - ask whether this browser already has a signed-in session
 *     ("nexsion-get-auth-state");
 *   - push a session it just created ("nexsion-adopt-session");
 *   - tell the extension the website signed out ("nexsion-sign-out");
 *   - list pages / import a shared board or page / open Settings → Updates.
 * All respond asynchronously, hence `return true`.
 * ----------------------------------------------------------------------- */
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return;
  const origin = sender.origin || (sender.url ? new URL(sender.url).origin : "");
  if (origin !== WEBSITE_ORIGIN) return;

  const respond = (promise, shape = r => r) => {
    promise.then(r => sendResponse({
      ok: true,
      ...shape(r)
    })).catch(e => {
      console.warn("[NexSion] External message failed:", message.type, e);
      sendResponse({
        ok: false,
        error: e?.message || "Something went wrong"
      });
    });
    return true;
  };

  switch (message.type) {
    case "nexsion-get-auth-state":
      Store.getUser().then(user => sendResponse({
        signedIn: !!user,
        user: user || null
      })).catch(() => sendResponse({
        signedIn: false,
        user: null
      }));
      return true;

    case "nexsion-adopt-session":
      return respond(CloudSync.adoptExternalSession(message.session, message.profile).then(() => {
        rebuildContextMenu();
        broadcast({
          type: "nexsion-data-changed"
        });
      }).catch(e => {
        // A refused/broken website sign-in used to be invisible: the site only
        // logs it, and no NexSion tab is open to show anything. Explain the
        // reason where the person can actually see it, then pass it on.
        notify("NexSion couldn't sign in from the website",
          e?.message || "Something went wrong — try again, or sign in inside NexSion.");
        throw e;
      }));

    case "nexsion-get-pages":
      return respond(Store.getPages(), pages => ({
        pages: pages.map(p => ({
          id: p.id,
          name: p.name
        }))
      }));

    case "nexsion-import-share":
      return respond(importSharedPayload(message).then(result => {
        rebuildContextMenu();
        broadcast({
          type: "nexsion-data-changed"
        });
        return result;
      }));

    case "nexsion-open-settings-updates":
      return respond(openUpdatesTab());

    case "nexsion-sign-out":
      return respond(CloudSync.signOutExternal().then(() => broadcast({
        type: "nexsion-data-changed"
      })));

    default:
      return;
  }
});

handlePendingPostUpdateSwap().catch(e => console.warn("[NexSion] Post-update tab swap failed:", e));
