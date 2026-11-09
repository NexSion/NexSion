/* NexSion cloud sync (Firebase Auth + Firestore REST)
 * -----------------------------------------------------------------------
 * v3.9.0 hardening
 *   - a flaky network can no longer sign you out of sync (only a definitive
 *     "this token is dead" answer from Firebase clears the session)
 *   - push/pull are serialised (no overlapping reconcile + write)
 *   - every local change is remembered in a persistent "dirty" flag, so a tab
 *     closing / a failed request / a service-worker restart can't silently
 *     leave the cloud copy behind; failures retry with back-off
 *   - cloud backups only contain the user's data (no tokens, update state,
 *     weather cache, device-only settings, old safety copies)
 *   - sign-in never wipes local data for a new account, and switching to a
 *     different Google account snapshots + clears the previous account's data
 *     instead of mixing the two
 *   - the website "adopt session" bridge validates what it is handed
 *   - deleting an account reports failure instead of pretending it worked
 * -----------------------------------------------------------------------
 */
const FIREBASE_CONFIG = {
    apiKey: "AIzaSyDHo8ibB67IKZkwCf4zrFCINn4lZDzhV_8",
    projectId: "nexsion-4f4e0"
  },
  IDENTITY_TOOLKIT_URL = "https://identitytoolkit.googleapis.com/v1/accounts",
  SECURE_TOKEN_URL = "https://securetoken.googleapis.com/v1/token",
  FIRESTORE_BASE =
  `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents`;

// Settings that deliberately stay on one device (see LOCAL_SETTINGS_KEYS in storage.js).
const CS_DEVICE_ONLY_SETTINGS = ["performanceMode", "privacyMode", "wallpaperLocal", "autoUpdate",
  "wallpaperDataUrl"
];
const CS_RECORD_PREFIXES = ["sb:", "si:", "sp:"];
const CS_MAX_DOC_CHARS = 900 * 1024; // Firestore documents are capped at 1 MiB
const CS_DIRTY_KEY = "cs_dirty";
const CS_OWNER_KEY = "cs_owner_uid";

let cachedSession = null,
  pushTimer = null,
  retryTimer = null,
  retryDelayMs = 15000,
  csRefreshInFlight = null,
  csStatusListener = null,
  csLastStatus = {
    ok: true,
    message: "",
    at: 0
  };

// Keep the in-memory session in step with storage: the popup/page/service
// worker each load this file, and a sign-out in one must be seen by the others.
if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.cs_session) cachedSession = changes.cs_session.newValue || null;
  });
}

function csReportStatus(ok, message) {
  csLastStatus = {
    ok,
    message: message || "",
    at: Date.now()
  };
  try {
    csStatusListener?.(csLastStatus);
  } catch {}
}

