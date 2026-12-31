// Money tab and Lucrit Pass (31 Dec 2026).
//
// "we need to improve profit margins": the site counts where visitors come
// from and how far they get through each sponsor, and sells a $1.99/month
// Ko-fi pass that switches off ads and every unlock step.
import crypto from "node:crypto";
import fs from "node:fs";
import { chromium } from "playwright";
import worker from "../_worker.js";
import { CHROME, freshEnv, serve, counter, person } from "./harness.mjs";

const PORT = 8171;
const AT = `http://localhost:${PORT}`;
const { check, done } = counter();

const realFetch = globalThis.fetch;
let lockers = 0;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith("https://creators.lootlabs.gg/")) {
    lockers++;
    return new Response(JSON.stringify({ type: "created", message: [{ loot_url: `https://loot-link.com/s?L${lockers}` }] }),
      { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (String(url).startsWith("https://www.youtube.com/feeds/")) return new Response("<feed></feed>", { status: 200 });
  return realFetch(url, init);
};

const derive = (p) => crypto.pbkdf2Sync(p, Buffer.from("lucrit-admin-v1", "utf8"), 310000, 32, "sha256").toString("hex");
const hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
const env = freshEnv(worker, {
  LOOTLABS_TOKEN: "t", SITE_URL: "https://lucritscripts.site", LOOTLABS_LINKS: "api",
  ADMIN_PASS_HASH: hex(derive("open-sesame")), KOFI_TOKEN: "kofi-secret-123",
});
let ipN = 0;
const call = async (method, path, body, cookie, { raw = false, ip } = {}) => {
  const headers = { "CF-Connecting-IP": ip || `198.51.100.${++ipN % 250}` };
  if (!raw) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const res = await worker.fetch(new Request("https://lucrit.test" + path, {
    method, headers, body: body == null ? undefined : raw ? body : JSON.stringify(body) }), env, { waitUntil() {} });
  const set = res.headers.getSetCookie?.() || [];
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text, set, cookie: set.map((c) => c.split(";")[0]).filter((c) => !/=$/.test(c)).join("; ") };
};
const kofi = (data) => call("POST", "/api/kofi", new URLSearchParams({ data: JSON.stringify(data) }), null, { raw: true });
const stats = () => env.DB._raw.prepare(`SELECT ref, script, ev, SUM(n) AS n FROM stats_daily GROUP BY ref, script, ev`).all();
const stat = (ev, ref, script) => stats().filter((r) => r.ev === ev && (!ref || r.ref === ref) && (script === undefined || r.script === script))
  .reduce((a, r) => a + r.n, 0);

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
const staff = (await call("POST", "/api/admin/unlock", { derived: derive("open-sesame") })).cookie;

console.log("Counting (POST /api/ev)");
let r = await call("POST", "/api/ev", { ev: "visit", ref: "YT!!", script: id });
check("a visit is counted", r.json?.counted === true, JSON.stringify(r.json));
check("…under a tidied source and the script", stat("visit", "yt", id) === 1, JSON.stringify(stats()));
r = await call("POST", "/api/ev", { ev: "unlock_lootlabs", ref: "yt", script: id });
check("the page can't claim an unlock (only the server counts those)", r.status === 400 && stat("unlock_lootlabs") === 0);
r = await call("POST", "/api/ev", { ev: "visit", ref: "", script: "../etc" });
check("no source = direct, a bad script id is dropped", stat("visit", "direct", "") === 1, JSON.stringify(stats()));
let limited = 0;
for (let i = 0; i < 45; i++) { const x = await call("POST", "/api/ev", { ev: "steps_open" }, null, { ip: "203.0.113.99" }); if (x.json?.counted === false) limited++; }
check("one connection can't flood the numbers", limited === 5 && stat("steps_open") === 40, `${limited} / ${stat("steps_open")}`);

console.log("\nThe server counts each sponsor's starts and finishes");
const ip = "198.51.100.200";
r = await call("POST", "/api/unlock/flow", { scriptId: id, provider: "lootlabs" }, "lref=yt", { ip });
const flowId = r.json?.data?.flowId;
check("starting LootLabs counts a start for YouTube", stat("start_lootlabs", "yt", id) === 1, JSON.stringify(stats()));
for (let step = 1; step <= 2; step++) {
  r = await call("POST", "/api/unlock/flow/go", { flowId }, "lref=yt", { ip });
  const puid = new URL(r.json.data.url).searchParams.get("puid");
  await call("GET", `/api/unlock/postback?click_id=${puid}&ip=1.2.3.4&unique_id=${Math.random()}`);
  r = await call("POST", "/api/unlock/flow/check", { flowId }, "lref=yt", { ip });
}
check("the unlock finishes", r.json?.data?.done === true, JSON.stringify(r.json));
check("…and counts as a LootLabs unlock from YouTube for that script", stat("unlock_lootlabs", "yt", id) === 1, JSON.stringify(stats()));
r = await call("POST", "/api/getkey/made", { key: "LUCRIT-ABCDEFGHJKLMNPQR", via: "lootlabs" }, "lref=tiktok");
check("a key counts under its source", stat("key_lootlabs", "tiktok") === 1, JSON.stringify(stats()));

console.log("\nThe Money tab (GET /api/admin/money)");
r = await call("GET", "/api/admin/money");
check("staff only", r.status === 423, String(r.status));
r = await call("GET", "/api/admin/money?days=7", null, staff);
check("totals", r.json?.data?.totals?.visit === 2 && r.json.data.totals.unlock_lootlabs === 1 && r.json.data.totals.start_lootlabs === 1, JSON.stringify(r.json?.data?.totals));
const yt = r.json.data.refs.find((x) => x.ref === "yt");
check("by source", yt?.visit === 1 && yt.unlock_lootlabs === 1, JSON.stringify(r.json.data.refs));
const sc = r.json.data.scripts.find((x) => x.id === id);
check("by script, with its title", sc?.title === "Blox Fruits Auto Farm" && sc.unlock_lootlabs === 1, JSON.stringify(r.json.data.scripts));
check("by day", r.json.data.daily.length === 1 && r.json.data.daily[0].visit === 2);
check("Ko-fi shows as connected", r.json.data.pass.configured === true && r.json.data.pass.active === 0);

console.log("\nLucrit Pass: setup");
r = await call("GET", "/api/pass");
check("off by default, no Ko-fi page yet", r.json?.data?.active === false && r.json.data.kofiUrl === "" && r.json.data.price === "$1.99");
r = await call("POST", "/api/admin/pass", { kofiUrl: "https://evil.example/pay" }, staff);
check("only a ko-fi.com link is saved", r.status === 400);
r = await call("POST", "/api/admin/pass", { kofiUrl: "https://ko-fi.com/lucritscripts" });
check("only staff can set it", r.status === 423);
r = await call("POST", "/api/admin/pass", { kofiUrl: "https://ko-fi.com/lucritscripts" }, staff);
check("the Ko-fi link is saved", r.json?.data?.kofiUrl === "https://ko-fi.com/lucritscripts", JSON.stringify(r.json));
r = await call("GET", "/api/pass");
check("the page gets the membership tab link (Join is right there)", r.json?.data?.joinUrl === "https://ko-fi.com/lucritscripts/tiers", JSON.stringify(r.json?.data));

console.log("\nBuying: code → Ko-fi → pass");
const buyerIp = "198.51.100.230";
r = await call("POST", "/api/pass/claim", {}, null, { ip: buyerIp });
check("a code needs the email they'll pay with", r.status === 400 && /email/i.test(r.json?.error || ""), JSON.stringify(r.json));
r = await call("POST", "/api/pass/claim", { email: "not an email" }, null, { ip: buyerIp });
check("…a real-looking one", r.status === 400);
r = await call("POST", "/api/pass/claim", { email: "  Kid@Example.com " }, null, { ip: buyerIp });
const code = r.json?.data?.code;
check("…and the page is told which email it's watching, masked", r.json?.data?.watch === "k•••@e•••.com", JSON.stringify(r.json));
const claimCookie = r.cookie;
check("a code for this browser", /^LUCRIT-PASS-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code || ""), code);
check("…tied to it by an httpOnly cookie", r.set.some((c) => /^lucrit_pclaim=[a-f0-9]{48};.*HttpOnly/.test(c)), r.set.join(" | "));
r = await call("POST", "/api/pass/claim", { email: "kid@example.com" }, claimCookie, { ip: buyerIp });
check("asking again gives the same code", r.json?.data?.code === code);
r = await call("GET", "/api/pass", null, claimCookie);
check("not on before paying", r.json?.data?.active === false && r.json.data.code === code && r.json.data.watch === "k•••@e•••.com");

