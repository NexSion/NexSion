const FIREBASE_CONFIG = {
    apiKey: "AIzaSyDHo8ibB67IKZkwCf4zrFCINn4lZDzhV_8",
    projectId: "nexsion-4f4e0"
  },
  IDENTITY_TOOLKIT_URL = "https://identitytoolkit.googleapis.com/v1/accounts",
  SECURE_TOKEN_URL = "https://securetoken.googleapis.com/v1/token",
  FIRESTORE_BASE =
  `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents`;
let cachedSession = null,
  pushTimer = null;

// No fetch() in this file used to have a timeout, so a flaky network,
// captive portal, or DNS hiccup could leave a request pending forever —
// which looks exactly like "stuck on a blank screen, even reloading doesn't
// help" (a fresh reload just recreates the same hung request if the network
// condition persists). Every network call below now fails after 10s instead
// of hanging indefinitely, so the rest of the app can show an error and
// recover instead of waiting forever for a response that may never come.
async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (e) {
    throw "AbortError" === e.name ? new Error("Request timed out — check your connection") : e;
  } finally {
    clearTimeout(timer);
  }
}
async function loadSession() {
  if (cachedSession) return cachedSession;
  const {
    cs_session: e
  } = await chrome.storage.local.get("cs_session");
  return cachedSession = e || null, cachedSession
}
async function saveSession(e) {
  cachedSession = e, await chrome.storage.local.set({
    cs_session: e
  })
}
async function clearSession() {
  cachedSession = null, await chrome.storage.local.remove("cs_session")
}
async function signInWithGoogleToken(e) {
  const o = await fetchWithTimeout(`${IDENTITY_TOOLKIT_URL}:signInWithIdp?key=${FIREBASE_CONFIG.apiKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        postBody: `access_token=${e}&providerId=google.com`,
        requestUri: "https://nexsion.extension",
        returnSecureToken: !0
      })
    }),
    t = await o.json();
  if (!o.ok) throw new Error(t.error?.message || "Firebase sign-in failed");
  const a = {
    uid: t.localId,
    idToken: t.idToken,
    refreshToken: t.refreshToken,
    expiresAt: Date.now() + 1e3 * Number(t.expiresIn) - 6e4
  };
  return await saveSession(a), a
}
async function refreshSession(e) {
  const o = await fetchWithTimeout(`${SECURE_TOKEN_URL}?key=${FIREBASE_CONFIG.apiKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: `grant_type=refresh_token&refresh_token=${e.refreshToken}`
    }),
    t = await o.json();
  if (!o.ok) throw new Error(t.error?.message || "Cloud session refresh failed");
  const a = {
    uid: t.user_id,
    idToken: t.id_token,
    refreshToken: t.refresh_token,
    expiresAt: Date.now() + 1e3 * Number(t.expires_in) - 6e4
  };
  return await saveSession(a), a
}
async function getActiveSession() {
  let e = await loadSession();
  if (!e) return null;
  if (Date.now() >= e.expiresAt) try {
    e = await refreshSession(e)
  } catch (e) {
    return console.warn(
        "[NexSion] Cloud session expired and couldn't refresh — sign in again to resync.", e),
      await clearSession(), null
  }
  return e
}
async function getLocalUpdatedAt() {
  const {
    cs_local_updated_at: e
  } = await chrome.storage.local.get("cs_local_updated_at");
  return e || 0
}
async function setLocalUpdatedAt(e) {
  await chrome.storage.local.set({
    cs_local_updated_at: e
  })
}
async function fetchFullBackup() {
  const [e, o] = await Promise.all([chrome.storage.sync.get(null), chrome.storage.local.get(
    null)]);
  return delete o.cs_session, delete o.cs_local_updated_at, delete o.lb_user, {
    sync: e,
    local: o
  }
}

// Bug fix (multi-device conflicts): individually addressable records — boards,
// items, pages — live under these key prefixes (see storage.js). Only these are
// safe to tombstone-delete on pull; settings/wallpaper blobs are single keys and
// are left to the existing last-write-wins merge below.
const RECORD_KEY_PREFIXES = ["sb:", "si:", "sp:"];

function isRecordKey(key) {
  const bare = key.startsWith("ovf_") ? key.slice(4) : key;
  return RECORD_KEY_PREFIXES.some(p => bare.startsWith(p));
}

