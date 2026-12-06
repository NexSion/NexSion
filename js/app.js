console.log("[NexSion] build " + chrome.runtime.getManifest().version + " — newtab.html loaded at " + new Date().toLocaleTimeString());
const boardTpl = document.getElementById("boardTemplate"),
  itemTpl = document.getElementById("itemTemplate"),
  pagesListEl = document.getElementById("pagesList"),
  boardsRowEl = document.getElementById("boardsRow"),
  toastEl = document.getElementById("toast"),
  appEl = document.getElementById("app"),
  workspaceEl = document.getElementById("workspace");
let state = {
    pages: [],
    boards: [],
    items: [],
    activePageId: null,
    settings: {}
  },
  hasRenderedOnce = !1;

// UX fix: toasts can now carry an inline "Undo" action. Pass onUndo to enable it.
function toast(message, onUndo) {
  toastEl.textContent = "";
  const label = document.createElement("span");
  label.textContent = message;
  toastEl.appendChild(label);

  let lifespan = 1800;
  if (typeof onUndo === "function") {
    lifespan = 6000; // give the user time to actually react
    const undoBtn = document.createElement("button");
    undoBtn.className = "toast-undo";
    undoBtn.type = "button";
    undoBtn.textContent = "Undo";
    undoBtn.addEventListener("click", async () => {
      clearTimeout(toast._t);
      toastEl.classList.remove("show");
      try {
        await onUndo();
      } catch (err) {
        console.warn("Undo failed:", err);
      }
    });
    toastEl.appendChild(undoBtn);
  }

  toastEl.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toastEl.classList.remove("show"), lifespan);
}

// Perceived-speed fix: paint placeholder boards immediately instead of a blank
// screen while storage/cloud data loads on first open.
function showBoardsSkeleton(count = 3) {
  if (hasRenderedOnce || !boardsRowEl || boardsRowEl.children.length) return;
  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const card = document.createElement("div");
    card.className = "skeleton-board";
    card.setAttribute("aria-hidden", "true");
    card.innerHTML =
      '<div class="skeleton-line title"></div><div class="skeleton-line"></div>' +
      '<div class="skeleton-line short"></div><div class="skeleton-line"></div>';
    frag.appendChild(card);
  }
  boardsRowEl.appendChild(frag);
}

function faviconFor(e, t) {
  if (t) return t;
  try {
    const t = new URL(chrome.runtime.getURL("/_favicon/"));
    return t.searchParams.set("pageUrl", e), t.searchParams.set("size", "32"), t.toString()
  } catch {
    return ""
  }
}

function faviconFallbackFor(e) {
  try {
    return new URL(e).origin + "/favicon.ico"
  } catch {
    return ""
  }
}

function wireFaviconFallback(e, t) {
  e.dataset.fbStage = "0", e.addEventListener("error", function a() {
    "0" === e.dataset.fbStage ? (e.dataset.fbStage = "1", e.src = faviconFallbackFor(t)) : (e
      .removeEventListener("error", a), e.style.visibility = "hidden")
  })
}

function normalizeUrl(e) {
  const t = (e || "").trim();
  return t ? /^https?:\/\//i.test(t) ? t : "https://" + t : ""
}

function openModal(e) {
  document.getElementById(e).classList.remove("hidden")
}

function closeModal(e) {
  document.getElementById(e).classList.add("hidden")
}

// ---- Crash/stuck recovery -------------------------------------------------
// Root problem this fixes: a thrown error during startup (or a network call
// that hangs forever — see the fetchWithTimeout fix in cloudSync.js) used to
// leave the page on a blank black screen with literally nothing visible and
// no way to recover except going to chrome://extensions and reloading or
// re-unpacking the extension by hand. Now: any uncaught error anywhere on
// the page, OR startup simply not finishing within 8s, shows a small
// recoverable banner instead — one click reloads the tab, no extensions-page
// surgery needed.
let startupSettled = !1;
let recoveryBannerShown = !1;

// The banner is a safety net for a page that is BLANK or STUCK. If boards (or the sign-in
// screen) are on screen the app is alive, and a stray error shouldn't tell people it broke.
function appLooksAlive() {
  try {
    return !!document.querySelector("#boardsRow .board") || !!document.querySelector(
      "#authGate:not(.hidden) .auth-gate-card")
  } catch {
    return !1
  }
}

function showRecoveryBanner(reason) {
  if (recoveryBannerShown) return;
  recoveryBannerShown = !0;
  console.error("[NexSion] Showing recovery banner:", reason);
  const detail = String(reason && (reason.stack || reason.message) || reason || "").split("\n").slice(0, 3).join(
    " · ").slice(0, 280);
  const style = document.createElement("style");
  style.textContent = `
    #nexsionRecoveryBanner {
      position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
      z-index: 99999; display: flex; align-items: center; gap: 14px;
      background: rgba(22,14,18,0.94); border: 1px solid rgba(255,107,107,0.4);
      color: #f5f5f5; padding: 14px 18px; border-radius: 12px;
      font: 13.5px -apple-system, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 14px 34px rgba(0,0,0,0.45); max-width: 92vw;
    }
    #nexsionRecoveryBanner button {
      appearance: none; border: 0; border-radius: 8px; padding: 8px 14px;
      font: inherit; font-weight: 700; cursor: pointer;
      background: #3b9eff; color: #04101c; flex: none;
    }
  `;
  document.head.appendChild(style);
  const banner = document.createElement("div");
  banner.id = "nexsionRecoveryBanner";
  const msg = document.createElement("div");
  msg.innerHTML = '<span>⚠️ NexSion ran into a problem loading. A reload usually fixes it.</span>';
  if (detail) {
    // the actual reason, so a screenshot of this banner is enough to track the bug down
    const small = document.createElement("div");
    small.style.cssText = "margin-top:5px;font-size:11px;opacity:.65;max-width:520px;word-break:break-word;user-select:text";
    small.textContent = detail;
    msg.appendChild(small)
  }
  const btn = document.createElement("button");
  btn.textContent = "Reload";
  btn.addEventListener("click", () => location.reload());
  banner.append(msg, btn);
  document.body.appendChild(banner);
}

// Browser noise and user cancellations used to trigger the scary "problem loading"
// banner too (ResizeObserver warnings, a cancelled sign-in popup, a closed port…).
function isBenignError(err) {
  const msg = String((err && err.message) || err || "");
  return /ResizeObserver loop|^Script error\.?$|AbortError|did not approve|cancell?ed|Could not establish connection|message port closed|Extension context invalidated/i
    .test(msg);
}
window.addEventListener("error", e => {
  if (isBenignError(e.error || e.message)) return;
  if (appLooksAlive()) return void console.error("[NexSion] Runtime error (the page is still working):", e.error || e
    .message);
  showRecoveryBanner(e.error || e.message)
});
window.addEventListener("unhandledrejection", e => {
  if (isBenignError(e.reason)) return;
  console.error("[NexSion] Unhandled promise rejection:", e.reason);
  // A failed background task after startup isn't a reason to tell the person the page is broken.
  if (!startupSettled && !appLooksAlive()) showRecoveryBanner(e.reason)
});
const confirmMessageEl = document.getElementById("confirmMessage"),
  confirmYesBtn = document.getElementById("confirmYesBtn"),
  confirmNoBtn = document.getElementById("confirmNoBtn");

// Only one confirmation can be pending. If it's dismissed some other way (Escape,
// or another confirm opening on top of it) it MUST resolve to "no" and drop its
// listeners — otherwise a later "Yes" click also fires the old one's handler and
// quietly performs a delete the person had already backed out of.
let cancelPendingConfirm = null;

function showConfirm(e, t = "Delete") {
  if (cancelPendingConfirm) cancelPendingConfirm();
  return new Promise(a => {
    function n() {
      cancelPendingConfirm = null, closeModal("confirmModal"), confirmYesBtn.removeEventListener(
        "click", o), confirmNoBtn.removeEventListener("click", d)
    }

    function o() {
      n(), a(!0)
    }

    function d() {
      n(), a(!1)
    }
    cancelPendingConfirm = d;
    confirmMessageEl.textContent = e, confirmYesBtn.textContent = t, openModal("confirmModal"),
      confirmYesBtn.addEventListener("click", o), confirmNoBtn.addEventListener("click", d)
  })
}
let seededThisSession = false;
async function loadAll() {
  // Seeding/migrating is a startup job. Re-running it on every refresh was wasted
  // work, and could re-create the starter page in the middle of a cloud pull.
  if (!seededThisSession) {
    await Store.ensureSeeded();
    seededThisSession = true;
  }
  state.pages = await Store.getPages(), state.boards = await Store
    .getBoards(), state.items = await Store.getAllItems(), state.settings = await Store
    .getSettings(), (typeof selectedItemIds !== "undefined" && selectedItemIds.size && (function() {
      const live = new Set(state.items.map(i => i.id));
      [...selectedItemIds].forEach(id => live.has(id) || selectedItemIds.delete(id));
    })()), state.activePageId && state.pages.find(e => e.id === state.activePageId) || (
      state.activePageId = state.pages[0]?.id || null), appEl.classList.toggle("privacy", !!state
      .settings.privacyMode), appEl.classList.toggle("performance-mode", !!state.settings
      .performanceMode), bgCanvasEl.classList.toggle("performance-mode", !!state.settings
      .performanceMode), document.documentElement.dataset.theme = state.settings.theme || "dark",
    // Mirror the theme for js/bootPaint.js so the next new tab never flashes the wrong one.
    self.WallpaperManager?.bootCacheSet({
      theme: document.documentElement.dataset.theme
    })
}
// Performance fix: bulk actions (e.g. restoring 20 links) fired refresh() once per
// item, stacking full re-renders. Concurrent calls now share a single in-flight
// pass, and one extra pass is queued if changes landed while it was running.
let refreshInFlight = null;
let refreshQueued = false;

async function refresh() {
  if (refreshInFlight) {
    refreshQueued = true;
    return refreshInFlight;
  }
  refreshInFlight = (async () => {
    try {
      await refreshNow();
    } finally {
      refreshInFlight = null;
    }
    if (refreshQueued) {
      refreshQueued = false;
      await refresh();
    }
  })();
  return refreshInFlight;
}

// Cold-start gate (js/bootGate.js): while the "getting everything ready" screen is up, bootPhaseHook
// labels the real phases of this refresh. It is null on every normal refresh, so nothing changes there.
let bootPhaseHook = null;
const bootPhase = id => bootPhaseHook ? bootPhaseHook(id) : undefined;

async function refreshNow() {
  await bootPhase("boards");
  await loadAll(), rebuildWallpaperCatalog(), renderPages(), await renderBoards();
  await bootPhase("wallpaper");
  await applyWallpaper();
  // Only while the gate is up: let the wallpaper actually show its first frame (max 5s) before
  // revealing the page, so it never opens on a bare background that pops in a second later.
  bootPhaseHook && await waitWallpaperReady(5000);
  await bootPhase("custom");
  applyAccentColor(), renderWidgetsBar(), reconcileReminders();
  try {
    chrome.runtime.sendMessage({
      type: "boards-changed"
    }).catch(() => {})
  } catch {}
}

function reconcileReminders() {
  const e = Date.now(),
    wanted = new Set();
  state.items.forEach(t => {
    if (!t.remindAt) return;
    const a = new Date(t.remindAt).getTime();
    if (a > e) {
      wanted.add("remind:" + t.id);
      chrome.alarms.create("remind:" + t.id, {
        when: a
      })
    }
  });
  // An alarm whose reminder was removed/edited/deleted must not still fire.
  chrome.alarms.getAll().then(all => all.forEach(al => {
    if (al.name.startsWith("remind:") && !wanted.has(al.name)) chrome.alarms.clear(al.name)
  })).catch(() => {})
}

function renderPages() {
  pagesListEl.innerHTML = "", state.pages.forEach(e => {
    const t = document.createElement("div");
    t.className = "pill" + (e.id === state.activePageId ? " active" : ""), t.dataset.pageId = e
      .id;
    const a = document.createElement("span");
    a.className = "page-pill-input", a.textContent = e.name, t.appendChild(a);
    const n = document.createElement("button");
    n.className = "page-pill-chevron", n.textContent = "▾", n.title = "Page options", t
      .appendChild(n);
    const o = document.createElement("div");
    o.className = "page-pill-dropdown hidden", o.innerHTML =
      `\n      <button class="board-menu-item page-rename-btn">Rename</button>\n      <button class="board-menu-item page-share-btn">Share Page</button>\n      ${state.pages.length>1?'<button class="board-menu-item board-menu-delete page-delete-btn">Delete</button>':""}\n    `,
      t.appendChild(o), t.addEventListener("click", async a => {
        a.target.closest(".page-pill-chevron") || a.target.closest(".page-pill-dropdown") ||
          t.querySelector("input") || (state.activePageId = e.id, renderPages(),
            await renderBoards())
      }), n.addEventListener("click", e => {
        e.stopPropagation(), document.querySelectorAll(".page-pill-dropdown").forEach(e => {
          e !== o && e.classList.add("hidden")
        }), o.classList.toggle("hidden"), n.classList.toggle("open", !o.classList.contains(
          "hidden"))
      }), o.querySelector(".page-rename-btn").addEventListener("click", n => {
        n.stopPropagation(), o.classList.add("hidden"), startPageRename(t, a, e)
      }), o.querySelector(".page-share-btn").addEventListener("click", async t => {
        t.stopPropagation(), o.classList.add("hidden"), await sharePage(e.id)
      });
    const d = o.querySelector(".page-delete-btn");
    d && d.addEventListener("click", async t => {
      t.stopPropagation(), o.classList.add("hidden"), await showConfirm(
        `Delete page "${e.name}" and all its boards?`) && (await Store.deletePage(e.id),
        state.activePageId = null, await refresh())
    }), pagesListEl.appendChild(t)
  })
}

function startPageRename(e, t, a) {
  const n = document.createElement("input");
  n.className = "page-pill-input", n.value = a.name, n.readOnly = !1, t.replaceWith(n), n.focus(), n
    .select(), n.addEventListener("click", e => e.stopPropagation()), n.addEventListener("blur",
      async () => {
        const e = n.value.trim();
        e && e !== a.name && await Store.renamePage(a.id, e), await refresh()
      }), n.addEventListener("keydown", e => {
      "Enter" === e.key && n.blur(), "Escape" === e.key && (n.value = a.name, n.blur())
    })
}
// Links coming from imports / cloud / shared boards are untrusted. Only plain web
// URLs may ever become an <a href> or be handed to window.open().
function safeHref(u) {
  try {
    return ["http:", "https:", "ftp:", "file:"].includes(new URL(u).protocol) ? u : ""
  } catch {
    return ""
  }
}
const MAX_SHARE_CODE_BYTES = 8 * 1024 * 1024;
// Reads a gzip stream but gives up past a size cap, so a tiny malicious "share
// code" can't inflate into gigabytes and freeze the tab.
async function gunzipCapped(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const {
      done,
      value
    } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_SHARE_CODE_BYTES) {
      reader.cancel().catch(() => {});
      throw new Error("This share code is too large to import.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  chunks.forEach(c => {
    out.set(c, off);
    off += c.length;
  });
  return out
}
async function encodeShareCode(e) {
  const t = new TextEncoder().encode(JSON.stringify(e)),
    a = new Blob([t]).stream().pipeThrough(new CompressionStream("gzip")),
    n = new Uint8Array(await new Response(a).arrayBuffer());
  let o = "";
  for (let e = 0; e < n.length; e++) o += String.fromCharCode(n[e]);
  const d = btoa(o),
    r = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(d)),
    l = Array.from(new Uint8Array(r)).slice(0, 4).map(e => e.toString(16).padStart(2, "0")).join(
      "");
  return `NXS2:${d}:${l}`
}
async function decodeShareCode(e) {
  const t = (e || "").replace(/\s+/g, "").replace(/[`'"]/g, "");
  if (t.startsWith("NXS2:")) {
    const e = t.slice(5),
      a = e.lastIndexOf(":");
    if (-1 === a) throw new Error(
      "This code looks incomplete — make sure you copied the whole thing.");
    const n = e.slice(0, a),
      o = e.slice(a + 1),
      d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(n)),
      r = Array.from(new Uint8Array(d)).slice(0, 4).map(e => e.toString(16).padStart(2, "0"))
      .join("");
    if (r !== o) throw new Error(
      "This code looks corrupted or incomplete — ask them to resend it.");
    let l;
    try {
      l = atob(n)
    } catch {
      throw new Error("This code looks corrupted — ask them to resend it.")
    }
    const s = new Uint8Array(l.length);
    for (let e = 0; e < l.length; e++) s[e] = l.charCodeAt(e);
    const c = await gunzipCapped(s);
    return JSON.parse(new TextDecoder().decode(c))
  }
  if (t.startsWith("NXS1:")) {
    const e = t.slice(5);
    try {
      return JSON.parse(decodeURIComponent(escape(atob(e))))
    } catch {
      throw new Error("This code looks corrupted — ask them to resend it.")
    }
  }
  throw new Error("That doesn't look like a NexSion share code.")
}
let currentShareCode = "";
let currentShareLink = "";

// Practical URL length ceilings for wa.me/t.me share links before mobile
// browsers or the receiving app start truncating the message silently. Well
// under the ~2000 char safety margin most browsers/OSes share, leaving room
// for the surrounding "Check out this NexSion page…" text.
const SHARE_CODE_SAFE_LENGTH = 1500;

function countShareContents(payload) {
  if (Array.isArray(payload.boards)) {
    // Page export: { boards: [{ links: [...] }, ...] }
    const linkCount = payload.boards.reduce((sum, b) => sum + (b.links?.length || 0), 0);
    return { boardCount: payload.boards.length, linkCount };
  }
  // Board export: { links: [...] }
  return { boardCount: 1, linkCount: payload.links?.length || 0 };
}

// Shared by sharePage() and shareBoard(): populates the share modal with a
// content preview, the encoded code, and enables/disables the messaging
// shortcuts based on whether the code is safely short enough for a URL.
async function presentShareModal(payload, title) {
  const { boardCount, linkCount } = countShareContents(payload);
  // A link made for a previous board/page must never be what WhatsApp/Telegram/Share send for this one.
  currentShareLink = "";

  document.getElementById("shareCodePageName").textContent = title;

  const linkLabel = `${linkCount} link${linkCount === 1 ? "" : "s"}`;
  const boardLabel = boardCount > 1 ? `${boardCount} boards • ` : "";
  document.getElementById("shareCodeSummary").innerHTML =
    `<span class="share-code-icon">🔗</span><span>${boardLabel}${linkLabel}</span>`;

  // Link-only sharing: no code is ever generated or shown here. Whoever opens
  // the link gets a one-click "Add to NexSion" — nothing to copy or paste.
  document.getElementById("shareCodeBox")?.classList.add("hidden");
  document.getElementById("copyShareCodeBtn")?.classList.add("hidden");
  document.getElementById("shareCodeSizeWarning")?.classList.add("hidden");

  const linkBox = document.getElementById("shareLinkBox"),
    getLinkBtn = document.getElementById("getShareLinkBtn"),
    whatsAppBtn = document.getElementById("shareCodeWhatsAppBtn"),
    telegramBtn = document.getElementById("shareCodeTelegramBtn"),
    nativeBtn = document.getElementById("shareCodeNativeBtn");

  whatsAppBtn.classList.remove("hidden");
  telegramBtn.classList.remove("hidden");

  async function generateLink({ silent } = {}) {
    getLinkBtn.disabled = !0, getLinkBtn.textContent = "Creating link…";
    try {
      currentShareLink = await CloudSync.createShareLink(payload, title);
      linkBox.value = currentShareLink;
      if (!silent) {
        try {
          await navigator.clipboard.writeText(currentShareLink);
          toast("Link created and copied to clipboard");
        } catch {
          toast("Link created — copy it above");
        }
      }
      getLinkBtn.textContent = "Get New Link";
    } catch (err) {
      linkBox.value = "";
      toast(err.message || "Couldn't create the share link");
      getLinkBtn.textContent = "Get Shareable Link";
    } finally {
      getLinkBtn.disabled = !1;
    }
  }

  getLinkBtn.onclick = () => generateLink();

  if (navigator.share) {
    nativeBtn.classList.remove("hidden");
    nativeBtn.onclick = async () => {
      if (!currentShareLink) await generateLink({ silent: !0 });
      if (!currentShareLink) return;
      try {
        await navigator.share({
          title: `NexSion — ${title}`,
          text: `Check out "${title}" on NexSion:`,
          url: currentShareLink,
        });
      } catch (e) {
        if (e?.name !== "AbortError") console.warn("Native share failed:", e);
      }
    };
  } else {
    nativeBtn.classList.add("hidden");
  }

  openModal("shareCodeModal");
  linkBox.value = "Creating link…";
  await generateLink({ silent: !0 });
  linkBox.select();
}

async function sharePage(e) {
  const t = await Store.exportPageData(e);
  if (!t) return;
  await presentShareModal(t, t.page.name);
}
async function shareBoard(e) {
  const t = state.boards.find(t => t.id === e);
  if (!t) return;
  const a = state.items.filter(e => e.boardId === t.id).sort((e, t) => e.order - t.order).map(e =>
      ({
        title: e.title,
        url: e.url,
        description: e.description || ""
      })),
    n = {
      exportedFrom: "NexSion",
      kind: "board",
      board: {
        name: t.name
      },
      links: a
    };
  await presentShareModal(n, t.name);
}

function computeColumnCount() {
  // keep in step with css/glass.css: 280px columns, 22px gaps, 80px workspace
  // padding. Widgets are deliberately NOT part of this — the boards lay out
  // exactly the same whether widgets are on or off (they never move because
  // of widgets; the widget zone is an overlay on the free space).
  const e = Math.min(workspaceEl.clientWidth - 80, 1260);
  return Math.max(1, Math.floor((e + 22) / 302));
}
async function ensureColumnsAssigned(e, t) {
  if (!e.some(e => void 0 === e.column || null === e.column)) return {
    boards: state.boards,
    persisted: !0
  };
  const a = e.slice().sort((e, t) => (e.order || 0) - (t.order || 0)),
    n = Array.from({
      length: t
    }, () => []);
  a.forEach((e, a) => n[a % t].push(e.id));
  try {
    return await Store.applyBoardLayout(state.activePageId, n), {
      boards: await Store.getBoards(),
      persisted: !0
    }
  } catch (e) {
    return console.error("Column migration failed, rendering without persisting:", e), {
      boards: state.boards.map(e => {
        if (e.pageId !== state.activePageId) return e;
        const n = a.findIndex(t => t.id === e.id);
        return -1 === n ? e : {
          ...e,
          column: n % t,
          order: Math.floor(n / t)
        }
      }),
      persisted: !1
    }
  }
}
async function moveBoardToColumn(e, t, a) {
  const n = computeColumnCount(),
    o = Array.from({
      length: n
    }, () => []);
  boardsRowEl.querySelectorAll(".board-column").forEach((t, a) => {
    Array.from(t.querySelectorAll(".board")).forEach(t => {
      t.dataset.boardId !== e && o[a].push(t.dataset.boardId)
    })
  }), o[t].splice(a, 0, e);
  try {
    await Store.applyBoardLayout(state.activePageId, o)
  } catch (e) {
    return console.error("Couldn't save the new board position:", e), void toast(
      "Couldn't save that move — try again")
  }
  await refresh()
}
async function renderBoards() {
  try {
    const e = computeColumnCount();
    let t = state.boards.filter(e => e.pageId === state.activePageId);
    if (t.some(e => void 0 === e.column || null === e.column)) {
      const a = await ensureColumnsAssigned(t, e);
      state.boards = a.boards, a.persisted || toast(
          "Showing your boards (couldn't save layout — storage may be full)"), t = state.boards
        .filter(e => e.pageId === state.activePageId)
    }
    const a = Array.from({
      length: e
    }, () => []);
    t.forEach(t => {
      const n = Math.max(0, Math.min(e - 1, t.column || 0));
      a[n].push(t)
    }), a.forEach(e => e.sort((e, t) => e.order - t.order));
    const n = document.createDocumentFragment();
    a.forEach((e, t) => {
      const a = document.createElement("div");
      a.className = "board-column", a.dataset.column = t, e.forEach((e, t) => {
        a.appendChild(buildBoardNode(e, t))
      }), a.appendChild(buildAddBoardTile(t)), a.addEventListener("dragover", e => {
        e.dataTransfer.types.includes("text/board-id") && (e.preventDefault(), a.classList
          .add("drag-over-column"))
      }), a.addEventListener("dragleave", e => {
        e.target === a && a.classList.remove("drag-over-column")
      }), a.addEventListener("drop", async n => {
        if (!n.dataTransfer.types.includes("text/board-id")) return;
        n.preventDefault(), a.classList.remove("drag-over-column");
        const o = n.dataTransfer.getData("text/board-id");
        await moveBoardToColumn(o, t, e.length)
      }), n.appendChild(a)
    }), boardsRowEl.innerHTML = "", boardsRowEl.appendChild(n), hasRenderedOnce = !0
  } catch (e) {
    console.error("renderBoards failed, keeping previous view:", e), toast(
      "Something went wrong showing your boards — check the console")
  }
}

function buildBoardNode(e, t) {
  const a = boardTpl.content.firstElementChild.cloneNode(!0);
  a.dataset.boardId = e.id, a.draggable = !1, hasRenderedOnce || (a.classList.add("board-enter"), a
    .style.animationDelay = 45 * Math.min(t, 6) + "ms");
  const n = a.querySelector(".board-title");
  n.value = e.name, n.readOnly = !0, n.addEventListener("blur", async () => {
    n.readOnly = !0, n.value.trim() && n.value !== e.name && (await Store.renameBoard(e.id, n
      .value.trim()), await refresh())
  }), n.addEventListener("keydown", e => {
    "Enter" === e.key && n.blur()
  }), a.querySelector(".board-head").addEventListener("mousedown", e => {
    e.target.closest("button") || e.target.closest(".board-menu-dropdown") || (a.draggable = !0,
      document.addEventListener("mouseup", function t() {
        a.draggable = !1, document.removeEventListener("mouseup", t)
      }, {
        once: !0
      }))
  });
  const o = a.querySelector(".board-menu-btn"),
    d = a.querySelector(".board-menu-dropdown");
  o.addEventListener("click", e => {
    e.stopPropagation(), document.querySelectorAll(".board-menu-dropdown").forEach(e => {
      e !== d && e.classList.add("hidden")
    }), d.classList.toggle("hidden")
  }), a.querySelector(".board-menu-rename").addEventListener("click", e => {
    e.stopPropagation(), d.classList.add("hidden"), n.readOnly = !1, n.focus(), n.select()
  }), a.querySelector(".board-menu-share").addEventListener("click", async t => {
    t.stopPropagation(), d.classList.add("hidden"), await shareBoard(e.id)
  }), a.querySelector(".board-menu-delete").addEventListener("click", async t => {
    t.stopPropagation(), d.classList.add("hidden"), await showConfirm(
      `Delete board "${e.name}" and all its links? This can't be undone.`) && (await Store
      .deleteBoard(e.id), await refresh())
  }), a.querySelector(".board-add-item-btn").addEventListener("click", () => {
    "checklist" === e.type ? startChecklistQuickAdd(a, e.id) : openBookmarkModal({
      mode: "add",
      boardId: e.id
    })
  });
  const r = a.querySelector(".board-items"),
    l = state.items.filter(t => t.boardId === e.id).sort((e, t) => e.order - t.order);
  return "checklist" === e.type ? l.forEach(t => r.appendChild(renderChecklistRow(t, e.id))) : l
    .forEach(e => r.appendChild(renderItem(e))), a.addEventListener("dragstart", t => {
      t.target === a && (t.dataTransfer.setData("text/board-id", e.id), a.classList.add(
        "dragging"))
    }), a.addEventListener("dragend", e => {
      e.target === a && (a.classList.remove("dragging"), a.draggable = !1)
    }), a.addEventListener("dragover", e => {
      e.dataTransfer.types.includes("text/board-id") && (e.preventDefault(), e.stopPropagation(),
          a.classList.add("drag-over-board")), e.dataTransfer.types.includes("text/item-id") && e
        .preventDefault()
    }), a.addEventListener("dragleave", () => a.classList.remove("drag-over-board")), a
    .addEventListener("drop", async t => {
      if (t.dataTransfer.types.includes("text/board-id")) {
        t.preventDefault(), t.stopPropagation(), a.classList.remove("drag-over-board");
        const n = t.dataTransfer.getData("text/board-id");
        if (n === e.id) return;
        const o = a.closest(".board-column"),
          d = Number(o.dataset.column),
          r = Array.from(o.querySelectorAll(".board")).indexOf(a);
        return void await moveBoardToColumn(n, d, r)
      }
      const n = t.dataTransfer.getData("text/item-id");
      n && (t.preventDefault(), await Store.moveItem(n, e.id, l.length), await refresh())
    }), a
}
let addBoardTargetColumn = 0;