r = await kofi({ verification_token: "wrong", kofi_transaction_id: "t1", email: "kid@example.com", amount: "1.99", type: "Subscription", message: code });
check("Ko-fi with the wrong token is refused", r.status === 401);
r = await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t0", email: "kid@example.com", amount: "1.00", type: "Donation", message: code });
check("a $1 tip is recorded but gives no pass", r.json?.pass === false);
r = await call("GET", "/api/pass", null, claimCookie);
check("…so still off", r.json?.data?.active === false);
r = await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t1", email: "Kid@Example.com", amount: "1.99", type: "Subscription",
  is_subscription_payment: true, is_first_subscription_payment: true, from_name: "Kid", message: `here ${code.toLowerCase()} thanks` });
check("the membership payment turns a pass on", r.json?.pass === true, JSON.stringify(r.json));
r = await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t1", email: "kid@example.com", amount: "1.99", type: "Subscription", message: code });
check("Ko-fi retrying the same payment changes nothing", r.json?.duplicate === true);
const until1 = env.DB._raw.prepare(`SELECT until FROM passes WHERE email = 'kid@example.com'`).get().until;
check("about a month (31 days + 3 spare)", Math.abs(until1 - (Date.now() / 1000 + 34 * 86400)) < 60, String(until1));

r = await call("GET", "/api/pass", null, claimCookie);
check("the browser that asked gets it on its next check", r.json?.data?.active === true && /^k•••@e•••\.com$/.test(r.json.data.email), JSON.stringify(r.json));
const passCookie = r.set.find((c) => c.startsWith("lucrit_pass="))?.split(";")[0];
check("…an httpOnly pass cookie, and the page hint lp=1", r.set.some((c) => /^lucrit_pass=[a-f0-9]{64};.*HttpOnly/.test(c)) && r.set.some((c) => /^lp=1;/.test(c) && !/HttpOnly/.test(c)), r.set.join(" | "));
check("…and the claim cookie is cleared", r.set.some((c) => /^lucrit_pclaim=;/.test(c)));

