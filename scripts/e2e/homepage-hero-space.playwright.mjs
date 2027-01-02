#!/usr/bin/env node
// Browser check: the homepage hero card has no empty band under its description.
// The space under the last line must match the space above the first line.
// Run by CI on every pull request.
// Run by hand: python3 -m http.server 8080 &  node scripts/e2e/homepage-hero-space.playwright.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8080/";
const MAX_DIFFERENCE_PX = 6;
const browser = await chromium.launch();

const cardSpace = (page) => page.evaluate(() => {
  const card = document.querySelector(".hero-inner").getBoundingClientRect();
  const first = document.querySelector(".hero-inner > :first-child").getBoundingClientRect();
  const last = document.querySelector(".hero-inner > :last-child").getBoundingClientRect();
  return { above: first.top - card.top, below: card.bottom - last.bottom };
});

try {
  for (const colorScheme of ["light", "dark"]) {
    for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 360, height: 740 }]]) {
      const ctx = await browser.newContext({ viewport, colorScheme, serviceWorkers: "block", locale: "en-US" });
      const page = await ctx.newPage();
      await page.goto(BASE, { waitUntil: "domcontentloaded" });
      await page.evaluate((theme) => document.documentElement.setAttribute("data-theme", theme), colorScheme);

      for (const lang of ["En", "Es"]) {
        await page.click(`#lang${lang}`);
        const { above, below } = await cardSpace(page);
        assert.ok(
          above > 0 && below > 0 && Math.abs(below - above) <= MAX_DIFFERENCE_PX,
          `${label} ${colorScheme} ${lang}: hero space is ${above}px above and ${below}px below`,
        );
      }
      await ctx.close();
    }
  }
  console.log("homepage hero space: OK");
} finally {
  await browser.close();
}
