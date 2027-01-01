// /admin → YT Automation → AI Production Studio (30 Dec 2026): the 14 stages,
// what each one waits for, resuming, retries, big uploads, approvals and the
// page. Every outside service is a stand-in here; none is really called.
import crypto from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import worker from "../_worker.js";
import { CHROME, freshEnv, serve, counter } from "./harness.mjs";

const PORT = 8173, AT = `http://localhost:${PORT}`;
const { check, done } = counter();
const derive = (p) => crypto.pbkdf2Sync(p, Buffer.from("lucrit-admin-v1", "utf8"), 310000, 32, "sha256").toString("hex");
const hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
const env = freshEnv(worker, { SITE_URL: "https://lucritscripts.site", ADMIN_PASS_HASH: hex(derive("open-sesame")) });

/* ── stand-ins ── */
const r2 = new Map(), ups = new Map();
const R2 = {
  async createMultipartUpload(key) { const uploadId = "u" + ups.size; ups.set(uploadId, new Map()); return { key, uploadId }; },
  resumeMultipartUpload(key, uploadId) {
    return { async uploadPart(n, body) { ups.get(uploadId).set(n, Buffer.from(await new Response(body).arrayBuffer())); return { etag: `e${n}` }; },
      async complete(parts) { r2.set(key, Buffer.concat(parts.map((p) => ups.get(uploadId).get(p.partNumber)))); ups.delete(uploadId); return { size: r2.get(key).length }; },
      async abort() { ups.delete(uploadId); } };
  },
  async put(k, v) { r2.set(k, Buffer.from(v)); }, async delete(k) { r2.delete(k); },
  async get(k, o) { const b = r2.get(k); if (!b) return null; const x = o?.range ? b.subarray(o.range.offset, o.range.offset + o.range.length) : b; return { body: new Response(x).body, text: async () => x.toString() }; },
};
const jpg = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=purple:s=1280x720", "-frames:v", "1", "-f", "mjpeg", "-"]);
const mp3 = crypto.randomBytes(900001);
const realFetch = globalThis.fetch;
const S = { claude: [], openai: [], eleven: [], yt: [], fail: {}, privacy: "", feed: "", got: Buffer.alloc(0), dropAt: 0, oembed: 200, dc: [] };
const J = (o, status = 200, h = {}) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", ...h } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), body = typeof init.body === "string" ? init.body : null;
  if (/anthropic|openai/.test(u)) { S.claude.push(u); return J({}, 500); }
  if (u.startsWith("https://api.elevenlabs.io/v1/text-to-speech")) { S.eleven.push({ u, key: init.headers["xi-api-key"], ...JSON.parse(body) }); return new Response(mp3, { headers: { "Content-Type": "audio/mpeg" } }); }
  if (u.startsWith("https://api.elevenlabs.io/v2/voices")) return J({ voices: [{ voice_id: "vJarn", name: "Jarnathan", secret: "x" }] });
  if (u.startsWith("https://api.elevenlabs.io/")) return J({}, S.fail.eleven ? 401 : 200);
  if (u === "https://oauth2.googleapis.com/token") { const f = Object.fromEntries(new URLSearchParams(init.body)); S.yt.push(["token", f.grant_type, f.refresh_token || f.code]); return J({ access_token: "at", refresh_token: "rt-secret" }); }
  if (u.includes("/youtube/v3/channels")) return J({ items: [{ snippet: { title: "Lucrit Scripts" } }] });
  if (u.includes("/upload/youtube/v3/videos")) { S.yt.push(["open", JSON.parse(body), init.headers["X-Upload-Content-Length"]]); return new Response("{}", { headers: { Location: "https://www.googleapis.com/upload/session/1" } }); }
  if (u === "https://www.googleapis.com/upload/session/1") {
    const range = init.headers["Content-Range"], total = Number(range.split("/")[1]);
    if (!range.startsWith("bytes */")) {
      const at = Number(range.match(/bytes (\d+)/)[1]);
      if (at !== S.got.length) return new Response("", { status: 400 });
      if (S.dropAt && at >= S.dropAt) { S.dropAt = 0; return new Response("", { status: 503 }); }
      S.got = Buffer.concat([S.got, Buffer.from(await new Response(init.body).arrayBuffer())]);
    }
    return S.got.length === total ? J({ id: "NEWvideo123" }) : new Response("", { status: 308, headers: S.got.length ? { Range: `bytes=0-${S.got.length - 1}` } : {} });
  }
  if (u.includes("/thumbnails/set")) { S.yt.push(["thumb", u, init.headers["Content-Type"], init.body.length]); return J({}); }
  if (u.includes("/youtube/v3/videos?")) return J({ items: [{ status: { uploadStatus: "processed", privacyStatus: S.privacy || "public" }, snippet: { title: "T" } }] });
  if (u.startsWith("https://www.youtube.com/oembed")) return J({ title: "T" }, S.oembed);
  if (u.startsWith("https://www.youtube.com/feeds")) return S.feed ? new Response(S.feed) : new Response("", { status: 500 });
  if (u.startsWith("https://discord.com/api/v10/")) {
    const path = u.slice("https://discord.com/api/v10".length), method = init.method || "GET";
    S.dc.push({ method, path, body: body ? JSON.parse(body) : null });
    if (path === "/guilds/G1/channels" && method === "GET") return J([{ id: "c-rules", type: 0, name: "rules" }, { id: "c-general", type: 0, name: "💬・general" }, { id: "c-voice", type: 2, name: "general" }]);
    if (path === "/guilds/G1/channels") return J({ id: "c-new" + S.dc.length, type: 0 });
    if (/\/messages$/.test(path)) return J({ id: "m" + S.dc.length });
    return J({});
  }
  return realFetch(url, init);
};

let ip = 0, cookie = "";
const raw = (method, path, body, ck = cookie, headers = {}) => worker.fetch(new Request("https://lucrit.test" + path, {
  method, headers: { "Content-Type": "application/json", "CF-Connecting-IP": `203.0.113.${++ip % 250}`, ...(ck ? { Cookie: ck } : {}), ...(Buffer.isBuffer(body) ? { "Content-Length": String(body.length) } : {}), ...headers },
  body: body === undefined ? undefined : typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body) }), env, { waitUntil() {} });
const call = async (...a) => { const r = await raw(...a); return { status: r.status, ...(await r.json()) }; };
const Y = "/api/admin/yt";

console.log("\nLocked down");
const fake = "yt_000000000000", ff = "yf_0000000000000000";
for (const [m, p] of [["GET", "/projects"], ["POST", "/projects"], ["GET", `/projects/${fake}`], ["POST", `/projects/${fake}`], ["DELETE", `/projects/${fake}`], ["POST", `/projects/${fake}/run`],
  ["POST", `/projects/${fake}/review`], ["POST", `/projects/${fake}/files`], ["POST", `/projects/${fake}/link`], ["POST", `/projects/${fake}/editor`], ["POST", `/files/${ff}/chunk`], ["GET", `/files/${ff}`], ["DELETE", `/files/${ff}`],
  ["GET", "/profile"], ["POST", "/profile"], ["GET", "/integrations"], ["POST", "/integrations"], ["GET", "/settings"], ["POST", "/settings"], ["GET", "/voices"], ["POST", "/helper"], ["GET", "/queue"], ["POST", "/youtube/connect"], ["GET", "/youtube/callback"], ["GET", "/log"]])
  check(`${m} ${p.replace(/y[tf]_0+/, ":id")} needs the passcode`, (await call(m, Y + p, m === "POST" ? {} : undefined, "")).status === 423);
