const WEB_CLIENT_ID = self.NEXSION_CONFIG.WEB_CLIENT_ID,
  OAUTH_SCOPES = self.NEXSION_CONFIG.OAUTH_SCOPES;

function authRandomState() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, "0")).join("");
}

async function getGoogleTokenWithPicker() {
  const redirect = chrome.identity.getRedirectURL(),
    state = authRandomState(),
    url =
    `https://accounts.google.com/o/oauth2/auth?client_id=${encodeURIComponent(WEB_CLIENT_ID)}&response_type=token&redirect_uri=${encodeURIComponent(redirect)}&scope=${encodeURIComponent(OAUTH_SCOPES)}&state=${state}&prompt=select_account`,
    responseUrl = await new Promise((resolve, reject) => {
      chrome.identity.launchWebAuthFlow({
        url,
        interactive: true
      }, r => {
        !chrome.runtime.lastError && r ? resolve(r) : reject(chrome.runtime.lastError || new Error(
          "Sign-in was cancelled"));
      });
    }),
    params = new URLSearchParams(responseUrl.split("#")[1] || "");
  // The state we sent must come back unchanged (guards against a forged redirect).
  if (params.get("state") !== state) throw new Error("Sign-in response didn't match — please try again.");
  const token = params.get("access_token");
  if (!token) throw new Error("No access token returned from sign-in");
  return token;
}
const Auth = {
  // opts.onPhase("verifying" | "connecting") lets the UI show the real progress after Google's
  // account picker closes (profile check → cloud sign-in + first pull).
  async signIn(opts) {
    const onPhase = opts && typeof opts.onPhase === "function" ? opts.onPhase : () => {};
    const token = await getGoogleTokenWithPicker();
    onPhase("verifying");
    const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
    if (!res.ok) throw new Error("Failed to fetch Google profile");
    const info = await res.json();
    if (!info.email) throw new Error("Google didn't return an email address for this account.");
    const profile = {
      name: info.name || info.email,
      email: info.email,
      picture: info.picture || ""
    };
    // Cloud sync MUST succeed for sign-in to count. The old behaviour (swallow
    // the error and carry on "signed in") left a saved cloud session next to
    // un-synced local data — the exact recipe for overwriting a real backup.
    let isNewAccount = false;
    onPhase("connecting");
    try {
      const r = await CloudSync.signIn(token);
      isNewAccount = !!r?.isNewAccount;
    } catch (e) {
      await CloudSync.signOut().catch(() => {});
      throw e;
    }
    await Store.setUser(profile);
    return {
      ...profile,
      isNewAccount
    };
  },
  async signOut() {
    // Chrome-only getAuthToken isn't used (and isn't in Edge); sign-in uses
    // launchWebAuthFlow, so just clear whatever cached flow tokens exist.
    try {
      if (chrome.identity.clearAllCachedAuthTokens) {
        await new Promise(resolve => chrome.identity.clearAllCachedAuthTokens(resolve));
      }
    } catch {}
    await CloudSync.signOut();
    await Store.setUser(null);
  },
  async deleteAccount() {
    await CloudSync.deleteAccount(); // throws if the backup/account couldn't really be deleted
    await Store.setUser(null);
  }
};
self.Auth = Auth;
