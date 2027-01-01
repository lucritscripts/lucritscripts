// Manual #general posts from the admin panel (Jan 2027).
//
// "make a part on the admin page where i can choose manually if i want a script
// sent to the discord through the general telling ppl to support it … with any
// script, not just the scripts that just got posted to the yt."
import crypto from "node:crypto";
import { chromium } from "playwright";
import worker from "../_worker.js";
import { CHROME, freshEnv, serve, counter } from "./harness.mjs";

const PORT = 8183;
const AT = `http://localhost:${PORT}`;
const { check, done } = counter();
const derive = (p) => crypto.pbkdf2Sync(p, Buffer.from("lucrit-admin-v1", "utf8"), 310000, 32, "sha256").toString("hex");
const hex = (s) => crypto.createHash("sha256").update(s).digest("hex");

// Discord, stubbed: a server with a "💬・general" text channel.
const DC = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith("https://discord.com/api/v10/")) {
    const path = u.slice("https://discord.com/api/v10".length), method = init.method || "GET";
    DC.push({ method, path, body: init.body ? JSON.parse(init.body) : null });
    const J = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
    if (path === "/guilds/G1/channels" && method === "GET") return J([{ id: "c-rules", type: 0, name: "rules" }, { id: "c-general", type: 0, name: "💬・general" }]);
    if (path === "/guilds/G1/channels") return J({ id: "c-new" + DC.length, type: 0 });
    if (/\/messages$/.test(path)) return J({ id: "m" + DC.length });
    return J({});
  }
  if (/tr\.rbxcdn\.com|youtube\.com\/feeds/.test(u)) return new Response("", { status: 404 });
  return realFetch(url, init);
};
const general = () => DC.filter((x) => x.method === "POST" && x.path === "/channels/c-general/messages");

const env = freshEnv(worker, { SITE_URL: "https://lucritscripts.site", ADMIN_PASS_HASH: hex(derive("open-sesame")), DISCORD_BOT_TOKEN: "bot", DISCORD_GUILD_ID: "G1" });
let ipN = 0;
async function call(method, path, body, cookie) {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": `10.9.0.${++ipN % 250}` };
  if (cookie) headers.Cookie = cookie;
  const res = await worker.fetch(new Request("https://lucrit.test" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil: () => {} });
  const set = res.headers.getSetCookie?.() || [];
  return { status: res.status, json: await res.json().catch(() => ({})), cookie: set.map((c) => c.split(";")[0]).join("; ") };
}

const staff = (await call("POST", "/api/admin/unlock", { derived: derive("open-sesame") })).cookie;
const maker = (await call("POST", "/api/auth/signup", { username: "Maker", email: "maker@example.com", authKey: hex("pw") })).cookie;
const pub = await call("POST", "/api/scripts", {
  title: "Noclip Hub", game: "Blox Fruits", category: "movement", keyless: true, captcha: true, tags: ["demo"],
  desc: "A movement script that lets you fly, noclip and run faster around the whole map. ".repeat(8),
  code: 'local Players = game:GetService("Players")\nprint(Players.LocalPlayer)', thumbnail: "https://tr.rbxcdn.com/a/768/432/Image/Png",
}, maker);
const id = pub.json.data?.id;
const G = "/api/admin/discord/general";

console.log("The API");
check("a script to post", Boolean(id), JSON.stringify(pub.json));
check("staff only (GET and POST)", (await call("GET", `${G}?id=${id}`)).status === 423 && (await call("POST", G, { id })).status === 423
  && (await call("POST", G, { id }, maker)).status === 423);
let r = await call("GET", `${G}?id=${id}`, undefined, staff);
check("the box gets the script, the bot's state, no video yet, never posted", r.json.data?.title === "Noclip Hub" && r.json.data.game === "Blox Fruits"
  && r.json.data.keyless === true && r.json.data.ready === true && r.json.data.video === "" && r.json.data.lastAt === 0, JSON.stringify(r.json));
check("an unknown script is refused", (await call("GET", `${G}?id=s_nope`, undefined, staff)).status === 404);
check("a link that isn't a YouTube video is refused", (await call("POST", G, { id, videoUrl: "https://evil.example/watch?v=abc123" }, staff)).status === 400);

const before = general().length;
r = await call("POST", G, { id, videoUrl: "", ping: true }, staff);
const m1 = general().at(-1)?.body || {};
const b1 = m1.components?.[0]?.components || [];
check("sends one post to #general (found by name)", r.json.ok && general().length === before + 1, JSON.stringify(r.json));
check("…@everyone, asking people to support it", /^@everyone\n🔥 \*\*GO SUPPORT THIS SCRIPT!\*\* 🔥/.test(m1.content) && /Blox Fruits · Noclip Hub\*\* \(KEYLESS\)/.test(m1.content)
  && /Give it a like on the site/.test(m1.content) && m1.allowed_mentions?.parse?.includes("everyone"), m1.content);
check("…with a Get Script button (tagged ?ref=discord) and no video button", b1.length === 1 && b1[0].label === "🔗 Get Script"
  && b1[0].url === `https://lucritscripts.site/creations/Maker/${id.replace(/^s_/, "")}?ref=discord`, JSON.stringify(b1));