check("a part without its upload token is refused", (await raw("PUT", `${Y}/files/${ff}/part?n=0`, Buffer.from("x"), "")).status === 404);
check("the background tick needs its token", (await call("POST", "/api/studio/tick", {}, "")).status === 401);
env.STUDIO_CRON_TOKEN = "short";
check("…and a short token never works", (await call("POST", "/api/studio/tick", {}, "", { Authorization: "Bearer short" })).status === 401);
const un = await raw("POST", "/api/admin/unlock", { derived: derive("open-sesame") });
const staff = un.headers.get("Set-Cookie").split(";")[0]; cookie = staff;
const up = await raw("POST", "/api/auth/signup", { username: "Lucrit", email: "maker@example.com", authKey: hex("pw") }, "");
const session = up.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
env.DB._raw.exec(`INSERT INTO executors (id, name, developer, descr, platforms, created_at, updated_at) VALUES ('x_527f', 'Velocity Executor', 'V', 'd', '["PC"]', '2026', '2026')`);

console.log("\nA new project");
const LUA = 'loadstring(game:HttpGet("https://example.com/dj.lua"))()';
check("words that aren't Lua aren't a script", (await call("POST", Y + "/projects", { script_code: "hello there my script" })).status === 400);
let p = (await call("POST", Y + "/projects", { script_code: LUA, details: "KEYLESS, New Update", executor_id: "x_527f" })).data;
check("created with the 14 stages in his order, then the Shorts", p.stages.map((s) => s.label).join("|") === "Waiting for Uploads|Analyzing Gameplay and Script|Generating Thumbnail|Generating Website Description|Publishing Website Listing|Retrieving Website URL|Writing Video Script|Generating ElevenLabs Voiceover|Editing Video|Generating YouTube Metadata|Preparing YouTube Upload|Awaiting Approval|Uploading to YouTube|Published|Making 3 Shorts");
check("KEYLESS in the details counts", p.keyless === "yes");
const P = `${Y}/projects/${p.id}`;
const load = async () => (p = (await call("GET", P)).data);
const run = async (action, x = {}) => { const r = await call("POST", P + "/run", { action, ...x }); if (r.ok) p = r.data; return r; };
const tick = () => run("tick");
const save = async (f) => { const r = await call("POST", P, { rev: p.rev, ...f }); if (r.ok) p = r.data; return r; };
const review = async (item, decision, x = {}) => { const r = await call("POST", P + "/review", { item, decision, rev: p.rev, ...x }); if (r.ok) p = r.data; return r; };
const st = (id) => p.stages.find((s) => s.id === id);
const small = async (kind, buf, mime, name) => {
  const s = (await call("POST", P + "/files", { kind, name, mime, size: buf.length })); if (!s.ok) return s;
  let last; for (let n = 0; n < s.data.chunks; n++) last = await call("POST", `${Y}/files/${s.data.fileId}/chunk?n=${n}`, buf.subarray(n * s.data.chunk, (n + 1) * s.data.chunk).toString("base64"));
  if (last.ok) p = last.data; return { ...last, fileId: s.data.fileId };
};
check("can't start without gameplay", /gameplay/.test((await run("start")).error));
check("a video can't go in without storage, and it says so", (await call("POST", P + "/files", { kind: "gameplay", name: "a.mp4", mime: "video/mp4", size: 1000 })).status === 503);
check("…but one in his folder counts", (await call("POST", P + "/files", { kind: "gameplay", location: "C:\\Users\\me\\Videos\\Lucrit Studio\\a.mp4" })).ok);
check("needs a game name or a menu screenshot", (await run("start")).status === 400);
{
  // The bug of 31 Dec 2026: removed videos left their frames behind, and those used up the project's room.
  const count = (kind, like = "%") => env.DB._raw.prepare("SELECT COUNT(*) n FROM yt_files WHERE project_id = ? AND kind = ? AND name LIKE ? AND ready = 1").get(p.id, kind, like).n;
  const clipIds = [];
  for (const c of ["one.mp4", "two.mp4", "three.mp4"]) {
    for (let i = 0; i < 8; i++) await small("still", jpg, "image/jpeg", `${c} @ ${i}.5s`);
    await small("frames", jpg, "image/jpeg", `${c} 0:00 to 0:36`);
    const r = await call("POST", P + "/files", { kind: "gameplay", name: c, location: "C:\\Clips\\" + c }); clipIds.push(r.data.files.find((f) => f.name === c).id);
  }
  check("three videos fill the room for stills", count("still") === 24);
  await call("DELETE", `${Y}/files/${clipIds[0]}`);
  check("removing a video removes its frames, and only its own", count("still") === 16 && count("still", "one.mp4%") === 0 && count("frames", "two.mp4%") === 1 && count("frames", "one.mp4%") === 0);
  await small("still", jpg, "image/jpeg", "two.mp4 @ 0.5s");
  check("the same clip again replaces its frames", count("still") === 16);
  env.DB._raw.prepare("DELETE FROM yt_files WHERE project_id = ? AND name IN ('two.mp4', 'three.mp4')").run(p.id);   // how his project looked: frames, no videos
  await small("still", jpg, "image/jpeg", "four.mp4 @ 0.5s");
  check("leftovers from before clear up by themselves", count("still") === 1 && count("still", "four.mp4%") === 1);
  env.DB._raw.prepare("DELETE FROM yt_files WHERE project_id = ? AND kind = 'still'").run(p.id); await load();
}
await small("gui", jpg, "image/jpeg", "farm tab.jpg");
check("started", (await run("start")).ok && p.running && st("uploads").state === "completed");

console.log("\nLive updates from Claude, without any Claude key");
await small("frames", jpg, "image/jpeg", "a.mp4 0:00 to 0:36"); await tick();
check("the stage says Claude does it in chat; no API is called", st("analyze").state === "waiting" && /in chat/.test(st("analyze").note) && !S.claude.length, st("analyze").note);
check("a made-up pass is refused", (await call("POST", P + "/editor", { action: "start" }, "__Host-lucrit-studio=" + "a".repeat(64))).status === 423);
const on = await raw("POST", Y + "/helper", { on: true }), pass = on.headers.get("Set-Cookie").split(";")[0];
check("the owner turns the pass on, for a year, out of the page's reach", /HttpOnly/.test(on.headers.get("Set-Cookie")) && /Max-Age=31536000/.test(on.headers.get("Set-Cookie")) && !env.DB._raw.prepare("SELECT value FROM yt_settings WHERE key='helper'").get().value.includes(pass.split("=")[1]));
const hi = (path, body, m = "POST") => call(m, path, body, pass);
const say = async (action, x = {}) => { const r = await hi(P + "/editor", { action, ...x }); if (r.ok) p = r.data; return r; };
const fill = async (f) => { const r = await hi(P, { rev: p.rev, ...f }); if (r.ok) p = r.data; return r; };
await say("start", { stage: "analyze", step: "Watching clip 1 of 2" });
check("what Claude is doing shows, with when it last said so", st("analyze").state === "progress" && st("analyze").step === "Watching clip 1 of 2" && st("analyze").at > 0);
await say("progress", { step: "Reading the menu", progress: 60 }); await tick();
check("the runner doesn't wipe it", st("analyze").state === "progress" && st("analyze").progress === 60 && st("analyze").step === "Reading the menu");
check("a message for another stage is refused", (await say("progress", { stage: "upload", step: "x" })).status === 409);
await say("fail", { note: "The clip won't open" }); check("a problem shows as failed", st("analyze").state === "failed" && st("analyze").error === "The clip won't open");
await run("retry");
await fill({ game: "Chop a Tree and Grow an Egg", script_name: "DJ HUB", features: "Auto Chop Trees\nAuto Hatch Eggs", analysis: "0:05 chopping." });
check("saving the result checks the stage off, and logs it", st("analyze").state === "completed" && st("analyze").end > 0 && p.log.some((l) => l.action === "Analysis finished"));
check("later stages wait their turn", p.stages.slice(3).every((s) => s.state === "waiting"));
check("the pass can't approve, publish, delete, or touch settings or the script", (await hi(P + "/review", { item: "thumbnail", decision: "approve", rev: p.rev })).status === 423 && (await hi(P + "/run", { action: "start" })).status === 423
  && (await hi(P, undefined, "DELETE")).status === 423 && (await hi(P + "/link", { url: "x" })).status === 423 && (await hi(Y + "/settings", {})).status === 423 && (await hi(Y + "/settings", undefined, "GET")).status === 423 && (await hi(Y + "/helper", { on: true })).status === 423
  && (await hi(Y + "/projects", { script_code: LUA })).status === 423 && (await fill({ script_code: LUA + " " })).status === 423 && (await hi("/api/admin/overview", undefined, "GET")).status === 423 && (await hi("/api/admin/scripts", undefined, "GET")).status === 423);
