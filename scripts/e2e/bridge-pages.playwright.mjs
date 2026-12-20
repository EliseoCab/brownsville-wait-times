#!/usr/bin/env node
// Browser check for the bridge pages' wait-time block (desktop + 360px phone, EN + ES, static fallback + live block).
// Not run by CI (no Playwright there); run by hand before merging changes to these pages:
//   python3 -m http.server 8080 &   node scripts/e2e/bridge-pages.playwright.mjs
// The live block is rendered by the real buildBridgeBlock from data/bwt.xml and swapped into the page by a route,
// the same way the Pages Function does. BASE_URL overrides http://localhost:8080 . SHOTS=dir saves screenshots.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { applyBridgeBlock, buildBridgeBlock } from "../../cloudflare/shared/bake.js";
const { chromium } = createRequire(import.meta.url)("playwright");

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BASE = process.env.BASE_URL || "http://localhost:8080";
const XML = fs.readFileSync(path.join(ROOT, "data", "bwt.xml"), "utf8");
const NOW = Date.UTC(2026, 11, 6, 14, 0); // 8:00 am CST on the snapshot's day
const PAGES = {
  bm: ["bm", "B&M Bridge (Puente Viejo): Gas, Food, Hotels & Starbase", "Puente B&M (Puente Viejo): gasolina, comida, hoteles y Starbase"],
  gateway: ["gateway", "Gateway Bridge (Puente Nuevo): Gas, Food, Hotels & Starbase", "Puente Gateway (Puente Nuevo): gasolina, comida, hoteles y Starbase"],
  veterans: ["veterans", "Veterans Bridge (Puente Los Tomates): Gas, Food, Hotels & Starbase", "Puente Veterans (Puente Los Tomates): gasolina, comida, hoteles y Starbase"],
  "los-indios": ["los_indios", "Los Indios Bridge (Puente Lucio Blanco): Gas, Food, Hotels & Starbase", "Puente Los Indios (Puente Lucio Blanco): gasolina, comida, hoteles y Starbase"],
};

const browser = await chromium.launch();
try {
  for (const [label, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 360, height: 740 }]]) {
    for (const [dir, [id, h1En, h1Es]] of Object.entries(PAGES)) {
      for (const live of [false, true]) {
        const ctx = await browser.newContext({ viewport, serviceWorkers: "block" });
        const page = await ctx.newPage();
        if (live) {
          await page.route(`**/${dir}/`, async (route) => {
            const res = await route.fetch();
            const body = applyBridgeBlock(await res.text(), buildBridgeBlock(XML, id, NOW));
            await route.fulfill({ response: res, body });
          });
        }
        await page.goto(`${BASE}/${dir}/`, { waitUntil: "domcontentloaded" });
        const tag = `${label} ${dir} ${live ? "live" : "static"}`;

        assert.equal((await page.locator("h1").innerText()).trim(), h1En, `${tag} h1`);
        const block = page.locator("#bridgeWaits");
        assert.equal(await block.getAttribute("data-state"), live ? "live" : "static", tag);
        // The block is above the first amenity card and inside the viewport width.
        const bb = await block.boundingBox();
        const first = await page.locator("#amenityGrid .poi").first().boundingBox();
        assert.ok(bb.y < first.y, `${tag}: block above amenities`);
        assert.ok(bb.x >= 0 && bb.x + bb.width <= viewport.width + 1, `${tag}: block fits width`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${tag}: no horizontal scroll`);
        if (live) {
          const rows = await page.locator(".bridge-waits-list li").count();
          assert.ok(rows >= 2, `${tag}: lane rows`);
          assert.match(await block.innerText(), /\d+ min/, tag);
          assert.match(await block.innerText(), /Updated Dec 6, 2026/, tag);
        } else {
          assert.doesNotMatch(await block.innerText(), /\d+ min/, `${tag}: fallback shows no numbers`);
        }
        if (process.env.SHOTS) {
          fs.mkdirSync(process.env.SHOTS, { recursive: true });
          await page.screenshot({ path: path.join(process.env.SHOTS, `${label}-${dir}-${live ? "live" : "static"}.png`) });
        }

        await page.click("#langEs");
        assert.match(await page.locator("h1").innerText(), new RegExp(h1Es.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${tag} ES h1`);
        assert.match(await block.innerText(), live ? /Actualizado/ : /Los tiempos de espera en vivo/, `${tag} ES block`);
        assert.ok(!(await block.innerText()).includes("Wait times now"), `${tag}: English hidden in ES`);
        await ctx.close();
      }
    }
  }
  console.log("bridge pages (browser): OK");
} finally {
  await browser.close();
}
