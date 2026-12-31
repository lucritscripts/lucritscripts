// Entry point: capability detection, the render loop, and wiring.

import { World, BANDS } from "./engine/world.js";
import { startSimpleBackground } from "./engine/simplebg.js";
import { SmoothScroll } from "./engine/scroll.js";
import {
  createLibraryPanel, buildChapters, buildChrome, createChoreography,
  CHAPTERS, library, onLibraryChange, removeScript, refreshLibrary, cardMarkup,
  createScriptList, findScript, onScriptsMutated, scriptsMutated, queryScripts,
} from "./ui.js";
import { createGameLibrary, createGamePage } from "./browse.js";
import { onGamesChange } from "./games.js";
import {
  createAuth, createDashboard, createInfoPage, createScriptPage, toast,
} from "./pages.js";
import { createAssistant } from "./assistant.js";
import { createGenerator } from "./generator.js";
import { createMyScripts } from "./mine.js";
import { createAdminPage } from "./admin.js";
import { toggleSaved, getDraft, onVaultChange } from "./vault.js";
import { account } from "./account.js";
import { runBotCheck } from "./gate.js";
import { capturePendingUnlock, takePendingUnlock, deleteScript } from "./library-api.js";
import { createCreatorPage } from "./creator.js";
import { createExecutorsPage } from "./executors.js";
import { createPublishForm } from "./publish.js";
import { createUnlockFlowPage } from "./unlockflow.js";
import { scheduleAds, adsLoaded, adsAllowed } from "./ads.js";
import { mountBanner } from "./banners.js";
import { trackVisit } from "./track.js";
import { sponsorTap, sponsorPop } from "./adgate.js";
import { paintDiscord, readDiscordReturn, watchDiscord } from "./discord.js";
import {
  createRouter, pathForScript, pathForCreator, pathForDashboard, setTitle,
} from "./router.js";

/* ------------------------------------------------------- capabilities */

function detect() {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const coarse = window.matchMedia("(pointer: coarse)").matches;
  const narrow = window.innerWidth < 820;
  const cores = navigator.hardwareConcurrency || 4;
  const mem = navigator.deviceMemory || 4;

  let quality = "high";
  if (coarse || narrow) quality = "medium";
  if (cores <= 4 || mem <= 3) quality = quality === "high" ? "medium" : "low";
  if ((coarse || narrow) && (cores <= 4 || mem <= 3)) quality = "low";

  // Phones and tablets get the lightweight path: low-res 3D at 30fps and no
  // backdrop blur (see html[data-mobile] in app.css).
  const mobile = coarse || narrow;

  return { reducedMotion, coarse, narrow, quality, mobile };
}

const caps = detect();
document.documentElement.dataset.quality = caps.quality;
if (caps.mobile) document.documentElement.dataset.mobile = "";
if (caps.reducedMotion) document.documentElement.classList.add("reduced-motion");

/* ------------------------------------------------------------- 3D world */

const canvas = document.getElementById("scene");
let world = null;

// The 3D WebGL world is switched off (18 Oct 2026: "make the background more
// simple and use less frames, it's lagging too much"). A light 2D background
// takes its place — see engine/simplebg.js. The World class is kept so it can
// come back with `?world=3d`, but nobody gets it by default.
const want3d = new URLSearchParams(location.search).get("world") === "3d";
if (want3d) {
  try {
    world = new World(canvas, {
      quality: caps.quality, reducedMotion: caps.reducedMotion, mobile: caps.mobile,
    });
    if (!world.init()) world = null;
  } catch (err) {
    console.warn("[lucrit] 3D unavailable:", err);
    world = null;
  }
}

if (!world) {
  document.documentElement.classList.add("simple-bg");
  // Frosted glass (backdrop-filter) re-blurs the page behind every panel each
  // time the background moves — the other half of the lag on computers. The
  // simple background uses the same near-opaque fills phones already use.
  document.documentElement.dataset.lite = "";
  try {
    if (!startSimpleBackground(canvas, { mobile: caps.mobile, reducedMotion: caps.reducedMotion })) throw new Error("no 2d");
  } catch {
    document.documentElement.classList.add("no-webgl");
    canvas.setAttribute("hidden", "");
  }
}