function buildAddBoardTile(e) {
  const t = document.createElement("div"),
    a = document.createElement("button");
  return a.className = "add-board-tile", a.textContent = "+ Add Board", t.appendChild(a), a
    .addEventListener("click", () => {
      addBoardTargetColumn = e;
      const t = document.getElementById("newBoardNameInput");
      t.value = "", document.querySelectorAll(".add-board-type-btn").forEach(e => e.classList
        .toggle("active", "links" === e.dataset.type)), openModal("addBoardModal"), t.focus()
    }), t
}

function renderChecklistRow(e, t) {
  const a = document.createElement("div");
  a.className = "checklist-row" + (e.checked ? " checked" : ""), a.dataset.itemId = e.id, a
    .draggable = !0;
  const n = document.createElement("input");
  n.type = "checkbox", n.className = "checklist-checkbox", n.checked = !!e.checked, n
    .addEventListener("change", async () => {
      await Store.updateItem(e.id, {
        checked: n.checked
      }), a.classList.toggle("checked", n.checked)
    });
  const o = document.createElement("span");
  o.className = "checklist-text", o.textContent = e.title, o.tabIndex = 0, o.addEventListener(
    "click", () => startChecklistEdit(a, o, e)), o.addEventListener("keydown", t => {
    "Enter" === t.key && startChecklistEdit(a, o, e)
  });
  const d = document.createElement("button");
  return d.className = "checklist-delete", d.title = "Delete", d.textContent = "×", d
    .addEventListener("click", async () => {
      await Store.deleteItem(e.id), await refresh()
    }), a.append(n, o, d), a.addEventListener("dragstart", t => {
      t.dataTransfer.setData("text/item-id", e.id), a.classList.add("dragging")
    }), a.addEventListener("dragend", () => a.classList.remove("dragging")), a.addEventListener(
      "dragover", e => {
        e.dataTransfer.types.includes("text/item-id") && (e.preventDefault(), a.classList.add(
          "drop-target"))
      }), a.addEventListener("dragleave", () => a.classList.remove("drop-target")), a
    .addEventListener("drop", async n => {
      if (!n.dataTransfer.types.includes("text/item-id")) return;
      n.preventDefault(), a.classList.remove("drop-target");
      const o = n.dataTransfer.getData("text/item-id");
      if (o === e.id) return;
      const d = a.closest(".board-items"),
        r = Array.from(d.querySelectorAll(".checklist-row"));
      await Store.moveItem(o, t, r.indexOf(a)), await refresh()
    }), a
}

function startChecklistEdit(e, t, a) {
  if (e.querySelector("input.checklist-edit-input")) return;
  const n = document.createElement("input");
  n.type = "text", n.className = "checklist-edit-input", n.value = a.title, t.replaceWith(n), n
    .focus(), n.select(), n.addEventListener("blur", async () => {
      const e = n.value.trim();
      e && e !== a.title && await Store.updateItem(a.id, {
        title: e
      }), await refresh()
    }), n.addEventListener("keydown", e => {
      "Enter" === e.key && n.blur(), "Escape" === e.key && (n.value = a.title, n.blur())
    })
}

function startChecklistQuickAdd(e, t) {
  const a = e.querySelector(".board-items");
  if (a.querySelector(".checklist-add-row")) return void a.querySelector(".checklist-add-row input")
    .focus();
  const n = document.createElement("div");
  n.className = "checklist-add-row", n.innerHTML =
    '<input type="text" placeholder="Add an item…" />', a.appendChild(n);
  const o = n.querySelector("input");
  o.focus();
  // `finished` stops the blur that fires when the input is removed (after Enter's
  // re-render, or on Escape) from adding the same item a second time — or from
  // adding it at all after Escape.
  let finished = !1;
  const d = async e => {
    if (finished) return;
    finished = !0;
    const a = o.value.trim();
    a ? (o.value = "", await Store.addItem({
      boardId: t,
      title: a,
      url: ""
    }), await refresh(), e && startChecklistQuickAdd(document.querySelector(
      `.board[data-board-id="${t}"]`), t)) : n.remove()
  };
  o.addEventListener("keydown", e => {
    "Enter" === e.key && d(!0), "Escape" === e.key && (finished = !0, n.remove())
  }), o.addEventListener("blur", () => d(!1))
}

function renderItem(e) {
  const t = itemTpl.content.firstElementChild.cloneNode(!0);
  t.dataset.itemId = e.id;
  const safe = safeHref(e.url);
  safe ? (t.href = safe, t.target = state.settings.openInNewTab ? "_blank" : "_self") : (t
    .removeAttribute("href"), t.addEventListener("click", e => e.preventDefault())), e.description && (t
    .title = e.description);
  const a = t.querySelector(".item-favicon");
  a.src = faviconFor(e.url, e.favicon), wireFaviconFallback(a, e.url), t.querySelector(
    ".item-title").textContent = e.title || e.url;
  const n = t.querySelector(".item-select-checkbox");
  return t.classList.toggle("selected", selectedItemIds.has(e.id)), n.checked = selectedItemIds.has(
      e.id), n.addEventListener("click", a => {
      a.preventDefault(), a.stopPropagation(), toggleItemSelection(e.id, t)
    }), t.addEventListener("click", a => {
      state.selectMode && (a.preventDefault(), toggleItemSelection(e.id, t))
    }), t.querySelector(".item-edit").addEventListener("click", t => {
      t.preventDefault(), t.stopPropagation(), openBookmarkModal({
        mode: "edit",
        boardId: e.boardId,
        item: e
      })
    }), t.querySelector(".item-delete").addEventListener("click", async t => {
      t.preventDefault(), t.stopPropagation(), await Store.deleteItems([e.id]), await refresh(),
        toast("Moved to Recently Deleted", async () => {
          await Store.restoreManyFromTrash([e.id]);
          await refresh();
          toast("Restored");
        })
    }), t.addEventListener("dragstart", a => {
      a.dataTransfer.setData("text/item-id", e.id), t.classList.add("dragging")
    }), t.addEventListener("dragend", () => t.classList.remove("dragging")), t.addEventListener(
      "dragover", e => {
        e.dataTransfer.types.includes("text/item-id") && (e.preventDefault(), e.stopPropagation(), t
          .classList.add("drop-target"))
      }), t.addEventListener("dragleave", () => t.classList.remove("drop-target")), t
    .addEventListener("drop", async a => {
      if (!a.dataTransfer.types.includes("text/item-id")) return;
      a.preventDefault(), a.stopPropagation(), t.classList.remove("drop-target");
      const n = a.dataTransfer.getData("text/item-id");
      if (n === e.id) return;
      const o = t.closest(".board"),
        d = o.dataset.boardId,
        r = Array.from(o.querySelectorAll(".item")).indexOf(t);
      await Store.moveItem(n, d, r), await refresh()
    }), t
}
const selectedItemIds = new Set,
  bulkBar = document.getElementById("bulkBar"),
  bulkCount = document.getElementById("bulkCount"),
  dockSelectModeBtn = document.getElementById("dockSelectMode");

function toggleItemSelection(e, t) {
  selectedItemIds.has(e) ? selectedItemIds.delete(e) : selectedItemIds.add(e), t.classList.toggle(
      "selected", selectedItemIds.has(e)), t.querySelector(".item-select-checkbox").checked =
    selectedItemIds.has(e), updateBulkBar()
}

function updateBulkBar() {
  const e = selectedItemIds.size;
  bulkCount.textContent = `${e} selected`, bulkBar.classList.toggle("hidden", 0 === e || !state
    .selectMode)
}

function exitSelectMode() {
  state.selectMode = !1, selectedItemIds.clear(), appEl.classList.remove("select-mode"),
    dockSelectModeBtn.classList.remove("active"), updateBulkBar(), document.querySelectorAll(
      ".item.selected").forEach(e => e.classList.remove("selected"))
}
dockSelectModeBtn.addEventListener("click", () => {
    state.selectMode = !state.selectMode, appEl.classList.toggle("select-mode", state.selectMode),
      dockSelectModeBtn.classList.toggle("active", state.selectMode), state.selectMode || (
        selectedItemIds.clear(), document.querySelectorAll(".item.selected").forEach(e => e
          .classList.remove("selected"))), updateBulkBar()
  }), document.getElementById("bulkCancelBtn").addEventListener("click", exitSelectMode), document
  .getElementById("bulkDeleteBtn").addEventListener("click", async () => {
    const e = Array.from(selectedItemIds);
    e.length && await showConfirm(
      `Move ${e.length} link${1===e.length?"":"s"} to Recently Deleted?`, "Delete") && (
      await Store.deleteItems(e), exitSelectMode(), await refresh(),
      toast(`${e.length} link${1===e.length?"":"s"} moved to Recently Deleted`, async () => {
        await Store.restoreManyFromTrash(e);
        await refresh();
        toast(`Restored ${e.length} link${1===e.length?"":"s"}`);
      }))
  }), document.getElementById("bulkShareBtn").addEventListener("click", async () => {
    const ids = Array.from(selectedItemIds);
    if (!ids.length) return;
    const selected = state.items.filter(i => ids.includes(i.id));
    const payload = {
      exportedFrom: "NexSion",
      kind: "board",
      board: {
        name: `${selected.length} selected link${selected.length === 1 ? "" : "s"}`
      },
      links: selected.map(i => ({
        title: i.title,
        url: i.url,
        description: i.description || ""
      }))
    };
    await presentShareModal(payload, `${selected.length} selected link${selected.length===1?"":"s"}`);
  }), document.getElementById("bulkMoveBtn").addEventListener("click", async () => {
    if (!selectedItemIds.size) return;
    const e = document.getElementById("bulkMoveBoardList");
    e.innerHTML = "";
    const t = await Store.getBoards(),
      a = await Store.getPages(),
      n = Object.fromEntries(a.map(e => [e.id, e.name]));
    t.forEach(t => {
      const a = document.createElement("button");
      a.className = "bulk-move-board-item", a.textContent =
        `${t.name} — ${n[t.pageId]||""}`, a.addEventListener("click", async () => {
          const e = Array.from(selectedItemIds),
            a = state.items.filter(e => e.boardId === t.id).length;
          for (let n = 0; n < e.length; n++) await Store.moveItem(e[n], t.id, a + n);
          closeModal("bulkMoveModal"), exitSelectMode(), await refresh(), toast(
            `Moved to "${t.name}"`)
        }), e.appendChild(a)
    }), openModal("bulkMoveModal")
  }), document.getElementById("closeBulkMoveModal").addEventListener("click", () => closeModal(
    "bulkMoveModal")), document.getElementById("bulkMoveModal").addEventListener("click", e => {
    "bulkMoveModal" === e.target.id && closeModal("bulkMoveModal")
  }), document.addEventListener("click", () => {
    document.querySelectorAll(".page-pill-dropdown").forEach(e => e.classList.add("hidden")),
      document.querySelectorAll(".page-pill-chevron").forEach(e => e.classList.remove("open"))
  }), document.addEventListener("click", () => {
    document.querySelectorAll(".board-menu-dropdown").forEach(e => e.classList.add("hidden"))
  }), document.addEventListener("mouseup", () => {
    document.querySelectorAll(".board[draggable='true']").forEach(e => {
      e.classList.contains("dragging") || (e.draggable = !1)
    })
  });
let resizeTimer = null;
async function confirmAddPage() {
  const e = document.getElementById("newPageNameInput"),
    t = e.value.trim();
  if (!t) return void e.focus();
  closeModal("addPageModal");
  const a = await Store.addPage(t);
  state.activePageId = a.id, await refresh()
}
window.addEventListener("resize", () => {
    clearTimeout(resizeTimer), resizeTimer = setTimeout(() => {
      renderBoards(), scheduleWidgetsZoneUpdate()
    }, 200)
  }), document.getElementById("addPageBtn").addEventListener("click", () => {
    const e = document.getElementById("newPageNameInput");
    e.value = "", openModal("addPageModal"), e.focus()
  }), document.getElementById("addPageConfirmBtn").addEventListener("click", confirmAddPage),
  document.getElementById("addPageCancelBtn").addEventListener("click", () => closeModal(
    "addPageModal")), document.getElementById("closeAddPageModal").addEventListener("click", () =>
    closeModal("addPageModal")), document.getElementById("addPageModal").addEventListener("click",
    e => {
      "addPageModal" === e.target.id && closeModal("addPageModal")
    }), document.getElementById("newPageNameInput").addEventListener("keydown", e => {
    "Enter" === e.key && confirmAddPage()
  });
let addBoardType = "links";
async function confirmAddBoard() {
  const e = document.getElementById("newBoardNameInput"),
    t = e.value.trim();
  t ? (closeModal("addBoardModal"), await Store.addBoard(state.activePageId, t, void 0,
    addBoardTargetColumn, addBoardType), await refresh()) : e.focus()
}
document.querySelectorAll(".add-board-type-btn").forEach(e => {
    e.addEventListener("click", () => {
      document.querySelectorAll(".add-board-type-btn").forEach(t => t.classList.toggle(
        "active", t === e)), addBoardType = e.dataset.type
    })
  }), document.getElementById("addBoardConfirmBtn").addEventListener("click", confirmAddBoard),
  document.getElementById("addBoardCancelBtn").addEventListener("click", () => closeModal(
    "addBoardModal")), document.getElementById("closeAddBoardModal").addEventListener("click", () =>
    closeModal("addBoardModal")), document.getElementById("addBoardModal").addEventListener("click",
    e => {
      "addBoardModal" === e.target.id && closeModal("addBoardModal")
    }), document.getElementById("newBoardNameInput").addEventListener("keydown", e => {
    "Enter" === e.key && confirmAddBoard()
  });
const bookmarkModalEl = document.getElementById("bookmarkModal"),
  bookmarkModalBox = bookmarkModalEl.querySelector(".bookmark-modal"),
  bookmarkModalTitle = document.getElementById("bookmarkModalTitle"),
  bmUrl = document.getElementById("bmUrl"),
  bmTitle = document.getElementById("bmTitle"),
  bmDescription = document.getElementById("bmDescription"),
  bmDescCount = document.getElementById("bmDescCount"),
  bmFetchTitleBtn = document.getElementById("bmFetchTitleBtn"),
  bmSaveBtn = document.getElementById("bmSaveBtn"),
  bmCancelBtn = document.getElementById("bmCancelBtn"),
  bmRemindAt = document.getElementById("bmRemindAt"),
  bmClearReminder = document.getElementById("bmClearReminder"),
  bmTags = document.getElementById("bmTags");

// <input type="datetime-local"> speaks LOCAL time, reminders are stored as UTC ISO strings.
// Showing the ISO string's first 16 characters (UTC) moved every reminder by the
// viewer's UTC offset each time it was opened and re-saved.
function isoToLocalInput(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

function scheduleReminder(e, t) {
  const a = "remind:" + e;
  if (chrome.alarms.clear(a), t) {
    const e = new Date(t).getTime();
    e > Date.now() && chrome.alarms.create(a, {
      when: e
    })
  }
}
let bmContext = {
  mode: "add",
  boardId: null,
  item: null
};
// Privacy fix: "<all_urls>" moved to optional_host_permissions. Ask only when the
// user actually uses "fetch title", and only for that one origin.
async function ensureHostPermission(url) {
  try {
    const origin = new URL(url).origin + "/*";
    if (await chrome.permissions.contains({ origins: [origin] })) return true;
    return await chrome.permissions.request({ origins: [origin] });
  } catch {
    return false;
  }
}

async function fetchTitleFor(e) {
  if (!await ensureHostPermission(e)) return "";
  const ctrl = new AbortController,
    timer = setTimeout(() => ctrl.abort(), 8e3);
  try {
    const t = await fetch(e, {
      credentials: "omit",
      signal: ctrl.signal
    });
    if (!t.ok) return "";
    const a = (await t.text()).slice(0, 2e6).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (a && a[1]) {
      const e = a[1].replace(/\s+/g, " ").trim(),
        t = document.createElement("textarea");
      return t.innerHTML = e, t.value.slice(0, 200)
    }
  } catch (e) {
    console.warn("Fetch title failed:", e)
  } finally {
    clearTimeout(timer)
  }
  return ""
}

// Security fix: escape untrusted strings (bookmark titles/URLs can come from
// imports, cloud sync, or other sources) before ever inserting into innerHTML.
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = String(str ?? "");
  return div.innerHTML;
}

function hostnameOf(e) {
  try {
    return new URL(e).hostname
  } catch {
    return e
  }
}

function openBookmarkModal({
  mode: e,
  boardId: t,
  item: a
}) {
  bmContext = {
      mode: e,
      boardId: t,
      item: a || null
    }, bookmarkModalBox.classList.toggle("mode-add", "add" === e), bmUrl.value = a ? a.url : "",
    bmTitle.value = a && a.title || "", bmDescription.value = a && a.description || "", bmDescCount
    .textContent = bmDescription.value.length, bmRemindAt.value = a && a.remindAt ? isoToLocalInput(a
    .remindAt) : "", bmClearReminder.classList.toggle("hidden", !bmRemindAt.value), bmTags
    .value = a && a.tags ? a.tags.join(", ") : "", "edit" === e ? (bookmarkModalTitle.textContent =
      "Edit Bookmark", bmFetchTitleBtn.classList.remove("hidden"), bmSaveBtn.textContent =
      "Save Changes") : (bookmarkModalTitle.textContent = "Add Link", bmFetchTitleBtn.classList.add(
      "hidden"), bmSaveBtn.textContent = "Add Link"), openModal("bookmarkModal"), bmUrl.focus()
}
bmClearReminder.addEventListener("click", () => {
    bmRemindAt.value = "", bmClearReminder.classList.add("hidden")
  }), bmRemindAt.addEventListener("change", () => {
    bmClearReminder.classList.toggle("hidden", !bmRemindAt.value)
  }), bmDescription.addEventListener("input", () => {
    bmDescCount.textContent = bmDescription.value.length
  }), bmFetchTitleBtn.addEventListener("click", async () => {
    const e = normalizeUrl(bmUrl.value);
    if (!e) return void bmUrl.focus();
    bmFetchTitleBtn.disabled = !0, bmFetchTitleBtn.textContent = "Fetching…";
    const t = await fetchTitleFor(e);
    bmTitle.value = t || hostnameOf(e), bmTitle.focus(), bmTitle.select(), bmFetchTitleBtn
      .disabled = !1, bmFetchTitleBtn.textContent = "Fetch Title"
  }), bmSaveBtn.addEventListener("click", async () => {
    if (bmSaveBtn.disabled) return;
    const e = normalizeUrl(bmUrl.value);
    if (!e) return bmUrl.focus(), void toast("A URL is required");
    if (bmUrl.value = e, "add" === bmContext.mode && !bmTitle.value.trim()) {
      bmSaveBtn.disabled = !0, bmSaveBtn.textContent = "Fetching…";
      const t = await fetchTitleFor(e);
      return bmTitle.value = t || hostnameOf(e), bmSaveBtn.disabled = !1, bmSaveBtn
        .textContent = "Add Link", bmTitle.focus(), void bmTitle.select()
    }
    const t = bmTitle.value.trim() || hostnameOf(e),
      a = bmDescription.value.trim(),
      o = bmTags.value.split(",").map(e => e.trim()).filter(Boolean);
    let n = bmRemindAt.value ? new Date(bmRemindAt.value) : null;
    n && isNaN(n) && (n = null);
    let pastReminder = !1;
    n && n.getTime() <= Date.now() && (n = null, pastReminder = !0);
    n = n ? n.toISOString() : null;
    let d;
    bmSaveBtn.disabled = !0;
    try {
      "edit" === bmContext.mode && bmContext.item ? (await Store.updateItem(bmContext.item.id, {
        url: e,
        title: t,
        description: a,
        remindAt: n,
        tags: o
      }), d = bmContext.item.id, toast("Bookmark updated")) : (d = (await Store.addItem({
        boardId: bmContext.boardId,
        url: e,
        title: t,
        description: a,
        remindAt: n,
        tags: o
      })).id, toast("Link added")), scheduleReminder(d, n), closeModal("bookmarkModal"),
        await refresh(), pastReminder && toast("That reminder time has already passed, so no reminder was set")
    } finally {
      bmSaveBtn.disabled = !1
    }
  }), bmCancelBtn.addEventListener("click", () => closeModal("bookmarkModal")), document
  .getElementById("closeBookmarkModal").addEventListener("click", () => closeModal(
  "bookmarkModal")), bookmarkModalEl.addEventListener("click", e => {
    e.target === bookmarkModalEl && closeModal("bookmarkModal")
  }), bmUrl.addEventListener("keydown", e => {
    "Enter" === e.key && (e.preventDefault(), bmSaveBtn.click())
  });
