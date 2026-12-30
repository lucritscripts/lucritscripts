// Adsterra banner spots (banners.js, /adframe): brought back from live 30 Dec 2026.
import fs from "node:fs";
import worker from "../_worker.js";
import { freshEnv, counter } from "./harness.mjs";
const { check, done } = counter(), env = freshEnv(worker, {});
const get = (s) => worker.fetch(new Request("https://www.lucritscripts.site/adframe?s=" + s), env, { waitUntil() {} });
for (const [s, k] of [["728x90", "c4f57b299891476ba85e1a9e731b68cd"], ["320x50", "1f8f98b9351e6c23c09ed7d4c476ea24"], ["300x250", "ee9990acadc46c57100f639f075406ef"]]) {
  const r = await get(s), t = await r.text(), [w, h] = s.split("x");
  check(`${s}: the same page live had`, r.status === 200 && t.length === (s === "300x250" ? 462 : 461) && t.includes(`{"key":"${k}","format":"iframe","height":${h},"width":${w},"params":{}}`) && t.includes(`bauval.org/22/${k}"`), String(t.length));
  check(`${s}: only the site may frame it`, r.headers.get("Content-Security-Policy") === "frame-ancestors https://lucritscripts.site" && !r.headers.get("X-Frame-Options"));
}
check("any other size is a 404", (await get("junk")).status === 404 && (await get("constructor")).status === 404);
const main = fs.readFileSync(new URL("../assets/js/main.js", import.meta.url), "utf8");
check("the page mounts them", main.includes('import { mountBanner }') && main.includes("mountBanner(document.body, { bar: true })"));
process.exit(done() ? 1 : 0);
