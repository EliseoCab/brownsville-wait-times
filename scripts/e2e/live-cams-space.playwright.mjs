#!/usr/bin/env node
// Browser check that the camera section holds its space while cameras are checked (cameras answer: online).
// Run by CI on every pull request. Run by hand: python3 -m http.server 8080 &  node scripts/e2e/live-cams-space.playwright.mjs
// The camera host is stubbed with a tiny image that is released on demand. BASE_URL overrides http://localhost:8080 .
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8080";
// 64x40 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAWklEQVR4nO3PUQkAIBTAwJfEJCaxfxBD+HEIgwW4zdrn64YLGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLXjsApygCGoH4/m1AAAAAElFTkSuQmCC", "base64");

const browser = await chromium.launch();
try {
  for (const w of [393, 800, 1350]) {
    for (const scheme of ["light", "dark"]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 851 }, serviceWorkers: "block", colorScheme: scheme });
      const page = await ctx.newPage();
      let release;
      const gate = new Promise((r) => (release = r));
      await page.route("**/g3.ipcamlive.com/**", async (route) => { await gate; route.fulfill({ status: 200, contentType: "image/png", body: PNG }); });
      await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.getElementById("liveCams")?.dataset.state === "checking");
      // The status line above can wrap when wait times load, so let them load before measuring.
      await page.locator("#refreshBtn:not([disabled])").waitFor({ timeout: 15000 });
      const measure = () => page.evaluate(() => ({
        state: document.getElementById("liveCams").dataset.state,
        section: document.getElementById("liveCams").getBoundingClientRect().height,
        ports: document.getElementById("ports").getBoundingClientRect().y + scrollY,
      }));
      const checking = await measure();
      release();
      await page.waitForFunction(() => document.getElementById("liveCams").dataset.state === "online");
      const online = await measure();
      const tag = `${w}px ${scheme}`;
      assert.equal(checking.state, "checking", tag);
      assert.ok(Math.abs(online.section - checking.section) <= 3, `${tag}: section ${checking.section} -> ${online.section}`);
      assert.ok(Math.abs(online.ports - checking.ports) <= 3, `${tag}: toolbar moved ${checking.ports} -> ${online.ports}`);
      await ctx.close();
    }
  }
  console.log("live cams space (browser): OK");
} finally {
  await browser.close();
}