const searchInput = document.getElementById("searchInput"),
  searchScope = document.getElementById("searchScope"),
  exactMatch = document.getElementById("exactMatch"),
  searchResultsEl = document.getElementById("searchResults");

function runSearch() {
  const e = searchInput.value.trim().toLowerCase();
  if (searchResultsEl.innerHTML = "", !e) return void(searchResultsEl.innerHTML =
    '<div class="empty">Start typing to search your links…</div>');
  const t = searchScope.value,
    a = exactMatch.checked,
    n = new Set(state.boards.filter(e => e.pageId === state.activePageId).map(e => e.id)),
    o = state.items.filter(o => {
      if ("page" === t && !n.has(o.boardId)) return !1;
      const d = (o.title || "").toLowerCase(),
        r = (o.url || "").toLowerCase(),
        l = (o.tags || []).join(" ").toLowerCase();
      return a ? d === e || r === e : d.includes(e) || r.includes(e) || l.includes(e)
    });
  0 !== o.length ? o.forEach(e => searchResultsEl.appendChild(renderItem(e))) : searchResultsEl
    .innerHTML = '<div class="empty">No matching links.</div>'
}

function renderDuplicatesModal() {
  const e = {};
  state.items.forEach(t => {
    t.url && (e[t.url] = e[t.url] || []).push(t)
  });
  const t = document.getElementById("duplicatesList");
  t.innerHTML = "";
  const a = Object.entries(e).filter(([, e]) => e.length > 1);
  a.length ? a.forEach(([e, a]) => {
    const n = document.createElement("div");
    n.className = "duplicate-group", n.innerHTML =
      `<div class="duplicate-group-url">${escapeHtml(e)}</div>`, a.forEach(e => {
        const t = document.createElement("div");
        var o;
        t.className = "duplicate-row", t.innerHTML =
          `<span class="duplicate-row-title">${escapeHtml(e.title||e.url)}</span><span class="duplicate-row-board">${o=e.boardId,escapeHtml((state.boards.find(e=>e.id===o)||{}).name||"Unknown board")}</span>`;
        const d = document.createElement("button");
        d.className = "btn btn-cancel", d.textContent = "Keep only this", d.addEventListener(
          "click", async () => {
            const t = a.filter(t => t.id !== e.id);
            await Store.deleteItems(t.map(e => e.id)), await refresh(),
              renderDuplicatesModal(), toast(`Kept 1, removed ${t.length}`)
          });
        const r = document.createElement("button");
        r.className = "btn btn-danger", r.textContent = "Delete", r.addEventListener("click",
          async () => {
            await Store.deleteItem(e.id), await refresh(), renderDuplicatesModal()
          }), t.append(d, r), n.appendChild(t)
      }), t.appendChild(n)
  }) : t.innerHTML = '<div class="empty">No duplicate links found.</div>'
}
document.getElementById("findDuplicatesBtn").addEventListener("click", () => {
  renderDuplicatesModal(), openModal("duplicatesModal")
}), document.getElementById("closeDuplicatesModal").addEventListener("click", () => closeModal(
  "duplicatesModal")), document.getElementById("duplicatesModal").addEventListener("click", e => {
  "duplicatesModal" === e.target.id && closeModal("duplicatesModal")
});
const cmdPaletteModal = document.getElementById("cmdPaletteModal"),
  cmdPaletteInput = document.getElementById("cmdPaletteInput"),
  cmdPaletteResults = document.getElementById("cmdPaletteResults");

function openCmdPalette() {
  cmdPaletteInput.value = "", cmdPaletteResults.innerHTML = "", openModal("cmdPaletteModal"),
    cmdPaletteInput.focus()
}

function runCmdPalette() {
  const e = cmdPaletteInput.value.trim().toLowerCase();
  cmdPaletteResults.innerHTML = "", e && state.items.filter(t => (t.title || "").toLowerCase()
    .includes(e) || (t.url || "").toLowerCase().includes(e)).slice(0, 20).forEach(e => {
    const t = document.createElement("div");
    t.className = "cmd-palette-row", t.textContent = e.title || e.url, t.addEventListener(
      "click", () => {
        closeModal("cmdPaletteModal"), safeHref(e.url) && window.open(e.url, state.settings
          .openInNewTab ? "_blank" : "_self")
      }), cmdPaletteResults.appendChild(t)
  })
}
cmdPaletteInput.addEventListener("input", runCmdPalette), cmdPaletteModal.addEventListener("click",
  e => {
    e.target === cmdPaletteModal && closeModal("cmdPaletteModal")
  }), document.addEventListener("keydown", e => {
  (e.ctrlKey || e.metaKey) && "k" === e.key.toLowerCase() && (e.preventDefault(),
    openCmdPalette())
}), document.getElementById("dockSearch").addEventListener("click", () => {
  openModal("searchModal"), searchInput.value = "", runSearch(), searchInput.focus()
}), document.getElementById("closeSearchModal").addEventListener("click", () => closeModal(
  "searchModal")), document.getElementById("searchModal").addEventListener("click", e => {
  "searchModal" === e.target.id && closeModal("searchModal")
}), searchInput.addEventListener("input", runSearch), exactMatch.addEventListener("change",
  runSearch), searchScope.addEventListener("change", runSearch), document.getElementById(
  "dockImport").addEventListener("click", async () => {
  if (!await showConfirm(
      "Import all Chrome bookmarks into a new 'Imported' page? (Very large collections may exceed the free 100KB sync quota — anything over that limit just stays on this device instead of syncing.)",
      "Import")) return;
  toast("Importing…");
  let e;
  try {
    e = await Store.importFromChromeBookmarks()
  } catch (err) {
    return console.error("[NexSion] Bookmark import failed:", err), void toast(
      "Couldn't import bookmarks — please try again")
  }
  if (!e.boardsAdded && !e.itemsAdded) return void toast("Nothing new to import");
  await refresh(), toast(e.overflowCount ?
    `Imported ${e.boardsAdded} boards, ${e.itemsAdded} links (${e.overflowCount} stayed device-local — sync was full)` :
    `Imported ${e.boardsAdded} boards, ${e.itemsAdded} links`)
}), document.getElementById("dockExtensions").addEventListener("click", () => {
  chrome.tabs.create({
    url: "chrome://extensions"
  })
}), document.getElementById("dockPrivacy").addEventListener("click", async () => {
  const e = !appEl.classList.contains("privacy");
  appEl.classList.toggle("privacy", e), await Store.setSettings({
    privacyMode: e
  }), toast(e ? "Privacy blur on" : "Privacy blur off")
});
const trashListEl = document.getElementById("trashList");
async function renderTrash() {
  const e = await Store.getTrash();
  trashListEl.innerHTML = "", 0 !== e.length ? e.forEach(e => {
    const t = document.createElement("div");
    t.className = "trash-row";
    const a = document.createElement("span");
    a.className = "item-title", a.textContent = e.title || e.url;
    const n = document.createElement("button");
    n.textContent = "Restore", n.addEventListener("click", async () => {
      await Store.restoreManyFromTrash([e.id]), await renderTrash(), await refresh(), toast(
        "Restored")
    }), t.appendChild(a), t.appendChild(n), trashListEl.appendChild(t)
  }) : trashListEl.innerHTML = '<div class="empty">Nothing here yet.</div>'
}
document.getElementById("dockTrash").addEventListener("click", async () => {
  openModal("trashModal"), await renderTrash()
}), document.getElementById("closeTrashModal").addEventListener("click", () => closeModal(
  "trashModal")), document.getElementById("trashModal").addEventListener("click", e => {
  "trashModal" === e.target.id && closeModal("trashModal")
});
const widgetsBarEl = document.getElementById("widgetsBar");
let clockIntervalId = null;
const QUOTES = ["Simplicity is the ultimate sophistication.", "Well begun is half done.",
    "The best way out is always through.", "Small steps every day add up to big change.",
    "Focus on progress, not perfection.", "Do the work; the motivation follows.",
    "A calm mind finds better answers.", "Consistency beats intensity over time.",
    "Start where you are, with what you have.", "Clarity comes from action, not thought."
  ],
  /* Free-space zone defaults: stacked down the left edge of the available
     free width (x: 12 keeps the cards off the very screen edge). */
  WIDGET_DEFAULTS = {
    clock: {
      x: 12,
      y: 0,
      w: 190,
      h: 112,
      title: "🕐 Clock"
    },
    weather: {
      x: 12,
      y: 132,
      w: 190,
      h: 112,
      title: "☀️ Weather"
    },
    quote: {
      x: 12,
      y: 264,
      w: 300,
      h: 120,
      title: "💬 Quote"
    },
    notepad: {
      x: 12,
      y: 404,
      w: 300,
      h: 190,
      title: "📝 Notepad"
    }
  };
/* v3.10 shipped widgets laid out as one horizontal band (x: 0/200/400/740, y: 0).
 * Widgets now live in the free space left of the boards (a stacked column), so
 * that stored layout is scrapped when it is still EXACTLY that old band
 * (user-customised positions never match and stay untouched) and the widget
 * picks up the new stacked defaults. */
const LEGACY_WIDGET_XY = {
  clock: { x: 0, y: 0 },
  weather: { x: 200, y: 0 },
  quote: { x: 400, y: 0 },
  notepad: { x: 740, y: 0 }
};

function migrateLegacyWidgetLayout() {
  const layout = state.settings.widgetLayout || {};
  let touched = !1;
  Object.keys(LEGACY_WIDGET_XY).forEach(id => {
    const l = layout[id];
    if (!l) return;
    const legacy = LEGACY_WIDGET_XY[id];
    if (l.x === legacy.x && l.y === legacy.y) delete layout[id], touched = !0;
  });
  if (!touched) return;
  state.settings.widgetLayout = layout;
  Store.setSettings({ widgetLayout: layout }).catch(e => console.warn(
    "Couldn't persist widget layout migration:", e));
}

function getWidgetLayout(e) {
  const t = (state.settings.widgetLayout || {})[e];
  return {
    ...WIDGET_DEFAULTS[e],
    ...t || {}
  }
}
async function saveWidgetLayout(e, t) {
  // Every widget re-render attaches a fresh ResizeObserver, which reports the
  // initial size straight away. Writing that (unchanged) layout again pushed a
  // sync-storage write + a cloud upload on EVERY refresh — and two devices with
  // widgets on then triggered each other's pulls in an endless loop.
  const cur = getWidgetLayout(e);
  if (!Object.keys(t).some(k => cur[k] !== t[k])) return;
  const a = {
    ...state.settings.widgetLayout || {}
  };
  a[e] = {
    ...getWidgetLayout(e),
    ...t
  }, state.settings.widgetLayout = a, await Store.setSettings({
    widgetLayout: a
  })
}

/* ---------- Widgets: free space citizens of the whole workspace ---------- */
/* The boards keep their own centred layout that never hears about widgets, so
 * adding / moving / removing widgets cannot shift them. #widgetsBar is a
 * full-workspace overlay: a widget may be dragged anywhere (across boards
 * too), but releasing it on a board is forbidden — it glides to the nearest
 * free spot instead. On narrow windows a left gutter is reserved inside the
 * workspace so there is always somewhere legal for the widgets to live. */
const WIDGET_ZONE_MAX = 340,
  WIDGET_ZONE_GAP = 26,
  WIDGET_ZONE_MIN = 330, /* below this the workspace reserves a real left gutter */
  WIDGET_ZONE_BOTTOM_CLEAR = 104, /* keep clear of the floating dock */
  WIDGET_DOCK_CLEAR = 96; /* widgets never run under the right-side dock */

/* A reserved left gutter: when the natural free space is too small for a
 * comfortable zone, --widget-reserve pads the workspace so the boards start
 * just right of it — their own width, height and internal spacing are never
 * touched. Releasing every widget clears the reserve again. */
function manageWidgetsGutterReserve() {
  let boardLeft = Number.POSITIVE_INFINITY;
  workspaceEl.querySelectorAll(".board-column").forEach(t => {
    boardLeft = Math.min(boardLeft, t.getBoundingClientRect().left);
  });
  if (!Number.isFinite(boardLeft)) return workspaceEl.style.removeProperty("--widget-reserve");
  const free = Math.round(boardLeft - workspaceEl.getBoundingClientRect().left - WIDGET_ZONE_GAP);
  if (free < WIDGET_ZONE_MIN) workspaceEl.style.setProperty("--widget-reserve",
    Math.min(WIDGET_ZONE_MIN - free, WIDGET_ZONE_MAX) + "px");
  else workspaceEl.style.removeProperty("--widget-reserve");
}

/* The boards' footprint in widgets-bar coordinates, inflated by the breathing
 * gap: widgets may be dragged ACROSS it, but never released onto it. */
function widgetBoardZones() {
  const bar = widgetsBarEl.getBoundingClientRect();
  return Array.from(workspaceEl.querySelectorAll(".board-column")).map(t => {
    const r = t.getBoundingClientRect();
    return {
      left: r.left - bar.left - WIDGET_ZONE_GAP,
      right: r.right - bar.left + WIDGET_ZONE_GAP,
      top: r.top - bar.top - WIDGET_ZONE_GAP,
      bottom: r.bottom - bar.top + WIDGET_ZONE_GAP
    };
  });
}

function widgetFrameOverlapsBoards(n, zones) {
  return zones.some(z => n.offsetLeft < z.right && n.offsetLeft + n.offsetWidth > z.left &&
    n.offsetTop < z.bottom && n.offsetTop + n.offsetHeight > z.top);
}

/* Released over a board? Not allowed — the widget glides to the NEAREST spot
 * where it fits without touching a board. Candidates are tried in order of
 * "how natural they feel": stay put if it actually fits, then slide the
 * smallest step sideways past the board it touches (keeping the height),
 * then step below the boards, and only as a very last resort the outer
 * edges. No more flinging a widget to the screen border. */
function snapWidgetOutOfBoards(n, zones) {
  if (!zones) zones = widgetBoardZones();
  if (!widgetFrameOverlapsBoards(n, zones)) return;
  const wsW = widgetsBarEl.clientWidth,
    yMax = Math.max(0, widgetsBarEl.clientHeight - WIDGET_ZONE_BOTTOM_CLEAR),
    xLimit = Math.max(0, wsW - n.offsetWidth - WIDGET_DOCK_CLEAR),
    yLimit = Math.max(0, yMax - n.offsetHeight),
    x = n.offsetLeft, y = n.offsetTop, w = n.offsetWidth, h = n.offsetHeight,
    cl = c => Math.min(Math.max(0, c), xLimit),
    ct = c => Math.min(Math.max(0, c), yLimit);
  const ok = c => !zones.some(z => c.x < z.right && c.x + w > z.left && c.y < z.bottom && c.y + h > z.top),
    cand = [],
    add = c => {
      c = { x: cl(c.x), y: ct(c.y) };
      ok(c) && !cand.some(d => d.x === c.x && d.y === c.y) && cand.push(c)
    };
  // the exact release point is legal (the overlap only touched a gap edge)?
  add({ x, y });
  // the natural fix: keep the height and slide just past the nearest column
  // edge — a couple of pixels, a full "walk to the screen border".
  zones.forEach(z => {
    (x + w > z.left && x < z.right && y + h > z.top && y < z.bottom) &&
      (add({ x: z.left - w, y }), add({ x: z.right, y }))
  });
  // step below every board, same horizontal position
  add({ x, y: zones.reduce((m, z) => Math.max(m, z.bottom), 0) });
  // last resorts: left gutter, right of the dock clearance, far bottom
  add({ x: 0, y }), add({ x: xLimit, y }), add({ x, y: yLimit });
  if (!cand.length) return;
  let best = cand[0], bd = 1 / 0;
  cand.forEach(c => {
    const d = Math.abs(c.x - x) + Math.abs(c.y - y);
    bd > d && (bd = d, best = c)
  });
  n.style.left = best.x + "px", n.style.top = best.y + "px";
}

function recalcWidgetsBarSize() {
  if (widgetsBarEl.classList.contains("hidden")) return;
  widgetsBarEl.style.width = ""; // the overlay stretches on its own again
  manageWidgetsGutterReserve();
  clampWidgetsToZone();
  let zones = null;
  widgetsBarEl.querySelectorAll(".widget-frame").forEach(n => {
    // A saved position that now lands on the boards (window resized, boards
    // reflowed) glides back to the nearest allowed spot.
    if (!zones) zones = widgetBoardZones();
    snapWidgetOutOfBoards(n, zones);
  });
}

/* Widgets stay inside the workspace: the left edge, the right dock-clearance
 * edge and the bottom edge clamp them — nothing else; free-space relaxation
 * happens in snapWidgetOutOfBoards. */
function clampWidgetsToZone() {
  const wsW = widgetsBarEl.clientWidth,
    yMax = Math.max(0, widgetsBarEl.clientHeight - WIDGET_ZONE_BOTTOM_CLEAR),
    xLimit = Math.max(0, wsW - WIDGET_DOCK_CLEAR),
    yLimit = Math.max(0, yMax);
  widgetsBarEl.querySelectorAll(".widget-frame").forEach(n => {
    n.style.left = Math.min(Math.max(0, n.offsetLeft), Math.max(0, xLimit - n.offsetWidth)) + "px";
    n.style.top = Math.min(Math.max(0, n.offsetTop), Math.max(0, yLimit - n.offsetHeight)) + "px";
  });
}

/* Zone fixes (window resize, columns reflowing and changing the free space)
 * are debounced — they only touch the widgets, never the boards. */
let widgetsZoneUpdateTimer = null;

function scheduleWidgetsZoneUpdate() {
  clearTimeout(widgetsZoneUpdateTimer);
  widgetsZoneUpdateTimer = setTimeout(recalcWidgetsBarSize, 250);
}

function makeWidgetFrame(e, t) {
  const a = getWidgetLayout(e),
    n = document.createElement("div");
  n.className = "widget-frame", n.dataset.widget = e, n.style.left = a.x + "px", n.style.top = a.y +
    "px", n.style.width = a.w + "px", n.style.height = a.h + "px";
  const o = document.createElement("div");
  o.className = "widget-frame-head";
  const wTitle = document.createElement("span");
  wTitle.className = "widget-frame-title", wTitle.textContent = a.title || "", o.appendChild(wTitle);
  const d = document.createElement("div");
  d.className = "widget-frame-body", d.appendChild(t()), n.append(o, d), o.addEventListener(
    "pointerdown", t => {
      if (t.target.closest("button, input, textarea")) return;
      t.preventDefault();
      const px = t.clientX,
        py = t.clientY,
        d = n.offsetLeft,
        r = n.offsetTop,
        wsW = widgetsBarEl.clientWidth,
        yMax = Math.max(0, widgetsBarEl.clientHeight - WIDGET_ZONE_BOTTOM_CLEAR);
      n.classList.add("dragging");
      const l = e => {
          // free movement across the whole workspace — crossing over a board
          // is fine, only the RELEASE is checked against the boards' section;
          // the right side stops short of the floating dock
          const tx = Math.min(Math.max(0, d + (e.clientX - px)),
              Math.max(0, wsW - n.offsetWidth - WIDGET_DOCK_CLEAR)),
            ty = Math.min(Math.max(0, r + (e.clientY - py)), Math.max(0, yMax - n.offsetHeight));
          n.style.left = tx + "px", n.style.top = ty + "px"
        },
        s = async () => {
          document.removeEventListener("pointermove", l), document.removeEventListener(
            "pointerup", s), n.classList.remove("dragging");
          // dropped ON a board? forbidden — glide to the nearest fit, then save
          snapWidgetOutOfBoards(n, widgetBoardZones());
          await saveWidgetLayout(e, {
            x: n.offsetLeft,
            y: n.offsetTop
          }), recalcWidgetsBarSize()
        };
      document.addEventListener("pointermove", l), document.addEventListener("pointerup", s)
    });
  let r = null,
    firstObservation = !0;
  return new ResizeObserver(() => {
    if (firstObservation) return void(firstObservation = !1); // initial size report, not a user resize
    clearTimeout(r), r = setTimeout(() => {
      // A hidden/collapsed widget reports 0×0 — saving that would make it vanish for good.
      if (!n.offsetWidth || !n.offsetHeight) return;
      // Width and height are always the user's own choice now — the
      // allowed-space rule is a POSITION thing, handled after this save.
      saveWidgetLayout(e, {
        w: n.offsetWidth,
        h: n.offsetHeight
      }), recalcWidgetsBarSize()
    }, 400)
  }).observe(n), n
}

function buildClockWidget() {
  return makeWidgetFrame("clock", () => {
    const e = document.createElement("div");
    e.className = "widget-clock";
    const t = document.createElement("div");
    t.className = "widget-clock-time";
    const a = document.createElement("div");
    a.className = "widget-clock-date", e.append(t, a);
    const n = () => {
      const e = new Date;
      t.textContent = e.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      }), a.textContent = e.toLocaleDateString([], {
        weekday: "long",
        month: "short",
        day: "numeric"
      })
    };
    return n(), clearInterval(clockIntervalId), clockIntervalId = setInterval(n, 1e3), e
  })
}

/* ---------- Weather: works even when the location permission is not granted ----------
 * The widget used to sit on "Location permission needed" forever when the geolocation
 * prompt was denied once. Now the sources fall through in order:
 *   1. a fresh cache (≤ 10 min, device-local) renders instantly, no network
 *   2. IP-based location (fast, no permission prompt) → weather from open-meteo
 *   3. precise geolocation — if the user allows it, or the prompt comes up naturally;
 *      a much more precise position than IP refetches the temperature
 *   4. a stale cache (≤ 24 h) is still shown, with an "old" tint
 *   5. nothing at all → an honest message plus a Retry button
 * The temperature cache keys never carry lat/lng (device-local, never exported). */
const WEATHER_CACHE_KEY = "weatherCache",
  WEATHER_ICON_BY_CODE = {
    0: "☀️", 1: "🌤️", 2: "⛅", 3: "☁️", 45: "🌫️", 48: "🌫️", 51: "🌦️",
    61: "🌧️", 63: "🌧️", 65: "🌧️", 71: "🌨️", 73: "🌨️", 75: "🌨️", 80: "🌦️", 95: "⛈️"
  };
let weatherRequestId = 0;

