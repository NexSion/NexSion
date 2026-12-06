/**
 * BootGate — the "getting everything ready" screen.
 *
 * Why it exists: right after installing, signing in, or opening NexSion on a new browser, the
 * boards, settings and wallpaper arrive from the cloud a moment AFTER the page first renders, so
 * people briefly saw a half-empty home page. On those cold starts the gate holds the page behind a
 * glass card until the real work is done. Every label is tied to something that actually
 * happens (session check, server pull, rendering boards, loading the wallpaper, applying your
 * theme) — nothing here is a pure animation. Steps that finish instantly are held for a short
 * minimum so they can be read instead of flickering past.
 *
 * Normal opens (warm cache) never show it. It can never trap you: every step has a timeout and the
 * whole gate has a ceiling after which the page opens and the rest finishes in the background.
 */
(function() {
  "use strict";

  const MIN_STEP_MS = 340, // a finished step stays on screen at least this long
    FINAL_HOLD_MS = 320, // "You're all set" before the fade-out
    FADE_MS = 420,
    DEFAULT_CEILING_MS = 12000;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const reduceMotion = () => {
    try {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  };

  let el = null,
    listEl = null,
    barEl = null,
    labelEl = null,
    titleEl = null,
    subEl = null,
    steps = [], // [{ id, label, state: "pending"|"active"|"done"|"slow", startedAt }]
    active = false,
    closed = false,
    ceilingTimer = null,
    startedAt = 0;

  function mount() {
    el = document.getElementById("bootGate");
    if (!el) return false;
    listEl = el.querySelector(".boot-steps");
    barEl = el.querySelector(".boot-bar-fill");
    labelEl = el.querySelector(".boot-now");
    titleEl = el.querySelector(".boot-title");
    subEl = el.querySelector(".boot-sub");
    return !!(listEl && barEl && labelEl);
  }

  function paint() {
    if (!el || closed) return;
    const done = steps.filter(s => s.state === "done" || s.state === "slow").length,
      cur = steps.find(s => s.state === "active");
    barEl.style.width = Math.round((done + (cur ? 0.5 : 0)) / Math.max(1, steps.length) * 100) + "%";
    // between two steps nothing is "active" for a moment: keep the last label instead of flashing a filler
    labelEl.textContent = cur ? cur.label : (done === steps.length ? "You're all set" : labelEl.textContent || "Getting started");
    listEl.querySelectorAll("li").forEach((li, i) => {
      const s = steps[i];
      if (s) li.dataset.state = s.state;
    });
    el.setAttribute("aria-busy", cur ? "true" : "false");
  }

  /**
   * plan: [{ id, label }] in the order the work happens.
   * opts: { title, subtitle, ceilingMs }
   */
  function start(plan, opts) {
    opts = opts || {};
    if (active || !mount()) return false;
    active = true;
    closed = false;
    startedAt = Date.now();
    steps = plan.map(p => ({
      id: p.id,
      label: p.label,
      state: "pending",
      startedAt: 0
    }));
    listEl.textContent = "";
    steps.forEach(s => {
      const li = document.createElement("li");
      li.dataset.state = "pending";
      const dot = document.createElement("span");
      dot.className = "boot-dot";
      dot.setAttribute("aria-hidden", "true");
      const txt = document.createElement("span");
      txt.textContent = s.label;
      li.append(dot, txt);
      listEl.appendChild(li);
    });
    titleEl.textContent = opts.title || "Setting up your workspace";
    subEl.textContent = opts.subtitle || "Getting everything ready for you";
    el.classList.remove("hidden", "leaving");
    el.classList.toggle("reduce-motion", reduceMotion());
    // next frame so the fade-in transition actually runs
    requestAnimationFrame(() => el && el.classList.add("show"));
    clearTimeout(ceilingTimer);
    ceilingTimer = setTimeout(() => close(true), opts.ceilingMs || DEFAULT_CEILING_MS);
    paint();
    return true;
  }

  // Marks `id` as the step being worked on; everything before it is completed (and given its
  // minimum on-screen time). Safe to call when the gate isn't showing.
  async function mark(id) {
    if (!active || closed) return;
    const idx = steps.findIndex(s => s.id === id);
    if (idx < 0) return;
    for (let i = 0; i < idx; i++) await completeStep(steps[i]);
    const s = steps[idx];
    if (s.state === "pending") {
      s.state = "active";
      s.startedAt = Date.now();
    }
    paint();
  }

  async function completeStep(s, slow) {
    if (!s || s.state === "done" || s.state === "slow") return;
    if (s.state === "pending") { // skipped over — show it briefly as active so it isn't a silent jump
      s.state = "active";
      s.startedAt = Date.now();
      paint();
    }
    const wait = MIN_STEP_MS - (Date.now() - s.startedAt);
    if (wait > 0 && !closed) await sleep(wait);
    s.state = slow ? "slow" : "done";
    paint();
  }

  // Marks `id` finished (without moving on to a later step yet).
  async function done(id, slow) {
    if (!active || closed) return;
    await completeStep(steps.find(s => s.id === id), slow);
  }

  /**
   * Runs `work` as step `id`, with a timeout. Never throws for slow/failed network work — it
   * resolves { ok, value, timedOut, error } so the caller can keep going with what it has.
   * Pass { critical: true } to rethrow real errors (they belong to the startup error handling).
   */
  async function step(id, work, opts) {
    opts = opts || {};
    await mark(id);
    const pending = Promise.resolve().then(work);
    let timer = null,
      timedOut = false;
    const timeout = new Promise(res => {
      timer = setTimeout(() => {
        timedOut = true;
        res();
      }, opts.timeoutMs || 8000);
    });
    let value, error;
    try {
      value = await Promise.race([pending, timeout]);
    } catch (e) {
      error = e;
    }
    clearTimeout(timer);
    if (error && opts.critical) {
      await done(id, true);
      throw error;
    }
    await done(id, timedOut || !!error);
    return {
      ok: !timedOut && !error,
      value,
      timedOut,
      error,
      pending
    };
  }

  // Normal finish: complete everything, say "all set", fade out.
  async function finish() {
    if (!active || closed) return;
    for (const s of steps) await completeStep(s);
    if (el) {
      labelEl.textContent = "You're all set";
      barEl.style.width = "100%";
    }
    await sleep(FINAL_HOLD_MS);
    await close(false);
  }

  // Immediate close (errors, ceiling). Work still running keeps running — the page is just revealed.
  async function close(viaCeiling) {
    if (!active) return;
    clearTimeout(ceilingTimer);
    closed = true;
    active = false;
    if (!el) return;
    el.classList.add("leaving");
    el.classList.remove("show");
    el.setAttribute("aria-busy", "false");
    await sleep(reduceMotion() ? 0 : FADE_MS);
    el.classList.add("hidden");
    el.classList.remove("leaving");
    return viaCeiling;
  }

  const abort = () => close(false);

  self.BootGate = {
    start,
    mark,
    done,
    step,
    finish,
    abort,
    isActive: () => active,
    elapsed: () => (active ? Date.now() - startedAt : 0)
  };
})();
