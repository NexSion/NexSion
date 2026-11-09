/* NexSion admin access (hidden layer)
 * ---------------------------------------------------------------------------
 * What this is: a quietly-gated admin layer. Nothing in NexSion's public UI
 * references it: the dock button and the panel exist in the DOM but stay
 * hidden unless the SIGNED-IN user is an admin, and every action re-checks
 * from scratch on use.
 *
 * Who counts as admin?
 *   1. the emails shipped in self.NEXSION_CONFIG.ADMIN_EMAILS (built-ins),
 *   2. admins granted through the admin panel itself. They're stored
 *      best-effort in Firestore (`nx_admins/global`) so the list follows the
 *      extension on every device; if the project's security rules don't allow
 *      that shared document, the panel says exactly what to change and the
 *      grant lives per-device until then.
 *
 * Everything here is read-side: admin status can never change, delete or see
 * anything outside this list and the wallpaper catalog the panel manages.
 * ---------------------------------------------------------------------------
 */
(function () {
  "use strict";

  const ADMIN_DOC = "nx_admins/global";
  const LOCAL_GRANTS = "adminExtraEmails";
  const CACHE_MS = 10 * 60 * 1000;

  const builtIns = (self.NEXSION_CONFIG?.ADMIN_EMAILS || []).map(e => e.trim().toLowerCase()).filter(Boolean);
  let cloudEmails = null; // null = not fetched yet (or unavailable)
  let cloudAt = 0;
  let localGrants = null; // device-only fallback grants
  const listeners = new Set();

  const norm = e => String(e || "").trim().toLowerCase();
  const isEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

  /* ---------------- storage ---------------- */
  async function loadLocalGrants() {
    if (localGrants) return localGrants;
    try {
      const { [LOCAL_GRANTS]: g } = await chrome.storage.local.get(LOCAL_GRANTS);
      localGrants = (Array.isArray(g) ? Array.from(new Set(g.map(norm))) : []).filter(e => e && isEmail(e));
    } catch {
      localGrants = [];
    }
    return localGrants;
  }
  async function saveLocalGrants(list) {
    localGrants = Array.from(new Set(list.map(norm)));
    try { await chrome.storage.local.set({ [LOCAL_GRANTS]: localGrants }); } catch { /* device-only, best effort */ }
  }

  /* ---------------- Firestore (read + write are both best-effort) ---------------- */
  function firestoreUrl() {
    const projectId = "nexsion-4f4e0"; // same project as cloud sync
    return `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${ADMIN_DOC}`;
  }

  async function fetchCloudEmails(force = false) {
    if (!force && cloudEmails && Date.now() - cloudAt < CACHE_MS) return cloudEmails;
    try {
      const token = await self.CloudSync?.getIdToken?.();
      if (!token) return cloudEmails; // offline for sync = registry offline too
      const res = await fetch(firestoreUrl(), { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error("read status " + res.status);
      const doc = await res.json();
      const arr = doc.fields?.emails?.arrayValue?.values || [];
      cloudEmails = arr.map(v => norm(v.stringValue)).filter(e => e && isEmail(e));
      cloudAt = Date.now();
    } catch {
      cloudEmails = cloudEmails || []; // readable message lives on the UI side
      cloudAt = Date.now();
    }
    return cloudEmails;
  }

  async function writeCloudEmails(emails) {
    const token = await self.CloudSync?.getIdToken?.();
    if (!token) throw new Error("Sign in first — the shared admin list lives next to your cloud sync.");
    const res = await fetch(firestoreUrl(), {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        fields: {
          emails: { arrayValue: { values: emails.map(e => ({ stringValue: e })) } },
          updatedAt: { integerValue: String(Date.now()) },
        }
      })
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      if (t.includes("PERMISSION_DENIED")) {
        throw new Error(
          "Firestore rules don't allow the shared admin document yet. Until the rule is added, grants are saved on this device only."
        );
      }
      throw new Error("Cloud registry write failed (status " + res.status + ")");
    }
    cloudEmails = emails.map(norm);
    cloudAt = Date.now();
  }

  /* ---------------- public surface ---------------- */
  const AdminAccess = {
    /** Is the currently signed-in (or given) user an admin? Never caches a "yes" across accounts. */
    async isSignedInAdmin(email) {
      try {
        if (email == null) {
          const user = self.Store ? await self.Store.getUser() : null;
          email = user?.email || "";
        }
        const e = norm(email);
        if (!e) return false;
        const [local] = await Promise.all([loadLocalGrants(), fetchCloudEmails()]);
        return builtIns.includes(e) || local.includes(e) || (cloudEmails || []).includes(e);
      } catch {
        return false;
      }
    },

    /** Full list for the panel: built-ins + cloud grants + device grants. */
    async listAdmins() {
      const locals = await loadLocalGrants();
      await fetchCloudEmails();
      const set = new Set(builtIns);
      (cloudEmails || []).forEach(e => set.add(e));
      locals.forEach(e => set.add(e));
      return {
        admins: [...set],
        grantSource: (cloudEmails === null ? "unavailable" : "cloud+device"),
      };
    },

    /** Add another admin. Firestore first (device-wide effect), local always. */
    async addAdmin(rawEmail) {
      const email = norm(rawEmail);
      if (!isEmail(email)) throw new Error("That doesn't look like an email address.");
      const { admins } = await this.listAdmins();
      if (admins.includes(email)) return "already";
      const locals = await loadLocalGrants();
      const next = Array.from(new Set([...(cloudEmails || []), email])).sort();
      let cloudOk = true;
      try {
        await writeCloudEmails(next);
      } catch (err) {
        cloudOk = false;
        console.warn("[NexSion admin] shared registry unavailable:", err);
      }
      if (!cloudOk) await saveLocalGrants([...locals, email]);
      else await saveLocalGrants(locals.filter(e => e !== email)); // promote to cloud, drop device copy
      this._changed();
      return cloudOk ? "shared" : "device";
    },

    async removeAdmin(rawEmail) {
      const email = norm(rawEmail);
      if (builtIns.includes(email)) throw new Error("Built-in admin accounts are protected and can't be removed here.");
      const locals = await loadLocalGrants();
      if ((cloudEmails || []).includes(email)) {
        const next = (cloudEmails || []).filter(e => e !== email);
        try { await writeCloudEmails(next); } catch (err) { throw new Error(err.message || "Couldn't remove from the shared list"); }
      }
      if (locals.includes(email)) await saveLocalGrants(locals.filter(e => e !== email));
      this._changed();
    },

    // Called by the panel to refresh whatever admin-related UI is open.
    onChange(fn) {
      if (typeof fn === "function") listeners.add(fn);
      return () => listeners.delete(fn);
    },
    _changed() { listeners.forEach(fn => { try { fn(); } catch { /* one bad listener shouldn't kill the rest */ } }); },

    /** For diagnostics: which of the lists got us the "yes". */
    async adminSource(email) {
      const e = norm(email);
      const locals = await loadLocalGrants();
      await fetchCloudEmails();
      if (builtIns.includes(e)) return "built-in";
      if (locals.includes(e)) return "device grant";
      if ((cloudEmails || []).includes(e)) return "shared grant";
      return null;
    },

    _forTests: { builtIns, normEmail: norm },
  };

  self.AdminAccess = AdminAccess;
})();
