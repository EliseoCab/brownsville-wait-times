#!/usr/bin/env node
// Browser check: the homepage reads data/bwt-live.json first, asks the live proxy only when a bridge is behind,
// and still works when the file is missing or broken. Fixed clock, canned feeds, no outside network.
// Run by hand: python3 -m http.server 8080 &  node scripts/e2e/live-json-source.playwright.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8080/";
const NAMES = ["B&amp;M", "Gateway", "Los Indios", "Veterans International"];
const feed = (time, minutes) => "<?xml version='1.0'?><rss version='2.0'><channel>" + NAMES.map((n, i) =>
  `<item><title>Brownsville - ${n}</title><description>Hours: 24 hrs/day <br/> Date: 12/10/2026 <br/> ` +
  `<h4><b> Passenger Vehicles </b></h4>  Maximum Lanes: 4 <br/>General Lanes: At ${time[i] || time[0]} CST ` +
  `${minutes + i} min delay 1 lane(s) open  <br/></description></item>`).join("") + "</channel></rss>";
const live = (xml) => JSON.stringify({ bridges: {}, rss: xml });
const xmlReply = (body) => ({ contentType: "application/xml", headers: { "access-control-allow-origin": "*" }, body });

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
try {
  // Returns the general-lane minutes on screen and which feeds were asked for. Clock: 2:30 pm in Brownsville.
  async function load(viewport, { json, proxy }) {
    const ctx = await browser.newContext({ viewport, serviceWorkers: "block", locale: "en-US" });
    const page = await ctx.newPage();
    const asked = [];
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/data/bwt-live.json")) {
        asked.push("json");
        return json ? route.fulfill({ contentType: "application/json", body: json }) : route.fulfill({ status: 404, body: "" });
      }
      if (url.hostname.startsWith("brownsville-bwt.") && url.pathname === "/") {
        asked.push("proxy");
        return proxy ? route.fulfill(xmlReply(proxy)) : route.abort();
      }
      if (url.pathname.endsWith("/data/bwt.xml")) {
        asked.push("mirror");
        return route.fulfill(xmlReply(feed(["1:00 pm"], 70)));
      }
      return url.origin === new URL(BASE).origin ? route.continue() : route.abort();
    });
    await page.clock.install({ time: new Date("2026-12-10T20:30:00Z") });
    await page.goto(BASE, { waitUntil: "load" });
    await page.clock.runFor(3000);
    await page.locator("#refreshBtn:not([disabled])").waitFor({ timeout: 10000 });
    const text = (await page.locator("#portGrid").innerText()).replace(/\s+/g, " ");
    const label = await page.locator("#liveLabel").innerText();
    await ctx.close();
    return { asked, label, shows: (n) => new RegExp(`\\b${n} ?min`, "i").test(text), text };
  }

  for (const [name, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }]]) {
    // Every bridge has this hour's report: the file is enough.
    let r = await load(viewport, { json: live(feed(["2:00 pm"], 20)), proxy: feed(["2:00 pm"], 40) });
    assert.deepEqual(r.asked, ["json"], `${name}: no other feed when bwt-live.json is current`);
    for (const n of [20, 21, 22, 23]) assert.ok(r.shows(n), `${name}: ${n} min from bwt-live.json in ${r.text}`);
    assert.match(r.label, /^Live · CBP/, name);

    // The updater has not run this hour but CBP has posted: the proxy's newer report shows.
    r = await load(viewport, { json: live(feed(["1:00 pm"], 20)), proxy: feed(["2:00 pm"], 40) });
    assert.deepEqual(r.asked, ["json", "proxy"], name);
    assert.ok(r.shows(40) && !r.shows(20), `${name}: old bwt-live.json must not hide newer live times: ${r.text}`);

    // B&M is current only in bwt-live.json (from CBP's JSON); the proxy's RSS is an hour behind.
    r = await load(viewport, { json: live(feed(["2:00 pm", "1:00 pm", "1:00 pm", "1:00 pm"], 20)), proxy: feed(["1:00 pm"], 40) });
    assert.ok(r.shows(20) && !r.shows(40), `${name}: the JSON report for B&M stays: ${r.text}`);
    assert.ok(r.shows(41), `${name}: the other bridges come from the proxy: ${r.text}`);

    // Late file and no proxy: show it, but not as live.
    r = await load(viewport, { json: live(feed(["1:00 pm"], 20)) });
    assert.ok(r.shows(20), name);
    assert.match(r.label, /^Cached/, `${name}: an old file is not labelled live`);

    // Missing or broken file: the feeds used before still work, in the same order.
    for (const json of [null, "{not json", "{}"]) {
      r = await load(viewport, { json, proxy: feed(["2:00 pm"], 40) });
      assert.ok(r.shows(40), `${name}: proxy fallback for ${json}`);
      r = await load(viewport, { json });
      assert.ok(r.shows(70), `${name}: mirror fallback for ${json}`);
      assert.deepEqual(r.asked, ["json", "proxy", "mirror"], name);
    }
  }
  console.log("bwt-live.json on the homepage: OK");
} finally {
  await browser.close();
}
