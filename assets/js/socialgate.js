// Social steps before the sponsor (28 Dec 2026).
//
// "Make it so the person has to join the Discord, subscribe, and like a video
// before it goes to Linkvertise or LootLabs." Before every unlock's first
// LootLabs / Linkvertise step (a script, an executor, Get Key), a screen asks
// for three things, each a button that opens the link in a new tab:
//
//   1. Join our Discord          → the invite (DISCORD_INVITE)
//   2. Subscribe on YouTube      → the channel, with the subscribe prompt
//   3. Like this video           → the video
//
// A task counts as done once its tab was opened and the visitor has been away
// for 15 seconds and come back ("the wait time should be 15 secs per task"). YouTube and Discord don't tell a website
// who subscribed, liked or joined, so this asks; it can't check. The links
// come from /api/config (social), set in /admin → Unlock tasks. A task without
// a link is left out, and with none at all the screen is skipped.
//
// Used from the app (unlockflow.js) and from the standalone /getkey page, so it
// carries its own styles (CSSOM, allowed by both pages' CSP) and needs nothing
// else from the app.

// Time away on a task before it counts (tests shorten it).
const WAIT_MS = (typeof window !== "undefined" && Number(window.__lucritSocialWait)) || 15000;
const FALLBACK_DISCORD = "https://discord.gg/u5mCFs3T4W";

let cfg = null, asking = null;
/** The links, fetched once per page. Call early so the first press needn't wait. */
export function loadSocial() {
  if (cfg) return Promise.resolve(cfg);
  if (!asking) {
    asking = fetch("/api/config", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => (cfg = (j && j.data && j.data.social) || { discord: FALLBACK_DISCORD, on: true }))
      .catch(() => (cfg = { discord: FALLBACK_DISCORD, on: true }));
  }
  return asking;
}

function tasksFrom(c) {
  if (!c || c.on === false) return [];
  const t = [];
  if (c.discord) t.push({ id: "discord", icon: "💬", title: "Join our Discord", sub: "Daily scripts, keys and updates", href: c.discord, cta: "Join Discord" });
  if (c.youtubeChannel) {
    const sub = c.youtubeChannel + (c.youtubeChannel.includes("?") ? "&" : "?") + "sub_confirmation=1";
    t.push({ id: "subscribe", icon: "🔔", title: "Subscribe on YouTube", sub: "Hit Subscribe on the channel", href: sub, cta: "Subscribe" });
  }
  // The newest upload (or the pinned video); if that couldn't be looked up,
  // the channel's videos page, so the Like step never disappears.
  const video = c.youtubeVideo || (c.youtubeChannel ? c.youtubeChannel.replace(/\/+$/, "") + "/videos" : "");
  if (video) t.push({ id: "like", icon: "👍", title: c.youtubeVideo ? "Like this video" : "Like our newest video", sub: "Open it and tap the like button", href: video, cta: "Like video" });
  return t;
}

/** True when there is nothing to ask (no links, or switched off). Sync once loaded. */
export function socialNeeded() {
  return cfg ? tasksFrom(cfg).length > 0 : true;
}

const S = {
  scrim: "position:fixed;inset:0;z-index:2147482000;display:grid;place-items:center;padding:16px;" +
    "background:rgba(3,5,10,.88);font:500 15px/1.45 Inter,system-ui,sans-serif;color:#eef3fb",
  card: "width:min(440px,100%);max-height:calc(100vh - 32px);overflow:auto;background:#0b1020;" +
    "border:1px solid rgba(120,160,230,.22);border-radius:18px;padding:22px 20px 18px;box-shadow:0 20px 60px rgba(0,0,0,.5)",
  kicker: "margin:0 0 4px;font-size:.72rem;letter-spacing:.16em;text-transform:uppercase;color:#48e5ff",
  h: "margin:0 0 6px;font-size:1.3rem;font-weight:800;line-height:1.2",
  p: "margin:0 0 16px;color:rgba(238,243,251,.7);font-size:.9rem",
  row: "display:flex;align-items:center;gap:12px;padding:12px;margin:0 0 10px;border-radius:14px;" +
    "background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)",
  icon: "flex:none;width:38px;height:38px;border-radius:10px;display:grid;place-items:center;font-size:1.2rem;background:rgba(61,155,255,.14)",
  text: "flex:1;min-width:0",
  t: "margin:0;font-weight:700",
  s: "margin:0;font-size:.8rem;color:rgba(238,243,251,.6)",
  btn: "flex:none;border:0;border-radius:999px;padding:9px 14px;font:700 .82rem Inter,system-ui,sans-serif;cursor:pointer;" +
    "color:#fff;background:#3d9bff;min-width:96px",
  btnWait: "background:rgba(61,155,255,.35);cursor:default",
  btnDone: "background:#1fbf75",
  go: "display:block;width:100%;margin:8px 0 0;border:0;border-radius:999px;padding:13px 16px;" +
    "font:800 .95rem Inter,system-ui,sans-serif;color:#05060a;background:#ffc94d;cursor:pointer",
  goOff: "opacity:.45;cursor:not-allowed",
  close: "display:block;margin:12px auto 0;background:none;border:0;color:rgba(238,243,251,.55);font:600 .8rem Inter,system-ui,sans-serif;cursor:pointer",
};