// Every network call fails after 10s instead of hanging forever (a hung fetch
// used to look like a permanently blank new tab).
async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (e) {
    const err = "AbortError" === e.name ? new Error("Request timed out — check your connection") : e;
    err.transient = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- serialise push / pull ---------------- */
let csChain = Promise.resolve();

function csExclusive(fn) {
  const run = csChain.then(() => fn(), () => fn());
  csChain = run.then(() => {}, () => {});
  return run;
}

/* ---------------- session ---------------- */
async function loadSession() {
  if (cachedSession) return cachedSession;
  const {
    cs_session: e
  } = await chrome.storage.local.get("cs_session");
  return cachedSession = e || null, cachedSession;
}
async function saveSession(e) {
  cachedSession = e;
  await chrome.storage.local.set({
    cs_session: e
  });
}
async function clearSession() {
  cachedSession = null;
  await chrome.storage.local.remove("cs_session");
}

function csSessionFromFirebase(t, uidField) {
  return {
    uid: t[uidField],
    idToken: t.idToken || t.id_token,
    refreshToken: t.refreshToken || t.refresh_token,
    expiresAt: Date.now() + 1e3 * Number(t.expiresIn || t.expires_in) - 6e4
  };
}

async function signInWithGoogleToken(accessToken) {
  const res = await fetchWithTimeout(`${IDENTITY_TOOLKIT_URL}:signInWithIdp?key=${FIREBASE_CONFIG.apiKey}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      postBody: `access_token=${encodeURIComponent(accessToken)}&providerId=google.com`,
      requestUri: "https://nexsion.extension",
      returnSecureToken: true
    })
  });
  const t = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(t.error?.message || "Firebase sign-in failed");
  const session = csSessionFromFirebase(t, "localId");
  await saveSession(session);
  return session;
}

async function refreshSession(s) {
  let res, t;
  try {
    res = await fetchWithTimeout(`${SECURE_TOKEN_URL}?key=${FIREBASE_CONFIG.apiKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(s.refreshToken)}`
    });
    t = await res.json().catch(() => ({}));
  } catch (e) {
    e.transient = true; // offline / DNS / timeout — says nothing about the token
    throw e;
  }
  if (!res.ok) {
    const err = new Error(t.error?.message || "Cloud session refresh failed");
    // Only a definitive 4xx (other than "slow down") means the token is dead.
    err.permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    err.transient = !err.permanent;
    throw err;
  }
  const session = csSessionFromFirebase(t, "user_id");
  await saveSession(session);
  return session;
}

async function getActiveSession() {
  let s = await loadSession();
  if (!s) return null;
  if (!Number.isFinite(s.expiresAt) || Date.now() >= s.expiresAt) {
    try {
      csRefreshInFlight = csRefreshInFlight || refreshSession(s).finally(() => {
        csRefreshInFlight = null;
      });
      s = await csRefreshInFlight;
    } catch (e) {
      if (e.permanent) {
        console.warn("[NexSion] Cloud session is no longer valid — sign in again to resync.", e);
        await clearSession();
        return null;
      }
      // Transient: keep the session, let the caller report / retry.
      throw e;
    }
  }
  return s;
}

async function getLocalUpdatedAt() {
  const {
    cs_local_updated_at: e
  } = await chrome.storage.local.get("cs_local_updated_at");
  return e || 0;
}
async function setLocalUpdatedAt(e) {
  await chrome.storage.local.set({
    cs_local_updated_at: e
  });
}
async function csGetDirty() {
  const r = await chrome.storage.local.get(CS_DIRTY_KEY);
  return r[CS_DIRTY_KEY] || 0;
}

/** What goes to the cloud: the user's boards/settings/trash — nothing else. */
async function fetchFullBackup() {
  const snap = await self.Store.snapshotBoardData();
  if (snap.local.local_settings) {
    const ls = {
      ...snap.local.local_settings
    };
    CS_DEVICE_ONLY_SETTINGS.forEach(k => delete ls[k]);
    snap.local.local_settings = ls;
  }
  return snap;
}

function csBare(key) {
  return key.startsWith("ovf_") ? key.slice(4) : key;
}

function csIsRecordKey(key) {
  return CS_RECORD_PREFIXES.some(p => csBare(key).startsWith(p));
}

/** Counts board/item/page records across both storage areas of a backup object. */
function countBackupRecords(backup) {
  let count = 0;
  for (const obj of [backup.sync || {}, backup.local || {}]) {
    for (const key of Object.keys(obj)) {
      if (csIsRecordKey(key)) count++;
    }
  }
  return count;
}

// A record missing from the incoming snapshot is only a genuine delete if it
// already existed when that snapshot was taken. Records created here after
// that moment (or whose age we can't tell) are never removed.
function wasDeletedElsewhere(record, snapshotUpdatedAt) {
  return !!record && typeof record.createdAt === "number" && record.createdAt <= snapshotUpdatedAt;
}

async function reconcileDeletes(incomingSync, incomingLocal, snapshotUpdatedAt) {
  const [currentSync, currentLocal] = await Promise.all([
    chrome.storage.sync.get(null),
    chrome.storage.local.get(null),
  ]);
  // A record counts as "present" whether the other device kept it in sync or in overflow.
  const present = new Set();
  for (const k of Object.keys(incomingSync || {})) if (csIsRecordKey(k)) present.add(csBare(k));
  for (const k of Object.keys(incomingLocal || {})) if (csIsRecordKey(k)) present.add(csBare(k));

  const staleSync = Object.keys(currentSync).filter(k => csIsRecordKey(k) && !present.has(k) &&
    wasDeletedElsewhere(currentSync[k], snapshotUpdatedAt));
  const staleLocal = Object.keys(currentLocal).filter(k => k.startsWith("ovf_") && csIsRecordKey(k) &&
    !present.has(csBare(k)) && wasDeletedElsewhere(currentLocal[k], snapshotUpdatedAt));

  if (staleSync.length) await chrome.storage.sync.remove(staleSync).catch(() => {});
  if (staleLocal.length) await chrome.storage.local.remove(staleLocal).catch(() => {});
  if (staleSync.length || staleLocal.length) {
    console.log(
      `[NexSion] Cloud sync: removed ${staleSync.length + staleLocal.length} record(s) deleted on another device.`
    );
  }
}

/** Writes records to sync; anything that doesn't fit goes to device-local overflow. */
async function csSafeSyncSet(obj) {
  const keys = Object.keys(obj);
  if (!keys.length) return;
  try {
    await chrome.storage.sync.set(obj);
    await chrome.storage.local.remove(keys.filter(csIsRecordKey).map(k => "ovf_" + k)).catch(() => {});
  } catch {
    for (const k of keys) {
      try {
        await chrome.storage.sync.set({
          [k]: obj[k]
        });
      } catch {
        if (csIsRecordKey(k)) await chrome.storage.local.set({
          ["ovf_" + k]: obj[k]
        });
      }
    }
  }
}

/** Applies a cloud snapshot, keeping only the keys we actually back up. */
async function csApplyIncoming(incoming, snapshotUpdatedAt) {
  const {
    lb_pending_removals: pendingList
  } = await chrome.storage.local.get("lb_pending_removals");
  const pending = new Set(pendingList || []);
  const inSync = {},
    inLocal = {};

  for (const [k, v] of Object.entries(incoming.sync || {})) {
    if ((csIsRecordKey(k) && !pending.has(k)) || k === "sync_settings") inSync[k] = v;
  }
  for (const [k, v] of Object.entries(incoming.local || {})) {
    if (k.startsWith("ovf_")) {
      if (csIsRecordKey(k) && !pending.has(csBare(k))) inLocal[k] = v;
    } else if (k === "lb_trash" && Array.isArray(v)) inLocal[k] = v;
    else if (k === "local_settings" && v && typeof v === "object") {
      const {
        local_settings: cur
      } = await chrome.storage.local.get("local_settings");
      const kept = {};
      for (const dk of CS_DEVICE_ONLY_SETTINGS) if (cur && dk in cur) kept[dk] = cur[dk];
      const inc = {
        ...v
      };
      CS_DEVICE_ONLY_SETTINGS.forEach(dk => delete inc[dk]);
      inLocal.local_settings = {
        ...kept,
        ...inc
      };
    }
  }

  // A snapshot with no records at all is never allowed to delete anything here.
  if (countBackupRecords({
      sync: inSync,
      local: inLocal
    }) > 0) {
    await reconcileDeletes(inSync, inLocal, snapshotUpdatedAt);
  }
  await csSafeSyncSet(inSync);
  if (Object.keys(inLocal).length) await chrome.storage.local.set(inLocal);
}

async function cloudBackupHasRecords(session) {
  const res = await fetchWithTimeout(`${FIRESTORE_BASE}/nexsion_backups/${session.uid}`, {
    headers: {
      Authorization: `Bearer ${session.idToken}`
    }
  });
  if (!res.ok) return false;
  const doc = await res.json(),
    dataStr = doc.fields?.data?.stringValue;
  if (!dataStr) return false;
  try {
    return countBackupRecords(JSON.parse(dataStr)) > 0;
  } catch {
    return false;
  }
}

async function pushUnlocked() {
  const session = await getActiveSession(); // may throw a transient error — caller retries
  if (!session) {
    await chrome.storage.local.remove(CS_DIRTY_KEY);
    return;
  }
  const dirtyAtStart = await csGetDirty();

  // Merge in the latest cloud state (including deletions from other devices)
  // BEFORE building the snapshot we're about to push.
  await pullUnlocked().catch(e => console.warn("[NexSion] Pre-push pull failed:", e));

  const backup = await fetchFullBackup();

  // Safety net: never replace a cloud backup that has real content with a
  // local state that looks empty.
  if (0 === countBackupRecords(backup)) {
    const cloudLooksNonEmpty = await cloudBackupHasRecords(session).catch(() => false);
    if (cloudLooksNonEmpty) {
      console.error(
        "[NexSion] Refused to push — local data is empty but a cloud backup with content exists. Nothing was overwritten."
      );
      await chrome.storage.local.remove(CS_DIRTY_KEY);
      return;
    }
  }

  let dataStr = JSON.stringify(backup);
  if (dataStr.length > CS_MAX_DOC_CHARS && backup.local.lb_trash?.length) {
    backup.local.lb_trash = []; // Recently Deleted is the first thing to give up
    dataStr = JSON.stringify(backup);
  }
  if (dataStr.length > CS_MAX_DOC_CHARS) {
    await chrome.storage.local.remove(CS_DIRTY_KEY); // retrying can't help
    throw new Error(
      "Your boards are too large for cloud backup (limit ≈ 900 KB). Delete some links or export a backup file."
    );
  }

  const now = Date.now();
  const res = await fetchWithTimeout(`${FIRESTORE_BASE}/nexsion_backups/${session.uid}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${session.idToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      fields: {
        data: {
          stringValue: dataStr
        },
        updatedAt: {
          integerValue: String(now)
        }
      }
    })
  }, 20000);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    console.warn("[NexSion] Cloud push failed:", res.status, text);
    const err = new Error(`Cloud backup failed (status ${res.status})`);
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      err.permanent = true;
    }
    throw err;
  }
  // Don't move the local timestamp backwards if the user edited while we were uploading.
  if ((await getLocalUpdatedAt()) <= now) await setLocalUpdatedAt(now);
  if ((await csGetDirty()) <= dirtyAtStart) await chrome.storage.local.remove(CS_DIRTY_KEY);
}