function weatherRenderBody(el, a) {
  if (a == null) {
    el.innerHTML = "";
    return;
  }
  const {
    temp,
    icon,
    city,
    stale
  } = a;
  if (temp == null) {
    el.innerHTML = `<div>${a.message || "Weather unavailable"}</div>`;
    const t = document.createElement("button");
    t.className = "weather-retry-btn", t.textContent = "Retry", t.setAttribute("aria-label",
      "Retry weather"), t.addEventListener("click", () => loadWeatherFor(el)), el.appendChild(t);
    return;
  }
  const s = document.createElement("span");
  s.className = "widget-weather-icon", s.textContent = icon || "🌡️";
  const l = document.createElement("span");
  l.className = "widget-weather-temp", l.textContent = `${temp}°C`;
  el.innerHTML = "", el.append(s, l);
  if (city) {
    const m = document.createElement("span");
    m.className = "widget-weather-city", m.textContent = city + (stale ? " · old data" : ""), el
      .appendChild(m);
  } else if (stale) {
    const m = document.createElement("span");
    m.className = "widget-weather-city", m.textContent = "old data", el.appendChild(m)
  }
}

function weatherSetMessage(el, a) {
  weatherRenderBody(el, {
    temp: null,
    message: a
  })
}

async function weatherFetchJson(url, timeoutMs = 10000) {
  const d = new AbortController(),
    r = setTimeout(() => d.abort(), timeoutMs);
  try {
    const a = await fetch(url, {
      signal: d.signal
    });
    if (!a.ok) throw new Error("weather status " + a.status);
    return await a.json();
  } finally {
    clearTimeout(r)
  }
}

async function weatherForCoords(n, o) {
  const d = await weatherFetchJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${n}&longitude=${o}&current=temperature_2m,weather_code&temperature_unit=celsius`
  );
  if (!Number.isFinite(d.current?.temperature_2m)) throw new Error("no temperature in response");
  return {
    temp: Math.round(d.current.temperature_2m),
    icon: WEATHER_ICON_BY_CODE[d.current?.weather_code] || "🌡️"
  }
}

/* IP → coarse coordinates + city. No permission prompt, always available. */
async function weatherIpLocation() {
  // Three providers, tried in order — if one is down or rate-limited the next answers.
  const providers = [{
      url: "https://ipapi.co/json/",
      parse: d => {
        if (!Number.isFinite(d.latitude) || !Number.isFinite(d.longitude)) throw new Error(
          "bad ipapi payload");
        return {
          lat: d.latitude,
          lon: d.longitude,
          city: d.city || ""
        }
      }
    },
    {
      url: "https://get.geojs.io/v1/ip/geo.json",
      parse: d => {
        const l = Number(d.latitude),
          o = Number(d.longitude);
        if (!Number.isFinite(l) || !Number.isFinite(o)) throw new Error("bad geojs payload");
        return {
          lat: l,
          lon: o,
          city: d.city || ""
        }
      }
    },
    {
      url: "https://ipwho.is/",
      parse: d => {
        if (!Number.isFinite(d.latitude) || !Number.isFinite(d.longitude)) throw new Error(
          "bad ipwho payload");
        return {
          lat: d.latitude,
          lon: d.longitude,
          city: d.city || ""
        }
      }
    }
  ];
  let lastErr = null;
  for (const i of providers) {
    try {
      return i.parse(await weatherFetchJson(i.url, 8000))
    } catch (t) {
      lastErr = t
    }
  }
  throw lastErr || new Error("ip location providers unreachable")
}

function weatherCacheSave(a) {
  chrome.storage.local.set({
    weatherCache: a
  }).catch(() => {})
}
async function weatherCacheRead() {
  try {
    return (await chrome.storage.local.get(WEATHER_CACHE_KEY))[WEATHER_CACHE_KEY] || null
  } catch {
    return null
  }
}

/* Main loader. One guard token per run so an old attempt can't overwrite a newer one. */
async function loadWeatherFor(el) {
  const id = ++weatherRequestId;
  weatherSetMessage(el, "Loading weather…");

  // 1) a 10-minute-old answer is still correct — paint it and stop
  const cache = await weatherCacheRead();
  if (Number.isFinite(cache?.temp) && weatherFresh(cache, 10 * 60 * 1000)) {
    weatherRenderBody(el, {
      temp: cache.temp,
      icon: cache.icon,
      city: cache.city || ""
    });
    return;
  }
  // 2) IP location — the source that always works, no permission needed
  let ip = null;
  try {
    ip = await weatherIpLocation();
  } catch (e) {
    console.warn("[NexSion] IP weather lookup failed:", e)
  }
  if (id !== weatherRequestId) return;
  let data = null,
    lat = null,
    lon = null,
    city = ip?.city || "";
  if (ip) {
    try {
      data = await weatherForCoords(ip.lat, ip.lon), lat = ip.lat, lon = ip.lon
    } catch (e) {
      console.warn("[NexSion] Open-meteo (IP coords) failed:", e)
    }
    if (id !== weatherRequestId) return;
  }
  // 3) precise geolocation (a request the browser treats as a normal prompt) —
  //    only worth a second fetch if its position clearly differs from the IP one
  const precise = await weatherPrecisePosition();
  if (id !== weatherRequestId) return;
  if (precise && (lat == null || Math.abs(precise.lat - lat) + Math.abs(precise.lon - lon) > 0.5)) {
    try {
      const d = await weatherForCoords(precise.lat, precise.lon);
      id === weatherRequestId && (data = d, city = "");
    } catch (e) {
      console.warn("[NexSion] Open-meteo (GPS coords) failed:", e)
    }
    if (id !== weatherRequestId) return;
  }
  if (data) {
    const rec = {
      temp: data.temp,
      icon: data.icon,
      city: city || "",
      where: `${(precise?.lat ?? ip?.lat).toFixed(2)},${(precise?.lon ?? ip?.lon).toFixed(2)}`,
      ts: Date.now()
    };
    weatherCacheSave(rec), weatherRenderBody(el, {
      temp: rec.temp,
      icon: rec.icon,
      city: rec.city
    });
    return;
  }
  // 4) allow a stale-but-real answer rather than an error
  if (cache && weatherFresh(cache, 24 * 60 * 1000)) return void weatherRenderBody(el, {
    temp: cache.temp,
    icon: cache.icon,
    city: cache.city || "",
    stale: !0
  });
  // 5) nothing worked — say exactly why and offer a retry
  weatherSetMessage(el, precise || !navigator.geolocation ?
    "Weather unavailable — try again." :
    "Location access is off for NexSion. Allow it (padlock icon) or try again.")
}

function weatherFresh(a, ms) {
  return a && Number.isFinite(a.ts) && Date.now() - a.ts < ms
}

async function weatherRefresh() {
  // silently refresh a stale rendering in the background (used after a fast paint)
  const el = widgetsBarEl.querySelector(".widget-weather .widget-weather-body");
  el && loadWeatherFor(el)
}

/* Never blocks: null on refusal, timeout, or a browser without geolocation. */
function weatherPrecisePosition() {
  return new Promise(a => {
    if (!navigator.geolocation) return void a(null);
    navigator.geolocation.getCurrentPosition(d => a({
      lat: d.coords.latitude,
      lon: d.coords.longitude
    }), e => {
      console.info("[NexSion] geolocation unavailable (" + (e && e.code) + ") — IP weather stays"), a(null)
    }, {
      enableHighAccuracy: !1,
      timeout: 8000,
      maximumAge: 15 * 60 * 1000
    })
  })
}

function buildWeatherWidget() {
  return makeWidgetFrame("weather", () => {
    const e = document.createElement("div");
    e.className = "widget-weather";
    const t = document.createElement("div");
    t.className = "widget-weather-body", e.appendChild(t), loadWeatherFor(t);
    return e
  })
}

function buildQuoteWidget() {
  return makeWidgetFrame("quote", () => {
    const e = document.createElement("div");
    e.className = "widget-quote";
    const t = document.createElement("div");
    t.className = "widget-quote-text";
    const a = document.createElement("button");
    a.className = "widget-quote-shuffle", a.title = "New quote", a.textContent = "↻";
    const n = () => {
      t.textContent = "“" + QUOTES[Math.floor(Math.random() * QUOTES.length)] + "”"
    };
    return n(), a.addEventListener("click", n), e.append(t, a), e
  })
}

// The notepad saves 600ms after you stop typing. Closing/navigating the tab inside
// that window used to drop the last words — flush when the page is hidden/closed.
let notepadFlush = null;
window.addEventListener("pagehide", () => notepadFlush && notepadFlush());
document.addEventListener("visibilitychange", () => {
  "hidden" === document.visibilityState && notepadFlush && notepadFlush()
});

function buildNotepadWidget() {
  return makeWidgetFrame("notepad", () => {
    const e = document.createElement("div");
    e.className = "widget-notepad";
    const t = document.createElement("textarea");
    t.placeholder = "Jot something down…", t.value = state.settings.widgetNotepad || "";
    let a = null;
    return t.addEventListener("input", () => {
      clearTimeout(a);
      notepadFlush = () => {
        clearTimeout(a), notepadFlush = null, state.settings.widgetNotepad = t.value, Store
          .setSettings({
            widgetNotepad: t.value
          })
      }, a = setTimeout(notepadFlush, 600)
    }), e.appendChild(t), e
  })
}

function renderWidgetsBar() {
  clearInterval(clockIntervalId), migrateLegacyWidgetLayout();
  const e = state.settings.widgets || {},
    t = e.clock || e.weather || e.quote || e.notepad;
  widgetsBarEl.classList.toggle("hidden", !t), t ? (widgetsBarEl.innerHTML = "", e.clock &&
    widgetsBarEl.appendChild(buildClockWidget()), e.weather && widgetsBarEl.appendChild(
      buildWeatherWidget()), e.quote && widgetsBarEl.appendChild(buildQuoteWidget()), e.notepad &&
    widgetsBarEl.appendChild(buildNotepadWidget()), requestAnimationFrame(recalcWidgetsBarSize)) : (
    widgetsBarEl.innerHTML = "", widgetsBarEl.style.width = "",
    // the last widget went off — release the reserved gutter so the boards
    // get their full width back
    workspaceEl.style.removeProperty("--widget-reserve"), scheduleWidgetsZoneUpdate())
}
const widgetsModalEl = document.getElementById("widgetsModal"),
  widgetToggles = {
    clock: document.getElementById("widgetToggleClock"),
    weather: document.getElementById("widgetToggleWeather"),
    quote: document.getElementById("widgetToggleQuote"),
    notepad: document.getElementById("widgetToggleNotepad")
  };
document.getElementById("dockWidgets").addEventListener("click", () => {
  const e = state.settings.widgets || {};
  Object.keys(widgetToggles).forEach(t => widgetToggles[t].checked = !!e[t]), openModal(
    "widgetsModal")
}), Object.keys(widgetToggles).forEach(e => {
  widgetToggles[e].addEventListener("change", async () => {
    const t = {
      ...state.settings.widgets || {},
      [e]: widgetToggles[e].checked
    };
    await Store.setSettings({
      widgets: t
    }), state.settings.widgets = t, renderWidgetsBar()
  })
}), document.getElementById("closeWidgetsModal").addEventListener("click", () => closeModal(
  "widgetsModal")), widgetsModalEl.addEventListener("click", e => {
  e.target === widgetsModalEl && closeModal("widgetsModal")
});
const signInBtn = document.getElementById("signInBtn"),
  userChip = document.getElementById("userChip"),
  userAvatar = document.getElementById("userAvatar"),
  userName = document.getElementById("userName"),
  authGate = document.getElementById("authGate"),
  authGateError = document.getElementById("authGateError"),
  gateSignInBtn = document.getElementById("gateSignInBtn");

function showAuthGate() {
  authGate.classList.remove("hidden")
}

function hideAuthGate() {
  authGate.classList.add("hidden"), authGateError.classList.add("hidden")
}
async function renderAuth() {
  const e = await Store.getUser();
  e ? (signInBtn.classList.add("hidden"), userChip.classList.remove("hidden"), userAvatar.src = e
    .picture || "icons/icon48.png", userName.textContent = e.name, hideAuthGate()) : (signInBtn
    .classList.remove("hidden"), userChip.classList.add("hidden"), showAuthGate(),
    // a different person may sign in next: forget this account's poster frame and warm flag
    self.WallpaperManager?.bootCacheClear(), clearWarm());
  // The admin dock button exists only for admins — and only for the signed-in email,
  // so signing out (or switching accounts) can never leave it lying around.
  await syncAdminDockVisibility()
}
// ---- Cold-start gate: when it appears -------------------------------------------------------
// A start is "cold" when this browser has never finished setting up THIS account (first sign-in,
// new device, reinstall, cleared storage, switched account). Then the home page waits behind the
// "getting everything ready" screen until the cloud data, boards and wallpaper have really arrived.
// Every later open is "warm": no gate, instant paint from cache.
const BOOT_WARM_KEY = "nexsion_boot_warm_v1";
const BOOT_PLAN = [{
  id: "session",
  label: "Verifying your session"
}, {
  id: "server",
  label: "Connecting to server"
}, {
  id: "boards",
  label: "Synchronizing your boards"
}, {
  id: "wallpaper",
  label: "Preparing your wallpaper"
}, {
  id: "custom",
  label: "Getting your customized data"
}];

async function isColdStart() {
  try {
    const st = await chrome.storage.local.get([BOOT_WARM_KEY, "cs_owner_uid"]);
    return !st[BOOT_WARM_KEY] || !st.cs_owner_uid || st[BOOT_WARM_KEY] !== st.cs_owner_uid;
  } catch {
    return false; // can't tell → never block the page on a guess
  }
}
async function markWarm() {
  try {
    const owner = (await chrome.storage.local.get("cs_owner_uid")).cs_owner_uid;
    owner && await chrome.storage.local.set({
      [BOOT_WARM_KEY]: owner
    });
  } catch {}
}
async function clearWarm() {
  try {
    await chrome.storage.local.remove(BOOT_WARM_KEY);
  } catch {}
}

// The first load of a signed-in start. Warm: exactly what it always was. Cold: the same work, but
// behind the gate, with the network pull done up front instead of at idle.
// Returns "signedOut" when the saved session turned out to be dead, otherwise undefined.
async function runStartupLoad() {
  const G = self.BootGate;
  if (!(await isColdStart()) || !G || !G.start(BOOT_PLAN, {
      title: "Setting up your workspace",
      subtitle: "Getting everything ready for you"
    })) {
    await CloudSync.adoptLegacyOwner().catch(() => {});
    await refresh();
    return;
  }
  bootPhaseHook = id => G.mark(id);
  try {
    const sess = await G.step("session", async () => {
      await CloudSync.adoptLegacyOwner().catch(() => {});
      return CloudSync.getIdToken(); // really validates (and if needed refreshes) the saved session
    }, {
      timeoutMs: 6000
    });
    if (sess.ok && null === sess.value) {
      await G.abort();
      return "signedOut";
    }
    const server = await G.step("server", () => CloudSync.pullLatest(), {
      timeoutMs: 8000
    });
    // A slow server must not hold the page: carry on with what's on this device, and apply the
    // cloud copy the moment it does arrive.
    server.timedOut && server.pending.then(r => r && r.applied && refresh()).catch(() => {});
    await refresh(); // marks boards → wallpaper → custom as it goes
    await G.finish();
    await markWarm();
  } catch (err) {
    await G.abort();
    throw err; // the normal startup error handling (recovery banner) takes over
  } finally {
    bootPhaseHook = null;
  }
}

async function performSignIn(e) {
  const t = e ? gateSignInBtn : signInBtn;
  t.disabled = !0;
  try {
    let gated = !1;
    const e = await Auth.signIn({
      // Once Google has handed back the account, the rest is the same real work the cold-start gate shows.
      onPhase: phase => {
        if ("verifying" === phase && !gated) {
          gated = !!self.BootGate && self.BootGate.start(BOOT_PLAN, {
            title: "Signing you in",
            subtitle: "Setting up your workspace"
          });
          gated && self.BootGate.mark("session");
        } else "connecting" === phase && gated && self.BootGate.mark("server");
      }
    });
    seededThisSession = !1; // a fresh account on a wiped device needs its starter page again
    gated && (bootPhaseHook = id => self.BootGate.mark(id));
    try {
      await renderAuth(), await refresh();
      gated && await self.BootGate.finish();
      await markWarm();
    } finally {
      bootPhaseHook = null;
    }
    toast(e.isNewAccount ? `Welcome, ${e.name}! Your boards will sync from here on.` :
        `Welcome back, ${e.name}!`), CloudSync
      .startRealtimeSync(() => refresh()), e.isNewAccount &&
      await maybeStartOnboarding()
  } catch (t) {
    self.BootGate && self.BootGate.abort();
    console.error(t);
    const raw = String(t && t.message || ""),
      msg = /cancell?ed|did not approve|closed|user denied/i.test(raw) ? "Sign-in cancelled" : raw && raw
      .length < 200 && !/^[A-Z0-9_ :]+$/.test(raw) ? raw : "Sign-in failed — please try again";
    toast(msg), e && (authGateError.textContent = msg + (/[.!?]$/.test(msg) ? "" : "."), authGateError
      .classList.remove("hidden"))
  } finally {
    t.disabled = !1
  }
}
signInBtn.addEventListener("click", () => performSignIn(!1)), gateSignInBtn.addEventListener(
  "click", () => performSignIn(!0)), document.getElementById("signOutBtn").addEventListener(
  "click", async () => {
    if (!await showConfirm(
        "Signing out clears your boards and links from this device (they stay safe in your cloud account). Continue?",
        "Sign Out")) return;
    CloudSync.stopRealtimeSync();
    // Make sure the newest changes are in the cloud BEFORE wiping this device — an edit
    // made seconds ago may still be waiting for its upload.
    try {
      await CloudSync.flushPendingSync(), await CloudSync.forcePushToCloud()
    } catch (err) {
      if (!await showConfirm("Your latest changes couldn't be backed up to the cloud (" + (err && err
          .message || "offline?") + "). If you sign out now, they will be lost. Sign out anyway?",
          "Sign Out Anyway")) return void CloudSync.startRealtimeSync(() => refresh())
    }
    await Auth.signOut(), await Store.deleteAllLocalData(), seededThisSession = !1, await renderAuth(),
      await refresh(), toast("Signed out")
  });
const openInNewTabToggle = document.getElementById("openInNewTabToggle"),
  performanceModeToggle = document.getElementById("performanceModeToggle"),
  autoUpdateToggle = document.getElementById("autoUpdateToggle");

function syncSettingsToggles() {
  openInNewTabToggle.checked = !!state.settings.openInNewTab, performanceModeToggle.checked = !!
    state.settings.performanceMode, autoUpdateToggle.checked = !!state.settings.autoUpdate
}
autoUpdateToggle.addEventListener("change", async () => {
  const enabling = autoUpdateToggle.checked;
  await Store.setSettings({
    autoUpdate: enabling
  }), state.settings = await Store.getSettings();
  if (enabling && !await NexSionUpdater.isUpdateFolderLinked()) {
    toast("Auto-Update is on — link your update folder above so it can install silently");
  } else {
    toast(enabling ? "Auto-Update on — new versions install themselves in the background" :
      "Auto-Update off — you'll get a notification instead");
  }
  // Ask background.js to re-check right away so the new setting takes effect immediately
  // instead of waiting for the next periodic alarm.
  chrome.runtime.sendMessage({
    type: "nexsion-check-for-update"
  }).catch(() => {});
});
openInNewTabToggle.addEventListener("change", async () => {
  await Store.setSettings({
    openInNewTab: openInNewTabToggle.checked
  }), state.settings = await Store.getSettings(), await renderBoards()
});
const PERF_WALLPAPER_BACKUP_KEY = "nexsion_perf_wallpaper_backup";
performanceModeToggle.addEventListener("change", async () => {
  const enabling = performanceModeToggle.checked;
  if (enabling) {
    const backup = {
      wallpaperType: state.settings.wallpaperType,
      wallpaperPreset: state.settings.wallpaperPreset,
      wallpaperCloudUrl: state.settings.wallpaperCloudUrl,
      wallpaperGalleryId: state.settings.wallpaperGalleryId,
      wallpaperYoutubeId: state.settings.wallpaperYoutubeId,
      wallpaperLocal: state.settings.wallpaperLocal
    };
    await chrome.storage.local.set({
      [PERF_WALLPAPER_BACKUP_KEY]: backup
    }), await Store.setSettings({
      performanceMode: !0,
      wallpaperType: "preset",
      wallpaperPreset: "blue",
      wallpaperCloudUrl: "",
      wallpaperGalleryId: "",
      wallpaperYoutubeId: "",
      wallpaperLocal: !1
    })
  } else {
    const {
      [PERF_WALLPAPER_BACKUP_KEY]: backup
    } = await chrome.storage.local.get(PERF_WALLPAPER_BACKUP_KEY);
    await Store.setSettings({
      performanceMode: !1,
      ...backup || {}
    }), await chrome.storage.local.remove(PERF_WALLPAPER_BACKUP_KEY)
  }
  state.settings = await Store.getSettings(), appEl.classList.toggle("performance-mode",
      enabling), bgCanvasEl.classList.toggle("performance-mode", enabling),
    await applyWallpaper(!0), applyAccentColor(), renderWallpaperGrids(), enabling || 0 !==
    document.getElementById("particles").children.length || spawnParticles(), toast(enabling ?
      "Performance Mode on — wallpaper paused for speed" :
      "Performance Mode off — wallpaper restored"), scheduleAutoReload()
}), document.getElementById("dockSettings").addEventListener("click", () => {
  syncSettingsToggles(), openModal("settingsModal")
}), document.getElementById("closeSettingsModal").addEventListener("click", () => closeModal(
  "settingsModal")), document.getElementById("settingsModal").addEventListener("click", e => {
  "settingsModal" === e.target.id && closeModal("settingsModal")
});
const settingsPanelTitle = document.getElementById("settingsPanelTitle"),
  SETTINGS_TAB_TITLES = {
    general: "General Settings",
    account: "Account",
    language: "Language",
    support: "Support",
    updates: "Updates"
  };
document.querySelectorAll(".settings-tab-btn").forEach(e => {
    e.addEventListener("click", () => {
      const t = e.dataset.tab;
      document.querySelectorAll(".settings-tab-btn").forEach(t => t.classList.toggle("active",
          t === e)), document.querySelectorAll(".settings-panel").forEach(e => e.classList
          .toggle("hidden", e.dataset.panel !== t)), settingsPanelTitle.textContent =
        SETTINGS_TAB_TITLES[t] || "Settings", ("updates" === t || "support" === t) &&
        refreshUpdatesPanel()
    })
  }),
  (() => {
    const nsVersion = chrome.runtime.getManifest().version;
    document.getElementById("aboutVersionText").textContent = nsVersion;
    document.getElementById("updatesCurrentVersion").textContent = nsVersion;
  })();
const updateFolderStatusEl = document.getElementById("updateFolderStatus"),
  linkUpdateFolderBtn = document.getElementById("linkUpdateFolderBtn"),
  checkUpdateBtn = document.getElementById("checkUpdateBtn"),
  whatsNewBtn = document.getElementById("whatsNewBtn"),
  updateResultBox = document.getElementById("updateResultBox"),
  updateAvailableDot = document.getElementById("updateAvailableDot"),
  dockUpdateDot = document.getElementById("dockUpdateDot"),
  updateProgressToast = document.getElementById("updateProgressToast"),
  updateProgressToastText = document.getElementById("updateProgressToastText");

/** Lights up (or clears) both the Updates-tab dot and the Settings dock corner dot. */
function setUpdateBadge(available) {
  updateAvailableDot.classList.toggle("hidden", !available);
  dockUpdateDot.classList.toggle("hidden", !available);
}

function showUpdateProgressToast(stage) {
  if (!stage) {
    updateProgressToast.classList.add("hidden");
    return;
  }
  updateProgressToastText.textContent = stage;
  updateProgressToast.classList.remove("hidden");
}

/**
 * Turns raw "- New: …" / "- Fixed: …" release-note lines into a properly
 * styled list (tag badge + text) instead of dumping plain dashed text into
 * a box. Lines with no recognized tag still render fine, just without a badge.
 */
const RELEASE_NOTE_TAGS = {
  "new:": {
    label: "New",
    cls: "tag-new"
  },
  "fixed:": {
    label: "Fixed",
    cls: "tag-fixed"
  },
  "improved:": {
    label: "Improved",
    cls: "tag-improved"
  },
  "changed:": {
    label: "Changed",
    cls: "tag-changed"
  }
};
function renderReleaseNotes(rawNotes) {
  const lines = (rawNotes || "").split("\n").map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '<p class="muted">No notes for this release.</p>';
  const items = lines.map(line => {
    let text = line.replace(/^[-*•]\s*/, "");
    let tag = null;
    const lower = text.toLowerCase();
    for (const key of Object.keys(RELEASE_NOTE_TAGS)) {
      if (lower.startsWith(key)) {
        tag = RELEASE_NOTE_TAGS[key];
        text = text.slice(key.length).trim();
        break;
      }
    }
    const badge = tag ? `<span class="release-note-tag ${tag.cls}">${tag.label}</span>` : "";
    return `<li class="release-note-item">${badge}<span class="release-note-text">${escapeHtml(text)}</span></li>`;
  }).join("");
  return `<ul class="release-note-list">${items}</ul>`;
}

/** Opens the dedicated Release Notes overlay instead of cramming notes into a small inline box. */
function openReleaseNotesModal(title, version, rawNotes) {
  document.getElementById("changelogTitle").innerHTML =
    `${title}${version?` <span class="version-pill">v${version}</span>`:""}`;
  document.getElementById("changelogNotes").innerHTML = renderReleaseNotes(rawNotes);
  openModal("changelogModal");
}

// Seed the badge immediately from whatever background.js last found, instead of
// waiting for this page's own delayed check — so it's accurate the instant a new
// tab opens, even if NexSion wasn't open when the update actually became available.
chrome.storage.local.get("nexsion_update_state").then(({
  nexsion_update_state: cached
}) => {
  if (cached) setUpdateBadge(!!cached.available);
}).catch(() => {});

// Live updates from background.js: badge state changes, install progress, and
// "jump to Updates" requests (from a clicked notification or a re-focused tab).
chrome.runtime.onMessage.addListener(message => {
  if (!message) return;
  if (message.type === "nexsion-update-state-changed") {
    setUpdateBadge(!!message.state?.available);
  } else if (message.type === "nexsion-update-progress") {
    showUpdateProgressToast(message.stage);
  } else if (message.type === "nexsion-open-updates") {
    openUpdatesPanelDirectly();
  } else if (message.type === "nexsion-data-changed") {
    // Quick-save from the popup / shortcut / context menu, or an import or a
    // session adopted from the website, wrote to storage in another context —
    // show it without a manual reload. refreshNow() deliberately doesn't touch
    // auth surfaces, so the sign-in gate is reconciled separately below.
    refresh().catch(() => {});
    reconcileAuthAfterExternalChange();
  }
});

/* The website can quietly sign this browser in or out: it talks to
 * background.js ("nexsion-adopt-session" / "nexsion-sign-out"), which
 * broadcasts "nexsion-data-changed". If a new-tab is already open at that
 * moment — often still sitting on the sign-in gate — only refreshing data
 * would leave the gate up or keep showing a session that no longer exists,
 * and realtime sync would stay wrong: the person keeps staring at a stale
 * auth state. So every external data-changed broadcast also reconciles the
 * auth surfaces in both directions. */
let reconcileAuthBusy = !1;
async function reconcileAuthAfterExternalChange() {
  if (reconcileAuthBusy) return;
  reconcileAuthBusy = !0;
  try {
    const signedIn = await CloudSync.isSignedIn();
    await renderAuth(); // gate vs header chip, plus the admin dock re-check
    signedIn ? CloudSync.startRealtimeSync(() => refresh()) : CloudSync.stopRealtimeSync();
  } catch (e) {
    console.warn("[NexSion] Couldn't reconcile auth after an external change:", e)
  } finally {
    reconcileAuthBusy = !1
  }
}

/** Opens Settings straight to the Updates tab and shows the available update, ready to install in one click. */
function openUpdatesPanelDirectly() {
  syncSettingsToggles();
  openModal("settingsModal");
  document.querySelector('.settings-tab-btn[data-tab="updates"]')?.click();
  runUpdateCheck(!0).catch(() => {});
}

// Reached via the notification's "View & Install" action, or a background-opened
// tab: chrome-extension://…/newtab.html?open=updates — land straight on the
// Updates panel with the Install button already visible (the promised "1 click").
if (new URLSearchParams(location.search).get("open") === "updates") {
  window.addEventListener("DOMContentLoaded", () => setTimeout(openUpdatesPanelDirectly, 300));
}
async function refreshUpdatesPanel() {
  try {
    const linked = await NexSionUpdater.isUpdateFolderLinked();
    updateFolderStatusEl.textContent = linked ? "✓ Update folder linked on this device." :
      "Not linked yet — link it once to enable auto-update.";
    linkUpdateFolderBtn.textContent = linked ? "Re-link Update Folder" : "Link Update Folder";
  } catch (e) {
    updateFolderStatusEl.textContent = "Couldn't check update folder status.";
  }
}
linkUpdateFolderBtn.addEventListener("click", async () => {
  linkUpdateFolderBtn.disabled = !0;
  try {
    await NexSionUpdater.linkUpdateFolder();
    toast("Update folder linked — future updates install automatically");
  } catch (e) {
    console.warn("[NexSion] Link update folder failed:", e);
    if ("AbortError" !== e.name) toast(e.message || "Couldn't link that folder");
  } finally {
    linkUpdateFolderBtn.disabled = !1;
    await refreshUpdatesPanel();
  }
});
whatsNewBtn.addEventListener("click", async () => {
  whatsNewBtn.disabled = !0;
  try {
    const data = await NexSionUpdater.fetchReleaseNotes();
    openReleaseNotesModal("📝 What's New", data.version || chrome.runtime.getManifest().version,
      data.notes);
  } catch (e) {
    console.warn("[NexSion] Fetch release notes failed:", e);
    toast("Couldn't load release notes — " + (e.message || "check your connection"));
  } finally {
    whatsNewBtn.disabled = !1;
  }
});
checkUpdateBtn.addEventListener("click", () => runUpdateCheck(!0));
async function runUpdateCheck(showBusyState) {
  if (showBusyState) {
    checkUpdateBtn.disabled = !0;
    updateResultBox.classList.remove("hidden");
    updateResultBox.innerHTML = '<p class="muted">Checking for updates…</p>';
  }
  try {
    const result = await NexSionUpdater.checkForUpdate();
    setUpdateBadge(result.available);
    if (!showBusyState) return result;
    if (!result.available) {
      updateResultBox.innerHTML = `<p class="muted">You're up to date — v${escapeHtml(result.current)}.</p>`;
      return result;
    }
    const notesHtml = renderReleaseNotes(result.notes);
    updateResultBox.innerHTML = `
      <h4 style="margin:0 0 4px;">Update available: v${escapeHtml(result.current)} → v${escapeHtml(result.latest)}</h4>
      <div class="update-notes" style="margin-bottom:10px;">${notesHtml}</div>
      <div class="settings-action-row">
        <button class="btn btn-primary" id="installUpdateBtn">Install</button>
        <button class="btn btn-cancel" id="laterUpdateBtn">Later</button>
      </div>
      <p class="muted" id="installProgressText" style="margin-top:8px;"></p>
    `;
    document.getElementById("laterUpdateBtn").addEventListener("click", () => updateResultBox
      .classList.add("hidden"));
    document.getElementById("installUpdateBtn").addEventListener("click", async () => {
      const installBtn = document.getElementById("installUpdateBtn"),
        laterBtn = document.getElementById("laterUpdateBtn"),
        progressText = document.getElementById("installProgressText");
      installBtn.disabled = !0, laterBtn.disabled = !0;
      try {
        // Chrome won't let an extension write into its own "Load unpacked" folder
        // without an explicit, user-picked folder handle — that's a hard browser
        // security rule with no bypass. Rather than stopping here and sending the
        // person off to click a separate "Link Update Folder" button first, we
        // fold that one-time picker into this exact click, so "Install" always
        // finishes the whole job by itself. After this first time, the link is
        // saved for good — every update after this one (clicked or fully silent
        // via Auto-Update) needs zero extra steps.
        let linked = await NexSionUpdater.isUpdateFolderLinked();
        if (!linked) {
          progressText.textContent =
            "One-time setup — pick the folder you used for \"Load unpacked\"…";
          try {
            await NexSionUpdater.linkUpdateFolder();
            await refreshUpdatesPanel();
            toast("Update folder linked — from now on, updates install with no extra steps");
          } catch (e) {
            progressText.textContent = "AbortError" === e.name ?
              "Setup cancelled — click Install again when you're ready." :
              e.message || "Couldn't link the update folder — click Install to try again.";
            installBtn.disabled = !1, laterBtn.disabled = !1;
            return;
          }
        }
        await NexSionUpdater.installUpdate(result.zipUrl, stage => {
          progressText.textContent = stage, showUpdateProgressToast(stage)
        }, result.sha256, result.latest);
        // If we get here without a reload having happened yet, the tab is about to be replaced anyway.
      } catch (e) {
        console.error("[NexSion] Update install failed:", e);
        progressText.textContent = "Update failed — " + (e.message || "please try again.");
        showUpdateProgressToast(null);
        installBtn.disabled = !1, laterBtn.disabled = !1;
      }
    });
    return result;
  } catch (e) {
    console.warn("[NexSion] Check for update failed:", e);
    if (showBusyState) updateResultBox.innerHTML =
      `<p class="muted">Couldn't check for updates — ${escapeHtml(e.message||"check your connection")}.</p>`;
    return null;
  } finally {
    if (showBusyState) checkUpdateBtn.disabled = !1;
  }
}
// Update check waits for the first idle moment instead of a fixed 4s — on slow
// machines or slow networks it no longer competes with the startup render.
idleAfterStartup(() => runUpdateCheck(!1).catch(() => {})),
  document.getElementById("cloudPushBtn").addEventListener("click", async () => {
    if (!await Store.getUser()) return void toast("Sign in first to back up to the cloud");
    const e = document.getElementById("cloudPushBtn");
    e.disabled = !0;
    try {
      await CloudSync.forcePushToCloud(), toast("Backed up to the cloud")
    } catch (e) {
      console.error(e), toast("Cloud backup failed — check your connection and try again")
    } finally {
      e.disabled = !1
    }
  }), document.getElementById("cloudPullBtn").addEventListener("click", async () => {
    if (!await Store.getUser()) return void toast("Sign in first to restore from the cloud");
    if (!await showConfirm(
        "This overwrites your current boards and links on this device with your cloud backup. Continue?",
        "Restore")) return;
    const e = document.getElementById("cloudPullBtn");
    e.disabled = !0;
    try {
      await CloudSync.forcePullFromCloud(), await refresh(), toast("Restored from the cloud")
    } catch (e) {
      console.error(e), toast("No cloud backup found for this account yet" === e.message ?
        "No cloud backup found for this account yet" :
        "Cloud restore failed — check your connection and try again")
    } finally {
      e.disabled = !1
    }
  }), document.getElementById("exportDataBtn").addEventListener("click", async () => {
    const e = await Store.exportAllData(),
      t = new Blob([JSON.stringify(e, null, 2)], {
        type: "application/json"
      }),
      a = URL.createObjectURL(t),
      n = document.createElement("a");
    n.href = a, n.download = `nexsion-backup-${(new Date).toISOString().slice(0,10)}.json`,
      document.body.appendChild(n), n.click(), n.remove(), setTimeout(() => URL.revokeObjectURL(a), 3e4), toast(
        "Backup downloaded")
  });
