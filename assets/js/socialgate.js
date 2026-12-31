// Social steps before the sponsor (28 Dec 2026).
//
// "Make it so the person has to join the Discord, subscribe, and like a video
// before it goes to Linkvertise or LootLabs." Before every unlock's first
// LootLabs / Linkvertise step (a script, an executor, Get Key), a screen asks
// for four things:
//
//   1. Join our Discord          → the invite (DISCORD_INVITE), new tab
//   2. Subscribe on YouTube      → the channel, with the subscribe prompt, new tab
//   3. Like this video           → the newest upload (or a pinned one), new tab
//   4. Watch it here             → the same video, embedded on this page; it
//                                  counts 30 seconds of PLAYING time — paused,
//                                  buffering, ended or the tab hidden, the timer
//                                  stops ("they have to watch it for 30 secs; if
//                                  they pause it, the timer pauses").
//
// A new-tab task counts once its tab was opened, 15 seconds have passed and the
// visitor is back here ("the wait time should be 15 secs per task").
//
// One task at a time ("it can't do two tasks at a time — it automatically
// cancels the one with the lowest time"): starting a task while another is
// still running resets the one that was already running (the one with the
// least time left) and says so.
//
// Remembered per browser (Jan 2027, "make this percentage go up": 44% of the
// people who saw the steps finished them, because every unlock asked all four
// again). A finished step is saved the moment it's done, so it isn't asked
// again: Join Discord and Subscribe for 60 days (per invite and channel), Like
// and Watch per video — a new upload asks for those two again. Only the steps
// still left are shown; with none left, the unlock goes straight on.
//
// YouTube and Discord don't tell a website who subscribed, liked or joined, so
// tasks 1–3 ask; they can't check. Task 4 is measured from the player itself.
// The links come from /api/config (social), set in /admin → Unlock tasks.
//
// Used from the app (unlockflow.js) and from the standalone /getkey page, so it
// carries its own styles (CSSOM, allowed by both pages' CSP) and needs nothing
// else from the app. The player talks to this page through YouTube's embed
// postMessage protocol, so no YouTube script runs in the page itself — only the
// iframe (frame-src lists www.youtube.com).
import { hasPass, track } from "./track.js";

// Time away on a new-tab task before it counts (tests shorten it).
const WAIT_MS = (typeof window !== "undefined" && Number(window.__lucritSocialWait)) || 15000;
// Seconds of actual playing the watch task needs (tests shorten it).
const WATCH_MS = (typeof window !== "undefined" && Number(window.__lucritWatchMs)) || 30000;
const FALLBACK_DISCORD = "https://discord.gg/u5mCFs3T4W";
const EMBED_BASE = () => (typeof window !== "undefined" && window.__lucritYtEmbedBase) || "https://www.youtube.com/embed/";

const MEMO_KEY = "lucrit:steps";
const MEMO_MS = 60 * 86400 * 1000;
const memoKey = (t) => (t.kind === "watch" ? "watch:" + t.vid : `${t.id}:${t.href}`);
function memoRead() {
  try { const m = JSON.parse(localStorage.getItem(MEMO_KEY) || "{}"); return m && typeof m === "object" ? m : {}; } catch { return {}; }
}
/** True when this browser already did this step (and it hasn't run out). */
function remembered(t) {
  const at = memoRead()[memoKey(t)];
  return typeof at === "number" && Date.now() - at < MEMO_MS;
}
function remember(t) {
  try {
    const m = memoRead(), now = Date.now();
    m[memoKey(t)] = now;
    for (const k of Object.keys(m)) if (!(typeof m[k] === "number" && now - m[k] < MEMO_MS)) delete m[k];
    localStorage.setItem(MEMO_KEY, JSON.stringify(m));
  } catch { /* private mode: they just get asked again */ }
}
/** The steps this browser still has to do. */
const pending = (c) => tasksFrom(c).filter((t) => !remembered(t));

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

/** The 11-character id from a watch?v= / youtu.be / shorts link, or "". */
export function videoId(url) {
  const s = String(url || "");
  const m = s.match(/[?&]v=([\w-]{6,})/) || s.match(/youtu\.be\/([\w-]{6,})/) || s.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/);
  return m ? m[1] : "";
}