async function pullUnlocked({
  force = false
} = {}) {
  const session = await getActiveSession();
  if (!session) return {
    applied: false,
    hadDoc: false,
    noSession: true
  };
  const res = await fetchWithTimeout(`${FIRESTORE_BASE}/nexsion_backups/${session.uid}`, {
    headers: {
      Authorization: `Bearer ${session.idToken}`
    }
  });
  if (404 === res.status) return {
    applied: false,
    hadDoc: false
  };
  if (!res.ok) {
    console.warn("[NexSion] Cloud pull failed:", res.status, await res.text().catch(() => ""));
    return {
      applied: false,
      hadDoc: true
    };
  }
  const doc = await res.json(),
    dataStr = doc.fields?.data?.stringValue;
  if (!dataStr) return {
    applied: false,
    hadDoc: true
  };
  const cloudUpdatedAt = Number(doc.fields?.updatedAt?.integerValue || 0),
    localUpdatedAt = await getLocalUpdatedAt();
  if (!force && cloudUpdatedAt <= localUpdatedAt) return {
    applied: false,
    hadDoc: true
  };
  let incoming;
  try {
    incoming = JSON.parse(dataStr);
  } catch (e) {
    console.warn("[NexSion] Cloud backup couldn't be parsed:", e);
    return {
      applied: false,
      hadDoc: true
    };
  }
  if (!incoming || typeof incoming !== "object") return {
    applied: false,
    hadDoc: true
  };
  await csApplyIncoming(incoming, cloudUpdatedAt);
  await setLocalUpdatedAt(cloudUpdatedAt);
  return {
    applied: true,
    hadDoc: true
  };
}

