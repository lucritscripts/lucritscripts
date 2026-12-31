// /pass — Lucrit Pass, $1.99 a month on Ko-fi (31 Dec 2026; was $2.99).
//
// 1. "Get my code" asks the server for a code tied to this browser.
// 2. They paste it in Ko-fi's message box and pay.
// 3. Ko-fi tells the server; this page checks every few seconds and switches
//    the pass on here the moment it lands. The code also turns it on in any
//    other browser ("Already paid?").
const box = document.querySelector("[data-state]");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const day = (sec) => new Date(sec * 1000).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
let poll = 0;

async function api(path, body) {
  const res = await fetch(path, body === undefined ? { credentials: "same-origin" } : {
    method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return res.json().catch(() => ({ ok: false, error: "Couldn't reach the site. Try again." }));
}

function track(ev) {
  try {
    if (navigator.webdriver && localStorage.getItem("lucrit:tracktest") !== "1") return;
    const ref = sessionStorage.getItem("lucrit:ref") || "";
    navigator.sendBeacon?.("/api/ev", JSON.stringify({ ev, ref }));
  } catch { /* counting never matters more than the page */ }
}

function paint(d) {
  clearTimeout(poll);
  if (d.active) {
    box.innerHTML = `<p class="pass__ok">✓ Your Lucrit Pass is on in this browser.</p>
      <p>No ads and no unlock steps until <b>${esc(day(d.until))}</b>${d.email ? ` (${esc(d.email)})` : ""}. Ko-fi renews it every month until you cancel.</p>
      <p><a class="pass__btn" href="/">Back to the scripts</a></p>
      ${d.code ? `<p class="pass__muted">Your code, for your other devices: <code>${esc(d.code)}</code></p>` : ""}
      <p><button class="ghost" type="button" data-off>Turn it off in this browser</button></p>`;
    box.querySelector("[data-off]").onclick = async () => { await api("/api/pass/off", {}); load(); };
    return;
  }
  if (!d.kofiUrl) {
    box.innerHTML = `<p class="pass__price">${esc(d.price || "$1.99")} <small>a ${esc(d.per || "month")}</small></p>
      <p class="pass__warn">Coming very soon — the checkout isn't switched on yet. Check back shortly.</p>`;
    return;
  }
  const steps = `<ol class="pass__steps">
      <li>${d.code ? "Copy your code:" : "Press <b>Get my code</b>."}
        ${d.code ? `<span class="pass__code"><code>${esc(d.code)}</code><button class="ghost" type="button" data-copy>Copy</button></span>` : ""}</li>
      <li>On Ko-fi, pick the <b>Lucrit Pass</b> membership and <b>paste the code in the message box</b>.</li>
      <li>Pay, then come back here. This page turns your pass on by itself within a minute.</li></ol>`;
  box.innerHTML = `<p class="pass__price">${esc(d.price)} <small>a ${esc(d.per)}</small></p>${steps}
    <p>${d.code
      ? `<a class="pass__btn" href="${esc(d.kofiUrl)}" target="_blank" rel="noopener noreferrer" data-kofi>Open Ko-fi</a>`
      : `<button type="button" data-claim>Get my code</button>`}</p>
    ${d.code ? `<p class="pass__muted" data-wait>Waiting for Ko-fi… (keep this page open)</p>` : ""}`;
  box.querySelector("[data-claim]")?.addEventListener("click", async (e) => {
    e.target.disabled = true;
    const r = await api("/api/pass/claim", {});
    if (!r.ok) { e.target.disabled = false; e.target.insertAdjacentHTML("afterend", ` <span class="pass__warn">${esc(r.error)}</span>`); return; }
    load();
  });
  box.querySelector("[data-copy]")?.addEventListener("click", (e) => {
    navigator.clipboard?.writeText(d.code).then(() => { e.target.textContent = "Copied!"; }, () => {});
  });
  if (d.code) poll = setTimeout(load, 5000);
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
  msg.textContent = r.ok ? "Done — your pass is on in this browser." : r.error;
  msg.className = r.ok ? "pass__ok" : "pass__warn";
  if (r.ok) load();
});

track("pass_view");
load();