/**
 * Shows the tasks, then calls onContinue() from inside the Continue press (a
 * real click, so the caller can open the sponsor tab from it). With nothing to
 * ask, onContinue runs at once, still inside the caller's click.
 *
 *   socialGate({ sponsor: "LootLabs", onContinue: () => go() })
 */
export function socialGate({ sponsor = "the sponsor", onContinue, onCancel } = {}) {
  if (typeof navigator !== "undefined" && navigator.webdriver) {
    try { if (localStorage.getItem("lucrit:socialtest") !== "1") { onContinue?.(); return; } } catch { onContinue?.(); return; }
  }
  if (cfg && !tasksFrom(cfg).length) { onContinue?.(); return; }

  const scrim = document.createElement("div");
  scrim.style.cssText = S.scrim;
  scrim.setAttribute("role", "dialog");
  scrim.setAttribute("aria-modal", "true");
  scrim.dataset.socialgate = "";
  const card = document.createElement("div");
  card.style.cssText = S.card;
  scrim.appendChild(card);
  document.body.appendChild(scrim);

  const state = {};          // id → { opened: ms, done: bool }
  let tasks = [];
  let timer = 0;

  const close = () => { clearInterval(timer); document.removeEventListener("visibilitychange", tick); scrim.remove(); };

  function paint() {
    const done = tasks.filter((t) => state[t.id]?.done).length;
    const all = done === tasks.length;
    card.innerHTML = "";
    const add = (tag, css, text) => { const n = document.createElement(tag); n.style.cssText = css; if (text != null) n.textContent = text; return n; };
    card.append(
      add("p", S.kicker, `Before ${sponsor} · ${done}/${tasks.length} done`),
      add("h2", S.h, "Support us to unlock"),
      add("p", S.p, `Do these ${tasks.length === 1 ? "one quick step" : tasks.length + " quick steps"}, then continue to ${sponsor}. Each one opens in a new tab — come back here after.`),
    );
    for (const t of tasks) {
      const st = state[t.id] || {};
      const row = add("div", S.row);
      row.dataset.task = t.id;
      row.append(add("div", S.icon, t.icon));
      const text = add("div", S.text);
      text.append(add("p", S.t, t.title), add("p", S.s, t.sub));
      row.append(text);
      const b = add("button", S.btn);
      b.type = "button";
      b.dataset.socialtask = t.id;
      if (st.done) { b.style.cssText = S.btn + ";" + S.btnDone; b.textContent = "Done ✓"; }
      else if (st.opened) {
        const left = Math.max(0, Math.ceil((st.opened + WAIT_MS - Date.now()) / 1000));
        b.style.cssText = S.btn + ";" + S.btnWait;
        b.textContent = left ? `Checking… ${left}s` : "Come back ✓";
      } else b.textContent = t.cta;
      row.append(b);
      card.append(row);
    }
    const go = add("button", S.go + (all ? "" : ";" + S.goOff), all ? `Continue to ${sponsor} →` : `Finish the steps above (${done}/${tasks.length})`);
    go.type = "button";
    go.dataset.socialgo = "";
    go.disabled = !all;
    card.append(go);
    const x = add("button", S.close, "Cancel");
    x.type = "button";
    x.dataset.socialcancel = "";
    card.append(x);
  }

  function tick() {
    let changed = false;
    for (const t of tasks) {
      const st = state[t.id];
      if (st && !st.done && st.opened && Date.now() - st.opened >= WAIT_MS && !document.hidden) { st.done = true; changed = true; }
    }
    // Repaint for the countdown too, but only while something is pending.
    if (changed || tasks.some((t) => state[t.id]?.opened && !state[t.id].done)) paint();
  }

  card.addEventListener("click", (e) => {
    const taskBtn = e.target.closest("[data-socialtask]");
    if (taskBtn) {
      const t = tasks.find((x) => x.id === taskBtn.dataset.socialtask);
      if (!t || state[t.id]?.done) return;
      try { const w = window.open(t.href, "_blank", "noopener"); if (w) w.opener = null; } catch { /* blocked: still counts after the wait */ }
      state[t.id] = { opened: Date.now(), done: false };
      paint();
      return;
    }
    if (e.target.closest("[data-socialgo]")) {
      if (!tasks.every((t) => state[t.id]?.done)) return;
      close();
      onContinue?.();          // still inside this click
      return;
    }
    if (e.target.closest("[data-socialcancel]")) { close(); onCancel?.(); }
  });

  card.textContent = "Loading…";
  loadSocial().then((c) => {
    tasks = tasksFrom(c);
    if (!tasks.length) {
      // Nothing to ask after all. This is no longer the original click, so
      // offer a single Continue press rather than jumping (the sponsor tab
      // must open from a click).
      tasks = [];
      card.innerHTML = "";
      const go = document.createElement("button");
      go.type = "button"; go.dataset.socialgo = ""; go.style.cssText = S.go;
      go.textContent = `Continue to ${sponsor} →`;
      card.append(go);
      return;
    }
    paint();
    timer = setInterval(tick, 500);
    document.addEventListener("visibilitychange", tick);
  });
}
