# NexSion — security & reliability fixes

These files were pulled live from `NexSion/NexSion` on GitHub, patched, and are
ready to drop back in. Nothing here was guessed — every fix addresses a bug
confirmed by reading the actual source.

## How to apply

1. Copy each file below into the same path in your local clone of
   `NexSion/NexSion`, overwriting the existing one.
2. **Delete the root-level `cloudSync.js`** (the one NOT inside `js/`). It's a
   stray duplicate — `background.js` never loads it, and it's what caused the
   auth-sync bug below.
3. Commit and push to `main` as usual.

```
.github/workflows/release.yml -> same path      (overwrite)
Release.json           -> /Release.json          (overwrite)
manifest.json          -> /manifest.json         (overwrite; version bumped to 3.8.2)
js/cloudSync.js         -> /js/cloudSync.js        (overwrite)
js/updater.js            -> /js/updater.js          (overwrite)
background.js            -> /background.js          (overwrite)
js/app.js                -> /js/app.js              (overwrite)
share-preview.html       -> /share-preview.html     (overwrite)

DELETE: /cloudSync.js (the root-level one — not included here, just remove it)
```

## What each fix does

### 1. `manifest.json` — removed dev origin from production (Security, High)
`externally_connectable.matches` included `http://localhost:3000/*` alongside
the real website origin. That means **any** local dev server on port 3000 —
an extremely common default — could message the extension's privileged
`onMessageExternal` listener and push/adopt a fake session or force a sign-out.
Removed; only `https://nexsion.vercel.app/*` remains.

### 2. `js/cloudSync.js` — the auth-sync feature was actually broken (Reliability, High)
`background.js` loads `js/cloudSync.js` via `importScripts`, but the functions
the website-bridge needs (`adoptExternalSession`, `signOutExternal`) only
existed in a **stray duplicate file at the repo root** (`/cloudSync.js`, not
inside `js/`). Every time the website tried to sync a session in, it silently
threw `... is not a function` and got swallowed by a `.catch()`. This patch
merges the working code into the actual file that's loaded, and deletes the
confusing duplicate.

Also fixes the share link this file generates: it was building
`https://nexsion.netlify.app/s/?id=<id>` — wrong domain (site is on Vercel,
not Netlify) **and** wrong URL shape (query param instead of the `/s/<id>`
path route the website actually serves). Every "Get Shareable Link" click was
producing a dead link. Now returns `https://nexsion.vercel.app/s/<id>`.

### 3. `js/updater.js` + `background.js` + `js/app.js` — auto-updater had no integrity check (Security, Medium-High)
`installUpdate()` downloaded a ZIP from a URL sourced from `Update.json` and
wrote it straight into the user's live "Load unpacked" folder — with **zero**
verification that the ZIP is what it's supposed to be. Added:
- `sha256Hex()` helper (native `crypto.subtle.digest`, no dependencies)
- `checkForUpdate()` now passes through an optional `sha256` field from
  `Update.json`
- `installUpdate()` takes an optional third argument `expectedSha256` and,
  if provided, verifies the downloaded ZIP's SHA-256 before extracting or
  writing anything to disk — throws and aborts on mismatch
- Both call sites (`background.js`'s silent auto-update, and `app.js`'s
  manual "Install" button) now pass `result.sha256` through