console.log("\nKo-fi's membership checkout has no message box: matched by email");
r = await call("POST", "/api/pass/claim", { email: "typo@exmaple.com" }, null, { ip: "198.51.100.231" });
const nmCookie = r.cookie, nmCode = r.json?.data?.code;
r = await call("POST", "/api/pass/claim", { email: "NoMsg@Example.com" }, nmCookie, { ip: "198.51.100.231" });
check("Change email keeps the code and watches the new email", r.json?.data?.code === nmCode && r.json.data.watch === "n•••@e•••.com", JSON.stringify(r.json));
r = await call("POST", "/api/pass/claim", { email: "someone.else@example.com" }, null, { ip: "198.51.100.232" });
const otherCookie = r.cookie;
r = await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t5", email: "nomsg@example.com", amount: "1.99", type: "Subscription",
  is_subscription_payment: true, is_first_subscription_payment: true, from_name: "No Msg", message: null });
check("a payment with no message still turns a pass on", r.json?.pass === true, JSON.stringify(r.json));
r = await call("GET", "/api/pass", null, nmCookie);
check("…in the browser that's waiting for that email", r.json?.data?.active === true && r.json.data.email === "n•••@e•••.com", JSON.stringify(r.json));
r = await call("GET", "/api/pass", null, otherCookie);
check("…and not in a browser waiting for another email", r.json?.data?.active === false);
r = await call("POST", "/api/pass/redeem", { code: nmCode });
check("…its code works on other devices too", r.json?.data?.active === true);
r = await call("POST", "/api/pass/claim", { email: "late@example.com" }, null, { ip: "198.51.100.233" });
const lateCookie = r.cookie;
env.DB._raw.prepare(`UPDATE pass_codes SET at = ? WHERE want_email = 'late@example.com'`).run(Math.floor(Date.now() / 1000) - 4 * 86400);
await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t6", email: "late@example.com", amount: "1.99", type: "Subscription", is_subscription_payment: true });
r = await call("GET", "/api/pass", null, lateCookie);
check("a code left waiting more than 3 days isn't matched (they redeem by code instead)", r.json?.data?.active === false);
r = await call("GET", "/api/admin/money", null, staff);
check("…so the owner sees it under 'paid without a code'; matched-by-email payments don't show there",
  r.json?.data?.pass?.unmatched?.some((u) => u.email === "late@example.com") && !r.json.data.pass.unmatched.some((u) => u.email === "nomsg@example.com"), JSON.stringify(r.json?.data?.pass?.unmatched));

