/**
 * NexSion — WallpaperManager
 *
 * Everything about "paste a video link → it becomes your live wallpaper":
 *
 *   checkUrl        validates a link (https, no credentials, no private/LAN hosts for downloads)
 *   requestAccess   asks for host permission for that one origin (needs a click)
 *   ensureCached    downloads the video itself (progress, size cap, sniffing) and keeps it in
 *                   IndexedDB — the cloud only ever stores the LINK (settings.wallpaperCloudUrl),
 *                   so a new browser rebuilds its copy from the link after sign-in
 *   isHeavy / looksLaggy / optimize
 *                   decide whether a video is too heavy for this machine and, only then,
 *                   re-encode it to a smaller 1080p/30fps copy (MediaRecorder, verified before
 *                   it replaces anything — a failed or pointless optimization changes nothing)
 *   bootCache*      tiny localStorage mirror (poster frame + theme) that js/bootPaint.js paints
 *                   before anything else runs
 *
 * Loaded as a classic script (no modules) like the rest of the extension.
 */
(function() {
  "use strict";

  const MAX_URL_LENGTH = 2048,
    MAX_BYTES = 150 * 1024 * 1024, // hard cap for a downloaded wallpaper
    STALL_MS = 30000, // no bytes for this long → give up on the download
    BOOT_KEY = "nexsion_boot_v1",
    OPT_MAX_DURATION_S = 120, // real-time re-encode: don't take minutes on long clips
    OPT_TARGET_LONG = 1920,
    OPT_TARGET_SHORT = 1080;

  class WpError extends Error {
    constructor(reason, detail) {
      super(reason + (detail ? ": " + detail : ""));
      this.name = "WpError";
      this.reason = reason;
    }
  }

  const MESSAGES = {
    invalid: "That doesn't look like a valid link",
    toolong: "That link is too long",
    scheme: "Wallpaper links must start with https://",
    credentials: "Links with a username or password in them aren't supported",
    private: "That link points to a private or local address, so it can't be downloaded",
    "page-link": "That's a page link (YouTube, Vimeo, …), not a video file — paste a direct .mp4 or .webm link",
    notvideo: "That link opens a web page, not a video file — paste a direct .mp4 or .webm link",
    hls: "Streaming playlists (.m3u8) aren't supported — paste a direct .mp4 or .webm link",
    http: "The server refused that link (it may have expired or block hot-linking)",
    toolarge: "That video is too large (max 150 MB) — try a smaller or shorter one",
    unplayable: "Chrome can't play that video — try an MP4 (H.264) or WebM file",
    network: "Couldn't reach that link — check your connection and try again",
    cors: "That server doesn't allow downloads from the extension",
    denied: "Permission to download from that site wasn't granted",
    aborted: "Cancelled"
  };
  const friendly = reason => MESSAGES[reason] || "Couldn't use that link";

  /* ------------------------------------------------------------------ URL checks */

  // Hosts whose links are web pages, never raw video files (direct CDN hosts such as
  // player.vimeo.com or video.twimg.com are deliberately NOT listed).
  const PAGE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be",
    "vimeo.com", "www.vimeo.com", "dailymotion.com", "www.dailymotion.com", "twitch.tv", "www.twitch.tv",
    "tiktok.com", "www.tiktok.com", "instagram.com", "www.instagram.com", "facebook.com", "www.facebook.com",
    "m.facebook.com", "fb.watch", "x.com", "twitter.com", "www.twitter.com", "drive.google.com"
  ]);

  function isPrivateHost(hostname) {
    const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!h) return true;
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") ||
      h.endsWith(".lan") || h.endsWith(".home.arpa")) return true;
    const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
      const [a, b] = [Number(v4[1]), Number(v4[2])];
      return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 &&
        b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
    }
    if (h.includes(":")) { // IPv6 literal
      if (h === "::" || h === "::1") return true;
      if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true; // ULA, link-local
      if (h.startsWith("::ffff:")) return true; // IPv4-mapped — not worth parsing, never a public CDN
    }
    return false;
  }

  /**
   * mode "download": https only, public hosts only (this is what the extension fetches itself)
   * mode "stream":   http(s) — what a <video src> may play (kept for links saved by older versions)
   */
  function checkUrl(raw, opts) {
    const mode = (opts && opts.mode) || "download";
    const text = String(raw == null ? "" : raw).trim();
    if (!text) return {
      ok: false,
      reason: "invalid"
    };
    if (text.length > MAX_URL_LENGTH) return {
      ok: false,
      reason: "toolong"
    };
    let u;
    try {
      u = new URL(text);
    } catch {
      return {
        ok: false,
        reason: "invalid"
      };
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return {
      ok: false,
      reason: "scheme"
    };
    if (u.username || u.password) return {
      ok: false,
      reason: "credentials"
    };
    if (mode === "download") {
      if (u.protocol !== "https:") return {
        ok: false,
        reason: "scheme"
      };
      if (isPrivateHost(u.hostname)) return {
        ok: false,
        reason: "private"
      };
    }
    if (PAGE_HOSTS.has(u.hostname.toLowerCase())) return {
      ok: false,
      reason: "page-link"
    };
    if (/\.(m3u8|mpd)$/i.test(u.pathname)) return {
      ok: false,
      reason: "hls"
    };
    return {
      ok: true,
      url: u.toString(),
      origin: u.origin
    };
  }

  const looksLikeImageUrl = url => /\.(jpe?g|png|webp|gif|avif|svg|bmp)(\?.*)?(#.*)?$/i.test(String(url || ""));

  // Stable short key for a link, used as the IndexedDB record id.
  async function urlKey(url) {
    const norm = new URL(url).href;
    try {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(norm));
      return Array.from(new Uint8Array(buf).slice(0, 12), b => b.toString(16).padStart(2, "0")).join("");
    } catch { // crypto.subtle unavailable → FNV-1a, still deterministic
      let h1 = 0x811c9dc5,
        h2 = 0x01000193;
      for (let i = 0; i < norm.length; i++) {
        h1 = Math.imul(h1 ^ norm.charCodeAt(i), 0x01000193) >>> 0;
        h2 = Math.imul(h2 + norm.charCodeAt(i), 0x85ebca6b) >>> 0;
      }
      return "f" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
    }
  }

  /* ------------------------------------------------------------ host permission */

  const originPattern = url => new URL(url).origin + "/*";

  async function hasAccess(url) {
    try {
      return await chrome.permissions.contains({
        origins: [originPattern(url)]
      });
    } catch {
      return false;
    }
  }

  // Must be called straight from a click handler (Chrome only prompts on a user gesture).
  async function requestAccess(url) {
    try {
      return await chrome.permissions.request({
        origins: [originPattern(url)]
      });
    } catch {
      return false;
    }
  }

  /* -------------------------------------------------------------------- sniffing */

  // First bytes of the file → "video/mp4" | "video/webm" | "" (not a video we know).
  function sniffVideo(bytes) {
    if (!bytes || bytes.length < 12) return "";
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return "video/mp4"; // ....ftyp
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm"; // EBML
    return "";
  }

  /* -------------------------------------------------------------------- download */

  /**
   * Downloads a video link into a Blob.
   *   → { kind: "video", blob, mime }  or  { kind: "image" } when the link turns out to be a picture
   * Throws WpError(reason).
   */
  async function download(url, opts) {
    opts = opts || {};
    const ctl = new AbortController();
    let stallTimer = null,
      stalled = false;
    const arm = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        ctl.abort();
      }, STALL_MS);
    };
    const onAbort = () => ctl.abort();
    if (opts.signal) {
      if (opts.signal.aborted) throw new WpError("aborted");
      opts.signal.addEventListener("abort", onAbort, {
        once: true
      });
    }
    try {
      arm();
      let res;
      try {
        res = await fetch(url, {
          signal: ctl.signal,
          credentials: "omit",
          redirect: "follow",
          referrerPolicy: "no-referrer"
        });
      } catch (e) {
        if (opts.signal && opts.signal.aborted) throw new WpError("aborted");
        const offline = typeof navigator !== "undefined" && navigator.onLine === false;
        throw new WpError(stalled || offline ? "network" : "cors", String(e && e.message || e));
      }
      // A redirect must not smuggle the request onto a private address or off https.
      const finalCheck = checkUrl(res.url || url, {
        mode: "download"
      });
      if (!finalCheck.ok) throw new WpError(finalCheck.reason);
      if (!res.ok) throw new WpError("http", String(res.status));

      const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(),
        total = Number(res.headers.get("content-length")) || 0;
      if (/mpegurl|dash\+xml/.test(ct)) throw new WpError("hls");
      if (ct.startsWith("image/")) {
        try {
          res.body && res.body.cancel();
        } catch {}
        return {
          kind: "image"
        };
      }
      if (ct === "text/html" || ct === "application/xhtml+xml") throw new WpError("notvideo");
      if (total > MAX_BYTES) throw new WpError("toolarge");
      if (!res.body || !res.body.getReader) { // very old engines: no streaming, take it whole
        const blob = await res.blob();
        if (blob.size > MAX_BYTES) throw new WpError("toolarge");
        const sniffed = sniffVideo(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
        const mime = ct.startsWith("video/") ? ct : sniffed;
        if (!mime) throw new WpError("notvideo");
        return {
          kind: "video",
          blob: new Blob([blob], {
            type: mime
          }),
          mime
        };
      }

      const reader = res.body.getReader(),
        chunks = [];
      let received = 0,
        sniffed = false,
        mime = ct.startsWith("video/") ? ct : "";
      for (;;) {
        let step;
        try {
          step = await reader.read();
        } catch (e) {
          if (opts.signal && opts.signal.aborted) throw new WpError("aborted");
          throw new WpError("network", String(e && e.message || e));
        }
        if (step.done) break;
        arm();
        chunks.push(step.value);
        received += step.value.length;
        if (received > MAX_BYTES) {
          try {
            await reader.cancel();
          } catch {}
          throw new WpError("toolarge");
        }
        if (!sniffed && received >= 12) {
          sniffed = true;
          const head = new Uint8Array(12);
          let off = 0;
          for (const c of chunks) {
            const take = Math.min(c.length, 12 - off);
            head.set(c.subarray(0, take), off);
            off += take;
            if (off >= 12) break;
          }
          const kind = sniffVideo(head);
          if (!mime) {
            if (!kind) {
              try {
                await reader.cancel();
              } catch {}
              throw new WpError("notvideo");
            }
            mime = kind;
          }
        }
        if (opts.onProgress) opts.onProgress(total ? Math.min(99, Math.round(received / total * 100)) : -1,
          received, total);
      }
      if (!mime || received < 12) throw new WpError("notvideo");
      if (opts.onProgress) opts.onProgress(100, received, total || received);
      return {
        kind: "video",
        blob: new Blob(chunks, {
          type: mime
        }),
        mime
      };
    } finally {
      clearTimeout(stallTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    }
  }

  /* ----------------------------------------------------------------------- probe */

  function withVideoElement(blob, fn, timeoutMs) {
    return new Promise((resolve, reject) => {
      const v = document.createElement("video"),
        src = URL.createObjectURL(blob);
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        v.onloadedmetadata = v.onerror = null;
        try {
          v.removeAttribute("src");
          v.load();
        } catch {}
        URL.revokeObjectURL(src);
      };
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        err ? reject(err) : resolve(val);
      };
      const timer = setTimeout(() => done(new WpError("unplayable", "timeout")), timeoutMs || 15000);
      v.muted = true;
      v.preload = "metadata";
      v.playsInline = true;
      v.onerror = () => done(new WpError("unplayable"));
      v.onloadedmetadata = () => {
        if (!v.videoWidth || !v.videoHeight) return done(new WpError("unplayable", "no video track"));
        Promise.resolve().then(() => fn(v)).then(val => done(null, val), err => done(err));
      };
      v.src = src;
    });
  }

  // → { width, height, duration } or throws WpError("unplayable")
  const probe = blob => withVideoElement(blob, v => ({
    width: v.videoWidth,
    height: v.videoHeight,
    duration: isFinite(v.duration) ? v.duration : 0
  }));

  /* ------------------------------------------------------------ heavy / laggy / optimize */

  // Heavy "on paper": beyond ~1440p, a very high bitrate, or a very large file.
  function isHeavy(meta) {
    if (!meta) return false;
    const pixels = (meta.width || 0) * (meta.height || 0),
      size = meta.size || 0,
      dur = meta.duration || 0,
      mbps = dur > 0 ? size * 8 / dur / 1e6 : 0;
    return pixels > 3.2e6 || mbps > 14 || size > 60 * 1024 * 1024;
  }

  // Heavy AND this machine is visibly dropping frames → worth re-encoding. A heavy video that
  // plays smoothly is left exactly as it is.
  function looksLaggy(video) {
    try {
      const q = video.getVideoPlaybackQuality && video.getVideoPlaybackQuality();
      if (!q || q.totalVideoFrames < 120) return false;
      return q.droppedVideoFrames / q.totalVideoFrames > 0.1;
    } catch {
      return false;
    }
  }

  function canOptimize(meta) {
    return typeof MediaRecorder !== "undefined" && typeof HTMLCanvasElement !== "undefined" &&
      !!HTMLCanvasElement.prototype.captureStream && !!pickRecorderMime() && !!meta &&
      meta.duration > 0 && meta.duration <= OPT_MAX_DURATION_S;
  }

  function pickRecorderMime() {
    if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return "";
    return ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find(m => {
      try {
        return MediaRecorder.isTypeSupported(m);
      } catch {
        return false;
      }
    }) || "";
  }

  // Fit inside 1920×1080 (or 1080×1920 for portrait), never upscale, even dimensions.
  function targetSize(w, h) {
    const longSide = Math.max(w, h),
      shortSide = Math.min(w, h),
      scale = Math.min(1, OPT_TARGET_LONG / longSide, OPT_TARGET_SHORT / shortSide),
      even = n => Math.max(2, Math.round(n * scale / 2) * 2);
    return {
      w: even(w),
      h: even(h)
    };
  }

  /**
   * Re-encodes `blob` to a lighter WebM copy: ≤1080p, 30 fps, no audio. It plays the video in real
   * time into a canvas and records that, so it takes about as long as the clip itself and pauses
   * while the tab is hidden. The result is only returned if it loads, has the right size and
   * duration, seeks back to the start (needed for looping) and is meaningfully smaller.
   */
  async function optimize(blob, meta, opts) {
    opts = opts || {};
    if (!canOptimize(meta)) throw new WpError("unsupported");
    const mime = pickRecorderMime(),
      {
        w,
        h
      } = targetSize(meta.width, meta.height),
      bps = Math.max(1.2e6, Math.min(5e6, Math.round(w * h * 30 * 0.06))),
      srcUrl = URL.createObjectURL(blob),
      video = document.createElement("video"),
      canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", {
      alpha: false
    });
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = srcUrl;

    let recorder = null,
      stream = null,
      raf = 0,
      watchdog = 0,
      lastTime = -1,
      lastAdvance = Date.now(),
      finished = false;
    const chunks = [];

    const visibility = () => {
      if (finished || !recorder) return;
      if (document.hidden) {
        try {
          video.pause();
          recorder.state === "recording" && recorder.pause();
        } catch {}
      } else {
        try {
          recorder.state === "paused" && recorder.resume();
          video.play().catch(() => {});
        } catch {}
        lastAdvance = Date.now();
      }
    };

    const teardown = () => {
      finished = true;
      cancelAnimationFrame(raf);
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", visibility);
      try {
        stream && stream.getTracks().forEach(t => t.stop());
      } catch {}
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {}
      URL.revokeObjectURL(srcUrl);
    };

    let out;
    try {
      await new Promise((resolve, reject) => {
        const fail = reason => reject(reason instanceof WpError ? reason : new WpError(reason));
        if (opts.signal) {
          if (opts.signal.aborted) return fail("aborted");
          opts.signal.addEventListener("abort", () => fail("aborted"), {
            once: true
          });
        }
        video.onerror = () => fail("unplayable");
        video.oncanplay = async () => {
          video.oncanplay = null;
          try {
            stream = canvas.captureStream(30);
            recorder = new MediaRecorder(stream, {
              mimeType: mime,
              videoBitsPerSecond: bps
            });
            recorder.ondataavailable = ev => {
              if (ev.data && ev.data.size > 0) chunks.push(ev.data);
            };
            recorder.onerror = () => fail("encode");
            recorder.onstop = () => resolve();
            // If the decoder starves (a busy machine) the video waits; the recording must wait with it,
            // otherwise the copy would come out longer than the original and fail its own check.
            video.onwaiting = () => {
              try {
                recorder.state === "recording" && recorder.pause();
              } catch {}
            };
            video.onplaying = () => {
              try {
                recorder.state === "paused" && !document.hidden && recorder.resume();
              } catch {}
            };
            document.addEventListener("visibilitychange", visibility);
            const draw = () => {
              if (finished) return;
              if (video.readyState >= 2 && !document.hidden) {
                ctx.drawImage(video, 0, 0, w, h);
                if (opts.onProgress && video.duration > 0) opts.onProgress(Math.min(99, Math.round(
                  video.currentTime / video.duration * 100)));
                if (video.currentTime !== lastTime) {
                  lastTime = video.currentTime;
                  lastAdvance = Date.now();
                }
              }
              raf = requestAnimationFrame(draw);
            };
            video.onended = () => {
              try {
                ctx.drawImage(video, 0, 0, w, h);
              } catch {}
              setTimeout(() => {
                try {
                  recorder.state !== "inactive" && recorder.stop();
                } catch {
                  fail("encode");
                }
              }, 150); // let the last frame reach the encoder
            };
            watchdog = setInterval(() => { // frozen decode (not merely a hidden tab) → give up
              if (!document.hidden && Date.now() - lastAdvance > 20000) fail("stalled");
            }, 2000);
            recorder.start(1000);
            await video.play();
            draw();
          } catch (e) {
            fail(e instanceof WpError ? e : new WpError("encode", String(e && e.message || e)));
          }
        };
      });
      out = new Blob(chunks, {
        type: "video/webm"
      });
    } finally {
      teardown();
    }

    if (!out || out.size < 4096) throw new WpError("encode", "empty output");
    if (out.size > blob.size * 0.9) throw new WpError("notsmaller");
    await verifyOptimized(out, meta, w, h);
    if (opts.onProgress) opts.onProgress(100);
    return {
      blob: out,
      width: w,
      height: h,
      duration: meta.duration,
      mime: "video/webm"
    };
  }

  // The recorded file must behave: right size, right length, and able to jump back to 0 (looping).
  function verifyOptimized(out, meta, w, h) {
    return withVideoElement(out, v => new Promise((resolve, reject) => {
      if (Math.abs(v.videoWidth - w) > 2 || Math.abs(v.videoHeight - h) > 2) {
        return reject(new WpError("verify", "size"));
      }
      const check = () => {
        const dur = v.duration,
          tolerance = Math.max(1.5, meta.duration * 0.15);
        if (!isFinite(dur) || Math.abs(dur - meta.duration) > tolerance) {
          return reject(new WpError("verify", "duration"));
        }
        const timer = setTimeout(() => reject(new WpError("verify", "seek")), 4000);
        v.onseeked = () => {
          if (v.currentTime > 0.5) return; // a late "seeked" from the jump-to-end below — not the one we want
          clearTimeout(timer);
          resolve(true);
        };
        v.currentTime = 0.001;
      };
      if (isFinite(v.duration) && v.duration > 0) return check();
      // MediaRecorder output carries no duration; seeking far past the end makes the engine work it out.
      const bail = setTimeout(() => reject(new WpError("verify", "no duration")), 8000);
      v.ondurationchange = () => {
        if (isFinite(v.duration) && v.duration > 0) {
          clearTimeout(bail);
          v.ondurationchange = null;
          check();
        }
      };
      v.currentTime = 1e101;
    }), 30000).then(() => true);
  }

  /* ------------------------------------------------------- cache (IndexedDB records) */

  const inflight = new Map(); // key → Promise<result>, so refresh() storms never double-download

  /**
   * Makes sure the video behind `url` is cached on this device.
   *   opts.interactive  (informational) the user just clicked — permission was already requested
   *   opts.onProgress   (pct|-1, received, total)
   *   opts.signal       AbortSignal
   * → { ok:true, kind:"video", key, record, fromCache } | { ok:true, kind:"image" } | { ok:false, reason }
   */
  async function ensureCached(url, opts) {
    opts = opts || {};
    const chk = checkUrl(url, {
      mode: "download"
    });
    if (!chk.ok) return {
      ok: false,
      reason: chk.reason
    };
    const key = await urlKey(chk.url);
    try {
      const hit = await self.WallpaperDB.getCustom(key);
      if (hit && hit.blob) return {
        ok: true,
        kind: "video",
        key,
        record: hit,
        fromCache: true
      };
    } catch (e) {
      console.warn("[NexSion] Wallpaper cache read failed:", e);
    }
    if (inflight.has(key)) return inflight.get(key);

    const job = (async () => {
      try {
        const got = await download(chk.url, opts);
        if (got.kind === "image") return {
          ok: true,
          kind: "image"
        };
        const meta = await probe(got.blob);
        const now = Date.now(),
          record = {
            blob: got.blob,
            mime: got.mime,
            size: got.blob.size,
            width: meta.width,
            height: meta.height,
            duration: meta.duration,
            optimized: false,
            optimizeTried: false,
            sourceUrl: chk.url,
            savedAt: now,
            lastUsed: now
          };
        await self.WallpaperDB.saveCustom(key, record);
        return {
          ok: true,
          kind: "video",
          key,
          record,
          fromCache: false
        };
      } catch (e) {
        const reason = e instanceof WpError ? e.reason : "network";
        if (!(e instanceof WpError)) console.warn("[NexSion] Wallpaper download failed:", e);
        return {
          ok: false,
          reason,
          detail: e && e.message
        };
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, job);
    return job;
  }

  async function storeOptimized(key, result) {
    const rec = await self.WallpaperDB.getCustom(key);
    if (!rec) return null;
    Object.assign(rec, {
      blob: result.blob,
      mime: result.mime,
      size: result.blob.size,
      width: result.width,
      height: result.height,
      duration: result.duration,
      optimized: true,
      optimizeTried: true,
      lastUsed: Date.now()
    });
    await self.WallpaperDB.saveCustom(key, rec);
    return rec;
  }

  // Remember that optimizing didn't help/work so the app never loops on it.
  async function markOptimizeTried(key, why) {
    try {
      const rec = await self.WallpaperDB.getCustom(key);
      if (rec) {
        rec.optimizeTried = true;
        rec.optimizeNote = String(why || "").slice(0, 80);
        await self.WallpaperDB.saveCustom(key, rec);
      }
    } catch {}
  }

  /* ------------------------------------------------------------------ boot cache */

  const POSTER_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;

  function bootCacheGet() {
    try {
      const b = JSON.parse(localStorage.getItem(BOOT_KEY) || "{}");
      return b && typeof b === "object" ? b : {};
    } catch {
      return {};
    }
  }

  function bootCacheSet(patch) {
    try {
      const next = Object.assign(bootCacheGet(), patch);
      Object.keys(next).forEach(k => next[k] == null && delete next[k]);
      localStorage.setItem(BOOT_KEY, JSON.stringify(next));
    } catch {} // quota or storage disabled → just no instant paint next time
  }

  function bootCacheClear() {
    try {
      localStorage.removeItem(BOOT_KEY);
    } catch {}
  }

  // A small JPEG of the current frame (only works for same-origin blob videos — a streamed
  // cross-origin video taints the canvas, which is simply skipped).
  function capturePoster(video) {
    try {
      if (!video || !video.videoWidth) return null;
      const scale = Math.min(1, 640 / video.videoWidth),
        c = document.createElement("canvas");
      c.width = Math.max(2, Math.round(video.videoWidth * scale));
      c.height = Math.max(2, Math.round(video.videoHeight * scale));
      c.getContext("2d").drawImage(video, 0, 0, c.width, c.height);
      const data = c.toDataURL("image/jpeg", 0.6);
      return POSTER_RE.test(data) && data.length < 220000 ? data : null;
    } catch {
      return null;
    }
  }

  const api = {
    WpError,
    friendly,
    checkUrl,
    looksLikeImageUrl,
    urlKey,
    hasAccess,
    requestAccess,
    sniffVideo,
    download,
    probe,
    isHeavy,
    looksLaggy,
    canOptimize,
    optimize,
    ensureCached,
    storeOptimized,
    markOptimizeTried,
    bootCacheGet,
    bootCacheSet,
    bootCacheClear,
    capturePoster,
    // exposed for the unit tests only
    _internals: {
      isPrivateHost,
      targetSize,
      POSTER_RE
    }
  };
  self.WallpaperManager = api;
})();