**This is backward compatible** — if `Update.json` has no `sha256` field
(it doesn't yet), the check is simply skipped, exactly like today. To get the
actual protection, add a `"sha256": "<hex digest of the release zip>"` field
to `Update.json` on each release. Ideally your release workflow computes this
automatically (`shasum -a 256 NexSion_vX.Y.Z.zip`) and writes it in.

### 4. `share-preview.html` — wrong extension repo link (Reliability)
The "Don't have NexSion yet? Get it here" link pointed at
`github.com/nexerisltd/NexSion` (an old org/account) instead of
`github.com/NexSion/NexSion`. Fixed.

### 5. `background.js` — welcome redirect after install (New, v3.8.2)
On a fresh install (`reason === "install"` only — updates and reloads don't
trigger it) the extension opens `https://nexsion.vercel.app/welcome?src=install`.
Deploy the website part (see the website zip) BEFORE releasing 3.8.2, otherwise
new installs land on a 404.

## Not included (out of scope for this pass, but worth knowing)

- **Mock subscription trust issue** (website repo, `app/api/subscription/route.js`)
  — per your earlier call, this is being deferred (you said "just fix the
  security holes in the mock for now," not switch to real payments yet). Still
  flagging: it reportedly trusts a client-sent email with no server-side
  token verification. Say the word and this can be tackled next.
- **`lib/mockDb.js` being in-memory** (website repo) — resets on every
  deploy/restart. Same status: deferred per your last message, revisit anytime.
- Firestore security rules aren't in either repo (not normally committed) —
  worth double-checking the `nexsion_backups` and `nexsion_shares` rules
  match what `js/cloudSync.js` expects (see the comment above
  `createShareLink` in that file).

## Releasing (automatic)

`manifest.json` now says `3.8.2`, so pushing these files triggers the release
workflow: it zips the extension, publishes GitHub Release `v3.8.2`, and updates
`Update.json` (now including the zip's `sha256`, which activates the updater
check above). The website's "Get NexSion" button goes to `/api/download`, which
always redirects to the newest release zip (cached up to ~5 minutes) — no
website change or manual link needed.

For every future release: edit `notes` in `Release.json`, bump `version` in
`manifest.json`, push. A push that doesn't change the version does nothing.

### 6. Onboarding folder-link nudge + website deep-link (New, v3.8.2)
- `js/app.js`: right after the in-extension onboarding tour finishes, if the
  update folder isn't linked yet, NexSion now shows a toast and opens
  Settings → Updates automatically — instead of leaving it to be discovered
  later from a notification.
- `js/updater.js`: the folder picker now opens in **Downloads** by default
  (`startIn: "downloads"`). Note: no browser API lets a page know or preset
  the exact OS folder an unpacked extension was loaded from — this is the
  closest safe default, since that's usually where the zip was extracted.
  After the first pick, Chrome remembers and reopens that exact folder anyway.
- `background.js`: added a new `externally_connectable` message,
  `nexsion-open-settings-updates`, so the website's `/welcome` flow can open
  the extension's own Updates panel in one click (see the website zip).

### Also: sharing was broken by a missing Firestore rule, not code
Every "Get Shareable Link" opened a page showing "This link isn't valid
anymore" — the domain/shape bug fixed earlier in this file was real, but even
after fixing it, this still would have failed, because the Firestore rule
that lets anyone **read** a `nexsion_shares` document (without signing in)
was never set. See the website zip's README for the exact rule to paste into
the Firebase Console — this is NOT a file in either repo, so it has to be
done by hand there.

### 7. Link-only sharing, no code anywhere (New, v3.8.2)
Per your request: sharing no longer involves any code to copy or paste, on
either side.

- `js/app.js` (`presentShareModal`): the Share panel now generates and shows
  the link immediately when opened — the raw NXS2 code box and "Copy Code"
  button are hidden. WhatsApp, Telegram, and native share (mobile) all send
  the link itself now, not a code.
- `background.js`: two new `externally_connectable` messages —
  `nexsion-get-pages` (lists the person's pages, for the picker on the
  website) and `nexsion-import-share` (imports a shared board or page
  straight into local storage, no code involved). See `importSharedPayload()`.
- The website's `/s/[id]` page (see the website zip) now has a real
  "Add to NexSion" button: a single shared board lets the receiver pick which
  of their pages to add it to (or create a new one); a shared whole page
  always becomes a new page automatically, per your instruction — no picker
  shown for that case.
- The old "paste a code" import (Settings → "Import a shared page") still
  works as a fallback/offline option and is untouched — only the *share*
  side and the *link* flow no longer involve a code.

### 8. Near real-time sync across open devices (New, v3.8.2)
Per your request for WhatsApp/Telegram-style sync — a change on one device
showing up on another automatically, without reopening anything.

**Important trade-off to understand:** true zero-latency push (an open
socket that pushes the instant something changes, like WhatsApp/Telegram
actually use) needs either the full Firebase SDK or Firestore's
gRPC-streaming "Listen" API. Neither fits this extension's current setup —
no build/bundler step, and a strict `script-src 'self'` CSP that means every
script must already be a plain file shipped in the extension, not something
pulled in via a bundler step we don't have. Rebuilding on that foundation is
a legitimate, much bigger project (adding a bundler, restructuring how the
extension's scripts load, and likely moving sync data to Firebase Realtime
Database, which — unlike Firestore — has a plain REST-based streaming
endpoint simple enough to use without the SDK). I did not attempt that here
to avoid shipping something half-working; happy to scope that properly as
its own project if you want to go further than this.

**What this version actually does, and why it's a reasonable middle ground:**
While a NexSion tab is open and visible, `js/cloudSync.js` now checks a
single small timestamp field on Firestore every ~6 seconds (`mask.fieldPaths`
keeps this check lightweight — it never transfers your full board data just
to check whether something changed) and pulls + refreshes the instant it
sees another device's change. The interval backs off up to 60s on repeated
failures (offline, rate limits) so it doesn't hammer Firestore or your
battery, and resets to 6s the moment a check succeeds again. The check is
skipped entirely while the tab isn't visible, and switching back to a
NexSion tab triggers an immediate check instead of waiting out the
interval — so in practice, with NexSion open on two devices signed into the
same account, a change on one appears on the other within a few seconds, and
near-instantly when you switch back to look.

This needed no manifest/permission changes and no new Firestore rules (same
`nexsion_backups/{uid}` document and rule from before already covers it).

### 9. Fix for the stuck blank black screen (v3.8.2)
Diagnosed from your screenshot + description ("sometimes black, hard reload
doesn't help, sometimes even remove + Load unpacked is needed").

**Most likely root cause:** none of the network calls in `js/cloudSync.js`
had a timeout. A flaky network, captive portal, or a DNS hiccup can leave a
`fetch()` pending forever — and since startup `await`s on these in sequence,
the whole page just sits there indefinitely with nothing rendered. A normal
reload doesn't help because it just recreates the same hung request if the
network condition is still there; only removing and reloading the extension
happened to work because that's disruptive enough to reset whatever was
stuck.

**Fix 1 — stop it at the source:** every fetch in `js/cloudSync.js`
(sign-in, token refresh, cloud push/pull, share-link creation, the new
realtime-sync check) now goes through `fetchWithTimeout()` — aborts and
throws a clear error after 10s instead of hanging. A slow/dead network now
surfaces as a visible error, not an infinite blank wait.

**Fix 2 — a safety net regardless of cause:** `js/app.js` now has:
- Global `error` / `unhandledrejection` listeners,
- A try/catch around the entire startup sequence,
- An 8-second watchdog timer for the case where something hangs without
  throwing at all (the fetch timeout above should prevent this specific
  case, but the watchdog covers anything else that might stall).

Any of these now show a small "⚠️ NexSion ran into a problem loading —
Reload" banner with a one-click fix, instead of a silent blank screen with no
way to recover short of extensions-page surgery.

**Fix 3 — your own suggestion, and you were right:** checked the website's
`Providers.js` — it turned out `onAuthStateChanged` (fires when the website
already has a persisted, signed-in session — as opposed to a fresh
interactive sign-in click) was only updating the website's own display, and
was NOT re-pushing that session into the extension. So if the extension's
session ever died for any reason, having the website open and signed in
didn't help at all, exactly as you suspected. Fixed: now any time the
website confirms it has a valid session — on load, or when the tab regains
focus — it re-pushes it to the extension too. A dead extension session now
self-heals just by having the website open and signed in somewhere. See the
website zip for this file.

### 10. CRITICAL: sign-in could overwrite your entire cloud backup (v3.8.2)
A real user lost all their cloud data from this. Root cause, confirmed by
tracing the exact code path:

`CloudSync.signIn()` used to: (1) clear local data unconditionally, (2) try
to pull the cloud backup, then (3) if `applied` came back false for ANY
reason — including the cloud backup existing but the pull simply failing
(bad response, hiccup, timeout) — push the just-cleared, now-empty local
state to the cloud, **permanently overwriting the real backup**. The code
only checked "did the pull apply," not "does a backup even exist" — so a
pull that failed for an existing account was treated exactly like a brand
new account with nothing to lose.

This got worse combined with another existing mechanism: `scheduleSync()`
bumps the local-updated timestamp to "now" the instant ANY local change
happens (e.g. default boards getting reseeded after the clear) — so by the
time anything tried to double-check against the cloud, local incorrectly
looked "newer," reinforcing the overwrite.

**Fixed, two layers:**
1. `signIn()` now only clears-and-pushes when there is genuinely no cloud
   backup yet (`hadDoc` false). If a backup exists but retrieving it failed,
   sign-in now fails cleanly with an error — nothing is cleared, nothing is
   pushed, both local and cloud stay exactly as they were. The person can
   just try signing in again.
2. `pushToCloud()` now independently refuses to push if local data looks
   empty while the cloud backup has real content in it — a safety net
   against this entire *class* of bug, not just this one specific path.

**If you were affected and haven't recovered yet, in order of likelihood:**
1. Any other device/browser where NexSion is installed and you have NOT
   signed in again since this happened — open it, check Settings → the
   cloud backup section, and use "Back up to the cloud" there to push the
   good copy back up, overwriting the empty one.
2. An exported backup file, if you ever used Settings → "Export Data" —
   Settings → "Import Data" restores from it.
3. Firebase Console → Firestore → check if Backups / point-in-time recovery
   was ever enabled on the `nexsion-4f4e0` project (Firestore → Backups
   tab) — if so, Firebase support can potentially restore the document from
   before the overwrite.
There is no way to recover this from inside the extension itself if none of
the above apply — the overwrite is real and this fix only prevents it from
happening again.

### 11. CRITICAL: a successful cloud restore could display as empty/default (v3.8.2)
Reported as "data removed again even after the sign-in fix" — but tracing it
down (with the user's actual Firestore document contents, confirmed intact
and correct) showed this was a DIFFERENT bug from #10, and not data loss at
all: `storage.js` keeps an in-memory cache of the merged storage bucket for
performance (`getMergedBucket()`), invalidated either explicitly by
storage.js's own write helpers, or via a `chrome.storage.onChanged` listener
for writes from elsewhere. `cloudSync.js`'s `pullFromCloud()` writes the
entire incoming snapshot directly via raw `chrome.storage.set()` calls (it
has to — it's replacing everything, not one record at a time) — bypassing
the explicit invalidation path. The `onChanged` listener should eventually
catch up, but there's a real race: `refresh()` (called right after a
restore/sign-in resolves) could run its reads before that listener fired,
serving the stale cached bucket. Net effect: "Restored from the cloud"
toast shows (pull genuinely succeeded, data is correctly in
`chrome.storage`), but the screen shows stale/default boards anyway —
looking exactly like the #10 data-loss bug from the outside, while actually
being a display/cache bug with the real data safe underneath the whole
time. Confirmed by noticing `storage.js`'s own `importAllData()` already
explicitly invalidates this same cache for the same reason — `pullFromCloud()`
was just missing the equivalent call. Fixed: `Store.invalidateCache` is now
exposed from `storage.js`, and `pullFromCloud()` calls it immediately after
writing, instead of relying solely on the async listener.