console.log("\nThe TikTok link page (/tt)");
r = await call("GET", "/tt");
check("/tt answers with the link page", r.status === 200 && /<h1>Lucrit Scripts<\/h1>/.test(r.text));
check("…scripts link tagged as TikTok", r.text.includes('href="/?ref=tiktok"') && r.text.includes('href="/pass?ref=tiktok"'));
check("…the YouTube channel, asking to subscribe", r.text.includes('href="https://www.youtube.com/@LucritScripts?sub_confirmation=1"'));
check("…and the newest video", /href="https:\/\/www\.youtube\.com\/watch\?v=[\w-]+"/.test(r.text));
check("…tags the visitor as TikTok for 30 days (lref)", r.set.some((c) => /^lref=tiktok;.*Max-Age=2592000/.test(c)), r.set.join(" | "));
r = await call("GET", "/tt");
check("…no scripts allowed on it", /script-src 'none'/.test(r.set ? (await worker.fetch(new Request("https://lucrit.test/tt"), env, { waitUntil() {} })).headers.get("content-security-policy") : ""));
r = await call("GET", "/TikTok/");
check("/tiktok works too", r.status === 200 && r.text.includes("/?ref=tiktok"));
r = await call("GET", "/links?ref=insta");
check("/links?ref=insta tags that source instead", r.text.includes('href="/?ref=insta"') && r.set.some((c) => /^lref=insta;/.test(c)));
r = await call("GET", "/links?ref=<x>");
check("…a junk ref falls back to links", r.text.includes('href="/?ref=links"') && !r.text.includes("<x>"));

console.log("\nWhat the pass opens");
r = await call("GET", `/api/scripts/${id}/code`, null, null, { ip: "198.51.100.240" });
check("without it, the code is locked", r.status === 403);
r = await call("GET", `/api/scripts/${id}/code`, null, passCookie, { ip: "198.51.100.240" });
check("with it, the code comes straight through", r.status === 200 && r.json?.pass === true && /loadstring/.test(r.json.data.code));
r = await call("GET", `/api/scripts/${id}`, null, passCookie, { ip: "198.51.100.240" });
check("…and the script reads as unlocked", r.json?.data?.unlocked === true, JSON.stringify(r.json?.data?.unlocked));
r = await call("GET", `/api/scripts/${id}/code`, null, "lp=1", { ip: "198.51.100.240" });
check("the page hint alone opens nothing", r.status === 403);