env.DB._raw.exec("CREATE TEMP TABLE gate_was AS SELECT * FROM admin_gate; DELETE FROM admin_gate");
check("the pass still works after the passcode locks, and the passcode is still asked for the rest", (await hi(P, undefined, "GET")).ok && (await call("GET", Y + "/settings")).status === 423);
env.DB._raw.exec("INSERT INTO admin_gate SELECT * FROM gate_was");
check("a thumbnail too big for the website is refused when it's added", (await hi(P + "/files", { kind: "thumbnail", name: "t.jpg", mime: "image/jpeg", size: 354499 })).status === 400);
check("it can read the list and the project", (await hi(Y + "/projects", undefined, "GET")).data.helper > 0 && (await hi(P, undefined, "GET")).ok);

console.log("\nThumbnail");
await say("start", { step: "Sending it to ChatGPT" }); await fill({ thumb_prompt: "A thumbnail" });
check("still in progress until there is a picture", st("thumbnail").state === "progress");
await small("thumbnail", jpg, "image/jpeg", "t.jpg");
check("a picture needs the owner", st("thumbnail").state === "review" && (await say("progress", { step: "x" })).status === 400);
await tick(); check("nothing goes on without approval", !p.listingId);
check("asking for changes needs a note", (await review("thumbnail", "changes")).status === 400);
await review("thumbnail", "changes", { note: "Bigger menu" });
check("changes go back to Claude with the note", st("thumbnail").state === "waiting" && /Bigger menu/.test(st("thumbnail").note), st("thumbnail").note);
await small("thumbnail", jpg, "image/jpeg", "t2.jpg");
check("approving an old copy is refused", (await call("POST", P + "/review", { item: "thumbnail", decision: "approve", rev: p.rev - 1 })).status === 409);
await review("thumbnail", "approve");
check("approved, timed and logged", st("thumbnail").state === "completed" && st("thumbnail").end > 0);

console.log("\nWebsite");
const WEB = "DJ HUB – Chop a Tree and Grow an Egg Script " + "word ".repeat(110).trim();
await fill({ web_descr: "too short" }); check("under 100 words isn't done", st("web_descr").state !== "completed");
await fill({ web_descr: WEB }); check("a full description is", st("web_descr").state === "completed");
await tick();
check("not signed in to the site: the listing waits", /Sign in to your Lucrit account/.test(st("listing").note) && !env.DB._raw.prepare("SELECT COUNT(*) n FROM scripts").get().n);
cookie = staff + "; " + session; await run("start"); cookie = staff;
env.TURNSTILE_SECRET = "x";
check("the public form still needs its human check", (await call("POST", "/api/scripts", { title: "a", staff: true }, session)).error === "Please complete the human check.");
await Promise.all([call("POST", P + "/run", { action: "tick" }), call("POST", P + "/run", { action: "tick" })]); await load();
delete env.TURNSTILE_SECRET;
const L = env.DB._raw.prepare("SELECT * FROM scripts").all();
check("two ticks at once publish once", L.length === 1);
check("the real script, name, game, text and thumbnail", L[0]?.code === LUA && L[0].title === "DJ HUB" && L[0].descr === p.webDescr && L[0].thumbnail.endsWith(jpg.toString("base64").slice(-60)) && L[0].tags === '["AutoChopTrees","AutoHatchEggs","Keyless"]', L[0]?.tags);
if (!p.listingUrl) await tick();
check("the public URL is checked and saved", p.listingUrl === `https://lucritscripts.site/creations/Lucrit/${L[0].id.slice(2)}` && st("listing_url").state === "completed");

console.log("\nNarration and voiceover");
await say("start", { step: "Writing it" }); await fill({ script_text: Array.from({ length: 60 }, () => "Yo what's good everyone, welcome back.").join(" ") });
check("written", st("narration").state === "completed");
await tick(); check("no ElevenLabs key: waits", /in your ElevenLabs/.test(st("voiceover").note));
env.ELEVENLABS_API_KEY = "el-very-secret"; await tick();
check("his voice is the default", p && S.eleven.length === 1 && S.eleven[0].u.includes("/c6SfcYrb2t09NHXiT80T?"));
check("voices list, names only", JSON.stringify((await call("GET", Y + "/voices")).data) === '[{"id":"vJarn","name":"Jarnathan"}]');
check("settings are checked", (await call("POST", Y + "/settings", { stability: 4 })).status === 400 && (await call("POST", Y + "/settings", { supportLink: "javascript:1" })).status === 400);
await call("POST", Y + "/settings", { voiceId: "vJarn", voiceName: "Jarnathan" });
check("read with his settings", S.eleven[0].text === p.scriptText && S.eleven[0].voice_settings.similarity_boost === 0.75);
const vo = p.files.find((f) => f.kind === "voiceover");
const back = []; let at = 0; while (vo && at < mp3.length) { const b = Buffer.from(await (await raw("GET", `${Y}/files/${vo.id}`, undefined, cookie, { Range: `bytes=${at}-` })).arrayBuffer()); back.push(b); at += b.length; }
check("saved byte for byte", Buffer.concat(back).equals(mp3));
await save({ script_text: p.scriptText + " Peace." });
check("changing the narration asks for a new voiceover", st("voiceover").state === "waiting" && st("narration").state === "completed");
await tick(); check("…and it's made from the new words", S.eleven.length === 2 && S.eleven[1].text.endsWith("Peace.") && st("voiceover").state === "completed" && p.files.filter((f) => f.kind === "voiceover").length === 1);

