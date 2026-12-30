#!/usr/bin/env node
// Browser check: coming back to the homepage fetches wait times again before the 5-minute timer ends.
// Uses a fake clock and the same-origin mirror only. Not run by CI (no Playwright there).
// Run by hand: python3 -m http.server 8080 &  node scripts/e2e/resume-refresh.playwright.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8080/";
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
try {
  for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }]]) {
    const ctx = await browser.newContext({ viewport, serviceWorkers: "block", locale: "en-US" });
    const page = await ctx.newPage();
    let feeds = 0;
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (new URL(url).origin !== new URL(BASE).origin) return route.abort();
      if (url.includes("/data/bwt.xml")) feeds += 1;
      return route.continue();
    });
    await page.clock.install({ time: new Date("2026-01-15T18:00:00Z") });

    const setVisibility = (value) => page.evaluate((v) => {
      Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, value);
    const restore = () => page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    const settle = async () => {
      await page.clock.runFor(3000);
      // Locator wait, not waitForFunction: the homepage CSP blocks waitForFunction's eval.
      await page.locator("#refreshBtn:not([disabled])").waitFor({ timeout: 10000 });
    };

    await page.goto(BASE, { waitUntil: "load" });
    await settle();
    assert.equal(feeds, 1, `${label}: first load fetches once`);

    await setVisibility("hidden");
    await setVisibility("visible");
    await settle();
    assert.equal(feeds, 1, `${label}: a quick tab flip does not fetch again`);

    await setVisibility("hidden");
    await page.clock.runFor(60 * 1000);
    assert.equal(feeds, 1, `${label}: a hidden page does not fetch`);
    await setVisibility("visible");
    await restore();
    await settle();
    assert.equal(feeds, 2, `${label}: coming back after a minute fetches exactly once`);

    await page.clock.runFor(60 * 1000);
    await restore();
    await settle();
    assert.equal(feeds, 3, `${label}: a restored page fetches again`);
    await ctx.close();
  }
  console.log("resume refresh in the browser: OK");
} finally {
  await browser.close();
}