const pushToCloud = () => csExclusive(pushUnlocked);
const pullFromCloud = opts => csExclusive(() => pullUnlocked(opts));

/* ---------------- scheduling ---------------- */
async function csRunPush() {
  try {
    await pushToCloud();
    retryDelayMs = 15000;
    csReportStatus(true);
  } catch (e) {
    console.warn("[NexSion] Cloud sync error:", e);
    csReportStatus(false, e.message || "Cloud sync failed");
    if (!e.permanent && await csGetDirty()) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(csRunPush, retryDelayMs);
      retryDelayMs = Math.min(retryDelayMs * 2, 5 * 60 * 1000);
    }
  }
}

function scheduleSync() {
  const now = Date.now();
  // The dirty flag is persistent: even if this page/worker dies before the
  // push happens, the next start (or the background alarm) finishes the job.
  chrome.storage.local.set({
    cs_local_updated_at: now,
    [CS_DIRTY_KEY]: now
  }).catch(() => {});
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    csRunPush();
  }, 2e3);
}
async function flushPendingSync() {
  if (!pushTimer) return;
  clearTimeout(pushTimer);
  pushTimer = null;
  await csRunPush();
}
/** Pushes if a previous change never made it to the cloud (safe to call any time). */
async function flushIfDirty() {
  if (!(await loadSession())) return;
  if (await csGetDirty()) {
    clearTimeout(pushTimer);
    pushTimer = null;
    await csRunPush();
  }
}

