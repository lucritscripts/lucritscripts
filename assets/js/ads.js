// Ads (Monetag). 18 Oct 2026: "add every type of ad for maximum pay".
//
// One Monetag Multitag ("Epic tag", zone 297797) runs every format the
// account has: OnClick popunder, In-Page Push, Vignette banner and push
// notifications (push needs /sw.js at the site root, which is in this repo).
// It replaces the single OnClick zone 12060465 the site used before — running
// both would double the popunders.
//
// Monetag hands out an inline <script>; the site's CSP doesn't run inline
// scripts, so the same tag is created here. The Multitag loads from domains
// that keep changing, so the Worker relaxes the CSP on public pages only
// (see adsCsp in _worker.js). The tag is kept away from:
//   - /admin, /dashboard and /unlock/* (the unlock steps already open
//     LootLabs / Linkvertise, and an ad there costs sponsor completions; admin
//     and dashboard keep a strict CSP and are opened with a full page load once
//     ads are running, so no ad script is ever resident there);
//   (the owner's own browser used to be skipped as well; since 18 Oct the
//   owner wants the ads on their computer too — never click your own ads);
//   - automated browsers (tests, bots) so they never count as ad traffic.
// /getkey is a separate page and never loads this file.
// How often each format shows is set on the zone in Monetag.

import { hasPass } from "./track.js";

const ZONE = "297797";
const TAG = "https://quge5.com/88/tag.min.js";
const SKIP = [/^\/admin(\/|$)/, /^\/dashboard(\/|$)/, /^\/unlock\//];

export function adsAllowed(path = location.pathname) {
  if (SKIP.some((re) => re.test(path))) return false;
  if (navigator.webdriver) return false;
  // Lucrit Pass (Dec 2026): paid to see no ads.
  if (hasPass()) return false;
  return true;
}

let loaded = false;
/** True once the ad tag is in this page (so strict pages need a fresh load). */
export const adsLoaded = () => loaded;

export function loadAds() {
  if (loaded || !adsAllowed()) return;
  loaded = true;
  watchBlocks();
  const s = document.createElement("script");
  s.dataset.zone = ZONE;
  s.dataset.cfasync = "false";
  s.src = TAG;
  s.async = true;
  document.head.appendChild(s);
}

/**
 * Waits until the page has settled, so the ad never slows the first paint.
 *
 * 20 Oct 2026, "calm it down": the Multitag (popunder on tap, the full-screen
 * vignette) no longer starts the moment the page loads. It waits until the
 * visitor has been on the site for a while (10 s since Jan 2027) — counted across page loads in
 * this tab, so moving between pages doesn't restart the wait. How often each
 * format shows after that is still set on the zone in Monetag.
 */
export const ADS_DELAY_MS = 10 * 1000;   // Jan 2027: "run more monetags" (was 30 s, from Oct's "calm it down")
export function scheduleAds() {
  let first = Date.now();
  try {
    const seen = Number(sessionStorage.getItem("lucrit:ads:since")) || 0;
    if (seen && seen <= first) first = seen;
    else sessionStorage.setItem("lucrit:ads:since", String(first));
  } catch { /* storage blocked: wait the full delay */ }
  const wait = Math.max(1500, ADS_DELAY_MS - (Date.now() - first));
  const go = () => setTimeout(loadAds, wait);
  if (document.readyState === "complete") go();
  else window.addEventListener("load", go, { once: true });
}

// Anything the CSP still blocks is reported (directive + host only), so a
// format that silently fails shows up in /api/admin/csp.
let reported = 0;
const seen = new Set();
function watchBlocks() {
  document.addEventListener("securitypolicyviolation", (e) => {
    if (reported >= 8) return;
    let h = String(e.blockedURI || "");
    try { h = /^https?:/.test(h) ? new URL(h).host : h.split(":")[0]; } catch { /* keep as is */ }
    const d = String(e.effectiveDirective || e.violatedDirective || "").split(" ")[0];
    const key = d + "|" + h;
    if (!d || !h || seen.has(key)) return;
    seen.add(key);
    reported++;
    try {
      fetch("/api/csp", {
        method: "POST", keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ d, h }),
      }).catch(() => {});
    } catch { /* never let reporting break the page */ }
  });
}