console.log("\nOther devices, renewals, the end");
r = await call("POST", "/api/pass/redeem", { code: "nonsense" });
check("a non-code is refused", r.status === 400);
r = await call("POST", "/api/pass/redeem", { code: "LUCRIT-PASS-AAAA-BBBB" });
check("an unknown code is refused", r.status === 404);
r = await call("POST", "/api/pass/redeem", { code: ` ${code.toLowerCase()} ` });
const phone = r.set.find((c) => c.startsWith("lucrit_pass="))?.split(";")[0];
check("the code turns it on in another browser", r.json?.data?.active === true && Boolean(phone));
r = await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t2", email: "kid@example.com", amount: "1.99", type: "Subscription", is_subscription_payment: true });
const until2 = env.DB._raw.prepare(`SELECT until FROM passes WHERE email = 'kid@example.com'`).get().until;
check("next month's payment adds a month (no code needed)", r.json?.pass === true && Math.abs(until2 - until1 - 31 * 86400) < 60, `${until2 - until1}`);
r = await call("POST", "/api/pass/off", {}, phone);
check("turning it off in one browser", r.set.some((c) => /^lucrit_pass=;/.test(c)) && r.set.some((c) => /^lp=1;.*Max-Age=0/.test(c)));
r = await call("GET", "/api/pass", null, phone);
check("…ends it there", r.json?.data?.active === false);
r = await call("GET", "/api/pass", null, passCookie);
check("…but not in the first browser", r.json?.data?.active === true);
env.DB._raw.prepare(`UPDATE passes SET until = ? WHERE email = 'kid@example.com'`).run(Math.floor(Date.now() / 1000) - 10);
r = await call("GET", "/api/pass", null, passCookie + "; lp=1");
check("a pass that ran out is off, and the hint is cleared (ads come back)", r.json?.data?.active === false && r.set.some((c) => /^lp=1;.*Max-Age=0/.test(c)), r.set.join(" | "));
r = await call("GET", `/api/scripts/${id}/code`, null, passCookie, { ip: "198.51.100.241" });
check("…and the code is locked again", r.status === 403);
r = await call("POST", "/api/pass/redeem", { code });
check("its code says it ran out", r.status === 410);

console.log("\nPaid without a code; giveaways");
await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t3", email: "nocode@example.com", amount: "1.99", type: "Subscription", from_name: "Nocode" });
r = await call("GET", "/api/admin/money", null, staff);
check("shows under 'paid without a code'", r.json?.data?.pass?.unmatched?.some((u) => u.email === "nocode@example.com"), JSON.stringify(r.json?.data?.pass?.unmatched));
check("…pass totals count real payments", r.json.data.pass.active === 3 && Math.abs(r.json.data.pass.paid30 - (1 + 1.99 * 5)) < 0.01, JSON.stringify(r.json.data.pass));
r = await call("POST", "/api/admin/pass", { email: "nocode@example.com", days: 0 }, staff);
const made = r.json?.data?.code;
check("the owner makes them a code", /^LUCRIT-PASS-/.test(made || ""), JSON.stringify(r.json));
r = await call("POST", "/api/pass/redeem", { code: made });
check("…which turns it on", r.json?.data?.active === true);
r = await call("GET", "/api/admin/money", null, staff);
check("…and it leaves the list", !r.json.data.pass.unmatched.some((u) => u.email === "nocode@example.com"));
r = await call("POST", "/api/admin/pass", { email: "nobody@example.com", days: 0 }, staff);
check("no code for an email that never paid", r.status === 400);
r = await call("POST", "/api/admin/pass", { email: "winner@example.com", days: 7 }, staff);
check("a giveaway: 7 free days and a code", /^LUCRIT-PASS-/.test(r.json?.data?.code || ""));
r = await call("GET", "/api/admin/money", null, staff);
check("…gifts don't count as money", Math.abs(r.json.data.pass.paid30 - (1 + 1.99 * 5)) < 0.01 && r.json.data.pass.active === 4, JSON.stringify(r.json.data.pass));
r = await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t9", email: "", amount: "1.99" });
check("a Ko-fi message without an email is ignored, not an error", r.status === 200 && r.json?.ignored);
const offEnv = { ...env, KOFI_TOKEN: "" };
const off = await worker.fetch(new Request("https://lucrit.test/api/kofi", { method: "POST", body: new URLSearchParams({ data: "{}" }) }), offEnv, { waitUntil() {} });
check("without KOFI_TOKEN nothing is accepted", off.status === 503);