/* ---------------- account ownership ---------------- */
async function csSetOwner(uid) {
  await chrome.storage.local.set({
    [CS_OWNER_KEY]: uid
  });
}
async function csGetOwner() {
  return (await chrome.storage.local.get(CS_OWNER_KEY))[CS_OWNER_KEY] || null;
}

function csJwtPayload(token) {
  try {
    const part = String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(part.padEnd(part.length + (4 - part.length % 4) % 4, "=")));
  } catch {
    return {};
  }
}

/** Never trust what the website hands us: rebuild a clean session from it. */
function csNormalizeExternalSession(s) {
  const str = v => typeof v === "string" && v.length > 0 && v.length < 4096;
  if (!s || typeof s !== "object" || !str(s.idToken) || !str(s.refreshToken)) {
    throw new Error("Incomplete session pushed from website");
  }
  const claims = csJwtPayload(s.idToken);
  const uid = str(s.uid) ? s.uid : (claims.user_id || claims.sub);
  if (!str(uid) || uid.length > 128) throw new Error("Session from website has no user id");
  let expiresAt = Number(s.expiresAt);
  if (!Number.isFinite(expiresAt)) expiresAt = claims.exp ? claims.exp * 1000 - 6e4 : Date.now() + 5 * 6e4;
  return {
    uid,
    idToken: s.idToken,
    refreshToken: s.refreshToken,
    expiresAt
  };
}

function csNormalizeProfile(p) {
  if (!p || typeof p !== "object") return null;
  const s = (v, n) => typeof v === "string" ? v.slice(0, n) : "";
  const email = s(p.email, 320);
  return {
    name: s(p.name, 200) || email,
    email,
    picture: /^https:\/\//i.test(p.picture || "") ? s(p.picture, 2048) : ""
  };
}

