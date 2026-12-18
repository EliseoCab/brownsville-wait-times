#!/usr/bin/env node
// Browser check for the homepage heading and bridge paragraph (EN + ES, desktop + phone).
// Not run by CI (CI has no Playwright); run it by hand before merging a change to this copy:
//   python3 -m http.server 8080 &   node scripts/e2e/homepage-copy.playwright.mjs
// BASE_URL overrides http://localhost:8080/ .
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8080/";
const BRIDGES = ["B&M", "Puente Viejo", "Gateway", "Puente Nuevo", "Veterans", "Puente Los Tomates", "Los Indios", "Puente Lucio Blanco"];

const browser = await chromium.launch();
try {
  for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 360, height: 740 }]]) {
    const ctx = await browser.newContext({ viewport, serviceWorkers: "block" });
    const page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: "domcontentloaded" });

    const h1 = page.locator(".hero h1");
    const lead = page.locator(".hero .hero-lead");
    assert.equal((await h1.innerText()).trim(), "Brownsville Bridge Wait Times Today", `${label} EN h1`);
    const en = await lead.innerText();
    for (const b of BRIDGES) assert.ok(en.includes(b), `${label} EN lead has ${b}`);
    assert.ok((await page.locator('meta[name="description"]').getAttribute("content")).startsWith("Brownsville border wait times"));

    // The heading must not overflow the viewport (it wraps on a phone).
    for (const loc of [h1, lead]) {
      const box = await loc.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= viewport.width + 1, `${label} hero text fits width`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${label} no horizontal scroll`);

    await page.click("#langEs");
    assert.equal((await h1.innerText()).trim(), "Tiempos de espera en los puentes de Brownsville hoy", `${label} ES h1`);
    const es = await lead.innerText();
    for (const b of BRIDGES) assert.ok(es.includes(b), `${label} ES lead has ${b}`);
    await ctx.close();
  }
  console.log("homepage copy (browser): OK");
} finally {
  await browser.close();
}