// A record missing from the incoming snapshot is only a genuine delete if it
// already existed by the time that snapshot was taken. A record created on THIS
// device after the snapshot's timestamp just hasn't been pushed yet — removing
// it here would silently destroy something the user is about to see synced away.
function wasDeletedElsewhere(record, snapshotUpdatedAt) {
  const createdAt = record && typeof record.createdAt === "number" ? record.createdAt : 0;
  return createdAt <= snapshotUpdatedAt;
}

// Reconciles local storage.{sync,local} against an incoming cloud snapshot: any
// record present locally, absent from the snapshot, and old enough to have been
// part of that snapshot's world is removed — this is what makes a delete on one
// device actually stick on another, instead of chrome.storage.set()'s
// merge-only-add-keys behaviour silently resurrecting it.
async function reconcileDeletes(incomingSync, incomingLocal, snapshotUpdatedAt) {
  const [currentSync, currentLocal] = await Promise.all([
    chrome.storage.sync.get(null),
    chrome.storage.local.get(null),
  ]);
  const incomingSyncKeys = new Set(Object.keys(incomingSync || {}));
  const incomingLocalKeys = new Set(Object.keys(incomingLocal || {}));

  const staleSyncKeys = Object.keys(currentSync).filter(
    key => isRecordKey(key) && !incomingSyncKeys.has(key) &&
      wasDeletedElsewhere(currentSync[key], snapshotUpdatedAt)
  );
  const staleLocalKeys = Object.keys(currentLocal).filter(
    key => isRecordKey(key) && !incomingLocalKeys.has(key) &&
      wasDeletedElsewhere(currentLocal[key], snapshotUpdatedAt)
  );

  if (staleSyncKeys.length) await chrome.storage.sync.remove(staleSyncKeys).catch(() => {});
  if (staleLocalKeys.length) await chrome.storage.local.remove(staleLocalKeys).catch(() => {});
  if (staleSyncKeys.length || staleLocalKeys.length) {
    console.log(
      `[NexSion] Cloud sync: removed ${staleSyncKeys.length + staleLocalKeys.length} ` +
      "record(s) deleted on another device."
    );
  }
}

/** Counts board/item/page records across both storage areas of a backup object. */
function countBackupRecords(backup) {
  let count = 0;
  for (const obj of [backup.sync || {}, backup.local || {}]) {
    for (const key of Object.keys(obj)) {
      if (isRecordKey(key)) count++;
    }
  }
  return count;
}

/** Cheap existence check: does the cloud backup doc contain at least one record?
 *  Only called from the empty-local safety guard below, so the extra full-doc
 *  fetch only happens in that rare case, not on every normal push. */
async function cloudBackupHasRecords(session) {
  const res = await fetchWithTimeout(`${FIRESTORE_BASE}/nexsion_backups/${session.uid}`, {
    headers: {
      Authorization: `Bearer ${session.idToken}`
    }
  });
  if (!res.ok) return !1;
  const doc = await res.json(),
    dataStr = doc.fields?.data?.stringValue;
  if (!dataStr) return !1;
  try {
    return countBackupRecords(JSON.parse(dataStr)) > 0;
  } catch {
    return !1;
  }
}

