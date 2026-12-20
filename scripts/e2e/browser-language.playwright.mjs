#!/usr/bin/env node
// Browser check: pages start in the browser's language unless a language was saved.
// Not run by CI (no Playwright there). Run by hand: python3 -m http.server 8080 &  node scripts/e2e/browser-language.playwright.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8080";
const H1 = {
  "/": { en: "Brownsville Bridge Wait Times Today", es: "Tiempos de espera en los puentes de Brownsville hoy" },
  "/bm/": { en: "B&M Bridge (Puente Viejo): Gas, Food, Hotels & Starbase", es: "Puente B&M (Puente Viejo): gasolina, comida, hoteles y Starbase" },
  "/privacy/": { en: "Privacy", es: "Privacidad" },
};
const h1 = (page) => page.locator("h1:visible").first().innerText().then((t) => t.trim());

const browser = await chromium.launch();
try {
  for (const [path, want] of Object.entries(H1)) {
    for (const [locale, lang] of [["es-MX", "es"], ["en-US", "en"], ["fr-FR", "en"]]) {
      const ctx = await browser.newContext({ locale, serviceWorkers: "block" });
      const page = await ctx.newPage();
      await page.goto(BASE + path, { waitUntil: "load" });
      assert.equal(await h1(page), want[lang], `${path} ${locale}`);
      assert.equal(await page.evaluate(() => document.documentElement.lang), lang, `${path} ${locale} html lang`);
      assert.equal(await page.evaluate(() => localStorage.getItem("bwt-lang")), null, `${path} ${locale}: guess is not saved`);
      await ctx.close();
    }
    // A saved choice beats the browser, and the toggle saves one.
    const ctx = await browser.newContext({ locale: "es-MX", serviceWorkers: "block" });
    const page = await ctx.newPage();
    await page.goto(BASE + path, { waitUntil: "load" });
    await page.click("#langEn");
    assert.equal(await h1(page), want.en, `${path}: toggle to EN`);
    await page.reload({ waitUntil: "load" });
    assert.equal(await h1(page), want.en, `${path}: EN stays after reload (es-MX browser)`);
    await page.click("#langEs");
    await page.reload({ waitUntil: "load" });
    assert.equal(await h1(page), want.es, `${path}: ES stays after reload`);
    await ctx.close();
  }
  console.log("browser language (browser): OK");
} finally {
  await browser.close();
}