/* ------------------------------------------------------------- overlays */

let choreography = null;

function jumpTo(key) {
  if (!choreography || !BANDS[key]) return;
  scroller.scrollToProgress(choreography.targetFor(key));
}

const auth = createAuth({
  onDone: () => { dashboard.refresh(); },
});

const info = createInfoPage();

const scriptPage = createScriptPage({
  onRequireAuth: () => { toast("Sign in to rate scripts", "warn"); auth.open("signup"); },
  // Suggestions under a script are drawn from the library already loaded,
  // and open at their own address like any other script.
  getLibrary: () => library,
  onOpenScript: (s) => openScript(s),
  // LootLabs runs through its own page now: /unlock/lootlabs?s=<id>.
  onStartFlow: (s, provider) => router.go(`/unlock/${provider}?s=${encodeURIComponent(s.id)}`),
});
// A deep link can open a script before the library arrives; draw its
// suggestions once it does.
onLibraryChange(() => scriptPage.refresh());

/**
 * Your own scripts, asked for by author.
 *
 * The cached library is only the newest page of the site, so filtering it for
 * "mine" would drop anything you published a while ago once the site is big.
 * The dashboard and My Scripts read this instead (plus anything in the cache,
 * which covers a publish from a moment ago).
 */
let myScripts = [];
async function loadMyScripts() {
  const me = account.session?.id;
  if (!me) { myScripts = []; return; }
  const res = await queryScripts({ author: me, sort: "new", limit: 200 }).catch(() => null);
  if (!res || account.session?.id !== me) return;
  myScripts = res.data;
  dashboard.refresh();
  mine.refresh();
}
function publishedBy(user) {
  if (!user) return [];
  const out = new Map();
  for (const s of library) if (s.authorId === user.id) out.set(s.id, s);
  if (user.id === account.session?.id) for (const s of myScripts) if (!out.has(s.id)) out.set(s.id, s);
  return [...out.values()];
}

const dashboard = createDashboard({
  onRequireAuth: () => auth.open("signup"),
  getPublishes: (user) => publishedBy(user),
  onOpenScript: (s) => openScript(s),
  onDeleteScript: async (s) => {
    // Remove it where it actually lives, then from the cached list. Doing only
    // the second is what "deleted" used to mean, and it came back on refresh.
    const res = await deleteScript(s.id);
    if (res.ok || res.absent) removeScript(s.id);
    else toast(res.error || "Couldn't delete that", "warn");
  },
  getScript: (id) => findScript(id),
  onOpenDraft: (id) => generator.openDraft(getDraft(account.session?.id, id)),
  onGenerate: () => generator.open(),
  onUnheart: (id) => toggleSaved(account.session?.id, id),
});

/* --------------------------------------------------------------- routing */

// Every page on this site now has an address.
//
// The pattern below is the same for all three: a wrapper that opens the
// overlay AND names the URL after it, a close listener that hands the address
// bar back, and a route handler for arriving at that URL cold. Opening from
// inside the app uses `setPath` rather than `go` — the page is already being
// drawn, and resolving the route would draw it a second time on top of itself.

const executorsPage = createExecutorsPage();

// The two-step unlock page. When it finishes, the visitor lands on the script
// itself — the server already holds their grant, so it opens unlocked.
const unlockPage = createUnlockFlowPage({
  onDone: (script) => {
    if (!script) { router.go("/", { replace: true }); return; }
    // An executor's unlock goes back to that executor, download now showing.
    if (script.kind === "executor" || String(script.id).startsWith("x_")) {
      router.go(`/executors/${encodeURIComponent(script.slug || String(script.id).replace(/^x_/, ""))}`, { replace: true });
      return;
    }
    router.go(pathForScript(script), { replace: true });
  },
  onExit: () => router.go("/", { replace: true }),
});

const creatorPage = createCreatorPage({
  onOpenScript: (s) => openScript(s),
  onOpenDashboard: () => openDashboard(),
  onCorrectName: (name) => router.correct(pathForCreator(name)),
});

/** Opens a script and gives it its URL: /creations/<creator>/<slug>. */
function openScript(script) {
  if (!script) return;
  closeRoutedPages("creation");
  router.setPath(pathForScript(script));
  setTitle(script.title);
  scriptPage.open(script);
}

