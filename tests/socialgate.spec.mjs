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
    window.__lucritWatchMs = 2000;
    window.__lucritYtEmbedBase = "/tests/fixtures/ytfake.html?v=";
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
  check("pressing the step first shows the four tasks", await gate.locator("[data-task]").count() === 4);
  check("…and Continue is locked until they're done", await gate.locator("[data-socialgo]").isDisabled());
  const iconBg = (id) => gate.locator(`[data-task="${id}"] [data-icon]`).evaluate((n) => getComputedStyle(n).backgroundColor);
  check("Discord row is purple", (await iconBg("discord")) === "rgb(88, 101, 242)", await iconBg("discord"));
  const reds = await Promise.all(["subscribe", "like", "watch"].map(iconBg));
  check("the three YouTube rows are red", reds.every((c) => c === "rgb(229, 37, 42)"), reds.join(" "));
  check("each row has its own icon", JSON.stringify(await gate.locator("[data-icon]").evaluateAll((ns) => ns.map((n) => n.dataset.icon))) === JSON.stringify(["chat", "bell", "thumb", "play"]));
  check("still on the site (not sent to LootLabs yet)", page.url().startsWith(AT));

  // One at a time: starting a second task resets the one that was running.
  await gate.locator('[data-socialtask="discord"]').click();
  await page.waitForTimeout(150);
  await gate.locator('[data-socialtask="subscribe"]').click();
  check("starting a 2nd task resets the running one", (await gate.locator('[data-socialtask="discord"]').textContent()) === "Join Discord"
    && /Checking/.test(await gate.locator('[data-socialtask="subscribe"]').textContent()));
  check("…and says so", /One step at a time — “Join our Discord” was reset/.test(await gate.innerText()));
  // The page ticks every half second, so wait for the result rather than a fixed pause.
  const doneSoon = async (id) => {
    const t0 = Date.now(); let txt = "";
    while (Date.now() - t0 < 4000) { txt = await gate.locator(`[data-socialtask="${id}"]`).textContent(); if (txt === "Done ✓") break; await page.waitForTimeout(100); }
    return txt;
  };
  const subTxt = await doneSoon("subscribe");
  check("the new one still finishes", subTxt === "Done ✓", subTxt);
  for (const t of ["discord", "like"]) {
    await gate.locator(`[data-socialtask="${t}"]`).click();
    check(`${t}: a task doesn't count the moment it's clicked`, /Checking/.test(await gate.locator(`[data-socialtask="${t}"]`).textContent()));
    const txt = await doneSoon(t);
    check(`${t}: counts after the wait`, txt === "Done ✓", txt);
  }
  const opened = await page.evaluate(() => window.__opened);
  check("Join Discord opens the invite", opened.includes(INVITE), opened.join(" "));
  check("Subscribe opens the channel with the subscribe prompt", opened.includes("https://www.youtube.com/@LucritScripts?sub_confirmation=1"));
  check("Like opens the video", opened.includes("https://www.youtube.com/watch?v=abcDEF12345"));
  check("the three tab tasks are done", await gate.locator("text=Done ✓").count() === 3);
  check("Continue still locked: the video isn't watched yet", await gate.locator("[data-socialgo]").isDisabled());

  // Watch it here: the video plays on this page; only playing time counts.
  check("the player is hidden until Watch is pressed", !(await gate.locator("[data-watchbox]").isVisible()));
  await gate.locator('[data-socialtask="watch"]').click();
  check("Watch shows the video on the page", await gate.locator("[data-watchframe]").isVisible());
  const src = await gate.locator("[data-watchframe]").getAttribute("src");
  check("…the latest video, with the player API on", /v=abcDEF12345/.test(src) && /enablejsapi=1/.test(src) && /origin=/.test(src), src);
  const player = page.frameLocator("[data-watchframe]");
  await player.locator("#play").waitFor();
  await page.waitForTimeout(800);
  check("nothing counts before play is pressed", (await gate.locator("[data-watchtext]").textContent()).includes("Press play"), await gate.locator("[data-watchtext]").textContent());
  await player.locator("#play").click();
  await page.waitForTimeout(900);
  await player.locator("#pause").click();
  await page.waitForTimeout(200);
  const w1 = await gate.locator("[data-watchbar]").evaluate((n) => parseFloat(n.style.width));
  await page.waitForTimeout(1200);
  const w2 = await gate.locator("[data-watchbar]").evaluate((n) => parseFloat(n.style.width));
  check("playing counts", w1 > 20, String(w1));
  check("paused: the timer stops", Math.abs(w2 - w1) < 1 && /Paused/.test(await gate.locator("[data-watchtext]").textContent()), `${w1} → ${w2}`);
  check("…and Continue stays locked", await gate.locator("[data-socialgo]").isDisabled());
  await player.locator("#play").click();
  const wt = await doneSoon("watch");
  check("after enough playing time the watch step is done", wt === "Done ✓", wt);
  check("all four done: Continue unlocks", !(await gate.locator("[data-socialgo]").isDisabled()));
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
  // Remembered (Jan 2027): this browser did all four, so the next unlock goes straight on.
  await page.goto(`${AT}/`);
  const memo = await page.evaluate(() => JSON.parse(localStorage.getItem("lucrit:steps") || "{}"));
  check("finished steps are remembered in this browser", ["discord:", "subscribe:", "like:", "watch:abcDEF12345"].every((k) => Object.keys(memo).some((m) => m.startsWith(k))), JSON.stringify(memo));
  await page.evaluate(() => { localStorage.removeItem("lucrit:flow"); sessionStorage.clear(); });
  await page.goto(`${AT}/unlock/lootlabs?s=${id}`);
  await page.locator('#unlock [data-ufl="go"]').waitFor();
  await page.waitForTimeout(400);
  await Promise.all([page.waitForURL(/loot-link\.com/, { timeout: 8000 }).catch(() => {}), page.locator('#unlock [data-ufl="go"]').click()]);
  check("a new unlock after doing all four: no steps, straight to LootLabs", (await page.locator("[data-socialgate]").count()) === 0 && /loot-link\.com/.test(page.url()), page.url());

  // A new video: Like and Watch come back, Discord and Subscribe don't.
  await call("POST", "/api/admin/social", { youtubeChannel: "https://www.youtube.com/@LucritScripts", youtubeVideo: "https://www.youtube.com/watch?v=NEWvid98765", on: true }, staff);
  {
    const v2 = await visitor();
    await v2.page.addInitScript((m) => { if (!localStorage.getItem("lucrit:steps")) localStorage.setItem("lucrit:steps", m); }, JSON.stringify(memo));
    await v2.page.goto(`${AT}/unlock/lootlabs?s=${id}`);
    await v2.page.locator('#unlock [data-ufl="go"]').waitFor();
    await v2.page.locator('#unlock [data-ufl="go"]').click();
    const g2 = v2.page.locator("[data-socialgate]");
    await g2.locator("[data-task]").first().waitFor({ timeout: 5000 }).catch(() => {});
    const left = await g2.locator("[data-task]").evaluateAll((ns) => ns.map((n) => n.dataset.task).join(","));
    check("a new video: only Like and Watch are asked", left === "like,watch", left);
    check("…and it says why", /Only 2 steps left: you did the others last time/.test(await g2.innerText()));
    await v2.ctx.close();
  }
  await call("POST", "/api/admin/social", { youtubeChannel: "https://www.youtube.com/@LucritScripts", youtubeVideo: "https://www.youtube.com/watch?v=abcDEF12345", on: true }, staff);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await ctx.close();
}

