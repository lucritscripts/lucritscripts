// Adsterra banners (29 Dec 2026). Runs beside the Monetag tag in ads.js, which
// is unchanged. A bar along the bottom that shows straight away and can be
// closed, plus one banner at the top of the script list, of a game page and of
// a script page (moved up 29 Dec: at the bottom of those pages nobody saw them).
// Then one at the end of each home section and at the foot of game and script pages.
//
// The banner itself lives in /adframe on the www host, a different origin from
// the site, so ad code can't read this page or anyone's session. The sandbox
// also stops it taking over the page or starting a download.
import { adsAllowed } from "./ads.js";

const FRAME = "https://www.lucritscripts.site";
const AGAIN_MS = 60 * 1000; // a sheet reopened sooner than this keeps its ad
const MAX_WAIT_MS = 8000;

export function mountBanner(parent, { before = null, bar = false } = {}) {
  if (!parent || !adsAllowed() || location.hostname !== "lucritscripts.site") return;
  const slot = document.createElement("aside");
  slot.className = "adslot";
  slot.setAttribute("aria-label", "Advertisement");
  slot.innerHTML = "<span>Ad</span><div></div>";
  parent.insertBefore(slot, before);
  const root = document.documentElement;
  if (bar) {
    slot.classList.add("adslot--bar");
    slot.insertAdjacentHTML("beforeend", '<button type="button">Close ad</button>');
    slot.lastElementChild.onclick = () => { seen.disconnect(); slot.remove(); root.classList.remove("has-adbar"); };
  }
  const box = slot.children[1];
  let at = 0;

  function fill() {
    if (Date.now() - at < AGAIN_MS || !adsAllowed()) return;
    at = Date.now();
    const size = slot.clientWidth >= (bar ? 1000 : 728) ? "728x90" : slot.clientWidth >= 320 ? "320x50" : "300x250";
    const [w, h] = size.split("x");
    const f = document.createElement("iframe");
    f.width = w; f.height = h; f.title = "Advertisement"; f.scrolling = "no";
    f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox");
    f.src = `${FRAME}/adframe?s=${size}`;
    slot.classList.remove("is-on");
    box.replaceChildren(f);
    const end = (ok) => {
      clearTimeout(timer);
      removeEventListener("message", heard);
      if (ok) slot.classList.add("is-on"); else f.remove(); // no ad, no gap
      if (bar && slot.isConnected) root.classList.toggle("has-adbar", ok);
    };
    const heard = (e) => { if (e.origin === FRAME && e.source === f.contentWindow) end(e.data === "ad-ok"); };
    const timer = setTimeout(end, MAX_WAIT_MS, false);
    addEventListener("message", heard);
  }
  const seen = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) fill(); }, { rootMargin: "300px" });
  seen.observe(slot);
}
