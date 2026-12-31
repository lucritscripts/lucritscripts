// /pass — Lucrit Pass, $1.99 a month on Ko-fi.
//
// Jan 2027 ("make it more straightforward, with links"): three steps.
// 1. Type the email you'll pay with → get your code.
// 2. Join on Ko-fi (straight to the membership tab) and pay with that email.
//    Ko-fi's membership checkout has no message box, so the server matches the
//    payment to this browser by that email (a code in a message still works).
// 3. Come back: this page checks every 5 seconds and turns the pass on.
const box = document.querySelector("[data-state]");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const day = (sec) => new Date(sec * 1000).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
let poll = 0, editing = false, last = null;

async function api(path, body) {
  try {
    const res = await fetch(path, body === undefined ? { credentials: "same-origin" } : {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return await res.json();
  } catch { return { ok: false, error: "Couldn't reach the site. Check your connection and try again." }; }
}

function track(ev) {
  try {
    if (navigator.webdriver && localStorage.getItem("lucrit:tracktest") !== "1") return;
    const ref = sessionStorage.getItem("lucrit:ref") || "";
    navigator.sendBeacon?.("/api/ev", JSON.stringify({ ev, ref }));
  } catch { /* counting never matters more than the page */ }
}

const step = (n, state, title, body) => `<li class="step step--${state}" data-step="${n}">
  <span class="step__num" aria-hidden="true">${state === "done" ? "✓" : n}</span>
  <div class="step__body"><h3>${title}</h3>${body}</div></li>`;

function emailForm(label) {
  return `<form class="step__form" data-claimform>
      <input type="email" name="email" required maxlength="200" autocomplete="email" placeholder="you@gmail.com" aria-label="The email you'll pay with">
      <button type="submit">${label}</button></form>
    <p class="step__hint">Use the email on your PayPal or Ko-fi account. It's only used to match your payment.</p>
    <p class="pass__warn" data-claimmsg></p>`;
}

function paintActive(d) {
  box.innerHTML = `<div class="pass__done">
      <p class="pass__ok">✓ You're all set. Lucrit Pass is on.</p>
      <p>No ads and no unlock steps in this browser until <b>${esc(day(d.until))}</b>${d.email ? ` (${esc(d.email)})` : ""}. Ko-fi renews it every month until you cancel.</p>
      <div class="pass__go">
        <a class="pass__btn" href="/">Browse scripts</a>
        <a class="pass__btn pass__btn--ghost" href="/getkey">Get a key</a>
        <a class="pass__btn pass__btn--ghost" href="/executors">Executors</a>
      </div>
      ${d.code ? `<p class="pass__muted">On your phone or another browser? Open <b>lucritscripts.site/pass</b> there, press <b>Turn it on on my phone or another browser</b> below and type <code class="pass__inline">${esc(d.code)}</code></p>` : ""}
      <p><button class="ghost small" type="button" data-off>Turn it off in this browser</button></p></div>`;
  box.querySelector("[data-off]").onclick = async () => { await api("/api/pass/off", {}); load(); };
}

function paint(d) {
  clearTimeout(poll);
  last = d;
  if (d.active) return paintActive(d);
  if (!d.joinUrl) {
    box.innerHTML = `<p class="pass__warn">Coming very soon. The checkout isn't switched on yet, so check back shortly.</p>`;
    return;
  }
  const has = Boolean(d.code) && !editing;
  const one = has
    ? step(1, "done", "Your code", `<div class="pass__code"><code>${esc(d.code)}</code><button class="ghost small" type="button" data-copy>Copy</button></div>
        <p class="step__hint">Watching for a payment from <b>${esc(d.watch || "your email")}</b>. <button class="link" type="button" data-change>Change email</button></p>`)
    : step(1, "now", "Type the email you'll pay with", emailForm(d.code ? "Save email" : "Get my code"));
  const two = step(2, has ? "now" : "next", "Join on Ko-fi", `
      <a class="pass__btn pass__btn--big${has ? "" : " is-off"}" href="${esc(d.joinUrl)}" target="_blank" rel="noopener noreferrer" data-kofi${has ? "" : ` aria-disabled="true" tabindex="-1"`}>Open Ko-fi ↗</a>
      <ol class="step__list"><li>Press <b>Join</b> on <b>Lucrit Pass</b> ($1.99).</li>
        <li>Pay with PayPal or a card, using the <b>same email</b> as step 1.</li>
        <li>If Ko-fi shows a message box, paste your code there too.</li></ol>`);
  const three = step(3, has ? "wait" : "next", "Come back to this tab", has
    ? `<p class="pass__wait" data-wait><span class="dot" aria-hidden="true"></span> Waiting for your payment… Your pass turns on here by itself, usually within a minute.</p>`
    : `<p class="step__hint">Your pass turns on here by itself after you pay.</p>`);
  box.innerHTML = `<ol class="steps">${one}${two}${three}</ol>`;

  box.querySelector("[data-claimform]")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button"), msg = box.querySelector("[data-claimmsg]");
    btn.disabled = true; msg.textContent = "";
    const r = await api("/api/pass/claim", { email: e.target.email.value });
    btn.disabled = false;
    if (!r.ok) { msg.textContent = r.error || "Something went wrong. Try again."; return; }
    editing = false;
    load();
  });
  box.querySelector("[data-change]")?.addEventListener("click", () => { editing = true; paint(last); });
  box.querySelector("[data-copy]")?.addEventListener("click", (e) => {
    navigator.clipboard?.writeText(d.code).then(() => { e.target.textContent = "Copied!"; }, () => {});
  });
  box.querySelector("[data-kofi]")?.addEventListener("click", (e) => { if (!has) e.preventDefault(); });
  if (d.code && !editing) poll = setTimeout(load, 5000);
}

async function load() {
  const r = await api("/api/pass");
  if (!r.ok) { box.innerHTML = `<p class="pass__warn">${esc(r.error || "Couldn't load. Refresh the page.")}</p>`; return; }
  paint(r.data);
}

document.querySelector("[data-redeem]").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = document.querySelector("[data-redeemmsg]");
  const btn = e.target.querySelector("button");
  btn.disabled = true;
  const r = await api("/api/pass/redeem", { code: e.target.code.value });
  btn.disabled = false;
  msg.textContent = r.ok ? "Done. Your pass is on in this browser." : r.error;
  msg.className = r.ok ? "pass__ok" : "pass__warn";
  if (r.ok) { load(); window.scrollTo({ top: 0, behavior: "smooth" }); }
});

track("pass_view");
load();