{
  // Quitting halfway keeps what was done.
  const { ctx, page } = await visitor();
  await page.goto(`${AT}/unlock/lootlabs?s=${id}`);
  await page.locator('#unlock [data-ufl="go"]').waitFor();
  await page.locator('#unlock [data-ufl="go"]').click();
  const g = page.locator("[data-socialgate]");
  await g.locator("[data-task]").first().waitFor();
  await g.locator('[data-socialtask="discord"]').click();
  const t0 = Date.now();
  while (Date.now() - t0 < 4000 && (await g.locator('[data-socialtask="discord"]').textContent()) !== "Done ✓") await page.waitForTimeout(100);
  await g.locator("[data-socialcancel]").click();
  await page.evaluate(() => { localStorage.removeItem("lucrit:flow"); sessionStorage.clear(); });
  await page.goto(`${AT}/unlock/lootlabs?s=${id}`);
  await page.locator('#unlock [data-ufl="go"]').waitFor();
  await page.locator('#unlock [data-ufl="go"]').click();
  await g.locator("[data-task]").first().waitFor({ timeout: 5000 }).catch(() => {});
  const rest = await g.locator("[data-task]").evaluateAll((ns) => ns.map((n) => n.dataset.task).join(","));
  check("quit after Discord: next time only the other three", rest === "subscribe,like,watch", rest);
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
  check("a new unlock asks again (every unlock)", await page.locator("[data-socialgate] [data-task]").count() === 4);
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