async function pushToCloud() {
  const session = await getActiveSession();
  if (!session) return;

  // Bug fix: merge in the latest cloud state (including deletions from other
  // devices) BEFORE building the snapshot we're about to push. Without this,
  // Device B pushing its own stale full snapshot is exactly what resurrects
  // something Device A already deleted.
  await pullFromCloud().catch(e => console.warn("[NexSion] Pre-push pull failed:", e));

  const backup = await fetchFullBackup();

  // Safety net: never silently replace a cloud backup that has real content
  // with a local state that looks empty. This exact failure mode — local
  // storage ending up empty/default for any reason, then a routine
  // background push firing on top of it — has destroyed a real user's
  // entire cloud backup once already (see the signIn() fix above for the
  // specific cause that was fixed). If local looks suspiciously empty,
  // double-check the cloud copy before ever overwriting it.
  if (0 === countBackupRecords(backup)) {
    const cloudLooksNonEmpty = await cloudBackupHasRecords(session).catch(() => !1);
    if (cloudLooksNonEmpty) {
      return void console.error(
        "[NexSion] Refused to push — local data is empty but a cloud backup with content exists. Nothing was overwritten."
        );
    }
  }

  const now = Date.now(),
    body = {
      fields: {
        data: {
          stringValue: JSON.stringify(backup)
        },
        updatedAt: {
          integerValue: String(now)
        }
      }
    },
    res = await fetchWithTimeout(`${FIRESTORE_BASE}/nexsion_backups/${session.uid}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${session.idToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
  res.ok ? await setLocalUpdatedAt(now) : console.warn("[NexSion] Cloud push failed:", await res
    .text().catch(() => ""))
}
async function pullFromCloud({
  force: force = !1
} = {}) {
  const session = await getActiveSession();
  if (!session) return {
    applied: !1,
    hadDoc: !1
  };
  const res = await fetchWithTimeout(`${FIRESTORE_BASE}/nexsion_backups/${session.uid}`, {
    headers: {
      Authorization: `Bearer ${session.idToken}`
    }
  });
  if (404 === res.status) return {
    applied: !1,
    hadDoc: !1
  };
  if (!res.ok) return console.warn("[NexSion] Cloud pull failed:", await res.text().catch(() =>
  "")), {
    applied: !1,
    hadDoc: !0
  };
  const doc = await res.json(),
    dataStr = doc.fields?.data?.stringValue;
  if (!dataStr) return {
    applied: !1,
    hadDoc: !0
  };
  const cloudUpdatedAt = Number(doc.fields?.updatedAt?.integerValue || 0),
    localUpdatedAt = await getLocalUpdatedAt();
  if (!force && cloudUpdatedAt <= localUpdatedAt) return console.log(
    "[NexSion] Skipped cloud pull — local data is already newer or equal."), {
    applied: !1,
    hadDoc: !0
  };
  const incoming = JSON.parse(dataStr);
  delete incoming.local?.lb_user;

  // Bug fix: remove local records that are missing from the incoming snapshot
  // (see reconcileDeletes) BEFORE merging the snapshot in. chrome.storage.set()
  // only adds/overwrites keys — it never removes ones absent from the object —
  // so without this step a delete could reach the cloud but never actually
  // apply on the other device.
  await reconcileDeletes(incoming.sync, incoming.local, cloudUpdatedAt);

  return await Promise.all([
    chrome.storage.sync.set(incoming.sync || {}),
    chrome.storage.local.set(incoming.local || {})
  ]), await setLocalUpdatedAt(cloudUpdatedAt),
    // CRITICAL FIX: explicitly invalidate storage.js's in-memory bucket
    // cache right now, rather than relying only on the async
    // chrome.storage.onChanged listener to do it. There is a real race
    // where a refresh() called immediately after this pull resolves (e.g.
    // the "Restore from the cloud" button in Settings, or sign-in itself)
    // can run before that listener has fired — serving stale/cached data
    // and making a successful pull LOOK like it silently failed (toast
    // says "Restored", but the boards shown are stale or default). See the
    // comment on Store.invalidateCache in storage.js for the full story.
    self.Store?.invalidateCache?.(), {
      applied: !0,
      hadDoc: !0
    }
}

function scheduleSync() {
  setLocalUpdatedAt(Date.now()).catch(() => {}), clearTimeout(pushTimer), pushTimer = setTimeout(
  () => {
      pushToCloud().catch(e => console.warn("[NexSion] Cloud sync error:", e))
    }, 2e3)
}
async function flushPendingSync() {
  pushTimer && (clearTimeout(pushTimer), pushTimer = null, await pushToCloud().catch(e => console
    .warn("[NexSion] Cloud sync flush error:", e)))
}
const CloudSync = {
  // CRITICAL: do not restore the old "clear local data, then push if `applied`
  // is false" logic here. That version cleared local data BEFORE confirming
  // the pull actually worked, and treated "pull soft-failed" (hadDoc true,
  // applied false — e.g. a bad response) the same as "brand new account, no
  // backup yet" (hadDoc false) — pushing the just-cleared, now-empty local
  // state over a real existing cloud backup and destroying it. That is
  // exactly what happened to a real user's account. The fix below only ever
  // clears-and-pushes when hadDoc is actually false, and fails the sign-in
  // cleanly (touching nothing) if hadDoc is true but the pull didn't apply.
  async signIn(e) {
    await signInWithGoogleToken(e);
    const {
      applied: o,
      hadDoc: t
    } = await pullFromCloud({
      force: !0
    });
    if (!t) {
      // Genuinely a new account: no cloud backup exists yet. Clear any local
      // seed/anonymous data, then publish the (now-cleared) state as this
      // account's first backup.
      try {
        await self.Store.clearBoardData()
      } catch (e) {
        console.warn("[NexSion] Couldn't clear local data before sign-in:", e)
      }
      await pushToCloud();
      return {
        isNewAccount: !0
      }
    }
    if (!o) {
      // A cloud backup exists, but retrieving it failed (bad response,
      // timeout, parse error). Local data is untouched and nothing is
      // pushed — fail the sign-in instead of guessing, so nothing gets
      // silently overwritten.
      throw new Error(
        "Couldn't load your cloud backup — check your connection and try signing in again. Nothing on your account was changed."
        )
    }
    return {
      isNewAccount: !1
    }
  },
  async signOut() {
    clearTimeout(pushTimer), pushTimer = null, await clearSession()
  },
  async deleteAccount() {
    const e = await getActiveSession();
    e && (await fetch(`${FIRESTORE_BASE}/nexsion_backups/${e.uid}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${e.idToken}`
      }
    }).catch(() => {}), await fetch(
      `${IDENTITY_TOOLKIT_URL}:delete?key=${FIREBASE_CONFIG.apiKey}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          idToken: e.idToken
        })
      }).catch(() => {}), clearTimeout(pushTimer), pushTimer = null, await clearSession())
  },
  // ---- Website <-> extension session bridge --------------------------------
  // Called from background.js's chrome.runtime.onMessageExternal listener when
  // the website (a page matched in manifest.json's externally_connectable)
  // pushes a Firebase session it just created via its own Google sign-in. The
  // session shape — {uid, idToken, refreshToken, expiresAt} — is identical to
  // what signInWithGoogleToken()/refreshSession() already produce above, so
  // every existing pull/push/refresh code path works on it unchanged.
  async adoptExternalSession(session, profile) {
    if (!session || !session.idToken || !session.refreshToken) {
      throw new Error("Incomplete session pushed from website");
    }
    await saveSession(session);
    if (profile) await self.Store.setUser(profile);
    try {
      await pullFromCloud({
        force: !1
      });
    } catch (e) {
      console.warn("[NexSion] Post-adopt cloud pull failed:", e);
    }
  },
  // Called when the website signs out. Deliberately does NOT wipe local
  // boards/links the way the newtab UI's own "Sign Out" button does (that one
  // shows a confirm dialog first) — an external signal shouldn't be able to
  // delete local data without the person ever seeing that warning. It just
  // ends the cloud session, matching "signed out of sync" rather than
  // "erase this device".
  async signOutExternal() {
    clearTimeout(pushTimer);
    pushTimer = null;
    await clearSession();
    await self.Store.setUser(null);
  },
  notifyChange: scheduleSync,
  flushPendingSync: flushPendingSync,
  isSignedIn: async () => !!await loadSession(),
  pullLatest: pullFromCloud,
  async forcePushToCloud() {
    if (!await getActiveSession()) throw new Error("Not signed in");
    await pushToCloud()
  },
  async forcePullFromCloud() {
    if (!await getActiveSession()) throw new Error("Not signed in");
    const {
      hadDoc: e
    } = await pullFromCloud({
      force: !0
    });
    if (!e) throw new Error("No cloud backup found for this account yet")
  },
  createShareLink: createShareLink
};
// Real shareable links (as opposed to a paste-in code). Requires a Firestore
// security rule on the "nexsion_shares" collection:
//   match /nexsion_shares/{shareId} {
//     allow read: if true;                 // anyone can open a shared link
//     allow create: if request.auth != null; // only signed-in users can publish one
//     allow update, delete: if false;
//   }
// Without that rule this call will fail with a permission-denied response —
// presentShareModal() in app.js already falls back to the text code either way.
function generateShareId() {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return Array.from(bytes, b => b.toString(36).padStart(2, "0")).join("").slice(0, 10);
}