/**
 * Admin and the dashboard keep a strict CSP and never run alongside the ad
 * script. If ads are already loaded in this page, go there with a full page
 * load instead of opening the panel in place (see ads.js / adsCsp).
 */
function cleanLoad(path) {
  if (!adsLoaded()) return false;
  location.assign(path);
  return true;
}

/** Opens your own dashboard at /dashboard/<you>. */
function openDashboard(tab = "stats") {
  if (!account.isSignedIn) { auth.open("signup"); return; }
  if (cleanLoad(pathForDashboard(account.session.username))) return;
  closeRoutedPages("dashboard");
  router.setPath(pathForDashboard(account.session.username));
  setTitle("Dashboard");
  dashboard.open(tab);
}

/** Opens somebody's public page at /creators/<name>. */
function openCreator(name) {
  if (!name) return;
  closeRoutedPages("creator");
  router.setPath(pathForCreator(name));
  creatorPage.open(name);
}

const adminPage = createAdminPage({
  // An admin action can take a script down, put one back, or delete an account
  // along with everything it published. The cached library knows none of that,
  // so it is refetched rather than patched.
  onChanged: () => { refreshLibrary(); scriptsMutated(); },
});

/**
 * Shuts every full-screen overlay, optionally sparing one.
 *
 * Only one of these can be the address at a time, so only one may be on
 * screen. Without this, "Your public page" on the dashboard stacked the
 * profile on top of the dashboard, and closing it left the dashboard sitting
 * there with the home page's URL.
 *
 * The game overlays are in this list even though they are hash-based rather
 * than routed, and that is not tidiness — it is a bug fix. Every overlay is a
 * `.sheet` appended to <body> at the same z-index, so the one created LAST
 * wins the stacking order, and the game page is created after the script
 * sheet. Opening a script from a game page therefore drew the sheet
 * underneath the game page: the URL changed to /creations/… and the screen
 * did not, which looks exactly like a page that failed to load.
 *
 * ORDERING: `gamePage`, `gameLibrary` and `mine` are `const`s declared further
 * down this file. Optional chaining would NOT make that safe — `?.` guards
 * against null, not against a temporal dead zone — so this function must never
 * be called while the module is still initialising. It isn't: every caller is
 * a click handler, a route handler, or `router.start()`, and all of those run
 * after the last declaration.
 */
function closeRoutedPages(keep = null) {
  if (keep !== "creation") scriptPage.close();
  if (keep !== "dashboard") dashboard.close();
  if (keep !== "creator") creatorPage.close();
  if (keep !== "admin") adminPage.close();
  if (keep !== "unlock") unlockPage.close();
  // One sheet, two routes: the listing and a detail view share it, so backing
  // from an executor to /executors must not shut the thing it is moving into.
  if (keep !== "executors" && keep !== "executor") executorsPage.close();
  // `hide`, not `close`: closing clears their `#game=` hash, and the history
  // entry we are about to push away from needs to keep it so that Back can
  // land on the game again instead of at the top of the site.
  gamePage.hide();
  gameLibrary.hide();
  mine.close();
}