r = await call("GET", `${G}?id=${id}`, undefined, staff);
check("the box then says when it was last posted", r.json.data.lastAt > 0);

r = await call("POST", G, { id, videoUrl: "https://youtu.be/VIDabc12345", ping: false }, staff);
const m2 = general().at(-1)?.body || {};
check("with a video and no ping: like/comment the video, nobody pinged", r.json.ok && !/@everyone/.test(m2.content) && (m2.allowed_mentions?.parse || []).length === 0
  && /NEW VIDEO \+ SCRIPT/.test(m2.content) && /Like the video/.test(m2.content) && m2.content.includes("https://youtu.be/VIDabc12345")
  && m2.components[0].components.some((b) => b.label === "▶ Watch the Video" && b.url === "https://youtu.be/VIDabc12345"), m2.content);
check("no #general channel was made (it uses the one that's there)", !DC.some((x) => x.method === "POST" && x.path === "/guilds/G1/channels" && /general/.test(x.body?.name || "")));

await call("GET", "/api/admin/yt/projects", undefined, staff);   // makes the Studio's tables
env.DB._raw.prepare(`INSERT INTO yt_projects (id, name, listing_id, youtube_url, created_at, updated_at) VALUES ('yt_aaaaaaaaaaaa', 'x', ?, 'https://youtu.be/STUDIOvid01', 1, 1)`).run(id);
r = await call("GET", `${G}?id=${id}`, undefined, staff);
check("a Studio script's video is filled in for you", r.json.data.video === "https://youtu.be/STUDIOvid01", JSON.stringify(r.json.data));

env.DB._raw.prepare(`UPDATE scripts SET removed = 1 WHERE id = ?`).run(id);
check("a taken-down script can't be posted", (await call("POST", G, { id }, staff)).status === 400);
env.DB._raw.prepare(`UPDATE scripts SET removed = 0 WHERE id = ?`).run(id);
delete env.DISCORD_BOT_TOKEN;
check("without the bot: said plainly", (await call("POST", G, { id }, staff)).status === 503 && (await call("GET", `${G}?id=${id}`, undefined, staff)).json.data.ready === false);
env.DISCORD_BOT_TOKEN = "bot";

console.log("\nThe admin panel");
const server = await serve(worker, env, PORT);
const browser = await chromium.launch({ executablePath: CHROME });
const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, bypassCSP: true });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.addInitScript(() => localStorage.setItem("lucrit:human", JSON.stringify({ at: Date.now(), v: 1 })));
await page.goto(`${AT}/admin`);
await page.locator("#admin [name=passcode]").fill("open-sesame");
await page.locator("#admin [data-passform] button[type=submit]").click();
await page.locator('#admin [data-admintab="scripts"]').waitFor({ timeout: 30000 });
await page.locator('#admin [data-admintab="scripts"]').click();
const row = page.locator(`#admin tr[data-script="${id}"]`).first();
await row.waitFor({ timeout: 15000 });
check("every live script has a 📣 #general button", await row.locator('[data-adminact="general"]').count() === 1);
await row.locator('[data-adminact="general"]').click();
const box = page.locator("#admin [data-generalrow]");
await box.waitFor({ timeout: 10000 });
check("it opens a box with the Studio video filled in and @everyone on", (await box.locator("[data-genvideo]").inputValue()) === "https://youtu.be/STUDIOvid01"
  && await box.locator("[data-genping]").isChecked() && /filled in from the Studio/.test(await box.textContent()));
check("…says it was posted before", /Already posted in #general/.test(await box.textContent()));
check("…and previews the message", /^@everyone\n🚨 NEW VIDEO \+ SCRIPT JUST DROPPED!/.test(await box.locator("[data-genpreview]").textContent()));
await box.locator("[data-genping]").uncheck();
await box.locator("[data-genvideo]").fill("");
const pv = await box.locator("[data-genpreview]").textContent();
check("the preview follows the ping and the video box", !/@everyone/.test(pv) && /GO SUPPORT THIS SCRIPT/.test(pv) && /\[🔗 Get Script\]$/.test(pv), pv);
await box.locator("[data-genvideo]").fill("not a link");
await box.locator('[data-adminact="sendgeneral"]').click();
await page.waitForTimeout(600);
check("a bad link shows the server's reason and keeps the box open", /isn't a YouTube video link/.test(await box.locator("[data-genmsg]").textContent()));
await box.locator("[data-genvideo]").fill("https://www.youtube.com/watch?v=PANELvid123");
await box.locator("[data-genping]").check();
const n = general().length;
await box.locator('[data-adminact="sendgeneral"]').click();
await page.locator("#admin [data-generalrow]").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
const m3 = general().at(-1)?.body || {};
check("Send posts it and closes the box", general().length === n + 1 && /^@everyone/.test(m3.content) && m3.content.includes("PANELvid123")
  && (await page.locator("#admin [data-generalrow]").count()) === 0);
check("no page errors", errors.length === 0, errors.join(" | "));

await browser.close();
server.close();
globalThis.fetch = realFetch;
done();
