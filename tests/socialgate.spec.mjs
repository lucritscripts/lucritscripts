// Join the Discord, subscribe, like the video — before LootLabs / Linkvertise
// (28 Dec 2026). The owner sets the channel and the video in /admin → Unlock
// tasks; every unlock asks once, before its first sponsor step.
import crypto from "node:crypto";
import { chromium } from "playwright";
import worker from "../_worker.js";
import { CHROME, freshEnv, serve, counter, person } from "./harness.mjs";

const PORT = 8161;
const AT = `http://localhost:${PORT}`;
const { check, done } = counter();

const realFetch = globalThis.fetch;
let lockers = 0;
let feedCalls = 0;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith("https://www.youtube.com/feeds/videos.xml")) {
    feedCalls++;
    return new Response(`<feed><entry><yt:videoId>NEWEST12345</yt:videoId></entry><entry><yt:videoId>OLDER123456</yt:videoId></entry></feed>`,
      { status: 200, headers: { "Content-Type": "application/xml" } });
  }
  if (String(url).startsWith("https://creators.lootlabs.gg/")) {
    lockers++;
    return new Response(JSON.stringify({ type: "created", message: [{ loot_url: `https://loot-link.com/s?L${lockers}` }] }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  }
  return realFetch(url, init);
};

const derive = (p) => crypto.pbkdf2Sync(p, Buffer.from("lucrit-admin-v1", "utf8"), 310000, 32, "sha256").toString("hex");
const hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
const INVITE = "https://discord.gg/u5mCFs3T4W";
const env = freshEnv(worker, {
  LOOTLABS_TOKEN: "t", SITE_URL: "https://lucritscripts.site", LOOTLABS_LINKS: "api",
  ADMIN_PASS_HASH: hex(derive("open-sesame")), DISCORD_INVITE: INVITE,
});
let ipN = 0;
const call = async (method, path, body, cookie) => {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": `203.0.113.${++ipN % 250}` };
  if (cookie) headers.Cookie = cookie;
  const res = await worker.fetch(new Request("https://lucrit.test" + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {} });
  const set = res.headers.getSetCookie?.() || [];
  let json = null; try { json = JSON.parse(await res.text()); } catch { /* */ }
  return { status: res.status, json, cookie: set.map((c) => c.split(";")[0]).join("; ") };
};

console.log("Settings (/admin → Unlock tasks)");
let r = await call("GET", "/api/config");
check("config carries the Discord invite for the steps", r.json?.data?.social?.discord === INVITE, JSON.stringify(r.json?.data?.social));
check("with nothing set: the Lucrit Scripts channel", r.json.data.social.youtubeChannel === "https://www.youtube.com/@LucritScripts", r.json.data.social.youtubeChannel);
check("…and its newest upload to like, looked up automatically", r.json.data.social.youtubeVideo === "https://www.youtube.com/watch?v=NEWEST12345" && r.json.data.social.videoAuto === true, r.json.data.social.youtubeVideo);
await call("GET", "/api/config");
check("…the lookup is cached, not done on every page", feedCalls === 1, String(feedCalls));
r = await call("POST", "/api/admin/social", { youtubeChannel: "https://www.youtube.com/@x" });
check("only staff can set them", r.status === 423, String(r.status));
const staff = (await call("POST", "/api/admin/unlock", { derived: derive("open-sesame") })).cookie;
r = await call("POST", "/api/admin/social", { youtubeChannel: "https://evil.example/@x", youtubeVideo: "" }, staff);
check("a non-YouTube channel link is refused", r.status === 400, String(r.status));
r = await call("POST", "/api/admin/social", { youtubeChannel: "https://www.youtube.com/@LucritScripts", youtubeVideo: "https://evil.example/watch?v=abcdefghijk" }, staff);
check("a non-YouTube video link is refused", r.status === 400, String(r.status));
r = await call("POST", "/api/admin/social", { youtubeChannel: "https://m.youtube.com/@LucritScripts/", youtubeVideo: "https://youtube.com/shorts/abcDEF12345?si=xyz" }, staff);
check("valid links are saved, tidied", r.json?.data?.youtubeChannel === "https://www.youtube.com/@LucritScripts"
  && r.json?.data?.youtubeVideo === "https://www.youtube.com/watch?v=abcDEF12345", JSON.stringify(r.json?.data));
r = await call("GET", "/api/config");
check("…and served to the site (a pinned video wins over the newest)", r.json.data.social.youtubeChannel === "https://www.youtube.com/@LucritScripts"
  && r.json.data.social.youtubeVideo === "https://www.youtube.com/watch?v=abcDEF12345" && r.json.data.social.videoAuto === false && r.json.data.social.on === true);
const src = (await import("node:fs")).readFileSync(new URL("../assets/js/socialgate.js", import.meta.url), "utf8");
check("each task waits 15 seconds", /\|\| 15000;/.test(src));

console.log("\nThe unlock page");
const server = await serve(worker, env, PORT);
const browser = await chromium.launch({ executablePath: CHROME });
const maker = await person(browser, AT, "Maker");
const pub = await maker.page.evaluate(async () => (await fetch("/api/scripts", {
  method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ title: "Blox Fruits Auto Farm", game: "Blox Fruits", category: "combat", keyless: true,
    tags: ["AutoFarm"], captcha: true, thumbnail: "https://tr.rbxcdn.com/a/768/432/Image/Png",
    desc: "Auto farms levels and bosses for you with a simple menu. ".repeat(12),
    code: 'loadstring(game:HttpGet("https://raw.githubusercontent.com/a/b/main/c.lua"))()' }),
})).json());
const id = pub.data.id;
await maker.ctx.close();