const router = createRouter({
  home() {
    closeRoutedPages();
    setTitle("");

    // The game pages predate real URLs and still live on the hash, so "/" can
    // legitimately mean "#game=grow-a-garden". Backing out of a script opened
    // from a game page should land on that game again rather than dumping the
    // visitor at the top of the site.
    const game = /#game=([\w-]+)/.exec(location.hash);
    if (game) gamePage.open(game[1]);
    else if (location.hash === "#library") gameLibrary.open();
  },

  admin() {
    if (cleanLoad(location.pathname)) return;
    closeRoutedPages("admin");
    adminPage.open();
    setTitle("Admin");
  },

  creator({ creator }) {
    closeRoutedPages("creator");
    creatorPage.open(creator);
  },

  /**
   * A script, from a URL and nothing else.
   *
   * The cached library is tried first so an in-app back button is instant, and
   * the server is asked otherwise — a shared link must work on a cold tab,
   * before any listing has loaded.
   *
   * The creator's name in the URL is not used to find the script; the slug is
   * unique on its own. It is checked afterwards, and a mismatch corrects the
   * address bar rather than 404ing, so a link keeps working after a rename.
   */
  async creation({ creator, slug }) {
    closeRoutedPages("creation");
    const id = "s_" + String(slug).replace(/^s_/, "");
    const known = findScript(id);

    setTitle(known ? known.title : "Script");
    const script = known ? (scriptPage.open(known), known) : await scriptPage.openById(id);

    if (!script) {
      router.correct("/");
      closeRoutedPages();
      toast("That script isn't on the site any more", "warn");
      return;
    }

    setTitle(script.title);
    if (script.author && script.author !== creator) router.correct(pathForScript(script));
  },

  /**
   * The dashboard is yours and only yours.
   *
   * Somebody else's name at this path is not an error and not a 403 — it is a
   * person who followed a link to the wrong half of the pair. They get sent to
   * the public page, which is the one they actually wanted.
   */
  dashboard({ creator }) {
    if (!account.isSignedIn) {
      router.correct("/");
      closeRoutedPages();
      auth.open("signin");
      return;
    }

    const me = account.session.username;
    if (creator && creator.toLowerCase() !== me.toLowerCase()) {
      router.go(pathForCreator(creator), { replace: true });
      return;
    }

    if (cleanLoad(location.pathname)) return;
    closeRoutedPages("dashboard");
    router.correct(pathForDashboard(me));
    setTitle("Dashboard");
    dashboard.open();
  },

  executors() {
    closeRoutedPages("executors");
    executorsPage.openList();
  },

  executor({ slug }) {
    closeRoutedPages("executor");
    executorsPage.open(slug);
  },

  /**
   * /unlock/lootlabs — arrives two ways: from a script's "Unlock with LootLabs"
   * button (?s=<id>), or back from LootLabs at the bare address. The page sorts
   * out which; the ?s= is dropped from the address bar once read.
   */
  unlock({ provider }) {
    if (provider !== "lootlabs" && provider !== "linkvertise") { router.go("/", { replace: true }); return; }
    closeRoutedPages("unlock");
    const scriptId = new URLSearchParams(location.search).get("s") || "";
    // ?s= from the script page, ?step= from the sponsor links: read, then tidy.
    if (location.search) history.replaceState(null, "", `/unlock/${provider}`);
    setTitle("Unlock");
    unlockPage.open({ scriptId, provider });
  },

  // A path the app does not own reached the shell somehow. Draw the home page
  // rather than an empty screen.
  unknown() { closeRoutedPages(); setTitle(""); router.correct("/"); },
});

router.listen();

// Overlays that own a URL hand the address bar back when they close — but only
// if it still points at them. Closing the script sheet after the router has
// already moved on must not drag the URL back to "/".
document.addEventListener("lucrit:script-closed", () => router.leave("creation"));
document.addEventListener("lucrit:dashboard-closed", () => router.leave("dashboard"));
document.addEventListener("lucrit:creator-closed", () => router.leave("creator"));
document.addEventListener("lucrit:admin-closed", () => router.leave("admin"));
document.addEventListener("lucrit:unlock-closed", () => router.leave("unlock"));
// The executors sheet is `id: "executors"`, so it fires one event for both of
// its routes. Whichever one the address bar is currently on is the one to hand
// back; `leave` is a no-op for the other.
document.addEventListener("lucrit:executors-closed", () => {
  router.leave("executors");
  router.leave("executor");
});

/* ------------------------------------------------------------ generator */

/**
 * Hands a draft to the publish form. The form owns game, category and
 * description, so we fill in what we know and leave the rest to the person
 * rather than inventing values on their behalf.
 */
function sendToPublishForm(draft) {
  jumpTo("submit");
  setTimeout(() => {
    const form = document.querySelector(".publish__form");
    if (!form) return;
    form.querySelector('[name="title"]').value = draft.title;
    const code = form.querySelector('[name="code"]');
    code.value = draft.code;
    code.dispatchEvent(new Event("input", { bubbles: true }));
    form.querySelector('[name="title"]').focus();
    toast("Fill in the game and description, then publish");
  }, 700);
}