const CloudSync = {
  // CRITICAL: do not restore the old "clear local data, then push if `applied`
  // is false" logic here. It treated "backup exists but the pull failed" the
  // same as "brand new account" and overwrote a real user's cloud backup.
  //   - backup exists + pull ok      -> local replaced by the cloud copy
  //   - backup exists + pull failed  -> sign-in FAILS, nothing touched
  //   - no backup yet (new account)  -> this device's data becomes the first backup
  // Switching Google accounts on a browser that still holds another account's
  // boards snapshots that data to a local safety copy and clears it first.
  async signIn(accessToken) {
    const session = await signInWithGoogleToken(accessToken);

    const owner = await csGetOwner();
    if (owner && owner !== session.uid) {
      try {
        await chrome.storage.local.set({
          lb_pre_switch_backup_v1: {
            at: Date.now(),
            owner,
            data: await self.Store.snapshotBoardData()
          }
        });
        await self.Store.clearBoardData();
        await chrome.storage.local.remove(["cs_local_updated_at", CS_DIRTY_KEY]);
      } catch (e) {
        throw new Error("Couldn't safely switch accounts on this browser — nothing was changed.");
      }
    }

    const {
      applied,
      hadDoc,
      noSession
    } = await pullFromCloud({
      force: true
    });
    if (noSession) throw new Error("Sign-in didn't complete — please try again.");
    if (!hadDoc) {
      await pushToCloud();
      await csSetOwner(session.uid);
      return {
        isNewAccount: true
      };
    }
    if (!applied) {
      throw new Error(
        "Couldn't load your cloud backup — check your connection and try signing in again. Nothing on your account was changed."
      );
    }
    await csSetOwner(session.uid);
    return {
      isNewAccount: false
    };
  },
  async signOut() {
    clearTimeout(pushTimer);
    pushTimer = null;
    clearTimeout(retryTimer);
    retryTimer = null;
    await clearSession();
    await chrome.storage.local.remove(CS_DIRTY_KEY);
  },
  async deleteAccount() {
    const s = await getActiveSession();
    if (!s) throw new Error("Not signed in");
    const del = await fetchWithTimeout(`${FIRESTORE_BASE}/nexsion_backups/${s.uid}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${s.idToken}`
      }
    });
    if (!del.ok && del.status !== 404) {
      throw new Error("Couldn't delete your cloud backup — nothing was deleted. Try again.");
    }
    const acct = await fetchWithTimeout(`${IDENTITY_TOOLKIT_URL}:delete?key=${FIREBASE_CONFIG.apiKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        idToken: s.idToken
      })
    });
    if (!acct.ok) {
      const body = await acct.json().catch(() => ({}));
      throw new Error(body.error?.message === "CREDENTIAL_TOO_OLD_LOGIN_AGAIN" ?
        "For security, sign out, sign in again, then retry deleting your account." :
        "Your cloud backup was deleted, but the account itself couldn't be removed. Try again.");
    }
    clearTimeout(pushTimer);
    pushTimer = null;
    clearTimeout(retryTimer);
    retryTimer = null;
    await clearSession();
    await chrome.storage.local.remove([CS_DIRTY_KEY, CS_OWNER_KEY, "cs_local_updated_at"]);
  },
  // ---- Website <-> extension session bridge --------------------------------
  // Called from background.js's chrome.runtime.onMessageExternal listener when
  // the website pushes a Firebase session it just created via its own Google
  // sign-in. The session is validated and rebuilt; a different account than
  // the one this browser's data belongs to is refused (sign out first).
  async adoptExternalSession(session, profile) {
    const s = csNormalizeExternalSession(session);
    const existing = await loadSession();
    const owner = await csGetOwner();
    if ((existing && existing.uid !== s.uid) || (owner && owner !== s.uid)) {
      throw new Error(
        "NexSion in this browser belongs to a different Google account — sign out in NexSion first.");
    }
    await saveSession(s);
    // First time this browser meets this account: the cloud copy must win, and a
    // failed pull must never leave us half signed-in (local would overwrite it).
    const force = !existing && !owner;
    let result;
    try {
      result = await pullFromCloud({
        force
      });
    } catch (e) {
      result = {
        applied: false,
        hadDoc: true,
        error: e
      };
    }
    if (result.hadDoc && !result.applied && force) {
      if (!existing) await clearSession();
      throw new Error("Couldn't load your cloud backup — try again in a moment.");
    }
    await csSetOwner(s.uid);
    const clean = csNormalizeProfile(profile);
    if (clean) await self.Store.setUser(clean);
  },
  // Called when the website signs out. Deliberately does NOT wipe local
  // boards/links — an external signal shouldn't delete data without the person
  // ever seeing a warning. Unsynced changes get one best-effort push first.
  async signOutExternal() {
    clearTimeout(pushTimer);
    pushTimer = null;
    try {
      await Promise.race([flushIfDirty(), new Promise(r => setTimeout(r, 5000))]);
    } catch {}
    clearTimeout(retryTimer);
    retryTimer = null;
    await clearSession();
    await chrome.storage.local.remove(CS_DIRTY_KEY);
    await self.Store.setUser(null);
  },
  /** Installs from before v3.9 never recorded which account their data belongs to. */
  async adoptLegacyOwner() {
    const s = await loadSession();
    if (s && !(await csGetOwner())) await csSetOwner(s.uid);
  },
  notifyChange: scheduleSync,
  flushPendingSync,
  flushIfDirty,
  isSignedIn: async () => !!await loadSession(),
  /** A fresh idToken for OTHER Firestore requests (the admin registry). Null when signed out. */
  getIdToken: async () => {
    const s = await getActiveSession();
    return s ? s.idToken : null;
  },
  pullLatest: pullFromCloud,
  setStatusListener(fn) {
    csStatusListener = typeof fn === "function" ? fn : null;
  },
  getStatus: () => csLastStatus,
  async forcePushToCloud() {
    if (!await loadSession()) throw new Error("Not signed in");
    await pushToCloud();
    csReportStatus(true);
  },
  async forcePullFromCloud() {
    if (!await loadSession()) throw new Error("Not signed in");
    const {
      hadDoc: e,
      applied,
      noSession
    } = await pullFromCloud({
      force: true
    });
    if (noSession) throw new Error("Not signed in");
    if (!e) throw new Error("No cloud backup found for this account yet");
    if (!applied) throw new Error("Couldn't read the cloud backup — try again.");
  },
  createShareLink: createShareLink
};

// Real shareable links (as opposed to a paste-in code). Requires a Firestore
// security rule on the "nexsion_shares" collection, ideally:
//   match /nexsion_shares/{shareId} {
//     allow get: if true;                    // anyone with the link can open it
//     allow list: if false;                  // ...but nobody can enumerate every share
//     allow create: if request.auth != null; // only signed-in users can publish one
//     allow update: if false;
//     allow delete: if request.auth != null && resource.data.ownerUid == request.auth.uid;
//   }
// presentShareModal() in app.js already falls back gracefully when this fails.
function generateShareId() {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  let out = "";
  while (out.length < 10) {
    // 252 = 36 * 7, so rejecting >= 252 keeps every character equally likely.
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 252 && out.length < 10) out += alphabet[b % 36];
    }
  }
  return out;
}

async function createShareLink(payload, title) {
  const session = await getActiveSession();
  if (!session) throw new Error("Sign in to create a shareable link");

  const dataStr = JSON.stringify(payload);
  if (dataStr.length > CS_MAX_DOC_CHARS) {
    throw new Error("That's too much to share as one link — share fewer boards or links.");
  }
  const shareId = generateShareId(),
    body = {
      fields: {
        title: {
          stringValue: String(title || "").slice(0, 200)
        },
        data: {
          stringValue: dataStr
        },
        createdAt: {
          integerValue: String(Date.now())
        },
        ownerUid: {
          stringValue: session.uid
        },
      },
    },
    res = await fetchWithTimeout(
      `${FIRESTORE_BASE}/nexsion_shares?documentId=${shareId}`, {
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
      errText.includes("PERMISSION_DENIED") ?
      "Shareable links aren't enabled yet for this project (Firestore rule missing)." :
      "Couldn't create the share link — try again."
    );
  }
  return `https://nexsion.vercel.app/s/${shareId}`;
}

