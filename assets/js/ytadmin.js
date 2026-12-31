// /admin → YT Automation: the AI Production Studio (Dec 2026).
//
// One project per YouTube video, taken through 15 stages in a fixed order, plus
// the Master Editing Profile. admin.js owns the passcode, the tab bar and the
// sheet; this file owns everything inside the tab. It draws into one element and
// listens only for its own data-yt attributes, so it can't disturb other tabs.
//
// Nothing here is a security boundary: every call is checked server-side. And it
// never shows a state the server didn't report.

import { esc, toast } from "./pages.js";
import { CATEGORIES } from "./data/scripts.js";
import { readClip, fitThumb, fitShot } from "./ytmedia.js";

const API = "/api/admin/yt";
const SECTIONS = [
  ["studio", "AI Production Studio"], ["history", "Production History"], ["profile", "Master Editing Profile"],
  ["settings", "Settings"], ["integrations", "Integrations"], ["log", "Activity Logs"],
];
const GROUPS = [["active", "Active Projects"], ["completed", "Completed Projects"], ["failed", "Failed Projects"]];
const STATE = { waiting: ["Waiting", "dim"], progress: ["In Progress", "blue"], completed: ["Completed", "good"], failed: ["Failed", "red"], review: ["Needs Review", "gold"] };
// Which part of the workspace each stage's work is in.
const PLACE = { uploads: "inputs", analyze: "analysis", thumbnail: "thumbnail", web_descr: "listing", listing: "listing", listing_url: "listing", narration: "voice",
  voiceover: "voice", edit: "video", metadata: "details", prepare: "review", approval: "review", upload: "review", published: "review", shorts: "shorts" };
const PROFILE = [
  ["style", "YouTube editing style"], ["structure", "Video structure"], ["capcut", "CapCut workflow"],
  ["transitions", "Transitions"], ["zooms", "Zoom preferences"], ["text", "Text styles"],
  ["sfx", "Sound effects"], ["music", "Background music and levels"], ["sync", "Gameplay synchronization rules"],
  ["examples", "Approved editing examples"], ["feedback", "Feedback history"],
];

const words = (t) => t.split(/\s+/).filter(Boolean).length;
const was = (f) => f.tagName === "SELECT" ? [...f.options].find((o) => o.defaultSelected)?.value ?? "" : f.defaultValue;
const ago = (secs) => {
  const d = Math.max(0, Math.floor(Date.now() / 1000) - secs);
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
};
const when = (secs) => new Date(secs * 1000).toLocaleString();
const bytes = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

