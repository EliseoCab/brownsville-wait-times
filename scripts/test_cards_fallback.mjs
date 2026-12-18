#!/usr/bin/env node
// The homepage shortest/longest cards (edge baker, cloudflare/shared/bake.js) fall back to
// Ready/SENTRI lanes when every general vehicle lane is closed. Run: node scripts/test_cards_fallback.mjs
import assert from "node:assert/strict";
import { buildFields } from "../cloudflare/shared/bake.js";

const NOW = Date.UTC(2026, 10, 9, 15, 10); // 9:10 am CST
const item = (title, body) =>
  `<item><title>${title}</title><description>Hours: 24 hrs/day <br/> Date: 11/9/2026 <br/> <h4><b>Passenger Vehicles</b></h4> ${body}</description></item>`;
const feed = (...items) =>
  `<?xml version='1.0'?><rss version='2.0'><channel><pubDate>Mon, 09 Nov 2026 10:05:00 CST</pubDate>${items.join("")}</channel></rss>`;

const closed = feed(
  item("Brownsville - B&amp;M", "General Lanes: Lanes Closed Sentri Lanes: N/A Ready Lanes: At 9:00 am CST 90 min delay 4 lane(s) open"),
  item("Brownsville - Gateway", "General Lanes: Lanes Closed Ready Lanes: At 9:00 am CST 45 min delay 3 lane(s) open"),
  item("Brownsville - Veterans International", "General Lanes: Lanes Closed Sentri Lanes: At 9:00 am CST 5 min delay 2 lane(s) open Ready Lanes: At 9:00 am CST 60 min delay 3 lane(s) open"),
  item("Brownsville - Los Indios", "General Lanes: Lanes Closed Ready Lanes: At 9:00 am CST 45 min delay 2 lane(s) open"),
);
let f = buildFields(closed, NOW);
assert.equal(f.short, "5 min");
assert.equal(f["short-hint"], "Veterans · Ready/SENTRI lanes");
assert.equal(f.long, "90 min");
assert.equal(f["long-hint"], "B&amp;M · Ready/SENTRI lanes");

// One open general lane wins over Ready/SENTRI.
const oneOpen = closed.replace("General Lanes: Lanes Closed Ready Lanes: At 9:00 am CST 45 min delay 2 lane(s) open", "General Lanes: At 9:00 am CST 12 min delay 1 lane(s) open");
f = buildFields(oneOpen, NOW);
assert.equal(f.short, "12 min");
assert.equal(f.long, "12 min");
assert.match(f["short-hint"], /general lanes$/);

// Nothing reporting a wait: dash and the original hints.
f = buildFields(closed.replace(/\d+ min delay/g, "N/A"), NOW);
assert.equal(f.short, "—");
assert.equal(f["short-hint"], "Across open general lanes");
console.log("cards fallback: ok");