console.log("\nEditing");
await tick();
check("waits in the editing queue, honestly", st("edit").state === "waiting" && /queue/i.test(st("edit").note), st("edit").note);
env.STUDIO_EDITOR_TOKEN = "editor-token-that-is-long-enough";
const ed = { Authorization: "Bearer " + env.STUDIO_EDITOR_TOKEN };
check("the editor sees the job", (await call("GET", Y + "/queue", undefined, "", ed)).data?.[0]?.id === p.id);
check("…and only what it needs", (await call("POST", P + "/run", { action: "start" }, "", ed)).status === 423 && (await call("GET", Y + "/settings", undefined, "", ed)).status === 423 && (await call("DELETE", P, undefined, "", ed)).status === 423);
await call("POST", P + "/editor", { action: "claim" }, "", ed); await call("POST", P + "/editor", { action: "progress", step: "Cutting shot 12 of 66", progress: 30 }, "", ed); await load();
check("its progress shows", st("edit").state === "progress" && st("edit").progress === 30 && st("edit").step.startsWith("Cutting"));
await tick(); check("a tick doesn't wipe it", st("edit").state === "progress" && st("edit").progress === 30, JSON.stringify(st("edit")));
await call("POST", P + "/editor", { action: "fail", note: "Clip is missing" }, "", ed); await load();
check("an editor problem is a failed stage", st("edit").state === "failed" && st("edit").error === "Clip is missing");
await run("retry");
env.STUDIO_MEDIA = R2;
const film = crypto.randomBytes((16 << 20) * 2 + 12345), PART = 16 << 20;
const s1 = (await call("POST", P + "/files", { kind: "video", name: "final.mp4", mime: "video/mp4", size: film.length }, "", ed)).data;
const part = (n, tok, b = film.subarray(n * PART, (n + 1) * PART)) => raw("PUT", `${Y}/files/${s1.fileId}/part?n=${n}`, b, "", { "X-Upload-Token": tok });
check("three parts of 16 MB", s1.parts === 3 && s1.part === PART);
check("a short part is refused", (await part(0, s1.token, film.subarray(0, 1000))).status === 400);
check("a wrong token is refused", (await part(0, "nope")).status === 404);
await part(0, s1.token); await part(2, s1.token);
check("can't finish with a hole", (await raw("POST", `${Y}/files/${s1.fileId}/finish`, undefined, "", { "X-Upload-Token": s1.token })).status === 400);
const s2 = (await call("POST", P + "/files", { kind: "video", name: "final.mp4", mime: "video/mp4", size: film.length })).data;
check("a dropped upload goes on where it stopped", s2.fileId === s1.fileId && s2.have.sort().join() === "0,2");
check("…and the old token is dead", (await part(1, s1.token)).status === 404);
await part(1, s2.token); await load();
check("it doesn't count before it's whole", !p.has.video);
await raw("POST", `${Y}/files/${s1.fileId}/finish`, undefined, "", { "X-Upload-Token": s2.token }); await load();
check("saved whole", st("edit").state === "completed" && [...r2.values()][0].equals(film));
const mid = await raw("GET", `${Y}/files/${s1.fileId}`, undefined, cookie, { Range: "bytes=20000000-20000099" });
check("it plays, with seeking", mid.status === 206 && Buffer.from(await mid.arrayBuffer()).equals(film.subarray(20000000, 20000100)));

console.log("\nYouTube text and approval");
check("the finished video is logged", p.log.some((l) => l.action === "Video edited"));
await fill({ yt_title: "🔥 CHOP A TREE SCRIPT", yt_tags: "dj hub", yt_hashtags: "#Roblox", yt_descr: "🔗 GET SCRIPT: {{LISTING_URL}}\n💬 JOIN THE DISCORD: https://discord.gg/u5mCFs3T4W" });
check("the real listing link is put in (with ?ref=yt for the Money tab)", st("metadata").state === "completed" && p.ytDescr.startsWith(`🔗 GET SCRIPT: ${p.listingUrl}?ref=yt\n`), p.ytDescr);
const full = p.ytDescr; await save({ yt_descr: "No link here" });
check("a description without the listing isn't done", st("metadata").state !== "completed");
await save({ yt_descr: "Script: {{LISTING_URL}}" }); check("the placeholder fills itself in", p.ytDescr === "Script: " + p.listingUrl + "?ref=yt"); await save({ yt_descr: full });
await tick(); await tick();
check("then it waits for him", st("approval").state === "review" && !S.yt.some((x) => x[0] === "open"));
{
  const pid = P.split("/").pop(), db = env.DB._raw, was = db.prepare("SELECT * FROM yt_projects WHERE id = ?").get(pid), url = "https://youtu.be/HELDvideo12";
  check("the pass can say where the video went, and that approves nothing", (await hi(P + "/link", { url })).ok && (await load(), !p.approvedAt && !p.youtubeUrl) && st("approval").state === "review" && /on YouTube already/.test(st("approval").note), JSON.stringify(st("approval")));
  check("the pass still can't link a script page", (await hi(P + "/link", { url: "https://lucritscripts.site/creations/Lucrit/abcdef12" })).status === 423);
  check("a stranger can't either", (await call("POST", P + "/link", { url }, "")).ok === false);
  await review("package", "approve", { visibility: "public", aiLabel: false }); await load();
  check("his approval then finishes the upload stage by itself", p.youtubeUrl === url && st("upload").state === "completed", JSON.stringify(p.stages.slice(11)));
  db.prepare(`UPDATE yt_projects SET ${Object.keys(was).map((k) => `"${k}" = ?`).join(", ")} WHERE id = ?`).run(...Object.values(was), pid);
  await load();
}
check("visibility and the AI question must be answered", (await review("package", "approve", { aiLabel: false })).status === 400 && (await review("package", "approve", { visibility: "public" })).status === 400);
await review("package", "approve", { visibility: "public", aiLabel: false });
await save({ yt_title: "🔥 [NO KEY] CHOP A TREE SCRIPT" });
check("changing the title takes the approval back", !p.approvedAt && st("approval").state === "review");
await review("package", "approve", { visibility: "public", aiLabel: true });

