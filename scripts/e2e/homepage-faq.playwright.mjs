#!/usr/bin/env node
// Browser check: the homepage FAQ is collapsed, opens on tap, follows the language toggle, sits last in <main>.
// Not run by CI (no Playwright there). Run by hand: python3 -m http.server 8080 &  node scripts/e2e/homepage-faq.playwright.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE_URL || "http://localhost:8080";
const browser = await chromium.launch();
const page = await (await browser.newContext({ locale: "en-US" })).newPage();
await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
const items = page.locator("#faq details.faq-item");
assert.ok((await items.count()) >= 3);
assert.equal(await page.locator("#faq details[open]").count(), 0, "starts collapsed");
assert.equal(await page.locator("#faq p:visible").count(), 0, "answers hidden while collapsed");
await items.first().locator("summary").click();
assert.equal(await page.locator("#faq p:visible").count(), 1, "one answer opens on tap");
const lastInMain = await page.evaluate(() => {
  const m = document.querySelector("main"); const sections = [...m.children].filter(e => e.tagName === "SECTION");
  return sections[sections.length - 1].id;
});
assert.equal(lastInMain, "faq");
await page.evaluate(() => window.setLang("es"));
assert.equal(await page.locator("#faqTitle").innerText(), "Preguntas frecuentes");
assert.match(await items.first().locator("summary").innerText(), /tiempos de espera actuales/);
await browser.close();
console.log("homepage FAQ: ok");
