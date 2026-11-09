/* NexSion self-updater
 * -----------------------------------------------------------------------
 * Chrome deliberately does not let an extension write into its own
 * "Load unpacked" folder on its own. The one legitimate way to get
 * read/write access to an arbitrary folder is the File System Access API,
 * which needs one explicit user gesture (a folder picker) the first time.
 * After that every update is silent: fetch -> verify -> unzip -> write ->
 * reload -> swap tab.
 *
 * Release info lives in two small JSON files in the public GitHub repo:
 *   Release.json -> { "version": "3.1.0", "notes": "- Fixed X\n- Added Y" }
 *   Update.json  -> { "latestVersion": "3.1.0", "zipUrl": "https://…", "sha256": "…" }
 * Both are fetched via raw.githubusercontent.com.
 *
 * v3.9.0 hardening
 *   - an update is REFUSED unless Update.json carries a sha256 (it used to be
 *     optional, which silently disabled the integrity check) and the zip URL
 *     points at this project's own GitHub releases
 *   - the zip's own manifest.json must be NexSion and match the announced
 *     version before anything is written
 *   - manifest.json is written LAST, so an interrupted install can't leave a
 *     new manifest pointing at old code
 *   - zip entries with path tricks (.., absolute paths, backslashes) are rejected
 *   - only one install can run at a time; every request has a timeout
 *   - IndexedDB connections are closed after use
 * -----------------------------------------------------------------------
 */

const UPDATER_DB_NAME = "nexsion_updater_db";
const UPDATER_STORE = "handles";
const UPDATER_HANDLE_KEY = "updateFolder";
const RELEASE_NOTES_URL = "https://raw.githubusercontent.com/NexSion/NexSion/main/Release.json";
const UPDATE_CHECK_URL = "https://raw.githubusercontent.com/NexSion/NexSion/main/Update.json";
const UPDATE_ZIP_URL_PREFIX = "https://github.com/NexSion/NexSion/releases/download/";
let updaterInstalling = false;

function openUpdaterDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(UPDATER_DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(UPDATER_STORE)) req.result.createObjectStore(
        UPDATER_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

async function updaterDbRun(mode, op) {
  const db = await openUpdaterDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(UPDATER_STORE, mode);
      let result;
      const req = op(tx.objectStore(UPDATER_STORE));
      if (req) req.onsuccess = () => {
        result = req.result;
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Update-folder transaction aborted"));
    });
  } finally {
    db.close();
  }
}

const saveDirHandle = handle => updaterDbRun("readwrite", s => s.put(handle, UPDATER_HANDLE_KEY));
const loadDirHandle = () => updaterDbRun("readonly", s => s.get(UPDATER_HANDLE_KEY)).then(r => r ||
  null);
const clearDirHandle = () => updaterDbRun("readwrite", s => s.delete(UPDATER_HANDLE_KEY));

async function updaterFetch(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (e) {
    throw "AbortError" === e.name ? new Error("The update server took too long to answer.") : e;
  } finally {
    clearTimeout(timer);
  }
}

/** Must be called directly inside a click handler — browsers require a user gesture. */
async function linkUpdateFolder() {
  if (!self.showDirectoryPicker) {
    throw new Error(
      "This Chrome version doesn't support the File System Access API needed for auto-update. Please update Chrome."
    );
  }
  const handle = await self.showDirectoryPicker({
    id: "nexsion-update-folder",
    mode: "readwrite",
    // Browsers don't expose the OS path an unpacked extension was loaded from.
    // "downloads" is the closest safe default; after the first pick the "id"
    // above makes Chrome reopen the same folder anyway.
    startIn: "downloads"
  });
  let manifestHandle;
  try {
    manifestHandle = await handle.getFileHandle("manifest.json");
  } catch {
    throw new Error(
      'That folder has no manifest.json in it — pick the exact folder you used for "Load unpacked".'
    );
  }
  let manifestData;
  try {
    manifestData = JSON.parse(await (await manifestHandle.getFile()).text());
  } catch {
    throw new Error("Couldn't read manifest.json in that folder — it looks corrupted.");
  }
  if (manifestData.name !== "NexSion") {
    throw new Error("That folder's manifest.json isn't NexSion's — pick the right folder.");
  }
  await saveDirHandle(handle);
  return true;
}

async function isUpdateFolderLinked() {
  return !!(await loadDirHandle());
}

