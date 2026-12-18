#!/usr/bin/env node
// Browser check: shortest/longest cards use Ready/SENTRI lanes (and say so) when every general vehicle lane is closed.
// Not run by CI (no Playwright there). Run by hand: python3 -m http.server 8080 &  node scripts/e2e/cards-fallback.playwright.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE_URL || "http://localhost:8080";

const now = new Date();
const mdy = `${now.getMonth() + 1}/${now.getDate()}/${now.getFullYear()}`;
const stamp = "At " + new Date(Math.ceil(Date.now() / 3600000) * 3600000).toLocaleString("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "America/Chicago" }).toLowerCase() + " CST";
const item = (t, body) => `<item><title>${t}</title><description>Hours: 24 hrs/day <br/> Date: ${mdy} <br/> <h4><b> Passenger Vehicles </b></h4>  Maximum Lanes: 4 <br/>${body}</description><pubDate>${now.toUTCString()}</pubDate></item>`;
const xml = (general) => `<?xml version='1.0'?><rss version='2.0'><channel><pubDate>${now.toUTCString()}</pubDate>` +
  item("Brownsville - B&amp;M", `General Lanes: ${general ? stamp + " 20 min delay 2 lane(s) open" : "Lanes Closed"} <br/>Sentri Lanes: N/A <br/>Ready Lanes: ${stamp} 90 min delay 4 lane(s) open <br/>`) +
  item("Brownsville - Gateway", `General Lanes: ${general ? stamp + " 30 min delay 2 lane(s) open" : "Lanes Closed"} <br/>Sentri Lanes: ${stamp} 5 min delay 1 lane(s) open <br/>Ready Lanes: ${stamp} 45 min delay 3 lane(s) open <br/>`) +
  `</channel></rss>`;

const browser = await chromium.launch();
async function cards(general) {
  const page = await (await browser.newContext({ locale: "en-US" })).newPage();
  await page.route("**/data/bwt.xml*", (r) => r.fulfill({ status: 200, contentType: "application/xml", body: xml(general) }));
  await page.route("**/brownsville-bwt.borderwait.workers.dev/**", (r) => r.abort());
  await page.route("**/bwt.cbp.gov/**", (r) => r.abort());
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.getElementById("statShort").textContent !== "—", null, { timeout: 15000 }).catch(() => {});
  const out = await page.evaluate(() => ["statShort", "statShortHint", "statLong", "statLongHint"].map((i) => document.getElementById(i).textContent));
  await page.close();
  return out;
}
let [s, sh, l, lh] = await cards(false);
assert.equal(s, "5 min"); assert.match(sh, /Gateway · Ready\/SENTRI lanes/);
assert.equal(l, "90 min"); assert.match(lh, /B&M · Ready\/SENTRI lanes/);
[s, sh, l, lh] = await cards(true);
assert.equal(s, "20 min"); assert.match(sh, /B&M · general lanes/);
assert.equal(l, "30 min"); assert.match(lh, /Gateway · general lanes/);
await browser.close();
console.log("cards fallback (browser): ok");