const importDataFileInput = document.getElementById("importDataFileInput");
document.getElementById("importDataBtn").addEventListener("click", () => importDataFileInput
.click()), importDataFileInput.addEventListener("change", async () => {
  const e = importDataFileInput.files[0];
  if (importDataFileInput.value = "", e && e.size > 5e7) return void toast(
    "That file is too large to be a NexSion backup");
  if (e && await showConfirm(
      "Importing will replace your current boards and links on this device with the backup file (your current data is kept as a safety copy until the next import). Continue?",
      "Import")) try {
    const t = await e.text(),
      a = JSON.parse(t),
      r = await Store.importAllData(a);
    await refresh(), toast(`Backup imported — ${r.pages} page${1===r.pages?"":"s"}, ${r.links} link${1===r.links?"":"s"}`)
  } catch (e) {
    console.error("Import failed:", e), toast(e instanceof SyntaxError ?
      "Couldn't import that file — it isn't valid JSON" : e && e.message && e.message.length < 140 ? e
      .message : "Couldn't import that file — is it a valid NexSion backup?")
  }
}), document.getElementById("deleteAccountBtn").addEventListener("click", async () => {
  if (await Store.getUser()) {
    if (await showConfirm(
        "This permanently deletes your cloud backup, your Google-linked account, AND your boards/links on this device. This can't be undone.",
        "Delete Account")) try {
      CloudSync.stopRealtimeSync(), await Auth.deleteAccount(), await Store.deleteAllLocalData(),
        seededThisSession = !1, closeModal("settingsModal"), await renderAuth(), await refresh(), toast(
          "Account deleted")
    } catch (e) {
      // Auth.deleteAccount() now throws unless the cloud backup AND account were really removed —
      // nothing local has been touched in that case.
      console.error(e), toast(e && e.message && e.message.length < 160 ? e.message :
        "Couldn't delete the account — try again"), await CloudSync.isSignedIn() && CloudSync
        .startRealtimeSync(() => refresh())
    }
  } else toast("Sign in first to delete a cloud account")
});
const bgCanvasEl = document.getElementById("bgCanvas"),
  bgWallpaperImg = document.getElementById("bgWallpaperImg"),
  bgWallpaperVideo = document.getElementById("bgWallpaperVideo"),
  themeDarkBtn = document.getElementById("themeDarkBtn"),
  themeLightBtn = document.getElementById("themeLightBtn"),
  wallpaperGridLiveEl = document.getElementById("wallpaperGridLive"),
  wallpaperGridStillEl = document.getElementById("wallpaperGridStill"),
  wallpaperFileInput = document.getElementById("wallpaperFileInput"),
  NEXSION_WALLPAPER_CDN_BASE = "https://nexsion-wallpapers.netlify.app/",
  DEFAULT_PRESET_ACCENT = "#3b9eff";
/* The wallpaper lists are rebuilt at load (and on every catalog change) from the
 * built-ins, the publisher's wallpapers.json, and (for admins) their own saved
 * catalog — see rebuildWallpaperCatalog() below. They start as the built-ins
 * so nothing that touches them before the first rebuild ever sees an empty array. */
let NEXSION_LIVE_WALLPAPERS = [{
    id: "1.mp4",
    kind: "video",
    name: "Live Wallpaper 1"
  }, {
    id: "2.mp4",
    kind: "video",
    name: "Live Wallpaper 2"
  }, {
    id: "3.mp4",
    kind: "video",
    name: "Live Wallpaper 3"
  }, {
    id: "4.mp4",
    kind: "video",
    name: "Live Wallpaper 4"
  }, {
    id: "5.mp4",
    kind: "video",
    name: "Live Wallpaper 5"
  }, {
    id: "6.mp4",
    kind: "video",
    name: "Live Wallpaper 6"
  }].map(e => ({
    ...e,
    url: NEXSION_WALLPAPER_CDN_BASE + e.id
  })),
  NEXSION_STILL_WALLPAPERS = [{
    id: "1.png",
    kind: "image",
    name: "Still Wallpaper 1"
  }, {
    id: "2.png",
    kind: "image",
    name: "Still Wallpaper 2"
  }, {
    id: "3.png",
    kind: "image",
    name: "Still Wallpaper 3"
  }, {
    id: "4.png",
    kind: "image",
    name: "Still Wallpaper 4"
  }, {
    id: "5.png",
    kind: "image",
    name: "Still Wallpaper 5"
  }, {
    id: "6.png",
    kind: "image",
    name: "Still Wallpaper 6"
  }].map(e => ({
    ...e,
    url: NEXSION_WALLPAPER_CDN_BASE + e.id
  }));

function applyAccentColor() {
  const e = state.settings.accentColor;
  document.documentElement.style.setProperty("--accent", e || "#3b9eff"), state.settings
    .accentColorSecondary ? document.documentElement.style.setProperty("--accent-secondary", state
      .settings.accentColorSecondary) : document.documentElement.style.removeProperty(
      "--accent-secondary"), state.settings.mutedTextColor ? document.documentElement.style
    .setProperty("--muted", state.settings.mutedTextColor) : document.documentElement.style
    .removeProperty("--muted"), state.settings.textColor ? document.documentElement.style
    .setProperty("--ink", state.settings.textColor) : document.documentElement.style.removeProperty(
      "--ink")
}

function rgbToHsl(r, g, b) {
  r /= 255, g /= 255, b /= 255;
  const mx = Math.max(r, g, b),
    mn = Math.min(r, g, b);
  let h = 0,
    sVal = 0;
  const l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    sVal = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6
  }
  return {
    h,
    s: sVal,
    l
  }
}

function hslToRgb(h, s, l) {
  let r, g, b;
  if (0 === s) r = g = b = l;
  else {
    const hue2rgb = (p, q, t) => {
        t < 0 && (t += 1), t > 1 && (t -= 1);
        return t < 1 / 6 ? p + (q - p) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 -
          t) * 6 : p
      },
      q = l < 0.5 ? l * (1 + s) : l + s - l * s,
      p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3), g = hue2rgb(p, q, h), b = hue2rgb(p, q, h - 1 / 3)
  }
  return {
    r: Math.round(255 * r),
    g: Math.round(255 * g),
    b: Math.round(255 * b)
  }
}

function paletteToHex(r, g, b) {
  return "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2,
    "0")).join("")
}

function relLum(r, g, b) {
  const lin = v => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(l1, l2) {
  const hi = Math.max(l1, l2) + 0.05,
    lo = Math.min(l1, l2) + 0.05;
  return hi / lo
}

function extractPaletteColors(sourceEl) {
  try {
    const canvas = document.createElement("canvas"),
      w = canvas.width = 48,
      h = canvas.height = 48,
      ctx = canvas.getContext("2d");
    ctx.drawImage(sourceEl, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const hueBuckets = new Map();
    let lumSum = 0,
      lumCount = 0,
      rSum = 0,
      gSum = 0,
      bSum = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i],
        g = data[i + 1],
        b = data[i + 2],
        a = data[i + 3];
      if (a < 125) continue;
      lumSum += relLum(r, g, b), lumCount++, rSum += r, gSum += g, bSum += b;
      const hsl = rgbToHsl(r, g, b);
      if (hsl.s < 0.15 || hsl.l < 0.08 || hsl.l > 0.92) continue;
      const bin = Math.floor(36 * hsl.h),
        bucket = hueBuckets.get(bin);
      bucket ? (bucket.count++, bucket.sSum += hsl.s, bucket.lSum += hsl.l, bucket.hSum += hsl.h) :
        hueBuckets.set(bin, {
          count: 1,
          sSum: hsl.s,
          lSum: hsl.l,
          hSum: hsl.h
        });
    }
    if (!lumCount) return null;
    const avgLum = lumSum / lumCount,
      avgR = rSum / lumCount,
      avgG = gSum / lumCount,
      avgB = bSum / lumCount,
      isDarkBg = avgLum < 0.5;
    const buckets = Array.from(hueBuckets.values()).map(b => ({
      h: b.hSum / b.count,
      s: b.sSum / b.count,
      l: b.lSum / b.count,
      count: b.count
    })).sort((a, b) => b.count * (0.5 + b.s) - a.count * (0.5 + a.s));
    const textRgb = isDarkBg ? {
        r: 238,
        g: 243,
        b: 240
      } : {
        r: 16,
        g: 32,
        b: 26
      },
      textHex = paletteToHex(textRgb.r, textRgb.g, textRgb.b),
      textLum = relLum(textRgb.r, textRgb.g, textRgb.b),
      bgLum = relLum(avgR, avgG, avgB);

    function pickAccent(bucket, fallbackHue) {
      const h = bucket ? bucket.h : fallbackHue,
        s = Math.max(0.55, bucket ? bucket.s : 0.6);
      let l = isDarkBg ? 0.58 : 0.42,
        rgb = hslToRgb(h, s, l),
        lum = relLum(rgb.r, rgb.g, rgb.b),
        tries = 0;
      while (tries < 6 && (contrastRatio(lum, textLum) < 2.2 || contrastRatio(lum, bgLum) < 1.6)) {
        l += isDarkBg ? 0.06 : -0.06, l = Math.max(0.2, Math.min(0.8, l)), rgb = hslToRgb(h, s, l),
          lum = relLum(rgb.r, rgb.g, rgb.b), tries++;
      }
      return {
        h,
        s,
        l,
        rgb
      }
    }
    const primary = pickAccent(buckets[0], 0.58);
    const secondaryBucket = buckets.find(b => {
      let d = Math.abs(b.h - primary.h);
      return d = Math.min(d, 1 - d), d > 0.14
    });
    const secondary = pickAccent(secondaryBucket, (primary.h + 0.5) % 1);
    const mutedRgb = {
      r: 0.55 * textRgb.r + 0.45 * avgR,
      g: 0.55 * textRgb.g + 0.45 * avgG,
      b: 0.55 * textRgb.b + 0.45 * avgB
    };
    let mutedLum = relLum(mutedRgb.r, mutedRgb.g, mutedRgb.b),
      mutedTries = 0;
    while (mutedTries < 4 && contrastRatio(mutedLum, bgLum) < 1.8) {
      const step = isDarkBg ? 12 : -12;
      mutedRgb.r = Math.max(0, Math.min(255, mutedRgb.r + step)), mutedRgb.g = Math.max(0, Math.min(
          255, mutedRgb.g + step)), mutedRgb.b = Math.max(0, Math.min(255, mutedRgb.b + step)),
        mutedLum = relLum(mutedRgb.r, mutedRgb.g, mutedRgb.b), mutedTries++;
    }
    return {
      primary: paletteToHex(primary.rgb.r, primary.rgb.g, primary.rgb.b),
      secondary: paletteToHex(secondary.rgb.r, secondary.rgb.g, secondary.rgb.b),
      text: textHex,
      muted: paletteToHex(mutedRgb.r, mutedRgb.g, mutedRgb.b),
      mood: isDarkBg ? "dark" : "light",
      hueDeg: Math.round(360 * primary.h)
    };
  } catch (e) {
    return console.warn("[NexSion] Palette extraction failed:", e), null
  }
}
async function applyPaletteFrom(sourceEl) {
  const p = extractPaletteColors(sourceEl);
  return p && (await Store.setSettings({
      accentColor: p.primary,
      accentColorSecondary: p.secondary,
      textColor: p.text,
      mutedTextColor: p.muted,
      accentHueDeg: p.hueDeg,
      accentMood: p.mood
    }), state.settings = await Store.getSettings(), applyAccentColor(), "function" ==
    typeof syncColorPickers && syncColorPickers(), "function" ==
    typeof renderChromeThemeSuggestion && renderChromeThemeSuggestion(p)), p;
}