async function visitor() {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route(/loot-link\.com|lootdest|tr\.rbxcdn\.com|fonts\.g/, (rt) => rt.fulfill({ status: 200, body: "ok" }));
  await page.addInitScript(() => {
    localStorage.setItem("lucrit:human", JSON.stringify({ at: Date.now(), v: 1 }));
    localStorage.setItem("lucrit:socialtest", "1");
    window.__lucritNoAdTag = true;
    window.__lucritSocialWait = 400;
    window.__opened = [];
    window.open = (u) => { window.__opened.push(String(u)); return {}; };
  });
  return { ctx, page, errors };
}

{
  const { ctx, page, errors } = await visitor();
  await page.goto(`${AT}/unlock/lootlabs?s=${id}`);
  await page.locator('#unlock [data-ufl="go"]').waitFor();
  await page.locator('#unlock [data-ufl="go"]').click();
  const gate = page.locator("[data-socialgate]");
  await gate.locator("[data-task]").first().waitFor();
  check("pressing the step first shows the three tasks", await gate.locator("[data-task]").count() === 3);
  check("…and Continue is locked until they're done", await gate.locator("[data-socialgo]").isDisabled());
  check("still on the site (not sent to LootLabs yet)", page.url().startsWith(AT));
  for (const t of ["discord", "subscribe", "like"]) await gate.locator(`[data-socialtask="${t}"]`).click();
  const opened = await page.evaluate(() => window.__opened);
  check("Join Discord opens the invite", opened.includes(INVITE), opened.join(" "));
  check("Subscribe opens the channel with the subscribe prompt", opened.includes("https://www.youtube.com/@LucritScripts?sub_confirmation=1"));
  check("Like opens the video", opened.includes("https://www.youtube.com/watch?v=abcDEF12345"));
  check("a task doesn't count the moment it's clicked", await gate.locator("[data-socialgo]").isDisabled());
  await page.waitForTimeout(1200);
  check("after a moment away they all count", await gate.locator("text=Done ✓").count() === 3);
  check("Continue unlocks", !(await gate.locator("[data-socialgo]").isDisabled()));
  await Promise.all([page.waitForURL(/loot-link\.com/, { timeout: 8000 }).catch(() => {}), gate.locator("[data-socialgo]").click()]);
  check("Continue goes on to LootLabs", /loot-link\.com/.test(page.url()), page.url());

  // Back without finishing step 1: same unlock, no second round of tasks.
  await page.goto(`${AT}/unlock/lootlabs`);
  await page.locator('#unlock [data-ufl]').first().waitFor();
  const retry = page.locator('#unlock [data-ufl="retry"]');
  if (await retry.count()) { await retry.click(); }
  await page.locator('#unlock [data-ufl="go"]').waitFor({ timeout: 8000 }).catch(() => {});
  if (await page.locator('#unlock [data-ufl="go"]').count()) {
    await Promise.all([page.waitForURL(/loot-link\.com/, { timeout: 8000 }).catch(() => {}), page.locator('#unlock [data-ufl="go"]').click()]);
    check("the same unlock doesn't ask again", (await page.locator("[data-socialgate]").count()) === 0 && /loot-link\.com/.test(page.url()), page.url());
  } else check("the same unlock doesn't ask again", false, "no step button");
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

{
  // A new unlock asks again.
  const { ctx, page } = await visitor();
  await page.goto(`${AT}/unlock/lootlabs?s=${id}`);
  await page.evaluate(() => { localStorage.removeItem("lucrit:flow"); });
  await page.goto(`${AT}/unlock/lootlabs?s=${id}`);
  await page.locator('#unlock [data-ufl="go"]').waitFor();
  await page.locator('#unlock [data-ufl="go"]').click();
  await page.locator("[data-socialgate] [data-task]").first().waitFor({ timeout: 5000 }).catch(() => {});
  check("a new unlock asks again (every unlock)", await page.locator("[data-socialgate] [data-task]").count() === 3);
  await page.locator("[data-socialcancel]").click();
  check("Cancel closes it and stays here", await page.locator("[data-socialgate]").count() === 0 && page.url().startsWith(AT));
  await ctx.close();
}

{
  // Switched off in admin: straight to the sponsor.
  await call("POST", "/api/admin/social", { youtubeChannel: "https://www.youtube.com/@LucritScripts", youtubeVideo: "", on: false }, staff);
  const { ctx, page } = await visitor();
  await page.goto(`${AT}/unlock/lootlabs?s=${id}`);
  await page.locator('#unlock [data-ufl="go"]').waitFor();
  await page.waitForTimeout(600);
  await Promise.all([page.waitForURL(/loot-link\.com/, { timeout: 8000 }).catch(() => {}), page.locator('#unlock [data-ufl="go"]').click()]);
  check("switched off: no tasks, straight to LootLabs", /loot-link\.com/.test(page.url()), page.url());
  await ctx.close();
}

await browser.close();
server.close();
done();
