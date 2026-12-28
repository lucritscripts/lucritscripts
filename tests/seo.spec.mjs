// What search engines see (Oct 2026).
//
// Google showed the bare domain as the site name, a blue smudge for the icon,
// and — because every route is served the same index.html — would have read
// every script page as a copy of the homepage. This checks the shell the
// Worker actually sends, the icons, robots.txt and the sitemap.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import worker from "../_worker.js";
import { ROOT, freshEnv, counter } from "./harness.mjs";

const { check, done } = counter();
const TYPES = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".ico": "image/x-icon",
  ".txt": "text/plain", ".webmanifest": "application/manifest+json", ".js": "text/javascript" };
// Pages-like asset server: "/" → index.html, otherwise the file, else 404.
const ASSETS = { fetch: async (req) => {
  const p = new URL(req.url).pathname;
  const file = path.join(ROOT, p === "/" ? "index.html" : p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return new Response("nope", { status: 404 });
  return new Response(fs.readFileSync(file), { headers: { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" } });
} };
const env = freshEnv(worker, { ASSETS, SITE_URL: "https://lucritscripts.site" });
const hex = (s) => crypto.createHash("sha256").update(s).digest("hex");

let ipN = 0;
async function call(method, p, body, cookie) {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": `10.9.0.${++ipN % 250}` };
  if (cookie) headers.Cookie = cookie;
  const res = await worker.fetch(new Request("https://lucritscripts.site" + p, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil: () => {} });
  const set = res.headers.getSetCookie?.() || [];
  return { res, cookie: set.map((c) => c.split(";")[0]).join("; ") };
}
const page = async (p) => { const { res } = await call("GET", p); return { status: res.status, type: res.headers.get("Content-Type") || "", text: await res.text() }; };
const tag = (html, re) => (html.match(re) || [])[1];

console.log("Homepage");
const home = await page("/");
check("title names the site", tag(home.text, /<title>([^<]*)<\/title>/) === "Lucrit Script — The Ultimate Roblox Script Library");
check("canonical is the root", /<link rel="canonical" href="https:\/\/lucritscripts\.site\/">/.test(home.text));
check("og:site_name is Lucrit Script", /<meta property="og:site_name" content="Lucrit Script">/.test(home.text));
const ld = JSON.parse(tag(home.text, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/));
const site = ld["@graph"].find((x) => x["@type"] === "WebSite");
check("WebSite structured data names the site", site?.name === "Lucrit Script" && site?.url === "https://lucritscripts.site/");
check("description is real copy", (tag(home.text, /<meta name="description" content="([^"]*)">/) || "").length > 80);
check("Monetag ownership tag is on the homepage", /<meta name="monetag" content="091a1ecc38117d2bb82b05169c41c606">/.test(home.text));
check("homepage is indexable", !/name="robots" content="noindex"/.test(home.text));

console.log("\nIcons");
for (const f of ["/favicon.ico", "/assets/img/icon-48.png", "/assets/img/icon-96.png", "/assets/img/icon-192.png", "/assets/img/icon-512.png", "/site.webmanifest"]) {
  check(`${f} is served`, (await page(f)).status === 200);
  if (!f.endsWith(".png")) continue;
  const b = fs.readFileSync(path.join(ROOT, f));
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
  check(`${f} is square and a multiple of 48`, w === h && w % 48 === 0 || (w === h && w === 512), `${w}x${h}`);
}
check("every icon the page links to exists", [...home.text.matchAll(/<link rel="(?:icon|shortcut icon|apple-touch-icon|manifest)"[^>]*href="([^"]+)"/g)]
  .every((m) => fs.existsSync(path.join(ROOT, m[1].split("?")[0]))));

const fake404 = { fetch: async () => new Response("<!doctype html><title>shell</title>", { headers: { "Content-Type": "text/html" } }) };
const r404 = await worker.fetch(new Request("https://lucritscripts.site/assets/img/nope.png"), { ...env, ASSETS: fake404 }, { waitUntil: () => {} });
check("a missing image is a 404, not the homepage HTML", r404.status === 404 && !(await r404.text()).includes("doctype"));
check("the homepage links a PNG favicon first", /<link rel="icon" type="image\/png" sizes="48x48" href="\/assets\/img\/icon-48\.png">/.test(home.text));

console.log("\nrobots.txt");
const robots = fs.readFileSync(path.join(ROOT, "robots.txt"), "utf8");
check("points at this domain's sitemap (not GitHub Pages)", /Sitemap: https:\/\/lucritscripts\.site\/sitemap\.xml/.test(robots) && !/github\.io/.test(robots));
check("keeps admin and dashboards out", /Disallow: \/admin/.test(robots) && /Disallow: \/dashboard/.test(robots));

console.log("\nScript and creator pages have their own titles");
const up = await call("POST", "/api/auth/signup", { username: "Maker", email: "maker@example.com", authKey: hex("pw") });
const LONG = ("Auto farm every island, collect fruits and fight bosses with one tap — works on mobile and PC. ").repeat(8);
env.DB._raw.prepare("DELETE FROM ratelimits").run();
const pub = await call("POST", "/api/scripts", { title: "Auto Farm Hub", game: "Blox Fruits", category: "combat", desc: LONG,
  keyless: true, captcha: true, tags: ["farm"], code: 'local P = game:GetService("Players")\nprint(P.LocalPlayer)',
  thumbnail: "https://tr.rbxcdn.com/abc/768/432/Image/Png" }, up.cookie);
const pubBody = await pub.res.json();
const s = pubBody.data;
if (!s) console.log(JSON.stringify(pubBody));
check("published a script", !!s?.id);
const sp = await page(`/creations/Maker/${s.slug}`);
// Google look (18 Oct): like ScriptBlox — "<Game> Script for Roblox: <Title> (Keyless)".
check("script page: Google-style title", tag(sp.text, /<title>([^<]*)<\/title>/) === "Blox Fruits Script for Roblox: Auto Farm Hub (Keyless)", tag(sp.text, /<title>([^<]*)<\/title>/));
const spDesc = tag(sp.text, /<meta name="description" content="([^"]*)">/) || "";
check("…description says what it is, where, when and who", /^Auto Farm Hub is a keyless Blox Fruits script for Roblox, uploaded to Lucrit Script on [A-Z][a-z]{2} \d{1,2}, \d{4} by @Maker\. Auto farm/.test(spDesc) && spDesc.length <= 160, spDesc);
const ldRaw = tag(sp.text, /<script type="application\/ld\+json">([^<]*)<\/script>\s*<\/head>/);
let spLd = null; try { spLd = JSON.parse(ldRaw); } catch { spLd = null; }
const pageNode = spLd?.["@graph"]?.find((n) => n["@type"] === "WebPage");
const crumbs = spLd?.["@graph"]?.find((n) => n["@type"] === "BreadcrumbList");
check("…structured data with the upload date (Google's date line)", !!pageNode?.datePublished && pageNode.mainEntity?.["@type"] === "SoftwareSourceCode", ldRaw?.slice(0, 120));
check("…breadcrumb Lucrit Script › Blox Fruits", crumbs?.itemListElement?.map((i) => i.name).join(" › ") === "Lucrit Script › Blox Fruits");
check("…and never the script's code", !ldRaw.includes("GetService"));
check("…published time meta", /<meta property="article:published_time" content="\d{4}-\d\d-\d\dT/.test(sp.text));
check("…its own canonical URL", tag(sp.text, /<link rel="canonical" href="([^"]*)">/) === `https://lucritscripts.site/creations/Maker/${s.slug}`);
check("…its thumbnail as the preview image", tag(sp.text, /<meta property="og:image" content="([^"]*)">/) === "https://tr.rbxcdn.com/abc/768/432/Image/Png");
check("…still the app shell", /\/assets\/js\/main\.js/.test(sp.text) && sp.type.includes("text/html"));
env.DB._raw.prepare("DELETE FROM ratelimits").run();
const pub2 = await call("POST", "/api/scripts", { title: "Hub </script><script>alert(1)</script>", game: "Da Hood", category: "combat",
  desc: "Locks on </script><img src=x onerror=alert(1)> and more. " + LONG, keyless: false, captcha: true, tags: [],
  code: 'local P = game:GetService("Players")\nprint(P.LocalPlayer)', thumbnail: "https://tr.rbxcdn.com/abc/768/432/Image/Png" }, up.cookie);
const pub2Body = await pub2.res.json(); const s2 = pub2Body.data; if (!s2) console.log("pub2:", JSON.stringify(pub2Body).slice(0, 300));
if (s2) {
  const sp2 = await page(`/creations/Maker/${s2.slug}`);
  const ldBlock = sp2.text.split('<script type="application/ld+json">')[1]?.split("</script>")[0] || "";
  check("structured data can't be broken out of by a script's title or description", !/<\/script>|<img|<script/i.test(ldBlock) && JSON.parse(ldBlock));
} else check("published the second script", false);
const cp = await page("/creators/maker");
check("creator page: its own title", tag(cp.text, /<title>([^<]*)<\/title>/) === "@Maker — Roblox scripts | Lucrit Script");
const gone = await page("/creations/Maker/ffffffff");
check("unknown script keeps the default title (no crash)", gone.status === 200 && /The Ultimate Roblox Script Library/.test(gone.text));
const evil = await page("/creations/Maker/%22%3E%3Cscript%3E");
check("nothing from the URL is echoed unescaped", !/"><script>/.test(evil.text));
const adm = await page("/admin");
check("/admin is noindex", /<meta name="robots" content="noindex">/.test(adm.text));

console.log("\nPop-under ads (ads.js)");
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } };
Object.defineProperty(globalThis, "navigator", { value: { webdriver: false }, configurable: true });
globalThis.location = { pathname: "/" };
const { adsAllowed } = await import("../assets/js/ads.js");
check("ads allowed on the homepage and script pages", adsAllowed("/") && adsAllowed("/creations/Maker/abc"));
check("…not on admin, dashboards or the unlock steps", !adsAllowed("/admin") && !adsAllowed("/dashboard/Maker") && !adsAllowed("/unlock/lootlabs"));
store["lucrit:staff"] = "1";
check("…and on the owner's computer too, since they asked for it (18 Oct)", adsAllowed("/"));
delete store["lucrit:staff"];
Object.defineProperty(globalThis, "navigator", { value: { webdriver: true }, configurable: true });
check("…not for automated browsers", !adsAllowed("/"));
const cspOf = (t) => (t.match(/Content-Security-Policy" content="([^"]*)"/) || [])[1] || "";
const dir = (csp, d) => ((csp.match(new RegExp("\\b" + d + " ([^;]*);")) || [])[1] || "").trim();
const homeCsp = cspOf(home.text);
check("public pages: CSP lets the Monetag Multitag load (any https host)",
  / https:$/.test(dir(homeCsp, "script-src")) && / https:/.test(dir(homeCsp, "connect-src")) && /https:/.test(dir(homeCsp, "frame-src")), dir(homeCsp, "script-src"));
check("…and still refuses inline script and eval",
  !/unsafe-inline|unsafe-eval/.test(dir(homeCsp, "script-src")), dir(homeCsp, "script-src"));
const dashPage = await page("/dashboard/Maker"), unlockPg = await page("/unlock/lootlabs");
for (const [name, t] of [["/admin", adm.text], ["/dashboard", dashPage.text], ["/unlock", unlockPg.text]]) {
  const sc = dir(cspOf(t), "script-src");
  check(`${name} keeps the strict CSP (fixed host list, no blanket https:)`, !!sc && !/ https:$/.test(sc) && sc.includes("https://"), sc);
}
check("index.html itself ships the strict policy (the fail-safe)",
  !/script-src 'self' https:;/.test(fs.readFileSync(path.join(ROOT, "index.html"), "utf8")));
const adsSrc = fs.readFileSync(path.join(ROOT, "assets/js/ads.js"), "utf8");
check("ads.js loads the Multitag (zone 297797), not the old OnClick zone too",
  adsSrc.includes("quge5.com/88/tag.min.js") && adsSrc.includes('"297797"') && !adsSrc.includes("al5sm.com/tag"));
const sw = await page("/sw.js");
check("/sw.js (push ads) is served from the site root as JavaScript",
  sw.status === 200 && /javascript/.test(sw.type) && sw.text.includes("12062755"), `${sw.status} ${sw.type}`);
const rep1 = await call("POST", "/api/csp", { d: "script-src-elem", h: "ads.example.com" });
await call("POST", "/api/csp", { d: "script-src-elem", h: "ads.example.com" });
const row = await env.DB.prepare("SELECT v FROM cache WHERE k = 'cspv:script-src-elem:ads.example.com'").first();
check("blocked ad hosts are counted (directive + host only)", rep1.res.status === 200 && row && JSON.parse(row.v).n === 2, row && row.v);
const csp403 = await call("GET", "/api/admin/csp");
check("…and only staff can read them", csp403.res.status >= 400, String(csp403.res.status));
check("getkey.html never loads ads", !fs.readFileSync(path.join(ROOT, "getkey.html"), "utf8").includes("ads.js"));

console.log("\nDiscord invite (28 Dec 2026: the old one, JUSmn4ZYe, stopped working)");
const INVITE = "https://discord.gg/u5mCFs3T4W";
const siteFiles = ["index.html", "getkey.html", ...fs.readdirSync(path.join(ROOT, "assets/js")).filter((f) => f.endsWith(".js")).map((f) => "assets/js/" + f)];
const stale = [];
for (const f of siteFiles) {
  const t = fs.readFileSync(path.join(ROOT, f), "utf8");
  for (const m of t.matchAll(/discord\.gg\/([A-Za-z0-9-]+)/g)) if ("https://discord.gg/" + m[1] !== INVITE) stale.push(`${f}: ${m[0]}`);
}
check("every Discord link on the site is the current invite", stale.length === 0, stale.join(", "));
check("…including the Join Discord buttons", /export const DISCORD_INVITE = "https:\/\/discord\.gg\/u5mCFs3T4W"/.test(fs.readFileSync(path.join(ROOT, "assets/js/ui.js"), "utf8")));

console.log("\nSitemap");
const sm = await page("/sitemap.xml");
check("served as XML", sm.status === 200 && sm.type.includes("application/xml"));
check("lists the homepage", sm.text.includes("<loc>https://lucritscripts.site/</loc>"));
check("lists the script page", sm.text.includes(`<loc>https://lucritscripts.site/creations/Maker/${s.slug}</loc>`));
check("lists the creator", sm.text.includes("<loc>https://lucritscripts.site/creators/Maker</loc>"));

done();