console.log("\nUploading");
await tick(); check("automatic upload is off until he turns it on", /Automatic upload is off/.test(st("upload").note));
await call("POST", Y + "/settings", { autoUpload: "on" }); await run("start");
await tick(); check("YouTube not connected: waits, with a way round", /YouTube Studio/.test(st("upload").note));
env.YOUTUBE_CLIENT_ID = "cid"; env.YOUTUBE_CLIENT_SECRET = "csecret";
const go = (await call("POST", Y + "/youtube/connect", {})).data.url, state = new URL(go).searchParams.get("state");
check("connect asks only for uploading and reading", new URL(go).searchParams.get("scope").split(" ").length === 2 && !go.includes("csecret"));
const cb = (q) => raw("GET", `${Y}/youtube/callback?${q}`);
check("a made-up return is refused", (await cb("state=zzz&code=c")).headers.get("Location").endsWith("youtube=expired"));
check("connected", (await cb(`state=${state}&code=thecode`)).headers.get("Location").endsWith("youtube=connected"));
check("…once", (await cb(`state=${state}&code=thecode`)).headers.get("Location").endsWith("youtube=expired"));
check("the key is sealed in the database and never sent out", !JSON.stringify(env.DB._raw.prepare("SELECT * FROM yt_settings").all()).includes("rt-secret") && !JSON.stringify([await call("GET", Y + "/settings"), await call("GET", Y + "/integrations")]).match(/rt-secret|youtubeToken|csecret/));
S.dropAt = PART; await tick();
check("a dropped upload is a failure that says so", st("upload").state === "failed" && S.got.length === PART, st("upload").error);
check("no editing in the middle of an upload", (await save({ yt_title: "x" })).status === 400);
await run("retry"); await tick();
check("retry goes on, not from zero", S.yt.filter((x) => x[0] === "open").length === 1 && S.got.equals(film), st("upload").error);
const o = S.yt.find((x) => x[0] === "open")[1];
check("sent with his title, visibility, AI label, not for kids", o.snippet.title === p.ytTitle && o.status.privacyStatus === "public" && o.status.containsSyntheticMedia === true && o.status.selfDeclaredMadeForKids === false && o.snippet.tags.length === 1);
check("with the approved thumbnail", S.yt.some((x) => x[0] === "thumb" && x[1].includes("NEWvideo123") && x[2] === "image/jpeg"));
check("URL saved", p.youtubeUrl === "https://youtu.be/NEWvideo123" && p.youtubeId === "NEWvideo123");
env.DISCORD_BOT_TOKEN = "bot-test"; env.DISCORD_GUILD_ID = "G1";
const general = () => S.dc.filter((x) => x.method === "POST" && x.path === "/channels/c-general/messages");
S.privacy = "private"; await tick();
check("locked to private by YouTube: said plainly", st("published").state === "failed" && /hasn't reviewed/.test(st("published").error));
check("…and #general hears nothing yet", general().length === 0);
S.privacy = "public"; await run("retry"); await tick(); await tick();
check("both pages checked: Published, with only the Shorts left", p.stages.slice(0, 14).every((s) => s.state === "completed") && st("shorts").state === "waiting" && p.group === "active");
{
  const g = general(), m = g[0]?.body || {};
  const btn = m.components?.[0]?.components || [];
  check("#general gets one post once it's live (found by name: 💬・general)", g.length === 1, JSON.stringify(S.dc.map((x) => x.method + " " + x.path)));
  check("…pinging @everyone, with the like / comment / subscribe ask", /^@everyone\n/.test(m.content) && /Like the video/.test(m.content) && /Drop a comment/.test(m.content) && /Subscribe/.test(m.content) && m.allowed_mentions?.parse?.includes("everyone"), m.content);
  check("…the video link, and buttons for the script (tagged ?ref=discord) and the video", m.content.includes("https://youtu.be/NEWvideo123")
    && btn.some((b) => b.label === "🔗 Get Script" && /\/creations\/.+\?ref=discord$/.test(b.url)) && btn.some((b) => b.url === "https://youtu.be/NEWvideo123"), JSON.stringify(btn));
  check("…and no channel was made", !S.dc.some((x) => x.method === "POST" && x.path === "/guilds/G1/channels" && x.body?.name === "general"));
}
await run("retry"); await tick();
check("checking again doesn't post twice", general().length === 1);
check("the site's unlock step shows it right away", (await call("GET", "/api/config", undefined, "")).data.social.youtubeVideo.endsWith("NEWvideo123"));
check("a published video is final", (await save({ yt_title: "y" })).status === 400 && (await save({ notes: "Did well" })).ok && (await run("redo", { stage: "thumbnail" })).status === 400);

console.log("\nThree Shorts for every video");
{
  const add = (n, extra = {}) => call("POST", P + "/files", { kind: "short", name: `Short ${n}.mp4`, size: 9e6, location: `C:\\Users\\decor\\Videos\\capcut\\Short ${n}.mp4`, ...extra });
  await load(); check("a published video still needs its Shorts", st("published").state === "completed" && st("shorts").state !== "completed");
  check("they can be added after the video is up, other files can't", (await add(1)).ok && (await call("POST", P + "/files", { kind: "video", location: "C:\\x.mp4" })).status === 400);
  await add(2); await add(2); await load();
  check("the same Short made again replaces the old one", p.files.filter((f) => f.kind === "short").length === 2 && st("shorts").state !== "completed");
  await add(3); await load(); check("three Shorts finish the project", st("shorts").state === "completed" && p.group === "completed" && p.percent === 100, JSON.stringify(st("shorts")));
  const was = env.DB._raw.prepare("SELECT approved_at FROM yt_projects WHERE id = ?").get(p.id).approved_at;
  env.DB._raw.exec(`CREATE TEMP TABLE keep AS SELECT * FROM yt_files WHERE kind = 'short'`); env.DB._raw.exec(`DELETE FROM yt_files WHERE kind = 'short'`);
  env.DB._raw.exec(`UPDATE yt_projects SET approved_at = 1798632000 WHERE id = '${p.id}'`); await load(); check("videos from before the rule stay finished", st("shorts").state === "completed");
  env.DB._raw.exec(`INSERT INTO yt_files SELECT * FROM keep`); env.DB._raw.exec(`UPDATE yt_projects SET approved_at = ${was} WHERE id = '${p.id}'`); await load();
}

const fetchChunk = (fid) => hi(`${Y}/files/${fid}/chunk?n=0`, jpg.toString("base64"));
console.log("\nPicked ahead: no approvals");
{
  const keepP = p, both = staff + "; " + session, soon = () => Math.floor(Date.now() / 1000) + 7200;
  const make = (plan, x = {}) => call("POST", Y + "/projects", { script_code: LUA.replace("print", "print "), game: "Pick Ahead", script_name: "Ahead Hub", keyless: "yes", plan, ...x }, both);
  check("a bad plan is refused", (await make({ auto: true, video: "everyone" })).status === 400 && (await make({ auto: true, video: "schedule", at: 5 })).status === 400 && (await make({ auto: true, shorts: 7 })).status === 400);
  const q0 = (await make({ auto: true, video: "public", shorts: 30, idea: "Snow and gold" })).data, Q = `${Y}/projects/${q0.id}`; let q = q0;
  const qst = (id) => q.stages.find((s) => s.id === id), see = async (r) => { if (r?.data?.stages) q = r.data; return r; }, qfill = async (f) => see(await hi(Q, { rev: q.rev, ...f }));
  check("the plan is kept, and the next form starts from it", q.plan.auto && q.plan.video === "public" && q.plan.idea === "Snow and gold" && (await call("GET", Y + "/projects")).data.lastPlan.shorts === 30);
  check("a stranger can't change the plan", (await call("POST", Q, { rev: q.rev, plan: { auto: true, video: "private" } }, "")).status === 423);
  const swapped = await hi(Q, { rev: q.rev, plan: { ...q.plan, shorts: 60 } }); check("the update pass can change it", swapped.ok && swapped.data.plan.shorts === 60, swapped.error);
  const back = await hi(Q, { rev: swapped.data.rev, plan: q.plan }); if (back.ok) q = back.data;
  check("…but still not the script or a delete", (await hi(Q, { rev: q.rev, script_code: "x" })).status === 423 && (await call("DELETE", Q, undefined, "")).status === 423);
  await hi(Q + "/files", { kind: "gameplay", location: "C:\\a.mp4" }); check("Claude can start it", (await see(await hi(Q + "/run", { action: "start" }))).ok && q.running);
  await see(await hi(Q, undefined, "GET")); await qfill({ features: "Auto Farm", analysis: "0:05 farming.", web_descr: WEB.replace("DJ HUB", "Ahead Hub") });
  const f = (await hi(Q + "/files", { kind: "thumbnail", name: "t.jpg", mime: "image/jpeg", size: jpg.length })).data; { const r = await fetchChunk(f.fileId); if (!r.ok) console.log("chunk", JSON.stringify(r).slice(0, 300)); }
  await see(await hi(Q, undefined, "GET")); check("the thumbnail needs no approval", qst("thumbnail").state === "completed" && q.log.some((l) => l.detail === "Picked ahead of time"), JSON.stringify(qst("thumbnail")));
  for (let i = 0; i < 3 && !q.listingUrl; i++) await see(await hi(Q + "/run", { action: "tick" }));
  check("the script goes live by itself, under his name", /creations\/Lucrit\//.test(q.listingUrl), JSON.stringify(q.stages.slice(3, 6)));
  await qfill({ script_text: "Yo. ".repeat(80), yt_title: "Ahead", yt_descr: "Get it: {{LISTING_URL}}", yt_tags: "a, b", yt_hashtags: "#a" });
  env.DB._raw.exec(`INSERT INTO yt_files (id, project_id, kind, name, ready, at) VALUES ('yf_00000000000000aa', '${q.id}', 'voiceover', 'v.mp3', 1, 1)`);
  await hi(Q + "/files", { kind: "video", location: "C:\\final.mp4", size: 5000 });
  for (let i = 0; i < 3; i++) await see(await hi(Q + "/run", { action: "tick" }));
  check("the finished video needs no approval either", q.approvedAt > 0 && q.visibility === "public" && !q.stages.some((s) => s.state === "review"), JSON.stringify(q.stages.slice(8)));
  check("changing something approved doesn't bring the button back", (await qfill({ yt_title: "Ahead 2" })).ok && (await see(await hi(Q + "/run", { action: "tick" }))).ok && q.approvedAt > 0);
  await see(await hi(Q + "/link", { url: "https://youtu.be/AHEADvid001" })); await see(await hi(Q + "/run", { action: "tick" }));
  check("a second video gets its own #general post", general().length === 2 && general()[1].body.content.includes("AHEADvid001"));
  check("the link finishes it, up to the Shorts", q.youtubeUrl.endsWith("AHEADvid001") && qst("published").state === "completed" && qst("shorts").state === "waiting", JSON.stringify(q.stages.slice(11)));
  check("its plan is final once it's up", (await call("POST", Q, { rev: q.rev, plan: { auto: false } })).status === 400);
  const ask = (await make({ auto: false, video: "public" }, { script_code: LUA + "\n--2" })).data;
  check("\"ask me first\" keeps the buttons, and Claude can't start or run it", (await hi(`${Y}/projects/${ask.id}/run`, { action: "tick" })).status === 423 && (await hi(`${Y}/projects/${ask.id}/run`, { action: "start" })).status === 423 && !ask.plan.auto);
  check("redo and pause still need the passcode", (await hi(Q + "/run", { action: "pause" })).status === 423 && (await hi(Q + "/run", { action: "redo", stage: "edit" })).status === 423);
  const t = soon(), timed = (await make({ auto: true, video: "schedule", at: t }, { script_code: LUA + "\n--3" })).data;
  env.DB._raw.exec(`UPDATE yt_projects SET youtube_url = 'https://youtu.be/TIMEDvid001', approved_at = ${t}, running = 1, visibility = 'public' WHERE id = '${timed.id}'`);
  check("a set time is kept", timed.plan.at === t && timed.plan.video === "schedule");
  env.DB._raw.exec(`DELETE FROM yt_projects WHERE id IN ('${q.id}', '${ask.id}', '${timed.id}'); DELETE FROM yt_files WHERE project_id = '${q.id}'`);
  p = keepP; await load();
}

console.log("\nPC uploader");
{
  const pcs = "/api/studio/pc", size = PART + 1000, bytes = Buffer.alloc(size, 7), keepP = p;
  check("no code, no answer", (await call("GET", pcs, undefined, "")).status === 401);
  check("a code needs the passcode", (await call("POST", Y + "/pc", { on: true }, "")).ok === false);
  const code = (await call("POST", Y + "/pc", { on: true })).data.code, au = { Authorization: "Bearer " + code };
  check("only the code's hash is kept", /^lup_[a-f0-9]{48}$/.test(code) && !JSON.stringify(env.DB._raw.prepare("SELECT * FROM yt_settings").all()).includes(code));
  check("a wrong code is refused", (await call("GET", pcs, undefined, "", { Authorization: "Bearer lup_" + "a".repeat(48) })).status === 401);
  check("nothing approved, nothing to send", (await call("GET", pcs, undefined, "", au)).data.job === null);
  check("the code opens nothing else", (await call("GET", Y + "/projects", undefined, "", au)).ok === false);
  // The finished project again, as if its video were only on his PC.
  env.DB._raw.exec(`UPDATE yt_projects SET running = 1, youtube_url = '', youtube_id = '', verified = '{}', upload = json_object('prepared', json_extract(upload, '$.prepared')), stages = json_remove(stages, '$.upload', '$.published') WHERE id = '${p.id}'`);
  env.DB._raw.exec(`UPDATE yt_files SET r2_key = '', size = ${size}, location = 'C:\\Users\\decor\\Videos\\capcut\\FINAL.mp4' WHERE project_id = '${p.id}' AND kind = 'video'`);
  S.got = Buffer.alloc(0); const opens = () => S.yt.filter((x) => x[0] === "open").length, was = opens();
  await load(); check("the job is back at the upload", st("upload").state !== "completed" && p.approvedAt > 0, JSON.stringify(p.stages.slice(9)));
  const job = (await call("GET", pcs, undefined, "", au)).data.job;
  check("the approved video goes to his PC, with YouTube's address", job?.project === p.id && job.size === size && /FINAL\.mp4$/.test(job.file) && job.url.startsWith("https://www.googleapis.com/upload/") && opens() === was + 1, JSON.stringify(job));
  await call("GET", pcs, undefined, "", au); check("asking again doesn't open a second upload", opens() === was + 1);
  await call("POST", pcs, { project: p.id, sent: PART }, "", au); await load(); check("the Studio shows how far it is", /sending it, 99%/.test(st("upload").step), st("upload").step);
  await call("POST", pcs, { project: p.id, done: true }, "", au); await load(); check("saying done isn't enough: YouTube has to have it", !p.youtubeUrl && st("upload").state !== "completed");
  await call("POST", pcs, { project: p.id, error: "Your PC can't find it." }, "", au); await load(); check("a problem on the PC shows", st("upload").state === "failed" && /can't find/.test(st("upload").error));
  check("…and stops it until Retry", (await call("GET", pcs, undefined, "", au)).data.job === null);
  await run("retry"); check("Retry goes on with the same upload", (await call("GET", pcs, undefined, "", au)).data.job?.url === job.url && opens() === was + 1);
  S.got = bytes; const end = await call("POST", pcs, { project: p.id, done: true }, "", au); await load();
  check("finished: YouTube confirmed it, thumbnail set, both pages checked", end.data.url === "https://youtu.be/NEWvideo123" && p.stages.every((s) => s.state === "completed"), JSON.stringify(p.stages.slice(11)));
  check("a finished video can't be sent again", (await call("POST", pcs, { project: p.id, done: true }, "", au)).status === 409);
  await call("POST", Y + "/pc", { on: false }); check("disconnect ends the code", (await call("GET", pcs, undefined, "", au)).status === 401);
}

console.log("\nNewest video on the unlock step");
const reset = () => env.DB._raw.exec("DELETE FROM cache WHERE k = 'ytlatest:UC95F5VA_tCwKr4PXAreG-NQ'");
const vid = async () => (await call("GET", "/api/config", undefined, "")).data.social.youtubeVideo;
S.feed = `<feed><entry><yt:videoId>SHORTshort1</yt:videoId><link rel="alternate" href="https://www.youtube.com/shorts/SHORTshort1"/></entry><entry><yt:videoId>LONGlong111</yt:videoId><link rel="alternate" href="https://www.youtube.com/watch?v=LONGlong111"/></entry></feed>`;
reset(); check("the newest full video, not a Short", (await vid()).endsWith("LONGlong111"));
S.feed = ""; reset(); check("YouTube not answering keeps the last one", (await vid()).endsWith("LONGlong111"));
reset(); env.DB._raw.exec("DELETE FROM cache WHERE k LIKE 'ytlatest:%:last'");
check("…and if it never answered, the watch step still has a video", (await vid()).endsWith("D3Td8UjaBeg"));

console.log("\nRunning with the Studio closed");
env.STUDIO_CRON_TOKEN = "cron-token-that-is-long-enough-too";
const q = (await call("POST", Y + "/projects", { game: "G", script_name: "Hub", script_code: LUA, keyless: "no" })).data;
await call("POST", `${Y}/projects/${q.id}/files`, { kind: "gameplay", location: "C:\\a.mp4", size: 203607658 });
check("a file named by its place keeps its size", (await call("GET", `${Y}/projects/${q.id}`)).data.files.some((f) => f.size === 203607658));
p = q; const P0 = P; void P0;
const sm = await call("POST", `${Y}/projects/${q.id}/files`, { kind: "frames", name: "f", mime: "image/jpeg", size: jpg.length }); await call("POST", `${Y}/files/${sm.data.fileId}/chunk?n=0`, jpg.toString("base64"));
await call("POST", `${Y}/projects/${q.id}/run`, { action: "start" });
const t1 = await call("POST", "/api/studio/tick", {}, "", { Authorization: "Bearer " + env.STUDIO_CRON_TOKEN });
check("the background runner answers, and leaves Claude's stages alone", t1.ok && t1.data.did === 0);
await call("POST", `${Y}/projects/${q.id}/run`, { action: "pause" });
check("paused means paused", (await call("POST", "/api/studio/tick", {}, "", { Authorization: "Bearer " + env.STUDIO_CRON_TOKEN })).data.did === 0);
await call("DELETE", `${Y}/projects/${q.id}`);

console.log("\nConnections");
let ig = (await call("GET", Y + "/integrations")).data;
check("no Claude or OpenAI key is asked for", !ig.some((s) => ["claude", "openai"].includes(s.id)) && ig.find((s) => s.id === "media").state === "unchecked");
await call("POST", Y + "/integrations", { id: "media" }); await call("POST", Y + "/integrations", { id: "youtube" }); S.fail.eleven = 1; await call("POST", Y + "/integrations", { id: "elevenlabs" });
ig = (await call("GET", Y + "/integrations")).data; const ist = (id) => ig.find((s) => s.id === id).state;
check("storage and YouTube proved, a refused key isn't working", ist("media") === "connected" && ist("youtube") === "connected" && ist("elevenlabs") === "error");
check("no key ever reaches the page", !/very-secret|openai-secret/.test(JSON.stringify([ig, await call("GET", P), await call("GET", Y + "/log")])));
let prof = (await call("GET", Y + "/profile")).data;
check("the editing profile is still there, with versions", /AURA FARMING/.test(prof.data.music) && (await call("POST", Y + "/profile", { base: 1, data: { zooms: "Zoom less" } })).data.version === 2);

console.log("\nIn the browser");
delete env.STUDIO_CRON_TOKEN; env.STUDIO_MEDIA = R2;
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=10:d=40", "-c:v", "libvpx", "-b:v", "300k", "/tmp/game.webm"]);
const server = await serve(worker, env, PORT), browser = await chromium.launch({ executablePath: CHROME });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(), errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error" && /Content Security|Refused/.test(m.text())) errors.push(m.text()); });
page.on("dialog", (d) => d.accept());
await page.addInitScript(() => { localStorage.setItem("lucrit:human", JSON.stringify({ at: Date.now(), v: 1 })); window.__lucritNoAdTag = true; window.__ytPoll = 400; });
await page.goto(AT + "/admin");
const A = page.locator("#admin");
const pass2 = async () => { await A.locator("[name=passcode]").fill("open-sesame"); await A.locator("[data-passform] button").click(); };
await pass2(); await A.locator('[data-admintab="yt"]').click(); await A.locator(".yt__hero").waitFor();
check("the Studio opens first", (await A.locator(".yt__hero h3").textContent()) === "AI Production Studio");
await page.screenshot({ path: "/tmp/st-home.png" });
for (const s of ["history", "profile", "settings", "integrations", "log", "studio"]) {
  await A.locator(`[data-ytsection="${s}"]`).click(); await A.locator(`[data-ytsection="${s}"].is-on`).waitFor(); await page.waitForTimeout(150);
  check(`${s} opens`, (await A.locator(".yt__main").innerText()).trim().length > 20 && !(await A.locator(".yt__main .note--warn").count()));
  if (s === "integrations") await page.screenshot({ path: "/tmp/st-int.png" });
}
await A.locator("[data-ytnew]").click();
await A.locator("[data-ytluafile]").setInputFiles({ name: "hub.lua", mimeType: "text/plain", buffer: Buffer.from(LUA) });
await page.waitForFunction((x) => document.querySelector("[name=script_code]").value === x, LUA);
await A.locator("[name=game]").fill('Egg <img src=x onerror=alert(1)>'); await A.locator("[name=script_name]").fill("Moon Hub");
check("posting without asking is the first choice, and the date shows only when it's needed", await A.locator("[name=plan_auto]").inputValue() === "yes" && !(await A.locator("[name=plan_at]").isVisible()));
await A.locator("[name=plan_video]").selectOption("schedule"); check("a set time asks for the time", await A.locator("[name=plan_at]").isVisible());
await A.locator("[name=plan_video]").selectOption("public"); await A.locator("[name=plan_auto]").selectOption("no");
await page.screenshot({ path: "/tmp/st-new.png", fullPage: true }); await A.locator("[name=plan_idea]").scrollIntoViewIfNeeded(); await page.screenshot({ path: "/tmp/st-plan.png" });
await A.locator('[data-ytform="new"] button[type=submit]').click(); await A.locator(".yt__pipe").waitFor();
check("15 stages on the page, names escaped", await A.locator(".yt__pipe li").count() === 15 && await A.locator(".yt__phead img").count() === 0);
await A.locator("[data-ytfolder]").setInputFiles("/tmp/game.webm");
await A.locator('[data-ytfile="gameplay"] .yt__clip').waitFor({ timeout: 60000 });
const clip = env.DB._raw.prepare("SELECT kind, COUNT(*) n FROM yt_files WHERE project_id = (SELECT id FROM yt_projects ORDER BY created_at DESC, rowid DESC LIMIT 1) AND ready = 1 GROUP BY kind").all();
check("frames are taken from a video in his folder, which isn't uploaded", clip.find((c) => c.kind === "frames")?.n === 2 && clip.find((c) => c.kind === "still")?.n >= 4 && /Lucrit Studio/.test(await A.locator('[data-ytfile="gameplay"]').innerText()), JSON.stringify(clip));
const sheet = env.DB._raw.prepare("SELECT data FROM yt_file_chunks WHERE file_id = (SELECT id FROM yt_files WHERE kind = 'frames' ORDER BY rowid DESC LIMIT 1)").get(); fs.writeFileSync("/tmp/st-sheet.jpg", Buffer.from(sheet.data, "base64"));
{
  const pid = env.DB._raw.prepare("SELECT id FROM yt_projects ORDER BY created_at DESC, rowid DESC LIMIT 1").get().id, had = env.DB._raw.prepare("SELECT COUNT(*) n FROM yt_files WHERE project_id = ? AND kind = 'gameplay'").get(pid).n;
  const fill = env.DB._raw.prepare("INSERT INTO yt_files (id, project_id, kind, name, mime, size, chunks, ready, at) VALUES (?, ?, 'still', ?, 'image/jpeg', 1, 1, 1, 1)"); for (let i = 0; i < 24; i++) fill.run("yf_full" + i, pid, `game.webm @ ${900 + i}.0s`);
  fs.copyFileSync("/tmp/game.webm", "/tmp/game2.webm"); await A.locator("[data-ytfolder]").setInputFiles("/tmp/game2.webm");
  await page.waitForFunction((n) => document.querySelectorAll('[data-ytfile="gameplay"] .yt__clip').length > n, had, { timeout: 60000 });
  check("a full set of frames never stops a video from being saved", env.DB._raw.prepare("SELECT COUNT(*) n FROM yt_files WHERE project_id = ? AND kind = 'gameplay'").get(pid).n === had + 1);
  env.DB._raw.prepare("DELETE FROM yt_files WHERE id LIKE 'yf_full%' OR (project_id = ? AND name LIKE 'game2.webm%')").run(pid);
}
const before = r2.size; await A.locator('[data-ytupload="gameplay"]').setInputFiles("/tmp/game.webm");
await A.locator('[data-ytfile="gameplay"] video').waitFor({ timeout: 60000 });
await page.waitForFunction(() => document.querySelector('[data-ytfile="gameplay"] video').readyState >= 1);
check("uploading keeps the original, and it plays", r2.size === before + 1 && [...r2.values()].at(-1).equals(fs.readFileSync("/tmp/game.webm")));
await A.locator('[data-ytupload="gui"]').setInputFiles([1, 2].map((n) => ({ name: `g${n}.jpg`, mimeType: "image/jpeg", buffer: jpg }))); await A.locator(".yt__shots figure").nth(1).waitFor();
await A.locator("[name=instructions]").fill("Typing that isn't saved");
await A.locator('[data-ytrun="start"]').click();
await page.locator("text=Save your changes first").first().waitFor();
await A.locator('[data-part="inputs"] button[type=submit]').click(); await A.locator('[data-part="inputs"] [data-ytunsaved]').waitFor({ state: "hidden" });
await A.locator('[data-ytrun="start"]').click(); await A.locator('[data-ytrun="pause"]').waitFor();
await A.locator(".yt__pipe li", { hasText: "Claude does this in chat" }).first().waitFor();
check("no page text asks for a Claude key", !/API key/.test(await A.innerText()));
await A.locator("[name=notes]").fill("Still typing");
await A.locator("[data-ytback]").click(); await A.locator("[data-ythelper]").click(); await A.locator(".yt__updates", { hasText: "until you turn this off" }).waitFor();
check("live updates turn on with one press", true);
const chat = (path, body) => page.evaluate(async ([u, b]) => { const r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }); return r.json(); }, [path, body]);
const pid = env.DB._raw.prepare("SELECT id FROM yt_projects ORDER BY created_at DESC, rowid DESC LIMIT 1").get().id, W = `${Y}/projects/${pid}`;
await chat(W + "/editor", { action: "start", step: "Watching the gameplay" });
await A.locator(".yt__live", { hasText: "Watching the gameplay" }).waitFor();
check("the front page shows what Claude is doing, by itself", (await A.locator(".yt__live").innerText()).includes("Analyzing Gameplay and Script"));
await page.screenshot({ path: "/tmp/st-live.png" });
await A.locator(".yt__live").click(); await A.locator(".yt__pipe li[data-state=progress]", { hasText: "Watching the gameplay" }).waitFor();
await chat(W + "/editor", { action: "progress", step: "Reading the menu", progress: 70 });
await A.locator(".yt__now", { hasText: "Reading the menu" }).waitFor();
check("each step shows up without a refresh", true);
env.DB._raw.exec("DELETE FROM admin_gate");
let cur = (await chat(W + "/editor", { action: "note", note: "Found 12 features" })).data;
cur = (await chat(W, { rev: cur.rev, features: "Auto Parry", keyless: "no", analysis: "Fights." })).data;
await A.locator(".yt__pipe li[data-state=completed]").nth(1).waitFor();
check("updates and the tracker keep going after the passcode times out", cur.stages[1].state === "completed");
check("…without losing what's being typed", await A.locator("[name=notes]").inputValue() === "Still typing");
await A.locator('[data-ytupload="thumbnail"]').count();
await page.reload(); await pass2(); await A.locator('[data-admintab="yt"]').click(); await A.locator(".yt__card, .yt__live").first().click(); await A.locator(".yt__pipe").waitFor();
await A.locator('[data-ytupload="thumbnail"]').setInputFiles({ name: "t.jpg", mimeType: "image/jpeg", buffer: jpg });
await A.locator("[data-ytapprove]").waitFor({ timeout: 20000 });
await page.screenshot({ path: "/tmp/st-work.png" });
await chat(W + "/editor", { action: "start", stage: "edit", step: "Rendering the video", progress: 60 });
await A.locator(".yt__live", { hasText: "Rendering the video" }).waitFor();
check("Claude can edit while the thumbnail waits for approval", await A.locator('.yt__pipe li[data-state="review"]').count() === 1 && await A.locator('.yt__pipe li[data-state="progress"]', { hasText: "Rendering the video" }).count() === 1);
await page.screenshot({ path: "/tmp/st-ahead.png" });
check("a stage Claude doesn't do can't be started ahead", (await chat(W + "/editor", { action: "start", stage: "upload" })).ok === false);
await chat(W + "/editor", { action: "release", stage: "edit" }); await A.locator(".yt__live").waitFor({ state: "detached" });
await A.locator('[data-ytplace="thumbnail"]').click(); await page.waitForTimeout(400); await page.screenshot({ path: "/tmp/st-thumb.png" });
await page.reload(); await A.locator('[data-admintab="yt"]').click(); await A.locator(".yt__card").first().click(); await A.locator(".yt__pipe").waitFor();
check("a refresh loses nothing", await A.locator('.yt__pipe li[data-state="review"]').count() === 1 && await A.locator('.yt__pipe li[data-state="completed"]').count() === 2);
await A.locator("[data-ytapprove]").click(); await page.waitForTimeout(500);
check("approve needs saved text first, or goes through", await A.locator('.yt__pipe li[data-state="completed"]').count() >= 3);
await A.locator("[name=yt_title]").fill("Kept through a timeout"); env.DB._raw.exec("DELETE FROM admin_gate; DELETE FROM yt_settings WHERE key = 'helper'");
await A.locator("[name=passcode]").waitFor({ timeout: 15000 }); await pass2(); await A.locator("[name=yt_title]").waitFor();
check("a passcode timeout doesn't lose the text", await A.locator("[name=yt_title]").inputValue() === "Kept through a timeout");
await A.locator('[data-part="details"] button[type=submit]').click(); await page.waitForTimeout(400);
for (const [w, h] of [[390, 844], [768, 1024]]) {
  await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(300);
  const over = () => A.locator(".sheet__panel").evaluate((n) => n.scrollWidth - n.clientWidth);
  check(`${w}px workspace: nothing runs off the side`, await over() <= 1); await page.screenshot({ path: `/tmp/st-${w}.png` });
  for (const s of ["studio", "history", "settings", "integrations"]) { await A.locator(`[data-ytsection="${s}"]`).click(); await page.waitForTimeout(300); check(`${w}px ${s}: nothing runs off the side`, await over() <= 1); }
  await A.locator('[data-ytsection="studio"]').click(); await A.locator(".yt__card").first().click(); await A.locator(".yt__pipe").waitFor();
}
await A.locator("[data-ytdelete]").click(); await A.locator(".yt__hero").waitFor(); await page.waitForTimeout(300);
check("deleting removes its files, storage too", env.DB._raw.prepare("SELECT COUNT(*) n FROM yt_projects").get().n === 1 && r2.size === before);
await A.locator('[data-admintab="scripts"]').click(); await A.locator(".adm__pills").first().waitFor();
check("the other tabs still open", await A.locator("[data-ytroot]").count() === 0);
check("no page errors or CSP blocks", errors.length === 0, errors.join(" | "));
await browser.close(); server.close(); globalThis.fetch = realFetch;
process.exit(done() ? 1 : 0);