/** Re-confirms write permission on the saved handle. May itself need a user gesture on some platforms. */
async function getVerifiedDirHandle() {
  const handle = await loadDirHandle();
  if (!handle) return null;
  const current = await handle.queryPermission({
    mode: "readwrite"
  });
  if (current === "granted") return handle;
  const requested = await handle.requestPermission({
    mode: "readwrite"
  });
  return requested === "granted" ? handle : null;
}

/**
 * Background-safe permission check — NEVER calls requestPermission(), since that
 * needs a user gesture and would silently fail from a service-worker alarm.
 */
async function hasSilentWritePermission() {
  try {
    const handle = await loadDirHandle();
    if (!handle) return false;
    return (await handle.queryPermission({
      mode: "readwrite"
    })) === "granted";
  } catch {
    return false;
  }
}

async function fetchReleaseNotes() {
  const res = await updaterFetch(RELEASE_NOTES_URL + "?t=" + Date.now(), {
    cache: "no-store"
  });
  if (!res.ok) throw new Error("Couldn't reach the release notes (status " + res.status + ").");
  return res.json();
}

/** Returns <0, 0, >0. Anything that isn't a plain dotted number is treated as "unknown" (0). */
function compareVersions(a, b) {
  const parse = v => String(v).split(".").map(n => /^\d+$/.test(n) ? Number(n) : NaN);
  const pa = parse(a),
    pb = parse(b);
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return 0;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0,
      y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/** Hex-encoded SHA-256 of an ArrayBuffer. */
async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function checkForUpdate() {
  const res = await updaterFetch(UPDATE_CHECK_URL + "?t=" + Date.now(), {
    cache: "no-store"
  });
  if (!res.ok) throw new Error("Couldn't reach the update server (status " + res.status + ").");
  const data = await res.json();
  const current = chrome.runtime.getManifest().version;
  const latest = typeof data.latestVersion === "string" ? data.latestVersion : "";
  return {
    current,
    latest,
    available: !!latest && compareVersions(latest, current) > 0,
    zipUrl: data.zipUrl,
    sha256: typeof data.sha256 === "string" ? data.sha256 : null,
    notes: typeof data.notes === "string" ? data.notes : ""
  };
}

/* ---------------- minimal in-browser ZIP reader ----------------
 * Reads a ZIP's central directory and inflates each entry using the
 * browser's native DecompressionStream("deflate-raw") — no third-party
 * library, which also keeps this safe under our strict CSP.
 */
function isSafeZipPath(name) {
  if (!name || name.includes("\\") || name.startsWith("/") || /^[a-zA-Z]:/.test(name)) return false;
  return name.split("/").every(part => part !== ".." && part !== ".");
}

async function unzip(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length < 22) throw new Error("Not a valid ZIP file.");

  let eocdOffset = -1;
  const searchFloor = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= searchFloor; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error(
    "Not a valid ZIP file (no end-of-central-directory record found).");

  const entryCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  const entries = [];
  for (let i = 0; i < entryCount; i++) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) throw new Error(
      "Corrupt ZIP central directory.");
    const compressionMethod = view.getUint16(cdOffset + 10, true);
    const compressedSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);
    // Some zip tools prefix entries with "./" — harmless, so normalise it away.
    const name = new TextDecoder().decode(bytes.slice(cdOffset + 46, cdOffset + 46 + nameLen))
      .replace(/^(\.\/)+/, "");
    entries.push({
      name,
      compressionMethod,
      compressedSize,
      localHeaderOffset
    });
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }

  const files = [];
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue; // directory entry, no data to write
    if (!isSafeZipPath(entry.name)) throw new Error("The update contains an unsafe file path (" +
      entry.name + ") — installation stopped.");
    const lh = entry.localHeaderOffset;
    if (view.getUint32(lh, true) !== 0x04034b50) throw new Error("Corrupt ZIP local header for " +
      entry.name);
    const nameLen = view.getUint16(lh + 26, true);
    const extraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + nameLen + extraLen;
    const compressed = bytes.slice(dataStart, dataStart + entry.compressedSize);

    let data;
    if (entry.compressionMethod === 0) {
      data = compressed;
    } else if (entry.compressionMethod === 8) {
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream(
        "deflate-raw"));
      data = new Uint8Array(await new Response(stream).arrayBuffer());
    } else {
      throw new Error("Unsupported ZIP compression for " + entry.name +
        " — re-zip the release using standard Deflate or Store.");
    }
    files.push({
      name: entry.name,
      data
    });
  }
  return files;
}