const generator = createGenerator({
  onRequireAuth: () => auth.open("signup"),
  onOpenDashboard: (tab) => openDashboard(tab),
  onOpenMine: () => mine.open("drafts"),
  onPublish: (draft) => sendToPublishForm(draft),
});

/* ------------------------------------------------------------ my scripts */

const mine = createMyScripts({
  getPublished: (user) => publishedBy(user),
  onContinue: (id) => generator.openDraft(getDraft(account.session?.id, id)),
  onPublishDraft: (id) => {
    const draft = getDraft(account.session?.id, id);
    if (draft) sendToPublishForm(draft);
  },
  onOpenScript: (id) => {
    const s = findScript(id);
    if (s) openScript(s);
  },
  onGenerate: () => generator.open(),
  onRequireAuth: () => auth.open("signup"),
});

/* --------------------------------------------------------------- browse */

const gamePage = createGamePage({
  getLibrary: () => library,
  onOpenScript: (s) => openScript(s),
  onPublish: () => jumpTo("submit"),
  cardMarkup,
  createScriptList,
  findScript,
});
onScriptsMutated(() => gamePage.reload());
onGamesChange(() => { gameLibrary.refresh(); gamePage.refresh(); });

const gameLibrary = createGameLibrary({
  getLibrary: () => library,
  onOpenGame: (id) => gamePage.open(id),
  onPublish: () => jumpTo("submit"),
});

// "All games" on a game page walks back to the Library rather than nowhere.
document.addEventListener("lucrit:library", () => gameLibrary.open());

/* ------------------------------------------------------------------ UI */

const libraryPanel = createLibraryPanel({
  id: "library-main",
  onOpen: (script) => openScript(script),
  onPublish: () => jumpTo("submit"),
  onOpenGame: (id) => gamePage.open(id),
  onOpenLibrary: () => gameLibrary.open(),
});

const scroller = new SmoothScroll({ reducedMotion: caps.reducedMotion });

// Built here rather than inside buildChapters: publish.js imports `addScript`
// and `robloxThumb` from ui.js, so ui.js constructing it would be a cycle.
const publishForm = createPublishForm({
  onAuth: () => auth.open("signup"),
  onPublished: () => { dashboard.refresh(); refreshLibrary(); },
});

const chapters = buildChapters({
  libraryPanel,
  publishForm,
  onOpenScript: (s) => openScript(s),
  onJump: jumpTo,
  onPublish: () => { dashboard.refresh(); },
  onAuth: () => (account.isSignedIn ? openDashboard() : auth.open("signup")),
  onInfo: () => info.open(),
});

const chrome = buildChrome({
  onJump: jumpTo,
  onSearch: () => { jumpTo("search"); setTimeout(() => libraryPanel.focus(), 420); },
  onDashboard: () => openDashboard(),
  onAuth: () => auth.open("signup"),
  onLibrary: () => gameLibrary.open(),
  onMine: () => mine.open("drafts"),
});

choreography = createChoreography({ chrome });

// Once input goes quiet, ease onto the nearest chapter instead of resting
// half-faded between two of them.
scroller.setSnap((p, dir) => choreography.snapTarget(p, dir));

createAssistant({
  getLibrary: () => library,
  onJump: jumpTo,
  onOpenScript: (s) => openScript(s),
  onInfo: () => info.open(),
  onAuth: () => auth.open("signup"),
  onPublish: () => jumpTo("submit"),
});

// The heart lives on every card, so one delegated listener covers the whole
// site — search results, the vault, game pages, trending.
document.addEventListener("click", (e) => {
  const heart = e.target.closest("[data-heart]");
  if (!heart) return;
  e.preventDefault();
  e.stopPropagation();

  if (!account.isSignedIn) {
    toast("Sign in to save scripts to your tabs", "warn");
    auth.open("signup");
    return;
  }

  const now = toggleSaved(account.session.id, heart.dataset.heart);
  heart.classList.toggle("is-on", now);
  heart.setAttribute("aria-pressed", String(now));
  heart.setAttribute("aria-label", now ? "Remove from your tabs" : "Save to your tabs");
  toast(now ? "Saved to your tabs" : "Removed from your tabs");
}, true);

document.addEventListener("lucrit:generate", () => generator.open());
document.addEventListener("lucrit:mine", () => mine.open("drafts"));

