// Where visitors come from, and Lucrit Pass (31 Dec 2026).
//
// track() counts a step of the unlock funnel for the admin Money tab: only
// (day, source, script, event) counts, never who. The source is ?ref= on the
// link they followed (yt, tiktok, discord…), or where the browser says they
// came from. It is kept for 30 days in the `lref` cookie so an unlock later
// on — which the server counts itself — is credited to the same place.
//
// hasPass(): the page-readable hint that this browser has a live Lucrit Pass,
// so ads and sponsor tabs stay off. The server checks the real pass before it
// opens anything; the hint only switches ads off for that one browser.

const REF_KEY = "lucrit:ref";
const clean = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40);

export function hasPass() {
  try { return /(?:^|;\s*)lp=1(?:;|$)/.test(document.cookie); } catch { return false; }
}

function fromReferrer() {
  let host = "";
  try { host = document.referrer ? new URL(document.referrer).hostname.replace(/^www\.|^m\./, "") : ""; } catch { /* odd referrer */ }
  if (!host || host.endsWith("lucritscripts.site") || host === location.hostname) return "";
  if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return "youtube";
  if (/(^|\.)google\./.test(host)) return "google";
  if (/(^|\.)bing\.com$/.test(host)) return "bing";
  if (/(^|\.)(discord\.com|discord\.gg|discordapp\.com)$/.test(host)) return "discord";
  if (/(^|\.)tiktok\.com$/.test(host)) return "tiktok";
  if (/(^|\.)(linkvertise\.com|lootdest\.org|loot-link\.com|lootlabs\.gg)$/.test(host)) return "";
  return "other";
}

/** This visit's source. Reads ?ref= once, then remembers it. */
export function currentRef() {
  try {
    const cached = sessionStorage.getItem(REF_KEY);
    if (cached) return cached;
    const p = new URLSearchParams(location.search);
    let ref = clean(p.get("ref") || p.get("utm_source")) || fromReferrer();
    if (ref) document.cookie = `lref=${ref}; Path=/; Secure; SameSite=Lax; Max-Age=${30 * 86400}`;
    else ref = clean((document.cookie.match(/(?:^|;\s*)lref=([^;]+)/) || [])[1]) || "direct";
    sessionStorage.setItem(REF_KEY, ref);
    return ref;
  } catch { return "direct"; }
}

function scriptHere() {
  const m = location.pathname.match(/^\/creations\/[^/]+\/([A-Za-z0-9_-]{2,60})\/?$/);
  if (m) return m[1].startsWith("s_") ? m[1] : "s_" + m[1];
  const x = location.pathname.match(/^\/executors\/([A-Za-z0-9_-]{2,60})\/?$/);
  return x ? (x[1].startsWith("x_") ? x[1] : "x_" + x[1]) : "";
}

export function track(ev, script = "") {
  try {
    if (navigator.webdriver && localStorage.getItem("lucrit:tracktest") !== "1") return;
    const body = JSON.stringify({ ev, ref: currentRef(), script: script || scriptHere() });
    if (navigator.sendBeacon) navigator.sendBeacon("/api/ev", body);
    else fetch("/api/ev", { method: "POST", body, keepalive: true }).catch(() => {});
  } catch { /* counting never matters more than the page */ }
}

/** Once per tab session: one visit, from wherever they came. */
export function trackVisit() {
  try {
    const ref = currentRef();
    if (sessionStorage.getItem("lucrit:visited")) return;
    sessionStorage.setItem("lucrit:visited", "1");
    track("visit");
    // Tidy the address bar: ?ref= has done its job.
    const u = new URL(location.href);
    if (u.searchParams.has("ref")) { u.searchParams.delete("ref"); history.replaceState(history.state, "", u.pathname + u.search + u.hash); }
    return ref;
  } catch { /* storage blocked */ }
}