function waitForLiveVideoFrame(video) {
  return new Promise(resolve => {
    if (video.readyState >= 2 && video.videoWidth > 0) return void resolve();
    let done = !1;

    function finish() {
      done || (done = !0, resolve())
    }
    "requestVideoFrameCallback" in video ? video.requestVideoFrameCallback(() => finish()) :
      function poll(start) {
        video.readyState >= 2 && video.videoWidth > 0 ? finish() : Date.now() - start > 3500 ?
          finish() : setTimeout(() => poll(start), 100);
      }(Date.now());
    setTimeout(finish, 4e3);
  });
}
async function applyPaletteFromLiveBackground(kind) {
  let sourceEl;
  if ("video" === kind) {
    await waitForLiveVideoFrame(bgWallpaperVideo);
    sourceEl = bgWallpaperVideo;
  } else {
    sourceEl = bgWallpaperImg;
    sourceEl.complete && sourceEl.naturalWidth || await new Promise(resolve => {
      sourceEl.addEventListener("load", resolve, {
        once: !0
      }), sourceEl.addEventListener("error", resolve, {
        once: !0
      });
    });
  }
  console.log("[NexSion][palette] live source ready — size:", sourceEl.videoWidth || sourceEl
    .naturalWidth, "x", sourceEl.videoHeight || sourceEl.naturalHeight, "readyState:", sourceEl
    .readyState);
  const p = extractPaletteColors(sourceEl);
  console.log("[NexSion][palette] extraction result:", p);
  if (!p) return console.warn("[NexSion][palette] extraction returned null — nothing to apply"),
    null;
  await Store.setSettings({
    accentColor: p.primary,
    accentColorSecondary: p.secondary,
    textColor: p.text,
    mutedTextColor: p.muted,
    accentHueDeg: p.hueDeg,
    accentMood: p.mood
  });
  state.settings = await Store.getSettings();
  applyAccentColor();
  "function" == typeof syncColorPickers && syncColorPickers(), "function" ==
    typeof renderChromeThemeSuggestion && renderChromeThemeSuggestion(p);
  return p;
}

function moodNameForHue(hueDeg) {
  const h = ((hueDeg % 360) + 360) % 360,
    stops = [{
      max: 15,
      name: "Warm Red"
    }, {
      max: 45,
      name: "Orange"
    }, {
      max: 70,
      name: "Golden Yellow"
    }, {
      max: 150,
      name: "Green"
    }, {
      max: 200,
      name: "Teal"
    }, {
      max: 250,
      name: "Deep Blue"
    }, {
      max: 290,
      name: "Purple"
    }, {
      max: 330,
      name: "Magenta"
    }, {
      max: 361,
      name: "Rose"
    }],
    m = stops.find(s => h <= s.max);
  return m ? m.name : "Neutral";
}

function renderChromeThemeSuggestion(palette) {
  const swatch = document.getElementById("chromeThemeSuggestSwatch"),
    nameEl = document.getElementById("chromeThemeSuggestName"),
    btn = document.getElementById("chromeThemeSuggestBtn");
  if (!swatch) return;
  if (!palette || null == palette.hueDeg) {
    nameEl.textContent = "Set a wallpaper to get a matching suggestion", btn.href = "#", swatch
      .style.background = "var(--card-border)";
    return
  }
  const moodWord = ("dark" === palette.mood ? "Dark " : "Light ") + moodNameForHue(palette.hueDeg);
  swatch.style.background = palette.primary || "var(--accent)",
    nameEl.textContent = `Closest match: "${moodWord}" Chrome theme`,
    btn.href = "https://chromewebstore.google.com/search/" + encodeURIComponent(moodWord +
      " chrome theme");
}
async function extractAndSaveAccentFromUrl(e, t) {
  if (!t) try {
    const t = new Image;
    t.crossOrigin = "anonymous", await new Promise((a, n) => {
      t.onload = a, t.onerror = n, t.src = e
    }), await applyPaletteFrom(t)
  } catch (e) {
    console.warn("[NexSion] Accent extraction from URL skipped (likely CORS):", e)
  }
}

function scheduleAutoReload(delay) {
  setTimeout(() => location.reload(), delay || 700)
}
let currentWallpaperObjectUrl = null;

function showWallpaperMedia(e, ...t) {
  t.forEach(e => {
    e.style.display = "none", "IFRAME" === e.tagName ? e.src = "about:blank" : e
      .removeAttribute("src")
  }), e.style.display = "block"
}

function hideWallpaperMedia() {
  [bgWallpaperImg, bgWallpaperVideo].forEach(e => {
    e.style.display = "none", e.removeAttribute("src")
  })
}
// Performance/bug fix: applyWallpaper() used to run on every refresh(), meaning a
// single bookmark delete re-read the blob from IndexedDB, recreated the object URL
// and *restarted the video wallpaper from frame 0*. Now it only re-runs when a
// wallpaper-relevant setting actually changed.
let lastWallpaperSignature = null;

function wallpaperSignature(s) {
  return JSON.stringify([
    s.wallpaperType,
    s.wallpaperLocal,
    s.wallpaperGalleryId,
    s.wallpaperCloudUrl,
  ]);
}

async function applyWallpaper(force = false) {
  const signature = wallpaperSignature(state.settings);
  if (!force && signature === lastWallpaperSignature) return;
  lastWallpaperSignature = signature;
  return applyWallpaperNow();
}

// ---- wallpaper readiness (the cold-start gate waits on this) --------------------------------
let wallpaperReady = Promise.resolve();
let wallpaperApplyToken = 0; // bumped on every apply; late async work for an older wallpaper checks it and bails

function whenWallpaperMediaReady(el, done) {
  const isVideo = "VIDEO" === el.tagName;
  if (isVideo ? el.readyState >= 2 : el.complete && el.naturalWidth) return void done();
  const ev = isVideo ? "loadeddata" : "load",
    fin = () => {
      el.removeEventListener(ev, fin);
      el.removeEventListener("error", fin);
      done();
    };
  el.addEventListener(ev, fin);
  el.addEventListener("error", fin);
}

function waitWallpaperReady(maxMs) {
  return Promise.race([wallpaperReady, new Promise(resolve => setTimeout(resolve, maxMs))]);
}

// ---- link wallpapers (a video the user pasted a link to) -------------------------------------
// Only the link is synced (settings.wallpaperCloudUrl). Each device keeps its own downloaded copy
// in IndexedDB and rebuilds it from the link: it plays the link straight away, saves a copy in the
// background, and uses the saved copy from then on.
let customWallpaper = null; // { key, url, record|null } — the active link wallpaper, for the status line / optimizer
let wallpaperCacheState = { state: "idle" }; // idle | downloading(pct) | cached | unavailable(reason) | failed(reason)
let wallpaperOptimizeState = { state: "idle" }; // idle | running(pct) | done | failed(reason)
let optimizeAbort = null;
let lagCheckToken = -1;
let streamWatch = null;

function showStreamedWallpaper(kind, url) {
  if ("video" === kind) {
    bgWallpaperVideo.src !== url && (bgWallpaperVideo.src = url);
    showWallpaperMedia(bgWallpaperVideo, bgWallpaperImg);
    bgWallpaperVideo.play?.().catch(() => {});
  } else {
    bgWallpaperImg.src = url;
    showWallpaperMedia(bgWallpaperImg, bgWallpaperVideo);
  }
}

// A link that won't load (404, expired, hot-link blocked) must not leave a black screen.
bgWallpaperVideo.addEventListener("error", () => {
  const w = streamWatch;
  if (!w || w.token !== wallpaperApplyToken || bgWallpaperVideo.getAttribute("src") !== w.url) return;
  streamWatch = null;
  hideWallpaperMedia();
  bgCanvasEl.classList.remove("has-wallpaper");
  appEl.classList.remove("bg-canvas-has-wallpaper");
  bgCanvasEl.dataset.preset = "blue";
  wallpaperCacheState = { state: "failed", reason: "http" };
  updateWallpaperUrlStatus();
  toast("Couldn't load your wallpaper link — showing the default for now");
});
// Belt and braces for looping: a recorded (optimized) file that ever reports "ended" restarts itself.
bgWallpaperVideo.addEventListener("ended", () => {
  bgWallpaperVideo.currentTime = 0;
  bgWallpaperVideo.play?.().catch(() => {});
});

function savePosterFrom(el) {
  try {
    if (!el.currentSrc || !el.currentSrc.startsWith("blob:")) return; // a cross-origin stream would taint the canvas
    const poster = self.WallpaperManager.capturePoster(el);
    poster && self.WallpaperManager.bootCacheSet({ poster });
  } catch {}
}

async function applyCustomVideoWallpaper(url, token) {
  const WM = self.WallpaperManager,
    chk = WM.checkUrl(url, { mode: "stream" });
  if (!chk.ok) return customWallpaper = null, false; // a junk link that arrived from the cloud is ignored, never played
  let key = null,
    rec = null;
  try {
    key = await WM.urlKey(chk.url);
    rec = await self.WallpaperDB.getCustom(key);
  } catch (err) {
    console.warn("[NexSion] Couldn't read the saved link wallpaper:", err);
  }
  if (token !== wallpaperApplyToken) return false;
  if (rec && rec.blob) { // saved copy on this device — instant, offline-safe
    currentWallpaperObjectUrl = URL.createObjectURL(rec.blob);
    bgWallpaperVideo.src = currentWallpaperObjectUrl;
    showWallpaperMedia(bgWallpaperVideo, bgWallpaperImg);
    bgWallpaperVideo.play?.().catch(() => {});
    customWallpaper = { key, url: chk.url, record: rec };
    wallpaperCacheState = { state: "cached" };
    scheduleLagCheck(token);
    return true;
  }
  // No copy here yet (new browser after sign-in, or the cache was cleared): play the link right away
  // so the home page is never bare, and save a copy in the background.
  showStreamedWallpaper("video", chk.url);
  streamWatch = { url: chk.url, token };
  customWallpaper = { key, url: chk.url, record: null };
  cacheCustomWallpaperInBackground(chk.url, token);
  return true;
}

function cacheCustomWallpaperInBackground(url, token) {
  const WM = self.WallpaperManager,
    chk = WM.checkUrl(url, { mode: "download" });
  if (!chk.ok) { // e.g. an old http:// link — streaming is all it can do
    wallpaperCacheState = { state: "unavailable", reason: chk.reason };
    return void updateWallpaperUrlStatus();
  }
  wallpaperCacheState = { state: "downloading", pct: 0 };
  updateWallpaperUrlStatus();
  idleAfterStartup(() => {
    if (token !== wallpaperApplyToken) return;
    cacheCustomWallpaper(chk.url, token);
  });
}

// Shared by the background caching and the "Save a copy here" button.
async function cacheCustomWallpaper(url, token) {
  const WM = self.WallpaperManager;
  let lastPct = -2;
  wallpaperCacheState = { state: "downloading", pct: 0 };
  updateWallpaperUrlStatus();
  const res = await WM.ensureCached(url, {
    onProgress: pct => {
      if (token !== wallpaperApplyToken || pct === lastPct) return;
      lastPct = pct;
      wallpaperCacheState = { state: "downloading", pct };
      updateWallpaperUrlStatus();
    }
  });
  if (token !== wallpaperApplyToken) return res;
  if (res.ok && "video" === res.kind) {
    customWallpaper && customWallpaper.url === url && (customWallpaper.record = res.record);
    wallpaperCacheState = { state: "cached" };
    scheduleLagCheck(token);
  } else {
    wallpaperCacheState = { state: res.ok ? "failed" : (res.reason === "cors" || res.reason === "denied") ? "unavailable" : "failed", reason: res.ok ? "notvideo" : res.reason };
  }
  updateWallpaperUrlStatus();
  return res;
}

function cacheGalleryWallpaperInBackground(galleryId) {
  idleAfterStartup(() => {
    ensureGalleryBlobAvailable(galleryId).catch(() => {});
  });
}

// ---- smoothness: only a heavy video that is visibly dropping frames gets a lighter copy --------
function scheduleLagCheck(token) {
  if (lagCheckToken === token) return;
  lagCheckToken = token;
  const arm = () => setTimeout(() => runLagCheck(token), 7000);
  !bgWallpaperVideo.paused && bgWallpaperVideo.readyState >= 3 ? arm() : bgWallpaperVideo.addEventListener("playing", arm, { once: true });
}

async function runLagCheck(token) {
  const WM = self.WallpaperManager,
    cw = customWallpaper;
  if (token !== wallpaperApplyToken || !cw || !cw.record || document.hidden || state.settings.performanceMode) return;
  const rec = cw.record;
  if (rec.optimized || rec.optimizeTried || "running" === wallpaperOptimizeState.state) return;
  if (!WM.isHeavy(rec) || !WM.canOptimize(rec) || !WM.looksLaggy(bgWallpaperVideo)) return;
  await optimizeCustomWallpaper(cw, token);
}

async function optimizeCustomWallpaper(cw, token) {
  const WM = self.WallpaperManager;
  optimizeAbort = new AbortController();
  wallpaperOptimizeState = { state: "running", pct: 0 };
  updateWallpaperUrlStatus();
  toast("This wallpaper is heavy for your computer — making a lighter copy in the background");
  // The playing wallpaper is exactly what is struggling: freeze it on its current frame while the copy is
  // made so the machine's whole decoder budget goes to that (resumes below, or via the swap).
  bgWallpaperVideo.pause?.();
  let lastPct = -1;
  try {
    const out = await WM.optimize(cw.record.blob, cw.record, {
      signal: optimizeAbort.signal,
      onProgress: pct => {
        if (pct === lastPct) return;
        lastPct = pct;
        wallpaperOptimizeState = { state: "running", pct };
        updateWallpaperUrlStatus();
      }
    });
    const saved = await WM.storeOptimized(cw.key, out);
    saved && (cw.record = saved);
    wallpaperOptimizeState = { state: "done" };
    token === wallpaperApplyToken && await crossfadeWallpaperVideoTo(out.blob);
    toast("Wallpaper optimized — smoother playback");
  } catch (err) {
    wallpaperOptimizeState = { state: "failed", reason: err && err.reason || "error" };
    await WM.markOptimizeTried(cw.key, err && err.reason); // never retry in a loop
    console.warn("[NexSion] Wallpaper optimization skipped:", err);
  } finally {
    optimizeAbort = null;
    updateWallpaperUrlStatus();
    "block" === bgWallpaperVideo.style.display && !document.hidden && bgWallpaperVideo.play?.().catch(() => {});
  }
}

async function crossfadeWallpaperVideoTo(blob) {
  const next = URL.createObjectURL(blob),
    prev = currentWallpaperObjectUrl;
  bgWallpaperVideo.style.transition = "opacity .35s ease";
  bgWallpaperVideo.style.opacity = "0";
  await new Promise(resolve => setTimeout(resolve, 370));
  currentWallpaperObjectUrl = next;
  bgWallpaperVideo.src = next;
  await new Promise(resolve => {
    bgWallpaperVideo.addEventListener("loadeddata", resolve, { once: true });
    bgWallpaperVideo.addEventListener("error", resolve, { once: true });
    setTimeout(resolve, 3000);
  });
  bgWallpaperVideo.play?.().catch(() => {});
  bgWallpaperVideo.style.opacity = "1";
  prev && URL.revokeObjectURL(prev);
  setTimeout(() => {
    bgWallpaperVideo.style.transition = "";
    bgWallpaperVideo.style.opacity = "";
  }, 400);
}

async function applyWallpaperNow() {
  const e = state.settings,
    isMedia = "image" === e.wallpaperType || "video" === e.wallpaperType,
    token = ++wallpaperApplyToken;
  let resolveReady;
  wallpaperReady = new Promise(resolve => resolveReady = resolve);
  currentWallpaperObjectUrl && (URL.revokeObjectURL(currentWallpaperObjectUrl), currentWallpaperObjectUrl = null);
  streamWatch = null;
  customWallpaper = null;
  wallpaperCacheState = { state: "idle" };
  let shown = false;
  try {
    // wallpaperLocal is a per-device flag, so it is NOT synced. A gallery wallpaper chosen on
    // another device arrives as just a gallery id — treat that as "local" too.
    if (isMedia && (e.wallpaperLocal || e.wallpaperGalleryId)) {
      let blob = null;
      try {
        blob = e.wallpaperGalleryId ? await self.WallpaperDB.getGalleryBlob(e.wallpaperGalleryId) :
          await self.WallpaperDB.getBlob()
      } catch (err) {
        console.warn("[NexSion] Couldn't read wallpaper from IndexedDB:", err)
      }
      if (token !== wallpaperApplyToken) return;
      if (blob) {
        currentWallpaperObjectUrl = URL.createObjectURL(blob);
        shown = true;
        "video" === e.wallpaperType ? (bgWallpaperVideo.src = currentWallpaperObjectUrl, showWallpaperMedia(
          bgWallpaperVideo, bgWallpaperImg), bgWallpaperVideo.play?.().catch(() => {})) : (bgWallpaperImg
          .src = currentWallpaperObjectUrl, showWallpaperMedia(bgWallpaperImg, bgWallpaperVideo))
      } else if (e.wallpaperGalleryId) {
        // Chosen on another device and not downloaded here yet. The page no longer waits for the
        // download: the CDN copy plays straight away and a saved copy is made in the background.
        shown = true;
        showStreamedWallpaper(e.wallpaperType, NEXSION_WALLPAPER_CDN_BASE + e.wallpaperGalleryId);
        cacheGalleryWallpaperInBackground(e.wallpaperGalleryId);
      }
    } else if (isMedia && e.wallpaperCloudUrl) {
      if ("video" === e.wallpaperType) {
        shown = await applyCustomVideoWallpaper(e.wallpaperCloudUrl, token);
        if (token !== wallpaperApplyToken) return;
      } else if (self.WallpaperManager.checkUrl(e.wallpaperCloudUrl, { mode: "stream" }).ok) {
        shown = true;
        showStreamedWallpaper("image", e.wallpaperCloudUrl);
      }
    }
    shown || (hideWallpaperMedia(), bgCanvasEl.dataset.preset = "blue");
    bgCanvasEl.classList.toggle("has-wallpaper", shown);
    appEl.classList.toggle("bg-canvas-has-wallpaper", shown);
    appEl.classList.add("visuals-ready");
    if (shown) {
      const el = "video" === e.wallpaperType ? bgWallpaperVideo : bgWallpaperImg;
      whenWallpaperMediaReady(el, () => {
        resolveReady();
        document.getElementById("nexsionBootPoster")?.remove(); // the real wallpaper is showing — drop the placeholder frame
        token === wallpaperApplyToken && el === bgWallpaperVideo && savePosterFrom(el);
      });
    } else {
      self.WallpaperManager.bootCacheSet({ poster: null });
      document.getElementById("nexsionBootPoster")?.remove();
    }
    "video" === e.wallpaperType && shown || self.WallpaperManager.bootCacheSet({ poster: null });
    updateWallpaperUrlStatus();
  } finally {
    // never leave the gate waiting on something that can no longer happen
    shown || resolveReady();
    setTimeout(resolveReady, 6000);
  }
}
let previewingWallpaper = null;

function downloadWithProgress(url, onProgress) {
  return fetch(url).then(res => {
    if (!res.ok) throw new Error("Download failed: " + res.status);
    const total = Number(res.headers.get("Content-Length")) || 0;
    if (!res.body || !res.body.getReader) return res.blob();
    const reader = res.body.getReader(),
      chunks = [];
    let received = 0;
    return new Promise((resolve, reject) => {
      function pump() {
        reader.read().then(({
          done,
          value
        }) => {
          if (done) return void resolve(new Blob(chunks));
          chunks.push(value), received += value.length;
          total && onProgress(Math.min(100, Math.round(received / total * 100))),
        pump();
        }).catch(reject);
      }
      pump();
    });
  });
}
async function ensureGalleryBlobAvailable(galleryId) {
  try {
    const existing = await self.WallpaperDB.getGalleryBlob(galleryId);
    if (existing) return existing;
  } catch (e) {}
  try {
    toast("Downloading your saved wallpaper…");
    const blob = await downloadWithProgress(NEXSION_WALLPAPER_CDN_BASE + galleryId, () => {});
    return await self.WallpaperDB.saveGalleryBlob(galleryId, blob), blob;
  } catch (e) {
    return console.warn("[NexSion] Couldn't re-download gallery wallpaper:", e), null;
  }
}

function renderWallpaperSwatch(item) {
  const active = state.settings.wallpaperGalleryId === item.id,
    btn = document.createElement("button");
  btn.className = "wallpaper-swatch" + (active ? " active" : ""), btn.dataset.wallpaperId = item.id;
  const preview = document.createElement("div");
  preview.className = "wallpaper-swatch-preview";
  if ("video" === item.kind) {
    const v = document.createElement("video");
    v.src = item.url, v.muted = !0, v.loop = !0, v.autoplay = !0, v.playsInline = !0, v.preload =
      "metadata";
    preview.appendChild(v);
  } else {
    const img = document.createElement("img");
    img.src = item.url, img.alt = item.name, img.loading = "lazy";
    preview.appendChild(img);
  }
  const name = document.createElement("div");
  name.className = "wallpaper-swatch-name", name.textContent = item.name;
  btn.append(preview, name);
  btn.addEventListener("click", () => openWallpaperPreview(item));
  return btn;
}
let wallpaperGridsBuilt = !1;

function renderWallpaperGrids() {
  if (wallpaperGridsBuilt) return void document.querySelectorAll(".wallpaper-swatch").forEach(
  btn => {
    btn.classList.toggle("active", state.settings.wallpaperGalleryId === btn.dataset
      .wallpaperId);
  });
  wallpaperGridsBuilt = !0;
  wallpaperGridLiveEl.innerHTML = "", wallpaperGridStillEl.innerHTML = "";
  const liveBadge = document.getElementById("wallpaperCountLive"),
    stillBadge = document.getElementById("wallpaperCountStill");
  liveBadge && (liveBadge.textContent = NEXSION_LIVE_WALLPAPERS.length),
    stillBadge && (stillBadge.textContent = NEXSION_STILL_WALLPAPERS.length);
  NEXSION_LIVE_WALLPAPERS.forEach(item => wallpaperGridLiveEl.appendChild(renderWallpaperSwatch(
      item))),
    NEXSION_STILL_WALLPAPERS.forEach(item => wallpaperGridStillEl.appendChild(renderWallpaperSwatch(
      item)));
}

function openWallpaperPreview(item) {
  previewingWallpaper = item;
  const media = document.getElementById("wallpaperPreviewMedia");
  media.innerHTML = "";
  document.getElementById("wallpaperPreviewName").textContent = item.name;
  if ("video" === item.kind) {
    const v = document.createElement("video");
    v.src = item.url, v.muted = !0, v.loop = !0, v.autoplay = !0, v.playsInline = !0;
    media.appendChild(v);
  } else {
    const img = document.createElement("img");
    img.src = item.url, img.alt = item.name;
    media.appendChild(img);
  }
  document.getElementById("wallpaperDownloadProgress").classList.add("hidden"),
    document.getElementById("wallpaperDownloadLabel").classList.add("hidden"),
    document.getElementById("wallpaperDownloadBar").style.width = "0%",
    openModal("wallpaperPreviewModal");
}
document.getElementById("closeWallpaperPreviewModal").addEventListener("click", () => closeModal(
    "wallpaperPreviewModal")),
  document.getElementById("wallpaperPreviewCancelBtn").addEventListener("click", () => closeModal(
    "wallpaperPreviewModal")),
  document.getElementById("wallpaperPreviewModal").addEventListener("click", e => {
    "wallpaperPreviewModal" === e.target.id && closeModal("wallpaperPreviewModal")
  }),
  document.getElementById("wallpaperPreviewApplyBtn").addEventListener("click", async () => {
    if (!previewingWallpaper) return;
    if (state.settings.performanceMode) {
      toast("Turn off Performance Mode to change your wallpaper");
      return
    }
    const item = previewingWallpaper,
      applyBtn = document.getElementById("wallpaperPreviewApplyBtn"),
      cancelBtn = document.getElementById("wallpaperPreviewCancelBtn"),
      progressWrap = document.getElementById("wallpaperDownloadProgress"),
      progressBar = document.getElementById("wallpaperDownloadBar"),
      progressLabel = document.getElementById("wallpaperDownloadLabel");
    applyBtn.disabled = !0, cancelBtn.disabled = !0,
      progressWrap.classList.add("hidden"), progressLabel.classList.add("hidden"),
      progressBar.style.width = "0%";
    try {
      let blob = await self.WallpaperDB.getGalleryBlob(item.id);
      if (blob)
        applyBtn.textContent = "Applying…";
      else {
        applyBtn.textContent = "Downloading…",
          progressWrap.classList.remove("hidden"), progressLabel.classList.remove("hidden"),
          progressLabel.textContent = "Downloading… 0%";
        blob = await downloadWithProgress(item.url, pct => {
            progressBar.style.width = pct + "%", progressLabel.textContent =
              `Downloading… ${pct}%`;
          }),
          await self.WallpaperDB.saveGalleryBlob(item.id, blob);
      }
      await self.WallpaperDB.saveBlob(blob),
        await Store.setSettings({
          wallpaperType: item.kind,
          wallpaperLocal: !0,
          wallpaperCloudUrl: "",
          wallpaperGalleryId: item.id
        }),
        state.settings = await Store.getSettings(),
        await applyWallpaper(!0),
        closeModal("wallpaperPreviewModal"),
        renderWallpaperGrids(),
        toast("Wallpaper set — it\'ll download again automatically on your other devices");
      await applyPaletteFromLiveBackground(item.kind);
      scheduleAutoReload();
    } catch (e) {
      console.error("Wallpaper download failed:", e), toast(
        "Couldn\'t download that wallpaper — check your connection and try again");
    } finally {
      applyBtn.disabled = !1, cancelBtn.disabled = !1, applyBtn.textContent =
        "Set as Wallpaper",
        progressWrap.classList.add("hidden"), progressLabel.classList.add("hidden");
    }
  });