// Hearts are drawn per-account, so every surface that shows cards has to
// repaint when the session or the shelf changes. Without this, signing out
// leaves someone else's hearts filled in on the page.
function repaintShelf() {
  libraryPanel.refresh();
  chapters.refresh();
  gamePage.refresh();
  gameLibrary.refresh();
  mine.refresh();
  creatorPage.refresh();
}
account.onChange(repaintShelf);
account.onChange(() => { loadMyScripts(); });
onScriptsMutated(() => { loadMyScripts(); });
onVaultChange(repaintShelf);

// Dashboard's "publish a script" shortcut.
document.addEventListener("lucrit:publish", () => jumpTo("submit"));

// Chapter heights change when the library fills, so the bands must re-measure.
onLibraryChange(() => {
  gameLibrary.refresh();
  gamePage.refresh();
  setTimeout(() => choreography.measure(), 60);
});

/* --------------------------------------------------------------- input */

document.addEventListener("keydown", (e) => {
  if (e.key === "/" && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")) {
    e.preventDefault();
    jumpTo("search");
    setTimeout(() => libraryPanel.focus(), 420);
  }
});

if (world && !caps.reducedMotion && !caps.coarse) {
  window.addEventListener("pointermove", (e) => {
    world.setPointer(
      (e.clientX / window.innerWidth) * 2 - 1,
      (e.clientY / window.innerHeight) * 2 - 1
    );
  }, { passive: true });
}

/* ---------------------------------------------------------- main loop */

let progress = 0;
let smoothed = 0;

scroller.onChange((p) => { progress = p; choreography.update(p); });

let last = performance.now();
let hidden = false;

document.addEventListener("visibilitychange", () => { hidden = document.hidden; });

// Phones: the floating Ask / Dashboard buttons sit in both bottom corners,
// on top of whatever is there. Hide them while scrolling down; bring them back
// on any upward scroll, after a short pause, or at the very bottom.
if (caps.mobile) {
  let lastY = window.scrollY, idle = 0;
  const html = document.documentElement;
  window.addEventListener("scroll", () => {
    const y = window.scrollY;
    const atEnd = y + window.innerHeight >= document.documentElement.scrollHeight - 40;
    const down = y > lastY + 4 && y > 120 && !atEnd;
    if (down) html.classList.add("is-scrolling-down");
    else if (y < lastY - 4 || atEnd || y <= 120) html.classList.remove("is-scrolling-down");
    lastY = y;
    clearTimeout(idle);
    idle = setTimeout(() => html.classList.remove("is-scrolling-down"), 1400);
  }, { passive: true });
}

// The backdrop is drawn on a budget everywhere, and steps down if the machine
// still can't keep up. Each rung is cheaper than the last.
//
// Phones: the final rung freezes the world on its current frame so scrolling
// stays smooth on the weakest phones.
//
// Desktop (Oct 2026, "it's making my computer lag"): it used to draw at the
// monitor's full refresh rate — 144 times a second on a gaming screen — at up
// to 2x resolution, for a soft blurred background. Now it is capped at 30 fps,
// drops to 8 fps while the window isn't focused, and if frames still land late
// it lowers the resolution and turns off the frosted glass (html[data-lite]).
// It never freezes on desktop.
const RUNGS = caps.mobile
  ? [{ scale: 0.7, fps: 30 }, { scale: 0.5, fps: 24 }, { scale: 0.5, fps: 0 }]
  : [{ scale: 0, fps: 30 }, { scale: 0.75, fps: 30, lite: true }, { scale: 0.6, fps: 24, lite: true }];
const BACKGROUND_FPS = 8;
let rung = 0;
const root = document.documentElement;
root.dataset.fx = "0";
let drawn = false;

let focused = document.hasFocus ? document.hasFocus() : true;
window.addEventListener("focus", () => { focused = true; });
window.addEventListener("blur", () => { focused = false; });

// Frame-time watchdog: how far apart renders actually land.
const WARMUP_MS = 2500;
const SAMPLE = 45;
let gaps = [];
let lastDraw = 0;
const startedAt = performance.now();

