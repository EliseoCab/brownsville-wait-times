#!/usr/bin/env node
// Browser check: the homepage hero has no Report Wait Times button; the Crossing times toolbar still does.
// Regression for the hero pill (id reportWaitLink). Not run by CI (no Playwright there).
// Run by hand: python3 -m http.server 8080 &  node scripts/e2e/homepage-hero-report.playwright.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8080/";
const browser = await chromium.launch();
try {
  for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 360, height: 740 }]]) {
    const ctx = await browser.newContext({ viewport, serviceWorkers: "block", locale: "en-US" });
    const page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: "domcontentloaded" });

    assert.equal(await page.locator(".hero #reportWaitLink, .hero .hero-report, .hero a.report-wait-link").count(), 0, `${label}: hero has no Report Wait Times button`);
    assert.equal(await page.locator(".hero").getByText("Report Wait Times").count(), 0, `${label}: hero copy has no Report Wait Times`);

    const toolbarLink = page.locator("#ports a.report-wait-link");
    assert.equal(await toolbarLink.count(), 1, `${label}: Crossing times toolbar still has Report Wait Times`);
    assert.equal((await toolbarLink.innerText()).trim(), "Report Wait Times", `${label}: toolbar link label`);

    await page.click("#langEs");
    assert.equal(await page.locator(".hero").getByText("Reportar tiempos de espera").count(), 0, `${label} ES: hero still has no report button`);
    assert.equal((await toolbarLink.innerText()).trim(), "Reportar tiempos de espera", `${label} ES: toolbar link still translates`);
    await ctx.close();
  }
  console.log("homepage hero report button: OK");
} finally {
  await browser.close();
}
