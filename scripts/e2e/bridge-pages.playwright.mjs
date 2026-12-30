#!/usr/bin/env node
// Browser check for the bridge pages (desktop + 360px phone, EN + ES): amenities heading, no wait-time card.
// Run by CI on every pull request; run by hand before merging changes to these pages:
//   python3 -m http.server 8080 &   node scripts/e2e/bridge-pages.playwright.mjs
// BASE_URL overrides http://localhost:8080 . SHOTS=dir saves screenshots.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8080";
const PAGES = {
  bm: ["B&M Bridge (Puente Viejo): Gas, Food, Hotels & Starbase", "Puente B&M (Puente Viejo): gasolina, comida, hoteles y Starbase"],
  gateway: ["Gateway Bridge (Puente Nuevo): Gas, Food, Hotels & Starbase", "Puente Gateway (Puente Nuevo): gasolina, comida, hoteles y Starbase"],
  veterans: ["Veterans Bridge (Puente Los Tomates): Gas, Food, Hotels & Starbase", "Puente Veterans (Puente Los Tomates): gasolina, comida, hoteles y Starbase"],
  "los-indios": ["Los Indios Bridge (Puente Lucio Blanco): Gas, Food, Hotels & Starbase", "Puente Los Indios (Puente Lucio Blanco): gasolina, comida, hoteles y Starbase"],
};

const browser = await chromium.launch();
try {
  for (const [label, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 360, height: 740 }]]) {
    for (const [dir, [h1En, h1Es]] of Object.entries(PAGES)) {
      const ctx = await browser.newContext({ viewport, serviceWorkers: "block" });
      const page = await ctx.newPage();
      await page.goto(`${BASE}/${dir}/`, { waitUntil: "domcontentloaded" });
      // Wait for DM Sans before measuring. page.evaluate is CSP-safe here;
      // waitForFunction uses eval, which this CSP blocks. A font swap between
      // the tabs and heading boxes can make a correct layout look overlapped.
      await page.evaluate(() => document.fonts.ready);
      const tag = `${label} ${dir}`;

      assert.equal((await page.locator("h1").innerText()).trim(), h1En, `${tag} h1`);
      assert.equal(await page.locator("#bridgeWaits, .bridge-waits").count(), 0, `${tag}: no wait-time card`);
      assert.doesNotMatch(await page.locator("main").innerText(), /Wait times now|\d+ min\b/, `${tag}: no wait numbers`);
      // The amenities come straight after the bridge tabs.
      const tabs = await page.locator(".bridge-tabs").boundingBox();
      const heading = await page.locator(".amenities-heading").boundingBox();
      const first = await page.locator("#amenityGrid .poi").first().boundingBox();
      const gap = heading.y - (tabs.y + tabs.height);
      assert.ok(gap >= 0 && gap < 40, `${tag}: heading right below the tabs (${gap}px)`);
      assert.ok(heading.y < first.y, `${tag}: heading above the cards`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${tag}: no horizontal scroll`);
      if (process.env.SHOTS) {
        fs.mkdirSync(process.env.SHOTS, { recursive: true });
        await page.screenshot({ path: path.join(process.env.SHOTS, `${label}-${dir}.png`) });
      }

      await page.click("#langEs");
      assert.equal((await page.locator("h1").innerText()).trim(), h1Es, `${tag} ES h1`);
      assert.equal((await page.locator(".amenities-heading").innerText()).trim(), "Servicios cercanos", `${tag} ES heading`);
      assert.doesNotMatch(await page.locator("main").innerText(), /Tiempos de espera ahora/, `${tag}: no wait-time card in ES`);
      await ctx.close();
    }
  }
  console.log("bridge pages (browser): OK");
} finally {
  await browser.close();
}