function stepDown() {
  if (rung >= RUNGS.length - 1) return;
  rung += 1;
  root.dataset.fx = String(rung);
  if (RUNGS[rung].lite) root.dataset.lite = "";
  // Resizing clears the canvas; redraw at once so the swap never flashes.
  if (world && RUNGS[rung].scale) { world.setScale(RUNGS[rung].scale); world.render(0); }
  gaps = [];
}

function watch(now, target) {
  if (rung >= RUNGS.length - 1) return;
  const gap = now - lastDraw;
  lastDraw = now;
  // Long gaps are pauses (sheet open, tab hidden, first frame), not slowness;
  // and the unfocused trickle isn't a measure of anything.
  if (gap > 400 || now - startedAt < WARMUP_MS || target !== RUNGS[rung].fps) { gaps = []; return; }
  gaps.push(gap);
  if (gaps.length < SAMPLE) return;
  const avg = gaps.reduce((x, y) => x + y, 0) / gaps.length;
  gaps = [];
  // Overloaded when renders arrive at well under the rung's target rate.
  if (avg > (1000 / target) * 1.5) stepDown();
}

function frame(now) {
  requestAnimationFrame(frame);
  if (hidden) { last = now; return; }

  const frozen = caps.mobile && RUNGS[rung].fps === 0;
  const fps = !caps.mobile && !focused ? BACKGROUND_FPS : RUNGS[rung].fps;
  if (fps && now - last < 1000 / fps - 2) return;

  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;

  // Framerate-independent, so a 30fps device tracks at the same speed as 120fps.
  const k = caps.reducedMotion ? 1 : 1 - Math.pow(1 - 0.09, dt * 60);
  smoothed += (progress - smoothed) * k;

  if (!world) return;

  // Frozen: keep the last frame, and only redraw if the canvas was resized
  // (rotation), since resizing clears it.
  if (frozen) {
    if (world.resize()) world.render(0);
    return;
  }

  // A full-screen sheet (script page, dashboard, publish form) covers the
  // canvas completely, so there is nothing to draw until it closes.
  // (The first frame always draws, so a sheet opened at startup — the bot
  // check — still has the world behind its scrim.)
  if (drawn && root.classList.contains("is-locked")) return;
  drawn = true;
  world.resize();
  // Remap real scroll position onto the camera path's canonical bands so the
  // 3D world and the DOM chapters stay locked together at any page height.
  world.setProgress(choreography.toCameraProgress(smoothed));
  world.render(dt);
  watch(now, fps);
}

requestAnimationFrame(frame);

/* ------------------------------------------------------------ startup */

document.documentElement.classList.add("is-ready");

// Pop-under ads (see ads.js for where they're kept out).
trackVisit();
scheduleAds();

// Adsterra banners: bottom bar, script list, game page, script page (see banners.js).
mountBanner(document.body, { bar: true });
for (const [box, spot] of [[".library", ".library__results"], ["#game-page .sheet__panel", ".sheet__body"], ["#script .sheet__panel", ".sheet__body"]]) {
  const parent = document.querySelector(box);
  mountBanner(parent, { before: parent?.querySelector(spot) });
}
// Seven more (29 Dec, "add more banners"): the end of five home sections, and
// the foot of game and script pages.
// Google and YouTube both want these findable from the home page.
[...document.querySelectorAll("#content .chapter__stage")].at(-1)?.insertAdjacentHTML("beforeend", `<p class="site-legal"><a href="/pass">No ads, no steps: Lucrit Pass</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a></p>`);
const stages = [...document.querySelectorAll("#content .chapter__stage")].slice(1, -2); // not the hero, the publish form or the ending
for (const stage of stages) if (!stage.querySelector(".library")) mountBanner(stage);
for (const id of ["game-page", "script"]) mountBanner(document.querySelector(`#${id} .sheet__panel`));

