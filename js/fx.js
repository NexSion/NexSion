/* NexSion — interaction effects for the "Aurora Glass" look (css/glass.css).
 *
 * Purely cosmetic and fully optional: nothing in the app depends on it, every
 * piece is wrapped so a failure disables only that piece, and everything
 * stands down in Performance Mode / prefers-reduced-motion.
 *
 *   · tilt + specular highlight that follows the cursor on boards, widgets
 *     and the sign-in card (CSS variables --nx/--ny/--mx/--my)
 *   · "magnetic" dock (icons swell near the cursor) + glass tooltips
 *   · a sliding active-page indicator, and a staggered 3D re-entrance of the
 *     boards when you switch pages
 *   · --on-accent: readable text colour for ANY accent colour you pick
 *   · adaptive quality: if the machine can't hold a smooth frame rate with live blur,
 *     the page drops to a flat "lite" look on its own (class .fx-lite, see glass.css)
 */
(function () {
  "use strict";

  const root = document.documentElement;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const appEl = () => document.getElementById("app");
  const lite = () => reduceMotion.matches || root.classList.contains("fx-lite") || !!appEl()?.classList.contains("performance-mode");
  const safely = (name, fn) => {
    try {
      fn();
    } catch (e) {
      console.warn(`[NexSion fx] ${name} disabled:`, e);
    }
  };

  /* ---------- pointer: tilt, spotlight, dock magnetism ---------- */
  safely("pointer effects", () => {
    let active = null; // element currently being tilted
    let frame = 0;
    let lastEvent = null;
    let dragging = false;

    const TILTABLE = ".board, .auth-gate-card";
    const SPOTLIGHT = ".widget-frame";

    const reset = el => {
      if (!el) return;
      el.classList.remove("fx-tilting");
      el.style.removeProperty("--nx");
      el.style.removeProperty("--ny");
    };

    const paint = () => {
      frame = 0;
      const e = lastEvent;
      if (!e) return;
      magnetizeDock(e);

      if (lite() || dragging || e.buttons) {
        if (active) reset(active), (active = null);
        return;
      }
      const target = e.target instanceof Element ? e.target.closest(`${TILTABLE}, ${SPOTLIGHT}`) : null;
      // a menu that's open on top of a board shouldn't make the board wobble under it
      const overMenu = e.target instanceof Element && e.target.closest(".board-menu-dropdown, .page-pill-dropdown");
      if (target !== active) {
        reset(active);
        active = overMenu ? null : target;
      }
      if (!active) return;
      const r = active.getBoundingClientRect();
      const x = e.clientX - r.left,
        y = e.clientY - r.top;
      active.classList.add("fx-tilting");
      active.style.setProperty("--mx", x.toFixed(0) + "px");
      active.style.setProperty("--my", y.toFixed(0) + "px");
      if (active.matches(TILTABLE)) {
        active.style.setProperty("--nx", Math.max(-1, Math.min(1, (x / r.width) * 2 - 1)).toFixed(3));
        active.style.setProperty("--ny", Math.max(-1, Math.min(1, (y / r.height) * 2 - 1)).toFixed(3));
      }
    };

    document.addEventListener("pointermove", e => {
      if (e.pointerType === "touch") return;
      lastEvent = e;
      if (!frame) frame = requestAnimationFrame(paint);
    }, { passive: true });

    const calm = () => {
      reset(active);
      active = null;
      resetDock();
    };
    document.documentElement.addEventListener("pointerleave", calm);
    window.addEventListener("blur", calm);
    // native drag & drop of boards/links: no tilting while something is being dragged
    document.addEventListener("dragstart", () => { dragging = true; calm(); }, true);
    document.addEventListener("dragend", () => { dragging = false; }, true);
    document.addEventListener("drop", () => { dragging = false; }, true);
  });

  /* ---------- dock: macOS-style magnetism + tooltips ---------- */
  let dockButtons = [];
  const resetDock = () => dockButtons.forEach(b => b.style.removeProperty("--s"));
  function magnetizeDock(e) {
    if (!dockButtons.length) return;
    if (lite()) return resetDock();
    const dock = dockButtons[0].parentElement.getBoundingClientRect();
    // only react when the cursor is near the dock column
    if (e.clientX < dock.left - 70 || e.clientX > dock.right + 20 || e.clientY < dock.top - 30 || e.clientY > dock.bottom + 30) {
      return resetDock();
    }
    dockButtons.forEach(b => {
      const r = b.getBoundingClientRect();
      const d = Math.abs(e.clientY - (r.top + r.height / 2));
      const s = 1 + Math.max(0, 1 - d / 96) * 0.34;
      b.style.setProperty("--s", s.toFixed(3));
    });
  }
  safely("dock tooltips", () => {
    dockButtons = [...document.querySelectorAll(".dock > .dock-btn")];
    dockButtons.forEach(b => {
      const tip = b.getAttribute("title");
      if (tip) {
        b.setAttribute("data-tip", tip);
        b.removeAttribute("title"); // aria-label stays, so screen readers still get the name
      }
    });
  });

  /* ---------- sliding page indicator + page-switch animation ---------- */
  safely("page indicator", () => {
    const list = document.getElementById("pagesList");
    const row = document.getElementById("boardsRow");
    if (!list || !row) return;
    let indicator = null;
    let lastBox = null; // where the indicator was before the pills were re-rendered
    let lastActiveIndex = -1;
    let ready = false;

    const place = animate => {
      const pills = [...list.querySelectorAll(".pill")];
      const idx = pills.findIndex(p => p.classList.contains("active"));
      const active = pills[idx];
      if (!active) {
        indicator && (indicator.style.opacity = "0");
        return;
      }
      if (!indicator || !indicator.isConnected) {
        indicator = document.createElement("span");
        indicator.className = "pill-indicator";
        indicator.setAttribute("aria-hidden", "true");
        list.prepend(indicator);
        if (lastBox) {
          // start where the previous indicator was, then glide to the new pill (FLIP)
          indicator.style.transition = "none";
          indicator.style.width = lastBox.w + "px";
          indicator.style.height = lastBox.h + "px";
          indicator.style.transform = `translate(${lastBox.x}px, ${lastBox.y}px)`;
          void indicator.offsetWidth;
          indicator.style.transition = "";
        } else {
          indicator.style.transition = "none";
        }
      }
      const lr = list.getBoundingClientRect();
      const pr = active.getBoundingClientRect();
      const box = { x: pr.left - lr.left, y: pr.top - lr.top, w: pr.width, h: pr.height };
      indicator.style.opacity = "1";
      indicator.style.width = box.w + "px";
      indicator.style.height = box.h + "px";
      indicator.style.transform = `translate(${box.x}px, ${box.y}px)`;
      if (!lastBox) requestAnimationFrame(() => (indicator.style.transition = ""));
      lastBox = box;
      // NB: classList.add() on a class that is already there still queues a mutation record,
      // which would make this observer re-trigger itself forever.
      if (!list.classList.contains("fx-indicator")) list.classList.add("fx-indicator");

      if (ready && lastActiveIndex !== -1 && idx !== lastActiveIndex && animate && !lite()) replaySwitch();
      lastActiveIndex = idx;
    };

    const replaySwitch = () => {
      // (the per-board stagger delay is pure CSS — see .fx-switch in glass.css)
      requestAnimationFrame(() => {
        row.classList.remove("fx-switch");
        void row.offsetWidth;
        row.classList.add("fx-switch");
        clearTimeout(replaySwitch.timer);
        replaySwitch.timer = setTimeout(() => row.classList.remove("fx-switch"), 1300);
      });
    };

    let scheduled = 0;
    const schedule = () => {
      if (scheduled) return;
      scheduled = requestAnimationFrame(() => {
        scheduled = 0;
        safely("indicator placement", () => place(true));
      });
    };
    // pills are rebuilt on every refresh, so watch the container (children + active class)
    new MutationObserver(() => {
      if (indicator && !indicator.isConnected) {
        // remember the old geometry from the detached node's inline styles
        const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(indicator.style.transform || "");
        if (m) lastBox = { x: +m[1], y: +m[2], w: parseFloat(indicator.style.width) || 0, h: parseFloat(indicator.style.height) || 0 };
      }
      // Re-place synchronously (before the browser paints) so the highlight never blinks out for a
      // frame when the pills are rebuilt, then once more next frame for late layout changes.
      safely("indicator placement", () => place(true));
      schedule();
    }).observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    window.addEventListener("resize", schedule);
    document.fonts?.ready.then(() => { schedule(); });
    schedule();
    setTimeout(() => (ready = true), 1500); // the very first render shouldn't trigger the switch animation
  });

  /* ---------- adaptive quality ----------
   * Live blur behind a dozen glass panels is cheap on a decent GPU and painful on an old
   * iGPU / software rendering. Instead of guessing, measure: ~60 visible frames shortly
   * after load; below ~25 fps the page switches itself to the flat "lite" look.
   * Manual override (DevTools console):  localStorage.nexsion_fx_force = "full" | "lite"  */
  safely("adaptive quality", () => {
    const store = {
      get: k => { try { return localStorage.getItem(k); } catch { return null; } },
      set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
    };
    const force = store.get("nexsion_fx_force");
    if (force === "lite") return root.classList.add("fx-lite");
    if (force === "full") return;
    let hint = null;
    try { hint = JSON.parse(store.get("nexsion_fx_hint") || "null"); } catch { /* ignore */ }
    const hintFresh = hint && Date.now() - hint.t < 7 * 24 * 3600 * 1000;
    if (hintFresh && hint.v === "lite") {
      root.classList.add("fx-lite"); // slow last time: start flat, and stay flat for a week
      return;
    }
    const frames = [];
    let last = 0;
    const sample = ts => {
      if (document.visibilityState !== "visible") { last = 0; return requestAnimationFrame(sample); }
      if (last && ts - last < 1000) frames.push(ts - last);
      last = ts;
      if (frames.length < 60) return requestAnimationFrame(sample);
      frames.sort((a, b) => a - b);
      const median = frames[frames.length >> 1];
      const slow = median > 40;
      root.classList.toggle("fx-lite", slow);
      store.set("nexsion_fx_hint", JSON.stringify({ v: slow ? "lite" : "full", t: Date.now() }));
    };
    setTimeout(() => requestAnimationFrame(sample), 1500); // let startup + entrance animations finish first
  });

  /* ---------- readable text on any accent colour ---------- */
  safely("on-accent contrast", () => {
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
    document.body.appendChild(probe);
    const update = () => {
      const accent = getComputedStyle(root).getPropertyValue("--accent").trim() || "#3b9eff";
      probe.style.color = accent;
      const m = getComputedStyle(probe).color.match(/[\d.]+/g);
      if (!m || m.length < 3) return;
      const [r, g, b] = m.slice(0, 3).map(Number).map(v => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      // pick whichever of near-black / white has the better contrast
      const next = luminance > 0.36 ? "#06121f" : "#ffffff";
      if (root.style.getPropertyValue("--on-accent") !== next) root.style.setProperty("--on-accent", next);
    };
    update();
    let t = 0;
    new MutationObserver(() => {
      clearTimeout(t);
      t = setTimeout(update, 30);
    }).observe(root, { attributes: true, attributeFilter: ["style", "data-theme"] });
  });
})();