/** If every file sits under one shared top-level folder ("NexSion/js/app.js"), strip it. */
function stripTopFolder(files) {
  if (!files.length) return files;
  const roots = files.map(f => f.name.split("/")[0]);
  const singleRoot = files.every(f => f.name.includes("/")) && roots.every(r => r === roots[0]);
  if (!singleRoot) return files;
  return files.map(f => ({
    name: f.name.split("/").slice(1).join("/"),
    data: f.data
  }));
}

async function writeFilesToDir(dirHandle, files) {
  // manifest.json goes last: if anything fails midway, the old manifest (and
  // therefore the old, self-consistent version number) is still in place.
  const ordered = [...files.filter(f => f.name !== "manifest.json"), ...files.filter(f => f.name ===
    "manifest.json")];
  for (const file of ordered) {
    if (!file.name) continue;
    const parts = file.name.split("/").filter(Boolean);
    const fileName = parts.pop();
    let dir = dirHandle;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, {
      create: true
    });
    const fileHandle = await dir.getFileHandle(fileName, {
      create: true
    });
    const writable = await fileHandle.createWritable();
    await writable.write(file.data);
    await writable.close();
  }
}

/**
 * Downloads, verifies, extracts and installs an update in place, then hands
 * off to background.js to reload the extension and swap the current tab.
 * onProgress(stage) gets short status strings for UI feedback.
 * expectedSha256 (from Update.json) is REQUIRED; expectedVersion, when given,
 * must match the zip's own manifest.
 */
async function installUpdate(zipUrl, onProgress, expectedSha256, expectedVersion) {
  if (updaterInstalling) throw new Error("An update is already being installed.");
  updaterInstalling = true;
  try {
    if (typeof zipUrl !== "string" || !zipUrl.startsWith(UPDATE_ZIP_URL_PREFIX)) {
      throw new Error("The update points somewhere unexpected — installation stopped.");
    }
    if (!/^[0-9a-f]{64}$/i.test(String(expectedSha256 || ""))) {
      throw new Error(
        "This update has no integrity checksum published — installation stopped for your safety.");
    }

    const dirHandle = await getVerifiedDirHandle();
    if (!dirHandle) throw new Error(
      "Update folder isn't linked (or permission was revoked) — link it again first.");

    onProgress?.("Downloading update…");
    const res = await updaterFetch(zipUrl, {
      cache: "no-store"
    }, 120000);
    if (!res.ok) throw new Error("Download failed (status " + res.status + ").");
    const buffer = await res.arrayBuffer();

    onProgress?.("Verifying update…");
    const actualSha256 = await sha256Hex(buffer);
    if (actualSha256.toLowerCase() !== String(expectedSha256).toLowerCase()) {
      throw new Error(
        "Update failed a security check (checksum mismatch) — installation stopped. " +
        "Please try again later or report this.");
    }

    onProgress?.("Extracting files…");
    let files = await unzip(buffer);
    files = stripTopFolder(files);
    const manifestFile = files.find(f => f.name === "manifest.json");
    if (!manifestFile) {
      throw new Error(
        "That ZIP doesn't have a manifest.json at its root — check the release ZIP's folder structure."
      );
    }
    let newManifest;
    try {
      newManifest = JSON.parse(new TextDecoder().decode(manifestFile.data));
    } catch {
      throw new Error("The update's manifest.json is unreadable — installation stopped.");
    }
    if (newManifest.name !== "NexSion") throw new Error(
      "The update isn't a NexSion package — installation stopped.");
    if (expectedVersion && newManifest.version !== expectedVersion) {
      throw new Error(
        `The update contains v${newManifest.version} but v${expectedVersion} was announced — installation stopped.`
      );
    }
    if (compareVersions(newManifest.version, chrome.runtime.getManifest().version) <= 0) {
      throw new Error("That package isn't newer than what you already have — installation stopped.");
    }

    onProgress?.("Installing…");
    await writeFilesToDir(dirHandle, files);

    onProgress?.("Restarting NexSion…");
    await chrome.storage.local.set({
      nexsion_pending_changelog: true
    });
    // Hand off to background.js to find every open NexSion tab and reload the
    // extension. Works the same from a click or from the silent auto-update.
    await chrome.runtime.sendMessage({
      type: "nexsion-finish-update"
    }).catch(() => {});
  } finally {
    updaterInstalling = false;
  }
}

self.NexSionUpdater = {
  isUpdateFolderLinked,
  linkUpdateFolder,
  getVerifiedDirHandle,
  hasSilentWritePermission,
  clearDirHandle,
  fetchReleaseNotes,
  checkForUpdate,
  installUpdate
};