function updateThemeButtons() {
  const e = state.settings.theme || "dark";
  themeDarkBtn.classList.toggle("active", "dark" === e), themeLightBtn.classList.toggle("active",
    "light" === e)
}
document.getElementById("styleBtn").addEventListener("click", () => {
  updateThemeButtons(), renderWallpaperGrids(), updateWallpaperUrlStatus(), syncColorPickers(), renderChromeThemeSuggestion(
      null != state.settings.accentHueDeg ? {
        hueDeg: state.settings.accentHueDeg,
        mood: state.settings.accentMood,
        primary: state.settings.accentColor
      } : null), document.getElementById("wallpaperPickerSection").classList.toggle("disabled",
      !!state.settings.performanceMode), document.getElementById("wallpaperPerfNotice")
    .classList.toggle("hidden", !state.settings.performanceMode), openModal("styleModal")
}), document.getElementById("closeStyleModal").addEventListener("click", () => closeModal(
  "styleModal")), document.getElementById("styleModal").addEventListener("click", e => {
  "styleModal" === e.target.id && closeModal("styleModal")
});
const primaryColorPicker = document.getElementById("primaryColorPicker"),
  textColorPicker = document.getElementById("textColorPicker");

function syncColorPickers() {
  primaryColorPicker.value = state.settings.accentColor || "#3b9eff", textColorPicker.value = state
    .settings.textColor || ("light" === state.settings.theme ? "#10201a" : "#eef3f0")
}
primaryColorPicker.addEventListener("input", async () => {
  await Store.setSettings({
    accentColor: primaryColorPicker.value
  }), state.settings = await Store.getSettings(), applyAccentColor()
}), textColorPicker.addEventListener("input", async () => {
  await Store.setSettings({
    textColor: textColorPicker.value
  }), state.settings = await Store.getSettings(), applyAccentColor()
}), document.getElementById("resetColorsBtn").addEventListener("click", async () => {
  await Store.setSettings({
      accentColor: DEFAULT_PRESET_ACCENT,
      accentColorSecondary: "",
      textColor: "",
      mutedTextColor: ""
    }), state.settings = await Store.getSettings(), applyAccentColor(), syncColorPickers(),
    toast("Colors reset")
}), themeDarkBtn.addEventListener("click", async () => {
  await Store.setSettings({
      theme: "dark"
    }), state.settings = await Store.getSettings(), document.documentElement.dataset.theme =
    "dark", updateThemeButtons()
}), themeLightBtn.addEventListener("click", async () => {
  await Store.setSettings({
      theme: "light"
    }), state.settings = await Store.getSettings(), document.documentElement.dataset.theme =
    "light", updateThemeButtons()
}), document.getElementById("uploadWallpaperBtn").addEventListener("click", () =>
  wallpaperFileInput.click()), wallpaperFileInput.addEventListener("change", async () => {
  const e = wallpaperFileInput.files[0];
  if (!e) return;
  if (state.settings.performanceMode) return wallpaperFileInput.value = "", void toast(
    "Turn off Performance Mode to change your wallpaper");
  const t = e.type.startsWith("video/"),
    a = e.type.startsWith("image/");
  if (!t && !a) return void toast("Please choose a photo or video file");
  const n = 1024 * (t ? 25 : 6) * 1024;
  if (e.size > n) return toast(
    `That file is too large (max ${t?"25MB":"6MB"}) — try a smaller one`), void(
    wallpaperFileInput.value = "");
  try {
    await self.WallpaperDB.saveBlob(e), await Store.setSettings({
      wallpaperType: t ? "video" : "image",
      wallpaperLocal: !0,
      wallpaperCloudUrl: "",
      wallpaperGalleryId: ""
    })
  } catch (e) {
    return console.error("Saving wallpaper failed:", e), void toast(
      "Couldn't save that wallpaper on this device")
  }
  if (state.settings = await Store.getSettings(), await applyWallpaper(!0), toast(
      "Wallpaper updated"), wallpaperFileInput.value = "", a) {
    const t = URL.createObjectURL(e),
      a = new Image;
    a.onload = async () => {
      await applyPaletteFrom(a), URL.revokeObjectURL(t), scheduleAutoReload()
    }, a.onerror = () => {
      URL.revokeObjectURL(t), scheduleAutoReload()
    }, a.src = t
  } else if (t) {
    const e = async () => {
      bgWallpaperVideo.removeEventListener("loadeddata", e), await applyPaletteFrom(
        bgWallpaperVideo), scheduleAutoReload()
    };
    bgWallpaperVideo.addEventListener("loadeddata", e)
  }
}), document.getElementById("moreWallpapersBtn").addEventListener("click", () => {
  toast("More wallpapers are coming soon")
});
const wallpaperUrlInput = document.getElementById("wallpaperUrlInput");

function spawnParticles() {
  const e = document.getElementById("particles");
  for (let t = 0; t < 10; t++) {
    const t = document.createElement("div");
    t.className = "particle", t.style.left = 100 * Math.random() + "%", t.style.setProperty(
        "--size", 2 + 3 * Math.random() + "px"), t.style.setProperty("--dur", 14 + 16 * Math
      .random() + "s"), t.style.setProperty("--delay", -20 * Math.random() + "s"), t.style
      .setProperty("--drift", 60 * Math.random() - 30 + "px"), e.appendChild(t)
  }
}
// ---- Wallpaper link: "Use" ---------------------------------------------------------------------
// A picture link is just saved (it's tiny). A video link is downloaded by the extension itself,
// checked, kept on this device, and only the LINK is saved to the account — other browsers rebuild
// their own copy from it after sign-in (see applyCustomVideoWallpaper).
let wallpaperUrlJob = null; // AbortController of a download that is running right now

function setWallpaperUrlProgress(pct) {
  const bar = document.getElementById("wallpaperUrlProgressBar"),
    label = document.getElementById("wallpaperUrlProgressLabel");
  if (pct < 0) bar.style.width = "35%", label.textContent = "Downloading…";
  else bar.style.width = pct + "%", label.textContent = pct <= 0 ? "Connecting…" : pct >= 100 ?
    "Checking the video…" : `Downloading… ${pct}%`
}

function setWallpaperUrlBusy(busy) {
  document.getElementById("wallpaperUrlProgress").classList.toggle("hidden", !busy);
  document.getElementById("wallpaperUrlSaveBtn").disabled = busy;
  wallpaperUrlInput.disabled = busy;
  busy && setWallpaperUrlProgress(0)
}

async function useWallpaperLinkAsStream(url, isVideo, message) {
  await Store.setSettings({
    wallpaperType: isVideo ? "video" : "image",
    wallpaperCloudUrl: url,
    wallpaperGalleryId: "", // otherwise the previous gallery wallpaper would still win
    wallpaperLocal: !1
  }), state.settings = await Store.getSettings(), await applyWallpaper(!0), toast(message ||
    "Wallpaper set — this link will follow you to other devices"), await extractAndSaveAccentFromUrl(url,
    isVideo), scheduleAutoReload()
}

async function wallpaperUrlUse() {
  const WM = self.WallpaperManager;
  if (state.settings.performanceMode) return void toast("Turn off Performance Mode to change your wallpaper");
  const raw = wallpaperUrlInput.value.trim();
  if (!raw) return void wallpaperUrlInput.focus();
  const asStream = WM.checkUrl(raw, {
    mode: "stream"
  });
  if (!asStream.ok) return void toast(WM.friendly(asStream.reason));
  const url = asStream.url,
    looksVideo = /\.(mp4|webm|mov)(\?.*)?$/i.test(url);
  if (WM.looksLikeImageUrl(url)) return void await useWallpaperLinkAsStream(url, !1);
  if (!WM.checkUrl(url, {
      mode: "download"
    }).ok) // http:// and LAN links can be played but not downloaded
    return void await useWallpaperLinkAsStream(url, looksVideo,
      "Wallpaper set — this link will stream (it can't be saved on this device)");
  // First await on purpose: Chrome only shows its permission prompt while the click is still fresh.
  // Saying no is fine — a server that allows cross-site downloads works without it.
  await WM.requestAccess(url);
  const ctl = new AbortController;
  wallpaperUrlJob = ctl, setWallpaperUrlBusy(!0);
  let res;
  try {
    res = await WM.ensureCached(url, {
      signal: ctl.signal,
      onProgress: setWallpaperUrlProgress
    })
  } finally {
    wallpaperUrlJob = null, setWallpaperUrlBusy(!1)
  }
  if (res.ok && "image" === res.kind) return void await useWallpaperLinkAsStream(url, !1);
  if (!res.ok) {
    // The site refuses downloads from extensions, but a plain <video> can still play a real video link.
    if ("cors" === res.reason && looksVideo) return void await useWallpaperLinkAsStream(url, !0,
      "Wallpaper set — that site doesn't allow saving a copy, so it will stream");
    return void toast(WM.friendly(res.reason))
  }
  await Store.setSettings({
    wallpaperType: "video",
    wallpaperCloudUrl: url,
    wallpaperGalleryId: "",
    wallpaperLocal: !1
  }), state.settings = await Store.getSettings(), await applyWallpaper(!0), toast(res.fromCache ?
    "Wallpaper set" : "Wallpaper saved — it'll download again by itself on your other devices"),
  await applyPaletteFromLiveBackground("video"), scheduleAutoReload()
}

// One line under the URL box that says what is really going on with the link wallpaper.
function updateWallpaperUrlStatus() {
  const box = document.getElementById("wallpaperUrlStatus");
  if (!box) return;
  const text = document.getElementById("wallpaperUrlStatusText"),
    btn = document.getElementById("wallpaperUrlAllowBtn"),
    cw = customWallpaper,
    WM = self.WallpaperManager;
  if (!cw) return void box.classList.add("hidden");
  box.classList.remove("hidden"), btn.classList.add("hidden"), btn.dataset.action = "", text.className = "";
  const opt = wallpaperOptimizeState,
    cache = wallpaperCacheState;
  if ("running" === opt.state) {
    text.textContent = `Making a lighter copy for smoother playback… ${opt.pct||0}%`;
    btn.textContent = "Stop", btn.dataset.action = "stop-optimize", btn.classList.remove("hidden")
  } else if ("downloading" === cache.state) {
    text.textContent = cache.pct > 0 ? `Saving a copy on this device… ${cache.pct}%` :
      "Saving a copy on this device…"
  } else if (cw.record) {
    const r = cw.record;
    text.className = "wp-ok", text.textContent =
      `Saved on this device · ${r.width}×${r.height} · ${(r.size/1048576).toFixed(1)} MB${r.optimized?" · optimized":""}`
  } else {
    const why = cache.reason ? WM.friendly(cache.reason) : "";
    text.textContent = "Playing from your link." + (why ? " " + why + "." : "");
    WM.checkUrl(cw.url, {
      mode: "download"
    }).ok && (btn.textContent = "Save a copy here", btn.dataset.action = "save", btn.classList.remove("hidden"))
  }
}
document.getElementById("wallpaperUrlAllowBtn").addEventListener("click", async e => {
  const action = e.currentTarget.dataset.action;
  if ("stop-optimize" === action) return void(optimizeAbort && optimizeAbort.abort());
  const cw = customWallpaper;
  if (!cw || "save" !== action) return;
  await self.WallpaperManager.requestAccess(cw.url); // first await — still inside the click
  cacheCustomWallpaper(cw.url, wallpaperApplyToken)
});
document.getElementById("wallpaperUrlCancelBtn").addEventListener("click", () => {
  wallpaperUrlJob && wallpaperUrlJob.abort()
});
document.getElementById("wallpaperUrlSaveBtn").addEventListener("click", wallpaperUrlUse), document.getElementById("closeShareCodeModal").addEventListener("click", () => closeModal(
  "shareCodeModal")), document.getElementById("shareCodeModal").addEventListener("click", e => {
  "shareCodeModal" === e.target.id && closeModal("shareCodeModal")
}), document.getElementById("copyShareCodeBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(currentShareCode), toast(
      "Code copied — paste it anywhere to share")
  } catch (e) {
    console.warn("Clipboard write failed:", e), toast("Couldn't access the clipboard")
  }
}), document.getElementById("shareCodeWhatsAppBtn").addEventListener("click", async () => {
  if (!currentShareLink) return void toast("Still creating the link — try again in a second");
  const e = "Check out this NexSion page I made:\n\n" + currentShareLink;
  window.open("https://wa.me/?text=" + encodeURIComponent(e), "_blank")
}), document.getElementById("shareCodeTelegramBtn").addEventListener("click", async () => {
  if (!currentShareLink) return void toast("Still creating the link — try again in a second");
  window.open("https://t.me/share/url?url=" + encodeURIComponent(currentShareLink) +
    "&text=" + encodeURIComponent("Check out this NexSion page I made:"), "_blank")
});
document.getElementById("importPageBtn").addEventListener("click", () => {
  document.getElementById("importCodeInput").value = "", openModal("importCodeModal")
}), document.getElementById("importCodeCancelBtn").addEventListener("click", () => closeModal(
  "importCodeModal")), document.getElementById("closeImportCodeModal").addEventListener("click",
() => closeModal("importCodeModal")), document.getElementById("importCodeModal").addEventListener(
  "click", e => {
    "importCodeModal" === e.target.id && closeModal("importCodeModal")
  }), document.getElementById("importCodeConfirmBtn").addEventListener("click", async () => {
  const e = document.getElementById("importCodeInput").value;
  if (!e.trim()) return;
  const t = document.getElementById("importCodeConfirmBtn");
  t.disabled = !0, t.textContent = "Importing…";
  const reset = () => (t.disabled = !1, t.textContent = "Import");
  // Share codes are untrusted input: keep only plain http(s) links, clamp lengths, cap the count.
  const txt = (v, max, fb = "") => "string" == typeof v && v.trim() ? v.trim().slice(0, max) : fb,
    cleanLinks = (list, budget) => {
      const out = [];
      for (const l of Array.isArray(list) ? list : []) {
        if (out.length >= budget) break;
        l && "string" == typeof l.url && l.url.length <= 4096 && /^https?:\/\//i.test(l.url) && out.push({
          title: txt(l.title, 500, l.url),
          url: l.url,
          description: txt(l.description, 2e3)
        })
      }
      return out
    };
  let a;
  try {
    a = await decodeShareCode(e)
  } catch (e) {
    return reset(), void toast(e.message || "That doesn't look like a valid NexSion share code")
  }
  try {
    if (a && "board" === a.kind && a.board && Array.isArray(a.links)) {
      if (!state.activePageId) return reset(), void toast(
        "Create or open a page first, then import a board into it");
      const e = await Store.addBoard(state.activePageId, txt(a.board.name, 200, "Untitled Board")),
        links = cleanLinks(a.links, 5e3);
      await Store.addItems(e.id, links), reset(), closeModal("importCodeModal"), await refresh(), toast(
        `Imported board "${e.name}" — ${links.length} link${1===links.length?"":"s"}`)
    } else {
      if (!a || !a.page || !Array.isArray(a.boards)) return reset(), void toast(
        "That doesn't look like a valid NexSion share code");
      const e = await Store.addPage(txt(a.page.name, 200, "Imported Page"));
      let n = 0,
        o = 0;
      for (const t of a.boards.slice(0, 200)) {
        if (!t || "object" != typeof t) continue;
        const a2 = await Store.addBoard(e.id, txt(t.name, 200, "Untitled Board"), /^#[0-9a-f]{3,8}$/i.test(
          t.color || "") ? t.color : void 0, Number.isInteger(t.column) && t.column >= 0 && t.column <
          12 ? t.column : 0), links = cleanLinks(t.links, 5e3 - o);
        n++, await Store.addItems(a2.id, links), o += links.length
      }
      state.activePageId = e.id, reset(), closeModal("importCodeModal"), await refresh(), toast(
        `Imported "${e.name}" — ${n} board${1===n?"":"s"}, ${o} link${1===o?"":"s"}`)
    }
  } catch (err) {
    console.error("[NexSion] Share import failed:", err), reset(), toast(
      "Couldn't finish the import — please try again")
  }
});
const NEXSION_INVITE_MESSAGE =
  "Try NexSion — a visual bookmark & new-tab workspace for Chrome.\n\nSince it's not on the Chrome Web Store yet, install it manually:\n1. Download: https://github.com/NexSion/NexSion/releases/latest\n2. Unzip the folder\n3. Go to chrome://extensions and turn on \"Developer mode\"\n4. Click \"Load unpacked\" and select the unzipped folder";
document.getElementById("inviteFriendsBtn").addEventListener("click", () => openModal(
    "inviteModal")), document.getElementById("closeInviteModal").addEventListener("click", () =>
    closeModal("inviteModal")), document.getElementById("inviteModal").addEventListener("click",
    e => {
      "inviteModal" === e.target.id && closeModal("inviteModal")
    }), document.getElementById("inviteWhatsAppBtn").addEventListener("click", () => window.open(
    "https://wa.me/?text=" + encodeURIComponent(NEXSION_INVITE_MESSAGE), "_blank")), document
  .getElementById("inviteTelegramBtn").addEventListener("click", () => window.open(
    "https://t.me/share/url?url=&text=" + encodeURIComponent(NEXSION_INVITE_MESSAGE), "_blank")),
  document.getElementById("inviteCopyLinkBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(NEXSION_INVITE_MESSAGE), toast("Message copied")
    } catch (e) {
      console.warn("Clipboard write failed:", e), toast("Couldn't access the clipboard")
    }
  });

function closeChangelog() {
  closeModal("changelogModal"), chrome.storage.local.remove("nexsion_pending_changelog").catch(
() => {})
}
document.getElementById("changelogGotItBtn").addEventListener("click", closeChangelog), document
  .getElementById("closeChangelogModal").addEventListener("click", closeChangelog), document
  .getElementById("changelogModal").addEventListener("click", e => {
    "changelogModal" === e.target.id && closeChangelog()
  });
async function maybeShowChangelog() {
  const {
    nexsion_pending_changelog: e
  } = await chrome.storage.local.get("nexsion_pending_changelog");
  if (!e) return;
  try {
    const data = await NexSionUpdater.fetchReleaseNotes();
    openReleaseNotesModal("🎉 Updated to", data.version || chrome.runtime.getManifest().version,
      data.notes);
  } catch (e) {
    console.warn("[NexSion] Couldn't load post-update changelog:", e)
  } finally {
    await chrome.storage.local.remove("nexsion_pending_changelog")
  }
}
const ONBOARDING_STEPS = [{
  title: "Welcome to NexSion 👋",
  text: "Your bookmarks, organized as boards on a page — right on every new tab you open."
}, {
  title: "Add boards & links",
  text: 'Click "+ Add Board" to create a board, then use the + icon on any board to save a link to it.'
}, {
  title: "Make it yours",
  text: "Click the style icon in the bottom-right corner to pick a wallpaper and accent color that match your vibe."
}, {
  title: "Search & shortcuts",
  text: "Press Ctrl+K anytime to quickly jump to a saved link, no matter which page it's on."
}, {
  title: "You're all set 🎉",
  text: "Explore Settings from the dock (bottom-right) anytime — widgets, Performance Mode, updates, and more live there."
}];
let onboardingStepIndex = 0;

function renderOnboardingStep() {
  const e = ONBOARDING_STEPS[onboardingStepIndex];
  document.getElementById("onboardingStepTitle").textContent = e.title, document.getElementById(
      "onboardingStepText").textContent = e.text, document.getElementById("onboardingStepCounter")
    .textContent = `${onboardingStepIndex+1} / ${ONBOARDING_STEPS.length}`, document.getElementById(
      "onboardingNextBtn").textContent = onboardingStepIndex === ONBOARDING_STEPS.length - 1 ?
    "Get Started" : "Next"
}

function startOnboarding() {
  onboardingStepIndex = 0, renderOnboardingStep(), openModal("onboardingModal")
}
async function finishOnboarding() {
  closeModal("onboardingModal"), await chrome.storage.local.set({
    nexsion_onboarding_seen: !0
  });
  // One more thing before we let go: get the update folder linked while the
  // person is already in a "setting things up" mindset, instead of leaving it
  // undiscovered until a later update notification.
  const linked = await NexSionUpdater.isUpdateFolderLinked().catch(() => true);
  if (!linked) {
    toast("One more thing — link your update folder so NexSion can update itself");
    setTimeout(() => {
      syncSettingsToggles();
      openModal("settingsModal");
      document.querySelector('.settings-tab-btn[data-tab="updates"]')?.click();
    }, 900);
  }
}
document.getElementById("onboardingNextBtn").addEventListener("click", () => {
    onboardingStepIndex === ONBOARDING_STEPS.length - 1 ? finishOnboarding() : (
      onboardingStepIndex++, renderOnboardingStep())
  }), document.getElementById("onboardingSkipBtn").addEventListener("click", finishOnboarding),
  document.getElementById("closeOnboardingModal").addEventListener("click", finishOnboarding),
  document.getElementById("restartTourBtn").addEventListener("click", startOnboarding);
async function maybeStartOnboarding() {
  const {
    nexsion_onboarding_seen: e
  } = await chrome.storage.local.get("nexsion_onboarding_seen");
  e || startOnboarding()
}

/* ==========================================================================
   Wallpaper catalog — the same list, now publishable
   --------------------------------------------------------------------------
   The lists used to be hard-wired constants. They're still that by default,
   but version 3 of the app looks for a catalog file on the wallpaper host
   (wallpapers.json) and, when an admin is working on one, uses the admin's
   saved copy — so additions/replacements/removals preview live, then go world
   wide with Publish (which downloads the json to upload to the same host).
   ========================================================================== */
const BUILTIN_LIVE_WALLPAPERS = [{
    id: "1.mp4",
    kind: "video",
    name: "Live Wallpaper 1"
  }, {
    id: "2.mp4",
    kind: "video",
    name: "Live Wallpaper 2"
  }, {
    id: "3.mp4",
    kind: "video",
    name: "Live Wallpaper 3"
  }, {
    id: "4.mp4",
    kind: "video",
    name: "Live Wallpaper 4"
  }, {
    id: "5.mp4",
    kind: "video",
    name: "Live Wallpaper 5"
  }, {
    id: "6.mp4",
    kind: "video",
    name: "Live Wallpaper 6"
  }],
  BUILTIN_STILL_WALLPAPERS = [{
    id: "1.png",
    kind: "image",
    name: "Still Wallpaper 1"
  }, {
    id: "2.png",
    kind: "image",
    name: "Still Wallpaper 2"
  }, {
    id: "3.png",
    kind: "image",
    name: "Still Wallpaper 3"
  }, {
    id: "4.png",
    kind: "image",
    name: "Still Wallpaper 4"
  }, {
    id: "5.png",
    kind: "image",
    name: "Still Wallpaper 5"
  }, {
    id: "6.png",
    kind: "image",
    name: "Still Wallpaper 6"
  }];