console.log("\nLinks carry their source");
const wsrc = fs.readFileSync(new URL("../_worker.js", import.meta.url), "utf8");
check("YouTube descriptions get ?ref=yt", /replaceAll\("\{\{LISTING_URL\}\}", ytRefUrl\(c\.url\)\)/.test(wsrc) && /"ref=yt"/.test(wsrc));
check("Discord posts get ?ref=discord", (wsrc.match(/\?ref=discord`/g) || []).length === 4);

console.log("\nIn the browser");
const ctx = await browser.newContext();
const page = await ctx.newPage();
await page.addInitScript(() => {
  localStorage.setItem("lucrit:human", JSON.stringify({ at: Date.now(), v: 1 }));
  localStorage.setItem("lucrit:tracktest", "1");
});
const before = stat("visit", "tiktok");
await page.goto(AT + "/?ref=tiktok", { waitUntil: "domcontentloaded" });
for (let i = 0; i < 20 && stat("visit", "tiktok") === before; i++) await page.waitForTimeout(250);
check("a visit from ?ref=tiktok is counted", stat("visit", "tiktok") === before + 1, JSON.stringify(stats()));
check("…?ref= is tidied out of the address bar", !page.url().includes("ref="), page.url());
check("…and remembered for 30 days (lref)", (await ctx.cookies()).some((c) => c.name === "lref" && c.value === "tiktok"));
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(800);
check("a reload isn't a second visit", stat("visit", "tiktok") === before + 1);
check("no pass: no pass hint", await page.evaluate(async () => (await import("/assets/js/track.js")).hasPass()) === false);
await ctx.addCookies([{ name: "lp", value: "1", url: AT }]);
check("with the pass hint: hasPass() and ads.js refuses", await page.evaluate(async () => (await import("/assets/js/track.js")).hasPass()) === true
  && /if \(hasPass\(\)\) return false;/.test(fs.readFileSync(new URL("../assets/js/ads.js", import.meta.url), "utf8")));
check("…no sponsor tabs (the gates need 0 presses)", await page.evaluate(async () => {
  localStorage.setItem("lucrit:adtest", "1");
  const g = (await import("/assets/js/adgate.js")).createAdGate("copy:test");
  return g.left === 0 && g.press() === true;
}));
check("…and the unlock steps are skipped", await page.evaluate(async () => {
  localStorage.setItem("lucrit:socialtest", "1");
  const { socialGate } = await import("/assets/js/socialgate.js");
  let went = false;
  socialGate({ sponsor: "LootLabs", onContinue: () => { went = true; } });
  return went && !document.querySelector("[data-socialgate]");
}));
await ctx.clearCookies({ name: "lp" });
check("without the pass, the steps screen shows a Lucrit Pass link", await page.evaluate(async () => {
  const { socialGate } = await import("/assets/js/socialgate.js");
  socialGate({ sponsor: "LootLabs", onContinue: () => {} });
  for (let i = 0; i < 40; i++) {
    const a = document.querySelector('[data-socialgate] a[href="/pass"]');
    if (a) { const ok = /Lucrit Pass/.test(a.textContent); document.querySelector("[data-socialcancel]")?.click(); return ok; }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}));

await page.goto(`${AT}/creations/Maker/${pub.data.slug}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('#script [data-passlink]', { timeout: 10000 }).catch(() => {});
const passBtn = await page.$('#script .gate__actions [data-passlink]');
check("the script's Get this script box offers Lucrit Pass, $1.99", Boolean(passBtn) && (await passBtn.getAttribute("href")) === "/pass"
  && /Lucrit Pass · \$1\.99\/mo/.test(await passBtn.textContent()));
check("…under the two sponsor buttons", await page.evaluate(() => [...document.querySelectorAll("#script .gate__actions > *")].map((n) => n.dataset.act || (n.dataset.passlink !== undefined ? "pass" : "")).join(",")) === "lootlabs,pass"
  || await page.evaluate(() => [...document.querySelectorAll("#script .gate__actions > *")].at(-1)?.hasAttribute("data-passlink")));
await passBtn?.click();
await page.waitForURL(/\/pass$/, { timeout: 8000 }).catch(() => {});
check("…and it opens /pass", new URL(page.url()).pathname === "/pass", page.url());
await page.goto(AT + "/pass", { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-claimform]", { timeout: 8000 }).catch(() => {});
check("/pass shows the price and step 1: the email to pay with", /\$1\.99/.test(await page.textContent(".pass__head")) && Boolean(await page.$("[data-claimform] input[type=email]"))
  && /Type the email you'll pay with/.test(await page.textContent("[data-state]")));
check("…steps 2 and 3 are shown but not ready yet", (await page.$$eval(".step", (els) => els.map((e) => e.className))).join("|") === "step step--now|step step--next|step step--next"
  && Boolean(await page.$("a[data-kofi].is-off")));
const helpText = await page.textContent(".pass__help");
check("help: not on, other devices, cancel, email", /isn't on/.test(helpText) && /another browser/.test(helpText) && /cancel/i.test(helpText) && /email used for/.test(helpText));
check("…with the real cancel links (Ko-fi account, PayPal automatic payments)", Boolean(await page.$('.pass__help a[href="https://ko-fi.com/account/"]')) && Boolean(await page.$('.pass__help a[href="https://www.paypal.com/myaccount/autopay/"]')));
const csp = (await (await realFetch(AT + "/pass")).headers.get("content-security-policy")) || "";
check("/pass has a strict CSP (no inline scripts)", /script-src 'self';/.test(csp) && !/unsafe/.test(csp), csp);
await page.click("[data-claimform] button");
await page.waitForSelector("[data-state] code", { timeout: 4000 }).catch(() => {});
check("an empty email isn't sent", !(await page.$("[data-state] code")));
const email = "pagebuyer@example.com";
await page.fill("[data-claimform] input", email);
await page.click("[data-claimform] button");
await page.waitForSelector("[data-state] .pass__code code", { timeout: 8000 }).catch(() => {});
const shown = (await page.textContent("[data-state] .pass__code code").catch(() => "")) || "";
check("Get my code shows the code and opens the Ko-fi step, linking straight to Join", /^LUCRIT-PASS-/.test(shown)
  && Boolean(await page.$('a[data-kofi][href="https://ko-fi.com/lucritscripts/tiers"]:not(.is-off)')), shown);
check("…step 1 done, step 2 now, step 3 waiting", (await page.$$eval(".step", (els) => els.map((e) => e.className))).join("|") === "step step--done|step step--now|step step--wait"
  && /Watching for a payment from p•••@e•••\.com/.test(await page.textContent("[data-state]")));
await page.click("[data-change]");
check("Change email opens the email box again", Boolean(await page.$("[data-claimform] input")));
await page.fill("[data-claimform] input", email);
await page.click("[data-claimform] button");
await page.waitForSelector("[data-state] .pass__code code", { timeout: 8000 }).catch(() => {});
check("…and keeps the same code", (await page.textContent("[data-state] .pass__code code").catch(() => "")) === shown);
await kofi({ verification_token: "kofi-secret-123", kofi_transaction_id: "t10", email: "PageBuyer@example.com", amount: "1.99", type: "Subscription", message: null });
await page.waitForSelector(".pass__ok", { timeout: 12000 }).catch(() => {});
check("after paying (no message), the open page turns the pass on by itself", /You're all set\. Lucrit Pass is on/.test(await page.textContent("[data-state]")));
check("…with links to the scripts, Get Key and executors", Boolean(await page.$('.pass__go a[href="/"]')) && Boolean(await page.$('.pass__go a[href="/getkey"]')) && Boolean(await page.$('.pass__go a[href="/executors"]')));
check("…and this browser now has the hint", (await ctx.cookies()).some((c) => c.name === "lp" && c.value === "1"));

await ctx.route("https://www.gstatic.com/firebasejs/**/firebase-app.js", (x) => x.fulfill({ contentType: "text/javascript",
  body: "export function initializeApp(c){ return { c }; }" }));
await ctx.route("https://www.gstatic.com/firebasejs/**/firebase-firestore.js", (x) => x.fulfill({ contentType: "text/javascript",
  body: "export function getFirestore(a){return {a};} export function doc(d,c,i){return {c,i};} export async function getDoc(){return {exists:()=>false,data:()=>null};} export async function setDoc(){ window.__made=(window.__made||0)+1; }" }));
await ctx.route("https://fonts.googleapis.com/**", (x) => x.fulfill({ contentType: "text/css", body: "" }));
await page.goto(AT + "/getkey.html", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(2500);
const btn = (await page.textContent("#finishBtn").catch(() => "")) || "";
const note = (await page.textContent("#stepNote").catch(() => "")) || "";
check("Get Key with a pass: one press, no checkpoints", /Get Your Key/.test(btn) && /Lucrit Pass is on/.test(note), `${btn} / ${note}`);
const keysBefore = stat("key_pass");
await page.click("#finishBtn").catch(() => {});
await page.waitForTimeout(1500);
check("…and that press makes the key", /LUCRIT-[A-Z0-9]{16}/.test((await page.textContent("#keyBox").catch(() => "")) || "") && (await page.evaluate(() => window.__made || 0)) >= 1);
check("…counted as a pass key", stat("key_pass") === keysBefore + 1, JSON.stringify(stats()));

// The Money tab itself.
const sctx = await browser.newContext();
const [name, value] = staff.split("; ")[0].split("=");
await sctx.addCookies([{ name, value, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
const spage = await sctx.newPage();
await spage.addInitScript(() => localStorage.setItem("lucrit:human", JSON.stringify({ at: Date.now(), v: 1 })));
await spage.goto(AT + "/admin", { waitUntil: "domcontentloaded" });
await spage.waitForSelector('[data-admintab="money"]', { timeout: 15000 }).catch(() => {});
await spage.click('[data-admintab="money"]').catch(() => {});
await spage.waitForSelector("[data-kofiform]", { timeout: 8000 }).catch(() => {});
const body = (await spage.textContent(".sheet__body, body").catch(() => "")) || "";
check("the Money tab draws: sponsors, sources, scripts, pass", /Which sponsor finishes more/.test(body) && /Where visitors come from/.test(body)
  && /Blox Fruits Auto Farm/.test(body) && /Lucrit Pass \(\$1\.99/.test(body), body.slice(0, 300));
await spage.click('[data-moneydays="30"]').catch(() => {});
await spage.waitForTimeout(800);
check("…and switches to 30 days", Boolean(await spage.$('[data-moneydays="30"].is-on')));

await browser.close();
server.close();
process.exit(done() ? 1 : 0);