const took = (a, b) => { const d = Math.max(0, b - a); return d < 60 ? `${d}s` : d < 3600 ? `${Math.floor(d / 60)}m ${d % 60}s` : `${Math.floor(d / 3600)}h ${Math.floor((d % 3600) / 60)}m`; };
const clock = (secs) => new Date(secs * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export function createYtPanel({ get, send, onLocked }) {
  let root = null, section = "studio", open = null, creating = false, version = 0, find = "";
  let asking = null;      // "thumbnail" or "package" while its "what should change" box is open
  let list = [], executors = [], bigFiles = false, helper = 0, voices = null, folder = "", lastPlan = {};
  let turn = 0;           // so a slow answer never draws over a newer screen
  let pcCode = "";   // the uploader's code, on screen once and never kept
  let timer = 0, ticking = false, busy = null;   // busy: { label, pct } while files are being read or sent
  // Typing that isn't saved yet. It outlives redraws and the 30-minute
  // passcode timeout, so a timeout never costs the owner their text.
  const drafts = new Map();

  /* ------------------------------------------------------------ plumbing */

  function locked(res) {
    if (res.status !== 423) return false;
    keepTyping();
    toast(drafts.size ? "The passcode timed out. What you typed is kept." : "The passcode timed out", "warn");
    onLocked();
    return true;
  }

  function keepTyping() {
    if (!root) return;
    for (const form of root.querySelectorAll("form[data-ytkeep]")) {
      const values = {};
      let changed = false;
      for (const f of form.querySelectorAll("input[name], textarea[name], select[name]")) {
        if (f.value !== was(f)) { values[f.name] = f.value; changed = true; }
      }
      if (changed) drafts.set(form.dataset.ytkeep, values); else drafts.delete(form.dataset.ytkeep);
    }
  }

  function putBackTyping() {
    for (const form of root.querySelectorAll("form[data-ytkeep]")) {
      const values = drafts.get(form.dataset.ytkeep);
      if (!values) continue;
      for (const [name, value] of Object.entries(values)) {
        const f = form.querySelector(`[name="${name}"]`);
        if (f) f.value = value;
        if (name === "plan_video") form.querySelector("[data-ytplanat]").hidden = !["premiere", "schedule"].includes(value);
      }
      const fold = form.closest("details"); if (fold) fold.open = true;
      form.querySelector("[data-ytunsaved]")?.removeAttribute("hidden");
    }
    for (const c of root.querySelectorAll("[data-ytcount]")) count(c);
  }

  function count(el) {
    const f = el.closest("label")?.querySelector("input, textarea");
    if (!f) return;
    if (el.dataset.ytcount === "words") {
      const n = words(f.value);
      el.textContent = `${n} words, 100 needed`;
      return el.classList.toggle("is-over", n < 100);
    }
    const max = Number(el.dataset.ytcount);
    el.textContent = `${f.value.length} / ${max}`;
    el.classList.toggle("is-over", f.value.length > max);
  }

  /* -------------------------------------------------------------- pieces */

  const pill = (state, text) => `<span class="yt__pill" data-tone="${STATE[state][1]}">${esc(text || STATE[state][0])}</span>`;
  const empty = (title, text) => `<div class="empty"><strong>${esc(title)}</strong><span>${esc(text)}</span></div>`;
  const bar = (n) => `<span class="yt__bar" role="progressbar" aria-valuenow="${n}" aria-valuemin="0" aria-valuemax="100"><i style="width:${n}%"></i></span>`;
  const when2 = (s) => `title="${esc(when(s))}"`;

  const card = (p) => `
    <button class="yt__card" data-ytopen="${esc(p.id)}">
      <span class="yt__cardtop"><b>${esc(p.name)}</b>${p.group === "completed" ? pill("completed") : pill(p.stageState, p.running || p.stageState !== "waiting" ? "" : "Paused")}</span>
      <span class="muted">${esc([p.game, p.scriptName].filter(Boolean).join(" · ") || "No game set")}</span>
      ${bar(p.percent)}
      <span class="yt__cardnext"><b>${esc(p.stage)}</b>${p.next && p.next !== p.stage && p.next !== "Done" ? `<br>${esc(p.next)}` : ""}</span>
      <span class="muted" ${when2(p.updatedAt)}>${esc(ago(p.updatedAt))}</span>
    </button>`;

  const logList = (items, withProject) => `<ol class="yt__log">${items.map((l) => `
    <li${l.failed ? ' class="is-bad"' : ""}><time class="muted" ${when2(l.at)}>${esc(clock(l.at))}</time>
      <span><b>${esc(l.action)}</b>${withProject && l.project ? ` <span class="muted">${esc(l.project)}</span>` : ""}${l.detail ? `<small>${esc(l.detail)}</small>` : ""}</span></li>`).join("")}</ol>`;

  /* ------------------------------------------------------------ sections */

  function studio(log) {
    const live = list.filter((p) => p.group === "active"), going = live.filter((p) => p.running).length, needs = live.filter((p) => p.stageState === "review").length, bad = list.filter((p) => p.group === "failed").length;
    const status = bad ? ["red", `${bad} project${bad > 1 ? "s" : ""} hit a problem`] : needs ? ["gold", `${needs} waiting for you`] : going ? ["blue", `${going} in production`] : ["dim", live.length ? "Nothing running" : "No projects in production"];
    return `
      <div class="yt__hero">
        <div><h3>AI Production Studio</h3>
          <p><span class="yt__pill" data-tone="${status[0]}">${esc(status[1])}</span></p></div>
        <button class="btn btn--primary" data-ytnew>Create New Video Project</button>
      </div>
      ${updates()}
      ${live.filter(working).map((p) => { const s = working(p); return `<button class="yt__now yt__live" data-tone="blue" data-ytopen="${esc(p.id)}"><div><b>Working on now: ${esc(s.label)}</b><span>${esc(p.name)}</span><span>${esc(doing(s))}</span></div>${bar(p.percent)}</button>`; }).join("")}
      <div class="stats yt__stats">
        ${[["Active", live.length], ["In production", going], ["Needs you", needs], ["Completed", list.filter((p) => p.group === "completed").length], ["Failed", bad]].map(([k, n]) => `<div class="stat yt__tile"><span class="stat__k">${k}</span><span class="stat__v">${n}</span></div>`).join("")}
      </div>
      ${list.length ? GROUPS.map(([g, label]) => { const ps = list.filter((p) => p.group === g); return ps.length || g === "active" ? `<h3 class="yt__h">${label}</h3>${ps.length ? `<div class="yt__cards">${ps.slice(0, g === "completed" ? 6 : 60).map(card).join("")}</div>` : `<p class="muted">None right now.</p>`}` : ""; }).join("")
        : empty("No video projects yet", "Create one with your gameplay and script to start.")}
      ${log.length ? `<h3 class="yt__h">Latest activity</h3>${logList(log.slice(0, 8), true)}` : ""}`;
  }

  // The stage being worked on right now, which can be ahead of the one waiting for approval.
  const working = (p) => p.stages.find((s) => s.state === "progress" && s.at) || p.stages.find((s) => s.state === "progress");
  // What Claude last said it was doing, and how long ago, so old news looks old.
  const doing = (s) => [s.step, s.at ? `updated ${ago(s.at)}` : ""].filter(Boolean).join(" · ");
  const updates = () => `<div class="yt__svc yt__updates"><div><b>Live updates from Claude</b> <span class="yt__pill" data-tone="${helper ? "good" : "dim"}">${helper ? "On" : "Off"}</span>
      <p class="muted">${helper ? "Claude can come in and post each step from this Chrome until you turn this off. It can set a project to post without asking, so it can publish for you. It can't delete anything, or change settings or script code." : "Turn this on in the Chrome that Claude uses. It then posts each step here and fills in the text. It stays on until you turn it off, even after the passcode locks. It can set a project to post without asking, so it can publish for you. It can't delete anything, or change settings or script code."}</p></div>
      <button class="btn ${helper ? "btn--ghost" : "btn--primary"} btn--sm" data-ythelper="${helper ? 0 : 1}">${helper ? "Turn off" : "Turn on"}</button></div>`;

  function history() {
    const q = find.trim().toLowerCase(), shown = list.filter((p) => !q || [p.name, p.game, p.scriptName].some((s) => s.toLowerCase().includes(q)));
    return `
      <input class="library__input yt__find" type="search" data-ytfind placeholder="Search name, game or script" aria-label="Search projects" value="${esc(find)}">
      <div data-ytlist>${!shown.length ? empty(list.length ? "No matches" : "Nothing yet", list.length ? "Try another search." : "Every project you make is kept here.") : `<div class="yt__scroll"><table class="rows">
        <thead><tr><th>Project</th><th>Stage</th><th>Website</th><th>YouTube</th><th>Updated</th></tr></thead><tbody>
        ${shown.map((p) => `<tr><td><button class="yt__link" data-ytopen="${esc(p.id)}">${esc(p.name)}</button><br><span class="muted">${esc(p.game || "—")}</span></td>
          <td>${pill(p.stageState)}<br><span class="muted">${esc(p.stage)}</span></td>
          <td>${p.listingUrl ? `<a href="${esc(p.listingUrl)}" target="_blank" rel="noopener noreferrer">Listing</a>` : "—"}</td>
          <td>${p.youtubeUrl ? `<a href="${esc(p.youtubeUrl)}" target="_blank" rel="noopener noreferrer">Video</a>` : "—"}</td>
          <td class="muted" ${when2(p.updatedAt)}>${esc(ago(p.updatedAt))}</td></tr>`).join("")}</tbody></table></div>`}</div>`;
  }

  function profileView(d) {
    const old = d.version !== d.latest;
    return `
      <div class="yt__two">
        <form data-ytform="profile" data-ytkeep="${old ? "" : "profile"}" data-base="${d.latest}">
          <p class="muted">${old ? `Version ${d.version}, saved ${esc(when(d.at))}. ${esc(d.note)}`
            : "Claude reads this before every edit. Change anything that's wrong; each save is a new version."}</p>
          ${old ? `<div class="yt__acts"><button class="btn btn--primary btn--sm" type="submit">Restore this version</button>
            <button class="btn btn--ghost btn--sm" type="button" data-ytversion="0">Back to the newest</button></div>` : ""}
          ${PROFILE.map(([k, label]) => `
            <label class="yt__field"><span>${label}</span>
              <textarea name="${k}" rows="${Math.min(16, Math.max(3, String(d.data[k] || "").split("\n").reduce((n, l) => n + 1 + Math.floor(l.length / 85), 1)))}" maxlength="12000"${old ? " readonly" : ""}>${esc(d.data[k] || "")}</textarea></label>`).join("")}
          ${old ? "" : `
            <label class="yt__field"><span>What changed (optional)</span><input name="note" maxlength="200" placeholder="Shorter transitions, from the egg video feedback"></label>
            <div class="yt__acts"><button class="btn btn--primary btn--sm" type="submit">Save new version</button>
              <span class="yt__unsaved" data-ytunsaved hidden>Not saved yet</span></div>`}
        </form>
        <aside><h3 class="yt__h">Versions</h3>
          <div class="yt__versions">${d.versions.map((v) => `
            <button data-ytversion="${v.version === d.latest ? 0 : v.version}" class="${v.version === d.version ? "is-on" : ""}">
              <b>Version ${v.version}${v.version === d.latest ? " (newest)" : ""}</b>
              <span class="muted">${esc(ago(v.at))} · ${esc(v.note)}</span></button>`).join("")}</div>
        </aside>
      </div>`;
  }

  function settings(s, items) {
    const f = (name, label, hint = "", type = "text") => `<label class="yt__field"><span>${label}</span><input name="${name}" type="${type}"${type === "number" ? ' step="0.05" min="0" max="1"' : ""} value="${esc(s[name])}">${hint ? `<small class="muted">${hint}</small>` : ""}</label>`;
    const eleven = items.find((x) => x.id === "elevenlabs"), ready = eleven && !eleven.missing.length;
    return `
      <form data-ytform="settings" data-ytkeep="settings">
        <h3 class="yt__h">Voiceover</h3>
        ${voices ? `<label class="yt__field"><span>Voice</span><select class="adm__select" name="voiceId"><option value="">Pick a voice</option>${voices.map((v) => `<option value="${esc(v.id)}"${v.id === s.voiceId ? " selected" : ""}>${esc(v.name)}</option>`).join("")}</select></label>`
          : `<p>${s.voiceName ? `Voice: <b>${esc(s.voiceName)}</b>` : "No voice picked yet."} ${ready ? `<button class="btn btn--ghost btn--xs" type="button" data-ytvoices>${s.voiceName ? "Change voice" : "Load my ElevenLabs voices"}</button>` : `<span class="muted">Your voices load here once ElevenLabs is set up under Integrations.</span>`}</p>`}
        <div class="yt__three">${f("stability", "Stability", "", "number")}${f("similarity", "Similarity", "", "number")}${f("voiceModel", "Voice model")}</div>
        <h3 class="yt__h">Files and links</h3>
        ${f("folder", "Your gameplay folder", "Where big recordings go when they aren't uploaded here. Claude edits from this folder.")}
        <label class="yt__field"><span>Send approved videos to YouTube automatically</span><select class="adm__select" name="autoUpload"><option value="off"${s.autoUpload === "on" ? "" : " selected"}>Off</option><option value="on"${s.autoUpload === "on" ? " selected" : ""}>On</option></select><small class="muted">Leave this off until YouTube has passed your app's audit. Before that, YouTube locks every video sent this way on private, for good.</small></label>
        ${f("supportLink", "Support link in YouTube descriptions", "Shown as an ad link. Leave empty to leave it out.")}
        <div class="yt__acts yt__save"><button class="btn btn--primary btn--sm" type="submit">Save settings</button><span class="yt__unsaved" data-ytunsaved hidden>Not saved yet</span></div>
      </form>`;
  }

  function integrations(items) {
    const label = { setup: "Needs setup", unchecked: "Not checked yet", connected: "Connected", error: "Not working" }, tone = { setup: "dim", unchecked: "gold", connected: "good", error: "red" };
    return `
      <div class="yt__rows">
        ${items.map((s) => `
          <div class="yt__svc"><div><b>${esc(s.name)}</b> <span class="yt__pill" data-tone="${tone[s.state]}">${label[s.state]}</span>
              <p class="muted">${esc(s.use)}${s.channel ? `. Channel: ${esc(s.channel)}` : ""}${s.note ? `. Last check: ${esc(s.note)}, ${esc(ago(s.at))}` : ""}</p>
              ${s.pc && pcCode ? `<p>Your code, shown once. Copy it, then paste it into the Lucrit Uploader window on your PC. Don't send it to anyone, or in chat.</p><p><code class="yt__code">${esc(pcCode)}</code> <button class="btn btn--primary btn--xs" data-ytpccopy>Copy</button></p>` : ""}
              ${s.missing.length ? `<p class="muted">${s.binding ? `Make an R2 bucket in Cloudflare and connect it as ${s.missing.map((k) => `<code>${esc(k)}</code>`).join("")}` : `Add ${s.missing.map((k) => `<code>${esc(k)}</code>`).join(", ")} as ${s.missing.length === 1 ? "a secret" : "secrets"} in Cloudflare`}, then redeploy.</p>` : ""}</div>
            <div class="yt__acts">${s.pc ? `<button class="btn ${s.state === "setup" ? "btn--primary" : "btn--ghost"} btn--xs" data-ytpc="1">${s.state === "setup" ? "Get a code" : "New code"}</button>${s.state === "setup" ? "" : `<button class="btn btn--ghost btn--xs" data-ytpc="0">Disconnect</button>`}` : s.connect ? `<button class="btn btn--primary btn--xs" data-ytconnect>${s.channel ? "Reconnect" : "Connect YouTube"}</button>` : ""}
            ${s.missing.length || s.pc ? "" : `<button class="btn btn--ghost btn--xs" data-ytcheck="${s.id}">Check</button>`}</div></div>`).join("")}
        <div class="yt__svc"><div><b>Claude</b> <span class="yt__pill" data-tone="blue">In chat</span>
          <p class="muted">Watches the footage, writes everything, makes the thumbnail with your ChatGPT, and edits the video. It runs on your Claude plan, so there's no API key to pay for.</p></div></div>
      </div>
      <p class="muted">Keys are kept in Cloudflare and never sent to this page. It only sees whether one is set and whether the service accepted it.</p>`;
  }

  /* --------------------------------------------------------- new project */

  const execPick = (v) => `<label class="yt__field"><span>Executor used in the video</span><select class="adm__select" name="executor_id"><option value="">Not set</option>${executors.map((x) => `<option value="${esc(x.id)}"${x.id === v ? " selected" : ""}>${esc(x.name)}${x.platforms?.length ? ` (${esc(x.platforms.join(", "))})` : ""}</option>`).join("")}</select></label>`;
  const keylessPick = (v) => `<label class="yt__field"><span>Keyless</span><select class="adm__select" name="keyless">${[["", "Not sure"], ["yes", "Yes, no key"], ["no", "No, needs a key"]].map(([id, l]) => `<option value="${id}"${id === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>`;
  const luaField = (v, ro = "") => `<label class="yt__field"><span>Roblox script${ro ? "" : ` <button class="btn btn--ghost btn--xs" type="button" data-ytlua>Load a file</button>`}</span>
      <textarea class="yt__code" name="script_code" rows="6" spellcheck="false" placeholder="Paste the script, or load a .lua, .luau or .txt file"${ro}>${esc(v)}</textarea></label>
      <input type="file" data-ytluafile accept=".lua,.luau,.txt,.luac,text/plain" hidden>`;

  // What he picks before a video starts. "Post it" stands in for both approvals.
  const POST = [["public", "Public right away"], ["premiere", "Premiere"], ["schedule", "Public at a set time"], ["unlisted", "Unlisted"], ["private", "Private"]];
  const GAPS = [["0", "Public, all at once"], ["15", "Public, 15 minutes apart"], ["30", "Public, 30 minutes apart"], ["60", "Public, 1 hour apart"], ["180", "Public, 3 hours apart"], ["1440", "Public, 1 a day"], ["-1", "Keep them private"]];
  const localTime = (at) => { if (!at) return ""; const d = new Date(at * 1000); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
  const planPick = (name, label, items, v, small = "") => `<label class="yt__field"><span>${label}</span><select class="adm__select" name="${name}">${items.map(([id, l]) => `<option value="${id}"${id === v ? " selected" : ""}>${l}</option>`).join("")}</select>${small ? `<small class="muted">${small}</small>` : ""}</label>`;
  const YESNO = [["yes", "Yes"], ["no", "No"]], yn = (b) => (b ? "yes" : "no");
  function planFields(pl, fresh) {
    const auto = pl.auto ?? fresh, video = pl.video || "public", timed = ["premiere", "schedule"].includes(video);
    return `<div class="yt__three">
        ${planPick("plan_auto", "When it's finished", [["yes", "Post it, don't ask me"], ["no", "Ask me first"]], yn(auto))}
        ${planPick("plan_video", "How the video goes up", POST, video)}
        <label class="yt__field" data-ytplanat${timed ? "" : " hidden"}><span>Date and time</span><input type="datetime-local" name="plan_at" value="${esc(localTime(pl.at))}"><small class="muted">Your time. For a premiere, leave it empty to start as soon as it's ready.</small></label>
        ${planPick("plan_shorts", "The 3 Shorts", GAPS, String(pl.shorts ?? 30), "They start after the full video is up.")}
        ${planPick("plan_notify", "Notify subscribers", YESNO, yn(pl.notify ?? true))}
        ${planPick("plan_montage", "1-minute montage at the end", YESNO, yn(pl.montage ?? true))}
        ${planPick("plan_ai", "Label it as AI-made", [["no", "No"], ["yes", "Yes, label it"]], yn(pl.ai), "Only needed if it shows realistic things that never happened.")}</div>
      <label class="yt__field"><span>Thumbnail idea (optional)</span><textarea name="plan_idea" rows="2" maxlength="600" placeholder="Anything you want in it. Empty: Claude picks something different from the last few.">${esc(pl.idea || "")}</textarea></label>`;
  }
  const planFrom = (form) => {
    const v = (n) => form.elements[n].value, at = v("plan_at") ? Math.round(new Date(v("plan_at")).getTime() / 1000) : 0;
    return { auto: v("plan_auto") === "yes", video: v("plan_video"), at, shorts: Number(v("plan_shorts")), notify: v("plan_notify") === "yes", montage: v("plan_montage") === "yes", ai: v("plan_ai") === "yes", idea: v("plan_idea") };
  };
  const planSays = (pl) => `${POST.find(([id]) => id === pl.video)?.[1] || ""}${pl.at ? `, ${when(pl.at)}` : ""}. Shorts: ${(GAPS.find(([id]) => id === String(pl.shorts))?.[1] || "").toLowerCase()}.`;

  const createView = () => `
      <button class="btn btn--ghost btn--xs" data-ytback>← Studio</button>
      <h3 class="yt__title">New video project</h3>
      <form data-ytform="new" data-ytkeep="new">
        <div class="yt__three">
          <label class="yt__field"><span>Roblox game name</span><input name="game" maxlength="90" placeholder="Leave it empty if a menu screenshot shows it"></label>
          <label class="yt__field"><span>Script name</span><input name="script_name" maxlength="70"></label></div>
        ${luaField("")}
        <div class="yt__three"><label class="yt__field"><span>Special details</span><input name="details" maxlength="300" placeholder="KEYLESS, New Update, Free"></label>${keylessPick("")}${execPick("")}</div>
        <label class="yt__field"><span>Extra instructions (optional)</span><textarea name="instructions" rows="3" maxlength="3000"></textarea></label>
        <h3 class="yt__h">Posting</h3>
        ${planFields({ ...lastPlan, at: 0, idea: "", video: lastPlan.video === "schedule" ? "public" : lastPlan.video }, true)}
        <p class="muted">With "Post it, don't ask me", creating the project is your OK: the script goes on the site and Discord, and the video and Shorts go up the way you picked, with nothing to approve.</p>
        <div class="yt__acts"><button class="btn btn--primary" type="submit">Create project</button><span class="muted">Next you add the gameplay and menu screenshots.</span></div>
      </form>`;

  /* ----------------------------------------------------------- workspace */

  const of = (p, kind) => p.files.filter((f) => f.kind === kind), first = (p, kind) => of(p, kind)[0];
  const src = (f) => `${API}/files/${esc(f.id)}`;
  const removeBtn = (f) => `<button class="btn btn--ghost btn--xs btn--danger" data-ytremove="${esc(f.id)}">Remove</button>`;
  const uploadBtn = (kind, text, accept, many) => `<label class="btn btn--ghost btn--xs${busy ? " is-off" : ""}">${text}<input type="file" data-ytupload="${kind}" accept="${accept}"${many ? " multiple" : ""}${busy ? " disabled" : ""} hidden></label>`;
  const place = (f) => `<span class="yt__loc"><b>${esc(f.name)}</b><span class="muted">${f.stored ? esc(bytes(f.size)) : `In your folder: ${esc(f.location)}`}</span></span>`;

  function tracker(p) {
    return `<ol class="yt__pipe">${p.stages.map((s) => {
      const text = s.error || s.note || (s.state === "progress" ? doing(s) : s.step) || (s.state === "completed" ? "" : s.state === "waiting" ? "Comes after the stage before it" : "");
      return `<li data-state="${s.state}"><span class="yt__n" aria-hidden="true">${s.state === "completed" ? "✓" : s.state === "failed" ? "!" : s.n}</span>
        <div><button data-ytplace="${PLACE[s.id]}">${esc(s.label)}</button>${pill(s.state)}
          ${text ? `<small>${esc(text)}</small>` : ""}
          ${s.state === "progress" ? bar(s.progress || 5) : ""}
          ${s.start && s.state !== "waiting" ? `<small class="muted">Started ${esc(clock(s.start))}${s.end ? ` · done ${esc(clock(s.end))} · ${esc(took(s.start, s.end))}` : ""}</small>` : ""}
          ${s.state === "failed" ? `<button class="btn btn--primary btn--xs" data-ytrun="retry">Try again</button>` : ""}</div></li>`; }).join("")}</ol>`;
  }

  function askBox(item) {
    return asking === item ? `<form class="yt__locform yt__ask" data-ytform="changes" data-item="${item}">
      <input name="note" maxlength="1000" required aria-label="What should change" placeholder="What should change?">
      <button class="btn btn--primary btn--xs" type="submit">Send</button><button class="btn btn--ghost btn--xs" type="button" data-ytask="">Cancel</button></form>` : "";
  }

  function workspace(p) {
    const at = (id) => p.stages.find((s) => s.id === id), now = p.stages.find((s) => s.state !== "completed"), done = Boolean(p.youtubeUrl), ro = done ? " readonly" : "";
    const saveForm = (part, html) => `<form data-ytform="save" data-part="${part}" data-ytkeep="project:${p.id}:${part}">${html}
      ${done && part !== "project" ? "" : `<div class="yt__acts yt__save"><button class="btn btn--primary btn--sm" type="submit">Save</button><span class="yt__unsaved" data-ytunsaved hidden>Not saved yet</span></div>`}</form>`;
    const area = (name, label, rows, v, extra = "") => `<label class="yt__field"><span>${label}${extra}</span><textarea name="${name}" rows="${rows}"${ro}>${esc(v)}</textarea></label>`;
    const line = (name, label, v, extra = "") => `<label class="yt__field"><span>${label}${extra}</span><input name="${name}"${ro} value="${esc(v)}"></label>`;
    const max = (n) => ` <i data-ytcount="${n}"></i>`;
    const redo = (stage, text, has = true) => done || !has ? "" : `<button class="btn btn--ghost btn--xs" data-ytredo="${stage}">${text}</button>`;
    const part = (id, title, html) => `<section class="yt__part" data-ytpart="${id}"><h3 class="yt__h" tabindex="-1">${title}</h3>${html}</section>`;
    const thumb = first(p, "thumbnail"), voice = first(p, "voiceover"), video = first(p, "video"), clips = of(p, "gameplay"), gui = of(p, "gui");
    const running = p.running && now, live = working(p);
    return `
      <button class="btn btn--ghost btn--xs" data-ytback>← Studio</button>
      <header class="yt__phead"><div><h3>${esc(p.name)}</h3>
          <p class="muted">${esc([p.game, p.scriptName].filter(Boolean).join(" · ") || "No game set")} · created ${esc(ago(p.createdAt))}</p></div>
        <div class="yt__acts">${!now ? pill("completed", "Published") : running ? `<button class="btn btn--ghost btn--sm" data-ytrun="pause">Pause</button>`
          : `<button class="btn btn--primary" data-ytrun="start"${busy ? " disabled" : ""}>${now.n > 2 ? "Continue Production" : "Start Production"}</button>`}</div></header>
      <div class="yt__now" data-tone="${now ? STATE[now.state][1] : "good"}"><div><b>${now ? `Stage ${now.n} of ${p.stages.length}: ${esc(now.label)}` : "Published. Every stage is done"}</b>
        <span>${esc(now ? now.error || now.note || (now.state === "progress" ? doing(now) : now.step) || (running ? "Starting" : "Paused") : "")}</span></div>${bar(p.percent)}</div>
      ${live && live !== now ? `<div class="yt__now yt__live" data-tone="blue"><div><b>Working on now: ${esc(live.label)}</b><span>${esc(doing(live))}</span></div>${bar(live.progress)}</div>` : ""}
      ${busy ? `<p class="yt__busy" role="status">${esc(busy.label)} ${bar(busy.pct)}</p>` : ""}
      <div class="yt__work"><div>${tracker(p)}</div>
        <aside><h3 class="yt__h">Activity</h3>${p.log.length ? logList(p.log.slice(0, 40), false) : `<p class="muted">Nothing yet.</p>`}</aside></div>

      ${part("inputs", "Gameplay, script and menu", `
        <div class="yt__files">
          <div class="yt__file" data-ytfile="gameplay"><h4>Gameplay video</h4>
            ${clips.map((f) => `<div class="yt__clip">${f.stored ? `<video controls preload="metadata" src="${src(f)}"></video>` : ""}${place(f)}${done ? "" : removeBtn(f)}</div>`).join("") || `<p class="muted">Not added yet.</p>`}
            ${clips.length ? `<p class="muted">${of(p, "frames").length ? `${of(p, "frames").length} sheets of frames saved for Claude to study` : "No frames saved. Claude can still watch the clips in your folder"}</p>` : ""}
            ${done ? "" : `<div class="yt__acts">${bigFiles ? uploadBtn("gameplay", clips.length ? "Upload more" : "Upload videos", "video/*", true) : ""}
              <label class="btn btn--ghost btn--xs${busy ? " is-off" : ""}">Pick from my folder<input type="file" data-ytfolder accept="video/*" multiple${busy ? " disabled" : ""} hidden></label></div>
            <p class="muted">${bigFiles ? "Uploads keep the original here. " : ""}"Pick from my folder" leaves the video on your PC and only saves frames from it. Folder: ${esc(folder)}</p>`}</div>
          <div class="yt__file" data-ytfile="gui"><h4>Menu screenshots</h4>
            ${gui.length ? `<div class="yt__shots">${gui.map((f) => `<figure><a href="${src(f)}" target="_blank" rel="noopener"><img src="${src(f)}" alt="${esc(f.name)}"></a>${done ? "" : removeBtn(f)}</figure>`).join("")}</div>` : `<p class="muted">Not added yet. They make the thumbnail's menu accurate.</p>`}
            ${done || gui.length >= 8 ? "" : `<div class="yt__acts">${uploadBtn("gui", gui.length ? "Add more" : "Upload", "image/png,image/jpeg,image/webp", true)}</div>`}</div>
        </div>
        ${saveForm("inputs", `${luaField(p.scriptCode, ro)}
          <div class="yt__three">${line("game", "Roblox game name", p.game)}${line("script_name", "Script name", p.scriptName, max(70))}${line("details", "Special details", p.details)}${keylessPick(p.keyless)}${execPick(p.executorId)}
            <label class="yt__field"><span>Website category</span><select class="adm__select" name="category">${[["", "Farming (default)"], ...CATEGORIES.filter((c) => c.id !== "all" && c.id !== "farming").map((c) => [c.id, c.label])].map(([id, l]) => `<option value="${esc(id)}"${id === p.category || (id === "" && p.category === "farming") ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label></div>
          ${area("instructions", "Extra instructions", 2, p.instructions)}`)}`)}

      ${part("analysis", "What Claude found", `
        ${p.facts.features?.length ? `<div class="yt__scroll"><table class="rows"><thead><tr><th>Feature</th><th>Where it was confirmed</th><th>In the footage</th></tr></thead><tbody>${p.facts.features.map((f) => `<tr><td><b>${esc(f.name)}</b></td><td>${esc(f.evidence)}</td><td class="muted">${esc(f.shown_at || "Not shown")}</td></tr>`).join("")}</tbody></table></div>` : ""}
        ${saveForm("analysis", `${area("features", "Confirmed features, one per line. Only these get advertised", 7, p.features)}${area("analysis", "Project summary", 6, p.analysis)}`)}
        <div class="yt__acts yt__below">${redo("analyze", "Analyze again", Boolean(p.analysis))}</div>`)}

      ${part("plan", "Posting", done ? `<p class="muted">${p.plan.video ? esc(planSays(p.plan)) : "Approved by hand."}</p>` : `<form data-ytform="plan" data-ytkeep="project:${p.id}:plan">
        ${p.plan.auto ? `<p>${pill("completed", "Posts without asking")} <span class="muted">${esc(planSays(p.plan))}</span></p>` : ""}${planFields(p.plan, false)}
        <div class="yt__acts yt__save"><button class="btn btn--primary btn--sm" type="submit">Save</button><span class="yt__unsaved" data-ytunsaved hidden>Not saved yet</span></div></form>`)}

      ${part("thumbnail", "Thumbnail", `
        ${thumb ? `<img class="yt__big" src="${src(thumb)}" alt="Thumbnail for ${esc(p.name)}">` : `<p class="muted">Not made yet. One thumbnail is used for the website and YouTube.</p>`}
        ${done ? "" : `<div class="yt__acts yt__below">
          ${thumb && p.review.thumbnail?.state === "approved" ? pill("completed", "Approved") : thumb ? `<button class="btn btn--primary btn--sm" data-ytapprove>${p.listingId ? "Approve" : "Approve and publish the listing"}</button>` : ""}
          ${thumb ? `<button class="btn btn--ghost btn--sm" data-ytask="thumbnail">Ask for changes</button>` : ""}
          ${uploadBtn("thumbnail", thumb ? "Replace" : "Upload my own", "image/png,image/jpeg,image/webp")}${redo("thumbnail", "Make a new one", Boolean(thumb))}
          ${thumb ? `<a class="btn btn--ghost btn--xs" href="${src(thumb)}" download="thumbnail.jpg">Download</a>` : ""}</div>${askBox("thumbnail")}
          ${thumb && !p.listingId && p.review.thumbnail?.state !== "approved" ? `<p class="muted">Check every word in it. Once you approve it and the website description is written, the script goes live on Lucrit Scripts.</p>` : ""}`}
        ${saveForm("thumb", area("thumb_prompt", "Thumbnail prompt", 7, p.thumbPrompt))}`)}

      ${part("listing", "Website listing", `
        ${saveForm("listing", area("web_descr", "Website description", 9, p.webDescr, max("words")))}
        ${p.listingId ? `<p>${p.listingUrl ? `<a href="${esc(p.listingUrl)}" target="_blank" rel="noopener noreferrer">${esc(p.listingUrl)}</a> ${pill("completed", "Live")}` : pill("progress", "Checking the page")}</p>`
          : `<div class="yt__acts yt__below">${redo("web_descr", "Write it again", Boolean(p.webDescr))}</div>
            <form class="yt__locform" data-ytform="link"><input name="url" required aria-label="Page of a script that's already on the site" placeholder="Already on the site? Paste its page link"><button class="btn btn--ghost btn--xs" type="submit">Link it</button></form>`}`)}

      ${part("voice", "Narration and voiceover", `
        ${saveForm("voice", `${area("script_text", "Narration script", 12, p.scriptText, max(9500))}${area("voice_prompt", "How it should sound", 2, p.voicePrompt)}`)}
        <div class="yt__file yt__below" data-ytfile="voiceover"><h4>Voiceover</h4>
          ${voice ? `<audio controls preload="metadata" src="${src(voice)}"></audio>${place(voice)}` : `<p class="muted">Not made yet.</p>`}
          ${voice && at("voiceover").state !== "completed" && at("narration").state === "completed" ? `<p class="yt__bad">The narration changed since this was made.</p>` : ""}
          ${done ? "" : `<div class="yt__acts">${redo("narration", "Write the narration again", Boolean(p.scriptText))}${redo("voiceover", "Make the voiceover again", Boolean(voice))}${uploadBtn("voiceover", voice ? "Replace" : "Upload my own", "audio/*")}</div>`}</div>`)}

      ${part("video", "Final video", `<div class="yt__file" data-ytfile="video">
          ${video ? `${video.stored ? `<video class="yt__big" controls preload="metadata" src="${src(video)}"></video>` : ""}${place(video)}` : `<p class="muted">Not edited yet. Claude edits it in chat once the voiceover is ready.</p>`}
          ${done ? "" : `<div class="yt__acts">${bigFiles ? uploadBtn("video", video ? "Replace" : "Upload a finished video", "video/*") : ""}${redo("edit", "Edit it again", Boolean(video))}</div>
          <form class="yt__locform" data-ytform="location"><input name="location" maxlength="500" required aria-label="Where the final video is" placeholder="Or where it is on your PC: C:\\Users\\…"><button class="btn btn--ghost btn--xs" type="submit">Save</button></form>`}</div>`)}

      ${part("shorts", "Shorts", `<div class="yt__file" data-ytfile="short">
          <h4>${of(p, "short").length} of 3 made</h4>
          ${of(p, "short").length ? of(p, "short").map(place).join("") : `<p class="muted">None yet. Claude makes 3 Shorts in chat for every video, to promote it.</p>`}</div>`)}

      ${part("details", "YouTube title, description and tags", `${saveForm("details", `
        ${line("yt_title", "YouTube title", p.ytTitle, max(100))}${area("yt_descr", "YouTube description", 12, p.ytDescr, max(5000))}
        <p class="muted yt__hint">${p.listingUrl ? `It has to include ${esc(p.listingUrl)}` : "Write {{LISTING_URL}} where the website link goes. It's filled in once the listing is live."}</p>
        ${area("yt_tags", "Tags, separated by commas", 3, p.ytTags, max(500))}${line("yt_hashtags", "Hashtags", p.ytHashtags)}`)}
        <div class="yt__acts yt__below">${redo("metadata", "Write them again", Boolean(p.ytTitle))}</div>`)}

      ${part("review", "Final review and YouTube", reviewBox(p, now, thumb, video))}
      ${part("project", "Project", `<form data-ytform="save" data-part="project" data-ytkeep="project:${p.id}:project">
        ${line("name", "Project name", p.name)}<label class="yt__field"><span>Notes</span><textarea name="notes" rows="3">${esc(p.notes)}</textarea></label>
        <div class="yt__acts yt__save"><button class="btn btn--primary btn--sm" type="submit">Save</button><span class="yt__unsaved" data-ytunsaved hidden>Not saved yet</span></div></form>
        <div class="yt__acts yt__danger"><button class="btn btn--ghost btn--xs btn--danger" data-ytdelete>Delete project</button></div>`)}`;
  }

  function reviewBox(p, now, thumb, video) {
    const pub = p.checks;
    if (p.youtubeUrl) return `<p><a href="${esc(p.youtubeUrl)}" target="_blank" rel="noopener noreferrer">${esc(p.youtubeUrl)}</a> ${!now ? pill("completed", "Both pages are live") : now.state === "failed" ? pill("failed") : pill("progress", "Checking")}</p>
      ${now?.state === "failed" ? `<p>${esc(now.error)}</p>` : ""}${pub.youtube ? `<p class="muted">Website: ${esc(pub.listing.note)}. YouTube: ${esc(pub.youtube.note)}. Checked ${esc(ago(pub.youtube.at))}.</p>` : ""}
      <p class="muted">End screens and cards can only be added in YouTube Studio. Ask Claude in chat to add your usual ones.</p>`;
    const paste = `<form class="yt__locform" data-ytform="link"><input name="url" required aria-label="YouTube link" placeholder="Uploaded it yourself? Paste the YouTube link"><button class="btn btn--ghost btn--xs" type="submit">Add link</button></form>`;
    if (p.approvedAt) return `<p>${pill("completed", "Approved")} <span class="muted">Goes to YouTube as ${esc(p.visibility)}.</span></p>${now?.id === "upload" ? `<p>${esc(now.error || now.note || now.step || "Uploading")}</p>` : ""}${paste}`;
    if (now?.id !== "approval" && p.plan.auto) return `<p>${pill("completed", "Approved ahead of time")} <span class="muted">${esc(planSays(p.plan))} There's nothing to approve here.</span></p>${paste}`;
    if (now?.id !== "approval") return `<p class="muted">The final check opens when the video, thumbnail and YouTube text are done. Nothing goes on YouTube before you approve it here.</p>`;
    return `<div class="yt__two2"><div>${video?.stored ? `<video class="yt__big" controls preload="metadata" src="${src(video)}"></video>` : `<p class="muted">Final video: ${esc(video?.location || "")}</p>`}</div>
        <div>${thumb ? `<img class="yt__big" src="${src(thumb)}" alt="Thumbnail">` : ""}</div></div>
      <h4>${esc(p.ytTitle)}</h4><pre class="yt__pre">${esc(p.ytDescr)}</pre><p class="muted">Tags: ${esc(p.ytTags)}</p>
      <p>Website: <a href="${esc(p.listingUrl)}" target="_blank" rel="noopener noreferrer">${esc(p.listingUrl)}</a></p>
      <form data-ytform="approve"><div class="yt__three">
        <label class="yt__field"><span>Who can see it</span><select class="adm__select" name="visibility" required><option value="public" selected>Public</option><option value="unlisted">Unlisted</option><option value="private">Private</option></select></label>
        <label class="yt__field"><span>Does it use AI to show realistic things that didn't happen?</span><select class="adm__select" name="ai" required><option value="">Pick one</option><option value="no">No</option><option value="yes">Yes, label it</option></select><small class="muted">YouTube asks this for every video. Yes adds a label.</small></label></div>
        <div class="yt__acts"><button class="btn btn--primary" type="submit">Approve and send to YouTube</button><button class="btn btn--ghost btn--sm" type="button" data-ytask="package">Ask for changes</button></div></form>${askBox("package")}`;
  }

  /* ------------------------------------------------------------- drawing */

  async function draw({ fresh = true } = {}) {
    const mine = ++turn;
    keepTyping();
    let html = "";
    const need = async (path) => {
      const r = await get(API + path);
      if (mine !== turn) throw null;
      if (locked(r)) throw null;
      if (!r.ok) throw new Error(r.error || "That didn't load.");
      return r.data;
    };
    const loadList = async () => { const d = await need("/projects"); list = d.projects; executors = d.executors; bigFiles = d.bigFiles; helper = d.helper; lastPlan = d.lastPlan || {}; };
    try {
      if (open) {
        if (!executors.length || !folder) { await loadList(); folder = (await need("/settings")).folder; }
        if (fresh) open = await need(`/projects/${open.id}`);
        html = workspace(open);
      } else if (creating) { if (!executors.length) await loadList(); html = createView(); }
      else if (section === "profile") html = profileView(await need(`/profile${version ? `?v=${version}` : ""}`));
      else if (section === "settings") html = settings(await need("/settings"), await need("/integrations"));
      else if (section === "integrations") html = integrations(await need("/integrations"));
      else if (section === "log") { const l = await need("/log"); html = l.length ? logList(l, true) + `<p class="muted">The newest 300 events.</p>` : empty("No activity yet", "Everything that happens to a project is recorded here."); }
      else { await loadList(); html = section === "history" ? history() : studio(await need("/log")); }
    } catch (e) {
      if (!e) return;
      html = `<p class="note note--warn">${esc(e.message)}</p><button class="btn btn--ghost btn--sm" data-ytretry>Try again</button>`;
    }
    if (!root?.isConnected) return;
    keepTyping();
    // A video or voiceover that is playing isn't thrown away by a progress update.
    const focus = document.activeElement?.closest?.("form[data-ytkeep]") && root.contains(document.activeElement) ? [document.activeElement.closest("form").dataset.ytkeep, document.activeElement.name, document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    root.innerHTML = `
      <nav class="adm__pills yt__nav" aria-label="YT Automation sections">
        ${SECTIONS.map(([id, label]) => `<button class="adm__pill${section === id ? " is-on" : ""}" data-ytsection="${id}"${section === id ? ' aria-current="page"' : ""}>${esc(label)}</button>`).join("")}</nav>
      <div class="yt__main">${html}</div>`;
    putBackTyping();
    if (focus) { const f = root.querySelector(`form[data-ytkeep="${focus[0]}"] [name="${focus[1]}"]`); if (f) { f.focus({ preventScroll: true }); try { f.setSelectionRange(focus[2], focus[3]); } catch { /* selects have none */ } } }
    watch();
  }

  /**
   * While a project is running and on screen, this page moves it along and
   * shows how far it is. Pages has no timer of its own; when nobody is looking,
   * the studio-cron Worker does the same.
   */
  function watch() {
    clearTimeout(timer);
    if (!root?.isConnected) return;
    const wait = window.__ytPoll || 4000;
    if (!open) {
      if (section !== "studio" || creating) return;
      timer = setTimeout(async () => {
        const mine = turn, r = await get(`${API}/projects`).catch(() => null);
        if (!root?.isConnected || open || creating || section !== "studio" || mine !== turn) return;
        if (r && locked(r)) return;
        const sig = (ps) => JSON.stringify(ps.map((p) => [p.id, p.rev, p.running, p.stages]));
        if (r?.ok && (sig(r.data.projects) !== sig(list) || r.data.helper !== helper)) return draw();
        watch();
      }, wait);
      return;
    }
    if (open.stages?.every((s) => s.state === "completed")) return;
    timer = setTimeout(async () => {
      if (!root?.isConnected || !open) return;
      const id = open.id, now = open.stages.find((s) => s.state !== "completed");
      if (open.running && !ticking && now && !["failed", "review"].includes(now.state) && !now.at && !busy) {
        ticking = true;
        send(`${API}/projects/${id}/run`, "POST", { action: "tick" }).catch(() => {}).finally(() => { ticking = false; });
      }
      const r = await get(`${API}/projects/${id}`).catch(() => null);
      if (!root?.isConnected || open?.id !== id) return;
      if (r && locked(r)) return;
      const playing = [...root.querySelectorAll("video, audio")].some((m) => !m.paused);
      if (r?.ok && !playing && (r.data.rev !== open.rev || JSON.stringify(r.data.stages) !== JSON.stringify(open.stages) || r.data.log[0]?.id !== open.log[0]?.id || r.data.running !== open.running)) { open = r.data; return draw({ fresh: false }); }
      watch();
    }, wait);
  }

  /** Runs one change, then draws exactly what the server answered. */
  async function act(path, body, okText, { method = "POST", btn, keep = "" } = {}) {
    if (btn) btn.disabled = true;
    const r = await send(API + path, method, body);
    if (locked(r)) return null;
    if (!r.ok) { if (btn) btn.disabled = false; toast(r.error || "That didn't work", "warn"); return null; }
    if (keep) { drafts.delete(keep); root.querySelector(`form[data-ytkeep="${keep}"]`)?.removeAttribute("data-ytkeep"); }
    if (okText) toast(okText);
    return r.data || {};
  }
  const unsaved = (id) => { keepTyping(); return [...drafts.keys()].some((k) => k.startsWith(`project:${id}:`)); };
  const show = (p) => { if (p?.id) { open = p; draw({ fresh: false }); } };

  /* --------------------------------------------------------------- files */

  let drawn = 0;
  function say(label, pct) {
    busy = { label, pct: Math.round(pct) };
    const el = root?.querySelector(".yt__busy");
    if (el) el.innerHTML = `${esc(label)} ${bar(busy.pct)}`;
    else if (Date.now() - drawn > 300) { drawn = Date.now(); draw({ fresh: false }); }
  }
  const check = (r) => { if (locked(r)) throw null; if (!r.ok) throw new Error(r.error || "The upload failed. Try again."); return r.data; };
  const b64 = (blob) => new Promise((yes, no) => { const fr = new FileReader(); fr.onload = () => yes(String(fr.result).split(",")[1]); fr.onerror = () => no(new Error("That file couldn't be read.")); fr.readAsDataURL(blob); });

  /** A small file, into the database in pieces. */
  async function sendSmall(id, kind, blob, name, mime) {
    const { fileId, chunk, chunks } = check(await send(`${API}/projects/${id}/files`, "POST", { kind, name, mime, size: blob.size }));
    for (let n = 0; n < chunks; n++) {
      const res = await fetch(`${API}/files/${fileId}/chunk?n=${n}`, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "text/plain" }, body: await b64(blob.slice(n * chunk, (n + 1) * chunk)) });
      check({ status: res.status, ...(await res.json()) });
    }
  }
  /** A video, into storage in parts. Parts that arrived before are skipped, and a dropped one is sent again. */
  async function sendBig(id, kind, file) {
    const mime = file.type || (/\.mkv$/i.test(file.name) ? "video/x-matroska" : "video/mp4");
    const up = check(await send(`${API}/projects/${id}/files`, "POST", { kind, name: file.name, mime, size: file.size }));
    const todo = Array.from({ length: up.parts }, (_, n) => n).filter((n) => !up.have.includes(n));
    let sent = up.parts - todo.length;
    if (sent) toast(`Going on from ${Math.round((sent / up.parts) * 100)}%`);
    const head = { "X-Upload-Token": up.token };
    const one = async () => {
      for (let n; (n = todo.shift()) !== undefined;) {
        for (let tries = 0; ; tries++) {
          try {
            const res = await fetch(`${API}/files/${up.fileId}/part?n=${n}`, { method: "PUT", credentials: "same-origin", headers: head, body: file.slice(n * up.part, (n + 1) * up.part) });
            const j = await res.json();
            if (res.ok && j.ok) break;
            if (res.status < 500 || tries > 4) throw Object.assign(new Error(j.error || "The upload stopped."), { stop: true });
          } catch (e) { if (e.stop || tries > 4) throw new Error(e.stop ? e.message : "The connection dropped. Pick the same video again and it goes on from here."); }
          await new Promise((r) => setTimeout(r, 1000 * 2 ** tries));
        }
        say(`Uploading ${file.name}`, (++sent / up.parts) * 100);
      }
    };
    await Promise.all([one(), one(), one()]);
    const res = await fetch(`${API}/files/${up.fileId}/finish`, { method: "POST", credentials: "same-origin", headers: head });
    check({ status: res.status, ...(await res.json()) });
  }

  async function take(kind, files, { local = false } = {}) {
    if (!files.length || busy) return;
    const id = open.id, warn = [];
    keepTyping();
    try {
      let n = 0;
      for (const file of files) {
        const tag = files.length > 1 ? ` (${++n} of ${files.length})` : "";
        if (kind === "gameplay") {
          say(`Reading ${file.name}${tag}`, 1);
          let clip = null;
          try { clip = await readClip(file, (p) => say(`Reading ${file.name}${tag}`, p)); } catch (e) { warn.push(`${file.name}: ${e.message}`); }
          // Frames are extras: if they can't be saved, the video still is. (A locked panel throws null and stops here.)
          if (clip) try { for (const x of clip) await sendSmall(id, x.kind, x.blob, x.name, "image/jpeg"); } catch (e) { if (!e) throw e; }
          if (local) check(await send(`${API}/projects/${id}/files`, "POST", { kind, name: file.name, location: `${folder.replace(/[\\/]+$/, "")}\\${file.name}` }));
          else await sendBig(id, kind, file);
        } else if (kind === "video") { say(`Uploading ${file.name}`, 1); await sendBig(id, kind, file); }
        else if (kind === "voiceover") { say("Uploading the voiceover", 40); await sendSmall(id, kind, file, file.name, file.type); }
        else { say(kind === "gui" ? `Saving the screenshot${tag}` : "Saving the thumbnail", 40); await sendSmall(id, kind, await (kind === "gui" ? fitShot(file) : fitThumb(file)), file.name.replace(/\.\w+$/, "") + ".jpg", "image/jpeg"); }
      }
      busy = null;
      toast(warn[0] || "Saved", warn.length ? "warn" : undefined);
    } catch (e) { busy = null; if (e) toast(e.message, "warn"); }
    if (open?.id === id) draw();
  }

  /* -------------------------------------------------------- interactions */

  function go(to) { keepTyping(); clearTimeout(timer); open = null; creating = false; asking = null; version = 0; section = to; draw(); }

  async function onClick(e) {
    const t = (attr) => e.target.closest(`[${attr}]`);
    let b;
    if ((b = t("data-ytsection"))) return go(b.dataset.ytsection);
    if ((b = t("data-ythelper"))) { const on = b.dataset.ythelper === "1"; const r = await act("/helper", { on }, on ? "Live updates are on" : "Live updates are off", { btn: b }); if (r) draw(); return; }
    if (t("data-ytnew")) { creating = true; return draw(); }
    if ((b = t("data-ytopen"))) { keepTyping(); open = { id: b.dataset.ytopen }; asking = null; return draw(); }
    if (t("data-ytback")) return go(section === "history" ? "history" : "studio");
    if (t("data-ytretry")) return draw();
    if ((b = t("data-ytversion"))) { keepTyping(); version = Number(b.dataset.ytversion); return draw(); }
    if ((b = t("data-ytask"))) { asking = b.dataset.ytask || null; await draw({ fresh: false }); root.querySelector(".yt__ask input")?.focus(); return; }
    if ((b = t("data-ytplace"))) { const h = root.querySelector(`[data-ytpart="${b.dataset.ytplace}"] h3`); h.scrollIntoView({ block: "start" }); return h.focus({ preventScroll: true }); }
    if (t("data-ytlua")) return root.querySelector("[data-ytluafile]").click();
    if (t("data-ytvoices")) { b = t("data-ytvoices"); b.disabled = true; const r = await get(API + "/voices"); if (locked(r)) return; if (!r.ok) { b.disabled = false; return toast(r.error, "warn"); } voices = r.data; return draw(); }
    if ((b = t("data-ytcheck"))) { b.disabled = true; b.textContent = "Checking…"; await act("/integrations", { id: b.dataset.ytcheck }, ""); return draw(); }
    if ((b = t("data-ytpc"))) {
      const on = b.dataset.ytpc === "1";
      if (!on && !confirm("Disconnect the uploader on your PC?")) return;
      const r = await act("/pc", { on }, on ? "" : "Disconnected", { btn: b });
      if (r) { pcCode = r.code; await draw(); pcCode = ""; } return;
    }
    if ((b = t("data-ytpccopy"))) { await navigator.clipboard.writeText(root.querySelector(".yt__code").textContent); toast("Copied"); return; }
    if ((b = t("data-ytconnect"))) { const r = await act("/youtube/connect", {}, "", { btn: b }); if (r?.url?.startsWith("https://accounts.google.com/")) location.assign(r.url); return; }
    if (!open) return;
    if ((b = t("data-ytrun"))) {
      if (b.dataset.ytrun === "start" && unsaved(open.id)) return toast("Save your changes first.", "warn");
      return show(await act(`/projects/${open.id}/run`, { action: b.dataset.ytrun }, { start: "Production started", pause: "Paused", retry: "Trying again" }[b.dataset.ytrun], { btn: b }));
    }
    if ((b = t("data-ytredo"))) {
      if (unsaved(open.id)) return toast("Save your changes first.", "warn");
      if (!confirm("Make this again? What's there now is replaced.")) return;
      return show(await act(`/projects/${open.id}/run`, { action: "redo", stage: b.dataset.ytredo }, "On it", { btn: b }));
    }
    if ((b = t("data-ytapprove"))) {
      if (!open.listingId && !confirm("Approve this thumbnail?\n\nThe script is then published on Lucrit Scripts and posted to your Discord.")) return;
      return show(await act(`/projects/${open.id}/review`, { item: "thumbnail", decision: "approve", rev: open.rev }, "Thumbnail approved", { btn: b }));
    }
    if ((b = t("data-ytremove"))) { if (!confirm("Remove this file from the project?")) return; return show(await act(`/files/${b.dataset.ytremove}`, undefined, "Removed", { method: "DELETE", btn: b })); }
    if ((b = t("data-ytdelete"))) {
      if (!confirm(`Delete "${open.name}"?\n\nEverything saved in it is deleted for good. The website listing, the YouTube video and files on your PC aren't touched.`)) return;
      if (await act(`/projects/${open.id}`, undefined, "Project deleted", { method: "DELETE", btn: b })) {
        for (const f of root.querySelectorAll("form[data-ytkeep]")) { drafts.delete(f.dataset.ytkeep); f.removeAttribute("data-ytkeep"); }
        go("studio");
      }
    }
  }

  async function onSubmit(e) {
    const form = e.target.closest("[data-ytform]");
    if (!form) return;
    e.preventDefault();
    const btn = form.querySelector("button[type=submit]"), v = (n) => form.elements[n]?.value ?? "", kind = form.dataset.ytform, P = open && `/projects/${open.id}`;
    if (kind === "new") {
      const body = { plan: planFrom(form) }; for (const f of form.querySelectorAll("[name]")) if (!f.name.startsWith("plan_")) body[f.name] = f.value;
      const p = await act("/projects", body, "Project created", { btn, keep: "new" });
      if (p) { creating = false; show(p); }
    } else if (kind === "save") {
      const body = { rev: open.rev };
      for (const f of form.querySelectorAll("[name]")) if (!f.readOnly && !f.disabled && f.value !== was(f)) body[f.name] = f.value;
      show(await act(P, body, "Saved", { btn, keep: form.dataset.ytkeep }));
    } else if (kind === "plan") {
      const plan = planFrom(form);
      if (plan.auto && !open.plan.auto && !confirm(`Post this one without asking you again?\n\n${planSays(plan)}${open.listingId ? "" : " The script also goes on the site and Discord."}`)) return;
      show(await act(P, { rev: open.rev, plan }, "Posting plan saved", { btn, keep: form.dataset.ytkeep }));
    } else if (kind === "location") show(await act(`${P}/files`, { kind: "video", location: v("location") }, "Saved", { btn }));
    else if (kind === "link") show(await act(`${P}/link`, { url: v("url") }, "Linked", { btn }));
    else if (kind === "changes") { const p = await act(`${P}/review`, { item: form.dataset.item, decision: "changes", note: v("note"), rev: open.rev }, "Sent back", { btn }); if (p) { asking = null; show(p); } }
    else if (kind === "approve") {
      if (unsaved(open.id)) return toast("Save your changes first, so you approve what's saved.", "warn");
      if (!confirm(`Send this video to YouTube as ${v("visibility")}?`)) return;
      show(await act(`${P}/review`, { item: "package", decision: "approve", visibility: v("visibility"), aiLabel: v("ai") === "yes", rev: open.rev }, "Approved", { btn }));
    } else if (kind === "settings") {
      const body = {}; for (const f of form.querySelectorAll("[name]")) body[f.name] = f.value;
      if (voices) body.voiceName = voices.find((x) => x.id === body.voiceId)?.name || "";
      if (await act("/settings", body, "Settings saved", { btn, keep: "settings" })) { voices = null; folder = ""; draw(); }
    } else if (kind === "profile") {
      const data = {}, old = version;
      for (const [k] of PROFILE) data[k] = v(k);
      if (await act("/profile", { base: Number(form.dataset.base), data, note: old ? `Restored version ${old}` : v("note") }, old ? `Version ${old} restored` : "Saved as a new version", { btn, keep: "profile" })) { version = 0; draw(); }
    }
  }

  function onInput(e) {
    if (e.target.matches("[data-ytfind]")) {
      find = e.target.value;
      const holder = document.createElement("div");
      holder.innerHTML = history();
      root.querySelector("[data-ytlist]").innerHTML = holder.querySelector("[data-ytlist]").innerHTML;
      return;
    }
    const form = e.target.closest("form[data-ytkeep]");
    if (!form) return;
    form.querySelector("[data-ytunsaved]")?.removeAttribute("hidden");
    const c = e.target.closest("label")?.querySelector("[data-ytcount]");
    if (c) count(c);
  }

  function onChange(e) {
    const m = (s) => e.target.matches(s);
    if (m("[name=plan_video]")) e.target.form.querySelector("[data-ytplanat]").hidden = !["premiere", "schedule"].includes(e.target.value);
    if (m("[data-ytupload]")) take(e.target.dataset.ytupload, [...e.target.files]);
    else if (m("[data-ytfolder]")) take("gameplay", [...e.target.files], { local: true });
    else if (m("[data-ytluafile]")) {
      const file = e.target.files[0], box = root.querySelector("[name=script_code]");
      if (!file) return;
      if (file.size > 200000) return toast("That script is too large.", "warn");
      file.text().then((text) => { box.value = text; box.dispatchEvent(new Event("input", { bubbles: true })); });
    }
  }

  return {
    mount(el) {
      keepTyping();   // the last screen, if admin.js redrew the sheet under it
      root = el;
      root.innerHTML = `<p class="muted">Loading…</p>`;
      root.addEventListener("click", onClick);
      root.addEventListener("submit", onSubmit);
      root.addEventListener("input", onInput);
      root.addEventListener("change", onChange);
      draw();
    },
  };
}