let remoteWallpaperCatalog = null; // what's published on the CDN right now (or null)
const WALLPAPER_CATALOG_MAX = 48;

/* Only https URLs and reasonable filenames ever come out of a catalog. */
function sanitizeWallpaperEntry(a, n) {
  if (!a || typeof a !== "object") return null;
  const t = a.kind === "video" ? "video" : "image",
    o = String(a.name || a.id || `Wallpaper ${n}`).replace(/[<>&"']/g, "").trim().slice(0, 80) ||
    `Wallpaper ${n}`,
    e = String(a.url || "").trim();
  try {
    if (e) {
      const r = new URL(e);
      if ("https:" !== r.protocol) return null;
      return {
        id: String(a.id || "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64) || "wp-" + (n + 1),
        kind: t,
        url: r.toString(),
        name: o
      };
    }
  } catch {
    return null
  }
  const l = String(a.id || "").trim();
  return !l || !/^[a-zA-Z0-9._-]+$/.test(l) || l.length > 64 ? null :
    (l.includes("/") ? null : {
      id: l,
      kind: /\.(mp4|webm|mov)$/i.test(l) ? "video" : t,
      url: NEXSION_WALLPAPER_CDN_BASE + l,
      name: o
    })
}

function sanitizeWallpaperCatalog(a) {
  if (!a || typeof a !== "object") return null;
  const n = t => Array.isArray(t) ? t.slice(0, WALLPAPER_CATALOG_MAX).map(
      sanitizeWallpaperEntry).filter(Boolean) : [],
    o = n(a.live),
    e = n(a.still);
  return o.length || e.length ? {
    live: o,
    still: e
  } : null
}

async function fetchWallpaperCatalog() {
  try {
    const e = await fetch(NEXSION_WALLPAPER_CDN_BASE + "wallpapers.json", {
      cache: "no-cache"
    });
    if (404 === e.status) return null; // the host never served a custom catalog — nothing to merge
    if (!e.ok) throw new Error("catalog status " + e.status);
    remoteWallpaperCatalog = sanitizeWallpaperCatalog(await e.json());
  } catch (e) {
    console.warn("[NexSion] Couldn't load the wallpaper catalog (built-ins stay):", e)
  }
  return remoteWallpaperCatalog
}

/* Decide what "the list" is right now: an admin's working copy wins, then
 * whatever the wallpaper host publishes, then the built-in six-and-six. */
function rebuildWallpaperCatalog() {
  const e = state.settings.wallpaperCatalog ? sanitizeWallpaperCatalog(state.settings
      .wallpaperCatalog) : null,
    t = e || remoteWallpaperCatalog,
    n = e => t?.[e]?.length ? t[e] : ("live" === e ? BUILTIN_LIVE_WALLPAPERS :
      BUILTIN_STILL_WALLPAPERS),
    o = (a, r) => {
      const d = new Set;
      return n(a).map(t => ({
        ...t,
        url: t.url || NEXSION_WALLPAPER_CDN_BASE + t.id
      })).filter(t => !d.has(t.id) && d.add(t.id)).slice(0, r)
    };
  NEXSION_LIVE_WALLPAPERS = o("live", WALLPAPER_CATALOG_MAX);
  NEXSION_STILL_WALLPAPERS = o("still", WALLPAPER_CATALOG_MAX);
}

function refreshWallpaperGridsIfBuilt() {
  wallpaperGridsBuilt && (wallpaperGridsBuilt = !1, renderWallpaperGrids())
}

/* ==========================================================================
   Admin panel — the dock button opens this only for signed-in admins, and
   every open re-verifies from scratch (email can change under our feet).
   ========================================================================== */
const dockAdminBtn = document.getElementById("dockAdmin"),
  adminPanelNotice = document.getElementById("adminNotice"),
  adminDiagnosticsEl = document.getElementById("adminDiagnostics"),
  adminWallpaperListEl = document.getElementById("adminWallpaperList"),
  adminWallpaperStatusEl = document.getElementById("adminWallpaperStatus"),
  adminAdminsListEl = document.getElementById("adminAdminsList"),
  adminRegistryNoteEl = document.getElementById("adminRegistryNote"),
  adminAddEmailInput = document.getElementById("adminAddEmailInput");
let adminWallpaperWorking = null; // the catalog being edited while the panel is open

async function syncAdminDockVisibility() {
  try {
    const e = (await Store.getUser())?.email || null;
    dockAdminBtn.classList.toggle("hidden", !(await AdminAccess.isSignedInAdmin(e)))
  } catch {
    dockAdminBtn.classList.add("hidden")
  }
}

/* ---- wallpaper manager ---- */
function adminWallpaperKindFromUrl(t) {
  return /\.(mp4|webm|mov)(\?.*)?$/i.test(t) ? "video" : "image"
}
async function adminUseWallpaper(item) {
  openWallpaperPreview(item);
}
function adminAddCatalogEntry(t) {
  const o = adminWallpaperKindFromUrl(t.url) === "video" ? adminWallpaperWorking.live :
    adminWallpaperWorking.still;
  if (o.some(e => e.url === t.url)) throw new Error("That wallpaper is already in the catalog.");
  o.length >= WALLPAPER_CATALOG_MAX && (o.pop());
  o.unshift(t);
}
function renderAdminWallpaperEditor(row, entry, isNew) {
  row.innerHTML = "";
  const name = document.createElement("input");
  name.className = "field-input", name.type = "text", name.placeholder = "Name (shown on the swatch)",
    name.value = isNew ? "" : entry.name;
  const url = document.createElement("input");
  url.className = "field-input", url.type = "url", url.spellcheck = !1;
  url.placeholder = "https:// link — or a filename on the wallpaper host (1.mp4)";
  url.value = isNew ? "" : entry.id.startsWith("http") ? entry.url : entry.url.replace(
    NEXSION_WALLPAPER_CDN_BASE, "");
  name.style.cssText = "flex:0 0 132px;min-width:0", url.style.cssText = "flex:1 1 180px;min-width:0";
  const save = document.createElement("button");
  save.className = "btn btn-primary", save.textContent = "Save";
  const cancel = document.createElement("button");
  cancel.className = "btn btn-cancel", cancel.textContent = "Cancel";
  const actions = document.createElement("div");
  actions.className = "admin-actions";
  const wrap = document.createElement("div");
  wrap.className = "admin-input-row", wrap.append(name, url), row.append(wrap, actions), actions
    .append(save, cancel);
  save.addEventListener("click", async () => {
    const t = url.value.trim(),
      o = name.value.trim();
    if (!o) return void toast("Give the wallpaper a name");
    if (!t) return void toast("Add a https link or a wallpaper-host filename");
    try {
      let e;
      if (!/^https?:\/\//i.test(t)) {
        if (!/^[a-zA-Z0-9._-]+$/.test(t)) throw new Error(
          "A host file is just the filename (e.g. 7.mp4) — external ones need the full https link."
          );
        e = sanitizeWallpaperEntry({
          id: t,
          kind: adminWallpaperKindFromUrl(t),
          url: "",
          name: o
        }, 0)
      } else {
        const r = new URL(t);
        if ("https:" !== r.protocol) throw new Error("Only https links are allowed");
        e = sanitizeWallpaperEntry({
          id: "ext-" + r.hostname.replace(/[^a-zA-Z0-9]+/g, "") + "-" + Date.now().
          toString(36).slice(-4),
          kind: adminWallpaperKindFromUrl(t),
          url: r.toString(),
          name: o
        }, 0)
      }
      if (!e) throw new Error("Couldn't turn that into a catalog entry");
      if (isNew) adminAddCatalogEntry(e);
      else {
        entry.id = e.id, entry.name = e.name, entry.kind = e.kind, entry.url = e.url;
      }
      adminWallpaperStatusEl.textContent = "Not published yet";
      renderAdminWallpaperList(), toast("Saved in the panel — publish when ready")
    } catch (e) {
      toast(e.message || "Couldn't save the entry")
    }
  });
  cancel.addEventListener("click", () => renderAdminWallpaperList());
}
function renderAdminWallpaperList() {
  adminWallpaperListEl.innerHTML = "";
  if (adminWallpaperWorking) {
    [...adminWallpaperWorking.live.map(e => ({
      ...e,
      bucket: "live"
    })), ...adminWallpaperWorking.still.map(e => ({
      ...e,
      bucket: "still"
    }))].forEach(e => {
      const t = document.createElement("div");
      t.className = "admin-list-row";
      const o = document.createElement("div");
      o.className = "wp-admin-hero";
      const l = document.createElement("div");
      l.className = "wp-admin-meta";
      const r = document.createElement("div");
      r.className = "wp-admin-name", r.textContent = e.name;
      const d = document.createElement("div");
      d.className = "wp-admin-sub", d.textContent = (e.id.startsWith("ext-") ? e.url : e.id) +
        ` · ${e.bucket}`;
      l.append(r, d);
      const m = document.createElement("div");
      m.className = "admin-actions";
      const use = document.createElement("button");
      use.className = "btn btn-cancel", use.textContent = "Use", use.title =
        "Open the wallpaper preview for this";
      const edit = document.createElement("button");
      edit.className = "btn btn-cancel", edit.textContent = "Edit";
      const del = document.createElement("button");
      del.className = "btn btn-danger", del.textContent = "✕", del.title =
        "Remove from the catalog";
      m.append(use, edit, del), t.append(o), o.append(l, m);
      use.addEventListener("click", () => adminUseWallpaper(e));
      edit.addEventListener("click", () => renderAdminWallpaperEditor(t, e, !1));
      del.addEventListener("click", async () => {
        if (!await showConfirm(`Remove "${e.name}" from the catalog?`)) return;
        const o = adminWallpaperWorking[e.bucket];
        adminWallpaperWorking[e.bucket] = o.filter(t => t !== e && t.id !== e.id),
          adminWallpaperStatusEl.textContent = "Not published yet", renderAdminWallpaperList();
      });
      adminWallpaperListEl.appendChild(t)
    });
  } else {
    const t = document.createElement("div");
    t.className = "admin-row-list", t.textContent = "Loading the catalog…", adminWallpaperListEl
      .appendChild(t)
  }
}
function loadAdminWallpaperWorkingCopy() {
  // start from what users see today, so edits are diffs on top of the live set
  adminWallpaperWorking = {
    live: NEXSION_LIVE_WALLPAPERS.map(e => ({
      id: e.id,
      kind: e.kind,
      name: e.name,
      url: e.url
    })),
    still: NEXSION_STILL_WALLPAPERS.map(e => ({
      id: e.id,
      kind: e.kind,
      name: e.name,
      url: e.url
    }))
  };
}
document.getElementById("adminAddWallpaperBtn").addEventListener("click", () => {
  if (!adminWallpaperWorking) return;
  const t = document.createElement("div");
  t.className = "admin-list-row", adminWallpaperListEl.prepend(t), renderAdminWallpaperEditor(
    t, {
      id: "",
      name: "",
      kind: "image",
      url: ""
    }, !0);
  adminWallpaperStatusEl.textContent = "Not published yet";
});
document.getElementById("adminPublishWallpapersBtn").addEventListener("click", async () => {
  if (!adminWallpaperWorking) return;
  const t = JSON.parse(JSON.stringify(adminWallpaperWorking));
  await Store.setSettings({
      wallpaperCatalog: t
    }), state.settings = await Store.getSettings(), rebuildWallpaperCatalog(),
    refreshWallpaperGridsIfBuilt();
  try {
    const e = new Blob([JSON.stringify({
      version: 1,
      live: t.live,
      still: t.still
    }, null, 2)], {
      type: "application/json"
    }),
      o = document.createElement("a");
    o.href = URL.createObjectURL(e), o.download = "wallpapers.json", o.click(), setTimeout(() =>
      URL.revokeObjectURL(o.href), 4000);
    adminWallpaperStatusEl.textContent = "Saved on this account + JSON downloaded";
    toast("Publish: upload wallpapers.json to the wallpaper host — done");
  } catch (e) {
    toast("Couldn't create the file download")
  }
});
document.getElementById("adminResetWallpapersBtn").addEventListener("click", async () => {
  if (!await showConfirm(
      "Reset the catalog? Your saved copy is dropped and the app goes back to the published/built-in list."
    )) return;
  await Store.setSettings({
    wallpaperCatalog: null
  }), state.settings = await Store.getSettings(), adminWallpaperWorking = null,
    rebuildWallpaperCatalog(), refreshWallpaperGridsIfBuilt(), toast("Catalog reset")
});

/* ---- admins manager ---- */
function adminBadgeFor(e) {
  const t = document.createElement("span");
  return t.className = "admin-row-badge", t.textContent = e, t;
}
let adminPanelAdmins = [];
async function refreshAdminAdminsList() {
  const {
    admins: t,
    grantSource: o
  } = await AdminAccess.listAdmins();
  adminPanelAdmins = t;
  // sources up-front so the rows render in one clean, ordered pass (no races)
  const r = await Promise.all(t.map(e => AdminAccess.adminSource(e)));
  adminAdminsListEl.innerHTML = "", t.forEach((e, n) => {
    const a = document.createElement("div");
    a.className = "admin-list-row";
    const i = document.createElement("div");
    i.className = "admin-row-main", i.textContent = e;
    const d = document.createElement("div");
    d.className = "admin-actions";
    const l = r[n] || "admin";
    d.appendChild(adminBadgeFor(l));
    if ("built-in" !== l) {
      const s = document.createElement("button");
      s.className = "btn btn-danger", s.textContent = "Remove", s.addEventListener("click",
        async () => {
          if (!await showConfirm(`Remove admin ${e}?`)) return;
          try {
            await AdminAccess.removeAdmin(e), toast("Admin removed"), await
            refreshAdminAdminsList()
          } catch (t) {
            toast(t.message || "Couldn't remove that admin")
          }
        }), d.appendChild(s);
    }
    a.append(i, d), adminAdminsListEl.appendChild(a)
  });
  adminRegistryNoteEl.textContent = "shared" === o ?
    "Grants live in the shared cloud registry — new admins see the panel right after they sign in." :
    "The shared registry isn't reachable (Firestore rules) — grants are saved on this device for now.";
}
document.getElementById("adminAddAdminBtn").addEventListener("click", async () => {
  const t = adminAddEmailInput.value.trim();
  if (!t) return;
  adminAddEmailInput.value = "";
  try {
    const e = await AdminAccess.addAdmin(t);
    "shared" === e ? toast(`${t} is now an admin (shared list)`) : "already" === e ? toast(
      `${t} was already an admin`) : toast(
      `${t} is admin on this device — the cloud rules need updating to share it`),
      await refreshAdminAdminsList();
  } catch (e) {
    toast(e.message || "Couldn't grant admin")
  }
});

/* ---- diagnostics ---- */
function adminKvCell(e, t) {
  const o = document.createElement("span");
  o.className = "admin-kv-label", o.textContent = e;
  const a = document.createElement("span");
  return a.className = "admin-kv-value", a.textContent = String(t == null ? "—" : t), [o, a];
}

function adminKvTitle(e) {
  return e.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, t => t.toUpperCase());
}
async function collectAdminDiagnostics() {
  let storageBytes = "?";
  try {
    storageBytes = Math.round(await chrome.storage.local.getBytesInUse(null) / 1024) + " KB"
  } catch {}
  const e = CloudSync.getStatus(),
    t = (await Store.getUser())?.email || "(not signed in)",
    o = state.settings.wallpaperCatalog ? sanitizeWallpaperCatalog(state.settings.wallpaperCatalog) :
    null;
  return {
    version: chrome.runtime.getManifest().version,
    chrome: (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || "?",
    signedInAs: t,
    adminVia: await AdminAccess.adminSource(t) || "—",
    pages: state.pages.length,
    boards: state.boards.length,
    links: state.items.length,
    storageUsed: storageBytes,
    syncStatus: e.ok ? "ok" : "retrying: " + (e.message || "?"),
    visualQuality: document.documentElement.classList.contains("fx-lite") ? "lite (auto)" : "full",
    widgets: Object.keys(state.settings.widgets || {}).filter(t => state.settings.widgets[t]).join(
      ", ") || "none",
    wallpaperCatalog: o ? `admin copy (${o.live.length} live / ${o.still.length} still)` :
      remoteWallpaperCatalog ? `${remoteWallpaperCatalog.live.length + remoteWallpaperCatalog.still.length} from wallpapers.json` :
      "built-ins only",
    updateFolder: await NexSionUpdater.isUpdateFolderLinked() ? "linked" : "not linked",
  };
}
function applyAdminDiagnostics(dl) {
  adminDiagnosticsEl.innerHTML = "", Object.entries(dl).forEach(([e, t]) => {
    adminDiagnosticsEl.append(...adminKvCell(adminKvTitle(e), t))
  });
}
async function refreshAdminDiagnostics() {
  applyAdminDiagnostics(await collectAdminDiagnostics());
}
document.getElementById("adminCopyDiagnosticsBtn").addEventListener("click", async () => {
  try {
    const e = await collectAdminDiagnostics(),
      t = Object.entries(e).map(([o, r]) => `${o}: ${r}`).join("\n");
    await navigator.clipboard.writeText(t), toast("Diagnostics copied")
  } catch (e) {
    toast("Couldn't copy diagnostics")
  }
});
document.getElementById("adminCheckUpdateBtn").addEventListener("click", async () => {
  try {
    const e = await NexSionUpdater.checkForUpdate();
    toast(e.available ? `Update available: v${e.latest}` : `Up to date (v${e.current})`)
  } catch (e) {
    toast("Update check failed — " + (e.message || "try again"))
  }
});
document.getElementById("adminClearCachesBtn").addEventListener("click", async () => {
  try {
    await chrome.storage.local.remove(WEATHER_CACHE_KEY);
    try {
      localStorage.removeItem("nexsion_fx_hint")
    } catch {}
    toast("Caches cleared (weather, quality hints)")
  } catch (e) {
    toast("Couldn't clear caches")
  }
});

/* ---- the panel itself ---- */
async function openAdminPanel() {
  const e = await Store.getUser(),
    o = e?.email || "";
  if (!await AdminAccess.isSignedInAdmin(o)) return void toast("Admin only");
  adminPanelNotice.textContent =
    `${e?.name || o} — admin via ${await AdminAccess.adminSource(o)}.`;
  loadAdminWallpaperWorkingCopy(), renderAdminWallpaperList(), adminWallpaperStatusEl
    .textContent = state.settings.wallpaperCatalog ?
    "Admin copy active (previewing your saved catalog)" : "Watching the live catalog";
  openModal("adminModal"), await refreshAdminDiagnostics(), await refreshAdminAdminsList();
}
dockAdminBtn.addEventListener("click", openAdminPanel), document.getElementById(
    "closeAdminModal").addEventListener("click", () => closeModal("adminModal")),
  document.getElementById("adminModal").addEventListener("click", e => {
    "adminModal" === e.target.id && closeModal("adminModal")
  });
document.addEventListener("keydown", e => {
  if ("Escape" !== e.key) return;
  // Dismissing a confirmation with Escape must answer it "no" (and drop its listeners).
  cancelPendingConfirm && cancelPendingConfirm();
  ["searchModal", "settingsModal", "trashModal", "bookmarkModal",
    "confirmModal", "styleModal", "addPageModal", "widgetsModal", "addBoardModal",
    "cmdPaletteModal", "duplicatesModal", "shareCodeModal", "importCodeModal", "bulkMoveModal",
    "inviteModal", "adminModal"
  ].forEach(closeModal)
}), document.addEventListener("visibilitychange", () => {
  const e = "hidden" === document.visibilityState;
  appEl.classList.toggle("tab-hidden", e), bgCanvasEl.classList.toggle("tab-hidden", e), e ? (
      CloudSync.flushPendingSync().catch(() => {}), bgWallpaperVideo.pause?.()) : ("block" ===
      bgWallpaperVideo.style.display && "running" !== wallpaperOptimizeState.state && bgWallpaperVideo.play?.().catch(() => {}),
    // Catch up right away instead of waiting out whatever's left of the
    // current poll interval — this is what makes switching back to this
    // tab feel instant after something changed on another device.
    CloudSync.checkNow?.().catch(() => {}))
}), window.addEventListener("pagehide", () => {
  CloudSync.stopRealtimeSync(), CloudSync.flushPendingSync().catch(() => {})
}), setTimeout(() => {
  // Watchdog: covers the "hangs forever" case (e.g. a network call that never
  // resolves) as opposed to the "throws an error" case already caught below —
  // neither the sign-in gate nor the boards ever showing up within 8s means
  // something is stuck, not just slow.
  if (startupSettled || appLooksAlive()) return;
  // The cold-start gate is allowed up to ~12s of honest work — check again once it must be over.
  if (self.BootGate && self.BootGate.isActive()) return void setTimeout(() => {
    startupSettled || appLooksAlive() || showRecoveryBanner("startup watchdog timeout (nothing rendered after 18s)")
  }, 8000);
  showRecoveryBanner("startup watchdog timeout (nothing rendered after 10s)")
}, 10000), async function() {
  try {
    showBoardsSkeleton();
    // Tell the person (at most every 10 minutes) when cloud backups are failing, instead of
    // leaving them to find out the day they need the backup.
    let lastSyncToastAt = 0;
    CloudSync.setStatusListener(st => {
      if (!st.ok && Date.now() - lastSyncToastAt > 6e5) {
        lastSyncToastAt = Date.now();
        toast("Cloud sync problem: " + (st.message || "will retry"))
      }
    });
    if (!await CloudSync.isSignedIn()) {
      // A leftover profile with no cloud session used to hide the sign-in gate while nothing
      // loaded behind it — a blank page with no way to sign in again.
      await Store.getUser() && await Store.setUser(null);
      return startupSettled = !0, showAuthGate(), void await renderAuth()
    }
    if ("signedOut" === await runStartupLoad()) {
      // the saved session turned out to be dead — same outcome as not being signed in at all
      await Store.getUser() && await Store.setUser(null);
      return startupSettled = !0, showAuthGate(), void await renderAuth();
    }
    startupSettled = !0, state.settings.performanceMode || spawnParticles(),
      await renderAuth(), await maybeShowChangelog(), await maybeStartOnboarding(),
      // Wallpaper catalog + cloud pull + realtime poll are NOT needed for the
      // first paint — schedule them for the first idle moment so machines with
      // little RAM/cart GPU see their boards before any network/timer work.
      idleAfterStartup(() => {
        fetchWallpaperCatalog().then(() => {
          rebuildWallpaperCatalog();
          refreshWallpaperGridsIfBuilt();
        }).catch(e => console.warn("[NexSion] Wallpaper catalog fetch failed:", e))
      }),
      idleAfterStartup(() => {
        CloudSync.pullLatest().then(e => {
          e?.applied && refresh()
        }).catch(e => console.warn("[NexSion] Background cloud pull failed:", e));
        CloudSync.flushIfDirty().catch(() => {});
        CloudSync.startRealtimeSync(() => refresh())
      })
  } catch (e) {
    startupSettled = !0, console.error("[NexSion] Startup failed:", e), showRecoveryBanner(e)
  }
}();

/* ---- Startup-phase deferral (pure scheduling, no visual change) ------------
 * The helpers below only control WHEN background/network work runs -
 * everything renders exactly the same UI as before. idleAfterStartup()
 * postpones non-critical work until the first idle moment after the boards
 * are on screen, so a slow machine first paint does not compete with
 * fetches and timers. */
function idleAfterStartup(fn) {
  try {
    "requestIdleCallback" in window ?
      requestIdleCallback(() => { fn() }, { timeout: 3000 }) :
      setTimeout(fn, 1200)
  } catch { setTimeout(fn, 1200) }
}