function tasksFrom(c) {
  if (!c || c.on === false) return [];
  const t = [];
  if (c.discord) t.push({ id: "discord", kind: "tab", theme: "discord", icon: "chat", title: "Join our Discord", sub: "Daily scripts, keys and updates", href: c.discord, cta: "Join Discord" });
  if (c.youtubeChannel) {
    const sub = c.youtubeChannel + (c.youtubeChannel.includes("?") ? "&" : "?") + "sub_confirmation=1";
    t.push({ id: "subscribe", kind: "tab", theme: "yt", icon: "bell", title: "Subscribe on YouTube", sub: "Hit Subscribe on the channel", href: sub, cta: "Subscribe" });
  }
  // The newest upload (or the pinned video); if that couldn't be looked up,
  // the channel's videos page, so the Like step never disappears.
  const video = c.youtubeVideo || (c.youtubeChannel ? c.youtubeChannel.replace(/\/+$/, "") + "/videos" : "");
  if (video) t.push({ id: "like", kind: "tab", theme: "yt", icon: "thumb", title: c.youtubeVideo ? "Like this video" : "Like our newest video", sub: "Open it and tap the like button", href: video, cta: "Like video" });
  const vid = videoId(c.youtubeVideo);
  if (vid) t.push({ id: "watch", kind: "watch", theme: "yt", icon: "play", title: "Watch our latest video", sub: `Watch ${Math.round(WATCH_MS / 1000)} seconds here — pausing pauses the timer`, vid, cta: "Watch here" });
  return t;
}

/** True when there is something to ask. Sync once loaded. */
export function socialNeeded() {
  return cfg ? tasksFrom(cfg).length > 0 : true;
}

// Row colours (28 Dec: "make the Discord one purple, all the YouTube ones
// red"). The icons are simple generic glyphs drawn here (chat bubble, bell,
// thumbs up, play), not the companies' logos.
const THEMES = {
  discord: { main: "#5865F2", tint: "rgba(88,101,242,.16)", line: "rgba(88,101,242,.45)" },
  yt: { main: "#E5252A", tint: "rgba(229,37,42,.14)", line: "rgba(229,37,42,.42)" },
};
const ICONS = {
  chat: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff" aria-hidden="true"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 4v-4H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm4 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm4 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm4 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"/></svg>',
  bell: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff" aria-hidden="true"><path d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2z"/></svg>',
  thumb: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff" aria-hidden="true"><path d="M2 10h4v11H2zM8 21h9.2a2 2 0 0 0 1.96-1.6l1.6-8A2 2 0 0 0 18.8 9H14l.9-4.3a1.7 1.7 0 0 0-3-1.4L8 9v12z"/></svg>',
  play: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="none" stroke="#fff" stroke-width="2"/><path d="M10 8l6 4-6 4z" fill="#fff"/></svg>',
};
const rowCss = (t) => S.row + (THEMES[t.theme] ? `;background:${THEMES[t.theme].tint};border-color:${THEMES[t.theme].line}` : "");
const btnCss = (t) => S.btn + (THEMES[t.theme] ? `;background:${THEMES[t.theme].main}` : "");
const waitCss = (t) => S.btn + `;background:${THEMES[t.theme] ? THEMES[t.theme].tint : "rgba(61,155,255,.35)"};border:1px solid ${THEMES[t.theme] ? THEMES[t.theme].line : "transparent"};cursor:default`;
function iconEl(t) {
  const n = document.createElement("div");
  n.style.cssText = S.icon + (THEMES[t.theme] ? `;background:${THEMES[t.theme].main}` : "");
  n.innerHTML = ICONS[t.icon] || "";
  n.dataset.icon = t.icon;
  return n;
}

const S = {
  scrim: "position:fixed;inset:0;z-index:2147482000;display:grid;place-items:center;padding:16px;" +
    "background:rgba(3,5,10,.88);font:500 15px/1.45 Inter,system-ui,sans-serif;color:#eef3fb",
  card: "width:min(460px,100%);max-height:calc(100vh - 32px);overflow:auto;background:#0b1020;" +
    "border:1px solid rgba(120,160,230,.22);border-radius:18px;padding:22px 20px 18px;box-shadow:0 20px 60px rgba(0,0,0,.5)",
  kicker: "margin:0 0 4px;font-size:.72rem;letter-spacing:.16em;text-transform:uppercase;color:#48e5ff",
  h: "margin:0 0 6px;font-size:1.3rem;font-weight:800;line-height:1.2",
  p: "margin:0 0 14px;color:rgba(238,243,251,.7);font-size:.9rem",
  note: "margin:0 0 12px;padding:9px 12px;border-radius:10px;background:rgba(255,201,77,.12);color:#ffd977;font-size:.84rem;font-weight:600",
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
  watchBox: "margin:-4px 0 10px;padding:0 0 10px",
  frameWrap: "position:relative;width:100%;aspect-ratio:16/9;border-radius:12px;overflow:hidden;background:#000",
  frame: "position:absolute;inset:0;width:100%;height:100%;border:0",
  barOuter: "margin:8px 0 4px;height:8px;border-radius:999px;background:rgba(255,255,255,.1);overflow:hidden",
  barInner: "height:100%;width:0;background:#E5252A;transition:width .4s linear",
  watchNote: "margin:0;font-size:.8rem;color:rgba(238,243,251,.7)",
  go: "display:block;width:100%;margin:8px 0 0;border:0;border-radius:999px;padding:13px 16px;" +
    "font:800 .95rem Inter,system-ui,sans-serif;color:#05060a;background:#ffc94d;cursor:pointer",
  goOff: "opacity:.45;cursor:not-allowed",
  close: "display:block;margin:12px auto 0;background:none;border:0;color:rgba(238,243,251,.55);font:600 .8rem Inter,system-ui,sans-serif;cursor:pointer",
};