// ---- Realtime-feeling sync (fast, cheap polling while a tab is open) -----
// While a NexSion tab is open and visible, one small field is checked every
// few seconds and a pull happens the moment another device changed something.
const SYNC_POLL_BASE_MS = 8000;
const SYNC_POLL_MAX_MS = 90000;
let syncPollTimer = null;
let syncPollDelay = SYNC_POLL_BASE_MS;
let syncPollOnChange = null;
let syncPollGen = 0;
let syncPollBusy = false;

async function getRemoteUpdatedAt(session) {
  // mask.fieldPaths limits Firestore's response to just this one field.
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
  // An out-flying visibilitychange check may still be mid-flight when the
  // timer tick fires (or vice versa) — one wire round trip at a time is all
  // that's needed, a second one would re-download the same answer.
  if (syncPollBusy) return;
  syncPollBusy = true;
  try {
    const session = await getActiveSession();
    if (!session) return;
    const remoteUpdatedAt = await getRemoteUpdatedAt(session);
    const localUpdatedAt = await getLocalUpdatedAt();
    if (remoteUpdatedAt > localUpdatedAt) {
      const {
        applied
      } = await pullFromCloud({
        force: false
      });
      if (applied && syncPollOnChange) syncPollOnChange();
    }
    syncPollDelay = SYNC_POLL_BASE_MS; // back to normal speed after a clean check
  } catch (e) {
    console.warn("[NexSion] Realtime sync check failed:", e);
    // Back off on trouble (offline, rate limit) up to the ceiling.
    syncPollDelay = Math.min(SYNC_POLL_MAX_MS, syncPollDelay * 2);
  } finally {
    syncPollBusy = false;
  }
}

/** Starts the fast-poll loop. onChange(), if given, fires only when a remote
 *  change was actually detected and applied — e.g. to trigger a UI refresh. */
function startRealtimeSync(onChange) {
  syncPollOnChange = onChange || null;
  stopRealtimeSync();
  const gen = ++syncPollGen; // an old loop that is mid-request must not revive itself
  syncPollDelay = SYNC_POLL_BASE_MS;
  const loop = () => {
    if (gen !== syncPollGen) return;
    syncPollTimer = setTimeout(async () => {
      if (gen !== syncPollGen) return;
      if ("visible" === document.visibilityState) await syncPollTick();
      loop();
    }, syncPollDelay);
  };
  loop();
}

function stopRealtimeSync() {
  syncPollGen++;
  clearTimeout(syncPollTimer);
  syncPollTimer = null;
}

CloudSync.startRealtimeSync = startRealtimeSync;
CloudSync.stopRealtimeSync = stopRealtimeSync;
// For an immediate catch-up check right when a tab becomes visible again.
CloudSync.checkNow = syncPollTick;

self.CloudSync = CloudSync;