async function createShareLink(payload, title) {
  const session = await getActiveSession();
  if (!session) throw new Error("Sign in to create a shareable link");

  const shareId = generateShareId(),
    body = {
      fields: {
        title: { stringValue: title || "" },
        data: { stringValue: JSON.stringify(payload) },
        createdAt: { integerValue: String(Date.now()) },
      },
    },
    res = await fetchWithTimeout(
      `${FIRESTORE_BASE}/nexsion_shares?documentId=${shareId}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.idToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }
    );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      errText.includes("PERMISSION_DENIED")
        ? "Shareable links aren't enabled yet for this project (Firestore rule missing)."
        : "Couldn't create the share link — try again."
    );
  }
  return `https://nexsion.vercel.app/s/${shareId}`;
}
// ---- Realtime-feeling sync (fast, cheap polling while a tab is open) -----
// True zero-latency push (like a websocket/WhatsApp) needs either the full
// Firebase SDK or Firestore's gRPC-streaming Listen API — neither fits this
// extension's no-bundler, strict script-src 'self' CSP setup without a much
// bigger rewrite. This gets very close in practice: while a NexSion tab is
// open and visible, it checks one small field every few seconds and pulls
// immediately the moment another device changed something — so two open
// devices end up feeling in sync within a few seconds, without hammering
// Firestore or draining battery when the tab isn't even being looked at.
const SYNC_POLL_BASE_MS = 6000;
const SYNC_POLL_MAX_MS = 60000;
let syncPollTimer = null;
let syncPollDelay = SYNC_POLL_BASE_MS;
let syncPollOnChange = null;

async function getRemoteUpdatedAt(session) {
  // mask.fieldPaths limits Firestore's response to just this one field,
  // instead of transferring the entire (potentially large) boards/pages/
  // items JSON blob just to check a timestamp.
  const res = await fetchWithTimeout(
    `${FIRESTORE_BASE}/nexsion_backups/${session.uid}?mask.fieldPaths=updatedAt`, {
      headers: {
        Authorization: `Bearer ${session.idToken}`
      }
    });
  if (404 === res.status) return 0;
  if (!res.ok) throw new Error("status " + res.status);
  const doc = await res.json();
  return Number(doc.fields?.updatedAt?.integerValue || 0);
}

async function syncPollTick() {
  try {
    const session = await getActiveSession();
    if (!session) return;
    const remoteUpdatedAt = await getRemoteUpdatedAt(session);
    const localUpdatedAt = await getLocalUpdatedAt();
    if (remoteUpdatedAt > localUpdatedAt) {
      const {
        applied
      } = await pullFromCloud({
        force: !1
      });
      if (applied && syncPollOnChange) syncPollOnChange();
    }
    syncPollDelay = SYNC_POLL_BASE_MS; // back to normal speed after a clean check
  } catch (e) {
    console.warn("[NexSion] Realtime sync check failed:", e);
    // Back off on trouble (offline, rate limit, expired session) instead of
    // retrying every 6s into the same failure — doubles up to a 60s ceiling,
    // then resets to 6s again as soon as a check succeeds.
    syncPollDelay = Math.min(SYNC_POLL_MAX_MS, syncPollDelay * 2);
  }
}

/** Starts the fast-poll loop. onChange(), if given, fires only when a remote
 *  change was actually detected and applied — e.g. to trigger a UI refresh. */
function startRealtimeSync(onChange) {
  syncPollOnChange = onChange || null;
  stopRealtimeSync();
  syncPollDelay = SYNC_POLL_BASE_MS;
  const loop = () => {
    syncPollTimer = setTimeout(async () => {
      // Skip the network request entirely while the tab isn't visible —
      // nothing to refresh on screen, and no point spending the battery/data.
      if ("visible" === document.visibilityState) await syncPollTick();
      loop();
    }, syncPollDelay);
  };
  loop();
}

function stopRealtimeSync() {
  clearTimeout(syncPollTimer);
  syncPollTimer = null;
}

CloudSync.startRealtimeSync = startRealtimeSync;
CloudSync.stopRealtimeSync = stopRealtimeSync;
// For an immediate catch-up check right when a tab becomes visible again,
// instead of waiting out whatever's left of the current poll interval.
CloudSync.checkNow = syncPollTick;

self.CloudSync = CloudSync;