const el = (tag, css, text) => { const n = document.createElement(tag); if (css) n.style.cssText = css; if (text != null) n.textContent = text; return n; };

/**
 * Shows the tasks, then calls onContinue() from inside the Continue press (a
 * real click, so the caller can open the sponsor tab from it). With nothing to
 * ask, onContinue runs at once, still inside the caller's click.
 *
 *   socialGate({ sponsor: "LootLabs", onContinue: () => go() })
 */
export function socialGate({ sponsor = "the sponsor", onContinue, onCancel } = {}) {
  // Lucrit Pass (Dec 2026): paid to skip every step.
  if (hasPass()) { onContinue?.(); return; }
  if (typeof navigator !== "undefined" && navigator.webdriver) {
    try { if (localStorage.getItem("lucrit:socialtest") !== "1") { onContinue?.(); return; } } catch { onContinue?.(); return; }
  }
  if (cfg && !pending(cfg).length) { onContinue?.(); return; }

  const scrim = el("div", S.scrim);
  scrim.setAttribute("role", "dialog");
  scrim.setAttribute("aria-modal", "true");
  scrim.dataset.socialgate = "";
  const card = el("div", S.card);
  scrim.appendChild(card);
  document.body.appendChild(scrim);

  // id → { opened, done } for new-tab tasks; the watch task keeps its own.
  const state = {};
  const watch = { started: false, done: false, ms: 0, playing: false, heard: false, last: 0 };
  let tasks = [];
  let timer = 0, hello = 0;
  let notice = "", skipped = 0;

  // The parts that are redrawn, and the player, which never is (redrawing it
  // would restart the video).
  const head = el("div"), noteEl = el("p", S.note), list = el("div"), goWrap = el("div");
  noteEl.hidden = true;
  let watchTask = null, watchRow = null, watchBtn = null, watchBox = null, bar = null, watchText = null, frame = null;

  const running = () => {
    for (const t of tasks) {
      if (t.kind === "tab" && state[t.id]?.opened && !state[t.id].done) return t;
      if (t.kind === "watch" && watch.started && !watch.done) return t;
    }
    return null;
  };
  const allDone = () => tasks.every((t) => (t.kind === "watch" ? watch.done : state[t.id]?.done));
  const doneCount = () => tasks.filter((t) => (t.kind === "watch" ? watch.done : state[t.id]?.done)).length;

  const tell = (cmd) => {
    try { frame?.contentWindow?.postMessage(JSON.stringify({ event: "command", func: cmd, args: [] }), "*"); } catch { /* not loaded */ }
  };

  /** Starting `next` while another task runs resets the running one. */
  function oneAtATime(next) {
    const r = running();
    if (!r || r.id === next.id) return;
    if (r.kind === "watch") {
      watch.started = false; watch.ms = 0; watch.playing = false;
      tell("pauseVideo");
    } else delete state[r.id];
    notice = `One step at a time — “${r.title}” was reset. Finish one before starting the next.`;
  }

  function cleanup() {
    clearInterval(timer); clearInterval(hello);
    document.removeEventListener("visibilitychange", tick);
    window.removeEventListener("message", onMessage);
    scrim.remove();
  }

  function paint() {
    const n = doneCount();
    head.innerHTML = "";
    head.append(
      el("p", S.kicker, `Before ${sponsor} · ${n}/${tasks.length} done`),
      el("h2", S.h, "Support us to unlock"),
      el("p", S.p, skipped
        ? `Only ${tasks.length} ${tasks.length === 1 ? "step" : "steps"} left: you did the others last time. Then continue to ${sponsor}.`
        : `Do these ${tasks.length} quick steps, one at a time, then continue to ${sponsor}.`),
    );
    noteEl.textContent = notice;
    noteEl.hidden = !notice;

    list.innerHTML = "";
    for (const t of tasks) {
      if (t.kind !== "tab") continue;
      const st = state[t.id] || {};
      const row = el("div", rowCss(t));
      row.dataset.task = t.id;
      row.append(iconEl(t));
      const text = el("div", S.text);
      text.append(el("p", S.t, t.title), el("p", S.s, t.sub));
      row.append(text);
      const b = el("button", btnCss(t));
      b.type = "button";
      b.dataset.socialtask = t.id;
      if (st.done) { b.style.cssText = S.btn + ";" + S.btnDone; b.textContent = "Done ✓"; }
      else if (st.opened) {
        const left = Math.max(0, Math.ceil((st.opened + WAIT_MS - Date.now()) / 1000));
        b.style.cssText = waitCss(t);
        b.textContent = left ? `Checking… ${left}s` : "Come back ✓";
      } else b.textContent = t.cta;
      row.append(b);
      list.append(row);
    }

    if (watchRow) {
      const left = Math.max(0, Math.ceil((WATCH_MS - watch.ms) / 1000));
      if (watch.done) { watchBtn.style.cssText = S.btn + ";" + S.btnDone; watchBtn.textContent = "Done ✓"; }
      else if (watch.started) { watchBtn.style.cssText = waitCss(watchTask); watchBtn.textContent = `${left}s left`; }
      else { watchBtn.style.cssText = btnCss(watchTask); watchBtn.textContent = "Watch here"; }
      watchBox.hidden = !watch.started && !watch.done;
      bar.style.width = `${Math.min(100, (watch.ms / WATCH_MS) * 100)}%`;
      watchText.textContent = watch.done ? "Watched ✓"
        : watch.playing && !document.hidden ? `Watching… ${left}s to go`
        : watch.ms > 0 ? `Paused — ${left}s to go. Press play to keep going.`
        : `Press play — ${left}s to go.`;
    }

    goWrap.innerHTML = "";
    const all = allDone();
    const go = el("button", S.go + (all ? "" : ";" + S.goOff), all ? `Continue to ${sponsor} →` : `Finish the steps above (${n}/${tasks.length})`);
    go.type = "button";
    go.dataset.socialgo = "";
    go.disabled = !all;
    const x = el("button", S.close, "Cancel");
    x.type = "button";
    x.dataset.socialcancel = "";
    const pass = el("a", "display:block;margin-top:12px;text-align:center;color:#ffd84d;font-size:14px;font-weight:600;text-decoration:none", "Skip every step and every ad: Lucrit Pass, $1.99/month →");
    pass.href = "/pass"; pass.target = "_blank"; pass.rel = "noopener";
    goWrap.append(go, x, pass);
  }

  function buildWatch(t) {
    watchTask = t;
    watchRow = el("div", rowCss(t));
    watchRow.dataset.task = t.id;
    watchRow.append(iconEl(t));
    const text = el("div", S.text);
    text.append(el("p", S.t, t.title), el("p", S.s, t.sub));
    watchRow.append(text);
    watchBtn = el("button", btnCss(t), t.cta);
    watchBtn.type = "button";
    watchBtn.dataset.socialtask = t.id;
    watchRow.append(watchBtn);

    watchBox = el("div", S.watchBox);
    watchBox.dataset.watchbox = "";
    watchBox.hidden = true;
    const wrap = el("div", S.frameWrap);
    frame = el("iframe", S.frame);
    frame.dataset.watchframe = "";
    frame.title = "Our latest video";
    frame.allow = "autoplay; encrypted-media; picture-in-picture";
    frame.setAttribute("allowfullscreen", "");
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    const u = new URL(EMBED_BASE() + encodeURIComponent(t.vid), location.href);
    u.searchParams.set("enablejsapi", "1");
    u.searchParams.set("playsinline", "1");
    u.searchParams.set("rel", "0");
    u.searchParams.set("origin", location.origin);
    frame.dataset.src = u.href;           // loaded on first Watch press
    wrap.append(frame);
    const outer = el("div", S.barOuter);
    bar = el("div", S.barInner);
    bar.dataset.watchbar = "";
    outer.append(bar);
    watchText = el("p", S.watchNote);
    watchText.dataset.watchtext = "";
    watchBox.append(wrap, outer, watchText);
  }

  // YouTube's embed protocol: say "listening", then the player reports its
  // state (1 = playing, 2 = paused, 0 = ended, 3 = buffering, -1 = unstarted).
  function onMessage(e) {
    if (!frame || e.source !== frame.contentWindow) return;
    let d = e.data;
    if (typeof d === "string") { try { d = JSON.parse(d); } catch { return; } }
    if (!d || typeof d !== "object") return;
    watch.heard = true;
    let ps = null;
    if (d.event === "onStateChange") ps = Number(d.info);
    else if (d.event === "infoDelivery" && d.info && d.info.playerState != null) ps = Number(d.info.playerState);
    if (ps == null || Number.isNaN(ps)) return;
    const was = watch.playing;
    watch.playing = ps === 1;
    if (watch.playing && !was) {
      // Pressing play on the video is starting this task.
      if (!watch.started && !watch.done) { const t = tasks.find((x) => x.kind === "watch"); if (t) oneAtATime(t); watch.started = true; }
      watch.last = Date.now();
    }
    paint();
  }

  function startWatch(t) {
    if (watch.done) return;
    oneAtATime(t);
    watch.started = true;
    if (!frame.src) {
      frame.src = frame.dataset.src;
      const say = () => {
        if (watch.heard) { clearInterval(hello); return; }
        try {
          frame.contentWindow?.postMessage(JSON.stringify({ event: "listening", id: "lucrit", channel: "widget" }), "*");
          frame.contentWindow?.postMessage(JSON.stringify({ event: "command", func: "addEventListener", args: ["onStateChange"], id: "lucrit", channel: "widget" }), "*");
        } catch { /* not ready */ }
      };
      frame.addEventListener("load", say);
      hello = setInterval(say, 700);
    }
    paint();
    try { watchBox.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch { /* old browser */ }
  }

  function tick() {
    const now = Date.now();
    let changed = false;
    for (const t of tasks) {
      if (t.kind !== "tab") continue;
      const st = state[t.id];
      if (st && !st.done && st.opened && now - st.opened >= WAIT_MS && !document.hidden) { st.done = true; remember(t); changed = true; }
    }
    if (watch.started && !watch.done && watch.playing && !document.hidden) {
      watch.ms += Math.min(1000, Math.max(0, now - (watch.last || now)));
      if (watch.ms >= WATCH_MS) { watch.ms = WATCH_MS; watch.done = true; if (watchTask) remember(watchTask); tell("pauseVideo"); }
      changed = true;
    }
    watch.last = now;
    if (changed || running()) paint();
  }

  card.addEventListener("click", (e) => {
    const taskBtn = e.target.closest("[data-socialtask]");
    if (taskBtn) {
      const t = tasks.find((x) => x.id === taskBtn.dataset.socialtask);
      if (!t) return;
      if (t.kind === "watch") { startWatch(t); return; }
      if (state[t.id]?.done || state[t.id]?.opened) return;
      try { const w = window.open(t.href, "_blank", "noopener"); if (w) w.opener = null; } catch { /* blocked: still counts after the wait */ }
      oneAtATime(t);
      state[t.id] = { opened: Date.now(), done: false };
      paint();
      return;
    }
    if (e.target.closest("[data-socialgo]")) {
      if (!allDone()) return;
      if (tasks.length) track("steps_done");
      cleanup();
      onContinue?.();          // still inside this click
      return;
    }
    if (e.target.closest("[data-socialcancel]")) { cleanup(); onCancel?.(); }
  });

  card.textContent = "Loading…";
  loadSocial().then((c) => {
    const all = tasksFrom(c);
    tasks = all.filter((t) => !remembered(t));
    skipped = all.length - tasks.length;
    card.innerHTML = "";
    if (tasks.length) track("steps_open");
    if (!tasks.length) {
      // Nothing to ask after all. This is no longer the original click, so
      // offer a single Continue press rather than jumping (the sponsor tab
      // must open from a click).
      const go = el("button", S.go, `Continue to ${sponsor} →`);
      go.type = "button"; go.dataset.socialgo = "";
      card.append(go);
      return;
    }
    const w = tasks.find((t) => t.kind === "watch");
    if (w) buildWatch(w);
    card.append(head, noteEl, list);
    if (watchRow) card.append(watchRow, watchBox);
    card.append(goWrap);
    window.addEventListener("message", onMessage);
    paint();
    timer = setInterval(tick, 500);
    document.addEventListener("visibilitychange", tick);
  });
}