// Browsing taps (adgate.js sponsorTap): opening a script from a card or a game
// from the picker opens one sponsor tab, at most once every ten minutes and
// never on the first one of a visit (20 Oct, "calm it down"). Not
// on the heart or an author link inside a card, and never on admin.
document.addEventListener("click", (e) => {
  if (!adsAllowed()) return;
  const t = e.target;
  // "Unlock with LootLabs / Linkvertise" (a script's gate, an executor's
  // gate): one sponsor tab on a press, at most once every 5 minutes. The step buttons on /unlock and
  // /getkey add a 5-second transfer screen too (sponsorTransfer).
  if (t.closest('[data-act="lootlabs"], [data-act="linkvertise"], [data-xunlock], a[href^="/getkey"]')) { sponsorPop(); return; }
  if (t.closest(".card__heart, a[href^='/creators/']")) return;
  if (t.closest(".card") || t.closest("[data-game]")) sponsorTap();
}, true);

/* -------------------------------------------------------------- discord */

// The Discord sign-in callback is a redirect, so the only way it can tell the
// page anything is the URL. Read it before the router touches the address bar,
// for the same reason the sponsor return is read early: a refresh must not
// replay it.
const discordSaid = readDiscordReturn();

// Counts on the Join buttons, and the invite the server is configured with.
// Repainted on every session change and whenever the chapters are rebuilt,
// because those buttons are drawn in more than one place.
paintDiscord();
watchDiscord();
onLibraryChange(() => paintDiscord());

// The gate goes up before anything else is usable. The 3D world keeps
// loading behind it so the site is ready the moment it clears.
runBotCheck().then((how) => {
  if (how !== "skipped") choreography.measure();
  // After the gate, not before: a toast raised behind the bot check is a toast
  // nobody reads.
  if (discordSaid) {
    toast(discordSaid[0], discordSaid[1]);
    if (discordSaid[1] === "ok") dashboard.refresh();
  }
});

// A sponsor step sends people back with ?unlocked=..&click=.. on the URL.
// Grab it before anything else touches the address bar, so a refresh cannot
// replay it and the parameters do not linger where they'd be shared around.
capturePendingUnlock();
{
  // Back from Linkvertise with a link that had already expired or was unknown.
  const u = new URL(location.href);
  if (u.searchParams.get("lv") === "expired") {
    u.searchParams.delete("lv");
    history.replaceState(null, "", u.toString());
    toast("That Linkvertise link expired. Open the script and start again.", "warn");
  }
}

// Resolve the address bar before the library loads.
//
// A deep link to one script asks the server for that one script, so it does
// not wait behind a listing of two hundred it will not show. Only the
// #script= fallback below needs the library, because an old link carries an
// id and nothing else.
router.start();

// The library lives on the server now, so fetch it before old hash links go
// looking for a script by id.
refreshLibrary()
  .then(async () => {
    const pending = takePendingUnlock();
    if (pending) {
      const done = await scriptPage.resume(pending.scriptId, pending.clickId, pending.hash);
      // The sponsor step returns people to "/" with the script named in the
      // query, not to the script's own address. Put them on it now that we
      // know which one it was, so the tab they end up on is shareable and a
      // refresh does not drop them back at the home page.
      const landed = scriptPage.current;
      if (landed) { router.setPath(pathForScript(landed), { replace: true }); setTitle(landed.title); }
      if (done) toast("Unlocked — here's the script");
      return;
    }

    // Old #script=<id> links still work; they are simply rewritten to the
    // real URL on arrival, so anything already shared keeps landing right.
    const deep = /#script=([\w-]+)/.exec(location.hash);
    if (deep) {
      const s = findScript(deep[1]);
      if (s) openScript(s);
      else scriptPage.openById(deep[1]);
    }
  })
  .catch(() => { /* offline or static hosting — the site still works */ });

// Deleting from the script page has to reach the cached list too.
document.addEventListener("lucrit:script-removed", (e) => removeScript(e.detail.id));

const deepGame = /#game=([\w-]+)/.exec(location.hash);
if (deepGame) gamePage.open(deepGame[1]);
else if (location.hash === "#library") gameLibrary.open();

window.__lucrit = {
  adminPage, router, creatorPage, openScript, openDashboard, openCreator,
  openAdmin: () => router.go("/admin"),
  world, scroller, library, account,
  auth, dashboard, info, scriptPage, libraryPanel, gamePage, gameLibrary,
  ui: chapters, jumpTo, chapters: CHAPTERS, caps, toast, choreography, generator, mine,
  snap() {
    smoothed = progress;
    world?.setProgress(choreography.toCameraProgress(smoothed));
  },
};
